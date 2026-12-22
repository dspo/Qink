// 真实 Agent 业务（第一方，ESM，可插拔）。architecture.md §18 C 组。
// 经 engine:llm 调 LLM（三种 wire 流式），工具循环，./session.js 落盘/恢复（pi 格式在 JS）。
// M3-b1 起 loop 带 agent-loop 生命周期钩子（契约见 ./agent_hooks.js，总线见 ./hooks.js）：
// 无 hooks 注册时行为与 M3-a 逐位一致（向后兼容）。
// M3-b2 起 turn 内 tool_calls 经 ./scheduler.js 的 runBatch 批次调度（冲突 DAG + per-file
// 变异锁；结果恒模型序），单调用批次行为与逐个 dispatch 逐位一致。
// M13-b 控制流：每 run 一个 AbortSignal 贯穿 stream（cancel 传输）/ tools（engine:process
// kill 进程组）/ hooks（扩展经 currentRunScope() 取消）；steering/follow-up 双队列只做
// 尾部追加（§20.3 缓存不变量）；固定 6 turn 上限移除（改 cfg.maxTurns，缺省 0 = 不限，
// opt-in 资源兜底）+ doom-loop 守卫（runtime reminders 改造起为提醒语义：同签名重复调用
// 注入 <harness> 提醒而非断路，收敛主约束是提醒流，见 ./reminders.js）。
// M14-b 上下文卫生：system prompt 由命名 section 装配（每 run 一次，system 前缀字节稳定）；
// 动态运行时信息（日期/cwd）作为尾部 meta-user 消息，不进 system；工具装载变更经
// ToolStateTracker 检测，tools 数组恒取 initialTools，增删以 append-only delta 块追加尾部，
// 并落盘 system entry（toolsAdded/toolsRemoved，M10 格式）。
// M15-c provider 路由/降级：虚拟模型（cfg.virtualModels）解析到物理 route，失败按
// fallback 链切换（emit model_fallback + router-state custom entry 落盘）。模型切换是
// sanctioned 缓存重置（§20.3：不同模型不同缓存键）；同一模型的 retry 仍重发逐字节一致
// 请求体（M11），切换后以新物理 model 重建请求。
// 流级重试边界（§20.3）：本次尝试已向用户流出首个非空 delta 后失败 → 错误打标
// streamedOutput，默认不重试、不降级（重放会静默丢弃用户已见内容）；agent/request-error
// hook 可显式 retry 覆盖。未提交输出前的失败仍按 M11 分类重试（行为逐位不变）。
// 换掉本文件即换业务，无需改 C++（可插拔证明）。
import { clearTimeout, emit, exit, log, now, setTimeout, sleep, traceId } from "engine:runtime";
import type { AbortSignal } from "engine:runtime";
import { startSpan, endSpan, gauge, inc } from "engine:obs";
import { chat } from "engine:llm";
import type { StreamEvent } from "engine:llm";
import * as session from "./session.js";
import type { ChatMessage, ContentBlock, SystemAgentMessage } from "./session.js";
import {
  DEFAULT_OPENAI_AGENT_MAX_TOKENS,
  buildRequestForWire,
  defaultBaseUrlForWire,
  endpointUrlForWire,
  headersForWire,
  isLlmWire,
  resolveWire,
} from "./providers/wire.js";
import type { LlmWire } from "./providers/wire.js";
import type { CacheRetention } from "./providers/anthropic.js";
import { ensureFresh } from "./providers/opencode/auth_store.js";
import { resolveRouteApiKey, routeWireOptions } from "./providers/opencode/route_auth.js";
import {
  loadThinkingRoutesSync,
  requestQuirksFor,
  subscribeCatalog,
  syncCatalogFromCache,
} from "./providers/opencode/catalog.js";
import { maybeRefreshGoUsageAfterAgentEnd } from "./providers/opencode/usage.js";
import { UsageAccumulator, cacheHitRate } from "./usage.js";
import type { Usage } from "./usage.js";
import {
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  isCacheWarmingReplayable,
  parseTokenPrices,
  replayWarming,
} from "./warming.js";
import type { CacheWarmingEvaluation, CacheWarmingPhase } from "./warming.js";
import {
  DEFAULT_RETRY_POLICY,
  classifyError,
  errorMetaOf,
  isCommittedOutputEvent,
  markStreamedOutput,
  retryDelayMs,
} from "./resilience.js";
import type { LlmErrorMeta, RetryPolicy } from "./resilience.js";
import {
  ProviderRouter,
  loadRouterState,
  parseFallbackModels,
  parseRoutes,
  saveRouterState,
} from "./router.js";
import type { ModelRoute } from "./router.js";
import {
  autoCompactThresholdTokens,
  compactSession,
  compactionDisabled,
  estimateContextTokens,
  evaluateRapidRefill,
  initialCompactionGuardState,
  isUsableContextUsage,
  microcompact,
  microcompactThresholdTokens,
  outputReserveTokens,
  recordCompactionFailure,
  recordCompactionSuccess,
  recordToolTurn,
  shouldCompact,
} from "./compaction.js";
import type { CompactionOptions } from "./compaction.js";
import { hooks } from "./hooks.js";
import { onCommand } from "engine:host";
import { handleCommand, parseCommand } from "./dispatch.js";
import type { DispatchRoutes } from "./dispatch.js";
import {
  HOOK_LLM_STREAM,
  HOOK_PRE_STEP,
  HOOK_REQUEST_ERROR,
  HOOK_TURN_END,
  HOOK_TURN_START,
  HOOK_TURN_STOPPING,
} from "./agent_hooks.js";
import type {
  LlmStreamDecision,
  LlmStreamEvent,
  PreStepDecision,
  PreStepEvent,
  RequestErrorDecision,
  RequestErrorEvent,
  TurnStoppingDecision,
  TurnStoppingEvent,
} from "./agent_hooks.js";
import {
  assembleSystemPrompt,
  buildRuntimeContextMessage,
  estimateTokens,
  projectInstructionsAnnouncement,
  PROJECT_INSTRUCTIONS_CUSTOM_TYPE,
  systemSections,
} from "./prompt.js";
import type { ProjectInstructionFile, SystemSection } from "./prompt.js";
import { discoverProjectInstructions, parsePathList } from "./project_context.js";
import { ToolStateTracker, buildToolDeltaMessage } from "./toolstate.js";
import {
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  allTools,
  defineTool,
  setToolOutputBudget,
  toolResultContent,
} from "./tools.js";
import type { AnthropicTool, ToolResult } from "./tools.js";
import { runBatch } from "./scheduler.js";
import { ToolCallAccumulator, parseToolArgs } from "./stream-json.js";
import type { ToolArgsParse } from "./stream-json.js";
import { ApprovalGate, RunScope, currentRunScope, parkedQueue, setCurrentApprovalGate, setCurrentRunScope } from "./control.js";
import type { QueuedDrainItem, SignatureCall } from "./control.js";
import { loadPluginTools } from "./plugins.js"; // 第三方插件工具（M7-c；缺省不加载）
import { closeMcpServers, configureMcpLlmRoute, loadMcpServers } from "./mcp.js"; // MCP 客户端（M15-b；缺省不加载）
import type { McpServerConfig } from "./mcp.js";
import "./tools/fs.js"; // 内置 FS 工具（side-effect 注册）
import "./tools/bash.js"; // Bash 工具（side-effect 注册；execution_mode: Sequential）
import "./tools/codemode.js"; // Codemode 工具（side-effect 注册；沙箱脚本编排其余工具）
import "./tools/image.js"; // read-image 工具（side-effect 注册；图像 rich content，M16-c）
import "./tools/spill.js"; // spill_read 工具（side-effect 注册；取回上下文外全文，M19）
import "./tools/todo.js"; // todo_write 工具（side-effect 注册；会话级 todo 清单，M24）
import { buildTodoReminder, configureTodoSession, readTodos, todoRevision } from "./todo.js"; // M24 清单持久化/reminder
import "./reminders.js"; // <harness> 运行时提醒通道（side-effect 注册：TURN_END 观测 + PRE_STEP 注入；doom 提醒语义）
import {
  configureSubagentLlm,
  configureSubagentParentHistory,
} from "./subagent.js"; // task 工具（side-effect 注册，M16-b）+ 物理 route / 父历史（M22）注入
import { DEFAULT_SPILL_MAX_INLINE_CHARS, configureSpill } from "./spill.js"; // M19 spill 存储/预算
import { effortBudgetOf, effortReasoningOf } from "./effort.js"; // reasoning effort 档位真源（UI 选择器同源）

const cfg: Record<string, string | undefined> = globalThis.__config || {};
// cfg.wire：CLI/宿主显式方言；缺省 anthropic-messages（route.wire 优先于它）。
const CFG_WIRE: LlmWire = resolveWire(cfg.wire);
const cfgSessionPath = cfg.sessionPath;
if (!cfgSessionPath) throw new Error("agent.js requires cfg.sessionPath (host session file)");
const spath: string = cfgSessionPath;
// M24：todo 清单持久化目标（todo_write 在 execute 时读取；整表替换、latest-wins）。
configureTodoSession(spath);
// ---- 审批通道（P3a，方案 §3.3 G6）----
// 默认 sandbox（围栏内自动放行，UI 明示徽标）：默认模式零行为变化。cfg.approval ===
// "ask" 且交互式会话才启用交互审批——CLI 单 run 没有宿主决策面（approve 无人回），
// ask 会永久悬挂，不假装有通道。gate 即会话级状态（一个入口实例一个 worker realm）：
// allow_session 记忆跨 turn 存活。tools.dispatch 经 currentApprovalGate() 取用。
const approvalGate = new ApprovalGate(emit);
if (cfg.interactive === "1" && cfg.approval === "ask") approvalGate.setMode("ask");
// 访问模式二档（sendWithMode 面，full=围栏关）：full 时审批自动放行（宿主已把
// workspace 围栏全开——OS 权限仍为界，Pi 配置只读根照旧）。缺省/未知值 sandbox，
// gate 行为零变化。运行期切换走 set_access 命令（routes.setAccess）。
approvalGate.setAccessFull(cfg.access === "full");
setCurrentApprovalGate(approvalGate);
// tool_execution_start 载荷在 ask 模式附 approval:"ask"（UI 审批卡据此隐藏「sandbox
// 自动放行」徽标）；默认模式空展开——事件字节面逐位不变。
const approvalEventField = (): Record<string, string> =>
  approvalGate.approvalMode === "ask" ? { approval: "ask" } : {};
const MODEL: string = cfg.model || "claude-sonnet-4-5";

// ---- Provider 路由/降级（M15-c）----
// cfg.virtualModels = RouterConfig.routes JSON（虚拟模型 → 物理 route）；
// cfg.fallbackModels = 逗号分隔或 JSON 数组的有序降级链。缺省皆空 → identity 路由、
// 无降级，请求体/行为与 M15-b 逐位一致。
const router = new ProviderRouter({
  routes: parseRoutes(cfg.virtualModels),
  fallbacks: parseFallbackModels(cfg.fallbackModels),
});
// 启动同步读思考目录缓存并把 routes 并入 router（不触网；opencode-go/* 等可从缓存命中）。
{
  const cachedCatalog = syncCatalogFromCache();
  if (cachedCatalog !== null) router.mergeRoutes(cachedCatalog.routes);
}

// route 缺省字段继承全局 cfg（baseUrl/apiKey/wire）——路由只覆盖需要改写的部分。
function routeWire(route: ModelRoute): LlmWire {
  return resolveWire(route.wire ?? CFG_WIRE);
}

function routeBaseUrl(route: ModelRoute, wire: LlmWire): string {
  return route.baseUrl || cfg.baseUrl || defaultBaseUrlForWire(wire);
}

function routeUrl(route: ModelRoute): string {
  const wire = routeWire(route);
  return endpointUrlForWire(wire, routeBaseUrl(route, wire));
}

// 请求头（正常 turn / 降级 turn / summarization / warming 同源）：credential 引用优先
// （auth_store 现取 key），否则 route.apiKey || cfg.apiKey；追加 auth/sessionHeader/headers。
function routeApiKey(route: ModelRoute): string {
  return resolveRouteApiKey(route, cfg.apiKey || "");
}

function llmHeaders(route: ModelRoute): string[] {
  return headersForWire(routeWire(route), routeApiKey(route), routeWireOptions(route, spath));
}

// 每轮请求前凭证刷新检查（oauth 近过期 → refresh → 写回 auth_store；best-effort）。
async function ensureRouteCredentialFresh(route: ModelRoute): Promise<void> {
  if (route.credential === undefined || route.credential === "") return;
  try {
    await ensureFresh(route.credential);
  } catch {
    // 刷新失败沿用当前 token；真实失效由上游 401 如实暴露
  }
}

// 子 agent 缺省 LLM 配置（M16-b）：与父当前物理 route 同源——虚拟模型已解析、降级切换后
// 同步更新；子 agent 缓存独立，但 model/baseUrl/apiKey/wire 与父一致（同一 provider 路由）。
function subagentLlmConfig(route: ModelRoute): {
  model: string;
  baseUrl: string;
  apiKey: string;
  wire: LlmWire;
  auth?: "api-key" | "bearer";
  credential?: string;
  sessionHeader?: boolean;
  headers?: string[];
} {
  const wire = routeWire(route);
  const hasCredentialRef = route.credential !== undefined && route.credential !== "";
  const config: {
    model: string;
    baseUrl: string;
    apiKey: string;
    wire: LlmWire;
    auth?: "api-key" | "bearer";
    credential?: string;
    sessionHeader?: boolean;
    headers?: string[];
  } = {
    model: route.model,
    baseUrl: routeBaseUrl(route, wire),
    apiKey: hasCredentialRef ? (route.apiKey ?? "") : (route.apiKey || cfg.apiKey || ""),
    wire,
  };
  if (route.auth !== undefined) config.auth = route.auth;
  if (hasCredentialRef) config.credential = route.credential;
  if (route.sessionHeader === true) config.sessionHeader = true;
  if (route.headers !== undefined) config.headers = [...route.headers];
  return config;
}

// 三种标准 wire（anthropic-messages / openai-completions / openai-responses）：
// 配错 route.wire / cfg.wire 即报错（不静默降级）。
function assertSupportedRoute(route: ModelRoute): void {
  if (route.wire !== undefined && !isLlmWire(route.wire)) {
    throw new Error("agent.js: unsupported route wire: " + route.wire);
  }
  routeWire(route); // 校验 cfg.wire 回退值
}

// 当前选中模型（虚拟名/物理名）+ 物理 route：降级切换时成对更新；请求体、事件、落盘
// 都以此为准（main() 启动时按持久化路由态恢复）。
let activeModel: string = MODEL;
let activeRoute: ModelRoute = router.resolve(MODEL);
// task 工具在父 loop 内可能随时执行：模块装载即注入可用缺省（main 恢复路由态后会再同步）。
configureSubagentLlm(subagentLlmConfig(activeRoute));
configureMcpLlmRoute(activeRoute);

// 思考目录异步刷新到达：合并 routes；当前模型在 thinking 命名空间时重解析 activeRoute
//（目录首次到达补齐路由 / 刷新覆盖元数据；失败保持当前路由不倒退）。
function isThinkingModelName(name: string): boolean {
  return name.startsWith("opencode-go/") || name.startsWith("opencode/");
}
subscribeCatalog((catalog) => {
  router.mergeRoutes(catalog.routes);
  if (!isThinkingModelName(activeModel) && catalog.routes[activeModel] === undefined) return;
  try {
    const nextRoute = router.resolve(activeModel);
    assertSupportedRoute(nextRoute);
    activeRoute = nextRoute;
    configureSubagentLlm(subagentLlmConfig(nextRoute));
    configureMcpLlmRoute(nextRoute);
  } catch {
    // 异步目录里的坏 route 不推翻当前可用 activeRoute
  }
});

// reasoning-effort → Anthropic extended thinking budget（厂商方言可后续在 JS 层调整）。
// 档位真源在 ./effort.js（dispatch set_effort 同源校验；off = 不注入 thinking）。

// prompt-cache 断点保留级别（provider 方言；§20.2）。缺省 short，未知值回落 short。
const CACHE_RETENTION: CacheRetention =
  cfg.cacheRetention === "long" || cfg.cacheRetention === "none" ? cfg.cacheRetention : "short";

// 有界重试策略（M11）：缺省 maxRetries=5；cfg.maxRetries 可覆盖（非负整数，非法回落缺省）。
// 其余参数（base/max/jitter）取 DEFAULT_RETRY_POLICY——退避曲线属机制，不做业务旋钮。
function parseMaxRetries(raw: string | undefined): number {
  const text = (raw ?? "").trim();
  if (text === "") return DEFAULT_RETRY_POLICY.maxRetries;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_RETRY_POLICY.maxRetries;
}
const RETRY_POLICY: RetryPolicy = {
  ...DEFAULT_RETRY_POLICY,
  maxRetries: parseMaxRetries(cfg.maxRetries),
};

// 上下文管理（M12）：窗口 / 输出预留 / 保留段预算 / 压缩开关。非法值回落缺省
// （配置面容错，不因坏参数改变行为）。
function parseIntCfg(raw: string | undefined, def: number, min: number): number {
  const text = (raw ?? "").trim();
  if (text === "") return def;
  const n = Number(text);
  return Number.isInteger(n) && n >= min ? n : def;
}

function parseEnabledCfg(raw: string | undefined): boolean {
  const text = (raw ?? "").trim().toLowerCase();
  if (text === "") return true;
  const disabled = text === "0" || text === "off" || text === "false" || text === "no" || text === "disabled";
  return !disabled;
}

// 显式 opt-in（缺省关）：空值也视为关——warming 会花钱，不能因未配置而自行开启。
function parseOptInCfg(raw: string | undefined): boolean {
  const text = (raw ?? "").trim().toLowerCase();
  return (
    text === "1" ||
    text === "on" ||
    text === "true" ||
    text === "yes" ||
    text === "enabled"
  );
}

const CONTEXT_WINDOW = parseIntCfg(cfg.contextWindow, 200000, 1);
const KEEP_RECENT_TOKENS = parseIntCfg(cfg.keepRecentTokens, 20000, 0);
const COMPACTION_ENABLED = parseEnabledCfg(cfg.compaction);
// 安全轮数上限（M13-b；runtime reminders 改造起缺省 0 = **不限**）：提醒流（./reminders.js
// 的 <harness> 预算/doom 提醒）是收敛主约束；硬上限是 opt-in 资源兜底（cfg.maxTurns > 0
// 才启用），触顶仍 emit max_turns + break。绝不因固定轮数截断正常长任务。
const MAX_TURNS = parseIntCfg(cfg.maxTurns, 0, 0);

// 当前生效上下文窗口（tokens）：route 声明优先，回落全局缺省。压缩阈值与提醒通道同源。
function currentContextWindow(): number {
  return activeRoute.contextWindow ?? CONTEXT_WINDOW;
}

// 工具输出预算 + spill（M14-a / M19）：缺省 30000 字符内联；超预算全文落到会话旁
// `<sessionPath>.spill/`（内容寻址），模型看到预览 + spill:// locator，可经 spill_read
// 取回。spill 缺省开启（cfg.spill=off 关闭）；spillInlineChars 夹到输出预算以内，
// 保证内联预览不撑破上下文。
const TOOL_OUTPUT_MAX_CHARS = parseIntCfg(
  cfg.toolOutputMaxChars,
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  1,
);
setToolOutputBudget(TOOL_OUTPUT_MAX_CHARS);
const SPILL_INLINE_CHARS = Math.min(
  parseIntCfg(cfg.spillInlineChars, DEFAULT_SPILL_MAX_INLINE_CHARS, 1),
  TOOL_OUTPUT_MAX_CHARS,
);
configureSpill({
  spillDir: cfg.spillDir || spath + ".spill",
  maxInlineChars: SPILL_INLINE_CHARS,
  enabled: parseEnabledCfg(cfg.spill),
});

// prompt-cache warming（M16-a，§20.3）：缺省关。只有长活会话（宿主进程跨空闲存活）
// 才有意义——CLI 单次 run 结束即 exit，定时器在 exit 前取消，不持有 drain。
// TTL 缺省 5m（与 cacheRetention short 对齐；long 1h 可配 cacheTtlMs）；价格可配
// JSON，非法字段回落缺省（配置面容错，不因坏参数改变行为）。
const CACHE_WARMING_ENABLED = parseOptInCfg(cfg.cacheWarming);
const CACHE_TTL_MS = parseIntCfg(cfg.cacheTtlMs, 300_000, 1);
const CACHE_PRICES = parseTokenPrices(cfg.cacheWarmingPrices);

// system sections 装配输入（专业化改造 commit 3/3）：九段固定序 preamble → tools →
// harness → environment → project_context → discipline → finishing → context-management →
// addendum（cfg.systemPromptAppend）。输入每进程取一次快照：工具清单（本 run 首请求的
// 静态装载；运行期增删走 append-only delta，不写回 system）、环境信息（cfg.platform /
// cfg.shell / projectRoot / projectDirs 由宿主下发）、AGENTS*.md 发现快照（engine:fs
// 读盘——故惰性到首个 run 启动时执行，不在模块顶层求值；文件中途变更不做实时 refresh，
// 只影响新 run）。装配经 system-prompt/assemble waterfall → buildSystemPrompt；同输入
// 恒同字节（§20 缓存不变量）。
let systemInputsCache: {
  sections: SystemSection[];
  instructions: ProjectInstructionFile[];
} | null = null;
function systemInputs(): { sections: SystemSection[]; instructions: ProjectInstructionFile[] } {
  if (systemInputsCache === null) {
    const projectDirs = parsePathList(cfg.projectDirs);
    const instructions = discoverProjectInstructions({
      projectRoot: cfg.projectRoot,
      projectDirs: cfg.projectDirs,
    });
    systemInputsCache = {
      instructions,
      sections: systemSections({
        tools: allTools().map((tool) => ({ name: tool.name, description: tool.description })),
        environment: {
          cwd: session.meta(spath)?.cwd ?? "",
          platform: cfg.platform,
          shell: cfg.shell,
          projectRoot: cfg.projectRoot,
          projectDirs,
        },
        projectInstructions: instructions,
        append: cfg.systemPromptAppend,
      }),
    };
  }
  return systemInputsCache;
}
// 运行时日期在 run 启动时固定一次（不逐 turn 取当前时间 → 尾部 meta 消息字节稳定）。
const RUN_DATE = new Date().toISOString().slice(0, 10);

// ---- 工具系统（JS 定义，M2-a2 起走 ./tools.js 框架）：内置 FS 工具 + demo get_weather ----
defineTool({
  name: "get_weather",
  description: "Get current weather for a city.",
  input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  execute: async (args: { city: string }) => ({
    output: JSON.stringify({ city: args.city, tempC: 21, condition: "sunny" }),
  }),
});

// 第三方插件（M7-c）：cfg.plugins 为 manifest 路径列表（逗号分隔，或 JSON 数组文本）。
// 缺省为空 → 不加载任何插件，工具清单与既有行为逐位一致。插件工具命名/执行见
// ./plugins.js；插件函数在隔离子进程内执行（engine:plugin.callPlugin，async）。
function pluginManifestPaths(raw: string | undefined): string[] {
  const text = (raw ?? "").trim();
  if (text === "") return [];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed))
        return parsed.filter((p): p is string => typeof p === "string" && p !== "");
    } catch {
      // 非 JSON：按逗号分隔路径列表处理（配置面容错，不因格式猜测失败）
    }
  }
  return text.split(",").map((p) => p.trim()).filter((p) => p !== "");
}
const pluginManifests = pluginManifestPaths(cfg.plugins);
if (pluginManifests.length > 0) loadPluginTools(pluginManifests);

// MCP server（M15-b）：cfg.mcpServers 为 McpServerConfig JSON 数组文本（name + command/args/env
// 或 url）。缺省为空 → 不连接任何 server，工具清单与既有行为逐位一致。装载在工具清单快照
// 之前完成：MCP 工具进入 initialTools（首请求即稳定前缀，不触发 M14-b delta）。
// 单个 server 失败由 loadMcpServers 隔离（emit + log，不阻断 agent 启动）。
function mcpServerConfigs(raw: string | undefined): McpServerConfig[] {
  const text = (raw ?? "").trim();
  if (text === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error("agent.js: cfg.mcpServers is not valid JSON: " + String(e));
  }
  if (!Array.isArray(parsed)) throw new Error("agent.js: cfg.mcpServers must be a JSON array");
  return parsed as McpServerConfig[];
}
const mcpServers = mcpServerConfigs(cfg.mcpServers);
if (mcpServers.length > 0) await loadMcpServers(mcpServers);

const tools: AnthropicTool[] = allTools(); // → Anthropic tool shape { name, description, input_schema }

// assistant wire 消息（pi entry 承载；model/stopReason 随消息落盘）
interface AssistantMessage extends ChatMessage {
  role: "assistant";
  content: ContentBlock[];
  model?: string;
  stopReason?: string;
}

// 请求体构造器（provider 方言，M9-b）：每请求调用一次并序列化为同一字符串供重试重放。
// route 由调用方传入（虚拟模型已解析为物理 route），构造器不得读取尝试计数/时间戳。
type BodyBuilder = (messages: ChatMessage[], route: ModelRoute) => Record<string, unknown>;

// ---- 单轮流式：消费 engine:llm AsyncIterator，聚合 assistant 消息 ----

interface ToolCallAcc {
  id: string;
  name: string;
  argsJson: string;
}

// 流结束后的参数解析结果（M20）：tool_use 参数是 assistant 内容（非请求前缀），
// 累积串在流收束时统一交给 stream-json 容错层——严格解析 → 尾部修复 → 拒绝。
// args.ok=false 即 malformed：该调用绝不进入 execute（合成失败 tool_result 保持配对）。
interface FinalizedToolCall extends ToolCallAcc {
  args: ToolArgsParse;
}

// 输出长度截断（stop_reason=max_tokens/length）：salvage 出来的 tool_use 参数可能残缺，
// 一律不执行；合成失败结果保证 assistant tool_use ↔ user tool_result 仍成对（对话 well-formed）。
const TRUNCATED_TOOL_OUTPUT = "tool call truncated by output limit; not executed";

// 参数不可修复（M20）：同样不执行，tool_result 携带模型可见的稳定错误文案。
const MALFORMED_TOOL_OUTPUT = "malformed tool arguments";

function isTruncationStop(stopReason: string | undefined): boolean {
  return stopReason === "max_tokens" || stopReason === "length";
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// stream error 事件 → JS Error（携带结构化错误字段，供韧性层分类/退避）。
function streamErrorFromEvent(ev: StreamEvent): Error & LlmErrorMeta {
  const err = new Error(ev.error || "llm stream error") as Error & LlmErrorMeta;
  if (ev.errorType !== undefined) err.errorType = ev.errorType;
  if (ev.httpStatus !== undefined) err.httpStatus = ev.httpStatus;
  if (ev.retryAfterMs !== undefined) err.retryAfterMs = ev.retryAfterMs;
  if (ev.requestId !== undefined) err.requestId = ev.requestId;
  if (ev.errorBody !== undefined) err.errorBody = ev.errorBody;
  return err;
}

// content 块数组的纯文本投影（text 块按序拼接；与 session.messageTextOf 同语义）。
function contentTextOf(content: ContentBlock[]): string {
  const texts: string[] = [];
  for (const block of content) {
    if (block.type === "text") texts.push(block.text);
  }
  return texts.join("\n");
}

// ---- prompt-cache warming（M16-a，§20.3）----
// 最后一次成功请求的快照：warming 必须重放**同一** system/tools/messages 前缀
//（逐字节），因此保留构造后的 body 对象本身，而不是从历史重建。
interface LastRequestSnapshot {
  url: string;
  headers: string[];
  body: Record<string, unknown>;
  model: string;
  wire: LlmWire;
  /** 成功请求所用 route（warming 前按 credential 现刷新鉴权头；body 保持逐字节一致）。 */
  route: ModelRoute;
  /** 请求成功时刻（engine:runtime.now，毫秒）：用于最老可暖年龄/空闲上限判定。 */
  at: number;
}

let lastRequest: LastRequestSnapshot | null = null;

// 已评估为划算的 warming 计划（无计划 = null）。idleSince 是 run 落定时刻：
// 续暖链持续到空闲上限（CACHE_WARMING_MAX_IDLE_AGE_MS）即停，避免为弃用会话烧钱。
interface WarmingContext {
  request: LastRequestSnapshot;
  promptTokens: number;
  evaluation: CacheWarmingEvaluation;
  idleSince: number;
  /** run 取消信号：空闲期 abort（长活宿主主动取消）中断在途 warming 并撤掉定时器。 */
  signal: AbortSignal;
}

let warmingContext: WarmingContext | null = null;
/** 在途定时器句柄；null = 未武装。 */
let warmingTimer: number | null = null;
/** 最近一次武装的延迟（取消后仍保留，供观测/集成读取）。 */
let warmingDelayMs: number | null = null;

// body.thinking → isCacheWarmingReplayable 的入参形状（非法形状按无 thinking 处理）。
function thinkingOf(
  body: Record<string, unknown>,
): { type: string; budget_tokens?: number } | undefined {
  const raw = body.thinking;
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.type !== "string") return undefined;
  const out: { type: string; budget_tokens?: number } = { type: record.type };
  if (typeof record.budget_tokens === "number") out.budget_tokens = record.budget_tokens;
  return out;
}

// prompt 前缀 token 数 = 本轮全部 prompt token（未命中输入 + cache read + cache write）。
// cacheWrite1h 是 cacheWrite 的子集（Anthropic 扩展），不重复计。
function promptTokensOf(usage: Usage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function cancelCacheWarmingTimer(): void {
  if (warmingTimer === null) return;
  clearTimeout(warmingTimer);
  warmingTimer = null;
}

/**
 * 取消在途 warming 定时器（幂等）。exit/abort 前调用：定时器参与会话 drain，
 * 若不取消会让单次 CLI run 一直等到 TTL 临近才退出。已评估的 warming 计划保留
 *（triggerCacheWarming 可显式执行；长活宿主也可重启调度）。
 */
export function cancelCacheWarmingSchedule(): void {
  cancelCacheWarmingTimer();
}

/** warming 调度/计划的观测面（探针与长活宿主集成用；纯读取）。 */
export interface CacheWarmingStatus {
  enabled: boolean;
  /** 最后请求的 thinking 形态是否可重放（budget-based thinking → false）。 */
  replayable: boolean;
  /** 是否已有划算的 warming 计划（economics 达标且可重放）。 */
  planned: boolean;
  /** 定时器是否在途（exit 取消后为 false，但计划仍在）。 */
  timerArmed: boolean;
  /** 最近一次武装的延迟毫秒；未计划/过早 ttl 为 null。 */
  delayMs: number | null;
  /** 计划对应的 prompt 前缀 token 数；无计划为 0。 */
  promptTokens: number;
  /** 计划对应的期望净收益；无计划为 null。 */
  expectedSavings: number | null;
  /** 计划对应的经济学建议；无计划为 null。 */
  action: "warm" | "stop" | null;
}

export function cacheWarmingStatus(): CacheWarmingStatus {
  const request = lastRequest;
  const replayable =
    request !== null &&
    request.wire === "anthropic-messages" &&
    CACHE_RETENTION !== "none" &&
    isCacheWarmingReplayable({ thinking: thinkingOf(request.body) });
  const context = warmingContext;
  return {
    enabled: CACHE_WARMING_ENABLED,
    replayable,
    planned: context !== null,
    timerArmed: warmingTimer !== null,
    delayMs: warmingDelayMs,
    promptTokens: context !== null ? context.promptTokens : 0,
    expectedSavings: context !== null ? context.evaluation.expectedSavings : null,
    action: context !== null ? context.evaluation.action : null,
  };
}

function armWarmingTimer(delayMs: number): void {
  cancelCacheWarmingTimer();
  warmingDelayMs = delayMs;
  warmingTimer = setTimeout(() => {
    warmingTimer = null;
    void runScheduledWarming();
  }, delayMs);
}

/**
 * run 落定后启动 warming 计划（agent loop 内部调用；默认关时 no-op）。
 * 门槛依次为：显式开启 / 有 cache 断点 / 最后请求可重放 / 经济学达标 / TTL 足够长。
 */
function startCacheWarming(lastUsage: Usage | undefined, signal: AbortSignal): void {
  cancelCacheWarmingTimer();
  warmingContext = null;
  warmingDelayMs = null;
  if (!CACHE_WARMING_ENABLED || CACHE_RETENTION === "none" || lastRequest === null) return;
  if (lastRequest.wire !== "anthropic-messages") return; // 仅 Anthropic 显式前缀缓存需 warming
  if (lastUsage === undefined || signal.aborted) return;
  if (!isCacheWarmingReplayable({ thinking: thinkingOf(lastRequest.body) })) return;
  const promptTokens = promptTokensOf(lastUsage);
  // 空闲态评估：run 已结束，只有用户回来的概率（0.15）摊薄收益。
  const phase: CacheWarmingPhase = "idle";
  const evaluation = evaluateCacheWarming(promptTokens, phase, CACHE_PRICES);
  if (!evaluation.economicsAvailable || evaluation.action !== "warm") return;
  const delayMs = getCacheWarmingDelayMs(CACHE_TTL_MS);
  if (delayMs === undefined) return;
  warmingContext = {
    request: lastRequest,
    promptTokens,
    evaluation,
    idleSince: now(),
    signal,
  };
  // 空闲期取消：撤掉定时器（在途 warming 由 replayWarming 的 signal 中断）。
  signal.addEventListener("abort", () => {
    cancelCacheWarmingTimer();
  });
  armWarmingTimer(delayMs);
}

// 定时器触发：先做年龄守卫（过期请求不再暖），成功后按空闲上限决定是否续暖。
async function runScheduledWarming(): Promise<void> {
  const context = warmingContext;
  if (context === null) return;
  if (context.signal.aborted) return;
  if (now() - context.request.at > CACHE_WARMING_MAX_AGE_MS) return;
  const result = await performCacheWarming();
  if (result === null) return;
  const current = warmingContext;
  if (current === null || current.signal.aborted) return;
  // 空闲过久：放弃续暖（缓存自然过期；用户回来时按普通 miss 处理）。
  if (now() - current.idleSince >= CACHE_WARMING_MAX_IDLE_AGE_MS) return;
  const nextDelayMs = getCacheWarmingDelayMs(CACHE_TTL_MS);
  if (nextDelayMs === undefined) return;
  armWarmingTimer(nextDelayMs);
}

/** warming 执行结果（trigger 返回值与 cache_warm 事件同源）。 */
export interface CacheWarmResult {
  usage: Usage;
  promptTokens: number;
  expectedSavings: number;
}

// 执行一次重放：不重试；成功落盘 usage（kind:"cache_warm"）并 emit 观察事件。
// 失败只 emit cache_warm_error（暖缓存是尽力而为，绝不影响主 run）。
async function performCacheWarming(): Promise<CacheWarmResult | null> {
  const context = warmingContext;
  if (context === null) return null;
  if (context.signal.aborted) return null;
  if (now() - context.request.at > CACHE_WARMING_MAX_AGE_MS) return null;
  try {
    await ensureRouteCredentialFresh(context.request.route);
    const headers = llmHeaders(context.request.route);
    const { usage } = await replayWarming(
      context.request.url,
      headers,
      context.request.body,
      { signal: context.signal },
    );
    session.appendUsage(spath, {
      kind: "cache_warm",
      provider: "anthropic",
      model: context.request.model,
      usage,
    });
    emit("cache_warm", {
      promptTokens: context.promptTokens,
      expectedSavings: context.evaluation.expectedSavings,
      usage,
    });
    return {
      usage,
      promptTokens: context.promptTokens,
      expectedSavings: context.evaluation.expectedSavings,
    };
  } catch (e) {
    emit("cache_warm_error", { message: errorMessage(e) });
    return null;
  }
}

/**
 * 显式触发一次 warming（探针/长活宿主集成面）：取消在途定时器后立即重放。
 * 无计划（未开启 / 不可重放 / 经济学不达标）→ null，不发任何请求。
 * 不自动续排定时器——手动触发是一次性的，避免探针退出时被新定时器持有 drain。
 */
export async function triggerCacheWarming(): Promise<CacheWarmResult | null> {
  cancelCacheWarmingTimer();
  return performCacheWarming();
}

// tool_use 参数解析（M20）：流收束后统一走容错层（严格 → 修复 → 拒绝）。截断 turn 与
// malformed 都不执行，但参数仍用于观察面/落盘展示：可解析则给出（截断可能已修复），
// 否则回落空对象——assistant tool_use 的 input 必须是合法 JSON 形状。
function displayedToolInput(parsed: ToolArgsParse): unknown {
  return parsed.ok ? parsed.value : {};
}

async function streamTurn(
  messages: ChatMessage[],
  usage: UsageAccumulator,
  scope: RunScope,
  turn: number,
  buildBody: BodyBuilder,
  route: ModelRoute,
): Promise<{
  assistant: AssistantMessage;
  toolCalls: FinalizedToolCall[];
}> {
  // 每轮请求前凭证刷新检查（oauth 近过期 → refresh 写回；刷新不改变请求体字节）。
  await ensureRouteCredentialFresh(route);
  // 请求体只构造一次：重试重发同一字符串 → 前缀逐字节一致（§20.3 缓存硬不变量）。
  // 构造器确定性（无时间戳/随机数/尝试计数），messages 在尝试间不得变更。
  // 降级切换是新的 streamTurn 调用：新模型 → 新 body（sanctioned 缓存重置）。
  const requestBody = buildBody(messages, route);
  const body = JSON.stringify(requestBody);
  // 401 强制 refresh 重试只允许一次（防循环刷新/重试）。
  let refreshed401 = false;
  const credentialProvider = route.credential ?? "";
  // 登录态失效事件：每次 streamTurn 至多一次（401 refresh 失败 / 重试后仍 401）。
  // 同时给在途错误打 authExpired 标（降级链不切模型：凭证问题不是模型问题）。
  let loginExpiredEmitted = false;
  const emitLoginExpired = (e: unknown): void => {
    if (loginExpiredEmitted || credentialProvider === "") return;
    loginExpiredEmitted = true;
    emit("login", { state: "expired", provider: credentialProvider });
    if (e !== null && typeof e === "object") (e as { authExpired?: boolean }).authExpired = true;
  };

  for (let attempt = 1; ; attempt++) {
    let text = "";
    let textIndex = -1;
    const toolCallAcc = new ToolCallAccumulator();
    // 流级重试边界（§20.3）：首个非空 delta 即「已提交输出」——此后失败默认不重试、不降级
    // （重放会静默丢弃用户已见内容并重新生成：内容可能不同、成本翻倍、UI 闪烁）。
    let committed = false;
    // Anthropic extended thinking 块（按 contentIndex 归并；thinking_delta 仅展示流如
    // OpenAI reasoning summary 没有 thinking_start，不进入可回放块）。
    const thinkingBlocks = new Map<number, { text: string; signature: string; redactedData: string }>();
    const finalizedThinking: Array<{ contentIndex: number; block: ContentBlock }> = [];
    // OpenAI Responses 等 provider 的协议级回放状态（provider_state 块随 assistant 消息落盘）。
    const providerStates: Array<{ provider: string; items: unknown[] }> = [];
    let stopReason = "end_turn";
    emit("message_start", { role: "assistant" });
    let unregisterAbort: (() => void) | null = null;
    try {
      const stream = chat({
        url: routeUrl(route),
        headerList: llmHeaders(route),
        wire: routeWire(route),
        body,
        includeRaw: Boolean(cfg.debug),
      });
      // run 取消 → 显式中断在途传输（挂起的 next() reject "aborted"；已结束的流幂等无害）。
      // retry 之间解绑，监听不随尝试次数累积（引擎 signal 只有注册面，无 remove）。
      unregisterAbort = scope.onAbort(() => {
        stream.cancel();
      });
      for await (const rawEvent of stream) {
        // llm/stream（waterfall，M14-b）：逐事件观察/变换；无注册 → 原事件直通。
        const streamDecision = await hooks.waterfall<
          LlmStreamEvent,
          LlmStreamDecision | undefined
        >(HOOK_LLM_STREAM, { event: rawEvent }, () => undefined);
        const ev = streamDecision !== undefined ? streamDecision.event : rawEvent;
        if (cfg.debug) emit("raw_event", { type: ev.type, raw: ev.raw });
        usage.observe(ev);
        if (!committed && isCommittedOutputEvent(ev)) committed = true;
        if (ev.type === "text_delta") {
          if (textIndex < 0 && typeof ev.contentIndex === "number") textIndex = ev.contentIndex;
          text += ev.text || "";
          emit("message_update", { delta: ev.text || "" });
        } else if (ev.type === "thinking_start") {
          thinkingBlocks.set(ev.contentIndex ?? 0, { text: "", signature: "", redactedData: "" });
        } else if (ev.type === "thinking_delta") {
          emit("reasoning_update", { delta: ev.text || "" });
          const acc = thinkingBlocks.get(ev.contentIndex ?? 0);
          if (acc !== undefined) acc.text += ev.text || "";
        } else if (ev.type === "thinking_end") {
          const idx = ev.contentIndex ?? 0;
          const acc = thinkingBlocks.get(idx) ?? { text: "", signature: "", redactedData: "" };
          if (ev.signature) acc.signature = ev.signature;
          if (ev.redactedData) acc.redactedData = ev.redactedData;
          thinkingBlocks.delete(idx);
          if (acc.redactedData !== "") {
            finalizedThinking.push({
              contentIndex: idx,
              block: { type: "redacted_thinking", data: acc.redactedData },
            });
          } else {
            finalizedThinking.push({
              contentIndex: idx,
              block: {
                type: "thinking",
                thinking: acc.text,
                ...(acc.signature !== "" ? { signature: acc.signature } : {}),
              },
            });
          }
        } else if (ev.type === "toolcall_start") {
          // 按 contentIndex 归并（并行工具调用块可交错：start0…start1…end0…end1）。
          // engine:llm 在 toolcall_start 恒携带 toolCallId/toolName（adapter 恒填，EventToJS 非空才写）
          toolCallAcc.start(ev.contentIndex ?? 0, ev.toolCallId as string, ev.toolName as string);
        } else if (ev.type === "toolcall_delta") {
          toolCallAcc.delta(ev.contentIndex ?? 0, ev.text || "");
        } else if (ev.type === "toolcall_end") {
          toolCallAcc.end(ev.contentIndex ?? 0);
        } else if (ev.type === "provider_state") {
          if (ev.provider && ev.providerData) {
            try {
              const items: unknown = JSON.parse(ev.providerData);
              if (Array.isArray(items) && items.length > 0) {
                providerStates.push({ provider: ev.provider, items });
              }
            } catch {
              // 畸形 provider 状态忽略：退回从 neutral 块重建请求体
            }
          }
        } else if (ev.type === "usage") {
          if (ev.stopReason) stopReason = ev.stopReason;
        } else if (ev.type === "error") {
          throw streamErrorFromEvent(ev);
        }
      }
      // message_end 移交 main() 落盘后发行（B-4：携 entryId——live assistant 行的
      // 稳定可解析 id；本处 text 局部量由返回的 assistant content 块重建）

      // M20：流收束后统一解析参数（严格 → 尾部修复 → 拒绝）。修复成功的调用可执行；
      // malformed 由 agent loop 合成失败 tool_result（不执行）。assistant content 的
      // tool_use.input 必须是合法 JSON：不可救时落 {}（错误面在 tool_result）。
      const toolDrafts = toolCallAcc.finish();
      const finalized = toolDrafts.map(
        (tc): FinalizedToolCall => ({
          id: tc.id,
          name: tc.name,
          argsJson: tc.argsJson,
          args: parseToolArgs(tc.argsJson),
        }),
      );
      // 按 contentIndex 排序组装 assistant content（thinking 块必须在 text/tool_use 之前，
      // 保持与 Anthropic 响应块序一致，工具循环回传签名块时不被重排）。
      const ordered: Array<{ contentIndex: number; seq: number; block: ContentBlock }> = [];
      let seq = 0;
      for (const item of finalizedThinking) {
        ordered.push({ contentIndex: item.contentIndex, seq: seq++, block: item.block });
      }
      if (text) {
        ordered.push({
          contentIndex: textIndex >= 0 ? textIndex : -1,
          seq: seq++,
          block: { type: "text", text },
        });
      }
      for (let i = 0; i < finalized.length; i++) {
        const tc = finalized[i];
        ordered.push({
          contentIndex: toolDrafts[i].contentIndex,
          seq: seq++,
          block: {
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: displayedToolInput(tc.args),
          },
        });
      }
      ordered.sort((a, b) => a.contentIndex - b.contentIndex || a.seq - b.seq);
      const content: ContentBlock[] = ordered.map((item) => item.block);
      for (const state of providerStates) {
        content.push({ type: "provider_state", provider: state.provider, items: state.items });
      }
      // 成功一次请求 = 该前缀已进入缓存：留作 warming 的字节一致重放源（M16-a）。
      // 只记成功响应：失败/降级尝试的 body 可能未建缓存，重放无意义。
      lastRequest = {
        url: routeUrl(route),
        headers: llmHeaders(route),
        body: requestBody,
        model: route.model,
        wire: routeWire(route),
        route,
        at: now(),
      };
      // assistant 消息记录**物理模型**（route.model，虚拟名已解析）——resume/审计可见
      // 该响应实际由哪个模型产生。
      return {
        assistant: { role: "assistant", content, model: route.model, stopReason },
        toolCalls: finalized,
      };
    } catch (e) {
      // 取消：不归类、不重试——交给 agent loop 走 aborted 收尾（signal 是唯一判据）。
      if (scope.aborted) throw e;
      // 流错误 / transport 错误统一分类（优先结构化 errorType/httpStatus，缺失回退文案）。
      // 先用原文案分类与征求 hook；只有真正走流级边界抑制时才 markStreamedOutput（加
      // 「not retried」前缀）——溢出例外会被 compaction 重放，不能带与行为相反的前缀。
      const message = errorMessage(e);
      const meta = errorMetaOf(e);
      // agent/request-error（waterfall，M14-b）：listener 可覆盖 retry/abort/throw；
      // 无注册 → undefined → 沿用默认策略（未提交输出时与 M11 分类逐位一致）。
      const errorDecision = await hooks.waterfall<
        RequestErrorEvent,
        RequestErrorDecision | undefined
      >(HOOK_REQUEST_ERROR, { error: message, attempt, turn, streamedOutput: committed }, () => undefined);
      const action = errorDecision !== undefined ? errorDecision.action : undefined;
      if (action === "abort") {
        scope.abort(); // 交给 loop 走 aborted 优雅收尾（不归类、不重试）
        throw e;
      }
      if (action === "throw") throw e;
      // HTTP 401：route 绑定凭证时强制 refresh 一次并重试（同一 body；token 在头里
      // 现取，重试自动带新 token；本次 streamTurn 只允许一次，防循环）。
      const isUnauthorized =
        meta.httpStatus === 401 ||
        /\b(?:HTTP|status(?:_code)?)\s*[:=]?\s*401\b/i.test(message);
      if (isUnauthorized && !refreshed401 && !committed && credentialProvider !== "") {
        refreshed401 = true;
        try {
          await ensureFresh(credentialProvider, { force: true });
        } catch {
          emitLoginExpired(e);
          throw e; // 刷新失败：沿用原 401 错误路径（不再重试；authExpired 打标不降级）
        }
        usage.discardTurn();
        if (scope.aborted) throw new Error("aborted");
        emit("retry", { attempt, reason: "http_401_refresh", delayMs: 0, streamedOutput: false });
        continue;
      }
      // 已强制 refresh 后仍 401：登录态失效（单次 streamTurn 至多一次），照原路径收尾
      //（错误打 authExpired 标：终途 throw 的正是本对象，降级链据此不切模型）。
      if (isUnauthorized && refreshed401) emitLoginExpired(e);
      if (action === "retry") {
        // listener 显式要求重试：意图优先于流级边界，仍受 maxRetries 约束（不给出无限重试面）；
        // 耗尽后上抛原错误。
        if (attempt > RETRY_POLICY.maxRetries) throw e;
        const delayMs = retryDelayMs(attempt, RETRY_POLICY, meta.retryAfterMs);
        emit("retry", { attempt, reason: message, delayMs, streamedOutput: committed });
        usage.discardTurn(); // 失败尝试的半截用量不计入 turn（成功尝试从头累计）
        await sleep(delayMs);
        if (scope.aborted) throw new Error("aborted"); // 退避期间取消：不再重发
        continue; // 同一 body 重发；text/toolCalls/stopReason 为新尝试的局部状态
      }
      const cls = classifyError(message, meta.httpStatus, meta.errorType, meta.errorBody);
      if (cls === "overflow") {
        // 溢出重试无意义：交给上层上下文恢复（M12 compactAndReload）。**溢出是流级重试边界的
        // 明文例外**（§20.3）：compaction 改变的是上下文而非盲重放，是已提交输出后唯一有意义
        // 的恢复路径；committed 时仍保留 streamedOutput 标记（观测/审计可辨）并随事件透出，
        // 文案保持原始溢出原因（不带「not retried」前缀）。
        const overflowErr = new Error("context_overflow: " + message) as Error & LlmErrorMeta;
        if (committed) overflowErr.streamedOutput = true;
        emit("context_overflow", { message, streamedOutput: committed });
        throw overflowErr;
      }
      if (committed) {
        // 已提交输出：即便可重试也不自动重放（不切模型、不重发）。错误打标 streamedOutput
        // （message 加可辨识前缀，原文案保留）；下游默认不重试、不降级。
        const err = markStreamedOutput(e);
        emit("retry_suppressed", { attempt, reason: errorMessage(err), streamedOutput: true });
        throw err;
      }
      if (cls === "retryable" && attempt <= RETRY_POLICY.maxRetries) {
        const delayMs = retryDelayMs(attempt, RETRY_POLICY, meta.retryAfterMs);
        emit("retry", { attempt, reason: message, delayMs, streamedOutput: false });
        usage.discardTurn(); // 失败尝试的半截用量不计入 turn（成功尝试从头累计）
        await sleep(delayMs);
        // 退避 sleep 本身无取消面（引擎 sleep 是单次定时器）；醒来立即检查，取消后绝不重发。
        if (scope.aborted) throw new Error("aborted"); // 退避期间取消：不再重发
        continue; // 同一 body 重发；text/toolCalls/stopReason 为新尝试的局部状态
      }
      throw e; // fatal 或重试耗尽（未提交输出）：沿用既有致命路径，原错误不打标
    } finally {
      if (unregisterAbort !== null) unregisterAbort();
    }
  }
}

// 单 turn 的模型降级（M15-c）：streamTurn 在重试耗尽（retryable）或 fatal 后，若降级链
// 还有未尝试模型，则切换 active route 并以新物理 model 重建请求重放本 turn。
//   - overflow 走 compaction（M12），不是降级；run 取消由 agent loop 收尾。
//   - 已提交输出后的失败（streamedOutput 标记）不降级：换模型重放同样会静默替换用户已见内容。
//   - tried 单调累积 → 每个模型每 run 最多尝试一次，降级有界无环。
//   - 模型切换是 sanctioned 缓存重置（§20.3）：emit model_fallback 并落盘路由态；
//     同一模型内部的 retry 仍由 streamTurn 重发字节一致 body（M11）。
async function streamTurnWithFallback(
  messages: ChatMessage[],
  usage: UsageAccumulator,
  scope: RunScope,
  turn: number,
  buildBody: BodyBuilder,
): Promise<{ assistant: AssistantMessage; toolCalls: FinalizedToolCall[] }> {
  for (;;) {
    try {
      return await streamTurn(messages, usage, scope, turn, buildBody, activeRoute);
    } catch (e) {
      if (scope.aborted) throw e; // 取消：不归类、不降级
      // 已提交输出（流级重试边界）：不切模型重放——用户已见内容不可静默替换。
      if (errorMetaOf(e).streamedOutput === true) throw e;
      // 登录态失效不降级：凭证问题不是模型问题（换到带其它凭证的模型会让用户
      // 误以为仍在原模型上对话——登录卡已提示重新登录，turn 走 fatal 收尾）。
      if (errorMetaOf(e).authExpired === true) throw e;
      const message = errorMessage(e);
      const meta = errorMetaOf(e);
      // 溢出不是降级信号（M12 compact-and-retry 处理）；streamTurn 的 overflow 前缀
      // 与 classifyError 双保险。
      if (classifyError(message, meta.httpStatus, meta.errorType, meta.errorBody) === "overflow" || isContextOverflowError(e)) throw e;
      const next = router.nextFallback(activeModel, router.triedModels());
      if (next === null) throw e; // 降级链耗尽（或未配置）：上抛原错误走 fatal 路径
      const nextRoute = router.resolve(next);
      assertSupportedRoute(nextRoute); // 配错的 route 立即暴露（不静默重试）
      const from = activeModel;
      router.markTried(from);
      router.setActive(next);
      activeModel = next;
      activeRoute = nextRoute;
      configureSubagentLlm(subagentLlmConfig(nextRoute)); // task 工具跟随降级后的物理 route
      configureMcpLlmRoute(nextRoute); // MCP sampling 桥跟随降级后的物理 route
      // 降级跨重试窗口保持有界：先落盘状态（latest 即当前），再发观察事件。
      saveRouterState(spath, router.state());
      emit("model_fallback", { from, to: next, reason: message });
      usage.discardTurn(); // 失败模型的半截用量不计入 turn（新模型从头累计）
    }
  }
}

// 每 turn 用量核算落点（§20.4）：usage AgentEvent（业务观测面）+ engine:obs 指标
// （进程级 counter/gauge；usage entry 落盘延后到 M10）。
function configuredContextWindowNumber(): number | undefined {
  const raw: unknown = cfg.contextWindow;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function recordUsage(turn: number, usage: UsageAccumulator): Usage {
  const turnUsage = usage.endTurn();
  const total = usage.total;
  const turnHitRate = cacheHitRate(turnUsage);
  emit("usage", {
    turn,
    ...turnUsage,
    hitRate: turnHitRate,
    total: { ...total, hitRate: cacheHitRate(total) },
  });
  // 上下文占用（每次 usage 事件后追加；window 未知则省略该字段但事件照发）。
  const contextWindow = activeRoute.contextWindow ?? configuredContextWindowNumber();
  const contextEvent: Record<string, unknown> = {
    used: promptTokensOf(turnUsage),
    model: activeRoute.model,
  };
  if (contextWindow !== undefined) contextEvent.window = contextWindow;
  emit("context_usage", contextEvent);
  inc("llm.input_tokens", turnUsage.input);
  inc("llm.output_tokens", turnUsage.output);
  inc("llm.cache_read_tokens", turnUsage.cacheRead);
  inc("llm.cache_write_tokens", turnUsage.cacheWrite);
  gauge("llm.cache_hit_rate", turnHitRate);
  return turnUsage;
}

// ---- 上下文管理（M12）：阈值压缩 / 溢出恢复（§20.3 compaction = sanctioned 前缀重写）----

function compactionOptions(reason: string, route: ModelRoute, lastUsage?: Usage): CompactionOptions {
  const options: CompactionOptions = {
    keepRecentTokens: KEEP_RECENT_TOKENS,
    model: route.model,
    url: routeUrl(route),
    headerList: llmHeaders(route),
    wire: routeWire(route),
    reason,
  };
  if (lastUsage !== undefined) options.lastUsage = lastUsage;
  return options;
}

// 执行一次压缩并重载活跃消息；未压缩/失败 → undefined（失败以观测事件留痕，不抛——
// 调用方决定降级：阈值路径继续本 turn，溢出路径保留原错误）。
// 压缩尝试结果三态：compacted（成功压缩并重载）/ noop（无可切/无可归纳，未发摘要请求，
// 非 LLM 失败，不计入失败熔断）/ failed（摘要请求异常，计入失败熔断）。
type CompactionAttemptOutcome = "compacted" | "noop" | "failed";

async function compactAndReload(
  reason: string,
  route: ModelRoute,
  lastUsage?: Usage,
): Promise<{ outcome: CompactionAttemptOutcome; messages?: ChatMessage[] }> {
  try {
    await ensureRouteCredentialFresh(route);
    const result = await compactSession(spath, compactionOptions(reason, route, lastUsage));
    if (!result.compacted) return { outcome: "noop" };
    emit("compaction", {
      reason,
      tokensBefore: result.tokensBefore,
      firstKeptEntryId: result.firstKeptEntryId,
    });
    const reloaded = session.loadContext(spath);
    // project_context 压缩重注入：摘要重写后指令全文以尾部 meta-user 消息重新公告
    //（<harness type="project_instructions"> 通道；system 段不受压缩影响，这里是
    // 面向压缩后注意力的 belt-and-braces）。注入即落盘（append-only custom_message，
    // 与 harness_reminder 同构）：resume / 下次压缩重建活序列后公告仍在 wire 历史；
    // 同字节内容已在重建序列（保留段恰含上次公告）→ 跳过，不重复投喂。
    const announcement = projectInstructionsAnnouncement(systemInputs().instructions);
    if (
      announcement !== null &&
      !reloaded.some((m) => m.role === "user" && m.content === announcement.content)
    ) {
      session.appendCustomMessage(spath, {
        customType: PROJECT_INSTRUCTIONS_CUSTOM_TYPE,
        content: announcement.content,
      });
      reloaded.push(announcement);
    }
    return { outcome: "compacted", messages: reloaded };
  } catch (e) {
    emit("compaction_error", { reason, message: errorMessage(e) });
    return { outcome: "failed" };
  }
}

// 溢出信号：streamTurn 对 M11 分类为 overflow 的错误统一抛 "context_overflow: ..."。
function isContextOverflowError(e: unknown): boolean {
  return errorMessage(e).startsWith("context_overflow:");
}

// input/quotes（P0b-2）：可重入入口的 turn 输入（routes.startTurn 注入）；缺省时
// 回落 cfg.input（CLI 单 run）。run 内语义逐位不变。
async function main(input?: string, quotes?: unknown): Promise<void> {
  const sid = session.meta(spath)?.id ?? "";
  emit("agent_start", { traceId: traceId(), session: sid });
  // M8-a observability：agent loop 根 span（父 = 引擎会话根 session）→ 每 turn 一个
  // agent.turn span；工具批次的 tool.execute span 显式挂 turn（并发下仍为兄弟），
  // llm.chat span 由 C++ 引擎在 chat() 内开启（隐式父 = 当前活动 span）。
  const loopSpan = startSpan("js.agentLoop", { session: sid });
  const usage = new UsageAccumulator(); // turn/session 用量核算（§20.4）
  // M13-b 控制流作用域：signal 贯穿 stream / tools / hooks；extensions 经 control.js 的
  // currentRunScope() 拿到同一队列与 controller（hook 内可 abort）。
  const scope = new RunScope();
  setCurrentRunScope(scope);
  const pending = scope.pending;
  // 停靠架领取：上一 run 落定停靠的待发条目并入本 run 活动队列（不丢队列、不传参）。
  if (!parkedQueue.isEmpty) {
    pending.importQueued(parkedQueue.exportQueued());
    parkedQueue.clearQueued();
    emit("queue", { items: pending.listQueued() });
  }
  let loopOk = true;
  try {
    // 路由态恢复（M15-c）：同一会话续跑沿用上次选中模型（含降级后的模型）；缺失/坏数据
    // → 从 cfg.model 起步。tried 按 run 重置：降级有界性不跨 run 锁死已尝试模型。
    router.restore(loadRouterState(spath));
    // 从思考目录缓存补齐路由（缓存存在时 opencode-go/* 等虚拟名可直接命中；异步刷新
    // 到达后会经 subscribeCatalog 再合并并重解析）。
    router.mergeRoutes(loadThinkingRoutesSync());
    activeModel = router.activeModel ?? MODEL;
    router.resetTried();
    activeRoute = router.resolve(activeModel);
    assertSupportedRoute(activeRoute);
    configureSubagentLlm(subagentLlmConfig(activeRoute)); // resume 路由态同步到 task 工具
    configureMcpLlmRoute(activeRoute); // MCP sampling 桥与当前物理 route 同源

    // history-seeded 子 agent（M22）：task(inherit_history:true) 经该读取器拿父活序列快照
    //（compaction/pre-step 替换 messages 后闭包仍读到最新绑定）；run 结束清空。
    configureSubagentParentHistory(() => messages);
    // todo reminder（M24）：与运行时上下文同属**尾部 meta-user** 注入（§20：动态内容绝不
    // 进 system/tools 前缀）。in-memory、不落盘——resume 时从 custom entry 重读重建。
    // 同一清单内容只注入一次（reminder 字节确定性 → 去重）；清单更新后只把新 reminder
    // 追加到尾部（append-only），已提交前缀逐字节不变 → prompt cache 不 churn。
    // 双条件去重：内容与上次注入相同，且该消息仍在活序列里（pre-step 可能整体替换
    // messages，compaction 会从盘重建活序列——此时需重新注入到新尾部）。
    // 磁盘读门控：清单只在本进程 todo_write 成功时变化（todoRevision），未变则复用
    // run 启动快照；避免长会话每 turn 全量解析会话 JSONL。
    let todoItems = readTodos(spath);
    let todoRevisionSeen = todoRevision();
    let todoReminderKey = "";
    const injectTodoReminder = (): void => {
      if (todoRevision() !== todoRevisionSeen) {
        todoItems = readTodos(spath);
        todoRevisionSeen = todoRevision();
      }
      const reminder = buildTodoReminder(todoItems);
      if (reminder === null) {
        todoReminderKey = ""; // 清单清空：允许同内容清单日后重新注入
        return;
      }
      const content = String(reminder.content);
      if (
        content === todoReminderKey &&
        messages.some((m) => m.role === "user" && m.content === content)
      ) {
        return;
      }
      messages.push(reminder);
      todoReminderKey = content;
    };
    // 最后一次成功 turn 的用量（阈值估算的已计量前缀基；压缩后清空；全零 usage 不作基线）。
    let lastTurnUsage: Usage | undefined;
    // 压缩熔断守卫（run 级）：连续失败 / rapid-refill 双熔断，触发后本 run 停用压缩并
    // emit compaction_disabled——thinking 是交互场景，压缩异常降级不杀会话（ZCode 抛错
    // 终止 run 的语义在此收敛为降级；下一 run 从初始状态重置）。
    const guard = initialCompactionGuardState();
    // 溢出恢复每 run 只用一次（M12：compact-and-retry 一次为限）。
    let overflowRecoveryAttempted = false;
    // turn 输入（P0b-2）：交互式入口经 routes.startTurn(text, quotes) 传入；CLI 单
    // run 沿用 cfg.input。quotes（UI 篇 §10 schema）以引用块文本追加进同一 user
    // 消息（conversation_quote 语义：引用文本 + 锚点定位行；精确 prompt 形态归
    // 总装期对齐）。content 保持 string：落盘/缓存路径与既有形状逐位一致。
    // 发送即上屏（fix6）：user 消息**先落盘 + 先发行 user 事件**——loadContext/流式
    // 任一后续失败时行已在转录与 JSONL，UI 的 user 行与错误横幅只见真实失败；
    // prompt 装配序不变（仍排在 loadContext 之后入活序列）。
    const turnInput: string | undefined = input ?? cfg.input;
    const userTurn: ChatMessage | null = turnInput
      ? session.buildUserTurnMessage(turnInput, quotes)
      : null;
    if (userTurn !== null) {
      // B-2：turn_start 先于 user 发行（评审 B-2 真实发送序 user→turn_start 会让
      // 归约器「最后一行是 header」复用守卫不命中而双开轮头）——发行序与 mock/
      // 契约一致，turn 1 的轮头在 main() 开轮处开，turn loop 内不再重发（见下）。
      emit("turn_start", { turn: 1 });
      // B-4：emit 随落盘发行并携 entryId（session.appendMessage 返回的 entry id，
      // 与 JSONL 记录同源）——live user 行 rowId 即会话 entry id，edit/fork 立即可解析。
      const userEntryId = session.appendMessage(spath, userTurn);
      emit("user", {
        text: turnInput,
        quotesJson: JSON.stringify(Array.isArray(quotes) ? quotes : []),
        entryId: userEntryId,
      });
    }

    // loadContext 纯读盘：已含上面先落盘的 userTurn（评审 S1：落盘提前后再 push
    // 会向模型双份投喂用户输入——push 随落盘提前退役）
    let messages = session.loadContext(spath); // resume：从盘恢复活跃分支
    // 运行时上下文（M14-b）：动态内容（日期/cwd）只进**尾部 meta-user 消息**，不进 system
    // 前缀（§20.2）。date 在 run 启动时固定（RUN_DATE），且每 run 只注入一次（in-memory，
    // 不落盘），因此本 run 的后续 turn 前缀逐字节稳定、system 缓存永不 churn。
    messages.push(
      buildRuntimeContextMessage({ date: RUN_DATE, cwd: session.meta(spath)?.cwd ?? "" }),
    );
    // 启动即注入当前 todo 清单（resume / compaction 后由 latest custom entry 恢复）；
    // 本 run 内清单变化时，turn loop 在下次请求前把新 reminder 追加到尾部。
    injectTodoReminder();

    // system prompt 每 run 装配一次（system-prompt/assemble waterfall → buildSystemPrompt）；
    // 跨 turn 复用同一字符串，system 前缀恒字节稳定（§20 硬不变量）。段级观测（轻量一行：
    // 段名 + chars/4 估算；与 compaction 同口径）。
    const { sections: promptSections } = systemInputs();
    const systemPrompt = await assembleSystemPrompt(promptSections);
    log(
      "info",
      "system-prompt sections: " +
        promptSections
          .map((section) => section.name + "~" + estimateTokens(section.text) + "t")
          .join(" ") +
        " total~" +
        estimateTokens(systemPrompt) +
        "t",
    );

    // 工具装载态（M14-b）：initialTools = 本 run 首个请求的 tools 数组（缓存前缀，永不改变）；
    // 后续增删以 append-only delta 表达。pendingToolDelta 只在下一次请求体构造时消费一次
    // （重试重放已序列化的同一 body 字符串）。
    const toolTracker = new ToolStateTracker(tools);
    let pendingToolDelta: { additions: AnthropicTool[]; removals: string[] } | null = null;
    const buildBody: BodyBuilder = (currentMessages, route) => {
      const deltaNotice = pendingToolDelta;
      pendingToolDelta = null;
      // reasoning effort（set_effort 会话存活期即时生效：cfg.reasoningEffort 由
      // dispatch 运行期改写，每次请求现取；off/未设/非法 = 不注入 thinking/reasoning）。
      // OpenCode 目录 quirk 在请求层生效：抑制 reasoning / 档位裁剪 / enable_thinking /
      // cacheRetention long→short。
      const wire = routeWire(route);
      const quirk = requestQuirksFor(route.credential, route.model, {
        effort: cfg.reasoningEffort,
        cacheRetention: CACHE_RETENTION,
      });
      const budget = effortBudgetOf(quirk.effort);
      const reasoningEffort = effortReasoningOf(quirk.effort);
      const deltas =
        toolTracker.diverged || deltaNotice !== null
          ? {
              initialTools: [...toolTracker.initialTools],
              additions: deltaNotice !== null ? deltaNotice.additions : [],
              removals: deltaNotice !== null ? deltaNotice.removals : [],
            }
          : undefined;
      // Anthropic 要求 max_tokens > thinking.budget_tokens；OpenAI reasoning 未开启时
      // 用 agent 缺省上限（8192），避免 provider 兜底 1024 在推理模型上截断。
      const maxTokens =
        budget !== undefined
          ? budget + 4096
          : wire === "anthropic-messages"
            ? undefined
            : DEFAULT_OPENAI_AGENT_MAX_TOKENS;
      return buildRequestForWire({
        wire,
        model: route.model, // 物理模型（虚拟名已由 router.resolve 解析）
        messages: currentMessages,
        system: systemPrompt,
        tools: [...toolTracker.currentTools],
        maxTokens,
        thinking: budget !== undefined ? { type: "enabled", budget_tokens: budget } : undefined,
        reasoningEffort,
        cacheRetention: quirk.cacheRetention,
        ...(quirk.enableThinking ? { extra: { enable_thinking: true } } : {}),
        ...(deltas !== undefined ? { toolDeltas: deltas } : {}),
      });
    };

    // 落盘 + 进活跃序列（assistant / tool_result / steering / follow-up 共用）。
    // 返回 entry id（B-4：user 行事件随落盘携 entryId）。
    const appendPersisted = (message: ChatMessage): string => {
      const entryId = session.appendMessage(spath, message);
      messages.push(message);
      return entryId;
    };
    // steering drain：只在安全边界调用——完整工具批结果已落盘之后的下一次模型请求前，
    // 或自然停止点（无待配对 tool_calls）。纯尾部追加，绝不插在 assistant tool_calls 与
    // tool_result 之间（§20.3 缓存不变量）。P3-H：drain 后推 queue 快照（面板随 drain
    // 收敛清空，与 dispatch 入队侧的推送对称）。user 事件随落盘发行（fix6：drain 的
    // 待发消息送达时行即时上屏，与快照回放同词汇）。
    const emitUserRows = (queued: readonly QueuedDrainItem[], ids: readonly string[]): void => {
      for (let i = 0; i < queued.length; i++) {
        const item = queued[i];
        if (typeof item.message.content !== "string") continue; // tool_result 块不属 user 行
        // B-4：随落盘发行并携 entryId（与 JSONL 记录同源，live 行可解析）；quotesJson 携带
        // 条目入队时冻结的批注（可见正文 text 不含 wire 的 <quote> 块，与 turn 输入同构）。
        emit("user", {
          text: item.text,
          quotesJson: JSON.stringify(item.quotes ?? []),
          entryId: ids[i],
        });
      }
    };
    const drainSteering = (): number => {
      const queued = pending.drainSteering();
      const ids = queued.map((item) => appendPersisted(item.message));
      emitUserRows(queued, ids);
      if (queued.length > 0) emit("queue", { items: pending.listQueued() });
      return queued.length;
    };
    // follow-up drain：只在自然停止点调用；非空 → loop 继续（用户「再说一句」语义）。
    const drainFollowUp = (): number => {
      const queued = pending.drainFollowUp();
      const ids = queued.map((item) => appendPersisted(item.message));
      emitUserRows(queued, ids);
      if (queued.length > 0) emit("queue", { items: pending.listQueued() });
      return queued.length;
    };
    let abortEmitted = false;
    // aborted 事件恰一次（loop 边界与 stream/tool 收尾可能都观察到同一取消）。
    const emitAborted = (turn: number, phase: string): void => {
      if (abortEmitted) return;
      abortEmitted = true;
      emit("aborted", { turn, phase });
    };

    // agent/turn-end 载荷（提醒通道观测输入；./reminders.js 消费）：本 turn 工具批投影
    //（doom 签名观测；空数组 = 无工具 turn / 截断批前的合成路径见各自调用点）+ 活跃
    // 消息序列 + 最近成功 usage（混合估算基线）+ 当前生效窗口（route 声明优先）。
    const turnEndPayload = (calls: SignatureCall[]) => ({
      turn,
      calls,
      messages,
      usage: lastTurnUsage,
      contextWindow: currentContextWindow(),
    });
    // 数据驱动循环（M13-b）：不再有固定轮数上限。停止条件：
    //   1) 无 tool_calls 且 steering/follow-up 队列已空（自然停止）；
    //   2) abort（每 run 一个 AbortSignal）；
    //   3) opt-in 安全上限 cfg.maxTurns（> 0 才启用；缺省 0 = 不限）。
    // 收敛主约束是提醒流（./reminders.js 的 <harness> 预算/doom 尾部提醒，非阻塞）；
    // doom 守卫为 warning 语义，不再 break（历史断路语义见 ./control.js 守卫注释）。
    let turn = 1;
    for (; ; turn++) {
      if (scope.aborted) {
        emitAborted(turn, "loop_boundary");
        break;
      }
      if (MAX_TURNS > 0 && turn > MAX_TURNS) {
        emit("max_turns", { turn: turn - 1, maxTurns: MAX_TURNS });
        break;
      }
      // pre-step（waterfall，M3-b1）：listener 可改写 messages（决策的 messages 即本 turn
      // 请求体 + loop 活跃序列；transcript 不回写）或 reject 优雅停；无注册 → enter 直通
      // （行为与 M3-a 逐位一致）。
      const pre = await hooks.waterfall<PreStepEvent, PreStepDecision>(
        HOOK_PRE_STEP,
        { messages, turn },
        () => ({ kind: "enter", messages }),
      );
      if (pre.kind === "reject") {
        // 优雅停：本 turn 不发请求，循环外 agent_end 照常（agent_hooks 契约）。
        // 轮头必须先结算再 break（三轮评审阻断项 7）：turn 1 的 turn_start 已在
        // main() 开轮处先于 user 发行（B-2），直接 break 会让归约器轮头永久开放
        //（durationMs<0），且下一 run 同 turnId 的 turn_start 幂等并进死头。
        // 与自然停止同词汇：turn_end + hook 观察；turn>1 时本 turn 的 turn_start
        // 尚未发行（pre-step 先于开轮），turn_end 对不存在的轮头是幂等空操作。
        emit("turn_end", { turn });
        await hooks.emit(HOOK_TURN_END, turnEndPayload([]));
        break;
      }
      messages = pre.messages;
      if (scope.aborted) {
        emitAborted(turn, "pre_step");
        break;
      }

      // 阈值压缩（M12+ 混合估算）：工具批结果落盘后的下一 turn 请求前判定。压缩是
      // sanctioned 前缀重写（摘要请求 cacheRetention:none，不污染正常 turn 的 prompt
      // cache）；小上下文不触发 → 正常 turn 的请求体逐字节不变（§20 缓存不变量）。
      // 阈值按当前 activeRoute 的 contextWindow 计算（缺省回落全局 CONTEXT_WINDOW）；
      // reserve = max(cfg.reserveTokens（既有语义：预留输出/思考空间，作下限保护）,
      // outputReserveTokens（ZCode preflight-v1：min(maxOutput||32K, max(21K, 8%×win)))）,
      // 夹到 window-1 避免阈值恒真。
      // 估算为混合口径（真实事故回归：bailian/deepseek wire 不回传 usage → 旧门控下
      // 估算基线恒为 0，compaction 永不触发）：
      //   - lastTurnUsage 有效（非全零，见 isUsableContextUsage）→ 已计量前缀基 + 尾部
      //     chars/4 增量；
      //   - 无效/缺失 → 全量 chars/4 估算——任何情况下检查都要能触发。
      // stale usage（压缩/编辑之前）在 Steer 结构上不存在：lastTurnUsage 是 run 内存态、
      // 压缩后清空（下方两处赋 undefined）；有效性判定聚焦零 usage。
      const effectiveContextWindow = currentContextWindow();
      const effectiveReserve = Math.min(
        Math.max(
          parseIntCfg(cfg.reserveTokens, 16384, 0),
          outputReserveTokens(effectiveContextWindow),
        ),
        effectiveContextWindow - 1,
      );
      const baselineUsage = isUsableContextUsage(lastTurnUsage) ? lastTurnUsage : undefined;
      if (
        COMPACTION_ENABLED &&
        !compactionDisabled(guard) &&
        shouldCompact(
          estimateContextTokens(messages, baselineUsage),
          effectiveContextWindow,
          effectiveReserve,
        )
      ) {
        // rapid-refill 判定：上次压缩后不足 3 个工具轮又再触发 → 连续计数；达 3 次
        // 熔断拦下（本 run 停用压缩 + 事件），不再继续压缩循环。
        const refill = evaluateRapidRefill(guard);
        if (refill.blocked) {
          emit("compaction_disabled", {
            reason: "rapid_refill",
            consecutiveRapidRefills: refill.consecutive,
          });
        } else {
          const attempt = await compactAndReload("threshold", activeRoute, lastTurnUsage);
          if (attempt.outcome === "compacted" && attempt.messages !== undefined) {
            recordCompactionSuccess(guard, refill.consecutive);
            messages = attempt.messages;
            lastTurnUsage = undefined; // 旧 usage 计量的是压缩前前缀，不再作已计量基
            // 保守 microcompact：压缩后仍贴近 auto-compact 阈值时清旧工具结果
            //（append-only，通常 no-op）；触发门 = min(0.9×阈值, 阈值−2K)，恒低于
            // 摘要重写线（ZCode buildDefaultMicrocompactThreshold 映射）。
            const cleared = microcompact(spath, {
              contextWindow: effectiveContextWindow,
              maxContextTokens: microcompactThresholdTokens(
                autoCompactThresholdTokens(effectiveContextWindow, effectiveReserve),
              ),
            });
            if (cleared > 0) emit("microcompact", { cleared });
          } else if (attempt.outcome === "failed") {
            // 只有 LLM 层失败计入连续失败熔断；noop（无可切）不是失败。
            recordCompactionFailure(guard);
            if (compactionDisabled(guard)) {
              emit("compaction_disabled", {
                reason: "consecutive_failures",
                consecutiveFailures: guard.consecutiveFailures,
              });
            }
          }
        }
      }
      if (scope.aborted) {
        emitAborted(turn, "compaction");
        break;
      }

      // 工具装载变更（M14-b，§20.2）：请求前重算活跃工具集；变化时——
      //   1) 落盘 custom_message（wire 可见的 append-only delta 块，resume/compaction 后仍在
      //      历史里）+ system entry（toolsAdded/toolsRemoved，M10 结构化工具态）；
      //   2) 把 delta 消息追加到活跃序列尾部（此刻尾部必为尚未发送的新 user 内容：工具批
      //      结果 / steering / 用户输入，归一后仍是同一尾部 user 消息 → 已缓存前缀不动）；
      //   3) 下一次请求体 /tools 恒取 initialTools，增删只以尾部块表达。
      const toolDelta = toolTracker.update(allTools());
      if (toolDelta.changed) {
        const notice = buildToolDeltaMessage(toolDelta.added, toolDelta.removed);
        if (notice !== null) {
          session.appendCustomMessage(spath, { customType: "tool_delta", content: notice.content });
          messages.push(notice);
        }
        const systemEntry: SystemAgentMessage = {
          role: "system",
          content: "",
          toolsRemoved: toolDelta.removed.map((name) => ({ name })),
          toolsAdded: toolDelta.added.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.input_schema,
          })),
        };
        session.appendMessage(spath, systemEntry);
        pendingToolDelta = { additions: toolDelta.added, removals: toolDelta.removed };
        emit("tool_loadout_changed", {
          added: toolDelta.added.map((tool) => tool.name),
          removed: toolDelta.removed,
        });
      }

      // todo reminder（M24）：读取会话最新清单；与上次注入不同（或活序列已被
      // pre-step/compaction 替换）才在**尾部**追加。纯尾部追加 → 缓存前缀字节不变。
      injectTodoReminder();

      const turnSpan = startSpan("agent.turn", { turn });
      let turnOk = true;
      try {
        // B-2：turn 1 的轮头已在 main() 开轮处先于 user 发行，loop 内不重发
        //（无输入的 CLI run 仍由 loop 开轮）。
        if (turn > 1 || userTurn === null) emit("turn_start", { turn });
        await hooks.emit(HOOK_TURN_START, { turn });
        if (scope.aborted) {
          turnOk = false;
          emitAborted(turn, "turn_start");
          break;
        }
        let outcome: Awaited<ReturnType<typeof streamTurn>>;
        try {
          // 降级封装（M15-c）：retryable 耗尽 / fatal 且有 fallback → 切模型重放本 turn。
          outcome = await streamTurnWithFallback(messages, usage, scope, turn, buildBody);
        } catch (e) {
          // 取消：不重试、不归类；part 用量作废，agent 以 aborted 事件优雅收尾。
          if (scope.aborted) {
            usage.discardTurn();
            turnOk = false;
            emitAborted(turn, "stream");
            break;
          }
          // 溢出恢复（一次为限）：compact-and-retry。压缩失败/二次溢出 → 原错误路径。
          // 熔断已停用时不再尝试压缩（原错误照常上抛——熔断语义不豁免溢出恢复）。
          if (
            !COMPACTION_ENABLED ||
            overflowRecoveryAttempted ||
            compactionDisabled(guard) ||
            !isContextOverflowError(e)
          )
            throw e;
          overflowRecoveryAttempted = true;
          const attempt = await compactAndReload("overflow", activeRoute, lastTurnUsage);
          if (attempt.outcome !== "compacted" || attempt.messages === undefined) throw e;
          if (scope.aborted) {
            usage.discardTurn();
            turnOk = false;
            emitAborted(turn, "overflow_recovery");
            break;
          }
          messages = attempt.messages;
          lastTurnUsage = undefined;
          // 溢出恢复成功同样清失败计数（不参与 rapid-refill 判定）。
          recordCompactionSuccess(guard, 0);
          // 活序列已从盘重建（旧 in-memory reminder 不在其中）→ 重新尾部注入。
          injectTodoReminder();
          usage.discardTurn(); // 失败尝试的半截用量不计入 turn
          try {
            outcome = await streamTurnWithFallback(messages, usage, scope, turn, buildBody);
          } catch (retryError) {
            // 重试流同样可取消：不得落到 fatal 路径。
            if (scope.aborted) {
              usage.discardTurn();
              turnOk = false;
              emitAborted(turn, "stream");
              break;
            }
            throw retryError;
          }
        }
        const { assistant, toolCalls } = outcome;
        // B-4：assistant 落盘后 message_end 携 entryId 发行（live assistant 行
        // rowId 即会话 entry id，run 落定后 fork 立即可解析；事件词汇/载荷语义
        // 不变，仅发行点从 streamTurn 流收束处移到落盘之后）。
        const assistantEntryId = session.appendMessage(spath, assistant);
        messages.push(assistant);
        emit("message_end", {
          role: "assistant",
          stopReason: assistant.stopReason,
          text: contentTextOf(assistant.content),
          entryId: assistantEntryId,
        });
        lastTurnUsage = recordUsage(turn, usage);

        if (toolCalls.length === 0) {
          emit("turn_end", { turn });
          await hooks.emit(HOOK_TURN_END, turnEndPayload([])); // 空批 → doom 守卫自复位
          // turn-stopping（serial，M3-b1）：{continue:true}（steer）→ 继续下一 turn；
          // undefined/无表态 → 数据驱动停止（既有行为）。
          const stop = await hooks.serial<TurnStoppingEvent, TurnStoppingDecision | undefined>(
            HOOK_TURN_STOPPING,
            { turn, messages },
          );
          if (scope.aborted) {
            turnOk = false;
            emitAborted(turn, "turn_stopping");
            break;
          }
          // 自然停止点是安全边界（无待配对 tool_calls）：steering 与 follow-up 都只做尾部
          // 追加。队列非空 / hook 要求继续 → 再跑一 turn；否则真正结束。
          const steered = drainSteering();
          const followed = drainFollowUp();
          if ((stop && stop.continue === true) || steered > 0 || followed > 0) continue;
          break;
        }

        // 截断安全（M11）：输出触顶且带 tool_use 时，salvage 参数可能被静默截断，不执行任何
        // 工具；改为合成失败 tool_result（仍发 tool_execution_start/end 观察事件），保证
        // assistant tool_use ↔ user tool_result 成对，模型可在下一 turn 基于错误面重试。
        if (isTruncationStop(assistant.stopReason)) {
          const truncatedCalls = toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            args: displayedToolInput(tc.args),
          }));
          for (const c of truncatedCalls) {
            emit("tool_execution_start", {
              toolCallId: c.id,
              toolName: c.name,
              args: c.args,
              ...approvalEventField(),
            });
            emit("tool_execution_end", {
              toolCallId: c.id,
              toolName: c.name,
              result: { output: TRUNCATED_TOOL_OUTPUT, isError: true },
              isError: true,
            });
          }
          const truncatedResults: session.ToolResultBlock[] = truncatedCalls.map((c) => ({
            type: "tool_result",
            tool_use_id: c.id,
            content: TRUNCATED_TOOL_OUTPUT,
            is_error: true,
          }));
          const truncatedMsg: ChatMessage = { role: "user", content: truncatedResults };
          session.appendMessage(spath, truncatedMsg);
          messages.push(truncatedMsg);
          // 合成失败批同样是完整工具批：计入 rapid-refill 的工具轮计数。
          recordToolTurn(guard);
          emit("turn_end", { turn });
          await hooks.emit(HOOK_TURN_END, turnEndPayload(truncatedCalls));
          if (scope.aborted) {
            turnOk = false;
            emitAborted(turn, "truncated_batch");
            break;
          }
          // doom 观测/提醒已由 turn-end 钩子（./reminders.js，warning 语义）完成：不再断路。
          // 合成批也是完整工具批（tool_use ↔ tool_result 已配对）：可安全 drain steering。
          drainSteering();
          continue;
        }

        // 工具批次（M3-b2）：runBatch 按 hints DAG 调度——无冲突调用并发（有界滚动池），
        // 冲突调用串行；结果恒按模型调用序收敛。per-call 事件经回调在实际起跑/终态时发
        // （并发下 start/end 交错，per-call 配对不变）；tool_result 落盘仍单条 user 消息、
        // 模型序（持久化形状不变）。单调用批次退化为一次 dispatch（行为与串行逐位一致）。
        // M13-b：signal 下传每调用（Bash 中途 abort 整组 kill；未启动调用立即 aborted 结算）。
        // M20：args.ok=false（malformed 且修复不可救）的调用不进入 dispatch/execute——先按
        // 模型序合成失败结果并成对发 start/end 观察事件；有效调用照常进入批次调度，
        // 完成后把两路结果按模型序拼回（tool_use ↔ tool_result 恒成对且同序）。
        const calls = toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          args: displayedToolInput(tc.args),
        }));
        const results: ToolResult[] = new Array(toolCalls.length);
        const executable: Array<{ id: string; name: string; args: unknown }> = [];
        const executableIndex: number[] = [];
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          if (tc.args.ok) {
            executable.push(calls[i]);
            executableIndex.push(i);
            continue;
          }
          const malformed: ToolResult = { output: MALFORMED_TOOL_OUTPUT, isError: true };
          emit("tool_execution_start", { toolCallId: tc.id, toolName: tc.name, args: {}, ...approvalEventField() });
          emit("tool_execution_end", {
            toolCallId: tc.id,
            toolName: tc.name,
            result: malformed,
            isError: true,
          });
          results[i] = malformed;
        }
        const batchResults = await runBatch(executable, {
          spanParentId: turnSpan,
          signal: scope.signal,
          onCallStart: (c) => {
            emit("tool_execution_start", {
              toolCallId: c.id,
              toolName: c.name,
              args: c.args,
              ...approvalEventField(),
            });
          },
          onCallEnd: (c, result) => {
            emit("tool_execution_end", { toolCallId: c.id, toolName: c.name, result, isError: result.isError });
          },
        });
        for (let k = 0; k < executableIndex.length; k++) results[executableIndex[k]] = batchResults[k];
        const toolResults: session.ToolResultBlock[] = toolCalls.map((tc, i) => ({
          type: "tool_result",
          tool_use_id: tc.id,
          // 普通工具 = 纯文本 output（既有形状）；rich content（如 image）= text + 图像块数组。
          content: toolResultContent(results[i]),
          is_error: results[i].isError,
        }));
        const toolMsg: ChatMessage = { role: "user", content: toolResults };
        session.appendMessage(spath, toolMsg);
        messages.push(toolMsg);
        // 完整工具批落盘：计入 rapid-refill 的工具轮计数（压缩后不足 3 个工具轮又
        // 再触发压缩 → 连续 refill，达 3 次熔断，见守卫声明处）。
        recordToolTurn(guard);
        emit("turn_end", { turn });
        await hooks.emit(HOOK_TURN_END, turnEndPayload(calls));
        // 取消：本批（可能含合成的 aborted 结果）已落盘 → tool_use ↔ tool_result 配对完整，
        // 已持久化前缀零改写；直接优雅收尾。
        if (scope.aborted) {
          turnOk = false;
          emitAborted(turn, "tool_batch");
          break;
        }
        // doom 观测（提醒语义）：连续同签名调用在 turn-end 观测点由 ./reminders.js 计数，
        // 达阈值发 doom_loop（warning，每情节恰一次）并在下一 pre-step 注入
        // <harness type="doom"> 提醒；循环不再因 doom 断路，收敛靠提醒流 + opt-in maxTurns。
        // 完整工具批 → 下一次模型请求前 drain steering（中途改道的唯一插入点，永远在尾部）。
        drainSteering();
      } catch (e) {
        turnOk = false;
        throw e;
      } finally {
        endSpan(turnSpan, {}, turnOk ? "ok" : "error");
      }
    }
    // 收尾前最终检查：取消可能恰落在最后一个 turn 的收尾窗口（自然停止 / doom 判定后）。
    if (scope.aborted) emitAborted(turn, "run_end");
    emit("agent_end", { messages: messages.length });
    // 用量刷新（仅 Go 订阅）：agent_end 后当前 activeRoute 属 opencode-go 且已登录时
    // 拉一次用量并 emit opencode_usage（观测面，失败不阻断收尾）。fire-and-forget：
    // 不阻塞 interactive run 收尾/下一条输入（in-flight 由 close abort/settle 兜底）。
    void maybeRefreshGoUsageAfterAgentEnd(activeRoute).catch(() => {});
    // run 落定后的空闲 warming 计划（M16-a）：仅显式开启 + 可重放 + 经济学达标才武装
    // 定时器；abort 结束的 run 不暖（前缀未必完整/用户已离开）。定时器参与 drain，
    // 单次 CLI run 由顶层 exit 前取消（长活宿主自行决定保活）。
    if (!scope.aborted) startCacheWarming(lastTurnUsage, scope.signal);
  } catch (e) {
    loopOk = false;
    throw e;
  } finally {
    // MCP 传输回收（M15-b）：stdio 子进程 kill + reap（HTTP 无长活资源）；幂等，失败已内部记录。
    await closeMcpServers();
    // 停靠架换手：紧贴 scope 清空前的无 await 原子段（换手前队列属主恒为 scope.pending，
    // 换手后恒为 parkedQueue；export 后清空 pending，以免 await/换手窗口双持有）。
    parkedQueue.clearQueued();
    parkedQueue.importQueued(pending.exportQueued());
    pending.clearQueued();
    emit("queue", { items: parkedQueue.listQueued() });
    setCurrentRunScope(undefined); // run 结束：扩展拿不到已死作用域
    configureSubagentParentHistory(null); // M22：父历史读取器不跨 run 残留
    endSpan(loopSpan, {}, loopOk ? "ok" : "error");
  }
}

// exit() 只标记会话结束（不中断 JS 执行）：单一出口，避免 fatal 路径的 exit(1)
// 又被末尾 exit(0) 覆盖（进程退出码必须反映失败）。

// ---- 可重入业务入口（P0b-2，接线方案 §3.2/§5）----
// cfg.interactive === "1"（交互式长活会话，宿主 StartEntry）时：onCommand 接
// control dispatcher 的 routes——空闲 user_message → startTurn 开新 turn（单次 run
// main 语义逐位不变，turn 间保持存活）；运行态 user_message/steer/follow_up 沿既有
// 双队列（dispatch.ts 只入队不直插）；abort → RunScope.abort；close → 会话收尾
// （入口 promise 落定 = 会话结束，恢复期以同一 sessionPath 重开走 JSONL 快照）。
// 导出 __postCommand 供探针/测试直驱（与 onCommand 同一路径）。
let __interactiveRoutes: DispatchRoutes | undefined;
export function __postCommand(json: string): { ok: boolean; queued?: string; error?: string } {
  if (__interactiveRoutes === undefined) return { ok: false, error: "not_interactive" };
  return handleCommand(json, __interactiveRoutes);
}

if (cfg.interactive === "1") {
  let busy = false;
  const waiting: Array<{ text: string; quotes?: unknown }> = [];
  const runTurn = (text: string, quotes?: unknown): void => {
    // dispatcher 保证空闲态才调用；防御性兜底：极端竞态窗口（run 收尾清 scope 与
    // busy 复位之间的投递）排队补跑，绝不丢消息。
    if (busy) {
      waiting.push({ text, quotes });
      return;
    }
    busy = true;
    void main(text, quotes)
      .catch((e: unknown) => {
        // 单 run 失败不杀会话：fatal 事件透出（failed 分类），回到空闲继续接客。
        emit("fatal", { message: String(e), stack: (e as Error).stack });
      })
      .finally(() => {
        busy = false;
        const next = waiting.shift();
        if (next !== undefined) runTurn(next.text, next.quotes);
      });
  };
  let closeResolve: () => void = () => {};
  const closed = new Promise<void>((res) => {
    closeResolve = res;
  });
  // 业务广告命令面（P0c，dispatch.ts get_commands 接线）：只声明有业务模块支撑的
  // 能力（compaction / router 模型路由 / session 分支），不假装更多；执行命令化接线
  // 归后续 PR，宿主 ThinkingLink 与本地内建合并出 suggest `/` 清单。
  const advertisedCommands = [
    { name: "compact", detail: "压缩上下文（compaction）" },
    { name: "model", detail: "切换模型（router/providers）" },
    { name: "fork", detail: "分叉会话（session 分支）" },
    { name: "login", detail: "登录 Provider" },
  ];
  __interactiveRoutes = {
    startTurn: (text: string, quotes?: unknown) => runTurn(text, quotes),
    close: () => closeResolve(),
    getCommands: () => emit("commands", { items: advertisedCommands }),
    // P3-H queue 面板（契约外运维面）：dispatch 入队/改写/摘除后推待发快照，
    // emit("queue", {items}) 回流宿主 ThinkingLink → queueReady 信号。
    queueList: (items) => emit("queue", { items }),
    // 审批决策回流（P3a）：宿主 ThinkingLink.approve → PostCommand → dispatch →
    // gate.resolve（命中待决请求结算 promise；未命中 false → dispatcher unknown_request）。
    approve: (id: string, decision: string) => approvalGate.resolve(id, decision),
    // 审批模式运行期切换（P3 泳道 J）：宿主 ThinkingLink.setApprovalMode →
    // PostCommand {cmd:"set_approval", mode} → dispatch（已校验合法值）→
    // gate.setMode——会话存活期即时生效，allow_session 记忆跨切换保留。
    setApproval: (mode: "sandbox" | "ask") => approvalGate.setMode(mode),
    // 访问模式二档运行期切换（sendWithMode 面）：宿主 ThinkingLink.setAccessMode →
    // PostCommand {cmd:"set_access", mode} → dispatch（已校验合法值）→
    // gate.setAccessFull——full 审批自动放行、切回 sandbox 恢复 approvalMode 节奏
    // （allow_session 记忆跨切换保留）；围栏 toggle 在宿主 world 侧同拍生效。
    setAccess: (mode: "full" | "sandbox") => approvalGate.setAccessFull(mode === "full"),
  };
  // 宿主命令通道（engine:host）：SessionHandle::PostCommand 注入，worker 线程串行
  // 到达；dispatch 只入队，安全边界 drain 语义全在既有 loop。
  onCommand((json: string) => {
    const result = handleCommand(json, __interactiveRoutes);
    if (result.ok) return;
    // R18 拒绝反馈仅无活动 run 时复用 error 事件：ThinkingLink::applyState 把 error
    // 映射为 busy=false+failed=true，运行态拒绝对话命令（如仅批注无正文→missing_text）
    // 会在 run 仍在跑时翻空闲；运行态保持 main 的静默语义。
    if (currentRunScope() !== undefined) return;
    const cmd = parseCommand(json);
    if (cmd !== null &&
        (cmd.cmd === "send" || cmd.cmd === "user_message" || cmd.cmd === "steer" || cmd.cmd === "follow_up")) {
      emit("error", { message: result.error ?? "command_rejected" });
    }
  });
  // 探针/测试面：模块在 `await closed` 处长活，importer 顶层拿不到模块绑定——
  // 挂到 globalThis（cfg.globalThis.__config 同款惯例）供 hook 回调直驱。
  (globalThis as { __postCommand?: typeof __postCommand }).__postCommand = __postCommand;
  // 首轮种子：CLI prompt 的 cfg.input（与单 run 入口契约一致）作为第一个 turn。
  if (cfg.input) runTurn(cfg.input);
  await closed;
  // 交互会话收尾：warming 定时器不得持有 drain。
  cancelCacheWarmingSchedule();
  exit(0);
} else {
  // CLI demo 单 run 即退出：warming 定时器不得持有 drain（否则进程要等到 TTL 临近）。
  // 长活宿主（sidecar）应在自己的生命周期内调度，而不是依赖本入口的 exit 收尾。
  let failed = false;
  try {
    await main();
  } catch (e) {
    failed = true;
    emit("fatal", { message: String(e), stack: (e as Error).stack });
  }
  cancelCacheWarmingSchedule();
  exit(failed ? 1 : 0);
}
