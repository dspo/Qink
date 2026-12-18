/**
 * 核心会话 runtime：一个 Pi 会话的完整线上语义（docs/pi-harness-protocol.md §3）。
 *
 * 用 SDK 的公开 API 装配（Clean Room：SDK 只用 `.d.ts` 契约与公开导出）：
 * SettingsManager + 共享 ModelRuntime + createAgentSessionServices +
 * createAgentSessionFromServices，再 `bindExtensions({ mode: "rpc", uiContext })`。
 *
 * 信纸（五种消息）的形状以包内类型定义为准，一个字段不改：
 * - 应答：{ id?, type: "response", command, success, data?/error }
 * - 事件：AgentSessionEvent 原样；message_update 只留 usage 与增量
 *   （assistantMessageEvent 去掉 partial；toolcall_start 补 id 与 toolName）
 * - 界面请求：{ type: "extension_ui_request", id, method, …参数 }，
 *   对话类（select/confirm/input/editor）等 `extension_ui_response` 配对。
 */

import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type ExtensionUIContext,
  type InlineExtension,
  type InputSource,
  type RpcCommand,
  type RpcResponse,
  type SlashCommandInfo,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { foldSessionState } from "@steer/pi-contracts";
import type { ContextUsageSnapshot, ModelsBootData, ResourcesBootData, SessionLiveState, SessionLoadout, SubagentLoadoutOverride, ZuJsonAgentSessionEvent } from "@steer/pi-contracts";
import type { LoadoutFaceEdit, LoadoutFaceId } from "@steer/pi-contracts";
import { visiblePromptOf } from "./userselect";
import { hostExtensionsFirst } from "./host-extensions";
import { suggestFiles } from "./files";
import {
  SessionLoadoutState,
  captureLoadoutCatalog,
  captureMcpCatalog,
  emptyLoadoutCatalog,
  modelLevelsOf,
  validateSubagentOverrideFields,
  type LoadoutCatalog,
} from "./loadout";
import type { BootProgressReporter, RuntimeFact, SessionRuntime } from "./mux";
import type { SubagentMirrorSource } from "./subagent-mirror";
import { OFFICIAL_BUILTIN_EXTENSIONS } from "./official";
import { DISPATCH_RULE, promptSectionExtension } from "./prompt-section";
import {
  dispatchExtension,
  readSettledRuns,
  saveSettledRun,
  SubagentManager,
  type SubagentNoteSink,
} from "./subagents";
import { askExtensionEntry, type AskExtensionHost } from "./extensions/ask";
import {
  backgroundTaskManagerFor,
  backgroundTasksExtension,
  type BackgroundTaskManager,
  type BackgroundTaskNoteSink,
} from "./bgtasks";
import { boundedBashExtension, syncBashShellSettings, type BashShellSettings } from "./bounded-bash";
import { quoteProjectionExtension } from "./extensions/quote-projection";
import { packageOutputOptions } from "./package-output";
import { artifactsExtension, ARTIFACTS_RULE } from "./extensions/artifacts";
import {
  queueExtensionEntry,
  queueSurfaceFor,
  type QueueExtensionHost,
  type QueueSteerEntry,
  type QueueSurface,
} from "./extensions/queue";
import { contextExtensionEntry } from "./extensions/context";
import { titleExtensionEntry } from "./extensions/title";
import { todosExtensionEntry } from "./extensions/todos";
import { ContextCompositionTracker, disabledContextComposition } from "./context/tracker";
import { measureContextUsage } from "./context/measure";
import { SessionTitleSurface, type TitleExtensionHost } from "./title/surface";
import {
  AnswerRegistry,
  INTERACTIVE_TOOLS,
  TOOL_RESPONSE_TYPE,
  repairDanglingInteractiveCalls,
} from "./interactions";
import { composeExtensions, ZU_EXTENSIONS } from "./registry";
import { readZuSettings, zuStateDir } from "./settings";
import { clearModelMemory, readModelMemory, writeModelMemory, type ModelMemory } from "./model-memory";
import { applyTodoOp, readPlan, todosRoot } from "./todos/core";
import { PLAN_NOTE_TYPE, PlanSteer, planEditFacts } from "./todos/steer";
import { resolveProjectTrust, type TrustConfirm } from "./trust";
import { UIDialogChannel, registerAttachChannel } from "./ui-channel";

/** 应答里 disposition 的取值：SDK 类型契约有定义，但没从根入口导出，这里照抄字面量 */
type WireQueuedDisposition = "handled" | "queued";
type WirePromptDisposition = WireQueuedDisposition | "started";
/** Model 类型经公开方法签名取（根入口同样不导出 Model） */
type AnyModel = Parameters<AgentSession["setModel"]>[0];

export interface PiRuntimeOptions {
  /** 会话 id（客户端铸造，也写进会话文件名） */
  id: string;
  /** 会话工作目录 */
  cwd: string;
  /** 绑定本会话 id 的输出口（复用器据此加信封） */
  out: (line: string) => void;
  /** 日志走 stderr，不进 stdout */
  log: (line: string) => void;
  /** Pi agent 目录；默认 getAgentDir()（测试把 PI_CODING_AGENT_DIR 指到临时目录） */
  agentDir?: string;
  /** 显式给定信任时不做判定（测试用）；默认走判定流程，需要询问而无通道时按未信任 */
  trusted?: boolean;
  /**
   * 允许在需要判定时经界面确认项目信任。生产入口（main.ts）打开：信任询问
   * 在会话建立之前发出，宿主页面经 confirm 对话框应答。测试与独立运行不传，
   * 保持无界面行为（按未信任）。
   */
  askProjectTrust?: boolean;
  /** 信任询问通道；`assembleServices` 直接消费（attach 注入，测试可给假实现） */
  trustConfirm?: TrustConfirm;
  /**
   * 本会话的宿主 inline 工厂，排在官方内置之后。ask/todos 这类带
   * per-session 状态的扩展由调用方组装（`composeExtensions().factories`）；
   * 静态注册表目前为空，装配点先就绪。
   */
  extensionFactories?: InlineExtension[];
  /** 宿主扩展随行的技能根（`composeExtensions().skillDirs`） */
  additionalSkillPaths?: string[];
  /** 附着进度上报（mux 注入）：models 与 resources 两阶段，见 BootProgressReporter */
  onProgress?: BootProgressReporter;
  /** 测试可注入时钟（lastActiveAt 用）；默认 Date.now */
  now?: () => number;
}

/** 本阶段明确不做的命令：一律回失败应答「未实现」 */
const NOT_IMPLEMENTED: ReadonlySet<string> = new Set([
  "new_session",
  "switch_session",
  "fork",
  "clone",
  "get_fork_messages",
  "cycle_model",
  "cycle_thinking_level",
  "set_steering_mode",
  "set_follow_up_mode",
  "set_auto_compaction",
  "set_auto_retry",
  "abort_retry",
  "bash",
  "abort_bash",
  "export_html",
]);

/**
 * 在途一轮事件行缓存的上限（8 MiB）。超限就放弃缓存且不再重放：重放半截
 * 只会得到一条永远补不全的消息，不如让页面退回「get_entries 快照 +
 * message_end 恢复」。
 *
 * 导出只为防漂移：只读镜像通道（`subagent-mirror.ts`）带一份同值副本（它的模块图
 * 不许碰 Pi SDK），测试断言两处数值相等——相等是纪律，不同步就是 bug。
 */
export const MAX_TURN_BUFFER_BYTES = 8 * 1024 * 1024;

// ── 装配（无 ACP 直供通道） ─────────────
//
// 装配序与 CLI 一致：设置 → 资源装载器（带信任判定）→ 扩展工厂注册 →
// 模型刷新。官方内置扩展（tool-search / mcp）用 `builtin: true` 复刻 CLI
// 语义；codemode 需要 worker/wasm 打包 seam，本发行版不注册（official.ts）。
// 宿主 inline 工厂排在内置之后，再由 `hostExtensionsFirst` 整体前移，压过
// `~/.pi` 里的用户包（同名工具先注册者赢）。
//
// MCP 不做 ACP `mcpServers` 直供通道：官方 `mcp` 扩展自行发现
// `mcp.json` 并按项目信任门控加载。

/** 一个 agent 目录一个 ModelRuntime，全进程共享鉴权与模型表 */
const sharedRuntimes = new Map<string, Promise<ModelRuntime | undefined>>();

/** 等待给定 ModelRuntime 的在途凭据写入完成；单个等待失败不阻断其余收尾。 */
export async function settleModelRuntimeCredentials(
  runtimes: readonly (Pick<ModelRuntime, "settleCredentialWrites"> | undefined)[],
): Promise<void> {
  await Promise.allSettled(runtimes.map((runtime) => runtime?.settleCredentialWrites()));
}

/**
 * 退出前等待共享 ModelRuntime 的在途凭据写入完成（如 OAuth 刷新旋转后的
 * token 落盘）。SDK 只在 AgentSessionRuntime.dispose() 里等；本仓自管会话
 * 生命周期，须在进程收尾显式调用（ModelRuntime.settleCredentialWrites，
 * 1.6.0 起公开）。
 */
export async function settleSharedModelRuntimeCredentials(): Promise<void> {
  const resolved = await Promise.allSettled([...sharedRuntimes.values()]);
  await settleModelRuntimeCredentials(resolved.map((result) => (result.status === "fulfilled" ? result.value : undefined)));
}

function sharedModelRuntime(agentDir: string, log: (line: string) => void): Promise<ModelRuntime | undefined> {
  const existing = sharedRuntimes.get(agentDir);
  if (existing) return existing;
  const created = ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  }).catch((failure: unknown) => {
    log(`model runtime unavailable: ${String(failure)}`);
    return undefined;
  });
  sharedRuntimes.set(agentDir, created);
  return created;
}

/**
 * 装配一个会话跑在其上的 services。导出供 `precedence.test.ts` 用真装载器
 * 验证优先级，生产路径只经 `PiSessionRuntime.attach` 调用。
 * `onResourcesLoaded`：资源装载完成的回调（清单在装载器手里，装配内部发出，
 * attach 接住后在会话建出时补齐 tools/mcps/subagents 三面再桥接为 onProgress
 * 的 resources 阶段——工具清单要读会话注册表），测试不传即无副作用。
 */
export async function assembleServices(
  options: PiRuntimeOptions,
  onResourcesLoaded?: (data: Omit<ResourcesBootData, "tools" | "mcps" | "subagents">) => void,
): Promise<AgentSessionServices> {
  const agentDir = options.agentDir ?? getAgentDir();
  // 信任的判定在装载器发现项目资源后（resourceLoaderReloadOptions）进行，
  // 这样扩展的 project_trust 处理器也能参与；见 trust.ts 的判定顺序。
  // 判定没跑（显式信任或项目无资源）时按「没有需要信任的资源」= 信任
  let trusted = options.trusted ?? true;
  const settingsManager = SettingsManager.create(options.cwd, agentDir, {
    projectTrusted: options.trusted ?? false,
  });
  const modelRuntime = await sharedModelRuntime(agentDir, options.log);
  const services = await createAgentSessionServices({
    cwd: options.cwd,
    agentDir,
    settingsManager,
    ...(modelRuntime ? { modelRuntime } : {}),
    resourceLoaderOptions: {
      // 官方内置在前，宿主工厂随后；重排只动 inline（宿主）这一簇，
      // 内置条目的 builtin 语义不受影响
      ...packageOutputOptions(options.log),
      extensionFactories: [...OFFICIAL_BUILTIN_EXTENSIONS, ...(options.extensionFactories ?? [])],
      extensionsOverride: hostExtensionsFirst,
      ...(options.additionalSkillPaths && options.additionalSkillPaths.length > 0
        ? { additionalSkillPaths: options.additionalSkillPaths }
        : {}),
    },
    ...(options.trusted === undefined
      ? {
          resourceLoaderReloadOptions: {
            resolveProjectTrust: async ({ extensionsResult }): Promise<boolean> => {
              const decision = await resolveProjectTrust({
                cwd: options.cwd,
                agentDir,
                ...(extensionsResult ? { extensionsResult } : {}),
                ...(options.trustConfirm ? { confirm: options.trustConfirm } : {}),
                log: options.log,
              });
              if (decision.required && !decision.trusted) {
                options.log(`project ${options.cwd} 未信任：本地 .pi 设置、扩展、技能与 MCP 服务器未加载`);
              }
              trusted = decision.trusted;
              return decision.trusted;
            },
          },
        }
      : {}),
  });
  for (const diagnostic of services.diagnostics) {
    options.log(`${diagnostic.type}: ${diagnostic.message}`);
  }
  // resources 阶段（上下文 + 技能 + 扩展，SDK 一次 reload 装完，无法更细）：
  // 清单从装载器读，警告与错误今天只走 stderr，这里顺带带给页面
  const extensionsResult = services.resourceLoader.getExtensions();
  onResourcesLoaded?.({
    contextFiles: services.resourceLoader.getAgentsFiles().agentsFiles.map((file) => file.path),
    skills: services.resourceLoader.getSkills().skills.map((skill) => skill.name),
    // 诊断带出处（path = 出错技能的 SKILL.md）：压扁成纯字符串就答不了
    // 「是哪个技能」——Pi TUI 的 Skill warnings 也是连 path 一起显示的
    skillWarnings: services.resourceLoader.getSkills().diagnostics.map((diagnostic) => ({
      ...(diagnostic.path ? { path: diagnostic.path } : {}),
      message: diagnostic.message,
    })),
    extensions: extensionsResult.extensions
      .filter((extension) => !extension.hidden)
      .map((extension) => extension.path),
    extensionErrors: extensionsResult.errors.map((failure) => `${failure.path}: ${failure.error}`),
    trusted,
  });
  return services;
}

/**
 * 按 id 找会话文件（Pi 命名 `<timestamp>_<sessionId>.jsonl`）：
 * 有界行走，取 mtime 最新的一个。
 */
export function findPiSessionFile(sessionId: string, agentDir: string): string | undefined {
  const root = join(agentDir, "sessions");
  let found: string | undefined;
  let foundMtime = 0;
  const suffix = `_${sessionId}.jsonl`;
  const visit = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      const path = join(dir, item.name);
      if (item.isDirectory()) {
        visit(path, depth + 1);
      } else if (item.name.endsWith(suffix)) {
        try {
          const mtime = statSync(path).mtimeMs;
          if (mtime > foundMtime) {
            foundMtime = mtime;
            found = path;
          }
        } catch {
          // 走的时候被删了，跳过
        }
      }
    }
  };
  visit(root, 0);
  return found;
}

// ── 事件的线上形式 ─────────────────────────────────────────────────

/**
 * AgentSessionEvent → ZuJsonAgentSessionEvent：除 message_update 外原样；
 * message_update 只留 usage 与 assistantMessageEvent（去掉 cumulative 的
 * partial；toolcall_start 从 partial 里取工具调用的 id 与 name 补上）。
 * contextUsage 是 Zu 扩展字段（契约 ZuMessageUpdateExtension）：harness 单一
 * 测量源的同口径读数，调用方按节流策略附上；缺省页面保持上一次测量。
 */
export function toWireEvent(event: AgentSessionEvent, contextUsage?: ContextUsageSnapshot): ZuJsonAgentSessionEvent {
  if (event.type !== "message_update") return event;
  const { partial, ...rest } = event.assistantMessageEvent as Record<string, unknown> & { type: string };
  if (rest.type === "toolcall_start" && partial && typeof partial === "object") {
    const contentIndex = (event.assistantMessageEvent as { contentIndex?: number }).contentIndex ?? -1;
    const content = (partial as { content?: Array<{ type?: string; id?: string; name?: string }> }).content;
    const toolCall = contentIndex >= 0 ? content?.[contentIndex] : undefined;
    if (toolCall && toolCall.type === "toolCall" && typeof toolCall.id === "string" && typeof toolCall.name === "string") {
      rest.id = toolCall.id;
      rest.toolName = toolCall.name;
    }
  }
  return {
    type: "message_update",
    usage: (event.message as { usage?: unknown }).usage ?? {},
    assistantMessageEvent: rest,
    ...(contextUsage ? { contextUsage } : {}),
  } as ZuJsonAgentSessionEvent;
}

/** usage 专线上 contextUsage 的测量间隔上限：高频 delta 不逐条重扫会话 */
const CONTEXT_USAGE_RELAY_INTERVAL_MS = 250;

// ── runtime 本体 ───────────────────────────────────────────────────

/**
 * 迟答案注入钩子：作为一条独立的自定义消息进入对话，并唤醒模型去处理答案。
 * attach 与测试共用，形状（customType/content/display/details）是信箱的契约。
 */
export function lateAnswerInjector(
  session: Pick<AgentSession, "sendCustomMessage">,
): (text: string, meta: { toolCallId: string; response: unknown }) => Promise<void> {
  return async (text, meta) => {
    await session.sendCustomMessage(
      {
        customType: TOOL_RESPONSE_TYPE,
        content: [{ type: "text", text }],
        display: true,
        details: meta,
      },
      { triggerTurn: true },
    );
  };
}

/**
 * 计划备注的注入钩子：作为一条 `zu.plan.note` 自定义消息进入对话（display
 * 让用户也看到），`wake` 决定是否顺带开启一轮。形状是面板编辑反向引导的
 * 契约，attach 与测试共用。
 */
export function planNoteInjector(
  session: Pick<AgentSession, "sendCustomMessage">,
): (text: string, options: { wake: boolean }) => Promise<void> {
  return (text, { wake }) =>
    session.sendCustomMessage(
      {
        customType: PLAN_NOTE_TYPE,
        content: [{ type: "text", text }],
        display: true,
      },
      { triggerTurn: wake },
    );
}

/**
 * 计划面板的会话面：`_zu/todos/*` 命令与用户编辑的反向引导。`enabled` 是
 * `todos` 扩展是否装载——关掉后命令仍在（面板还能改存储），但不再引导：
 * 模型已经没有 `todo_list` 可重读。
 */
export interface TodosSurface {
  /** settings.ts 的 `zuStateDir()`：计划落在它下面的 `todos/`。 */
  stateDir: string;
  enabled: boolean;
  steer: PlanSteer;
}

/**
 * 子代理的会话面：`_zu/subagents/*` 命令与 mux 的空闲判定。管理器按会话
 * 组装（attach 时建出），名册/转录/手动派发与 `dispatch` 工具共用同一个
 * 管理器，所以面板看到的就是模型看到的那份事实。
 */
export interface SubagentsSurface {
  manager: SubagentManager;
}

/**
 * 后台任务的会话面：`_zu/tasks/list|read|stop` 命令。管理器按**会话 id**经
 * `backgroundTaskManagerFor` 的进程内注册表建键，生命周期长于 runtime——
 * 休眠/关闭与 loadout 定稿重建（扩展实例重载）都拿到同一个实例，任务与
 * 模型侧读游标不丢；runtime.dispose 只解绑投递口（事件攒到重附着再冲刷）。
 * 后台任务**不计入**忙判定（sleepable/liveState/status 全不看它）——会话
 * 可以带着在跑的任务休眠，这是本能力的目的之一；与 Q36 的子代理语义相反。
 */
export interface TasksSurface {
  manager: BackgroundTaskManager;
}

/**
 * 标题写面构造（attach 与 loadout 重建共用）：关掉 title 扩展时不调用。
 * 权威从会话条目恢复；写入口优先扩展 appendEntry（才发 entry_appended），
 * 镜像原生 sessionName。complete 读会话当前模型（重建后指向新会话）。
 */
function buildTitleSurface(input: {
  session: AgentSession;
  manager: SessionManager;
  titleBridge: TitleExtensionHost;
  log: (line: string) => void;
}): SessionTitleSurface {
  const modelRuntime = input.session.modelRuntime;
  return new SessionTitleSurface({
    entries: input.manager.getEntries(),
    append: (customType, data) => {
      if (input.titleBridge.appendEntry) input.titleBridge.appendEntry(customType, data);
      else input.manager.appendCustomEntry(customType, data);
    },
    mirrorName: (name) => input.session.setSessionName(name),
    ...(modelRuntime
      ? {
          complete: (context: Parameters<typeof modelRuntime.completeSimple>[1], options?: { signal?: AbortSignal }) => {
            const model = input.session.model;
            // 无模型（未配置/切换中）：空应答 → 解析回 null，保留 first_input
            if (!model) return Promise.resolve({ content: [] });
            // 标题是装饰性小请求：限输出上限、思考压到最低档，压成本
            return modelRuntime.completeSimple(model, context, { ...options, maxTokens: 256, reasoning: "minimal" });
          },
        }
      : {}),
    log: input.log,
  });
}

/** 一个会话的计划引导端口：空闲判定、打断、`zu.plan.note` 注入。 */
function todosSurfaceFor(
  session: Pick<AgentSession, "isIdle" | "abort" | "sendCustomMessage">,
  options: PiRuntimeOptions,
  stateDir: string,
  enabled: boolean,
): TodosSurface {
  return {
    stateDir,
    enabled,
    steer: new PlanSteer({
      idle: () => session.isIdle,
      abort: () => session.abort(),
      inject: planNoteInjector(session),
      log: options.log,
    }),
  };
}

/** `_zu/queue/rebuild` 的 entries 校验：{text, images?} 数组；形状不对回 null。 */
function parseQueueEntries(value: unknown): QueueSteerEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries: QueueSteerEntry[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const text = (item as { text?: unknown }).text;
    if (typeof text !== "string") return null;
    const images = (item as { images?: unknown }).images;
    entries.push({ text, ...(Array.isArray(images) ? { images: images as QueueSteerEntry["images"] } : {}) });
  }
  return entries;
}

// ── `_zu/loadout/set` 的形状校验（issue_21）──────────────────────────

/** 六个面在 set 命令上的键（与 contracts 的 SessionLoadout.faces 同名） */
const LOADOUT_FACE_KEYS = ["context", "skills", "tools", "mcps", "extensions"] as const;

type FaceEditParse = { invalid: false; edit?: LoadoutFaceEdit } | { invalid: true };

/** 一面的编辑形状：{ remove?, add? }，各为字符串数组；缺席合法。 */
function faceEditOf(value: unknown): FaceEditParse {
  if (value === undefined) return { invalid: false };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { invalid: true };
  const stringList = (input: unknown): string[] | null => {
    if (input === undefined) return [];
    if (!Array.isArray(input) || !input.every((item) => typeof item === "string")) return null;
    return input as string[];
  };
  const raw = value as { remove?: unknown; add?: unknown };
  const remove = stringList(raw.remove);
  const add = stringList(raw.add);
  if (remove === null || add === null) return { invalid: true };
  return { invalid: false, edit: { remove, add } };
}

type OverridesParse = { invalid: false; overrides?: Record<string, SubagentLoadoutOverride | null> } | { invalid: true };

/** subagent override 形状：名字 → { model?, thinking? } | null；值须是字符串。 */
function overridesOf(value: unknown): OverridesParse {
  if (value === undefined) return { invalid: false };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { invalid: true };
  const overrides: Record<string, SubagentLoadoutOverride | null> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null) {
      overrides[name] = null;
      continue;
    }
    if (typeof entry !== "object") return { invalid: true };
    const raw = entry as { model?: unknown; thinking?: unknown };
    if (raw.model !== undefined && typeof raw.model !== "string") return { invalid: true };
    if (raw.thinking !== undefined && typeof raw.thinking !== "string") return { invalid: true };
    overrides[name] = {
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.thinking !== undefined ? { thinking: raw.thinking } : {}),
    };
  }
  return { invalid: false, overrides };
}

export class PiSessionRuntime implements SessionRuntime {
  readonly id: string;
  readonly cwd: string;
  private readonly out: (line: string) => void;
  private readonly log: (line: string) => void;
  // services 与 session 在 loadout 定稿时整体换新（issue_21）：首条 prompt 前
  // Pi 不落盘，重建无损；换绑面见 rebuildWithLoadout。
  private services: AgentSessionServices;
  private session: AgentSession;
  private readonly uiChannel: UIDialogChannel;
  private answers?: AnswerRegistry;
  private todos: TodosSurface;
  private readonly subagents?: SubagentsSurface;
  private readonly tasks?: TasksSurface;
  private queue?: QueueSurface;
  private title?: SessionTitleSurface;
  private readonly context: ContextCompositionTracker;
  private readonly now: () => number;
  /** 状态根（settings.ts 的 zuStateDir）：todos 与模型选择 sidecar 共用同一派生 */
  private readonly stateDir: string;
  // ── loadout（issue_21）：attach 捕捉的目录 + pending 编辑 + 定稿旗标 ──
  private loadoutCatalog: LoadoutCatalog = emptyLoadoutCatalog();
  private loadoutState = new SessionLoadoutState(emptyLoadoutCatalog());
  private loadoutFinalized = false;
  /** 首条 prompt 并发到达时，重建串行化（第二个 prompt 等第一个定稿完） */
  private loadoutChain: Promise<void> = Promise.resolve();
  // attach 建好的桥/引用，注入到实例供重建换绑（测试直构保持 null，换绑跳过）
  private sessionRef: { session: AgentSession | null } | null = null;
  private servicesRef: { services: AgentSessionServices | null } | null = null;
  private askBridge: AskExtensionHost | null = null;
  private queueHost: QueueExtensionHost | null = null;
  private titleBridge: TitleExtensionHost | null = null;
  // attach 装配输入的存档：重建期 assembleRebuiltServices 用（工厂簇、技能根、
  // 已判定的项目信任——重建不再走询问）
  private rebuildExtensionFactories: InlineExtension[] | null = null;
  private rebuildSkillPaths: string[] | null = null;
  private loadoutTrusted = true;
  /** bounded bash 的可变壳设置：扩展工厂持有同一个对象，attach/rebuild 后回填 */
  private bashShell: BashShellSettings | null = null;
  /** 原始装配选项：todosSurfaceFor 与标题面重建要用（cwd/log 等） */
  private readonly runtimeOptions: PiRuntimeOptions;
  // 首条消息前的选择记忆（issue_9）是否在盘上：置位期间盯着会话文件出现，
  // 一出现就回收 sidecar（SDK 持久化接管）。dispose 不回收——跨重启正是它服务的窗口。
  private modelMemoryLive = false;
  private disposed = false;
  // loadout 重建会换会话对象：重订阅后回填（构造器置初值）
  private unsubscribe: () => void = () => {};
  // 容器行活态（/host channel.state 的 data.live）：最后一轮主 agent 是否以 error 结束，
  // 与最近一次事件的活动时刻。lastTurnFailed 以最后一条 assistant message_end
  // 的 stopReason 重算（error 置位、其余清位），agent_start 清位；
  // aborted / length / 工具报错都不算。
  private lastTurnFailed = false;
  private lastErrorMessage: string | undefined;
  private lastActiveAt: number;
  // 领域事实队列（work* 事件来源）：agent_settled 落定时记录，复用器 drain 取走
  private readonly facts: RuntimeFact[] = [];
  // 在途一轮的事件行缓存（B2：页面重载后重建流式中的消息）。turnRecording
  // 标记窗口：从最近的 agent_start 起，到 agent_settled 止；超限后置 turnCapped，
  // 本轮不再缓存也不再重放
  private turnLines: string[] = [];
  private turnBytes = 0;
  private turnRecording = false;
  private turnCapped = false;
  // usage 专线 contextUsage 的上次测量时刻（≤250ms 节流；终局 done/error 必测）。
  // 初值负无穷而非 0：注入时钟从 0 附近起步时，首条非终局测量不被节流吞掉
  private lastContextUsageAt = Number.NEGATIVE_INFINITY;
  // 打断受理串行链（issue_8 review 意见 1）：覆盖 abort→park→prompt 受理全段，
  // 详见 runInterrupt。降级停靠（queue 扩展被关）的文本镜像与 token：与账本
  // 同款合并/接管纪律，park/restore 同样经此链互斥。
  private interruptChain: Promise<unknown> = Promise.resolve();
  private degradedParked: { steering: string[]; followUp: string[] } | null = null;
  private degradedParkSeq = 0;

  private constructor(
    services: AgentSessionServices,
    session: AgentSession,
    options: PiRuntimeOptions,
    uiChannel?: UIDialogChannel,
    answers?: AnswerRegistry,
    todos?: TodosSurface,
    subagents?: SubagentsSurface,
    queue?: QueueSurface,
    title?: SessionTitleSurface,
    context?: ContextCompositionTracker,
    tasks?: TasksSurface,
  ) {
    this.id = options.id;
    this.cwd = options.cwd;
    this.out = options.out;
    this.log = options.log;
    this.runtimeOptions = options;
    this.services = services;
    this.session = session;
    this.uiChannel = uiChannel ?? new UIDialogChannel(options.out, options.log, `runtime ${options.id}`);
    this.answers = answers;
    this.stateDir = zuStateDir(options.agentDir ?? getAgentDir());
    this.todos = todos ?? todosSurfaceFor(session, options, this.stateDir, true);
    this.subagents = subagents;
    this.tasks = tasks;
    this.queue = queue;
    // 无写面 = title 扩展被关（或测试直构）：自动命名整体不在，改名回落原生
    this.title = title;
    this.now = options.now ?? (() => Date.now());
    // 上下文组成追踪器：attach 先建（扩展工厂闭包引用），测试直构时兜底新建
    this.context = context ?? new ContextCompositionTracker({ now: this.now });
    this.lastActiveAt = this.now();
    // 事件：每个事件一行，经线上形式转换后从本会话的输出口出去；
    // 同时记进在途一轮的缓存，供页面重载后的 open 重放。
    // loadout 重建会换会话对象：处理器只读 this.session，重订阅即可换绑。
    this.unsubscribe = session.subscribe((event: AgentSessionEvent) => this.onSessionEvent(event));
  }

  /** 事件中继（构造器与 loadout 重建共用）：线上转换 + 缓存 + 活态 + 记忆回收 */
  private onSessionEvent(event: AgentSessionEvent): void {
    const line = JSON.stringify(toWireEvent(event, this.measureUsageForRelay(event)));
    this.recordTurnLine(line, event.type);
    this.trackActivity(event);
    // 首条消息落盘（会话文件真正出现；sessionFile 属性在新建时就有值，
    // 只是文件未写）→ 选择记忆交还 SDK 持久化，sidecar 回收
    if (this.modelMemoryLive && this.sessionPersisted()) {
      this.modelMemoryLive = false;
      // 记忆是旁路增强：回收失败（如 Windows 文件占用 EBUSY）只记日志，
      // 绝不能吞掉本帧事件线。残留 sidecar 由 attach 的有文件路径兜底回收。
      try {
        clearModelMemory(this.id, this.stateDir);
      } catch (error) {
        this.log(`回收 ${this.id} 的选择记忆失败（${String(error)}），忽略`);
      }
    }
    this.out(line);
    if (event.type === "agent_settled") {
      // 回合落定：运行中排队的计划备注现在发出。用户自己 abort 的落定
      // 只冲刷不唤醒——用户说停，计划备注不能靠开一轮来推翻它。
      void this.todos.steer.flush(!event.aborted);
    }
  }

  /** 建立或附着：有会话文件就附着，没有就按同一个 id 新建 */
  static async attach(options: PiRuntimeOptions): Promise<PiSessionRuntime> {
    const agentDir = options.agentDir ?? getAgentDir();
    // 信任询问发生在 assembleServices 期间、会话对象建立之前，所以通道先于
    // 装配就位，并让复用器在附着期间把应答直投进来（ui-channel.ts）。
    const uiChannel = new UIDialogChannel(options.out, options.log, `runtime ${options.id}`);
    const unregister = registerAttachChannel(options.id, uiChannel);
    try {
      // 扩展开关每个会话读一次；关掉的扩展连同技能一起不装
      const zuSettings = await readZuSettings(agentDir);
      // 计划存储与扩展条目共用同一个状态根：应用注入 STEER_STATE_DIR 时，
      // 工具、面板通道与自检都落在那个隔离目录。
      const stateDir = zuStateDir(agentDir);
      // 子代理管理器先于装配建出：`dispatch` 的扩展工厂在资源装配期就要
      // 注册工具与交付钩子。主会话与 services 稍后才就位，用可变引用回填。
      const subagentNotes: SubagentNoteSink = { appendEntry: null };
      const sessionRef: { session: AgentSession | null } = { session: null };
      const servicesRef: { services: AgentSessionServices | null } = { services: null };
      const subagentManager = new SubagentManager({
        agentDir,
        stateDir,
        log: options.log,
        captainFor: (id) => {
          const session = sessionRef.session;
          if (!session) return undefined;
          return {
            id,
            path: session.sessionFile ?? "",
            cwd: options.cwd,
            session,
            ...(servicesRef.services ? { services: servicesRef.services } : {}),
          };
        },
        settledRuns: () => readSettledRuns(stateDir),
        saveSettled: (run) => {
          try {
            saveSettledRun(stateDir, run);
          } catch (error) {
            options.log(`subagent index write failed: ${String(error)}`);
          }
        },
        appendCaptainNote: (kind, text, data) => {
          if (subagentNotes.appendEntry) {
            subagentNotes.appendEntry(kind === "dispatch" ? "zu.dispatch" : "zu.delivery", {
              ...(data as object),
              text,
            });
          } else {
            options.log(`captain note (${kind}) before dispatch extension bound: ${text}`);
          }
        },
        projectTrusted: () => servicesRef.services?.settingsManager.isProjectTrusted() ?? options.trusted === true,
      });
      // ask 的宿主引用在装载扩展前就位（扩展工厂在资源装配时就执行，早于
      // 语义桥）。
      const askBridge: AskExtensionHost = { current: null, appendEntry: null };
      const queueHost: QueueExtensionHost = { current: null };
      const titleBridge: TitleExtensionHost = { appendEntry: null };
      // 后台任务的管理器按会话 id 从进程内注册表取：runtime 休眠重附着与
      // loadout 定稿重建都拿到同一个实例（任务与读游标跨它们存活）；条目与
      // 完成通知的投递口由扩展工厂装载时绑定，runtime.dispose 解绑。
      const bgNotes: BackgroundTaskNoteSink = { appendEntry: null, sendMessage: null };
      const tasksManager = backgroundTaskManagerFor(options.id, stateDir, options.log);
      // bounded bash 的壳设置持有对象：扩展工厂先注册工具，services 建出后
      // 再把 settingsManager 的 shellPath / shellCommandPrefix 回填进来。
      const bashShell: BashShellSettings = {};
      // 上下文组成追踪器先于装配建出：context 扩展工厂在资源装配期就要挂
      // 事件钩子；runtime 构造时接同一个实例
      const contextTracker = new ContextCompositionTracker();
      const composed = composeExtensions(
        [...ZU_EXTENSIONS, askExtensionEntry(askBridge), titleExtensionEntry(titleBridge), todosExtensionEntry(options.id, stateDir), queueExtensionEntry(queueHost), contextExtensionEntry(contextTracker)],
        zuSettings,
      );
      // 组合结果就是开关的事实：关掉 todos 后工具、技能与提示节都不在，
      // 但 `_zu/todos/*` 通道仍可用（面板编辑与扩展无关）。
      const todosEnabled = composed.factories.some(
        (factory) => (factory as { name?: string }).name === "zu:todos",
      );
      const queueEnabled = composed.factories.some(
        (factory) => (factory as { name?: string }).name === "zu:queue",
      );
      // 每个会话独立装载（User 定案：用户视角里每个对话都装载自己的资源，
      // 后端的进程复用与目录缓存不泄漏到呈现）——models 阶段先走：
      // sharedModelRuntime 按进程缓存 promise，warm 进程里是毫秒级命中，
      // 耗时如实显示，不因「进程已装过」而跳过阶段
      const modelRuntime = await sharedModelRuntime(agentDir, options.log);
      if (modelRuntime) {
        const available = modelRuntime.getAvailableSnapshot();
        options.onProgress?.("models", {
          providers: [...new Set(available.map((model) => model.provider))],
          models: available.length,
        });
      }
      // resources 阶段的清单在装配内部读装载器（context/skills/extensions 与
      // 警告、trusted）；tools/mcps/subagents 三面（issue_21）要等会话对象建出
      // （工具清单读会话注册表）才齐——这里先接住，会话建出后富化再发。
      let resourcesBoot: Omit<ResourcesBootData, "tools" | "mcps" | "subagents"> | undefined;
      // 字节稳定的提示节在前，然后是 artifacts 守卫（tool_call 处理器，
      // 常开不进注册表），之后是派发工具、组合出来的宿主扩展（visualize
      // 在其中，可被 disabledExtensions 关掉）与调用方追加的工厂；
      // assembleServices 再把整簇 inline 前移到用户包之前。
      // 同一份工厂簇存档到 runtime：loadout 重建期 assembleRebuiltServices 复用。
      const extensionFactoriesForAttach: InlineExtension[] = [
        promptSectionExtension("zu-dispatch", DISPATCH_RULE, options.log),
        promptSectionExtension("zu-artifacts", ARTIFACTS_RULE, options.log),
        artifactsExtension(options.log),
        // 批注模型边界投影（常开不进注册表）：userselect 尾块只在请求前
        // 换成引用材料块＋批注语义说明，持久化与 UI 历史不动
        quoteProjectionExtension(),
        dispatchExtension(subagentManager, options.id, () => sessionRef.session?.isIdle ?? true, subagentNotes),
        backgroundTasksExtension(tasksManager, bgNotes, options.cwd),
        // 覆盖内置 bash：有界等待 + 超时自动转后台（主会话模式）
        boundedBashExtension({ cwd: options.cwd, manager: tasksManager, shell: bashShell }),
        ...composed.factories,
        ...(options.extensionFactories ?? []),
      ];
      const skillPathsForAttach =
        composed.skillDirs.length > 0 || (options.additionalSkillPaths?.length ?? 0) > 0
          ? [...composed.skillDirs, ...(options.additionalSkillPaths ?? [])]
          : null;
      const services = await assembleServices({
        ...options,
        agentDir,
        ...(options.askProjectTrust
          ? {
              trustConfirm: (request) =>
                uiChannel
                  .dialog("confirm", { title: "项目信任", message: request.message })
                  .then((response) => response.cancelled !== true && response.confirmed === true),
            }
          : {}),
        extensionFactories: extensionFactoriesForAttach,
        ...(skillPathsForAttach ? { additionalSkillPaths: skillPathsForAttach } : {}),
      }, (data) => {
        resourcesBoot = data;
      });
      syncBashShellSettings(bashShell, services.settingsManager);
      servicesRef.services = services;
      // Pi 在首条消息之前不落盘：附着一个空会话会失败，这时按同一个 id 新建
      const existing = findPiSessionFile(options.id, agentDir);
      let manager: SessionManager;
      if (existing) {
        try {
          manager = SessionManager.open(existing, undefined, options.cwd);
        } catch (error) {
          options.log(`附着 ${options.id} 失败（${String(error)}），按同一 id 新建`);
          manager = SessionManager.create(options.cwd, undefined, { id: options.id });
        }
      } else {

        manager = SessionManager.create(options.cwd, undefined, { id: options.id });
      }
      // 修复要在会话从文件建出来之前完成：进程在等待交互工具时死掉，
      // 活跃尾会留下没有 toolResult 的调用。新建的会话没有历史，repair 是
      // 空转，但只在附着路径上跑。
      if (existing) {
        const repaired = repairDanglingInteractiveCalls(manager, INTERACTIVE_TOOLS);
        if (repaired > 0) options.log(`repaired ${repaired} dangling interactive call(s) in session ${options.id}`);
      }
      const created = await createAgentSessionFromServices({
        services,
        sessionManager: manager,
      });
      if (created.modelFallbackMessage) options.log(`model fallback: ${created.modelFallbackMessage}`);
      // 批量消费语义（issue_8）：步结束 drain 全部引导、轮结束 drain 全部排队。
      // agent 是 public readonly，模式内存直设即可——不走 setSteeringMode/
      // setFollowUpMode（那会写盘持久化全局 settings，越权改用户配置）。
      // get_state 读 session.steeringMode/followUpMode（委托 agent），如实反映。
      created.session.agent.steeringMode = "all";
      created.session.agent.followUpMode = "all";
      sessionRef.session = created.session;
      // 首条消息前的选择记忆（issue_9）：Pi 不落盘空会话，重附着按同一 id
      // 新建会把 set_model/set_thinking_level 的选择丢回默认。sidecar 只服务
      // 「无文件」会话；有文件的会话以 SDK 恢复链为权威，残留 sidecar 顺手回收。
      let modelMemoryLive = false;
      const managerFile = manager.getSessionFile();
      if (managerFile !== undefined && existsSync(managerFile)) {
        // 顺手回收残留记忆：失败只记日志，不挡 attach（旁路增强不改主路径语义）
        try {
          clearModelMemory(options.id, stateDir);
        } catch (error) {
          options.log(`回收 ${options.id} 的选择记忆失败（${String(error)}），忽略`);
        }
      } else {
        const remembered = readModelMemory(options.id, stateDir);
        if (remembered) {
          if (remembered.model) {
            const model = services.modelRuntime.getModel(remembered.model.provider, remembered.model.modelId);
            if (model) {
              try {
                await created.session.setModel(model as AnyModel);
              } catch (error) {
                // 凭据/模型配置可能已变：回放失败回落默认，get_state 如实反映
                options.log(`回放 ${options.id} 的模型选择失败（${String(error)}），回落默认`);
              }
            } else {
              options.log(`记住的模型 ${remembered.model.provider}/${remembered.model.modelId} 已不可用，回落默认`);
            }
          }
          // setThinkingLevel 按模型能力钳制，不会抛；回放后 get_state 反映实际档位
          if (remembered.thinkingLevel) created.session.setThinkingLevel(remembered.thinkingLevel);
          modelMemoryLive = true;
        }
      }
      const answers = new AnswerRegistry(manager, INTERACTIVE_TOOLS, {
        inject: lateAnswerInjector(created.session),
        // 条目经扩展的 pi.appendEntry 写才会发 entry_appended 给页面；扩展
        // 装载时把写入口放进宿主引用。没有（测试/未装载）就退回直写。
        append: (customType, data) => {
          if (askBridge.appendEntry) askBridge.appendEntry(customType, data);
          else manager.appendCustomEntry(customType, data);
        },
        log: options.log,
      });
      // 引导账本（SDK 缺口的扩展实现）：关掉 queue 扩展时不建，rebuild 回失败。
      const queueSurface = queueEnabled ? queueSurfaceFor(created.session, options.log) : undefined;
      queueHost.current = queueSurface?.ledger ?? null;
      // 标题写面：尊重扩展开关——关掉则不建写面、不跑 sidecar（不花用户
      // 的钱），改名回落原生。
      const titleEnabled = composed.factories.some(
        (factory) => (factory as { name?: string }).name === "zu:title",
      );
      const title = titleEnabled
        ? buildTitleSurface({ session: created.session, manager, titleBridge, log: options.log })
        : undefined;
      const runtime = new PiSessionRuntime(
        services,
        created.session,
        options,
        uiChannel,
        answers,
        todosSurfaceFor(created.session, options, stateDir, todosEnabled),
        { manager: subagentManager },
        queueSurface,
        title,
        contextTracker,
        { manager: tasksManager },
      );
      runtime.modelMemoryLive = modelMemoryLive;
      runtime.bashShell = bashShell;
      // loadout（issue_21）：桥/引用注入实例（首条 prompt 重建会话时换绑用），
      // 捕捉全量目录，resources 阶段的 boot payload 富化 tools/mcps/subagents
      // 三面后发出（仍先于本频道的 channel.open 应答）。
      runtime.sessionRef = sessionRef;
      runtime.servicesRef = servicesRef;
      runtime.askBridge = askBridge;
      runtime.queueHost = queueHost;
      runtime.titleBridge = titleBridge;
      if (resourcesBoot) {
        const catalog = captureLoadoutCatalog({
          services,
          session: created.session,
          cwd: options.cwd,
          agentDir,
          projectTrusted: resourcesBoot.trusted,
        });
        runtime.loadoutCatalog = catalog;
        runtime.loadoutState = new SessionLoadoutState(catalog);
        runtime.loadoutTrusted = resourcesBoot.trusted;
        runtime.rebuildExtensionFactories = extensionFactoriesForAttach;
        runtime.rebuildSkillPaths = skillPathsForAttach;
        options.onProgress?.("resources", {
          ...resourcesBoot,
          tools: catalog.tools,
          mcps: catalog.mcps,
          subagents: catalog.subagents,
        });
      }
      // ask 的等待 = 信箱公告 + 活等待者；推送不另造命令（Q35）：公告条目
      // 经原生 entry_appended 到页面，答案从 `_zu/ask/answer` 或 supersede 回。
      askBridge.current = {
        ask: (request) =>
          new Promise((resolve) => {
            answers.announce(request.toolCallId, { questions: request.questions }, resolve);
          }),
      };
      try {
        await created.session.bindExtensions({
          mode: "rpc",
          uiContext: runtime.uiContext(),
          abortHandler: () => {
            void created.session.abort();
          },
          onError: (failure) => {
            runtime.log(`extension error in ${runtime.id}: ${failure.event}: ${String(failure.error)}`);
          },
        });
      } catch (error) {
        runtime.log(`bindExtensions failed for ${runtime.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return runtime;
    } finally {
      unregister();
    }
  }

  /**
   * 测试入口：用给定的（假）session 构造 runtime。不做文件、模型、扩展
   * 绑定与信任判定；services 缺省时模型类命令会走失败应答。`answers` 可注入
   * 一个用假 manager 建好的信箱，测 `_zu/ask/*`；`todos` 可注入计划面板的
   * 会话面（存储根与引导端口），测 `_zu/todos/*` 与反向引导；`subagents`
   * 可注入子代理管理器，测 `_zu/subagents/*` 与空闲判定；`queue` 可注入引导
   * 账本，测 `_zu/queue/rebuild` 与 `_zu/interrupt`；`context` 可注入上下文
   * 组成追踪器，测 `_zu/context/composition` 的快照/预演切换；`tasks` 可注入
   * 后台任务管理器，测 `_zu/tasks/*` 与「任务不计入忙」。
   */
  static fromSession(
    session: AgentSession,
    options: PiRuntimeOptions,
    services?: AgentSessionServices,
    answers?: AnswerRegistry,
    todos?: TodosSurface,
    subagents?: SubagentsSurface,
    queue?: QueueSurface,
    title?: SessionTitleSurface,
    context?: ContextCompositionTracker,
    tasks?: TasksSurface,
  ): PiSessionRuntime {
    const resolvedServices = services ?? ({ agentDir: options.agentDir ?? getAgentDir() } as AgentSessionServices);
    return new PiSessionRuntime(resolvedServices, session, options, undefined, answers, todos, subagents, queue, title, context, tasks);
  }

  // ── 活动状态分量（终止谓词）：sleepable 由它们组合，行为与拆分前一致 ──
  /** 主会话不空闲（在途 turn 或压缩） */
  private get turnRunning(): boolean {
    return !this.session.isIdle;
  }
  private get bashRunning(): boolean {
    return this.session.isBashRunning;
  }
  private get compacting(): boolean {
    return this.session.isCompacting;
  }
  private get pendingUICount(): number {
    return this.uiChannel.pendingCount;
  }
  private get subagentRunning(): boolean {
    return this.subagents?.manager.hasLiveRuns() ?? false;
  }
  private get pendingAskCount(): number {
    return this.answers?.pending().length ?? 0;
  }

  get sleepable(): boolean {
    return (
      !this.disposed &&
      !this.turnRunning &&
      !this.compacting &&
      !this.bashRunning &&
      this.pendingUICount === 0 &&
      // Q36：主会话空闲但子代理还在跑时不算空闲——休眠/回收不能误杀
      !this.subagentRunning
    );
    // 后台 bash 任务（this.tasks）刻意**不**进这个判定：会话可以带着在跑的
    // 任务休眠（本能力的目的之一），与 Q36 的子代理语义相反。任务随进程
    // 退出被杀（bgtasks.ts 文件头），休眠不停它。
  }

  /** 未决的对话类界面请求（open 幂等时重发，页面重载后找回） */
  pendingUIRequests(): unknown[] {
    return this.uiChannel.pendingRequests();
  }

  /**
   * 只读镜像通道（`<captainId>/<runId>` 地址）查本会话子代理名册的入口：复用器经
   * `SessionRuntime.subagentMirror` 拿到它，**只查询、不拉起**（按需启动纪律）。
   * 没挂子代理面（测试直构或管理器未建）时为 undefined，镜像据此显式失败。
   */
  get subagentMirror(): SubagentMirrorSource | undefined {
    return this.subagents?.manager.mirrorSource();
  }

  /**
   * usage 专线的同口径测量（message_update relay 点）：≤250ms 节流——流式
   * delta 每秒成百条，每条都重扫会话（O(messages)）不值；终局（done/error）
   * 必测，保证一轮收尾时页面拿到的是最终值而非节流残影。节流命中时不附
   * 字段，页面保持上一次测量（不清空）。读面不齐（假 session）回 undefined。
   */
  private measureUsageForRelay(event: AgentSessionEvent): ContextUsageSnapshot | undefined {
    if (event.type !== "message_update") return undefined;
    const terminal = event.assistantMessageEvent.type === "done" || event.assistantMessageEvent.type === "error";
    const now = this.now();
    if (!terminal && now - this.lastContextUsageAt < CONTEXT_USAGE_RELAY_INTERVAL_MS) return undefined;
    const measured = measureContextUsage(this.session);
    if (measured) this.lastContextUsageAt = now;
    return measured;
  }

  // ── 容器行活态（/host channel.state 的 data.live）──
  /** 事件驱动的活态跟踪：每个事件刷新 lastActiveAt；错误判定只看主 agent 的 message_end */
  private trackActivity(event: AgentSessionEvent): void {
    this.lastActiveAt = this.now();
    if (event.type === "agent_start") {
      // 新一轮开跑：上一轮的失败红点由新一轮接管
      this.lastTurnFailed = false;
      this.lastErrorMessage = undefined;
      return;
    }
    if (event.type === "agent_settled") {
      // 一轮落定：记录领域事实（work* 事件的唯一来源，不依赖 1s 采样）
      this.recordSettledFact(event.aborted === true);
      return;
    }
    if (event.type !== "message_end") return;
    const message = (event as { message?: { role?: string; stopReason?: string; errorMessage?: string } })
      .message;
    if (message?.role === "assistant") {
      // 一轮可能有多个 assistant 消息（工具调用之间各一条），以最后一条的
      // stopReason 为准重算：error 置位，其余（stop / length / aborted / toolUse）
      // 清位——「以 error 结束」指的是本轮的收尾消息，不是曾经出现过错误消息
      this.lastTurnFailed = message.stopReason === "error";
      this.lastErrorMessage = this.lastTurnFailed ? message.errorMessage || undefined : undefined;
    }
  }

  /**
   * agent_settled 落定事实（设计 §7.2）：
   * - 用户中止（aborted）→ 不记（用户中止不是完成/失败）；
   * - 最后一轮失败 → failed（summary = lastErrorMessage，若有）；
   * - 落定时仍在等用户（waiting：parked ask / pending UI）→ 不记（由
   *   attention 表达；用户应答后的下一轮落定再报完成）；
   * - 其余 → completed（不带 summary）。
   */
  private recordSettledFact(aborted: boolean): void {
    if (aborted) return;
    if (this.lastTurnFailed) {
      this.facts.push({
        kind: "turnSettled",
        outcome: "failed",
        ...(this.lastErrorMessage !== undefined ? { summary: this.lastErrorMessage } : {}),
      });
      return;
    }
    if (foldSessionState(this.liveState()) !== "waiting") {
      this.facts.push({ kind: "turnSettled", outcome: "completed" });
    }
  }

  /**
   * 容器行活态快照（复用器经 /host channel.state 下发）：running 只折叠物理
   * 在跑的分量；summary 是活跃分量拼成的一句话人话（宿主终止询问对话框直接
   * 用——控制面 status 退役后终止裁决读最近一次状态报告，人话跟着快照走），
   * 空闲 / ready 不带。
   */
  liveState(): SessionLiveState {
    const turnRunning = this.turnRunning;
    const bashRunning = this.bashRunning;
    const compacting = this.compacting;
    const pendingUICount = this.pendingUICount;
    const pendingAskCount = this.pendingAskCount;
    const subagentRunning = this.subagentRunning;
    const parts: string[] = [];
    if (turnRunning && !compacting) parts.push("正在运行 turn");
    if (compacting) parts.push("正在压缩上下文");
    if (bashRunning) parts.push("后台命令执行中");
    if (subagentRunning) parts.push("子代理运行中");
    if (pendingUICount > 0) parts.push(`${pendingUICount} 个待应答请求`);
    if (pendingAskCount > 0) parts.push(`${pendingAskCount} 个待答提问`);
    return {
      running: turnRunning || bashRunning || compacting || subagentRunning,
      turnRunning,
      bashRunning,
      compacting,
      pendingUICount,
      pendingAskCount,
      subagentRunning,
      lastTurnFailed: this.lastTurnFailed,
      ...(this.lastErrorMessage !== undefined ? { lastErrorMessage: this.lastErrorMessage } : {}),
      lastActiveAt: this.lastActiveAt,
      ...(parts.length > 0 ? { summary: parts.join(" · ") } : {}),
    };
  }

  /** 心跳：后台子代理长跑没有主事件时，由复用器低频续上最近活动时刻 */
  markActive(): void {
    this.lastActiveAt = this.now();
  }

  /** 在途一轮已发出的事件行（按序、原样）。一轮不在跑或超限放弃缓存时为空 */
  turnReplayLines(): string[] {
    return this.turnCapped ? [] : this.turnLines;
  }

  /** 取走领域事实队列并清空（复用器 tickActivity / disposeRuntime drain） */
  drainFacts(): RuntimeFact[] {
    return this.facts.splice(0);
  }

  /** 记一行进在途一轮的缓存；窗口边界是 agent_start（重新开始）与 agent_settled（关闭） */
  private recordTurnLine(line: string, eventType: string): void {
    if (eventType === "agent_start") {
      // 「最近的 agent_start」：新一轮从此行起重新记，上一轮的余量不带走
      this.turnRecording = true;
      this.turnCapped = false;
      this.turnLines = [];
      this.turnBytes = 0;
    } else if (eventType === "agent_settled") {
      // 一轮收尾：缓存即弃——之后的 open 不再重放已结束的一轮
      this.turnRecording = false;
      this.turnCapped = false;
      this.turnLines = [];
      this.turnBytes = 0;
      return;
    }
    if (!this.turnRecording || this.turnCapped) return;
    // +1：重放时每行的换行开销也计入上限
    const bytes = Buffer.byteLength(line) + 1;
    if (this.turnBytes + bytes > MAX_TURN_BUFFER_BYTES) {
      this.turnCapped = true;
      this.turnLines = [];
      this.turnBytes = 0;
      this.log(
        `[runtime ${this.id}] 本轮事件行缓存超过 ${MAX_TURN_BUFFER_BYTES} 字节，放弃缓存且不再重放：` +
          "页面切回时只以 get_entries 快照重建，在途消息的前半段可能缺失到 message_end",
      );
      return;
    }
    this.turnLines.push(line);
    this.turnBytes += bytes;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // 未发出的计划备注随会话释放丢弃：已经没有会话可提醒。
    this.todos.steer.clear();
    // 在途标题 sidecar 随会话中止：写回 CAS 之前先查 disposed。
    this.title?.dispose();
    // 后台任务的投递口解绑（已经没有会话可投递）：任务继续跑（见
    // TasksSurface——任务比 runtime 活得长），攒下的事件在重附着的工厂
    // 重新绑定时冲刷。任务本体只在进程退出路径被杀（mux.disposeAll）。
    this.tasks?.manager.unbindDelivery();
    // 子代理级联：活运行标记 interrupted 并释放子会话；内存里的运行随
    // 会话一起消失，落定的仍在 index.json 与转录文件里。
    this.subagents?.manager.dispose();
    this.uiChannel.dispose();
    this.unsubscribe();
    try {
      this.session.dispose();
    } catch {
      // 已释放
    }
  }

  /**
   * 优雅释放（终止契约）：先把待答提问以「已取消」结算（ask 的 execute 忽略
   * abort，不结算它 turn 落不了），再 abort 在途 turn 并级联打断子代理
   * （archiveCaptain：落定标 interrupted、抑止完成唤醒），宽限内等落定再
   * dispose。dispose 必须达到静止而非仅请求静止——宽限到点仍未落定就
   * dispose 兜底强释（manager.dispose 级联清理）。会话文件保留，unarchive
   * 可续聊。
   */
  async gracefulDispose(graceMs: number): Promise<void> {
    if (this.disposed) return;
    // dispose≠interrupt：先让待答提问以「已取消」结算（收据 + 唤醒活等待
    // 者）。ask 的 execute 故意忽略 abort（见 extensions/ask.ts），不结算它
    // turn 就不落定，abort 只能白等满宽限。单纯 abort（中断一轮）不经过
    // 这里，提问保持待答的原语义不受影响。
    this.answers?.cancelAll();
    if (graceMs > 0) {
      const settle = Promise.all([
        this.session.abort().catch(() => {}),
        this.subagents?.manager.archiveCaptain(this.id).catch(() => {}),
      ]);
      await Promise.race([
        settle,
        new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
      ]);
    }
    this.dispose();
  }

  // ── 信纸进来 ─────────────────────────────────────────────────────

  handleLetter(letter: string): void {
    if (this.disposed) {
      // 已释放：按信纸里的 id 与 type 回失败应答；不是合法 JSON 才落 "parse"
      let commandId: string | undefined;
      let command = "parse";
      try {
        const parsed = JSON.parse(letter) as { type?: unknown; id?: unknown };
        if (typeof parsed.type === "string") command = parsed.type;
        if (typeof parsed.id === "string") commandId = parsed.id;
      } catch {
        // 保持 "parse"、无 id
      }
      this.reply(commandId, command, `session ${this.id} disposed`, false);
      return;
    }
    let command: RpcCommand;
    try {
      const parsed: unknown = JSON.parse(letter);
      // 界面应答不是 RpcCommand 的一种，先按对象形状分流
      if (parsed && typeof parsed === "object" && (parsed as { type?: unknown }).type === "extension_ui_response") {
        this.handleUIResponse(letter);
        return;
      }
      command = parsed as RpcCommand;
    } catch (error) {
      // 入站行不是合法 JSON：没有 id，command 记 "parse"
      this.reply(undefined, "parse", `invalid json: ${error instanceof Error ? error.message : String(error)}`, false);
      return;
    }
    const commandId = typeof command.id === "string" ? command.id : undefined;
    void this.dispatch(command, commandId);
  }

  private async dispatch(command: RpcCommand, commandId: string | undefined): Promise<void> {
    const type = command.type;
    try {
      if (NOT_IMPLEMENTED.has(type)) {
        this.reply(commandId, type, "未实现（本阶段范围外）", false);
        return;
      }
      // `_zu/*` 是明确标记的扩展层（Q12/Q18），形状沿用 RpcCommand/RpcResponse，
      // 但不属于 Pi 的 RpcCommand 联合类型。
      if (type.startsWith("_zu/")) {
        await this.dispatchZu(type, command as unknown as Record<string, unknown>, commandId);
        return;
      }
      switch (type) {
        // ── 对话 ──
        case "prompt": {
          // 首条消息受理即 loadout 定稿（issue_21）：pending 编辑一次性注入
          // 会话创建（此前 Pi 不落盘，重建无损）。重建串行化——并发首条 prompt
          // 只重建一次。无编辑的快路径不引入 await：受理时机与 Pi 原生 RPC
          // 一致（prompt 同步到达，preflight 立刻可回）。
          if (!this.loadoutFinalized) {
            if (this.loadoutState.isEmpty()) {
              this.loadoutFinalized = true;
            } else {
              const finalize = this.loadoutChain.then(() => this.applyLoadoutBeforePrompt());
              this.loadoutChain = finalize.catch(() => {});
              await finalize;
            }
          }
          // 用户敲了自己的下一句：每个待答交互工具以 supersede 哨兵结算（工具
          // 回 pending ack），这条消息接管本轮。
          this.answers?.supersedeAll();
          // 首条用户消息：标题的 first_input 窗口（无历史才开）。截断立即
          // 上屏，sidecar 与本轮并发——不等 turn 完成。扩展被关则无写面。
          // 对话批注尾块（userselect，见 contracts/userselect.ts）不进标题：
          // 标题取可见正文；消息本体原样进 session.prompt 持久化，历史渲染
          // 由前端解析同一尾块；模型上下文由 quote-projection 扩展在请求前
          // 投影成引用材料块＋批注语义说明（持久化不动）。
          if (this.title && this.session.messages.length === 0) this.title.onPrompt(visiblePromptOf(command.message));
          // 应答时机与 Pi 自带 RPC 一致：受理（preflight）时立刻回成功，
          // 不等 prompt() 的 Promise——整轮跑完它才 resolve，流式内容经事件
          // 到达。同一条命令只应答一次；受理前抛错才回失败。
          let answered = false;
          try {
            await this.session.prompt(command.message, {
              source: "rpc" as InputSource,
              ...(command.images ? { images: command.images } : {}),
              ...(command.streamingBehavior ? { streamingBehavior: command.streamingBehavior } : {}),
              preflightResult: (value: WirePromptDisposition) => {
                if (answered) return;
                answered = true;
                if (value === "queued") {
                  // 引擎裁决入队（prompt+streamingBehavior 的陈旧岔）：与
                  // steer/follow_up 两道对称入账——park/restore 保图片、
                  // rebuild 不静默丢（replay 只重放账本记着的两道，未记账
                  // 的引擎队列条目会被 clearQueue 抹掉）。queued 只可能来自
                  // 入队：裸 prompt 忙拒在 SDK 是 throw、started 未入队，都
                  // 到不了这里
                  const entry = { text: command.message, ...(command.images ? { images: command.images } : {}) };
                  if (command.streamingBehavior === "steer") this.queue?.ledger.track(entry);
                  else this.queue?.ledger.trackFollowUp(entry);
                }
                this.reply(commandId, type, { disposition: value });
              },
            });
            if (!answered) {
              // resolve 了但没走受理钩子：按未受理处理
              answered = true;
              this.reply(commandId, type, "prompt 未被受理", false);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!answered) {
              this.reply(commandId, type, message, false);
              return;
            }
            // 已受理之后的失败属于 turn 运行错误，经事件流表达，不重复应答
            this.log(`[runtime ${this.id}] prompt turn failed after acceptance: ${message}`);
          }
          return;
        }
        case "steer": {
          const disposition: WireQueuedDisposition = await this.session.steer(command.message, command.images, {
            source: "rpc" as InputSource,
          });
          // 引导账本记入这条（带图片），供后续单条移除/改道时重建。
          this.queue?.ledger.track({ text: command.message, ...(command.images ? { images: command.images } : {}) });
          this.reply(commandId, type, { disposition });
          return;
        }
        case "follow_up": {
          const disposition: WireQueuedDisposition = await this.session.followUp(command.message, command.images, {
            source: "rpc" as InputSource,
          });
          // 排队账本与引导对称（issue_8）：打断停靠/重建保图片、注入按文本退休。
          this.queue?.ledger.trackFollowUp({ text: command.message, ...(command.images ? { images: command.images } : {}) });
          this.reply(commandId, type, { disposition });
          return;
        }
        case "abort": {
          await this.session.abort();
          this.reply(commandId, type);
          return;
        }
        case "clear_queue": {
          this.reply(commandId, type, this.session.clearQueue());
          return;
        }
        // ── 状态与历史 ──
        case "get_state": {
          // cwd 是 harness 自己加的事实字段（Pi 的 RpcSessionState 没有）：页面
          // 据它显示会话的工作目录，也据此回退 chatCwd 的场景。真实会话不带 readOnly
          this.reply(commandId, type, {
            model: this.session.model,
            thinkingLevel: this.session.thinkingLevel,
            isStreaming: this.session.isStreaming,
            isCompacting: this.session.isCompacting,
            steeringMode: this.session.steeringMode,
            followUpMode: this.session.followUpMode,
            sessionFile: this.session.sessionFile,
            sessionId: this.session.sessionId,
            sessionName: this.session.sessionName,
            autoCompactionEnabled: this.session.autoCompactionEnabled,
            messageCount: this.session.messages.length,
            pendingMessageCount: this.session.pendingMessageCount,
            cwd: this.cwd,
          });
          return;
        }
        case "get_entries": {
          const entries = this.session.sessionManager.getEntries();
          let start = 0;
          if (typeof command.since === "string" && command.since.length > 0) {
            const index = entries.findIndex((entry) => entry.id === command.since);
            if (index >= 0) start = index + 1;
          }
          this.reply(commandId, type, {
            entries: entries.slice(start),
            leafId: this.session.sessionManager.getLeafId(),
          });
          return;
        }
        case "get_messages": {
          this.reply(commandId, type, { messages: this.session.messages });
          return;
        }
        case "get_commands": {
          // 线上 RpcSlashCommand = SDK 的 SlashCommandInfo；扩展命令、prompt
          // 模板、技能三路汇齐（字段名一一对应）
          const commands: SlashCommandInfo[] = [];
          for (const command of this.session.extensionRunner.getRegisteredCommands()) {
            commands.push({
              name: command.invocationName,
              ...(command.description !== undefined ? { description: command.description } : {}),
              source: "extension",
              sourceInfo: command.sourceInfo,
            });
          }
          for (const template of this.session.promptTemplates) {
            commands.push({
              name: template.name,
              ...(template.description ? { description: template.description } : {}),
              source: "prompt",
              sourceInfo: template.sourceInfo,
            });
          }
          for (const skill of this.session.resourceLoader.getSkills().skills) {
            commands.push({
              name: `skill:${skill.name}`,
              description: skill.description,
              source: "skill",
              sourceInfo: skill.sourceInfo,
            });
          }
          this.reply(commandId, type, { commands });
          return;
        }
        case "get_last_assistant_text": {
          const text = this.session.getLastAssistantText();
          this.reply(commandId, type, { text: text ?? null });
          return;
        }
        case "get_session_stats": {
          this.reply(commandId, type, this.session.getSessionStats());
          return;
        }
        case "get_tree": {
          this.reply(commandId, type, {
            tree: this.session.sessionManager.getTree(),
            leafId: this.session.sessionManager.getLeafId(),
          });
          return;
        }
        // ── 模型与档位 ──
        case "get_available_models": {
          const models = await this.services.modelRuntime.getAllAvailable();
          this.reply(commandId, type, { models: [...models] });
          return;
        }
        case "set_model": {
          const model = this.services.modelRuntime.getModel(command.provider, command.modelId);
          if (!model) {
            this.reply(commandId, type, `unknown model ${command.provider}/${command.modelId}`, false);
            return;
          }
          await this.session.setModel(model as AnyModel);
          // SDK 的 setModel 内部按 per-model 设置/全局默认重置档位（不保留
          // 当前档位）：连重置后的实际值一起记，否则 sidecar 留着陈旧档位，
          // 重附着回放与 get_state 分叉。
          this.rememberSelection({
            model: { provider: command.provider, modelId: command.modelId },
            thinkingLevel: this.session.thinkingLevel,
          });
          this.reply(commandId, type, model);
          return;
        }
        case "get_available_thinking_levels": {
          this.reply(commandId, type, { levels: this.session.getAvailableThinkingLevels() });
          return;
        }
        case "set_thinking_level": {
          this.session.setThinkingLevel(command.level);
          // 记钳制后的实际档位，与 get_state 同一事实
          this.rememberSelection({ thinkingLevel: this.session.thinkingLevel });
          this.reply(commandId, type);
          return;
        }
        // ── 压缩与会话名 ──
        case "compact": {
          const result = await this.session.compact(command.customInstructions);
          this.reply(commandId, type, result);
          return;
        }
        case "set_session_name": {
          // 有写面：custom 来源永远赢，此后自动生成短路，原生 sessionName
          // 由写面镜像。扩展被关：回落 Pi 原生调用——开关只关自动命名，
          // 不剥夺用户改名（与 registry「关掉 = 功能不在」的契约一致）。
          if (this.title) {
            if (!this.title.rename(command.name)) {
              this.reply(commandId, type, "name is required", false);
              return;
            }
          } else {
            this.session.setSessionName(command.name);
          }
          this.reply(commandId, type);
          return;
        }
        default: {
          // 未知命令：失败应答，command 取信纸的 type
          this.reply(commandId, type || "unknown", `unknown command: ${type}`, false);
        }
      }
    } catch (error) {
      this.reply(commandId, type || "unknown", error instanceof Error ? error.message : String(error), false);
    }
  }

  /**
   * `_zu/*` 命令：ask 的提问信箱（协议 §4.3）、todos 的计划面板与子代理的
   * 名册/转录/手动派发/中止、composer 的 `@` 文件建议、模型目录的 provider
   * 显示名。ask 的推送不在这里——问题以 `zu.ask` 自定义条目经原生
   * `entry_appended` 到页面（Q35）；todos 的推送同样走原生事件：用户编辑经
   * `zu.plan.note` 消息进入对话并唤醒模型。子代理的名册刷新经
   * `zu.dispatch`/`zu.delivery` 条目（appendEntry → entry_appended），完成
   * 消息本身是一条进入对话的 custom message。
   */
  private async dispatchZu(
    type: string,
    command: Record<string, unknown>,
    commandId: string | undefined,
  ): Promise<void> {
    switch (type) {
      case "_zu/ask/pending": {
        if (!this.answers) {
          this.reply(commandId, type, "ask mailbox unavailable", false);
          return;
        }
        this.reply(commandId, type, { asks: this.answers.pending() });
        return;
      }
      case "_zu/ask/answer": {
        if (!this.answers) {
          this.reply(commandId, type, "ask mailbox unavailable", false);
          return;
        }
        const toolCallId = typeof command.toolCallId === "string" ? command.toolCallId : "";
        if (!toolCallId) {
          this.reply(commandId, type, "toolCallId is required", false);
          return;
        }
        const delivered = await this.answers.answer(toolCallId, command.response);
        this.reply(commandId, type, delivered);
        return;
      }
      case "_zu/providers/list": {
        // 显示名由模型运行时合成（内置目录名、models.json 自定义或覆盖时写的
        // name；没写就是 id），与 get_available_models 的 provider id 同源。
        // 不按凭据过滤：哪些可选由目录定，页面按 id 对上取名字。Pi 原生的
        // get_available_models 只带 id，显示名不在信纸里，所以走扩展层。
        this.reply(commandId, type, {
          providers: this.services.modelRuntime
            .getProviders()
            .map(({ id, name }) => ({ id, name })),
        });
        return;
      }
      case "_zu/todos/list": {
        this.reply(commandId, type, {
          enabled: this.todos.enabled,
          plan: readPlan(this.id, todosRoot(this.todos.stateDir)),
        });
        return;
      }
      case "_zu/todos/write": {
        // 面板是这条命令的唯一调用方：每次成功写入都是一次用户编辑，除
        // 写入文件外还要反向引导模型（工具启用时）。失败时把 core 的原因码
        // 直接作为 error 回——与工具错误共用同一套词汇。
        // runId 定向（非空字符串 = 目标在飞子代理）：活检、世代比对、只收
        // add、写子会话的计划文件并 steer 子会话——事实全在管理器
        // appendToRunPlan，这里只解析线形状与转发。缺省（或空/非字符串）走
        // captain 自己的计划，与旧行为逐字节相同。
        const runId = typeof command.runId === "string" ? command.runId : "";
        if (runId) {
          if (!this.subagents) {
            this.reply(commandId, type, "subagents unavailable", false);
            return;
          }
          const execution = typeof command.execution === "string" && command.execution ? command.execution : undefined;
          const result = await this.subagents.manager.appendToRunPlan(runId, command.op, execution);
          if (!result.ok) {
            this.reply(commandId, type, result.error, false);
            return;
          }
          this.reply(commandId, type, { plan: result.plan });
          return;
        }
        const root = todosRoot(this.todos.stateDir);
        const before = readPlan(this.id, root);
        const result = applyTodoOp(this.id, root, command.op);
        if (!result.ok) {
          this.reply(commandId, type, result.reason, false);
          return;
        }
        if (this.todos.enabled) {
          void this.todos.steer.afterEdit(planEditFacts(command.op, before));
        }
        this.reply(commandId, type, { plan: result.file });
        return;
      }
      case "_zu/context/composition": {
        // existing-only：runtime 只在会话在内存时存在；会话读面不齐（测试
        // 直构的假 session）按未就绪回 enabled:false。modelSelection 省略 =
        // 会话当前模型；形状不对按省略处理。
        if (typeof this.session.getAllTools !== "function" || !this.session.sessionManager) {
          this.reply(commandId, type, disabledContextComposition(this.now()));
          return;
        }
        const selection = command.modelSelection as { providerId?: unknown; modelId?: unknown } | undefined;
        const modelSelection =
          selection && typeof selection.providerId === "string" && typeof selection.modelId === "string"
            ? { providerId: selection.providerId, modelId: selection.modelId }
            : undefined;
        this.reply(commandId, type, this.context.get(this.session, modelSelection));
        return;
      }
      case "_zu/subagents/list": {
        if (!this.subagents) {
          this.reply(commandId, type, "subagents unavailable", false);
          return;
        }
        this.reply(commandId, type, { runs: this.subagents.manager.list({ captainId: this.id }) });
        return;
      }
      case "_zu/subagents/dispatch": {
        // 面板的手动派发：与模型的 `dispatch` 工具走同一个管理器，落定后
        // 照常进主会话的下一个可交付点。model/thinking 是本次派发的覆写
        // （只作用于这一个运行，不进本对话 override）：校验与 loadout
        // override 同词表，坏值不受理、不起运行。
        if (!this.subagents) {
          this.reply(commandId, type, "subagents unavailable", false);
          return;
        }
        const agent = typeof command.agent === "string" ? command.agent : "";
        const task = typeof command.task === "string" ? command.task : "";
        if (!agent || !task) {
          this.reply(commandId, type, "agent and task are required", false);
          return;
        }
        const overrideError = validateSubagentOverrideFields(command.model, command.thinking);
        if (overrideError) {
          this.reply(commandId, type, overrideError, false);
          return;
        }
        // 格式对了还得是目录里的：runner 对认不出的模型名静默回落主会话模型
        // （subagents.ts 建子会话处的 `?? model`），用户点的却是另一个模型。
        // 照 set_model 的口径拒收；错误原话脚本后端逐字照。走到这里 model
        // 要么缺席要么是带 `/` 的字符串（上面的校验已挡掉其余形状）
        const dispatchModel = typeof command.model === "string" ? command.model : undefined;
        if (dispatchModel !== undefined && !this.modelInCatalog(dispatchModel)) {
          this.reply(commandId, type, `override 模型 "${dispatchModel}" 不在模型目录里`, false);
          return;
        }
        const override: SubagentLoadoutOverride | undefined =
          dispatchModel === undefined && command.thinking === undefined
            ? undefined
            : {
                ...(dispatchModel !== undefined ? { model: dispatchModel } : {}),
                ...(command.thinking !== undefined ? { thinking: command.thinking as string } : {}),
              };
        try {
          const run = this.subagents.manager.spawn(this.id, agent, task, override);
          if (command.wait === true) {
            const settled = await this.subagents.manager.wait(run.runId);
            this.subagents.manager.claim([run.runId]);
            this.reply(commandId, type, { run: settled ?? run });
            return;
          }
          this.reply(commandId, type, { run });
        } catch (error) {
          this.reply(commandId, type, error instanceof Error ? error.message : String(error), false);
        }
        return;
      }
      case "_zu/subagents/abort": {
        if (!this.subagents) {
          this.reply(commandId, type, "subagents unavailable", false);
          return;
        }
        const runId = typeof command.runId === "string" ? command.runId : "";
        if (!runId) {
          this.reply(commandId, type, "runId is required", false);
          return;
        }
        // 世代透传（Q45）：页面从 stopControl 带来期望执行。不匹配时管理器
        // 不中止、不改状态，只回原因；照本文件既有的错误应答风格回
        // success:false + error（页面把它进名册的安静失败行）。
        const execution = typeof command.execution === "string" && command.execution ? command.execution : undefined;
        const result = await this.subagents.manager.abort(runId, execution);
        if (result.reason) {
          this.reply(commandId, type, result.reason, false);
          return;
        }
        this.reply(commandId, type, { runId: result.runId, status: result.status });
        return;
      }
      case "_zu/interrupt": {
        const message = typeof command.message === "string" ? command.message : "";
        if (!message.trim()) {
          this.reply(commandId, type, "message is required", false);
          return;
        }
        const images = command.images as Extract<RpcCommand, { type: "prompt" }>["images"];
        await this.runInterrupt(commandId, message, images);
        return;
      }
      case "_zu/queue/rebuild": {
        // 引导道的单条移除/改道：把后端引导队列做成恰好这份列表（扩展账本
        // 补图片）。关掉 queue 扩展时回失败，页面降级。
        if (!this.queue) {
          this.reply(commandId, type, "queue extension unavailable", false);
          return;
        }
        const entries = parseQueueEntries(command.entries);
        if (!entries) {
          this.reply(commandId, type, "entries must be an array of { text: string, images? }", false);
          return;
        }
        const result = await this.queue.ledger.rebuild(entries);
        this.reply(commandId, type, result);
        return;
      }
      case "_zu/files/suggest": {
        // composer @ 文件补全（P1 只做会话 cwd 子树）：cwd 不入参，路由到本
        // runtime 即自带；查询与上限形状不对按缺省走（query 空串 = 枚举序）。
        const query = typeof command.query === "string" ? command.query : "";
        const limit =
          typeof command.limit === "number" && Number.isFinite(command.limit) && command.limit > 0
            ? Math.floor(command.limit)
            : undefined;
        const result = suggestFiles(this.cwd, { query, ...(limit !== undefined ? { limit } : {}) });
        this.reply(commandId, type, result);
        return;
      }
      case "_zu/loadout/get": {
        // 六面投影 + editable（issue_21）：编辑是 pending（本地投影即时画，
        // boot 不重放 resources），首条 prompt 受理时定稿。
        this.reply(commandId, type, this.loadoutProjection());
        return;
      }
      case "_zu/loadout/set": {
        // 竞速收口（review 修复）：finalize 挂起期间到达的 set 排到链后——
        // 链上定稿完成后 editable 判定才见真值，不再抢在重建前改 pending。
        // 链空闲时已 resolve，无编辑窗口的 set 不引入额外延迟。
        await this.loadoutChain;
        if (!this.loadoutEditable()) {
          this.reply(commandId, type, "loadout 已定稿（首条消息已发送）：初始化只读，再改请新开会话", false);
          return;
        }
        const edit: Partial<Record<LoadoutFaceId, LoadoutFaceEdit>> = {};
        for (const face of LOADOUT_FACE_KEYS) {
          const parsed = faceEditOf(command[face]);
          if (parsed.invalid) {
            this.reply(commandId, type, `${face} 必须是 { remove?: string[], add?: string[] }`, false);
            return;
          }
          if (parsed.edit) edit[face] = parsed.edit;
        }
        const subagents =
          typeof command.subagents === "object" && command.subagents !== null
            ? (command.subagents as Record<string, unknown>)
            : undefined;
        let overrides: Record<string, SubagentLoadoutOverride | null> | undefined;
        if (command.subagents !== undefined && !subagents) {
          this.reply(commandId, type, "subagents 必须是 { remove?, add?, overrides? }", false);
          return;
        }
        if (subagents) {
          const parsed = overridesOf(subagents.overrides);
          if (parsed.invalid) {
            this.reply(commandId, type, "subagents.overrides 必须是 { [name]: { model?, thinking? } | null }", false);
            return;
          }
          overrides = parsed.overrides;
          const faceParsed = faceEditOf(subagents);
          if (faceParsed.invalid) {
            this.reply(commandId, type, "subagents 必须是 { remove?, add?, overrides? }", false);
            return;
          }
          if (faceParsed.edit) edit.subagents = faceParsed.edit;
        }
        // MCP 目录活读：planMcpName 的双粒度校验吃当前 getAllTools 的 mcp__ 工具
        // （捕捉期底稿恒空，晚注册的工具与 server 由此可编辑）
        this.refreshLoadoutMcp();
        const result = this.loadoutState.apply({ ...edit, ...(overrides !== undefined ? { subagents: { ...edit.subagents, overrides } } : {}) });
        if (!result.ok) {
          this.reply(commandId, type, result.error, false);
          return;
        }
        // override 直达 manager：spawn 期消费（本对话 override > 定义 > captain 默认）
        if (overrides) this.subagents?.manager.applyAgentOverrides(overrides);
        this.reply(commandId, type, this.loadoutProjection());
        return;
      }
      case "_zu/tasks/list": {
        // 页面的任务清单：最近的在前。与模型的 task_output/task_stop 同一个
        // 管理器（按会话 id 的进程内注册表），面板看到的就是模型看到的。
        if (!this.tasks) {
          this.reply(commandId, type, "tasks unavailable", false);
          return;
        }
        this.reply(commandId, type, { tasks: this.tasks.manager.list() });
        return;
      }
      case "_zu/tasks/read": {
        // 页面预览的固定间隔拉取：原始字节、base64 应答（多字节字符被偏移
        // 切断也不坏）。拉不推：控制面与会话事件共用一条管道，逐块推输出
        // 是洪水；read 刻意便宜（单次一个文件区间读）。
        if (!this.tasks) {
          this.reply(commandId, type, "tasks unavailable", false);
          return;
        }
        const readTaskId = typeof command.taskId === "string" ? command.taskId : "";
        const offset = typeof command.offset === "number" ? command.offset : Number.NaN;
        if (!readTaskId || !Number.isInteger(offset) || offset < 0) {
          this.reply(commandId, type, "taskId and a non-negative integer offset are required", false);
          return;
        }
        const readMax =
          typeof command.maxBytes === "number" && Number.isFinite(command.maxBytes) ? command.maxBytes : undefined;
        const chunk = this.tasks.manager.readChunk(readTaskId, offset, readMax);
        if (!chunk) {
          this.reply(commandId, type, `unknown task: ${readTaskId}`, false);
          return;
        }
        this.reply(commandId, type, chunk);
        return;
      }
      case "_zu/tasks/stop": {
        if (!this.tasks) {
          this.reply(commandId, type, "tasks unavailable", false);
          return;
        }
        const stopTaskId = typeof command.taskId === "string" ? command.taskId : "";
        if (!stopTaskId) {
          this.reply(commandId, type, "taskId is required", false);
          return;
        }
        const stopped = this.tasks.manager.stop(stopTaskId);
        if (!stopped) {
          this.reply(commandId, type, `unknown task: ${stopTaskId}`, false);
          return;
        }
        this.reply(commandId, type, { task: this.tasks.manager.task(stopTaskId) ?? stopped });
        return;
      }
      default:
        this.reply(commandId, type || "unknown", `unknown command: ${type}`, false);
    }
  }

  /** 打断受理链的串行器（与 QueueLedger.serialize 同款纪律）：失败也推进链。 */
  private serializeInterrupt<T>(op: () => Promise<T>): Promise<T> {
    const result = this.interruptChain.then(op, op);
    this.interruptChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * 打断＝原子接管 + 队列隔离（issue_8）：abort（内部已 waitForIdle）→
   * park（两道队列整体停靠，清后端）→ prompt（只发当前一条）→ settle 后
   * restore（停靠条目在前、打断期间新入队的在后，保序保图片）。SDK 无
   * pause/suspend：run 启动即 poll steering、步结束 drain steering、将停 drain
   * followUp，不停靠就会把队列拖进打断轮。待答交互与 prompt 同样以 supersede 结算。
   *
   * 受理段（abort→park→prompt 受理）经 interruptChain 串行（review 意见 1）：
   * 第二条打断在第一条 prompt 尚未受理时到达必须排队——并发推进会让后到者
   * 的 prompt 撞 streaming 抛错，其失败路径的 restore 把停靠队列重放进第一条
   * 的在途轮，隔离即被破坏。链只覆盖到受理，不含 settle 等待：嵌套打断要能
   * abort 上一条打断轮（上一条的 settle 恰由这次 abort 触发，settle 入链会自锁）。
   * 与 QueueLedger.serialize 的关系：本链单向等待账本操作（park/restore 入账本
   * 链），账本操作永不等待本链——无环，无双链死锁。
   *
   * 应答时机：restore 完成后才应答——app 的批量投递以应答为闸，restore 先于
   * 应答消除「投递的 follow_up 被 restore 的 clearQueue 清掉」的竞态。
   * data.steering 带回放回后的引导终表供对账。
   *
   * 已知边角（知情接受）：abort 落在工具执行窗口时，turn_end 后仍会 drain
   * 引导进上下文（mode=all 时是全部）——发生在 park 之前，话不丢，顺序
   * 落在打断消息之前；账本经 message_start 照常退休它们。
   */
  private async runInterrupt(
    commandId: string | undefined,
    message: string,
    images: Extract<RpcCommand, { type: "prompt" }>["images"],
  ): Promise<void> {
    // —— 受理段（串行）：abort → park → prompt 受理 ——
    const acceptance = await this.serializeInterrupt(async () => {
      this.answers?.supersedeAll();
      await this.session.abort();
      // park：账本权威（含图片）。关掉 queue 扩展时退化为文本镜像停靠
      // （clearQueue 只回文本，图片丢失——知情降级，话不丢）；嵌套打断
      // 合并进同一份停靠区，token 接管与账本同款纪律。
      let parkToken: number;
      if (this.queue) {
        parkToken = await this.queue.ledger.park();
      } else {
        const cleared = this.session.clearQueue();
        this.degradedParked = {
          steering: [...(this.degradedParked?.steering ?? []), ...cleared.steering],
          followUp: [...(this.degradedParked?.followUp ?? []), ...cleared.followUp],
        };
        this.degradedParkSeq += 1;
        parkToken = this.degradedParkSeq;
      }
      let disposition: WirePromptDisposition | undefined;
      let markAccepted: () => void = () => {};
      const accepted = new Promise<void>((resolve) => {
        markAccepted = resolve;
      });
      // prompt 的 Promise 到 settle 后才 resolve/reject；受理以 preflight 回调
      // 为准。turnOutcome 把失败包成值：settle 段消费，不产生未处理拒绝。
      let turnOutcome: Promise<{ failure: string | undefined }>;
      try {
        turnOutcome = this.session
          .prompt(message, {
            source: "rpc" as InputSource,
            ...(images ? { images } : {}),
            preflightResult: (value: WirePromptDisposition) => {
              disposition ??= value;
              markAccepted();
            },
          })
          .then(
            () => ({ failure: undefined }),
            (error: unknown) => ({ failure: error instanceof Error ? error.message : String(error) }),
          );
      } catch (error) {
        // 同步抛错（未受理）：同样结束受理段，停靠的话由 settle 段 restore
        turnOutcome = Promise.resolve({ failure: error instanceof Error ? error.message : String(error) });
      }
      // 受理点＝preflight 回调；受理前失败（prompt 拒绝且未走回调）也结束本段
      await Promise.race([accepted, turnOutcome]);
      return { parkToken, disposition, turnOutcome };
    });
    // —— settle 段（不入受理链）：等本轮落定 → restore → 应答 ——
    const { parkToken, disposition, turnOutcome } = acceptance;
    // 受理前/后的失败都要 restore：停靠的话不能因打断失败而丢。
    const { failure: turnFailure } = await turnOutcome;
    let steering: string[];
    if (this.queue) {
      // restore 走账本自己的串行链；token 不匹配（嵌套打断已接管）空转
      steering = (await this.queue.ledger.restore(parkToken)).steering;
    } else {
      // 降级路径的 restore 与受理/park 同链互斥，且对齐账本顺序（review
      // 意见 4）：停靠在前、打断期间新入队的在后。token 不匹配空转。
      await this.serializeInterrupt(async () => {
        if (!this.degradedParked || parkToken !== this.degradedParkSeq) return;
        const parked = this.degradedParked;
        const live = this.session.clearQueue();
        const steerList = [...parked.steering, ...live.steering];
        const followList = [...parked.followUp, ...live.followUp];
        let steerDone = 0;
        let followDone = 0;
        try {
          for (const text of steerList) {
            await this.session.steer(text, undefined, { source: "rpc" as InputSource });
            steerDone += 1;
          }
          for (const text of followList) {
            await this.session.followUp(text, undefined, { source: "rpc" as InputSource });
            followDone += 1;
          }
        } catch (error) {
          // 重放中途抛错：未重放的尾部回填停靠（与账本 restore 同款纪律，
          // review 意见 5），话不从两侧同时静默丢失。
          this.degradedParked = { steering: steerList.slice(steerDone), followUp: followList.slice(followDone) };
          throw error;
        }
        this.degradedParked = null;
      });
      steering = [...this.session.getSteeringMessages()];
    }
    if (disposition === undefined) {
      this.reply(commandId, "_zu/interrupt", turnFailure ?? "interrupt 未被受理", false);
      return;
    }
    if (turnFailure !== undefined) {
      // 已受理之后的失败属于 turn 运行错误，经事件流表达；应答照受理成功
      this.log(`[runtime ${this.id}] interrupt turn failed after acceptance: ${turnFailure}`);
    }
    this.reply(commandId, "_zu/interrupt", { disposition, steering });
  }

  /**
   * 首条消息前的选择记忆（issue_9）：会话文件还没出现时，把成功的
   * set_model/set_thinking_level 记进 sidecar（合并写，两项各记各的），
   * 重附着时 attach 回放。文件已存在 = SDK 持久化接管，不写；若还挂着
   * 残留记忆（事件回收前的窗口）顺手回收。
   *
   * 写侧与读侧宽容对称：sidecar 写/回收失败（ENOSPC、只读目录、文件占用）
   * 只记日志降级——记忆是旁路增强，绝不把已成功的 set_model /
   * set_thinking_level 变成失败应答。
   */
  private rememberSelection(patch: ModelMemory): void {
    try {
      if (this.sessionPersisted()) {
        if (this.modelMemoryLive) {
          clearModelMemory(this.id, this.stateDir);
          this.modelMemoryLive = false;
        }
        return;
      }
      const current = readModelMemory(this.id, this.stateDir) ?? {};
      writeModelMemory(this.id, this.stateDir, { ...current, ...patch });
      this.modelMemoryLive = true;
    } catch (error) {
      this.log(`记录 ${this.id} 的选择记忆失败（${String(error)}），忽略`);
    }
  }

  /**
   * `provider/id` 在不在模型目录里（set_model 同口径的 getModel：注册表查得到
   * 就算在，凭据可用性另算——不可用会在运行里以请求失败浮出来）。services
   * 缺省的装配（fromSession 不带 services）没有 modelRuntime，无从核对，按在处理。
   */
  private modelInCatalog(fullId: string): boolean {
    const runtime = this.services.modelRuntime;
    if (!runtime) return true;
    const slash = fullId.indexOf("/");
    return runtime.getModel(fullId.slice(0, slash), fullId.slice(slash + 1)) !== undefined;
  }

  /**
   * 会话是否已落盘：sessionFile 属性在新建时就指向预定路径，但 Pi 到首条
   * user/assistant 消息才真写文件——存在性才是「SDK 持久化已接管」的事实。
   */
  private sessionPersisted(): boolean {
    const file = this.session.sessionFile;
    return file !== undefined && existsSync(file);
  }

  // ── loadout（issue_21）：可编辑窗口、投影与首条 prompt 定稿 ──────────

  /**
   * 初始化还可编辑：首条 prompt 未受理（定稿旗标未置）且会话未落盘。
   * 两个条件任一满足即只读——旗标覆盖「已重建但文件尚未写」的窗口。
   */
  private loadoutEditable(): boolean {
    return !this.loadoutFinalized && !this.sessionPersisted();
  }

  /**
   * MCP 目录活读：server 名单与来源取「捕捉值 ∪ 当前扩展登记表」——扩展在
   * session_start 或更晚才 `pi.registerMcpServer` 的 server 由此进目录（开关
   * 与工具粒度才够得着）；per-server 工具分组用当前会话的活工具表重算。
   */
  private refreshLoadoutMcp(): void {
    this.loadoutState.refreshMcp(
      captureMcpCatalog({
        loaded: this.services.resourceLoader.getExtensions(),
        agentDir: this.services.agentDir,
        cwd: this.cwd,
        projectTrusted: this.loadoutTrusted,
      }),
      this.session.getAllTools().map((tool) => tool.name),
    );
  }

  private loadoutProjection(): SessionLoadout {
    // MCP 目录活读（见 refreshLoadoutMcp）
    this.refreshLoadoutMcp();
    const projection = this.loadoutState.projection(this.loadoutEditable());
    // per-model thinking 档随面返回（popover effort 选项来源，User 定稿：不硬编码七档）
    projection.faces.subagents.levels = modelLevelsOf(this.services.modelRuntime.getAvailableSnapshot());
    return projection;
  }

  /**
   * 首条 prompt 受理前的定稿：有 pending 编辑就把会话按编辑重建一次（零丢失，
   * 见 rebuildWithLoadout）。失败降级为按全量 loadout 继续受理本轮（stderr
   * 记原因），绝不把用户的首条消息变成失败应答。无论成败此后只读。
   */
  private async applyLoadoutBeforePrompt(): Promise<void> {
    if (this.loadoutFinalized) return; // 并发首条 prompt：重建只跑一次
    try {
      if (!this.loadoutState.isEmpty()) await this.rebuildWithLoadout();
    } catch (error) {
      this.log(
        `[runtime ${this.id}] loadout 应用失败，按全量初始化继续：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      // subagents 面移除集交给 manager（review 修复）：set 只写投影，dispatch
      // 期的拒绝靠它生效——重建成败都传（降级全量时移除仍然成立，拒绝语义
      // 在 manager 不在重建）。命名口径与 definitionFor 一致（trim+小写）。
      this.subagents?.manager.applyAgentRemovals(this.loadoutState.removedOf("subagents"));
      this.loadoutFinalized = true;
    }
  }

  /**
   * 按 pending loadout 重建会话（首条 prompt 前，Pi 未落盘）：
   * - **全新 services**：经 createAgentSessionServices 重装，过滤走 SDK 原生
   *   seam（skillsOverride/agentsFilesOverride/extensionsOverride）。不能复用
   *   旧 services 的 loader：它的扩展 runtime 是旧会话建出的，旧会话 dispose
   *   会把共享 runtime 染成 stale（粘性），新会话跟着报废；全新 services 自带
   *   全新 runtime，旧会话即可安全释放。
   * - createAgentSessionFromServices 注入 excludeTools（被移除工具 + 被移除
   *   MCP server 的 `mcp__<server>__*` 工具集）；模型与档位带到新会话；
   * - 换绑事件中继、派发器与 todos/queue/title 的会话引用、ask 信箱、
   *   todos/queue/title 面（按生效扩展集重建），最后释放旧会话并绑定扩展。
   * subagent override 在 set 时已载入 manager，移除集在定稿收尾传入
   *（applyAgentRemovals，重建成败都生效），spawn 期直接消费。
   */
  private async rebuildWithLoadout(): Promise<void> {
    const manager = this.session.sessionManager;
    if (!manager) throw new Error("session manager unavailable");
    const previous = this.session;
    const state = this.loadoutState;
    const removedExtensions = state.removedOf("extensions");
    const services = await this.assembleRebuiltServices();
    if (this.bashShell) syncBashShellSettings(this.bashShell, services.settingsManager);
    // 竞速守卫（review 修复）：装配期间 runtime 已 dispose——旧会话已由
    // dispose 释放，新 services 尚未绑会话可直接弃置；此后不再碰 previous
    //（disposed 会话的 model/level 读取不可靠）。
    if (this.disposed) return;
    for (const diagnostic of services.diagnostics) {
      this.log(`${diagnostic.type}: ${diagnostic.message}`);
    }
    const model = previous.model;
    const thinkingLevel = previous.thinkingLevel;
    const excludeTools = state.excludeTools();
    const created = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      ...(model ? { model: model as AnyModel } : {}),
      ...(excludeTools.length > 0 ? { excludeTools } : {}),
    });
    const session = created.session;
    if (created.modelFallbackMessage) this.log(`model fallback: ${created.modelFallbackMessage}`);
    // 竞速守卫（review 修复）：会话已建但尚未换绑——release 它再中止，否则
    // 新会话泄漏（this.session 仍指旧会话，dispose 只会释放到旧的那个）。
    if (this.disposed) {
      session.dispose();
      return;
    }
    // 批量消费语义（issue_8）与 attach 同款：内存直设，不写全局设置
    session.agent.steeringMode = "all";
    session.agent.followUpMode = "all";
    if (thinkingLevel !== undefined) session.setThinkingLevel(thinkingLevel);
    // 换绑：事件中继重订阅（处理器读 this.session），引用与桥换新
    this.unsubscribe();
    this.services = services;
    this.session = session;
    this.unsubscribe = session.subscribe((event: AgentSessionEvent) => this.onSessionEvent(event));
    if (this.sessionRef) this.sessionRef.session = session;
    if (this.servicesRef) this.servicesRef.services = services;
    if (this.answers) {
      this.answers = new AnswerRegistry(manager, INTERACTIVE_TOOLS, {
        inject: lateAnswerInjector(session),
        append: (customType, data) => {
          if (this.askBridge?.appendEntry) this.askBridge.appendEntry(customType, data);
          else manager.appendCustomEntry(customType, data);
        },
        log: this.log,
      });
      if (this.askBridge) {
        this.askBridge.current = {
          ask: (request) =>
            new Promise((resolve) => {
              this.answers?.announce(request.toolCallId, { questions: request.questions }, resolve);
            }),
        };
      }
    }
    // todos/queue/title 面按生效扩展集重建（settings 关掉的本来就不在清单里）
    const effectiveExtensions = this.loadoutCatalog.extensions.filter((path) => !removedExtensions.has(path));
    const zuInline = (name: string): boolean => effectiveExtensions.includes(`<inline:zu:${name}>`);
    this.todos.steer.clear();
    this.todos = todosSurfaceFor(session, this.runtimeOptions, this.stateDir, zuInline("todos"));
    if (this.queueHost) {
      const queueSurface = zuInline("queue") ? queueSurfaceFor(session, this.log) : undefined;
      this.queue = queueSurface;
      this.queueHost.current = queueSurface?.ledger ?? null;
    }
    this.title?.dispose();
    this.title = this.titleBridge && zuInline("title")
      ? buildTitleSurface({ session, manager, titleBridge: this.titleBridge, log: this.log })
      : undefined;
    // 旧会话最后释放：runner 失效、shutdown 处理器跑一遍（新 services 的
    // 扩展 runtime 是独立的，不受这次 invalidate 染污）
    previous.dispose();
    try {
      await session.bindExtensions({
        mode: "rpc",
        uiContext: this.uiContext(),
        abortHandler: () => {
          void session.abort();
        },
        onError: (failure) => {
          this.log(`extension error in ${this.id}: ${failure.event}: ${String(failure.error)}`);
        },
      });
    } catch (error) {
      this.log(`bindExtensions failed for ${this.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 这里不再查 disposed：换绑早已完成，this.session 已是新会话——期间的
    // dispose() 会释放它，无泄漏窗口可守。
  }

  /**
   * 重建期的 services 装配：与 attach 同一簇工厂与技能根，叠加 loadout 过滤
   * （SDK 的 override seam）。信任已在 attach 判定，显式传入不再询问；
   * 不发 resources 进度（boot 不重放，页面的 pending 投影即时画）。
   */
  private async assembleRebuiltServices(): Promise<AgentSessionServices> {
    const state = this.loadoutState;
    const removedSkills = state.removedOf("skills");
    const removedContext = state.removedOf("context");
    const removedExtensions = state.removedOf("extensions");
    const trusted = this.loadoutTrusted;
    const settingsManager = SettingsManager.create(this.cwd, this.services.agentDir, { projectTrusted: trusted });
    return createAgentSessionServices({
      cwd: this.cwd,
      agentDir: this.services.agentDir,
      settingsManager,
      modelRuntime: this.services.modelRuntime,
      resourceLoaderOptions: {
        ...packageOutputOptions(this.log),
        extensionFactories: [...OFFICIAL_BUILTIN_EXTENSIONS, ...(this.rebuildExtensionFactories ?? [])],
        extensionsOverride: (base) => ({
          ...hostExtensionsFirst(base),
          extensions: hostExtensionsFirst(base).extensions.filter((extension) => !removedExtensions.has(extension.path)),
        }),
        skillsOverride: (base) => ({ ...base, skills: base.skills.filter((skill) => !removedSkills.has(skill.name)) }),
        agentsFilesOverride: (base) => ({
          agentsFiles: base.agentsFiles.filter((file) => !removedContext.has(file.path)),
        }),
        ...(this.rebuildSkillPaths && this.rebuildSkillPaths.length > 0
          ? { additionalSkillPaths: this.rebuildSkillPaths }
          : {}),
      },
    });
  }

  /** 组一条应答并写出去；没有 data 时省略 data 字段 */
  private reply(
    commandId: string | undefined,
    command: string,
    data?: unknown,
    success = true,
  ): void {
    const response: RpcResponse = {
      ...(commandId !== undefined ? { id: commandId } : {}),
      type: "response",
      command,
      success,
      ...(success && data !== undefined ? { data } : {}),
      ...(!success ? { error: String(data) } : {}),
    } as RpcResponse;
    this.out(JSON.stringify(response));
  }

  // ── 扩展界面请求 ─────────────────────────────────────────────────
  //
  // 收发都在 UIDialogChannel（ui-channel.ts）：它在 attach 一开始就存在，
  // 这样装配期间的项目信任询问也能走同一条通道。

  private handleUIResponse(letter: string): void {
    let response: Record<string, unknown>;
    try {
      response = JSON.parse(letter) as Record<string, unknown>;
    } catch {
      this.reply(undefined, "parse", "invalid extension_ui_response json", false);
      return;
    }
    const id = typeof response.id === "string" ? response.id : undefined;
    if (!id) {
      this.log(`[runtime ${this.id}] extension_ui_response 缺少 id`);
      return;
    }
    this.uiChannel.settle(id, response);
  }

  /** 交互模式专属成员的首次调用记一条 stderr，避免刷屏 */
  private readonly loggedUnsupportedUI = new Set<string>();

  private unsupportedUI(name: string): void {
    if (this.loggedUnsupportedUI.has(name)) return;
    this.loggedUnsupportedUI.add(name);
    this.log(`[runtime ${this.id}] ui.${name} 是交互模式专属，线上模式不可用，已忽略`);
  }

  /** ExtensionUIContext 的线上实现：九种 method 原样上电线；交互模式专属的
   * 成员显式 no-op（首次调用记 stderr）， 扩展搬运后误用也不再崩 */
  private uiContext(): ExtensionUIContext {
    const dialogOpts = (opts?: { timeout?: number; signal?: AbortSignal }) =>
      opts?.timeout !== undefined ? { timeout: opts.timeout, ...(opts.signal ? { signal: opts.signal } : {}) } : (opts ?? {});
    const context = {
      // ── 对话类：上电线，等 extension_ui_response ──
      select: (title: string, options: string[], opts?: { timeout?: number; signal?: AbortSignal }) =>
        this.uiChannel.dialog("select", { title, options }, dialogOpts(opts)).then(
          (r) => (r.cancelled ? undefined : (r.value as string | undefined)),
        ),
      confirm: (title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) =>
        this.uiChannel.dialog("confirm", { title, message }, dialogOpts(opts)).then(
          (r) => (r.cancelled ? false : Boolean(r.confirmed)),
        ),
      input: (title: string, placeholder?: string, opts?: { timeout?: number; signal?: AbortSignal }) =>
        this.uiChannel.dialog("input", { title, ...(placeholder !== undefined ? { placeholder } : {}) }, dialogOpts(opts)).then(
          (r) => (r.cancelled ? undefined : (r.value as string | undefined)),
        ),
      editor: (title: string, prefill?: string) =>
        this.uiChannel.dialog("editor", { title, ...(prefill !== undefined ? { prefill } : {}) }).then(
          (r) => (r.cancelled ? undefined : (r.value as string | undefined)),
        ),
      // ── 通知类：上电线，不等应答 ──
      notify: (message: string, type?: "info" | "warning" | "error") =>
        this.uiChannel.notify("notify", { message, ...(type ? { notifyType: type } : {}) }),
      setStatus: (key: string, text: string | undefined) =>
        this.uiChannel.notify("setStatus", { statusKey: key, statusText: text }),
      setTitle: (title: string) => this.uiChannel.notify("setTitle", { title }),
      setWidget: (key: string, content: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) =>
        this.uiChannel.notify("setWidget", {
          widgetKey: key,
          widgetLines: content,
          ...(options?.placement ? { widgetPlacement: options.placement } : {}),
        }),
      setEditorText: (text: string) => this.uiChannel.notify("set_editor_text", { text }),
      // ── 交互模式专属：显式 no-op ──
      onTerminalInput: (_handler: unknown): (() => void) => {
        this.unsupportedUI("onTerminalInput");
        return () => {};
      },
      setWorkingMessage: (_message?: string) => this.unsupportedUI("setWorkingMessage"),
      setWorkingVisible: (_visible: boolean) => this.unsupportedUI("setWorkingVisible"),
      setWorkingIndicator: (_options?: unknown) => this.unsupportedUI("setWorkingIndicator"),
      setHiddenThinkingLabel: (_label?: string) => this.unsupportedUI("setHiddenThinkingLabel"),
      setFooter: (_factory: unknown) => this.unsupportedUI("setFooter"),
      setHeader: (_factory: unknown) => this.unsupportedUI("setHeader"),
      pasteToEditor: (_text: string) => this.unsupportedUI("pasteToEditor"),
      getEditorText: (): string => {
        this.unsupportedUI("getEditorText");
        return "";
      },
      addAutocompleteProvider: (_factory: unknown) => this.unsupportedUI("addAutocompleteProvider"),
      setEditorComponent: (_factory: unknown) => this.unsupportedUI("setEditorComponent"),
      getEditorComponent: (): undefined => {
        this.unsupportedUI("getEditorComponent");
        return undefined;
      },
      // 自绘组件没有线上对应物：拒绝而不是挂死调用方
      custom: <T>(_factory: unknown, _options?: unknown): Promise<T> => {
        this.unsupportedUI("custom");
        return Promise.reject(new Error("ui.custom 在线上模式不可用"));
      },
      getAllThemes: (): { name: string; path: string | undefined }[] => {
        this.unsupportedUI("getAllThemes");
        return [];
      },
      getTheme: (_name: string): Theme | undefined => {
        this.unsupportedUI("getTheme");
        return undefined;
      },
      setTheme: (_theme: string | Theme): { success: boolean; error?: string } => {
        this.unsupportedUI("setTheme");
        return { success: false, error: "setTheme 在线上模式不可用" };
      },
      getToolsExpanded: (): boolean => {
        this.unsupportedUI("getToolsExpanded");
        return false;
      },
      setToolsExpanded: (_expanded: boolean) => this.unsupportedUI("setToolsExpanded"),
      // 只读属性：SDK 的全局 theme 实例没有从根入口导出（exports 只放行
      // "." 与 "./rpc-entry"），给占位对象；目前没有扩展读它，
      // 搬扩展时如有需要再换真实实例
      theme: this.defaultTheme(),
    };
    // 上面的成员已覆盖全部线上可表达的面与显式 no-op；形状对齐交给这一处断言
    return context as unknown as ExtensionUIContext;
  }

  private themeStub: Theme | undefined;

  private defaultTheme(): Theme {
    this.unsupportedUI("theme");
    this.themeStub ??= (initTheme(), {} as unknown as Theme);
    return this.themeStub;
  }
}
