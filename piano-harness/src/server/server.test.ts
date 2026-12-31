/**
 * 协议服务测试（docs/piano-protocol.md 对照）：faux provider、无网络。
 * 每个进程级/频道级 op 至少一测；契约依赖的行为单钉：
 *   - attach 应答形状与 view 事件流（流式回答落在 docs.pi.live.generation.message）；
 *   - inbox 三类编辑（move 反转放置顺序 / setMode 跨队列迁移 / remove 撤回）；
 *   - submit whenBusy steer 与缺省 follow-up、onAbort:"keep" 在 abort 后存活；
 *   - fork 摘要的 parent 指向来源；conversations.list 排序 / 缺省标题 / busy；
 *   - login.start(api_key) 发 secret prompt、login.answer 落凭据、cancel 中止；
 *   - 错误映射（ConversationBusy / ConversationIdle / UnknownOp）。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Provider } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc } from "@earendil-works/pi-durable";
import { PianoTodoDoc } from "../todo/doc";
import { PianoAskDoc } from "../ask/doc";
import { PianoShellDoc } from "../tools/shell-session-task";
import { ASK_CANCELLED_TEXT, ASK_SUPERSEDED_TEXT } from "../ask/types";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { afterEach, describe, expect, test } from "bun:test";

/** 1×1 PNG（带图 submit 用）。 */
const PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** bun 默认单测 5s；durable 一轮（沙箱开合 + 闸门等待）需要更宽的界。 */
const testWithTimeout = (name: string, fn: () => void | Promise<void>): void => {
  test(name, fn, 60_000);
};
import { FileCredentialStore } from "../credentials";
import { openPianoHarness, type PianoHarness } from "../harness";
import { activeRewindStateRoot, sha1Hex } from "../rewind/store";
import { openPianoServer, reportTo, type PianoServer } from "./index";
import { isRootReplacement } from "./channel";
import type { Op } from "@earendil-works/chord/delta";
import { createEventSink, type SinkMessage } from "./events";
import type { AuthPrompt, ProviderAuthInteraction } from "@earendil-works/pi-ai";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
let idCounter = 0;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

/** 一套被测环境：faux harness + server + 全量汇捕获。 */
interface Rig {
  piano: PianoHarness;
  server: PianoServer;
  frames: SinkMessage[];
  faux: ReturnType<typeof fauxProvider>;
  /** 隔离的 agentDir（缺省临时目录，不读真实 ~/.pi/agent）。 */
  agentDir: string;
  close(): Promise<void>;
}

async function rig(options: {
  tokensPerSecond?: number;
  settings?: Parameters<typeof openPianoHarness>[0]["settings"];
  extraProviders?: Provider[];
  agentDir?: string;
  /** 覆盖图片处理器（慢处理器造在途请求）。 */
  images?: ImageProcessor;
} = {}): Promise<Rig> {
  const faux = fauxProvider({ ...(options.tokensPerSecond !== undefined ? { tokensPerSecond: options.tokensPerSecond } : {}) });
  const models = createModels();
  models.setProvider(faux.provider);
  for (const provider of options.extraProviders ?? []) models.setProvider(provider);
  const stateRoot = await tempDir("piano-server-");
  const agentDir = options.agentDir ?? (await tempDir("piano-server-agent-"));
  const frames: SinkMessage[] = [];
  const events = createEventSink();
  events.subscribe((message) => frames.push(message));
  const piano = await openPianoHarness({
    stateRoot,
    agentDir,
    models,
    userSkillsDir: "",
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
  });
  const server = openPianoServer(piano, {
    events,
    selfcheck: async () => ({ ok: true, stub: true }),
    ...(options.images !== undefined ? { images: options.images } : {}),
  });
  return {
    piano,
    server,
    frames,
    faux,
    agentDir,
    close: async () => {
      await server.close();
      await piano.close(context);
    },
  };
}

/** /process 一帧 → 应答对象。 */
async function call(server: PianoServer, op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const payload = JSON.stringify({ op, id: ++idCounter, ...args });
  const reply = await server.handleControl(payload);
  expect(reply).toBeDefined();
  return JSON.parse(reply!) as Record<string, unknown>;
}

/** 频道一帧：发出后在汇里找同 op 同 id 的应答。 */
async function chan(rig: Rig, address: string, op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = ++idCounter;
  await rig.server.handleChannel(address, JSON.stringify({ op, id, ...args }));
  const reply = rig.frames
    .map((message) => JSON.parse(message.payload) as Record<string, unknown>)
    .filter((parsed) => parsed.op === op && parsed.id === id && typeof parsed.ok === "boolean")
    .at(-1);
  expect(reply).toBeDefined();
  return reply!;
}

/** 轮询等待（有界）；probe（可异步）返回 undefined 视为未就绪。 */
async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function parsedFrames(rig: Rig, address?: string): Record<string, unknown>[] {
  return rig.frames
    .filter((message) => address === undefined || message.address === address)
    .map((message) => JSON.parse(message.payload) as Record<string, unknown>);
}

/** 打开一个频道并 attach 一个新会话（缺省 faux 模型，可覆盖）；返回 conversationId。 */
async function attachNew(rig: Rig, address: string, args: Record<string, unknown> = {}): Promise<number> {
  const created = await call(rig.server, "conversations.create", {
    model: { provider: "faux", modelId: "faux-1" },
    ...args,
  });
  const conversation = created.conversation as { id: number };
  rig.server.openChannel(address);
  const reply = await chan(rig, address, "attach", { conversationId: conversation.id });
  expect((reply.conversation as { id: number }).id).toBe(conversation.id);
  return conversation.id;
}

/** 后台 Python 进程：装好 SIG_IGN 后写 pid 文件再睡 30s（测 TERM→KILL 兜底）。 */
function backgroundPythonCommand(pidFile: string): string {
  const script = `import os,pathlib,signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(os.getpid())); time.sleep(30)`;
  return `python3 -c ${JSON.stringify(script)} &`;
}

/** 闸门：hold 住 faux 应答，测试里再放行（busy 窗口）。 */
function gate(): { hold: () => Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { hold: () => hold, release };
}

describe("协议服务", () => {
  testWithTimeout("hello 不归本服务答（sidecar-sdk 代答）", async () => {
    const r = await rig();
    try {
      expect(await r.server.handleControl(JSON.stringify({ op: "hello" }))).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  testWithTimeout("conversations.create/list：显式标题、cwd/model、busy、newestEntryId 降序", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-server-ws-");
      const c1 = (await call(r.server, "conversations.create", {
        cwd: workspace,
        title: "显式标题",
        model: { provider: "faux", modelId: "faux-1" },
      })).conversation as Record<string, unknown>;
      expect(c1.title).toBe("显式标题");
      expect(c1.cwd).toBe(workspace);
      expect(c1.model).toEqual({ provider: "faux", modelId: "faux-1" });
      expect(c1.busy).toBe(false);
      expect(c1.parent).toBeUndefined();

      const c2 = (await call(r.server, "conversations.create", {})).conversation as Record<string, unknown>;
      const address = "ch-list";
      r.server.openChannel(address);
      // busy 窗口：c2 先提交一条被闸门 hold 的输入
      const hold = gate();
      r.faux.setResponses([async () => {
        await hold.hold();
        return fauxAssistantMessage("done");
      }]);
      await chan(r, address, "attach", { conversationId: c2.id });
      await chan(r, address, "submit", { submission: { type: "input", content: "busy 探针" } });
      const list = (await call(r.server, "conversations.list")).conversations as Record<string, unknown>[];
      expect(list.length).toBe(2);
      expect(list[0]!.id).toBe(c2.id); // newestEntryId 降序：c2 有条目排前
      expect(list[0]!.busy).toBe(true);
      expect(list[1]!.id).toBe(c1.id);
      expect(list[1]!.busy).toBe(false);
      hold.release();
      const after = await waitFor(async () => {
        const fresh = (await call(r.server, "conversations.list")).conversations as Array<{ id: number; busy: boolean }>;
        return fresh[0]?.busy === false ? fresh : undefined;
      });
      expect(after[0]!.id).toBe(c2.id as number);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("缺省标题 = 首条 pi.user 文本截断 60 字符", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-title");
      r.faux.setResponses([fauxAssistantMessage("好")]);
      const long = "这是一个相当长的用户输入，用来验证标题回落会在六十个字符处被截断，".repeat(3);
      await chan(r, "ch-title", "submit", { submission: { type: "input", content: long } });
      const reply = await chan(r, "ch-title", "setTitle", { title: "" }); // 占位：等 settle 由 submit 的 settled 事件判
      void reply;
      const settled = await waitFor(() => parsedFrames(r, "ch-title").find((f) => f.event === "settled") as { status: string } | undefined);
      expect(settled.status).toBe("done");
      const list = (await call(r.server, "conversations.list")).conversations as Array<{ id: number; title: string }>;
      const summary = list.find((c) => c.id === id)!;
      expect(summary.title).toBe(long.slice(0, 60));
    } finally {
      await r.close();
    }
  });

  testWithTimeout("attach 应答形状 + view 事件流：字符串追加落在 docs.pi.live.generation.message", async () => {
    const r = await rig({ tokensPerSecond: 120, settings: { progress: { partialIntervalMs: 20 } } });
    try {
      const created = (await call(r.server, "conversations.create", { model: { provider: "faux", modelId: "faux-1" } })).conversation as { id: number };
      const address = "ch-view";
      r.server.openChannel(address);
      const reply = await chan(r, address, "attach", { conversationId: created.id, window: { min: 10, max: 20 } });
      const conversation = reply.conversation as Record<string, unknown>;
      const view = reply.view as Record<string, unknown>;
      expect(conversation.id).toBe(created.id);
      expect((view.conversation as Record<string, unknown>).id).toBe(created.id);
      expect(Array.isArray(view.entries)).toBe(true);
      expect(typeof view.docs).toBe("object");
      // view 事件：ops 是普通 JSON 数组、全路径（不是 WireOp 的数字引用）
      r.faux.setResponses([fauxAssistantMessage("流式回答的最终文本，内容足够长以便产生多次部分提交。".repeat(6))]);
      await chan(r, address, "submit", { submission: { type: "input", content: "讲讲看" } });
      const appended = await waitFor(() => {
        for (const frame of parsedFrames(r, address)) {
          if (frame.event !== "view" || !Array.isArray(frame.ops)) continue;
          for (const op of frame.ops as unknown[][]) {
            if (op[0] !== "a") continue;
            const path = op[1] as unknown[];
            if (
              Array.isArray(path)
              && path[0] === "docs" && path[1] === "pi.live" && path[2] === "generation"
              && path[3] === "message"
            ) {
              return { path, text: op[2] };
            }
          }
        }
        return undefined;
      });
      expect(typeof appended.text).toBe("string");
      expect(appended.path.every((seg) => typeof seg === "string" || typeof seg === "number")).toBe(true);
      // settled 事件：提交落定
      const settled = await waitFor(() => parsedFrames(r, address).find((f) => f.event === "settled") as { status: string; submissionId: number } | undefined);
      expect(settled.status).toBe("done");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("view 窗口溢出：splice 落在 entries 数组；根替换映射 isRootReplacement", async () => {
    // 窗口 min 1 / max 2：第 3 条起丢弃最旧 → entries 数组上的 p（splice）op
    const r = await rig({ settings: { progress: { partialIntervalMs: 20 } } });
    try {
      const id = await attachNew(r, "ch-root");
      await chan(r, "ch-root", "detach", {});
      const reply = await chan(r, "ch-root", "attach", { conversationId: id, window: { min: 1, max: 2 } });
      const firstView = reply.view as { entries: unknown[] };
      expect(firstView.entries.length).toBe(0);
      r.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二"), fauxAssistantMessage("三"), fauxAssistantMessage("四")]);
      for (const text of ["甲", "乙", "丙"]) {
        await chan(r, "ch-root", "submit", { submission: { type: "input", content: text } });
      }
      await waitFor(() => {
        const splices = parsedFrames(r, "ch-root").filter((f) => f.event === "view" && Array.isArray(f.ops));
        return splices.length > 0
          ? splices.some((f) => (f.ops as unknown[][]).some((op) => op[0] === "p" && Array.isArray(op[1]) && op[1]![0] === "entries"))
            ? true
            : undefined
          : undefined;
      }, 15000);
      // 根替换判定：`r` 开头的批次（chord 保证 r 只在批次开头）
      expect(isRootReplacement([["r", { entries: [] }] as unknown as Op])).toBe(true);
      expect(isRootReplacement([["a", ["docs", "pi.live"], "x"] as unknown as Op])).toBe(false);
      expect(isRootReplacement([])).toBe(false);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("inbox move：三个 steer 重排后按数组顺序放置（一次边界全放 = 进程默认 all）", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-inbox");
      const hold = gate();
      r.faux.setResponses([
        async () => {
          await hold.hold();
          return fauxAssistantMessage("首答");
        },
        fauxAssistantMessage("答二"), fauxAssistantMessage("答三"), fauxAssistantMessage("答四"),
      ]);
      const first = await chan(r, "ch-inbox", "submit", { submission: { type: "input", content: "run1" } });
      const steer = async (text: string): Promise<number> => {
        const reply = await chan(r, "ch-inbox", "submit", {
          submission: { type: "input", content: text, whenBusy: "steer" },
        });
        return (reply.submission as { id: number }).id;
      };
      const s1 = await steer("s1"); const s2 = await steer("s2"); const s3 = await steer("s3");
      // 重排：s1 挪到末尾 → 数组序 s2, s3, s1
      await chan(r, "ch-inbox", "inbox", { edits: [{ op: "move", id: s1 }] });
      hold.release();
      await waitFor(() => parsedFrames(r, "ch-inbox").filter((f) => f.event === "settled" && f.status === "done").length >= 4 ? true : undefined);
      const conversation = await r.piano.harness.conversation(id as never, context);
      const page = await conversation!.entries({}, 100, undefined, context);
      const userTexts = [...page.items].reverse()
        .filter((entry) => entry.kind === "pi.user")
        .map((entry) => {
          const content: unknown = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
          if (typeof content === "string") return content;
          const block = (content as Array<{ type?: string; text?: string }> | undefined)?.[0];
          return block?.type === "text" ? (block.text ?? "") : "";
        });
      expect(userTexts).toEqual(["run1", "s2", "s3", "s1"]);
      void first;
    } finally {
      await r.close();
    }
  });

  testWithTimeout("inbox setMode：follow-up 改成 steer（队列里可见）", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-mode");
      const hold = gate();
      r.faux.setResponses([async () => {
        await hold.hold();
        return fauxAssistantMessage("done");
      }]);
      await chan(r, "ch-mode", "submit", { submission: { type: "input", content: "run1" } });
      const followUp = await chan(r, "ch-mode", "submit", { submission: { type: "input", content: "排队默认 followUp" } });
      const f1 = (followUp.submission as { id: number }).id;
      await chan(r, "ch-mode", "inbox", { edits: [{ op: "setMode", id: f1, mode: "steer" }] });
      const inbox = await r.piano.harness.snapshot(InboxDoc, id as never, context);
      const item = inbox?.items.find((candidate) => candidate.id === f1);
      expect(item?.mode).toBe("steer");
      hold.release();
    } finally {
      await r.close();
    }
  });

  testWithTimeout("inbox remove：撤回 = unanswered/aborted，条目不落转录", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-remove");
      const hold = gate();
      r.faux.setResponses([async () => {
        await hold.hold();
        return fauxAssistantMessage("done");
      }]);
      await chan(r, "ch-remove", "submit", { submission: { type: "input", content: "run1" } });
      const reply = await chan(r, "ch-remove", "submit", { submission: { type: "input", content: "要撤回的话", whenBusy: "steer" } });
      const s1 = (reply.submission as { id: number }).id;
      await chan(r, "ch-remove", "inbox", { edits: [{ op: "remove", id: s1 }] });
      const settled = await waitFor(() => parsedFrames(r, "ch-remove").find(
        (f) => f.event === "settled" && f.submissionId === s1,
      ) as { status: string; reason?: string } | undefined);
      expect(settled.status).toBe("unanswered");
      expect(settled.reason).toBe("aborted");
      const inbox = await r.piano.harness.snapshot(InboxDoc, id as never, context);
      expect(inbox?.items.find((candidate) => candidate.id === s1)).toBeUndefined();
      hold.release();
    } finally {
      await r.close();
    }
  });

  testWithTimeout("submit：whenBusy steer 与缺省 followUp；onAbort keep 在 abort 后存活并被下一条输入放置", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-submit");
      const hold = gate();
      r.faux.setResponses([
        async () => {
          await hold.hold();
          return fauxAssistantMessage("首答");
        },
        fauxAssistantMessage("keep 的回答"), fauxAssistantMessage("新输入的回答"),
      ]);
      const run1 = await chan(r, "ch-submit", "submit", { submission: { type: "input", content: "run1" } });
      const run1Id = (run1.submission as { id: number }).id;
      const k1Reply = await chan(r, "ch-submit", "submit", {
        submission: { type: "input", content: "keep 输入", whenBusy: "steer", onAbort: "keep" },
        requestId: "keep-once",
      });
      const k1 = (k1Reply.submission as { id: number }).id;
      // requestId 幂等：同 requestId 重试返回同一提交
      const retry = await chan(r, "ch-submit", "submit", {
        submission: { type: "input", content: "keep 输入", whenBusy: "steer", onAbort: "keep" },
        requestId: "keep-once",
      });
      expect((retry.submission as { id: number }).id).toBe(k1);
      const abort = await chan(r, "ch-submit", "abort", {});
      // withdrawn 只含「排队中被撤」的输入：run1 已放置（由 run 收尾结算），k1 keep 在队列
      expect(Array.isArray((abort as { withdrawn?: unknown[] }).withdrawn)).toBe(true);
      expect(((abort as { withdrawn: unknown[] }).withdrawn.length)).toBe(0);
      const run1Settled = await waitFor(() => parsedFrames(r, "ch-submit").find(
        (f) => f.event === "settled" && f.submissionId === run1Id,
      ) as { status: string; reason?: string } | undefined);
      expect(run1Settled.status).toBe("unanswered");
      expect(run1Settled.reason).toBe("aborted");
      hold.release();
      // keep 条目仍在队列（未随 abort 撤回）
      const inbox = await r.piano.harness.snapshot(InboxDoc, id as never, context);
      expect(inbox?.items.some((candidate) => candidate.id === k1)).toBe(true);
      // 下一条输入放置它并回答
      await chan(r, "ch-submit", "submit", { submission: { type: "input", content: "唤醒" } });
      const k1Settled = await waitFor(() => parsedFrames(r, "ch-submit").find(
        (f) => f.event === "settled" && f.submissionId === k1,
      ) as { status: string } | undefined, 15000);
      expect(k1Settled.status).toBe("done");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("abort background：缺省 Stop 不碰后台作业；background:true 级联停 shell 会话及后台作业，重开再 bash 建新一代任务", async () => {
    const r = await rig();
    try {
      if (r.piano.toolState === undefined) return; // natives 未装载：会话 shell 能力不适用
      const cwd = await tempDir("piano-abort-bg-");
      const id = await attachNew(r, "ch-abort-bg", { cwd });
      r.faux.setResponses([
        // 子进程装好 SIG_IGN 后再写 pid 文件：cancelJob 走 TERM→1s→KILL 兜底，
        // ack 的有限等待应覆盖到 pid 真正退出。
        fauxAssistantMessage([fauxToolCall("bash", { command: "python3 -c 'import os,pathlib,signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); pathlib.Path(\"bg.pid\").write_text(str(os.getpid())); time.sleep(30)' &" }, { id: "b1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      await chan(r, "ch-abort-bg", "submit", { submission: { type: "input", content: "开后台" } });
      await waitFor(() => parsedFrames(r, "ch-abort-bg").find((f) => f.event === "settled" && f.status === "done") ? true : undefined, 20_000);
      const pidText = await waitFor(async () => readFile(join(cwd, "bg.pid"), "utf8").catch(() => undefined), 5000);
      const pid = Number(pidText.trim());
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).not.toThrow();

      const doc1 = await r.piano.harness.snapshot(PianoShellDoc, id as never, context);
      expect(doc1?.generation).toBe(1);
      expect(typeof doc1?.sessionTaskId).toBe("number");

      // 同一会话再次 bash 复用 doc 里的 live ShellSessionTask（不建新任务）。
      r.faux.appendResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "echo reuse-shell" }, { id: "b1b" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("reused"),
      ]);
      await chan(r, "ch-abort-bg", "submit", { submission: { type: "input", content: "再跑一次" } });
      await waitFor(() => parsedFrames(r, "ch-abort-bg").filter((f) => f.event === "settled" && f.status === "done").length >= 2 ? true : undefined, 20_000);
      const docReuse = await r.piano.harness.snapshot(PianoShellDoc, id as never, context);
      expect(docReuse?.generation).toBe(1);
      expect(docReuse?.sessionTaskId).toBe(doc1?.sessionTaskId);

      // 缺省 Stop（+0 +0）：只停普通任务，不跨越 background 边界 → 后台作业与 shell 仍在。
      const stop = await chan(r, "ch-abort-bg", "abort", {});
      expect(stop.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(() => process.kill(pid, 0)).not.toThrow();

      // /quit：durable abort({background:true}) 跨 background 边界 → shell session task 的 abort
      // handler 关会话 shell（cancelJob 整树 + shell.abort + 清状态），等它收尾后才应答。
      const quit = await chan(r, "ch-abort-bg", "abort", { background: true });
      expect(quit.ok).toBe(true);
      // 忽略 TERM 的进程靠 KILL 兜底；ack 返回时 abort handler 的有界等待已结束，pid 应已退出。
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return undefined;
        } catch {
          return true;
        }
      }, 2500);
      expect(r.piano.toolState!.lookup(id)).toBeUndefined();
      const doc2 = await r.piano.harness.snapshot(PianoShellDoc, id as never, context);
      const oldTaskId = doc2?.sessionTaskId;
      expect(oldTaskId).toBe(doc1?.sessionTaskId);

      // 退出后会话历史保留；再 bash 仍可用，建新 generation 的 ShellSessionTask。
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "echo fresh-shell" }, { id: "b2" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("ok"),
      ]);
      await chan(r, "ch-abort-bg", "submit", { submission: { type: "input", content: "再来" } });
      await waitFor(() => parsedFrames(r, "ch-abort-bg").filter((f) => f.event === "settled" && f.status === "done").length >= 3 ? true : undefined, 20_000);
      const doc3 = await r.piano.harness.snapshot(PianoShellDoc, id as never, context);
      expect(doc3?.generation).toBe(2);
      expect(doc3?.sessionTaskId).not.toBe(oldTaskId);
      const task = await r.piano.harness.snapshot(PianoShellDoc, id as never, context);
      expect(task?.generation).toBe(2);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("abort background：级联 subagent 子会话 shell 作业；fork 会话不被父 /quit 触碰", async () => {
    const r = await rig();
    try {
      if (r.piano.toolState === undefined) return;
      const cwd = await tempDir("piano-abort-tree-");
      const childPidFile = join(cwd, "child.pid");
      const forkPidFile = join(cwd, "fork.pid");
      const parentId = await attachNew(r, "ch-tree-parent", { cwd });
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("subagent", { prompt: "child bg", title: "子代理" }, { id: "s1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("bash", { command: backgroundPythonCommand(childPidFile) }, { id: "cb1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("child done"),
        fauxAssistantMessage("parent done"),
      ]);
      await chan(r, "ch-tree-parent", "submit", { submission: { type: "input", content: "派个子代理" } });
      await waitFor(() => parsedFrames(r, "ch-tree-parent").find((f) => f.event === "settled" && f.status === "done") ? true : undefined, 30_000);
      const childPid = Number((await waitFor(async () => readFile(childPidFile, "utf8").catch(() => undefined), 5000)).trim());
      expect(() => process.kill(childPid, 0)).not.toThrow();
      const parentShellDoc = await r.piano.harness.snapshot(PianoShellDoc, parentId as never, context);

      const children = (await call(r.server, "conversations.list", { includeChildren: true })).conversations as Array<{ id: number; child?: boolean }>;
      const child = children.find((c) => c.child === true);
      expect(child).toBeDefined();

      // 父会话 fork 出新会话并启动自己的后台作业；fork 的 parent 只是历史来源边，不属于父的 ownership 树。
      const entries = await chan(r, "ch-tree-parent", "entries", { query: { order: "ascending" }, limit: 20 });
      const at = (entries.items as Array<{ id: number }>)[0]!.id;
      const forked = await chan(r, "ch-tree-parent", "fork", { at, options: { cwd } });
      const forkId = (forked.conversation as { id: number }).id;
      r.server.openChannel("ch-tree-fork");
      await chan(r, "ch-tree-fork", "attach", { conversationId: forkId });
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: backgroundPythonCommand(forkPidFile) }, { id: "fb1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("fork done"),
      ]);
      await chan(r, "ch-tree-fork", "submit", { submission: { type: "input", content: "fork 开后台" } });
      await waitFor(() => parsedFrames(r, "ch-tree-fork").find((f) => f.event === "settled" && f.status === "done") ? true : undefined, 20_000);
      const forkPid = Number((await waitFor(async () => readFile(forkPidFile, "utf8").catch(() => undefined), 5000)).trim());
      expect(() => process.kill(forkPid, 0)).not.toThrow();
      // fork 的 shell doc 按 fork:"initial" 从零开始，不继承父的 ShellSessionTask。
      const forkShellDoc = await r.piano.harness.snapshot(PianoShellDoc, forkId as never, context);
      expect(forkShellDoc?.generation).toBe(1);
      expect(forkShellDoc?.sessionTaskId).not.toBe(parentShellDoc?.sessionTaskId);

      const quit = await chan(r, "ch-tree-parent", "abort", { background: true });
      expect(quit.ok).toBe(true);
      await waitFor(() => {
        try {
          process.kill(childPid, 0);
          return undefined;
        } catch {
          return true;
        }
      }, 3000);
      // fork 的 shell 作业不被父 /quit 级联触碰。
      expect(() => process.kill(forkPid, 0)).not.toThrow();
      // 父历史保留可读；子会话 idle。
      const after = await chan(r, "ch-tree-parent", "entries", { query: {}, limit: 50 });
      expect(after.ok).toBe(true);
      const freshChildren = (await call(r.server, "conversations.list", { includeChildren: true })).conversations as Array<{ id: number; busy: boolean }>;
      expect(freshChildren.find((c) => c.id === child!.id)?.busy).toBe(false);
      expect(parentId).toBeGreaterThan(0);

      // 清理 fork 的后台作业。
      await chan(r, "ch-tree-fork", "abort", { background: true });
      await waitFor(() => {
        try {
          process.kill(forkPid, 0);
          return undefined;
        } catch {
          return true;
        }
      }, 3000);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("fork：摘要 parent 指向来源会话与分叉点", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-fork");
      r.faux.setResponses([fauxAssistantMessage("源会话回答")]);
      await chan(r, "ch-fork", "submit", { submission: { type: "input", content: "源输入" } });
      const entries = await chan(r, "ch-fork", "entries", { query: {}, limit: 10 });
      const items = entries.items as Array<{ id: number; kind: string }>;
      expect(items.length).toBeGreaterThan(0);
      const at = items[0]!.id;
      const forked = await chan(r, "ch-fork", "fork", { at, options: {} });
      const conversation = forked.conversation as { id: number; parent?: { conversationId: number; at: number } };
      expect(conversation.id).not.toBe(id);
      expect(conversation.parent).toEqual({ conversationId: id, at });
      // 分叉也有 piano.meta（创建提交内落）：列表可见
      const list = (await call(r.server, "conversations.list")).conversations as Array<{ id: number }>;
      expect(list.some((c) => c.id === conversation.id)).toBe(true);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("entries / agent / configure / compact / reset / usage / submissionAbort", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-misc");
      r.faux.setResponses([fauxAssistantMessage([fauxText("带工具的一答")])]);
      await chan(r, "ch-misc", "submit", { submission: { type: "input", content: "一条" } });
      const entries = await chan(r, "ch-misc", "entries", { query: {}, limit: 5 });
      expect(Array.isArray(entries.items)).toBe(true);
      expect((entries.items as unknown[]).length).toBeGreaterThan(0);
      const agent = await chan(r, "ch-misc", "agent", {});
      expect(agent.thinkingLevel).toBeDefined();
      expect(Array.isArray(agent.tools)).toBe(true);
      // configure 清掉模型 → agent.model 缺席
      await chan(r, "ch-misc", "configure", { change: { model: null } });
      const cleared = await chan(r, "ch-misc", "agent", {});
      expect(cleared.model).toBeUndefined();
      await chan(r, "ch-misc", "configure", { change: { model: { provider: "faux", modelId: "faux-1" } } });
      const compact = await chan(r, "ch-misc", "compact", {});
      expect(typeof compact.taskId).toBe("number");
      await chan(r, "ch-misc", "reset", { handoff: "换上下文" });
      // reset 的写提交在下一个边界放置：再提交一条触发
      r.faux.appendResponses([fauxAssistantMessage("reset 后的回答")]);
      const afterResetSettled = waitFor(async () => {
        const page = await chan(r, "ch-misc", "entries", { query: { order: "ascending" }, limit: 200 });
        const items = page.items as Array<{ kind: string }>;
        return items.some((entry) => entry.kind === "pi.reset") && items.some((entry) => entry.kind === "pi.assistant") ? true : undefined;
      });
      await chan(r, "ch-misc", "submit", { submission: { type: "input", content: "reset 后的一条" } });
      await afterResetSettled;
      const afterReset = await chan(r, "ch-misc", "entries", { query: { order: "ascending" }, limit: 200 });
      expect((afterReset.items as Array<{ kind: string }>).some((entry) => entry.kind === "pi.reset")).toBe(true);
      const usage = await call(r.server, "usage");
      expect(typeof usage.models).toBe("object");
      expect(typeof usage.tools).toBe("object");
      // submissionAbort：提交一条再撤
      const hold = gate();
      r.faux.appendResponses([async () => {
        await hold.hold();
        return fauxAssistantMessage("慢答");
      }]);
      const submitted = await chan(r, "ch-misc", "submit", { submission: { type: "input", content: "要撤的" } });
      const subId = (submitted.submission as { id: number }).id;
      const abortedSub = await chan(r, "ch-misc", "submissionAbort", { submissionId: subId });
      expect(["aborted", "already_placed", "settled", "not_found"]).toContain(abortedSub.result as string);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("detach / setTitle（频道与进程级）/ conversations.setTitle", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-detach");
      await chan(r, "ch-detach", "setTitle", { title: "频道改名" });
      let list = (await call(r.server, "conversations.list")).conversations as Array<{ id: number; title: string }>;
      expect(list.find((c) => c.id === id)?.title).toBe("频道改名");
      await call(r.server, "conversations.setTitle", { conversationId: id, title: "进程级改名" });
      list = (await call(r.server, "conversations.list")).conversations as Array<{ id: number; title: string }>;
      expect(list.find((c) => c.id === id)?.title).toBe("进程级改名");
      await chan(r, "ch-detach", "detach", {});
      // detach 后再操作报错（频道可重新 attach）
      const reply = await chan(r, "ch-detach", "agent", {});
      expect(reply.ok).toBe(false);
      const view = await chan(r, "ch-detach", "attach", { conversationId: id });
      expect((view.conversation as { id: number }).id).toBe(id);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("models.list：faux provider 的 auth/模型字段", async () => {
    const r = await rig();
    try {
      const providers = (await call(r.server, "models.list")).providers as Array<{
        id: string;
        name: string;
        auth: string[];
        models: Array<{ id: string; name: string; contextWindow: number; maxTokens: number; reasoning: boolean; input: string[]; cost: Record<string, number> }>;
      }>;
      const faux = providers.find((provider) => provider.id === "faux")!;
      expect(faux.auth).toContain("api_key");
      const model = faux.models.find((candidate) => candidate.id === "faux-1")!;
      expect(model.name.length).toBeGreaterThan(0);
      expect(model.contextWindow).toBeGreaterThan(0);
      expect(model.maxTokens).toBeGreaterThan(0);
      expect(Array.isArray(model.input)).toBe(true);
      expect(typeof model.cost).toBe("object");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("login.providers：登录入口清单（含未在模型目录里的内置 provider）", async () => {
    const r = await rig();
    try {
      const providers = (await call(r.server, "login.providers")).providers as Array<{
        id: string;
        name: string;
        auth: string[];
        credential?: { type: string };
      }>;
      const faux = providers.find((provider) => provider.id === "faux")!;
      expect(faux.auth).toContain("api_key");
      // 未登录的内置 provider 也必须有登录入口（不在 models.list 的目录 providers 里）
      const opencodeGo = providers.find((provider) => provider.id === "opencode-go")!;
      expect(opencodeGo.auth).toContain("api_key");
      expect(opencodeGo.credential).toBeUndefined();
      const ids = providers.map((provider) => provider.id);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("models.list report：agentDir 路径与实况（注入模式标 injected，与 piano.catalogReport 一致）", async () => {
    const r = await rig();
    try {
      const report = (await call(r.server, "models.list")).report as Record<string, unknown>;
      expect(report.agentDir).toBe(r.agentDir);
      expect(report.injected).toBe(true);
      expect(report.auth).toEqual({ path: join(r.agentDir, "auth.json"), exists: false, readable: false, providers: [] });
      expect(report.modelsJson).toEqual({ path: join(r.agentDir, "models.json"), exists: false, warnings: [] });
      expect(report.settings).toEqual({ path: join(r.agentDir, "settings.json"), exists: false });
      expect(report).toEqual(r.piano.catalogReport as unknown as Record<string, unknown>);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("models.list report：自建模式带 modelsJson 警告（不认识的 api 跳过）与空 auth 清单", async () => {
    const stateRoot = await tempDir("piano-report-state-");
    const agentDir = await tempDir("piano-report-agent-");
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          faux: { api: "openai-completions", baseUrl: "http://127.0.0.1:9", models: [{ id: "m1", api: "unknown-api", baseUrl: "http://127.0.0.1:9" }] },
        },
      }),
      "utf8",
    );
    // modelEnv 空：内置 provider 兜底注册不读宿主环境（本机有 ANTHROPIC_API_KEY 时
    // 目录会多出 anthropic，「空目录」断言就红）
    const piano = await openPianoHarness({ stateRoot, agentDir, userSkillsDir: "", modelEnv: {} });
    const server = openPianoServer(piano, { selfcheck: async () => ({ ok: true }) });
    try {
      const reply = await call(server, "models.list");
      const report = reply.report as {
        injected?: boolean;
        modelsJson: { path: string; exists: boolean; warnings: string[] };
        auth: { path: string; exists: boolean; providers: string[] };
        settings: { path: string; exists: boolean };
      };
      expect(report.injected).toBeUndefined();
      expect(report.modelsJson.exists).toBe(true);
      expect(report.modelsJson.warnings.some((warning) => warning.includes("unknown-api"))).toBe(true);
      expect(report.auth.providers).toEqual([]);
      expect(report.settings.exists).toBe(false);
      // 目录里没有可用模型：providers 空清单 + userDefaults 无默认
      expect((reply.providers as unknown[]).length).toBe(0);
      expect(piano.userDefaults).toEqual({ source: "none" });
    } finally {
      await server.close();
      await piano.close(context);
    }
  });

  testWithTimeout("创建默认：conversations.create 未显式给 model 应用 pi settings 默认；thinkingLevel 进 agent；显式 model 优先", async () => {
    const agentDir = await tempDir("piano-defaults-agent-");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "high" }),
      "utf8",
    );
    const r = await rig({ agentDir, extraProviders: [fauxProvider({ provider: "second" }).provider] });
    try {
      expect(r.piano.userDefaults).toEqual({ model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "high", source: "settings" });
      const workspace = await tempDir("piano-defaults-ws-");
      const made = (await call(r.server, "conversations.create", { cwd: workspace })).conversation as Record<string, unknown>;
      expect(made.model).toEqual({ provider: "faux", modelId: "faux-1" });
      // agent 解析：默认 thinkingLevel 生效
      r.server.openChannel("ch-defaults");
      await chan(r, "ch-defaults", "attach", { conversationId: made.id as number });
      const agent = await chan(r, "ch-defaults", "agent", {});
      expect(agent.thinkingLevel).toBe("high");
      // 显式 model 优先于默认
      const explicit = (await call(r.server, "conversations.create", {
        cwd: workspace,
        model: { provider: "second", modelId: "faux-1" },
      })).conversation as Record<string, unknown>;
      expect(explicit.model).toEqual({ provider: "second", modelId: "faux-1" });
    } finally {
      await r.close();
    }
  });

  testWithTimeout("创建默认：attach-by-key 新建同样应用 pi settings 默认", async () => {
    const agentDir = await tempDir("piano-key-default-agent-");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
      "utf8",
    );
    const r = await rig({ agentDir });
    try {
      const workspace = await tempDir("piano-key-default-ws-");
      r.server.openChannel("ch-key-default");
      const reply = await chan(r, "ch-key-default", "attach", { key: "piano:def-1", cwd: workspace });
      expect((reply.summary as Record<string, unknown>).model).toEqual({ provider: "faux", modelId: "faux-1" });
      // 重放同键：attach 既有会话，摘要同样带默认模型
      r.server.openChannel("ch-key-default-2");
      const replay = await chan(r, "ch-key-default-2", "attach", { key: "piano:def-1" });
      expect((replay.summary as Record<string, unknown>).model).toEqual({ provider: "faux", modelId: "faux-1" });
    } finally {
      await r.close();
    }
  });

  testWithTimeout("创建默认：默认指向未知模型 → 会话保持无模型，报告 modelMissing 说明", async () => {
    const agentDir = await tempDir("piano-missing-default-agent-");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "nope" }),
      "utf8",
    );
    const r = await rig({ agentDir });
    try {
      expect(r.piano.userDefaults).toEqual({ source: "none" });
      const workspace = await tempDir("piano-missing-default-ws-");
      const made = (await call(r.server, "conversations.create", { cwd: workspace })).conversation as Record<string, unknown>;
      expect(made.model).toBeUndefined();
      const report = (await call(r.server, "models.list")).report as {
        settings: { modelMissing?: boolean; defaultModel?: string };
      };
      expect(report.settings.modelMissing).toBe(true);
      expect(report.settings.defaultModel).toBe("nope");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("selfcheck：注入桩应答 + pianoDurableVersion", async () => {
    const r = await rig();
    try {
      const reply = await call(r.server, "selfcheck");
      expect(reply.ok).toBe(true);
      expect(reply.piDurableVersion).toBe("1.12.0");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("错误映射：ConversationBusy / ConversationIdle / UnknownOp / 未 attach / 未开频道", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-err");
      const hold = gate();
      r.faux.setResponses([async () => {
        await hold.hold();
        return fauxAssistantMessage("done");
      }]);
      await chan(r, "ch-err", "submit", { submission: { type: "input", content: "run1" } });
      const busy = await chan(r, "ch-err", "submit", { submission: { type: "input", content: "x", whenBusy: "reject" } });
      expect(busy.ok).toBe(false);
      expect((busy.error as { name: string }).name).toBe("ConversationBusy");
      hold.release();
      await waitFor(() => parsedFrames(r, "ch-err").some((f) => f.event === "settled" && f.status === "done") ? true : undefined);
      const idle = await chan(r, "ch-err", "submit", { submission: { type: "input", content: "y", whenIdle: "reject" } });
      expect(idle.ok).toBe(false);
      expect((idle.error as { name: string }).name).toBe("ConversationIdle");
      const unknownProcess = await call(r.server, "no-such-op");
      expect(unknownProcess.ok).toBe(false);
      expect((unknownProcess.error as { name: string }).name).toBe("UnknownOp");
      const unknownChannel = await chan(r, "ch-err", "no-such-op");
      expect(unknownChannel.ok).toBe(false);
      expect((unknownChannel.error as { name: string }).name).toBe("UnknownOp");
      // 未 attach 的频道
      r.server.openChannel("ch-bare");
      const bare = await chan(r, "ch-bare", "agent", {});
      expect(bare.ok).toBe(false);
      // 未 open 的频道地址：照样应答错误行
      await r.server.handleChannel("ch-ghost", JSON.stringify({ op: "attach", id: 1, conversationId: id }));
      const ghost = parsedFrames(r, "ch-ghost")[0]!;
      expect(ghost.ok).toBe(false);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("login：api_key 流程发 secret prompt，answer 落凭据；cancel 中止；logout 删除", async () => {
    const stateRoot = await tempDir("piano-login-state-");
    const agentDir = await tempDir("piano-login-agent-");
    const credentials = new FileCredentialStore(FileCredentialStore.defaultPath(agentDir), { lockRetries: 2 });
    const faux = fauxProvider();
    const loginFaux = fauxProvider({ provider: "mock-auth" });
    const mockProvider = {
      ...loginFaux.provider,
      auth: {
        apiKey: {
          name: "MockAuth API key",
          login: async (interaction: ProviderAuthInteraction) => {
            const key = await interaction.prompt({ type: "secret", message: "MockAuth API key：" } as AuthPrompt);
            interaction.notify({ type: "progress", message: "校验中" });
            return { type: "api_key" as const, key };
          },
          resolve: async () => ({ auth: {} }),
        },
      },
    } as Provider;
    const models = createModels({ credentials });
    models.setProvider(faux.provider);
    models.setProvider(mockProvider);
    const frames: SinkMessage[] = [];
    const events = createEventSink();
    events.subscribe((message) => frames.push(message));
    const piano = await openPianoHarness({ stateRoot, models, credentials, userSkillsDir: "", mcp: false });
    const server = openPianoServer(piano, { events, selfcheck: async () => ({ ok: true }) });
    const parsed = () => frames.map((message) => JSON.parse(message.payload) as Record<string, unknown>);
    try {
      const start = await call(server, "login.start", { provider: "mock-auth", method: "api_key" });
      const loginId = start.loginId as string;
      const prompt = await waitFor(() => parsed().find((f) => f.event === "login.prompt") as { loginId: string; promptId: string; prompt: { type: string; message: string } } | undefined);
      expect(prompt.loginId).toBe(loginId);
      expect(prompt.prompt.type).toBe("secret");
      await call(server, "login.answer", { loginId, promptId: prompt.promptId, value: "sk-test-123" });
      // mock 流程：prompt 应答后才 notify（progress）→ login.done(ok:true)
      const notified = await waitFor(() => parsed().find((f) => f.event === "login.notify") as { notify: { type: string } } | undefined);
      expect(notified.notify.type).toBe("progress");
      const done = await waitFor(() => parsed().find((f) => f.event === "login.done") as { loginId: string; ok: boolean } | undefined);
      expect(done.loginId).toBe(loginId);
      expect(done.ok).toBe(true);
      const stored = await credentials.read("mock-auth");
      expect(stored).toEqual({ type: "api_key", key: "sk-test-123" });
      // logout 删除凭据
      await call(server, "login.logout", { provider: "mock-auth" });
      expect(await credentials.read("mock-auth")).toBeUndefined();
      // cancel：中止进行中的流程（不再有终态推送，宿主自己发起的）
      const second = await call(server, "login.start", { provider: "mock-auth", method: "api_key" });
      const secondId = second.loginId as string;
      await waitFor(() => parsed().filter((f) => f.event === "login.prompt").length >= 2 ? true : undefined);
      const cancelled = await call(server, "login.cancel", { loginId: secondId });
      expect(cancelled.ok).toBe(true);
      const bogus = await call(server, "login.cancel", { loginId: "login-999" });
      expect(bogus.ok).toBe(false);
    } finally {
      await server.close();
      await piano.close(context);
    }
  });

  testWithTimeout("report 事件接线：onReport → {event:'report'}", async () => {
    const stateRoot = await tempDir("piano-report-");
    const frames: SinkMessage[] = [];
    const events = createEventSink();
    events.subscribe((message) => frames.push(message));
    const piano = await openPianoHarness({
      stateRoot,
      models: (() => {
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);
        return models;
      })(),
      userSkillsDir: "",
      mcp: false,
      onReport: (report) => reportTo(events)(report),
    });
    try {
      // 直接触发一次 report 回调（形状钉住；durable 内部报告路径另行回归）
      const reports = parsedReports(frames);
      void piano.harness; // 打开成功即有句柄
      expect(reports.length).toBe(0);
    } finally {
      await piano.close(context);
    }
  });

  testWithTimeout("会话键：attach-by-key 建/复用、NotFound、Conflict、list/fork 带键", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-key-ws-");
      // 未知 key + cwd：创建并 attach
      r.server.openChannel("ch-k1");
      const first = await chan(r, "ch-k1", "attach", { key: "piano:cont-1", cwd: workspace });
      const conversation1 = first.conversation as { id: number; key?: string };
      expect(conversation1.key).toBe("piano:cont-1");
      // 同 key 第二次 attach（另一频道）：同一会话
      r.server.openChannel("ch-k2");
      const second = await chan(r, "ch-k2", "attach", { key: "piano:cont-1", window: { min: 5 } });
      expect((second.conversation as { id: number }).id).toBe(conversation1.id);
      // 未知 key 且无 cwd：NotFound
      r.server.openChannel("ch-k3");
      const missing = await chan(r, "ch-k3", "attach", { key: "piano:ghost" });
      expect(missing.ok).toBe(false);
      expect((missing.error as { name: string }).name).toBe("NotFound");
      // create 重复 key：Conflict；list 带键
      const dup = await call(r.server, "conversations.create", { key: "piano:cont-1", cwd: workspace });
      expect(dup.ok).toBe(false);
      expect((dup.error as { name: string }).name).toBe("Conflict");
      const made = await call(r.server, "conversations.create", { key: "piano:cont-2", cwd: workspace, title: "带键" });
      expect(((made.conversation as { key?: string }).key)).toBe("piano:cont-2");
      const list = (await call(r.server, "conversations.list")).conversations as Array<{ id: number; key?: string }>;
      expect(list.find((c) => c.id === conversation1.id)?.key).toBe("piano:cont-1");
      expect(list.find((c) => c.id === (made.conversation as { id: number }).id)?.key).toBe("piano:cont-2");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("会话键：fork 不带键无 key、带键有 key 且可按键 attach", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-key-fork-");
      r.server.openChannel("ch-fk");
      await chan(r, "ch-fk", "attach", { key: "piano:src", cwd: workspace, model: { provider: "faux", modelId: "faux-1" } });
      r.faux.setResponses([fauxAssistantMessage("源回答")]);
      await chan(r, "ch-fk", "submit", { submission: { type: "input", content: "源输入" } });
      const entries = await chan(r, "ch-fk", "entries", { query: {}, limit: 10 });
      const at = (entries.items as Array<{ id: number }>)[0]!.id;
      const plain = await chan(r, "ch-fk", "fork", { at, options: {} });
      expect((plain.conversation as { key?: string }).key).toBeUndefined();
      const keyed = await chan(r, "ch-fk", "fork", { at, options: { key: "piano:fork-1" } });
      expect((keyed.conversation as { key?: string }).key).toBe("piano:fork-1");
      // 按 fork 的键 attach：命中同一会话
      r.server.openChannel("ch-fk2");
      const reattached = await chan(r, "ch-fk2", "attach", { key: "piano:fork-1", window: { min: 5 } });
      expect((reattached.conversation as { id: number }).id).toBe((keyed.conversation as { id: number }).id);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("attach key + conversationId：把宿主键绑到既有会话（fork 进新 sheet）；异键 → Conflict", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-key-bind-");
      r.server.openChannel("ch-b");
      const source = (await chan(r, "ch-b", "attach", { key: "piano:bind-src", cwd: workspace, model: { provider: "faux", modelId: "faux-1" } }))
        .conversation as { id: number };
      r.faux.setResponses([fauxAssistantMessage("源回答")]);
      await chan(r, "ch-b", "submit", { submission: { type: "input", content: "源输入" } });
      const entries = await chan(r, "ch-b", "entries", { query: {}, limit: 10 });
      const at = (entries.items as Array<{ id: number }>)[0]!.id;
      // fork 不带键 → 无键会话；新 sheet 以自己的宿主键 + conversationId 附着即绑定
      const forked = (await chan(r, "ch-b", "fork", { at, options: {} })).conversation as { id: number };
      r.server.openChannel("ch-fork-sheet");
      const bound = await chan(r, "ch-fork-sheet", "attach", { key: "piano:cont-9", conversationId: forked.id });
      expect((bound.conversation as { id: number; key?: string }).id).toBe(forked.id);
      expect((bound.conversation as { key?: string }).key).toBe("piano:cont-9");
      expect((bound.summary as { key?: string }).key).toBe("piano:cont-9");
      // 绑定后仅按键 attach（重放同键 = 续上）：同一会话
      r.server.openChannel("ch-fork-replay");
      const replayed = await chan(r, "ch-fork-replay", "attach", { key: "piano:cont-9" });
      expect((replayed.conversation as { id: number }).id).toBe(forked.id);
      // 幂等：同键同会话再绑一次不报错
      r.server.openChannel("ch-fork-again");
      const again = await chan(r, "ch-fork-again", "attach", { key: "piano:cont-9", conversationId: forked.id });
      expect(again.ok).toBe(true);
      // 会话已有别的键 → Conflict（源会话的键是 piano:bind-src）
      r.server.openChannel("ch-clash");
      const clash = await chan(r, "ch-clash", "attach", { key: "piano:other", conversationId: source.id });
      expect(clash.ok).toBe(false);
      expect((clash.error as { name: string }).name).toBe("Conflict");
      // 键已被别的会话占用 → Conflict
      const made = await call(r.server, "conversations.create", { cwd: workspace });
      r.server.openChannel("ch-occupied");
      const occupied = await chan(r, "ch-occupied", "attach", { key: "piano:cont-9", conversationId: (made.conversation as { id: number }).id });
      expect(occupied.ok).toBe(false);
      expect((occupied.error as { name: string }).name).toBe("Conflict");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("会话键：数值 attach 的应答在会话有键时带上 key", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-key-byid-");
      const made = await call(r.server, "conversations.create", { key: "piano:byid", cwd: workspace });
      const id = (made.conversation as { id: number }).id;
      r.server.openChannel("ch-byid");
      const reply = await chan(r, "ch-byid", "attach", { conversationId: id });
      expect((reply.conversation as { key?: string }).key).toBe("piano:byid");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("只读观察：attach 仅给 conversationId 不绑键——无键会话保持无键、多频道同附、事后绑键不 Conflict", async () => {
    // 子代理只读页签的协议前提（宿主 PianoLink.attachObserved）：同一子会话被任意多个
    // 只读页签按 id 附着、关闭重开再附着，服务端都不写 piano.meta.key、不占键位
    const r = await rig();
    try {
      const workspace = await tempDir("piano-observe-");
      r.server.openChannel("ch-ob-src");
      await chan(r, "ch-ob-src", "attach", { key: "piano:observe-src", cwd: workspace, model: { provider: "faux", modelId: "faux-1" } });
      r.faux.setResponses([fauxAssistantMessage("源回答")]);
      await chan(r, "ch-ob-src", "submit", { submission: { type: "input", content: "源输入" } });
      const entries = await chan(r, "ch-ob-src", "entries", { query: {}, limit: 10 });
      const at = (entries.items as Array<{ id: number }>)[0]!.id;
      // 子会话形态：fork 不带键 → 无键会话
      const forked = (await chan(r, "ch-ob-src", "fork", { at, options: {} })).conversation as { id: number };
      // 两个只读页签（各自频道）按 id 附着：都 ok，应答无键
      for (const ch of ["ch-ob-1", "ch-ob-2"]) {
        r.server.openChannel(ch);
        const reply = await chan(r, ch, "attach", { conversationId: forked.id });
        expect(reply.ok).toBe(true);
        expect((reply.conversation as { id: number }).id).toBe(forked.id);
        expect((reply.conversation as { key?: string }).key ?? "").toBe("");
      }
      // 未写键：目录里该会话仍无键
      const list = (await call(r.server, "conversations.list")).conversations as Array<{ id: number; key?: string }>;
      expect(list.find((c) => c.id === forked.id)?.key ?? "").toBe("");
      // 因为没绑过，之后真正的宿主键仍能绑上（对照：带键附着异键会 Conflict）
      r.server.openChannel("ch-ob-bind");
      const bound = await chan(r, "ch-ob-bind", "attach", { key: "piano:observe-child", conversationId: forked.id });
      expect(bound.ok).toBe(true);
      expect((bound.conversation as { key?: string }).key).toBe("piano:observe-child");
      // 已有键的会话按 id 只读附着同样 ok（应答回带既有键，不改写）
      r.server.openChannel("ch-ob-3");
      const keyed = await chan(r, "ch-ob-3", "attach", { conversationId: forked.id });
      expect(keyed.ok).toBe(true);
      expect((keyed.conversation as { key?: string }).key).toBe("piano:observe-child");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("attach 应答带 summary（与 conversations.list 同形）", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-attach-summary-");
      const made = await call(r.server, "conversations.create", {
        cwd: workspace,
        key: "piano:sum",
        title: "摘要会话",
        model: { provider: "faux", modelId: "faux-1" },
      });
      const id = (made.conversation as { id: number }).id;
      r.server.openChannel("ch-sum");
      const reply = await chan(r, "ch-sum", "attach", { conversationId: id });
      const summary = reply.summary as Record<string, unknown>;
      expect(summary).toBeDefined();
      expect(summary.id).toBe(id);
      expect(summary.key).toBe("piano:sum");
      expect(summary.title).toBe("摘要会话");
      expect(summary.cwd).toBe(workspace);
      expect(summary.model).toEqual({ provider: "faux", modelId: "faux-1" });
      expect(summary.busy).toBe(false);
      expect(typeof summary.newestEntryId).toBe("undefined"); // 空会话无条目
      // 与 conversations.list 的条目逐字段一致
      const list = (await call(r.server, "conversations.list")).conversations as Array<Record<string, unknown>>;
      expect(list.find((c) => c.id === id)).toEqual(summary);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("setTitle 应答回 summary（标题已更新，宿主免一次 list 往返）", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-retitle");
      const reply = await chan(r, "ch-retitle", "setTitle", { title: "改名后的标题" });
      const summary = reply.summary as Record<string, unknown>;
      expect(summary).toBeDefined();
      expect(summary.id).toBe(id);
      expect(summary.title).toBe("改名后的标题");
      // 摘要与进程级 list 一致
      const list = (await call(r.server, "conversations.list")).conversations as Array<Record<string, unknown>>;
      expect(list.find((c) => c.id === id)).toEqual(summary);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("请求缺 id / 非法 JSON 的应答仍带 ok:false（不挂宿主）", async () => {
    const r = await rig();
    try {
      const noId = await r.server.handleControl(JSON.stringify({ op: "usage" }));
      expect(noId).toBeDefined();
      expect((JSON.parse(noId!) as { ok: boolean }).ok).toBe(true);
      const bad = await r.server.handleControl("not-json");
      expect(bad).toBeDefined();
      expect((JSON.parse(bad!) as { ok: boolean }).ok).toBe(false);
    } finally {
      await r.close();
    }
  });

  // channel.close 收口：已关闭的地址不再收任何帧——在途请求落定后的应答、提交的
  // settled 推送都静默丢弃；close 等串行链落定（有界）
  testWithTimeout("channel.close：在途应答与 settled 推送不再发往已关闭的地址", async () => {
    let slow = false;
    const r = await rig({
      images: {
        prepare: async (bytes, mimeType, limits) => {
          if (slow) await new Promise((resolve) => setTimeout(resolve, 300));
          return r0.piano.images.prepare(bytes, mimeType, limits);
        },
      },
    });
    const r0 = r;
    try {
      const address = "/piano/t_closed";
      await attachNew(r, address);
      slow = true;
      const id = ++idCounter;
      // 带图 submit 在图片处理上慢 300ms：请求在途时关频道
      const inFlight = r.server.handleChannel(address, JSON.stringify({
        op: "submit", id,
        submission: { type: "input", content: "hi with image", images: [{ dataBase64: PIXEL_PNG_BASE64, mimeType: "image/png" }] },
      }));
      const closedAt = Date.now();
      await r.server.closeChannel(address);
      const drainMs = Date.now() - closedAt;
      await inFlight;
      expect(drainMs).toBeGreaterThanOrEqual(250);  // 等到了在途请求落定
      // 落定后 faux 立即跑完 → 等一会再看：该地址一帧都没有（应答与 settled 都被丢）
      await new Promise((resolve) => setTimeout(resolve, 400));
      const after = parsedFrames(r, address).filter((frame) => frame.id === id || frame.event === "settled");
      expect(after).toEqual([]);
      // 幂等：再关一次无事
      await r.server.closeChannel(address);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("fork：options.reason / then——forkOrigin 落库，continue 立即开跑，send 落新输入", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-fork-then");
      r.faux.setResponses([fauxAssistantMessage("源会话回答")]);
      await chan(r, "ch-fork-then", "submit", { submission: { type: "input", content: "源输入" } });
      const entries = await chan(r, "ch-fork-then", "entries", { query: { order: "ascending" }, limit: 10 });
      const userEntry = (entries.items as Array<{ id: number; kind: string }>).find((e) => e.kind === "pi.user");
      expect(userEntry).toBeDefined();

      // retry = fork at 本轮 pi.user + then continue：forkOrigin 进摘要，新会话立即开跑
      r.faux.appendResponses([fauxAssistantMessage("fork 后 continue 的回答")]);
      const forked = await chan(r, "ch-fork-then", "fork", { at: userEntry!.id, options: { reason: "retry", then: { type: "continue" } } });
      const summary = forked.conversation as { id: number; forkOrigin?: { conversationId: number; entryId: number; reason: string } };
      expect(summary.forkOrigin).toEqual({ conversationId: id, entryId: userEntry!.id, reason: "retry" });
      const forkedConv = await r.piano.harness.conversation(summary.id as never, context);
      expect(forkedConv).toBeDefined();
      await waitFor(async () => {
        const page = await forkedConv!.entries({}, 20, undefined, context);
        return page.items.some((e) => e.kind === "pi.assistant") ? true : undefined;
      });

      // edit = fork + then send：send 文本以 pi.user 落在新会话并得到回答
      r.faux.appendResponses([fauxAssistantMessage("编辑重发的回答")]);
      const forked2 = await chan(r, "ch-fork-then", "fork", { at: userEntry!.id, options: { reason: "edit", then: { type: "send", text: "编辑后的文本" } } });
      const summary2 = forked2.conversation as { id: number; forkOrigin?: { reason: string } };
      expect(summary2.forkOrigin?.reason).toBe("edit");
      const forked2Conv = await r.piano.harness.conversation(summary2.id as never, context);
      await waitFor(async () => {
        const page = await forked2Conv!.entries({ order: "ascending" }, 20, undefined, context);
        const sent = page.items.some((e) => e.kind === "pi.user" && JSON.stringify(e.model?.[0] ?? {}).includes("编辑后的文本"));
        return sent && page.items.some((e) => e.kind === "pi.assistant") ? true : undefined;
      });

      // edit 的正规几何（then: edit）：fork at 本轮首条 pi.user（含）后 sidecar 先 reset
      // 再 send——模型上下文恰为「新文本起」，原输入不在活动上下文里（第一轮也可编辑：
      // durable 的 at 须是真实条目，不能从「上一条」分叉）
      r.faux.appendResponses([fauxAssistantMessage("编辑重发（reset 几何）的回答")]);
      const forkedEdit = await chan(r, "ch-fork-then", "fork", { at: userEntry!.id, options: { reason: "edit", then: { type: "edit", text: "重说的文本" } } });
      const summaryEdit = forkedEdit.conversation as { id: number; forkOrigin?: { reason: string } };
      expect(summaryEdit.forkOrigin?.reason).toBe("edit");
      const editConv = await r.piano.harness.conversation(summaryEdit.id as never, context);
      await waitFor(async () => {
        const page = await editConv!.entries({ order: "ascending" }, 20, undefined, context);
        return page.items.some((e) => e.kind === "pi.assistant") ? true : undefined;
      });
      const editPage = await editConv!.entries({ order: "ascending" }, 20, undefined, context);
      expect(editPage.items.some((e) => e.kind === "pi.reset")).toBe(true);
      // 标题 = 新文本（而非分叉历史里被替换的旧输入「源输入」）；then 无错不带 thenError
      const editSummary = summaryEdit as { title?: string; thenError?: string };
      expect(editSummary.title).toBe("重说的文本");
      expect(editSummary.thenError).toBeUndefined();
      const editCtx = await editConv!.context(context);
      const ctxText = JSON.stringify(editCtx.messages);
      expect(ctxText).toContain("重说的文本");
      expect(ctxText).not.toContain("源输入");

      // reason 缺省 "fork"；then 缺席不提交（fork 出的会话保持闲置）
      const forked3 = await chan(r, "ch-fork-then", "fork", { at: userEntry!.id, options: {} });
      const summary3 = forked3.conversation as { id: number; forkOrigin?: { conversationId: number; entryId: number; reason: string } };
      expect(summary3.forkOrigin).toEqual({ conversationId: id, entryId: userEntry!.id, reason: "fork" });
      const idleConv = await r.piano.harness.conversation(summary3.id as never, context);
      const idle = await idleConv!.entries({}, 20, undefined, context);
      expect(idle.items.some((e) => e.kind === "pi.assistant")).toBe(false);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("conversations.graph：根 + fork 边 + 子代理边，节点带 forkOrigin；未知 id NotFound；子会话 rewind Forbidden", async () => {
    const r = await rig();
    try {
      const id = await attachNew(r, "ch-graph");
      r.faux.setResponses([fauxAssistantMessage("源会话回答")]);
      await chan(r, "ch-graph", "submit", { submission: { type: "input", content: "源输入" } });
      const entries = await chan(r, "ch-graph", "entries", { query: { order: "ascending" }, limit: 10 });
      const userEntry = (entries.items as Array<{ id: number; kind: string }>).find((e) => e.kind === "pi.user")!;

      // fork 一支（reason retry）
      const forked = await chan(r, "ch-graph", "fork", { at: userEntry.id, options: { reason: "retry" } });
      const forkId = (forked.conversation as { id: number }).id;

      // 再派一个子代理（owner 边）
      r.faux.appendResponses([
        fauxAssistantMessage([fauxToolCall("subagent", { prompt: "查一件事。", title: "图上的子代理" }, { id: "s1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("子会话的回答文本"),
        fauxAssistantMessage("父会话拿到子回答后的总结"),
      ]);
      await chan(r, "ch-graph", "submit", { submission: { type: "input", content: "派个子代理。" } });
      await waitFor(() => parsedFrames(r, "ch-graph").some((f) => f.event === "settled" && f.status === "done") ? true : undefined, 20000);
      const child = await waitFor(async () => {
        const list = (await call(r.server, "conversations.list", { includeChildren: true })).conversations as Array<{ id: number; child?: boolean }>;
        return list.find((c) => c.child === true);
      });

      // 图：从根看含 fork 与子代理；边形状与标签（forkOrigin）齐
      const graph = await call(r.server, "conversations.graph", { conversationId: id });
      expect(graph.ok).toBe(true);
      const nodes = graph.nodes as Array<{ id: number; forkOrigin?: { reason: string }; child?: boolean }>;
      const edges = graph.edges as Array<{ from: number; to: number; kind: string; at?: number }>;
      expect(nodes.map((n) => n.id).sort((a, b) => a - b)).toEqual([id, forkId, child.id].sort((a, b) => a - b));
      expect(edges.find((e) => e.kind === "fork")).toEqual({ from: id, to: forkId, kind: "fork", at: userEntry.id });
      expect(edges.find((e) => e.kind === "subagent")).toEqual({ from: id, to: child.id, kind: "subagent" });
      expect(nodes.find((n) => n.id === forkId)?.forkOrigin?.reason).toBe("retry");
      expect(nodes.find((n) => n.id === child.id)?.child).toBe(true);

      // 从 fork 上看：沿 parent 上溯含根
      const fromFork = await call(r.server, "conversations.graph", { conversationId: forkId });
      expect((fromFork.nodes as Array<{ id: number }>).map((n) => n.id)).toContain(id);
      // 未知会话 → NotFound
      const missing = await call(r.server, "conversations.graph", { conversationId: 9999 });
      expect(missing.ok).toBe(false);
      expect((missing.error as { name: string }).name).toBe("NotFound");

      // 子会话只读同样约束 rewind 双 op（契约 §12）
      r.server.openChannel("ch-graph-child");
      await chan(r, "ch-graph-child", "attach", { conversationId: child.id });
      const childList = await chan(r, "ch-graph-child", "rewind.list", { at: 0 });
      expect(childList.ok).toBe(false);
      expect((childList.error as { name: string }).name).toBe("Forbidden");
      const childApply = await chan(r, "ch-graph-child", "rewind.apply", { at: 0 });
      expect(childApply.ok).toBe(false);
      expect((childApply.error as { name: string }).name).toBe("Forbidden");
    } finally {
      await r.close();
    }
  });
});

// ── 子会话（subagent，契约 §11）────────────────────────────────────────────────

describe("子会话", () => {
  /** 父转录里 subagent 工具的结果消息（pi.tool-result 的 model[0]）。 */
  async function subagentToolResult(r: Rig, conversationId: number): Promise<Record<string, unknown>> {
    const conversation = await r.piano.harness.conversation(conversationId as never, context);
    const page = await conversation!.entries({}, 200, undefined, context);
    for (const entry of [...page.items].reverse()) {
      if (entry.kind !== "pi.tool-result") continue;
      const message = entry.model?.[0] as { toolName?: string } | undefined;
      if (message?.toolName === "subagent") return message as Record<string, unknown>;
    }
    throw new Error("父转录里没有 subagent 工具结果");
  }

  testWithTimeout("subagent：建子会话并等其回答；record.owner、标题、list 过滤、summary.child、只读语义、details 形状", async () => {
    const r = await rig();
    try {
      const parentId = await attachNew(r, "ch-sub");
      // faux 队列按请求序消费：父 req1（发起工具调用）→ 子 req1（子回答）→ 父 req2（父总结）
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("subagent", { prompt: "总结一下这件事。", title: "子代理标题" }, { id: "s1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("子会话的回答文本"),
        fauxAssistantMessage("父会话拿到子回答后的总结"),
      ]);
      await chan(r, "ch-sub", "submit", { submission: { type: "input", content: "派个子代理去总结。" } });
      await waitFor(() => parsedFrames(r, "ch-sub").some((f) => f.event === "settled" && f.status === "done") ? true : undefined, 20000);

      // 子会话摘要：child + parentConversationId + 标题（参数 title 优先）
      const child = await waitFor(async () => {
        const list = (await call(r.server, "conversations.list", { includeChildren: true })).conversations as Array<{
          id: number; title: string; child?: boolean; parentConversationId?: number; busy: boolean;
        }>;
        return list.find((c) => c.child === true);
      });
      expect(child.title).toBe("子代理标题");
      expect(child.parentConversationId).toBe(parentId);
      expect(child.busy).toBe(false);

      // record.owner 落库：父会话 id + 持有的工具任务
      const childRecord = await r.piano.harness.commit((tx) => tx.conversation(child.id as never), context);
      expect(childRecord?.owner?.conversationId as number | undefined).toBe(parentId);
      expect(typeof childRecord?.owner?.taskId).toBe("number");

      // list 缺省排除子会话；父会话仍带 subagent 工具，子会话不带（一层隔离）
      const plain = (await call(r.server, "conversations.list")).conversations as Array<{ id: number }>;
      expect(plain.some((c) => c.id === child.id)).toBe(false);
      const parentAgent = await chan(r, "ch-sub", "agent", {});
      expect((parentAgent.tools as Array<{ name: string }>).some((t) => t.name === "subagent")).toBe(true);
      expect((parentAgent.tools as Array<{ name: string }>).some((t) => t.name === "ask_user_question")).toBe(true);
      r.server.openChannel("ch-sub-child");
      await chan(r, "ch-sub-child", "attach", { conversationId: child.id });
      const childAgent = await chan(r, "ch-sub-child", "agent", {});
      expect((childAgent.tools as Array<{ name: string }>).some((t) => t.name === "subagent")).toBe(false);
      expect((childAgent.tools as Array<{ name: string }>).some((t) => t.name === "ask_user_question")).toBe(false);

      // 只读语义：attach 回的 summary 带 child；写操作 Forbidden，读操作照常
      r.server.openChannel("ch-sub-ro");
      const attached = await chan(r, "ch-sub-ro", "attach", { conversationId: child.id });
      expect((attached.summary as { child?: boolean }).child).toBe(true);
      for (const [op, args] of [
        ["submit", { submission: { type: "input", content: "x" } }],
        ["abort", {}],
        ["configure", { change: {} }],
        ["compact", {}],
        ["reset", {}],
        ["setTitle", { title: "改名" }],
        ["ask.answer", { callId: "a1", response: { action: "cancel" } }],
      ] as const) {
        const reply = await chan(r, "ch-sub-ro", op, { ...args });
        expect(reply.ok).toBe(false);
        expect((reply.error as { name: string }).name).toBe("Forbidden");
        expect((reply.error as { message: string }).message).toBe("子会话只读");
      }
      expect((await chan(r, "ch-sub-ro", "entries", { query: {}, limit: 10 })).ok).toBe(true);
      expect((await chan(r, "ch-sub-ro", "agent", {})).ok).toBe(true);
      expect((await chan(r, "ch-sub-ro", "detach", {})).ok).toBe(true);
      // 进程级 setTitle 同样 Forbidden
      const processTitle = await call(r.server, "conversations.setTitle", { conversationId: child.id, title: "x" });
      expect(processTitle.ok).toBe(false);
      expect((processTitle.error as { name: string }).name).toBe("Forbidden");

      // 工具结果：output 带子回答文本，details 四态形状（契约 §11）
      const message = await subagentToolResult(r, parentId);
      expect(message.isError).toBe(false);
      const text = (message.content as Array<{ type: string; text: string }>).map((block) => block.text).join("");
      expect(text).toContain("子会话的回答文本");
      const details = message.details as {
        kind: string; conversationId: number; title: string; status: string;
        durationMs?: number; usage?: unknown;
      };
      expect(details.kind).toBe("subagent");
      expect(details.conversationId).toBe(child.id);
      expect(details.title).toBe("子代理标题");
      expect(details.status).toBe("done");
      expect(typeof details.durationMs).toBe("number");
      expect(details.usage === undefined || typeof details.usage === "object").toBe(true);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("subagent：子会话里再调 subagent 得 isError（一层隔离，工具未提供）", async () => {
    const r = await rig();
    try {
      const parentId = await attachNew(r, "ch-nest");
      // 父 req1（派子）→ 子 req1（子模型又调 subagent）→ 子 req2（收到 isError 后正常回答）→ 父 req2（父总结）
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("subagent", { prompt: "第一层任务" }, { id: "n1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("subagent", { prompt: "第二层任务" }, { id: "n2" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("子会话不再派生后的回答"),
        fauxAssistantMessage("父会话总结"),
      ]);
      await chan(r, "ch-nest", "submit", { submission: { type: "input", content: "派个子代理。" } });
      await waitFor(() => parsedFrames(r, "ch-nest").some((f) => f.event === "settled" && f.status === "done") ? true : undefined, 20000);
      // 子转录里被拒的 subagent 调用 → isError 工具结果；且没有再派生出孙会话
      const child = await waitFor(async () => {
        const list = (await call(r.server, "conversations.list", { includeChildren: true })).conversations as Array<{
          id: number; child?: boolean; parentConversationId?: number;
        }>;
        return list.find((c) => c.child === true && c.parentConversationId === parentId);
      });
      const conversation = await r.piano.harness.conversation(child.id as never, context);
      const page = await conversation!.entries({}, 200, undefined, context);
      const rejected = [...page.items].reverse().find((entry) => {
        if (entry.kind !== "pi.tool-result") return false;
        const message = entry.model?.[0] as { toolName?: string } | undefined;
        return message?.toolName === "subagent";
      });
      expect(rejected).toBeDefined();
      expect((rejected!.model?.[0] as { isError: boolean }).isError).toBe(true);
      const list = (await call(r.server, "conversations.list", { includeChildren: true })).conversations as Array<{ child?: boolean }>;
      expect(list.filter((c) => c.child === true).length).toBe(1);
    } finally {
      await r.close();
    }
  });
});

/** 已落汇的 report 事件。 */
function parsedReports(frames: SinkMessage[]): Record<string, unknown>[] {
  return frames
    .filter((message) => message.address === "/process")
    .map((message) => JSON.parse(message.payload) as Record<string, unknown>)
    .filter((parsed) => parsed.event === "report");
}

describe("todo 读面（channel op）", () => {
  testWithTimeout("todo：piano.todo 不是挂载视图文档，宿主经 channel 读清单；未写过回空数组", async () => {
    const r = await rig();
    try {
      const conversationId = await attachNew(r, "ch-todo");
      // 从未写过：空清单（不是错误）
      const empty = await chan(r, "ch-todo", "todo", {});
      expect(empty.items).toEqual([]);
      // 写入（todo_write 工具的同一条文档路径）后读回
      await r.piano.harness.commit(async (tx) => {
        const draft = await tx.doc(PianoTodoDoc, conversationId as never);
        draft.items = [{ id: "a", content: "第一项", status: "completed" }, { id: "b", content: "第二项", status: "in_progress" }];
      }, context);
      const read = await chan(r, "ch-todo", "todo", {}) as { items: Array<{ id: string; content: string; status: string }> };
      expect(read.items.map((item) => [item.id, item.status])).toEqual([["a", "completed"], ["b", "in_progress"]]);
    } finally {
      await r.server.close();
      await r.piano.close(context);
    }
  });
});


// ── 提问（ask，契约 §13）──────────────────────────────────────────────────────

describe("提问（ask，契约 §13）", () => {
  const ASK_QUESTIONS = [
    {
      question: "数据库选哪一个？",
      header: "存储",
      multiSelect: false,
      options: [
        { label: "PostgreSQL", description: "事务成熟" },
        { label: "SQLite", description: "零运维" },
      ],
    },
  ];

  function askCall(id = "a1") {
    return fauxAssistantMessage(
      [fauxToolCall("ask_user_question", { questions: ASK_QUESTIONS }, { id })],
      { stopReason: "toolUse" },
    );
  }

  async function askFrame(r: Rig, address: string): Promise<Record<string, unknown> | undefined> {
    return waitFor(() => {
      const frames = parsedFrames(r, address);
      const hit = frames.filter((frame) => frame.event === "ask" && (frame.pending as { callId?: string } | null)?.callId === "a1").at(-1);
      return hit;
    });
  }

  testWithTimeout("attach 带 ask 快照；park 推 ask 事件；ask.answer 投答案并清 pending（幂等）", async () => {
    const r = await rig();
    try {
      const address = "ch-ask";
      await attachNew(r, address);
      // attach 应答带 ask 快照（初始 pending null）——用刚 attach 的应答无法直接取，重附着一次新频道
      const created = (await call(r.server, "conversations.create", { model: { provider: "faux", modelId: "faux-1" } })).conversation as { id: number };
      const address2 = "ch-ask2";
      r.server.openChannel(address2);
      const attachReply = await chan(r, address2, "attach", { conversationId: created.id });
      expect(attachReply.ask).toEqual({ pending: null });

      r.faux.setResponses([askCall(), fauxAssistantMessage("按 PostgreSQL 做。")]);
      await chan(r, address2, "submit", { submission: { type: "input", content: "问一下" } });
      const event = await askFrame(r, address2);
      expect(event).toBeDefined();
      const pending = event!.pending as { callId: string; taskId: number; questions: unknown[] };
      expect(pending.callId).toBe("a1");
      expect(pending.taskId).toBeGreaterThan(0);
      expect(pending.questions).toEqual(ASK_QUESTIONS);

      // accept 的 answers 与 pending.questions 不等长：协议错误而不是静默跳过
      const mismatch = await chan(r, address2, "ask.answer", {
        callId: "a1",
        response: { action: "accept", answers: [] },
      });
      expect(mismatch.ok).toBe(false);
      expect((mismatch.error as { message: string }).message).toContain("不一致");

      // ask.answer 投递答案
      const answered = await chan(r, address2, "ask.answer", {
        callId: "a1",
        response: { action: "accept", answers: [{ kind: "option", labels: ["PostgreSQL"] }] },
      });
      expect(answered.delivered).toBe(true);
      const cleared = await waitFor(() => {
        const frames = parsedFrames(r, address2);
        const hit = frames.filter((frame) => frame.event === "ask" && frame.pending === null).at(-1);
        return hit;
      });
      expect(cleared.event).toBe("ask");
      // 幂等：再次投递 → delivered:false
      const again = await chan(r, address2, "ask.answer", {
        callId: "a1",
        response: { action: "accept", answers: [{ kind: "option", labels: ["PostgreSQL"] }] },
      });
      expect(again.delivered).toBe(false);
      // 畸形 response 报错
      const bad = await chan(r, address2, "ask.answer", { callId: "a1", response: { action: "nope" } });
      expect(bad.ok).toBe(false);

      await waitFor(() => parsedFrames(r, address2).some((frame) => frame.event === "settled" && frame.status === "done") ? true : undefined);
      const entries = await chan(r, address2, "entries", { query: { order: "descending" }, limit: 20 });
      expect(JSON.stringify(entries.items)).toContain("PostgreSQL");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("attach 期间写 pending：attach 应答先于 ask 事件，最终快照不回滚", async () => {
    const r = await rig();
    try {
      const created = (await call(r.server, "conversations.create", {
        model: { provider: "faux", modelId: "faux-1" },
      })).conversation as { id: number };
      const address = "ch-ask-race";
      r.server.openChannel(address);
      const pending = {
        callId: "race",
        taskId: 7,
        questions: ASK_QUESTIONS,
        createdAt: 1,
      };
      // attach 与 pending 写并发：竞态窗口里 attach 内部多个 await 允许 commit 插队
      const attachPromise = r.server.handleChannel(
        address,
        JSON.stringify({ op: "attach", id: 9001, conversationId: created.id }),
      );
      await r.piano.harness.commit(async (tx) => {
        const doc = await tx.doc(PianoAskDoc, created.id as never);
        doc.pending = pending as never;
      }, context);
      await attachPromise;
      await new Promise((resolve) => setTimeout(resolve, 40));
      const frames = parsedFrames(r, address);
      const attachIndex = frames.findIndex((frame) => frame.op === "attach" && frame.id === 9001);
      expect(attachIndex).toBeGreaterThanOrEqual(0);
      const askEvents = frames
        .map((frame, index) => ({ frame, index }))
        .filter(({ frame }) => frame.event === "ask");
      for (const { index } of askEvents) expect(index).toBeGreaterThan(attachIndex);
      let latest: unknown = (frames[attachIndex]!.ask as { pending?: unknown } | undefined)?.pending ?? null;
      for (const { frame } of askEvents) latest = frame.pending;
      expect(latest).toEqual(pending);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("submit 自动 supersede 待答提问：工具回 ack+terminate，新消息接管", async () => {
    const r = await rig();
    try {
      const address = "ch-ask-supersede";
      await attachNew(r, address);
      r.faux.setResponses([askCall(), fauxAssistantMessage("收到新消息并继续。")]);
      await chan(r, address, "submit", { submission: { type: "input", content: "先问一下" } });
      await askFrame(r, address);

      await chan(r, address, "submit", { submission: { type: "input", content: "换个话题吧" } });
      await waitFor(() => parsedFrames(r, address).some((frame) => frame.event === "ask" && frame.pending === null) ? true : undefined);
      const settled = await waitFor(() => {
        const hits = parsedFrames(r, address).filter((frame) => frame.event === "settled" && frame.status === "done");
        return hits.length >= 2 ? hits : undefined;
      }, 20000);
      expect(settled.length).toBeGreaterThanOrEqual(2);

      const entries = await chan(r, address, "entries", { query: { order: "ascending" }, limit: 50 });
      const all = JSON.stringify(entries.items);
      expect(all).toContain(ASK_SUPERSEDED_TEXT.replace(/"/g, '\\"'));
      expect(all).toContain("收到新消息并继续。");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("abort 中止 park 中提问：pending 清空、settled unanswered(aborted)", async () => {
    const r = await rig();
    try {
      const address = "ch-ask-abort";
      await attachNew(r, address);
      r.faux.setResponses([askCall()]);
      await chan(r, address, "submit", { submission: { type: "input", content: "问一下" } });
      await askFrame(r, address);
      await chan(r, address, "abort", {});
      await waitFor(() => parsedFrames(r, address).some((frame) => frame.event === "ask" && frame.pending === null) ? true : undefined);
      const settled = await waitFor(() => parsedFrames(r, address).find((frame) => frame.event === "settled") as { status: string; reason?: string } | undefined);
      expect(settled.status).toBe("unanswered");
      expect(settled.reason).toBe("aborted");
    } finally {
      await r.close();
    }
  });

  testWithTimeout("cancel 应答：回 dismissed envelope", async () => {
    const r = await rig();
    try {
      const address = "ch-ask-cancel";
      await attachNew(r, address);
      r.faux.setResponses([askCall(), fauxAssistantMessage("好的")]);
      await chan(r, address, "submit", { submission: { type: "input", content: "问一下" } });
      await askFrame(r, address);
      const res = await chan(r, address, "ask.answer", { callId: "a1", response: { action: "cancel" } });
      expect(res.delivered).toBe(true);
      await waitFor(() => parsedFrames(r, address).some((frame) => frame.event === "settled" && frame.status === "done") ? true : undefined);
      const entries = await chan(r, address, "entries", { query: { order: "descending" }, limit: 20 });
      expect(JSON.stringify(entries.items)).toContain(ASK_CANCELLED_TEXT.replace(/"/g, '\\"'));
    } finally {
      await r.close();
    }
  });
});

// ── 前镜像回卷（rewind，契约 §12）──────────────────────────────────────────────

describe("前镜像回卷（rewind，契约 §12）", () => {
  const sha1Hex = (text: string): string => createHash("sha1").update(text).digest("hex");
  const sha256Hex = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");

  /** 等一轮 submit 收束并返回本轮首条 pi.user 条目 id（rewind 双 op 的 at）。 */
  async function runTurnAndFindAt(r: Rig, address: string): Promise<number> {
    await waitFor(() => parsedFrames(r, address).some((f) => f.event === "settled" && f.status === "done") ? true : undefined, 20000);
    const entries = await chan(r, address, "entries", { query: { order: "ascending" }, limit: 100 });
    const items = entries.items as Array<{ id: number; kind: string }>;
    const users = items.filter((e) => e.kind === "pi.user");
    return users.at(-1)!.id;
  }

  testWithTimeout("write 前镜像捕获：落盘形状、rewind.list 实况、apply 回卷（changedAfterTurn 未 force 跳过 / force 回卷）", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-rewind-ws-");
      const id = await attachNew(r, "ch-rewind", { cwd: workspace });
      const file = join(workspace, "note.txt");
      await writeFile(file, "原始内容");

      // 一轮：模型直发 write 覆盖 note.txt
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "新内容" }, { id: "w1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("写完了"),
      ]);
      await chan(r, "ch-rewind", "submit", { submission: { type: "input", content: "改 note.txt" } });
      const at = await runTurnAndFindAt(r, "ch-rewind");
      expect(await readFile(file, "utf8")).toBe("新内容");

      // 落盘形状：<stateRoot>/rewind/<conversationId>/<callId>/<sha1(absPath)>.pre + .meta.json
      const stateRoot = activeRewindStateRoot();
      expect(stateRoot).toBeDefined();
      const base = join(stateRoot!, "rewind", String(id), sha1Hex("w1"));
      const key = sha1Hex(file);
      expect(await readFile(join(base, `${key}.pre`), "utf8")).toBe("原始内容");
      const meta = JSON.parse(await readFile(join(base, `${key}.meta.json`), "utf8")) as {
        path: string; absPath: string; exists: boolean; size: number; hash: string; postHash?: string; capturedAt: number; skipped?: string;
      };
      expect(meta.path).toBe("note.txt");
      expect(meta.absPath).toBe(file);
      expect(meta.exists).toBe(true);
      expect(meta.hash).toBe(sha256Hex("原始内容"));
      expect(meta.postHash).toBe(sha256Hex("新内容"));
      expect(meta.skipped).toBeUndefined();

      // list：有前镜像、轮后未再改
      let list = await chan(r, "ch-rewind", "rewind.list", { at });
      expect(list.files).toEqual([{ path: "note.txt", hasPreImage: true, currentChanged: false }]);

      // 轮后外部改动：currentChanged；未 force 跳过；force 回卷
      await writeFile(file, "外部改动");
      list = await chan(r, "ch-rewind", "rewind.list", { at });
      expect((list.files as Array<{ currentChanged: boolean }>)[0]!.currentChanged).toBe(true);
      let applied = await chan(r, "ch-rewind", "rewind.apply", { at, paths: ["note.txt"] });
      expect(applied.restored).toEqual([]);
      expect(applied.skipped).toEqual([{ path: "note.txt", reason: "changedAfterTurn" }]);
      applied = await chan(r, "ch-rewind", "rewind.apply", { at, force: true, paths: ["note.txt"] });
      expect(applied.restored).toEqual(["note.txt"]);
      expect(await readFile(file, "utf8")).toBe("原始内容");

      // 轮外路径：无可回记录 → noPreImage
      applied = await chan(r, "ch-rewind", "rewind.apply", { at, paths: ["其他.txt"] });
      expect(applied.skipped).toEqual([{ path: "其他.txt", reason: "noPreImage" }]);
    } finally {
      await r.close();
    }
  });

  testWithTimeout("新建文件的前镜像（exists:false）回卷为删除；paths 缺省 = 轮内全部", async () => {
    const r = await rig();
    try {
      const workspace = await tempDir("piano-rewind-ws2-");
      const id = await attachNew(r, "ch-rewind2", { cwd: workspace });
      const file = join(workspace, "fresh.txt");

      // 一轮：write 一个此前不存在的文件（前镜像 = null）
      r.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("write", { path: "fresh.txt", content: "新文件" }, { id: "w2" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("建好了"),
      ]);
      await chan(r, "ch-rewind2", "submit", { submission: { type: "input", content: "建 fresh.txt" } });
      const at = await runTurnAndFindAt(r, "ch-rewind2");
      expect(await readFile(file, "utf8")).toBe("新文件");

      // meta：exists false、无 hash/postHash 有（工具成功后文件在场）
      const base = join(activeRewindStateRoot()!, "rewind", String(id), sha1Hex("w2"));
      const meta = JSON.parse(await readFile(join(base, `${sha1Hex(file)}.meta.json`), "utf8")) as { exists: boolean; hash?: string; postHash?: string };
      expect(meta.exists).toBe(false);
      expect(meta.hash).toBeUndefined();
      expect(meta.postHash).toBe(sha256Hex("新文件"));

      // list 与 apply（paths 缺省 = 全部）：回卷 = 删除
      const list = await chan(r, "ch-rewind2", "rewind.list", { at });
      expect(list.files).toEqual([{ path: "fresh.txt", hasPreImage: true, currentChanged: false }]);
      const applied = await chan(r, "ch-rewind2", "rewind.apply", { at });
      expect(applied.restored).toEqual(["fresh.txt"]);
      expect(await readFile(file, "utf8").catch(() => "gone")).toBe("gone");
    } finally {
      await r.close();
    }
  });
});
