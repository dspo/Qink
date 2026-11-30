/**
 * 核心会话 runtime：一个 Pi 会话的完整线上语义（docs/pi-harness-protocol.md §3）。
 *
 * 用 SDK 的公开 API 装配（参照我们自己的 /pi-harness/src/pi/services.ts
 * 与 acp/pi-session.ts，Clean Room：SDK 只用 `.d.ts` 契约与公开导出）：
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
  type JsonAgentSessionEvent,
  type RpcCommand,
  type RpcResponse,
  type SlashCommandInfo,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { hostExtensionsFirst } from "./host-extensions";
import type { SessionRuntime } from "./mux";
import { OFFICIAL_BUILTIN_EXTENSIONS } from "./official";
import { resolveProjectTrust } from "./trust";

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
   * 本会话的宿主 inline 工厂，排在官方内置之后。ask/todos 这类带
   * per-session 状态的扩展由调用方组装（`composeExtensions().factories`）；
   * 静态注册表目前为空，装配点先就绪。
   */
  extensionFactories?: InlineExtension[];
  /** 宿主扩展随行的技能根（`composeExtensions().skillDirs`） */
  additionalSkillPaths?: string[];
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
 */
const MAX_TURN_BUFFER_BYTES = 8 * 1024 * 1024;

// ── 装配（搬自  的 services.ts，去掉 ACP 直供通道） ─────────────
//
// 装配序与 CLI 一致：设置 → 资源装载器（带信任判定）→ 扩展工厂注册 →
// 模型刷新。官方内置扩展（codemode / tool-search / mcp）用 `builtin: true`
// 复刻 CLI 语义；宿主 inline 工厂排在内置之后，再由 `hostExtensionsFirst`
// 整体前移，压过 `~/.pi` 里的用户包（同名工具先注册者赢）。
//
// MCP 不搬  的 ACP `mcpServers` 直供通道：官方 `mcp` 扩展自行发现
// `mcp.json` 并按项目信任门控加载。

/** 一个 agent 目录一个 ModelRuntime，全进程共享鉴权与模型表 */
const sharedRuntimes = new Map<string, Promise<ModelRuntime | undefined>>();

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
 */
export async function assembleServices(options: PiRuntimeOptions): Promise<AgentSessionServices> {
  const agentDir = options.agentDir ?? getAgentDir();
  // 信任的判定在装载器发现项目资源后（resourceLoaderReloadOptions）进行，
  // 这样扩展的 project_trust 处理器也能参与；见 trust.ts 的判定顺序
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
                log: options.log,
              });
              if (decision.required && !decision.trusted) {
                options.log(`project ${options.cwd} 未信任：本地 .pi 设置、扩展、技能与 MCP 服务器未加载`);
              }
              return decision.trusted;
            },
          },
        }
      : {}),
  });
  for (const diagnostic of services.diagnostics) {
    options.log(`${diagnostic.type}: ${diagnostic.message}`);
  }
  return services;
}

/**
 * 按 id 找会话文件（Pi 命名 `<timestamp>_<sessionId>.jsonl`）。
 * 搬自  的 findPiSessionFile：有界行走，取 mtime 最新的一个。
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
 * AgentSessionEvent → JsonAgentSessionEvent：除 message_update 外原样；
 * message_update 只留 usage 与 assistantMessageEvent（去掉 cumulative 的
 * partial；toolcall_start 从 partial 里取工具调用的 id 与 name 补上）。
 */
export function toWireEvent(event: AgentSessionEvent): JsonAgentSessionEvent {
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
  } as JsonAgentSessionEvent;
}

// ── runtime 本体 ───────────────────────────────────────────────────

/** 未决界面请求：等宿主应答（或超时/中止） */
interface PendingUIDialog {
  request: Record<string, unknown>;
  resolve: (response: Record<string, unknown>) => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class PiSessionRuntime implements SessionRuntime {
  readonly id: string;
  readonly cwd: string;
  private readonly out: (line: string) => void;
  private readonly log: (line: string) => void;
  private readonly services: AgentSessionServices;
  private readonly session: AgentSession;
  private readonly pendingUI = new Map<string, PendingUIDialog>();
  private uiSeq = 0;
  private disposed = false;
  private readonly unsubscribe: () => void;
  // 在途一轮的事件行缓存（B2：页面重载后重建流式中的消息）。turnRecording
  // 标记窗口：从最近的 agent_start 起，到 agent_settled 止；超限后置 turnCapped，
  // 本轮不再缓存也不再重放
  private turnLines: string[] = [];
  private turnBytes = 0;
  private turnRecording = false;
  private turnCapped = false;

  private constructor(
    services: AgentSessionServices,
    session: AgentSession,
    options: PiRuntimeOptions,
  ) {
    this.id = options.id;
    this.cwd = options.cwd;
    this.out = options.out;
    this.log = options.log;
    this.services = services;
    this.session = session;
    // 事件：每个事件一行，经线上形式转换后从本会话的输出口出去；
    // 同时记进在途一轮的缓存，供页面重载后的 open 重放
    this.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      const line = JSON.stringify(toWireEvent(event));
      this.recordTurnLine(line, event.type);
      this.out(line);
    });
  }

  /** 建立或附着：有会话文件就附着，没有就按同一个 id 新建 */
  static async attach(options: PiRuntimeOptions): Promise<PiSessionRuntime> {
    const agentDir = options.agentDir ?? getAgentDir();
    const services = await assembleServices({ ...options, agentDir });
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
    const created = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
    });
    const runtime = new PiSessionRuntime(services, created.session, options);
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
  }

  /**
   * 测试入口：用给定的（假）session 构造 runtime。不做文件、模型、扩展
   * 绑定与信任判定；services 缺省时模型类命令会走失败应答。
   */
  static fromSession(
    session: AgentSession,
    options: PiRuntimeOptions,
    services?: AgentSessionServices,
  ): PiSessionRuntime {
    const resolvedServices = services ?? ({ agentDir: options.agentDir ?? getAgentDir() } as AgentSessionServices);
    return new PiSessionRuntime(resolvedServices, session, options);
  }

  get sleepable(): boolean {
    return (
      !this.disposed &&
      this.session.isIdle &&
      !this.session.isCompacting &&
      !this.session.isBashRunning &&
      this.pendingUI.size === 0
    );
  }

  /** 未决的对话类界面请求（open 幂等时重发，页面重载后找回） */
  pendingUIRequests(): unknown[] {
    return [...this.pendingUI.values()].map((pending) => pending.request);
  }

  /** 在途一轮已发出的事件行（按序、原样）。一轮不在跑或超限放弃缓存时为空 */
  turnReplayLines(): string[] {
    return this.turnCapped ? [] : this.turnLines;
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
    for (const pending of this.pendingUI.values()) {
      this.clearPendingTimeout(pending);
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener("abort", pending.onAbort);
      }
    }
    this.pendingUI.clear();
    this.unsubscribe();
    try {
      this.session.dispose();
    } catch {
      // 已释放
    }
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
      switch (type) {
        // ── 对话 ──
        case "prompt": {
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
          this.reply(commandId, type, { disposition });
          return;
        }
        case "follow_up": {
          const disposition: WireQueuedDisposition = await this.session.followUp(command.message, command.images, {
            source: "rpc" as InputSource,
          });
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
          this.reply(commandId, type, model);
          return;
        }
        case "get_available_thinking_levels": {
          this.reply(commandId, type, { levels: this.session.getAvailableThinkingLevels() });
          return;
        }
        case "set_thinking_level": {
          this.session.setThinkingLevel(command.level);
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
          this.session.setSessionName(command.name);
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

  /** 发一条对话类界面请求并等应答；timeout/signal 到点按取消结算 */
  private uiDialog(
    method: string,
    params: Record<string, unknown>,
    opts?: { timeout?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const id = `ui-${++this.uiSeq}`;
      // 调用方传了 timeout 就写进请求：Pi 自带 RPC 模式也这么做（rpc-mode.js
      // 把 opts.timeout 放进 select/confirm/input 请求，类型定义里可选），
      // 页面重载后靠它知道这枚请求还剩多长寿命；没传就不带，负载一个字段不改
      const request = {
        type: "extension_ui_request",
        id,
        method,
        ...params,
        ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
      };
      const pending: PendingUIDialog = { request, resolve, ...(opts?.signal ? { signal: opts.signal } : {}) };
      const cancel = () => this.settleUI(id, { type: "extension_ui_response", id, cancelled: true });
      if (opts?.timeout !== undefined && opts.timeout > 0) {
        pending.timer = setTimeout(cancel, opts.timeout);
      }
      if (opts?.signal) {
        if (opts.signal.aborted) {
          resolve({ type: "extension_ui_response", id, cancelled: true });
          return;
        }
        pending.onAbort = cancel;
        opts.signal.addEventListener("abort", cancel, { once: true });
      }
      this.pendingUI.set(id, pending);
      this.out(JSON.stringify(request));
    });
  }

  /** 通知类界面请求：不需要应答，但线上类型要求带 id */
  private uiNotify(method: string, params: Record<string, unknown>): void {
    const id = `ui-${++this.uiSeq}`;
    this.out(JSON.stringify({ type: "extension_ui_request", id, method, ...params }));
  }

  private settleUI(id: string, response: Record<string, unknown>): void {
    const pending = this.pendingUI.get(id);
    if (!pending) return; // 已结算过（超时/中止/晚到）
    this.clearPendingTimeout(pending);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    this.pendingUI.delete(id);
    pending.resolve(response);
  }

  private clearPendingTimeout(pending: PendingUIDialog): void {
    if (pending.timer) clearTimeout(pending.timer);
  }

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
    this.settleUI(id, response);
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
        this.uiDialog("select", { title, options }, dialogOpts(opts)).then(
          (r) => (r.cancelled ? undefined : (r.value as string | undefined)),
        ),
      confirm: (title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) =>
        this.uiDialog("confirm", { title, message }, dialogOpts(opts)).then(
          (r) => (r.cancelled ? false : Boolean(r.confirmed)),
        ),
      input: (title: string, placeholder?: string, opts?: { timeout?: number; signal?: AbortSignal }) =>
        this.uiDialog("input", { title, ...(placeholder !== undefined ? { placeholder } : {}) }, dialogOpts(opts)).then(
          (r) => (r.cancelled ? undefined : (r.value as string | undefined)),
        ),
      editor: (title: string, prefill?: string) =>
        this.uiDialog("editor", { title, ...(prefill !== undefined ? { prefill } : {}) }).then(
          (r) => (r.cancelled ? undefined : (r.value as string | undefined)),
        ),
      // ── 通知类：上电线，不等应答 ──
      notify: (message: string, type?: "info" | "warning" | "error") =>
        this.uiNotify("notify", { message, ...(type ? { notifyType: type } : {}) }),
      setStatus: (key: string, text: string | undefined) =>
        this.uiNotify("setStatus", { statusKey: key, statusText: text }),
      setTitle: (title: string) => this.uiNotify("setTitle", { title }),
      setWidget: (key: string, content: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) =>
        this.uiNotify("setWidget", {
          widgetKey: key,
          widgetLines: content,
          ...(options?.placement ? { widgetPlacement: options.placement } : {}),
        }),
      setEditorText: (text: string) => this.uiNotify("set_editor_text", { text }),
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
      // "." 与 "./rpc-entry"），给占位对象；目前没有扩展读它（ 的
      // 扩展也不用），搬扩展时如有需要再换真实实例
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
