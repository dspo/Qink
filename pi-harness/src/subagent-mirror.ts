/**
 * 子代理会话的**只读镜像通道**（read-only mirror）。
 *
 * 地址：宿主用 sheetId `subsession:<captainId>/<runId>`。PiSessionSheet 的派生式
 * 对它原样透传，所以到达复用器的信封是 `/sessions/subsession:<captainId>/<runId>`，
 * 控制面 `open` 的 `id` 同串——判别全在 harness，宿主侧零改动。
 *
 * 为什么镜像一条会话，而不是新造一条「读子代理转录」的 RPC 通道：子会话本来
 * 就是真 Pi 会话（`SessionManager.create(captain.cwd, dir, { id: runId })`），
 * 页面要的是它的富转录投影（EntryRow / 工具卡 / 思考块 / rail），那套投影只认
 * Pi 的条目与事件词汇。`_zu/subagents/transcript` 给的压扁 PlainMessage 只能
 * 显示纯文本，等于把投影重写一遍（决策记录 Q46）。
 *
 * 三条纪律：
 * - **只读**：写面命令一律显式拒绝（`read-only subagent session`），应答文案
 *   逐条一致；放行的只有 `get_state` / `get_entries` / `get_messages`。
 * - **不创建**：解析不出既有的子会话就 `open` 失败并带上原因，绝不
 *   `SessionManager.create` 出一条不存在的空会话（对照  的「不创建占位
 *   session」纪律，也对照 `SubagentManager.transcript()` 的「空转录会被误当成
 *   一次成功读取」）。
 * - **不牵连**：事件只走本镜像自己的出站口，绝不进 captain 的信封、绝不 bump
 *   captain 的 `lastActivityAt`；`close` 只摘自己的订阅，绝不影响 captain 与 run。
 *
 * 数据源接缝（`SubagentMirrorSource`）由本文件**定义**、由 `subagents.ts` 实现
 * （三源裁决挨着 `transcript()` 放）。本文件不导入任何运行期的 Pi/SDK 代码，
 * 事件序列化与数据源都靠注入——镜像本体因此可以完全用假件测。
 */

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { RpcResponse, SessionActivity, SessionLiveState } from "@steer/pi-contracts";
import type { SessionRuntime } from "./mux";
import type { SubagentStatus } from "./subagents";

/** 镜像地址的前缀（宿主侧的 kind 名） */
export const SUBSESSION_ADDRESS_PREFIX = "subsession:";

/** 写面拒绝的统一文案：页面与测试都按它断言，别改措辞 */
export const SUBAGENT_MIRROR_READ_ONLY_ERROR = "read-only subagent session";

/**
 * 在途一轮的事件行缓存上限。**与 `runtime.ts` 的同名常量必须相等**（相等是纪律，
 * 不同步就是 bug：重放窗口与页面重建口径不一致），测试里有断言钉住
 * （`subagent-mirror.test.ts` 的「两处缓存上限不许漂移」）。这里刻意不 import
 * 那个常量：引 `runtime.ts` 会把 Pi SDK 拉进镜像的模块图，镜像要保持在纯假件
 * 下可测。
 */
export const MAX_TURN_BUFFER_BYTES = 8 * 1024 * 1024;

/** 镜像地址的解析结果 */
export interface SubagentMirrorAddress {
  captainId: string;
  runId: string;
}

/**
 * 解析 `subsession:<captainId>/<runId>`。不是这个形状就返回 undefined——
 * 复用器据此把「含 `:` 但不是镜像地址」的 id 判成非法会话 id。
 *
 * 段内不许再出现 `:` 或 `/`（runId/captainId 都是本仓库自己铸造的 id，不含
 * 这两个字符），也不许含空格（信封按第一个空格切路由，带空格根本回不来）。
 */
export function parseSubagentMirrorAddress(id: string): SubagentMirrorAddress | undefined {
  if (!id.startsWith(SUBSESSION_ADDRESS_PREFIX)) return undefined;
  const rest = id.slice(SUBSESSION_ADDRESS_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  const captainId = rest.slice(0, slash);
  const runId = rest.slice(slash + 1);
  for (const part of [captainId, runId]) {
    if (part.includes(":") || part.includes("/") || part.includes(" ")) return undefined;
    // `.` 与 `..` 不是合法的 id 段：它们会让数据源把别处的目录当成某个 captain
    // 的子代理根（`subagents/<captainId>/` 的 `<captainId>` 位，`..` 即上跳一级）。
    // 物理路径闸（subagents.ts）是第二道，两道独立，不合并。
    if (part === "." || part === "..") return undefined;
  }
  return { captainId, runId };
}

/** 一个运行的活态字段（`status`/`liveState` 现算用；不读会话文件） */
export interface SubagentMirrorRecord {
  /** 运行状态词汇；名册里没这条 run 时 `unknown` */
  status: SubagentStatus | "unknown";
  startedAt?: number;
  settledAt?: number;
  /** 产生这条状态的那一代（Q45） */
  execution?: string;
}

/** `get_state` 的事实字段：只有事实，没有现值就不带（页面按缺省降级呈现） */
export interface SubagentMirrorFacts {
  sessionId?: string;
  sessionFile?: string;
  messageCount?: number;
  /** 只有 live 会话面才可能带：子会话现用的模型 */
  model?: unknown;
  /** 只有 live 会话面才可能带：子会话现用的思考档位 */
  thinkingLevel?: string;
  /** 只有 live 会话面才可能带：子会话此刻是否在流式中 */
  isStreaming?: boolean;
}

/**
 * 一个子代理运行的**会话面**：原样的 Pi 会话条目 + 事件订阅。
 * `entries`/`facts`/`messages` 都是惰性的（文件源每次调用才打开），会话对象
 * 已释放时它们可以抛——镜像把抛错转成失败应答，不静默给空快照。
 */
export interface SubagentMirrorFace {
  /** 产生这份会话面的执行世代（Q45）；换代重挂的比对键，无从得知时不带 */
  readonly execution?: string;
  /** 原样会话条目（`SessionManager.getEntries()`）与叶子 id */
  entries(): { entries: unknown[]; leafId: string | null };
  /** 原样消息（`get_messages` 的载荷） */
  messages(): unknown[];
  /** `get_state` 的事实字段 */
  facts(): SubagentMirrorFacts;
  /** 事件订阅（只有 live 会话面有）；返回摘除函数 */
  subscribe?(listener: (event: AgentSessionEvent) => void): () => void;
}

/** 数据源对一个运行的裁决结果：会话面，或带上原因的显式失败 */
export type SubagentMirrorResolution =
  | { ok: true; face: SubagentMirrorFace }
  | { ok: false; error: string };

/**
 * 镜像的数据源接缝。生产实现在 `subagents.ts`：captain runtime 活着就用它的
 * `SubagentManager`（live 会话面 / 落定读文件），captain 不在就退回状态根下的
 * 名册与转录文件。实现方**绝不**得创建会话或拉起 runtime。
 */
export interface SubagentMirrorSource {
  /** 三源裁决：会话面，或显式失败 */
  resolve(captainId: string, runId: string): SubagentMirrorResolution;
  /** 运行记录的活态字段；名册里没有这条 run 时 undefined（不读会话文件） */
  record(captainId: string, runId: string): SubagentMirrorRecord | undefined;
}

export interface SubagentMirrorDeps {
  /** 完整镜像地址 */
  id: string;
  /** 镜像自己的出站口（复用器绑定的闭包；绝不复用 captain 的口） */
  out: (line: string) => void;
  log: (line: string) => void;
  /** 解析子会话的数据源；undefined = 这台进程里根本没有可查的名册 */
  resolve: (captainId: string, runId: string) => SubagentMirrorSource | undefined;
  /** Pi 会话事件 → 线上事件行的唯一序列化（生产传 `runtime.ts` 的 `toWireEvent`） */
  toWireEvent: (event: AgentSessionEvent) => unknown;
  /** 注入时钟（测试用） */
  now?: () => number;
}

/**
 * `SessionRuntime` 的只读实现。一个镜像地址一个实例，复用器的 `entries` 表里
 * 独立占一项（keyed by 镜像 id），与 captain 的表项互不影响。
 */
export class SubagentMirror implements SessionRuntime {
  readonly id: string;
  private readonly captainId: string;
  private readonly runId: string;
  private readonly out: (line: string) => void;
  private readonly log: (line: string) => void;
  private readonly source: (captainId: string, runId: string) => SubagentMirrorSource | undefined;
  private readonly wireEvent: (event: AgentSessionEvent) => unknown;
  private readonly now: () => number;
  /** 镜像的建立时刻：运行记录给不出时刻时的稳定兜底（别让 activity 每秒漂） */
  private readonly attachedAt: number;
  /**
   * 当前已订阅的执行世代（Q45）。换代检测搭在复用器的 1s 活态心跳上，
   * 比的就是它：见 `syncGeneration()`（定案见决策记录 Q46）。
   */
  private generation: string | undefined;
  /** 本镜像自己的事件订阅摘除函数（换代/释放时经它摘掉） */
  private detachEvents: (() => void) | null = null;
  private disposed = false;
  // 在途一轮的事件行缓存：窗口与上限照抄 runtime.ts 的纪律（agent_start 起重记，
  // agent_settled 即弃，超限弃重放）
  private turnLines: string[] = [];
  private turnBytes = 0;
  private turnRecording = false;
  private turnCapped = false;

  /**
   * 建立镜像。**附着时刻就裁决**：解析不出既有的子会话直接抛，复用器的
   * `open` 据此回 `ok:false` 并带上原因——不静默建会话、不空快照冒充成功。
   */
  static create(deps: SubagentMirrorDeps): SubagentMirror {
    const mirror = new SubagentMirror(deps);
    mirror.reattach();
    return mirror;
  }

  private constructor(deps: SubagentMirrorDeps) {
    const address = parseSubagentMirrorAddress(deps.id);
    if (!address) throw new Error(`invalid subagent mirror address: ${deps.id}`);
    this.id = deps.id;
    this.captainId = address.captainId;
    this.runId = address.runId;
    this.out = deps.out;
    this.log = deps.log;
    this.source = deps.resolve;
    this.wireEvent = deps.toWireEvent;
    this.now = deps.now ?? (() => Date.now());
    this.attachedAt = this.now();
  }

  // ── 数据源 ────────────────────────────────────────────────────────

  /** 当前世代裁决出的会话面；失败或没有数据源时抛（调用方转成失败应答） */
  private faceOrThrow(): SubagentMirrorFace {
    const source = this.source(this.captainId, this.runId);
    if (!source) throw new Error(`no subagent roster available for captain ${this.captainId}`);
    const resolved = source.resolve(this.captainId, this.runId);
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.face;
  }

  /** 活态现算：读运行记录，不读会话文件（`tickActivity` 每秒会调到） */
  private activity(): { running: boolean; failed: boolean; lastActiveAt: number; queued: boolean } {
    const record = this.source(this.captainId, this.runId)?.record(this.captainId, this.runId);
    const settled = record?.settledAt !== undefined;
    const running =
      (record?.status === "queued" || record?.status === "running") && !settled;
    return {
      running,
      queued: running && record?.status === "queued",
      failed: record?.status === "failed",
      // startedAt/settledAt 就是镜像的「最近活动」：它不跑自己的 turn，没有
      // 事件驱动的活动时刻可用，也不该借用 captain 的（那会让查看器污染被查看者）。
      // 名册给不出时刻（只剩转录文件、无记录）时兜到镜像自己的建立时刻：
      // 拿 now 兜底会让 activity 快照每秒都「变化」，复用器等值不重发就失效了。
      lastActiveAt: record?.settledAt ?? record?.startedAt ?? this.attachedAt,
    };
  }

  // ── SessionRuntime：生命周期 ──────────────────────────────────────

  /**
   * 恒为 true：镜像是查看器，没有内存代价，不该按「有没有 turn 在跑」休眠。
   * 复用器的休眠/回收遍历按镜像表项跳过它（mux.ts 的 `entry.mirror`），所以
   * 这个 true 只是「随时可释放」的意思，不是「该被释放」。
   *
   * 但镜像**计入 `liveRuntimeCount`**（也就是只要它活着，复用器不自判空闲退出）：
   * 这是失败安全，不是资源偏好。只读页没有再发命令的通路——captain 会话页靠
   * 用户下一次 `send` 触发重 open 而后端自动拉起，只读页既不 send 也无 retry
   * 入口：后端因空闲退了，那张页签就静默搁浅成打开那一刻的快照，用户除了切走
   * 再切回（重载）没有恢复动作。所以「有只读镜像在 = 进程不许走」是正确性约束。
   */
  get sleepable(): boolean {
    return true;
  }

  /** 终止谓词：在飞（queued/running 且未落定）就算 running，其余分量恒为否 */
  status(): SessionActivity {
    const { running, queued } = this.activity();
    return {
      running,
      turnRunning: running,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      ...(running ? { summary: queued ? "子代理排队中" : "子代理运行中" } : {}),
    };
  }

  /**
   * 容器行活态：同样从运行记录现算；`lastTurnFailed` 即 run.status === failed。
   *
   * 这条也是**换代重挂的唯一触发点**（`syncGeneration()`）：复用器每 1s 对每个
   * 活 runtime 调一次 `liveState()`（mux.ts 的 `tickActivity` 既有纪律），镜像
   * 把换代检测搭在这条既有心跳上——不新增计时器、不让 manager 反向钩镜像，
   * 重挂时机与容器行活态的刷新时机天然同频（定案见决策记录 Q46）。
   */
  liveState(): SessionLiveState {
    this.syncGeneration();
    const { running, failed, lastActiveAt } = this.activity();
    return {
      running,
      turnRunning: running,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: failed,
      lastActiveAt,
    };
  }

  /**
   * 心跳：空操作。镜像的活动时刻来自运行记录，把 `lastActiveAt` 刷成「现在」
   * 是造假——查看器开着不等于子代理在动。
   */
  markActive(): void {
    // 刻意什么都不做
  }

  /** 释放 = 摘订阅。幂等；绝不碰 captain 与 run */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.turnLines = [];
    this.turnBytes = 0;
    this.turnRecording = false;
  }

  /**
   * 优雅释放：与 `dispose` 同一路。镜像没有 in-flight turn 可 abort，也绝不该
   * 因页面关闭而去级联 captain 或打断子代理运行。
   */
  async gracefulDispose(_graceMs: number): Promise<void> {
    this.dispose();
  }

  /** 镜像不发界面请求（只读、不弹窗） */
  pendingUIRequests(): unknown[] {
    return [];
  }

  /** 在途一轮已转发的线上事件行（页面重载后由复用器的幂等 open 重放） */
  turnReplayLines(): string[] {
    return this.turnCapped ? [] : this.turnLines;
  }

  // ── 世代与订阅 ────────────────────────────────────────────────────

  /**
   * 世代随挂：把当前世代的订阅对齐到**现裁决出的那一代**的会话面。
   *
   * 为什么搭在 `liveState()` 上：复用器每 1s 对每个活 runtime 取一次活态快照
   * （mux.ts 的 `tickActivity`），镜像的快照本就是「从运行记录现算」，换代检测
   * 走在同一条路上既不用新增计时器，也不会让 `SubagentManager` 反向钩住镜像。
   * 被否的两条：manager 在 `begin()`/`settle()` 上通知镜像重挂（派发面凭空多
   * 一条指向查看器的边，没人看时也得带着它跑）、镜像自轮询（第二个计时器，
   * 与活态心跳各走各的节奉）。
   *
   * 判据是「**该不该有订阅**」与「**现在有没有订阅**」这两件事比一比（抗抖动就
   * 靠它，同拍反复 detach/attach 是不可能的）：
   * - 世代变了（live 期间 `resume` 开新一代，Q45）→ 重挂：摘旧订阅、挂新的；
   * - 世代未变但该挂上而没挂（附着时 run 还在排队，子会话当时未建）→ 挂上第一代；
   * - 世代未变但该没有而还挂着（run 落定，live 面退成文件面）→ 摘掉：那条订阅
   *   握着一个已 dispose 的会话对象，留着就是每个看过一遍的只读页签泄漏一条
   *   子会话；摘掉之后本方法与 `detach()` 都幂等，后续心跳不再动；
   * - 其余一律不动，包括现裁决暂时报错（换代窗口里旧会话已释、新会话未建）——
   *   下一拍再看。
   *
   * 重挂**即弃旧一代的在途缓存**（`reattach()` 里重置）：旧一代的行对新一代没有
   * 意义，拿它们重放会画出两条不相干的消息头；页面靠 `get_entries` 快照重建。
   * 除这一条外，重挂不改 `turnReplayLines()` 的其余语义，也不改 `markActive()`
   * 的空操作与 `lastActiveAt` 的记录口径。
   */
  private syncGeneration(): void {
    if (this.disposed) return;
    let face: SubagentMirrorFace;
    try {
      face = this.faceOrThrow();
    } catch {
      return;
    }
    const sameGeneration = face.execution === this.generation;
    const subscribed = this.detachEvents !== null;
    if (sameGeneration && subscribed === Boolean(face.subscribe)) return;
    this.reattach(face);
  }

  /**
   * 按世代建立订阅：销掉旧句柄、记下 `execution`、挂上事件转发。
   * `preResolved` 给已裁决好的会话面（心跳重挂走这条，不重复裁决一次）。
   */
  private reattach(preResolved?: SubagentMirrorFace): void {
    const face = preResolved ?? this.faceOrThrow();
    this.detach();
    this.generation = face.execution;
    // 换代即弃旧一代的在途缓存（见 syncGeneration 的注释）
    this.turnLines = [];
    this.turnBytes = 0;
    this.turnRecording = false;
    this.turnCapped = false;
    this.detachEvents = face.subscribe?.((event) => this.forward(event)) ?? null;
  }

  private detach(): void {
    const off = this.detachEvents;
    this.detachEvents = null;
    try {
      off?.();
    } catch {
      // 会话已释放：订阅本就该没了
    }
  }

  /** 事件转发：只走本镜像自己的出站口 */
  private forward(event: AgentSessionEvent): void {
    if (this.disposed) return;
    const line = JSON.stringify(this.wireEvent(event));
    this.recordTurnLine(line, event.type);
    this.out(line);
  }

  /** 记一行进在途一轮的缓存（窗口边界与上限同 runtime.ts） */
  private recordTurnLine(line: string, eventType: string): void {
    if (eventType === "agent_start") {
      this.turnRecording = true;
      this.turnCapped = false;
      this.turnLines = [];
      this.turnBytes = 0;
    } else if (eventType === "agent_settled") {
      this.turnRecording = false;
      this.turnCapped = false;
      this.turnLines = [];
      this.turnBytes = 0;
      return;
    }
    if (!this.turnRecording || this.turnCapped) return;
    const bytes = Buffer.byteLength(line) + 1;
    if (this.turnBytes + bytes > MAX_TURN_BUFFER_BYTES) {
      this.turnCapped = true;
      this.turnLines = [];
      this.turnBytes = 0;
      this.log(
        `[mirror ${this.id}] 本轮事件行缓存超过 ${MAX_TURN_BUFFER_BYTES} 字节，放弃缓存且不再重放：` +
          "页面切回时只以 get_entries 快照重建，在途消息的前半段可能缺失到 message_end",
      );
      return;
    }
    this.turnLines.push(line);
    this.turnBytes += bytes;
  }

  // ── 信纸进来 ─────────────────────────────────────────────────────

  handleLetter(letter: string): void {
    if (this.disposed) {
      const { command, commandId } = peekCommand(letter);
      this.reply(commandId, command, `session ${this.id} disposed`, false);
      return;
    }
    let command: { type?: unknown; id?: unknown; since?: unknown; [key: string]: unknown };
    try {
      const parsed = JSON.parse(letter) as unknown;
      if (!parsed || typeof parsed !== "object") {
        this.reply(undefined, "parse", "invalid json: not an object", false);
        return;
      }
      command = parsed as typeof command;
    } catch (error) {
      this.reply(
        undefined,
        "parse",
        `invalid json: ${error instanceof Error ? error.message : String(error)}`,
        false,
      );
      return;
    }
    const type = typeof command.type === "string" ? command.type : "";
    const commandId = typeof command.id === "string" ? command.id : undefined;
    try {
      switch (type) {
        case "get_state": {
          this.reply(commandId, type, this.faceOrThrow().facts());
          return;
        }
        case "get_entries": {
          const { entries, leafId } = this.faceOrThrow().entries();
          // `since` 与 runtime.ts 同语义：从该条目 id 之后开始给
          let page = entries;
          if (typeof command.since === "string" && command.since.length > 0) {
            const index = entries.findIndex(
              (entry) => (entry as { id?: unknown }).id === command.since,
            );
            if (index >= 0) page = entries.slice(index + 1);
          }
          this.reply(commandId, type, { entries: page, leafId });
          return;
        }
        case "get_messages": {
          this.reply(commandId, type, { messages: this.faceOrThrow().messages() });
          return;
        }
        default: {
          // 写面（prompt/steer/follow_up/abort/clear_queue/set_model/
          // set_thinking_level/compact/set_session_name/`_zu/*`）与其余命令
          // 一律同一句拒绝：镜像没有可写的一面，也不假装「这条命令不认识」
          this.reply(commandId, type || "unknown", SUBAGENT_MIRROR_READ_ONLY_ERROR, false);
          return;
        }
      }
    } catch (error) {
      // 会话面对象可能已随子会话释放而抛：那是显式失败，不是空快照
      this.reply(commandId, type || "unknown", error instanceof Error ? error.message : String(error), false);
    }
  }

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
}

/** 失败应答要带回 command 与 id：入站行坏了也得尽量认出这两样（同 runtime.ts） */
function peekCommand(letter: string): { command: string; commandId: string | undefined } {
  let command = "parse";
  let commandId: string | undefined;
  try {
    const parsed = JSON.parse(letter) as { type?: unknown; id?: unknown };
    if (typeof parsed.type === "string") command = parsed.type;
    if (typeof parsed.id === "string") commandId = parsed.id;
  } catch {
    // 保持 "parse"、无 id
  }
  return { command, commandId };
}
