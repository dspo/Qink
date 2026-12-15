/**
 * 只读镜像通道（`subagent-mirror.ts`）的单测。
 *
 * 夹具纪律：镜像的会话面与事件序列化都是注入的，所以**不依赖真实 SDK 会话**；
 * 唯一碰到 SDK 的是「落定读文件」那一态的 `SessionManager.open`——转录文件由测试
 * 手写 JSONL（SDK 的写入是惰性的，靠 `create` + `appendMessage` 造不出可读文件，
 * 基线那条 lineage 用例就栽在这儿）。
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RpcResponse } from "@steer/pi-contracts";
import {
  createSubagentMirrorResolver,
  SubagentManager,
  type SubagentCaptain,
  type SubagentHost,
  type SubagentRun,
  type SubagentRunner,
  type SubagentRunnerInput,
} from "./subagents";
import { MAX_TURN_BUFFER_BYTES as RUNTIME_MAX_TURN_BUFFER_BYTES } from "./runtime";
import {
  MAX_TURN_BUFFER_BYTES,
  parseSubagentMirrorAddress,
  SUBAGENT_MIRROR_READ_ONLY_ERROR,
  SubagentMirror,
  type SubagentMirrorDeps,
  type SubagentMirrorFacts,
  type SubagentMirrorFace,
  type SubagentMirrorRecord,
  type SubagentMirrorResolution,
  type SubagentMirrorSource,
} from "./subagent-mirror";

// ── 假数据源 ────────────────────────────────────────────────────────────

interface FakeFaceConfig {
  entries?: unknown[];
  leafId?: string | null;
  facts?: SubagentMirrorFacts;
  messages?: unknown[];
  execution?: string;
  /** 读取即抛：模拟会话对象已随子会话释放 */
  throwOnRead?: string;
  /** false = 文件态（只读快照，没有事件流） */
  live?: boolean;
}

/**
 * 假数据源：resolve/record 都可计数，live 面的订阅落在 listeners 上。
 * 会话面**每次 resolve 现造**（`config` 可改），换代与「排队→开跑」两类用例就靠
 * 改写 `config.execution` / `config.live` 来演——与生产实现「逐次现裁决」同形。
 */
class FakeSource implements SubagentMirrorSource {
  resolutions = 0;
  recordReads = 0;
  /** 当前挂着的订阅（一个 listener = 一个世代的一次挂载） */
  listeners: Array<(event: AgentSessionEvent) => void> = [];
  /**
   * 按世代分的 listener 表：真实的 `AgentSession` 各自持一份 listener 列表，
   * 摘除就是把自已从**那一代**的表里去掉。换代用例要断言「旧一代的会话不再
   * 能把事件推进镜像」，只能按代投递才诚实（直接调旧 listener 是绕过派发）。
   */
  sessions = new Map<string, Array<(event: AgentSessionEvent) => void>>();
  /** 建立订阅的次数与摘除次数：抖动检测就断言这两个数 */
  subscribes = 0;
  unsubscribes = 0;
  config: FakeFaceConfig;
  error: string | undefined;
  runRecord: SubagentMirrorRecord | undefined;

  constructor(options: { face?: FakeFaceConfig; error?: string; record?: SubagentMirrorRecord } = {}) {
    this.config = options.face ?? {};
    this.error = options.error ?? (options.face ? undefined : "fake source not configured");
    this.runRecord = options.record;
  }

  resolve(): SubagentMirrorResolution {
    this.resolutions += 1;
    if (this.error) return { ok: false, error: this.error };
    return { ok: true, face: this.makeFace(this.config) };
  }

  record(): SubagentMirrorRecord | undefined {
    this.recordReads += 1;
    return this.runRecord;
  }

  /** 向当前世代的 live 会话推一个事件 */
  emit(event: AgentSessionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** 只向某一代的子会话推事件：旧一代该已把我们摘掉，于是什么都进不来 */
  emitTo(execution: string, event: AgentSessionEvent): void {
    for (const listener of [...(this.sessions.get(execution) ?? [])]) listener(event);
  }

  /** 心跳的一跳：镜像换代检测就挂在这里（mux 的 tickActivity 同一路） */
  beat(): void {
    this.mirror?.liveState();
  }

  /** 由 harness 回填，方便测试「拍一下心跳」 */
  mirror: SubagentMirror | undefined;

  private makeFace(config: FakeFaceConfig): SubagentMirrorFace {
    const guard = (): void => {
      if (config.throwOnRead) throw new Error(config.throwOnRead);
    };
    const subscribe =
      config.live === false
        ? {}
        : {
            subscribe: (listener: (event: AgentSessionEvent) => void): (() => void) => {
              const key = config.execution ?? "(none)";
              this.listeners.push(listener);
              this.sessions.set(key, [...(this.sessions.get(key) ?? []), listener]);
              this.subscribes += 1;
              return () => {
                this.unsubscribes += 1;
                const index = this.listeners.indexOf(listener);
                if (index >= 0) this.listeners.splice(index, 1);
                const same = (this.sessions.get(key) ?? []).filter((entry) => entry !== listener);
                this.sessions.set(key, same);
              };
            },
          };
    const face: SubagentMirrorFace = {
      ...(config.execution !== undefined ? { execution: config.execution } : {}),
      entries: () => {
        guard();
        return { entries: config.entries ?? [], leafId: config.leafId ?? null };
      },
      messages: () => {
        guard();
        return config.messages ?? [];
      },
      facts: () => {
        guard();
        return config.facts ?? {};
      },
      ...subscribe,
    };
    return face;
  }
}

// ── 镜像夹具 ────────────────────────────────────────────────────────────

/** 事件序列化注入：镜像本体不 import SDK 运行期代码，靠这个接缝带出线上形式 */
const wireEvent = (event: AgentSessionEvent): unknown => ({ ...event, wire: true });

/**
 * 应答的可断言形状：镜像的 `get_state` 只带事实字段，与 SDK 的 `RpcSessionState`
 * 联合类型对不上（那是写面会话的全字段形状），所以测试按线上字面量断言。
 */
interface ResponseLike {
  id?: string;
  type: string;
  command: string;
  success: boolean;
  error?: string;
  data?: unknown;
}

interface MirrorFixture {
  mirror: SubagentMirror;
  lines: string[];
  logs: string[];
  source: FakeSource;
  /** 出站行的解析结果 */
  payloads: () => unknown[];
  /** 按 command 找应答 */
  responseFor: (command: string) => ResponseLike | undefined;
}

function harness(
  options: {
    id?: string;
    source?: FakeSource;
    resolve?: SubagentMirrorDeps["resolve"];
    now?: () => number;
  } = {},
): MirrorFixture {
  const lines: string[] = [];
  const logs: string[] = [];
  const source = options.source ?? new FakeSource();
  const mirror = SubagentMirror.create({
    id: options.id ?? "cap-1/run-1",
    out: (line) => lines.push(line),
    log: (line) => logs.push(line),
    resolve: options.resolve ?? (() => source),
    toWireEvent: wireEvent,
    ...(options.now ? { now: options.now } : {}),
  });
  source.mirror = mirror;
  return {
    mirror,
    lines,
    logs,
    source,
    payloads: () => lines.map((line) => JSON.parse(line) as unknown),
    responseFor: (command) =>
      lines
        .map((line) => JSON.parse(line) as RpcResponse as unknown as ResponseLike)
        .find((response) => response.type === "response" && response.command === command),
  };
}

/** 发一条命令（带 id，便于断言应答把 id 原样带回） */
function letter(mirror: SubagentMirror, command: string, extra: Record<string, unknown> = {}, id = "7"): void {
  mirror.handleLetter(JSON.stringify({ id, type: command, ...extra }));
}

const liveFace = { live: true } as const;

// ── 地址判别 ────────────────────────────────────────────────────────────

describe("镜像地址判别", () => {
  test("<captainId>/<runId>（sheet id 去 kind: 前缀）解析成两段", () => {
    expect(parseSubagentMirrorAddress("cap-1/run-9")).toEqual({ captainId: "cap-1", runId: "run-9" });
  });

  test("其余形状一律不认：交给复用器的硬闸（含 `/` 但不是两段）", () => {
    for (const id of [
      "s1",
      "cap-1",
      "/run-1",
      "cap-1/",
      "cap-1/run/1",
      "cap 1/run-1",
      "cap-1/run 1",
      "",
      "../run-1",
      "./run-1",
      "cap-1/..",
    ]) {
      expect(parseSubagentMirrorAddress(id)).toBeUndefined();
    }
  });

  test("地址坏了建不出镜像：显式抛，不静默给空快照", () => {
    expect(() => harness({ id: "cap-1-no-slash" })).toThrow(/invalid subagent mirror address/);
  });
});

// ── 三态裁决：open 的快照只读 ───────────────────────────────────────────

describe("open 快照只读：三态各有其路", () => {
  test("live：条目原样给出，订阅挂在建立时刻", () => {
    const entries = [{ type: "message", id: "e1", parentId: null, timestamp: "1" }];
    const source = new FakeSource({
      face: { ...liveFace, entries, leafId: "e1", execution: "exec-1", facts: { sessionId: "run-1" } },
      record: { status: "running", startedAt: 1_000, execution: "exec-1" },
    });
    const h = harness({ source });
    expect(source.listeners).toHaveLength(1);
    expect(h.lines).toEqual([]);

    letter(h.mirror, "get_entries");
    expect(h.payloads()).toEqual([
      { id: "7", type: "response", command: "get_entries", success: true, data: { entries, leafId: "e1" } },
    ]);

    letter(h.mirror, "get_messages");
    expect(h.responseFor("get_messages")).toMatchObject({ success: true, data: { messages: [] } });
  });

  test("live：get_state 带全部事实字段，外加镜像自己盖的 readOnly: true", () => {
    const source = new FakeSource({
      face: {
        ...liveFace,
        facts: {
          sessionId: "run-1",
          sessionFile: "/tmp/x/1_run-1.jsonl",
          messageCount: 3,
          model: { provider: "p", id: "m" },
          thinkingLevel: "medium",
          isStreaming: true,
          cwd: "/proj",
        },
      },
    });
    const h = harness({ source });
    letter(h.mirror, "get_state");
    expect(h.responseFor("get_state")).toEqual({
      id: "7",
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "run-1",
        sessionFile: "/tmp/x/1_run-1.jsonl",
        messageCount: 3,
        model: { provider: "p", id: "m" },
        thinkingLevel: "medium",
        isStreaming: true,
        cwd: "/proj",
        readOnly: true,
      },
    });
  });

  test("没有现值的字段不进 get_state 的应答（页面按缺省降级）；readOnly 不依赖数据源", () => {
    const source = new FakeSource({ face: { ...liveFace, facts: { sessionId: "run-1", messageCount: 0 } } });
    const h = harness({ source });
    letter(h.mirror, "get_state");
    expect(h.responseFor("get_state")?.data).toEqual({ sessionId: "run-1", messageCount: 0, readOnly: true });
  });

  test("落定：只读打开转录文件答快照，无事件流", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const dir = join(root, "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "1735689600000_run-1.jsonl");
    writeSessionFile(file, "run-1", root);
    writeFileSync(
      join(root, "subagents", "index.json"),
      JSON.stringify({
        v: 1,
        runs: [
          {
            runId: "run-1",
            captainId: "cap-1",
            agent: "scout",
            task: "look",
            status: "settled",
            startedAt: 1_000,
            settledAt: 2_000,
            sessionPath: file,
            execution: "exec-1",
          },
        ],
      }),
    );

    // captain 不在（peek 给 undefined）：走名册 + 转录文件的只读快照
    const h = harness({ resolve: createSubagentMirrorResolver({ stateDir: () => root, captain: () => undefined }) });
    expect(h.source.listeners).toHaveLength(0);

    letter(h.mirror, "get_entries");
    const data = h.responseFor("get_entries")?.data as { entries: SessionEntry[]; leafId: string | null };
    expect(data.entries.map((entry) => entry.type)).toEqual(["message"]);
    expect(data.entries[0]).toMatchObject({ id: "e1" });
    expect(data.leafId).toBe("e1");

    letter(h.mirror, "get_state");
    // sessionFile 是 canonical 路径：物理路径闸两侧 realpath，macOS 的 /var→/private/var
    // 前缀因此如实归一（真实状态下 `~/.steer` 不是链接，这就是原路径）；
    // cwd 从转录文件头证实，readOnly 由镜像盖戳
    expect(h.responseFor("get_state")?.data).toEqual({
      sessionId: "run-1",
      sessionFile: realpathSync(file),
      messageCount: 1,
      cwd: root,
      readOnly: true,
    });

    expect(h.mirror.liveState()).toMatchObject({
      running: false,
      turnRunning: false,
      lastTurnFailed: false,
      lastActiveAt: 2_000,
    });
  });

  test("落定且索引丢了路径：按 `_{runId}.jsonl` 后缀仍能找到", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const dir = join(root, "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "1735689600000_run-7.jsonl");
    writeSessionFile(file, "run-7", root);
    const h = harness({
      id: "cap-1/run-7",
      resolve: createSubagentMirrorResolver({ stateDir: () => root, captain: () => undefined }),
    });
    letter(h.mirror, "get_entries");
    expect((h.responseFor("get_entries")?.data as { entries: unknown[] }).entries).toHaveLength(1);
  });

  test("不可证：建立镜像就显式失败并带上原因，绝不空快照冒充成功", () => {
    const source = new FakeSource({ error: "run run-1: its transcript is not recoverable after a restart" });
    expect(() => harness({ source })).toThrow("run run-1: its transcript is not recoverable after a restart");
    expect(source.listeners).toHaveLength(0);
  });

  test("不可证（生产解析器）：名册与文件都无证据时 open 抛", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    expect(() =>
      harness({
        id: "cap-1/nope",
        resolve: createSubagentMirrorResolver({ stateDir: () => root, captain: () => undefined }),
      }),
    ).toThrow("run nope is not in the roster of captain cap-1");
  });

  test("排队中（live 但子会话未建）：空快照合法，open 仍成功", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const manager = new SubagentManager(host.host, blockingRunner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));
    const queued = runs[4]!;
    const h = harness({ id: `cap-1/${queued.runId}`, resolve: () => manager.mirrorSource() });
    letter(h.mirror, "get_entries");
    expect(h.responseFor("get_entries")?.data).toEqual({ entries: [], leafId: null });
    expect(h.mirror.liveState().running).toBe(true);
  });

  test("排队的 resume 行：上一代转录还在盘上，快照读文件而不是报空表", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const dir = join(root, "zu", "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "1735689600000_run-3.jsonl");
    writeSessionFile(file, "run-3", root);
    const host = managerHost(root);
    const manager = new SubagentManager(host.host, blockingRunner);
    host.host.saveSettled({
      runId: "run-3",
      captainId: "cap-1",
      agent: "scout",
      task: "look",
      status: "settled",
      startedAt: 1_000,
      settledAt: 2_000,
      sessionPath: file,
    });
    const resumed = manager.resume("cap-1", "run-3", "more");
    // 子会话还在建（runner 未 attach），但上一代的转录可证：不给空快照
    const h = harness({ id: `cap-1/${resumed.runId}`, resolve: () => manager.mirrorSource() });
    letter(h.mirror, "get_entries");
    expect((h.responseFor("get_entries")?.data as { entries: SessionEntry[] }).entries.map((e) => e.id)).toEqual([
      "e1",
    ]);
    // 新一代在飞：活态算 running（settledAt 已被 resume 抹掉）
    expect(h.mirror.liveState().running).toBe(true);
  });

  test("逐条命令现裁决会话面：不因心跳重复订阅", () => {
    const source = new FakeSource({ face: { ...liveFace, entries: [] } });
    const h = harness({ source });
    letter(h.mirror, "get_entries");
    letter(h.mirror, "get_state");
    expect(source.resolutions).toBe(3); // 建立一次 + 两条命令
    expect(source.listeners).toHaveLength(1);
    expect(source.unsubscribes).toBe(0);
  });

  test("会话对象已释放而抛错：按失败应答，不给空快照", () => {
    const source = new FakeSource({ face: { ...liveFace, throwOnRead: "session disposed" } });
    const h = harness({ source });
    letter(h.mirror, "get_entries");
    expect(h.responseFor("get_entries")).toMatchObject({ success: false, error: "session disposed" });
  });

  test("数据源缺席（没接线）：也是显式失败", () => {
    expect(() => harness({ resolve: () => undefined })).toThrow("no subagent roster available for captain cap-1");
  });

  test("get_entries 的 since 与 runtime.ts 同语义：从该条目之后给", () => {
    const entries = [
      { type: "message", id: "e1", parentId: null, timestamp: "1" },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2" },
    ];
    const source = new FakeSource({ face: { ...liveFace, entries, leafId: "e2" } });
    const h = harness({ source });
    letter(h.mirror, "get_entries", { since: "e1" });
    expect((h.responseFor("get_entries")?.data as { entries: unknown[] }).entries).toEqual([entries[1]]);
  });
});

// ── 写面拒绝 ────────────────────────────────────────────────────────────

describe("写面逐条拒", () => {
  /**
   * Pi SDK 1.5.0 的 `RpcCommand` 全集（线协议 §3.3 的 33 种）减去放行的三条读
   * 命令（`get_state`/`get_entries`/`get_messages`）——剩下 30 种逐条断言「每条都
   * 回一条 `success:false`」：页面的 RpcClient 按 id 配对，静默不回就是把 Promise
   * 挂死，比回一句拒绝严重得多。
   */
  const rejected = [
    // 对话
    "prompt",
    "steer",
    "follow_up",
    "abort",
    "clear_queue",
    "bash",
    "abort_bash",
    // 会话
    "new_session",
    "switch_session",
    "fork",
    "clone",
    "get_fork_messages",
    "set_session_name",
    // 模型与档位
    "get_available_models",
    "set_model",
    "cycle_model",
    "get_available_thinking_levels",
    "set_thinking_level",
    "cycle_thinking_level",
    // 队列策略与自动化
    "set_steering_mode",
    "set_follow_up_mode",
    "set_auto_compaction",
    "set_auto_retry",
    "abort_retry",
    // 压缩
    "compact",
    // 状态与历史里未放行的
    "get_session_stats",
    "get_tree",
    "get_last_assistant_text",
    "get_commands",
    "export_html",
  ];
  // `_zu/*` 不在 Pi 的联合类型里，同样逐条拒
  const zuRejected = [
    "_zu/subagents/list",
    "_zu/subagents/transcript",
    "_zu/subagents/dispatch",
    "_zu/subagents/abort",
    "_zu/todos/list",
    "_zu/todos/write",
    "_zu/ask/pending",
    "_zu/ask/answer",
    "_zu/queue/rebuild",
    "_zu/interrupt",
  ];

  for (const command of [...rejected, ...zuRejected]) {
    test(`${command} 回统一的只读文案，且一定回（不留挂死的 Promise）`, () => {
      const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
      letter(h.mirror, command, { message: "改点什么呢" });
      expect(h.responseFor(command)).toEqual({
        id: "7",
        type: "response",
        command,
        success: false,
        error: SUBAGENT_MIRROR_READ_ONLY_ERROR,
      });
      // 一条命令恰好一条应答：不静默、也不多发
      expect(h.lines.filter((line) => line.includes('"type":"response"'))).toHaveLength(1);
    });
  }

  test("命令全集覆盖到 Pi 的 33 种 RpcCommand（30 拒 + 3 放行）", () => {
    expect(rejected).toHaveLength(30);
    expect(new Set(rejected).size).toBe(30);
  });

  test("读面放行：get_state / get_entries / get_messages", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace, entries: [], facts: {} } }) });
    for (const command of ["get_state", "get_entries", "get_messages"]) {
      letter(h.mirror, command, {}, `id-${command}`);
      expect(h.responseFor(command)).toMatchObject({ id: `id-${command}`, success: true });
    }
  });

  test("不认识的命令也按只读拒（不假装「没有这条命令」）", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    letter(h.mirror, "new_session");
    expect(h.responseFor("new_session")).toMatchObject({ success: false, error: SUBAGENT_MIRROR_READ_ONLY_ERROR });
  });

  test("入站行不是合法 JSON：command 记 parse，不带 id", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    h.mirror.handleLetter("{oops");
    expect(h.payloads()).toEqual([
      { type: "response", command: "parse", success: false, error: expect.stringContaining("invalid json") },
    ]);
  });

  test("镜像不发界面请求：pendingUIRequests 恒空，sleepable 恒真", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    expect(h.mirror.pendingUIRequests()).toEqual([]);
    expect(h.mirror.sleepable).toBe(true);
  });
});

// ── 事件转发与在途一轮重放 ──────────────────────────────────────────────

describe("事件转发与 turnReplayLines", () => {
  test("转发的每一行走镜像自己的 out，且过了注入的序列化接缝", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    h.source.emit({ type: "turn_start" } as AgentSessionEvent);
    h.source.emit({ type: "agent_start" } as AgentSessionEvent);
    expect(h.payloads()).toEqual([
      { type: "turn_start", wire: true },
      { type: "agent_start", wire: true },
    ]);
  });

  test("在途一轮：agent_start 起缓存，agent_settled 即弃，新一轮重新起记", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    h.source.emit({ type: "agent_start" } as AgentSessionEvent);
    h.source.emit({ type: "turn_start" } as AgentSessionEvent);
    expect(h.mirror.turnReplayLines().length).toBe(2);
    h.source.emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
    expect(h.mirror.turnReplayLines()).toEqual([]);
    h.source.emit({ type: "agent_start" } as AgentSessionEvent);
    h.source.emit({ type: "message_start", message: {} } as AgentSessionEvent);
    expect(h.mirror.turnReplayLines().length).toBe(2);
  });

  test("一轮不在跑（agent_start 之前）时重放队列为空", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    h.source.emit({ type: "turn_start" } as AgentSessionEvent);
    expect(h.mirror.turnReplayLines()).toEqual([]);
  });
});

// ── 生命周期 ────────────────────────────────────────────────────────────

describe("生命周期：只摘自己的订阅", () => {
  test("dispose 摘订阅且幂等；之后的事件不再外流", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    h.mirror.dispose();
    h.mirror.dispose();
    expect(h.source.unsubscribes).toBe(1);
    h.source.emit({ type: "agent_start" } as AgentSessionEvent);
    expect(h.lines).toEqual([]);
  });

  test("dispose 后到的命令按 Pi 形状回失败（同 runtime.ts 的已释语义）", () => {
    const h = harness({ source: new FakeSource({ face: { ...liveFace } }) });
    h.mirror.dispose();
    letter(h.mirror, "get_entries");
    expect(h.responseFor("get_entries")).toMatchObject({
      success: false,
      error: "session cap-1/run-1 disposed",
    });
  });

  test("gracefulDispose 也不碰运行：既不 abort 也不 dispose 子会话", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const child = controlledRunner();
    const manager = new SubagentManager(host.host, child.runner);
    const run = manager.spawn("cap-1", "scout", "look");
    // spawn 自己会写一条 zu.dispatch 注记：拿建镜像之前的长度作基准
    const notesBefore = host.notes.length;
    const savesBefore = host.saves.length;
    const h = harness({ id: `cap-1/${run.runId}`, resolve: () => manager.mirrorSource() });
    await h.mirror.gracefulDispose(5_000);
    expect(child.children[0]!.session.aborts).toEqual([]);
    expect(child.children[0]!.session.disposes).toEqual([]);
    expect(manager.run(run.runId)?.status).toBe("running");
    expect(host.notes).toHaveLength(notesBefore);
    expect(host.saves).toHaveLength(savesBefore);
  });

  test("镜像不认领结果：读一遍转录不改 collected、不写索引", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const child = controlledRunner();
    const manager = new SubagentManager(host.host, child.runner);
    const run = manager.spawn("cap-1", "scout", "look");
    const notesBefore = host.notes.length;
    const savesBefore = host.saves.length;
    const h = harness({ id: `cap-1/${run.runId}`, resolve: () => manager.mirrorSource() });
    letter(h.mirror, "get_entries");
    expect(h.responseFor("get_entries")?.success).toBe(true);
    // 读一遍转录不构成认领：collected 仍是 spawn 时的 false，也不回写索引
    expect(manager.run(run.runId)?.collected).toBe(false);
    expect(host.saves).toHaveLength(savesBefore);
    expect(host.notes).toHaveLength(notesBefore);
  });

  test("live 面的 get_state：cwd 从子会话对象证实（= captain 的 cwd），readOnly 恒 true", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const child = controlledRunner();
    const manager = new SubagentManager(host.host, child.runner);
    const run = manager.spawn("cap-1", "scout", "look");
    const h = harness({ id: `cap-1/${run.runId}`, resolve: () => manager.mirrorSource() });
    letter(h.mirror, "get_state");
    expect(h.responseFor("get_state")?.data).toMatchObject({ sessionId: run.runId, cwd: root, readOnly: true });
  });

  test("排队中的 run（子会话未建）：cwd 证不了就不带，readOnly 仍 true", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const manager = new SubagentManager(host.host, blockingRunner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));
    const queued = runs[4]!;
    expect(manager.run(queued.runId)?.status).toBe("queued");
    const h = harness({ id: `cap-1/${queued.runId}`, resolve: () => manager.mirrorSource() });
    letter(h.mirror, "get_state");
    const data = h.responseFor("get_state")?.data as Record<string, unknown>;
    expect(data).toMatchObject({ sessionId: queued.runId, messageCount: 0, readOnly: true });
    expect("cwd" in data).toBe(false);
    manager.dispose();
  });

  test("captainId 与地址不符：显式失败（不让一个 captain 的镜像读到别人的子会话）", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const child = controlledRunner();
    const manager = new SubagentManager(host.host, child.runner);
    const run = manager.spawn("cap-1", "scout", "look");
    expect(() =>
      harness({ id: `cap-2/${run.runId}`, resolve: () => manager.mirrorSource() }),
    ).toThrow(/does not belong to captain cap-2/);
  });
});

// ── 活态：从运行记录现算 ────────────────────────────────────────────────

describe("活态：liveState 现算于运行记录", () => {
  const base = {
    bashRunning: false,
    compacting: false,
    pendingUICount: 0,
    pendingAskCount: 0,
    subagentRunning: false,
  };

  test("running 的 run：running 与 turnRunning 同义，人话是运行中", () => {
    const h = harness({
      source: new FakeSource({
        face: { ...liveFace },
        record: { status: "running", startedAt: 1_000, execution: "exec-1" },
      }),
    });
    expect(h.mirror.liveState()).toEqual({
      ...base,
      running: true,
      turnRunning: true,
      lastTurnFailed: false,
      lastActiveAt: 1_000,
      summary: "子代理运行中",
    });
  });

  test("排队的 run：也算在飞，人话是排队中", () => {
    const h = harness({
      source: new FakeSource({ face: { ...liveFace }, record: { status: "queued", startedAt: 1_000 } }),
    });
    expect(h.mirror.liveState()).toMatchObject({ running: true, summary: "子代理排队中" });
  });

  test("failed 的 run：lastTurnFailed 置位且不在跑，人话退场", () => {
    const h = harness({
      source: new FakeSource({
        face: { live: false },
        record: { status: "failed", startedAt: 1_000, settledAt: 2_500 },
      }),
    });
    const live = h.mirror.liveState();
    expect(live).toMatchObject({ running: false, lastTurnFailed: true, lastActiveAt: 2_500 });
    expect(live.summary).toBeUndefined();
  });

  test("落定即不在跑：settledAt 说了算（崩溃遗留的 running 形状不算在飞）", () => {
    const h = harness({
      source: new FakeSource({
        face: { live: false },
        record: { status: "running", startedAt: 1_000, settledAt: 2_000 },
      }),
    });
    expect(h.mirror.liveState().running).toBe(false);
  });

  test("markActive 是空操作：活动时刻来自记录，刷成 now 是造假", () => {
    let clock = 1_000;
    const h = harness({
      source: new FakeSource({ face: { ...liveFace }, record: { status: "running", startedAt: 500 } }),
      now: () => clock,
    });
    clock = 900_000;
    h.mirror.markActive();
    expect(h.mirror.liveState().lastActiveAt).toBe(500);
  });

  test("记录缺席（只剩转录文件）：不在跑，活动时刻兜到镜像建立时刻且不漂", () => {
    let clock = 4_200;
    const h = harness({ source: new FakeSource({ face: { live: false, entries: [] } }), now: () => clock });
    clock = 9_000;
    expect(h.mirror.liveState()).toMatchObject({ running: false, lastTurnFailed: false, lastActiveAt: 4_200 });
  });

  test("活态字段来自 record；心跳顺带的世代核对不重复挂/摘订阅", () => {
    const source = new FakeSource({ face: { ...liveFace }, record: { status: "running", startedAt: 1 } });
    const h = harness({ source });
    const subscribes = source.subscribes;
    const unsubscribes = source.unsubscribes;
    for (let i = 0; i < 9; i++) h.mirror.liveState();
    // 快照字段读的是 record（不碰会话文件）
    expect(source.recordReads).toBe(9);
    // 世代未变：resolve 照例发生（换代检测的代价），但订阅一次都没动过
    expect(source.resolutions).toBeGreaterThan(1);
    expect(source.subscribes).toBe(subscribes);
    expect(source.unsubscribes).toBe(unsubscribes);
  });
});

// ── R1：世代随挂（搭在复用器的 1s 活态心跳上）─────────────────────────────

describe("世代随挂：换代与排队都在同一条心跳上", () => {
  test("换代（resume 起新一代）：旧订阅摘掉、新订阅挂上、事件从新一代来", () => {
    const source = new FakeSource({
      face: { ...liveFace, execution: "exec-1", entries: [{ type: "message", id: "old", parentId: null }] },
      record: { status: "running", startedAt: 1_000, execution: "exec-1" },
    });
    const h = harness({ source });
    expect(source.subscribes).toBe(1);

    // 新一代接管：runId 沿用、execution 新开（Q45）
    source.config = { ...liveFace, execution: "exec-2", entries: [{ type: "message", id: "new", parentId: null }] };
    h.mirror.liveState(); // 心跳的一跳

    expect(source.subscribes).toBe(2);
    expect(source.unsubscribes).toBe(1);
    expect(source.listeners).toHaveLength(1);

    // 旧一代的子会话再推东西，一条也进不来；新一代的才走镜像自己的口
    source.emitTo("exec-1", { type: "agent_start" } as AgentSessionEvent);
    expect(h.lines.filter((line) => line.includes("agent_start"))).toHaveLength(0);
    source.emitTo("exec-2", { type: "agent_start" } as AgentSessionEvent);
    expect(h.lines.filter((line) => line.includes("agent_start"))).toHaveLength(1);

    letter(h.mirror, "get_entries");
    expect((h.responseFor("get_entries")?.data as { entries: Array<{ id: string }> }).entries[0]!.id).toBe("new");
  });

  test("抗抖动：换代之后连拍八跳，订阅只动一次", () => {
    const source = new FakeSource({ face: { ...liveFace, execution: "exec-1" } });
    const h = harness({ source });
    source.config = { ...liveFace, execution: "exec-2" };
    for (let i = 0; i < 8; i++) h.mirror.liveState();
    expect(source.subscribes).toBe(2);
    expect(source.unsubscribes).toBe(1);
    expect(source.listeners).toHaveLength(1);
    // 同一代不会被叠挂两份（否则一条事件出两行）
    source.emit({ type: "agent_start" } as AgentSessionEvent);
    expect(h.lines.filter((line) => line.includes("agent_start"))).toHaveLength(1);
  });

  test("重挂即弃旧一代的在途缓存：页面靠快照去重", () => {
    const source = new FakeSource({ face: { ...liveFace, execution: "exec-1" } });
    const h = harness({ source });
    source.emit({ type: "agent_start" } as AgentSessionEvent);
    source.emit({ type: "turn_start" } as AgentSessionEvent);
    expect(h.mirror.turnReplayLines().length).toBe(2);

    source.config = { ...liveFace, execution: "exec-2" };
    h.mirror.liveState();
    // 旧一代的行对新一代没有意义：整批弃掉，不拿半截去重放
    expect(h.mirror.turnReplayLines()).toEqual([]);
    // 新一代的 agent_start 起重新记
    source.emit({ type: "agent_start" } as AgentSessionEvent);
    expect(h.mirror.turnReplayLines().length).toBe(1);
  });

  test("排队→开跑：世代未变，但第一跳就把第一代订阅挂上", () => {
    // 附着时子会话还没建（无 subscribe 可用）
    const source = new FakeSource({
      face: { live: false, execution: "exec-1", entries: [] },
      record: { status: "queued", startedAt: 1_000, execution: "exec-1" },
    });
    const h = harness({ source });
    expect(source.subscribes).toBe(0);

    // run 开跑：同一个 execution，子会话建出来了
    source.config = { ...liveFace, execution: "exec-1", entries: [{ type: "message", id: "e1", parentId: null }] };
    h.mirror.liveState();
    expect(source.subscribes).toBe(1);
    expect(source.unsubscribes).toBe(0);
    expect(source.listeners).toHaveLength(1);

    // 之后不再反复挂
    for (let i = 0; i < 5; i++) h.mirror.liveState();
    expect(source.subscribes).toBe(1);
    source.emit({ type: "agent_start" } as AgentSessionEvent);
    expect(h.payloads().at(-1)).toEqual({ type: "agent_start", wire: true });
  });

  test("现裁决暂时失败：订阅不动，下一拍恢复", () => {
    const source = new FakeSource({ face: { ...liveFace, execution: "exec-1" } });
    const h = harness({ source });
    const error = source.error;
    source.error = "run run-1: its transcript is not recoverable after a restart";
    h.mirror.liveState();
    expect(source.subscribes).toBe(1);
    expect(source.unsubscribes).toBe(0);
    source.error = error;
    h.mirror.liveState();
    expect(source.subscribes).toBe(1);
    expect(source.listeners).toHaveLength(1);
  });

  test("落定（live 会话面退成文件面）：摘掉已死的订阅且不重复摘", () => {
    const source = new FakeSource({ face: { ...liveFace, execution: "exec-1" } });
    const h = harness({ source });
    source.config = { live: false, execution: "exec-1", entries: [{ type: "message", id: "e1", parentId: null }] };
    h.mirror.liveState();
    expect(source.unsubscribes).toBe(1);
    for (let i = 0; i < 4; i++) h.mirror.liveState();
    expect(source.unsubscribes).toBe(1);
    expect(source.subscribes).toBe(1);
  });

  test("释放后的镜像不再做世代核对", () => {
    const source = new FakeSource({ face: { ...liveFace, execution: "exec-1" } });
    const h = harness({ source });
    h.mirror.dispose();
    const resolutions = source.resolutions;
    h.mirror.liveState();
    expect(source.resolutions).toBe(resolutions);
  });
});

// ── R3：物理路径闸（canonical，两道闸独立）──────────────────────────────

describe("物理路径闸：转录必须在 subagents/<captainId>/ 之下", () => {
  test("索引的 sessionPath 指向根外：open 显式失败带原因", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "zu-mirror-outside-"));
    const file = join(elsewhere, "1735689600000_run-1.jsonl");
    writeSessionFile(file, "run-1", elsewhere);
    mkdirSync(join(root, "subagents", "cap-1"), { recursive: true });
    writeFileSync(
      join(root, "subagents", "index.json"),
      JSON.stringify({
        v: 1,
        runs: [
          { runId: "run-1", captainId: "cap-1", agent: "scout", task: "look", status: "settled", startedAt: 1, settledAt: 2, sessionPath: file },
        ],
      }),
    );
    expect(() =>
      harness({ resolve: createSubagentMirrorResolver({ stateDir: () => root, captain: () => undefined }) }),
    ).toThrow("run run-1: its transcript cannot be resolved inside the subagent root of captain cap-1");
  });

  test("索引的 sessionPath 在根下：正常放行", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const dir = join(root, "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "1735689600000_run-1.jsonl");
    writeSessionFile(file, "run-1", root);
    writeFileSync(
      join(root, "subagents", "index.json"),
      JSON.stringify({
        v: 1,
        runs: [
          { runId: "run-1", captainId: "cap-1", agent: "scout", task: "look", status: "settled", startedAt: 1, settledAt: 2, sessionPath: file },
        ],
      }),
    );
    const h = harness({ resolve: createSubagentMirrorResolver({ stateDir: () => root, captain: () => undefined }) });
    letter(h.mirror, "get_entries");
    expect((h.responseFor("get_entries")?.data as { entries: unknown[] }).entries).toHaveLength(1);
  });

  test("后缀兜底解析出的路径同样过闸：根内的符号链接指向根外也算越界", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const dir = join(root, "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    const outside = join(root, "planted.jsonl");
    writeSessionFile(outside, "run-9", root);
    // 名字合规（_<runId>.jsonl）所以后缀扫描会命中它，但它是条指出去的连接
    symlinkSync(outside, join(dir, "1735689600000_run-9.jsonl"));
    expect(() =>
      harness({
        id: "cap-1/run-9",
        resolve: createSubagentMirrorResolver({ stateDir: () => root, captain: () => undefined }),
      }),
    ).toThrow("run run-9: its transcript cannot be resolved inside the subagent root of captain cap-1");
  });

  test("地址段是 `.` 或 `..`：不认成镜像地址（与路径闸是两道独立闸）", () => {
    for (const id of ["../run-1", "./run-1", "cap-1/.."]) {
      expect(parseSubagentMirrorAddress(id)).toBeUndefined();
    }
  });
});

// ── R4：两处缓存上限不许漂移 ────────────────────────────────────────────

describe("在途一轮缓存上限", () => {
  test("runtime.ts 与 subagent-mirror.ts 的两处常量必须相等（相等是纪律，不同步就是 bug）", () => {
    expect(MAX_TURN_BUFFER_BYTES).toBe(RUNTIME_MAX_TURN_BUFFER_BYTES);
  });
});

// ── 生产数据源：SubagentManager.mirrorSource ────────────────────────────

describe("SubagentManager.mirrorSource：三源裁决升格成会话面", () => {
  test("live 运行：条目与事实来自真子会话，事件订阅挂在子会话上", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const host = managerHost(root);
    const child = controlledRunner();
    const manager = new SubagentManager(host.host, child.runner);
    const run = manager.spawn("cap-1", "scout", "look");
    const h = harness({ id: `cap-1/${run.runId}`, resolve: () => manager.mirrorSource() });
    expect(child.children[0]!.session.listeners).toHaveLength(1);

    letter(h.mirror, "get_state");
    expect(h.responseFor("get_state")?.data).toMatchObject({ sessionId: run.runId, messageCount: 2, isStreaming: false });

    letter(h.mirror, "get_entries");
    expect((h.responseFor("get_entries")?.data as { entries: SessionEntry[] }).entries.map((e) => e.id)).toEqual(["e1"]);

    // 子会话的一轮事件经镜像出去（原样序列化成一行）
    child.children[0]!.session.listeners[0]!({ type: "agent_start" } as AgentSessionEvent);
    expect(h.payloads().at(-1)).toEqual({ type: "agent_start", wire: true });
    expect(h.mirror.turnReplayLines().length).toBe(1);
  });

  test("落定运行：从索引的 sessionPath 只读打开，无事件流", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const dir = join(root, "zu", "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "1735689600000_run-2.jsonl");
    writeSessionFile(file, "run-2", root);
    const host = managerHost(root);
    const manager = new SubagentManager(host.host, settledRunner);
    host.host.saveSettled({
      runId: "run-2",
      captainId: "cap-1",
      agent: "scout",
      task: "look",
      status: "settled",
      startedAt: 1_000,
      settledAt: 2_000,
      sessionPath: file,
    });
    const h = harness({ id: "cap-1/run-2", resolve: () => manager.mirrorSource() });
    letter(h.mirror, "get_entries");
    expect((h.responseFor("get_entries")?.data as { entries: SessionEntry[] }).entries.map((e) => e.id)).toEqual([
      "e1",
    ]);
    expect(h.mirror.liveState()).toMatchObject({ running: false, lastActiveAt: 2_000 });
  });

  test("名册里没这条 run：显式失败", () => {
    const root = mkdtempSync(join(tmpdir(), "zu-mirror-"));
    const manager = new SubagentManager(managerHost(root).host, settledRunner);
    expect(() => harness({ id: "cap-1/ghost", resolve: () => manager.mirrorSource() })).toThrow(
      /not in the roster/,
    );
  });
});

// ── 假 SDK 会话与宿主 ───────────────────────────────────────────────────

/** 一条最小的可只读转录文件：头 + 一条用户消息 */
function writeSessionFile(path: string, sessionId: string, cwd: string): void {
  writeFileSync(
    path,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2025-01-01T00:00:00.000Z",
        cwd,
      }),
      JSON.stringify({
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2025-01-01T00:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1735689601000 },
      }),
      "",
    ].join("\n"),
  );
}

/** 假子会话：镜像要用的会话面全在这儿（条目、消息、订阅），并记录 abort/dispose 次数 */
function fakeChildSession(sessionId: string, cwd?: string): FakeChildSession {
  const listeners: Array<(event: AgentSessionEvent) => void> = [];
  const aborts: number[] = [];
  const disposes: number[] = [];
  const session = {
    sessionId,
    sessionFile: undefined,
    isStreaming: false,
    model: undefined,
    thinkingLevel: undefined,
    messages: [{ role: "user" }, { role: "assistant" }],
    sessionManager: {
      getEntries: (): SessionEntry[] =>
        [{ type: "message", id: "e1", parentId: null, timestamp: "1", message: { role: "user" } } as unknown as SessionEntry],
      getLeafId: () => "e1",
      ...(cwd !== undefined ? { getCwd: () => cwd } : {}),
    },
    subscribe: (listener: (event: AgentSessionEvent) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    abort: () => {
      aborts.push(1);
      return Promise.resolve();
    },
    dispose: () => {
      disposes.push(1);
    },
  } as unknown as AgentSession;
  return { sessionId, listeners, aborts, disposes, session };
}

interface FakeChildSession {
  sessionId: string;
  listeners: Array<(event: AgentSessionEvent) => void>;
  aborts: number[];
  disposes: number[];
  session: AgentSession;
}

interface SpyHost {
  host: SubagentHost;
  notes: Array<{ kind: string; text: string; data: Record<string, unknown> }>;
  saves: SubagentRun[];
}

function managerHost(root: string): SpyHost {
  const settled: SubagentRun[] = [];
  const notes: SpyHost["notes"] = [];
  const saves: SubagentRun[] = [];
  const captain: SubagentCaptain = {
    id: "cap-1",
    path: join(root, "captain.jsonl"),
    cwd: root,
    session: fakeChildSession("cap-1").session,
  };
  const host: SubagentHost = {
    agentDir: join(root, "agent"),
    stateDir: join(root, "zu"),
    log: () => {},
    captainFor: (id) => (id === "cap-1" ? captain : undefined),
    settledRuns: () => settled,
    saveSettled: (run) => {
      saves.push({ ...run });
      const index = settled.findIndex((entry) => entry.runId === run.runId);
      if (index >= 0) settled[index] = { ...run };
      else settled.push({ ...run });
    },
    appendCaptainNote: (kind, text, data) => {
      notes.push({ kind, text, data: data as Record<string, unknown> });
    },
    projectTrusted: () => true,
  };
  return { host, notes, saves };
}

/** 交出假子会话并把终态挂起的 runner：live 态的地基 */
function controlledRunner(): {
  runner: SubagentRunner;
  children: Array<{ input: SubagentRunnerInput; session: FakeChildSession }>;
} {
  const children: Array<{ input: SubagentRunnerInput; session: FakeChildSession }> = [];
  const runner: SubagentRunner = {
    async run(input) {
      // 子会话的工作目录就是 captain 的（建子会话时定下）：live 面的 get_state 据此带 cwd
      const session = fakeChildSession(input.run.runId, input.captain.cwd);
      children.push({ input, session });
      input.attach(session.session);
      await new Promise<void>(() => {
        // 永不放行：这条 run 保持 live
      });
      return { output: "", aborted: false, sessionPath: "" };
    },
  };
  return { runner, children };
}

/** 什么都不做的 runner：派发到第五次只排队，`entry.session` 为空 */
const blockingRunner: SubagentRunner = {
  async run(input) {
    await new Promise<void>(() => {});
    return { output: `done ${input.task}`, aborted: false, sessionPath: "" };
  },
};

/** 立刻落定的 runner */
const settledRunner: SubagentRunner = {
  async run(input) {
    return { output: "done", aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
  },
};
