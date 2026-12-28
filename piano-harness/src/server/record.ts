/**
 * 录制场景回放素材（QML 侧测试/台架的 mock 基准）：把一段脚本化场景跑过
 * 进程内协议服务（faux provider、无网络、临时状态根），原样捕获一个频道上
 * 宿主会收到的全部帧——attach 应答 + 每个推送（view ops/value、settled）。
 *
 * 产物形状见 scripts/record-mock.ts：<scenario>.json（录制）+
 * <scenario>.requests.json（产生它的请求序列，读者据此知道"用户输了什么"）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openPianoHarness, type PianoHarness } from "../harness";
import { openPianoServer, type PianoServer } from "./index";
import { createEventSink, type SinkMessage } from "./events";

const context = BACKGROUND_CONTEXT;

/** 一个频道的完整捕获：attach 应答（原样：conversation / summary / view）+ 按序推送。 */
export interface MockRecording {
  scenario: string;
  attach: Record<string, unknown>;
  events: Record<string, unknown>[];
}

/** 产生录制的请求序列（/process create + 频道请求，按发出顺序）。 */
export interface MockRequests {
  scenario: string;
  requests: Record<string, unknown>[];
}

export interface RecordOptions {
  /** 工作目录（bash 工具的 cwd）；缺省临时目录。 */
  workspace?: string;
}

/** faux 流式速率：每秒 token 数（越低 view 部分提交越多）。 */
const STREAM_TPS = 130;

/** 常用说明文本（markdown + 围栏代码块）。 */
const CHAT_MARKDOWN = [
  "## 排程结论",
  "",
  "把 **清理任务** 排在窗口起点，理由有三：",
  "",
  "1. 依赖最少；",
  "2. 失败可回滚；",
  "3. 产物可直接给下一步。",
  "",
  "```ts",
  "export const windowStart = () => Date.now();",
  "```",
  "",
  "需要的话我可以直接落脚本。",
].join("\n");

/** 场景脚本：拿到 rig 后按序发请求；返回清理函数之外的最终断言不在此处。 */
type ScenarioScript = (h: RecordHandle) => Promise<void>;

/** 录制过程句柄：请求发送 + 帧捕获。 */
class RecordHandle {
  private requestId = 0;
  readonly requests: Record<string, unknown>[] = [];
  conversationId: number | undefined;
  private attachReply: Record<string, unknown> | undefined;

  constructor(
    readonly scenario: string,
    readonly server: PianoServer,
    readonly piano: PianoHarness,
    readonly address: string,
    readonly frames: SinkMessage[],
    readonly workspace: string,
  ) {}

  /** /process 请求（录制只记 conversations.create）。 */
  async control(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.requestId;
    this.requests.push({ op, id, ...args });
    const reply = await this.server.handleControl(JSON.stringify({ op, id, ...args }));
    if (reply === undefined) throw new Error(`/process ${op} 未得到应答`);
    const parsed = JSON.parse(reply) as Record<string, unknown>;
    const conversation = parsed.conversation as { id?: number } | undefined;
    if (conversation?.id !== undefined) this.conversationId = conversation.id;
    return parsed;
  }

  /** 频道请求：记入 requests，返回应答。 */
  async channel(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.requestId;
    this.requests.push({ op, id, ...args });
    await this.server.handleChannel(this.address, JSON.stringify({ op, id, ...args }));
    const reply = this.frames
      .map((message) => JSON.parse(message.payload) as Record<string, unknown>)
      .filter((parsed) => parsed.op === op && parsed.id === id && typeof parsed.ok === "boolean")
      .at(-1);
    if (reply === undefined) throw new Error(`频道 ${op} 未得到应答`);
    if (op === "attach") {
      // 应答原样录制（conversation / summary / view / id / ok）——summary 是宿主标题的来源
      this.attachReply = reply;
      this.conversationId = (reply.conversation as { id: number }).id;
    }
    return reply;
  }

  /** 等到提交落定（最后一个 settled 事件）。 */
  async waitSettled(timeoutMs = 20000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    const before = this.events().length;
    for (;;) {
      const events = this.events();
      if (events.length > before) {
        const last = events.at(-1)!;
        if (last.event === "settled") return last;
      }
      if (Date.now() > deadline) throw new Error("等待 settled 超时");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** 捕获到的推送（view / settled，按序）。 */
  events(): Record<string, unknown>[] {
    return this.frames
      .filter((message) => message.address === this.address)
      .map((message) => JSON.parse(message.payload) as Record<string, unknown>)
      .filter((parsed) => parsed.event !== undefined);
  }

  toRecording(): MockRecording {
    if (this.attachReply === undefined) throw new Error("场景没有 attach");
    return { scenario: this.scenario, attach: this.attachReply, events: this.events() };
  }

  toRequests(): MockRequests {
    return { scenario: this.scenario, requests: this.requests };
  }
}

// ── 场景 ──────────────────────────────────────────────────────────────────────

/** chat：一条用户消息，流式回答（thinking + markdown + 围栏代码块）。 */
const chat: ScenarioScript = async (h) => {
  await h.channel("attach", { conversationId: h.conversationId });
  await h.channel("submit", { submission: { type: "input", content: "帮我排一下这周的清理窗口，给个简短结论。" } });
  await h.waitSettled();
};

/** tools：一次工具调用轮（bash 真跑 echo），live 槽带流式输出。 */
const tools: ScenarioScript = async (h) => {
  await h.channel("attach", { conversationId: h.conversationId });
  await h.channel("submit", { submission: { type: "input", content: "跑一条 echo 看看环境。" } });
  await h.waitSettled();
};

/** queue：慢工具在途时排队两条 steer + 两条 follow-up，随后 move + setMode，边界一次放置。 */
const queue: ScenarioScript = async (h) => {
  await h.channel("attach", { conversationId: h.conversationId });
  const first = await h.channel("submit", { submission: { type: "input", content: "先跑一条慢命令（sleep 0.6）。" } });
  const firstId = (first.submission as { id: number }).id;
  const steer1 = await h.channel("submit", { submission: { type: "input", content: "steer 1：顺带看下磁盘。", whenBusy: "steer" } });
  const steer2 = await h.channel("submit", { submission: { type: "input", content: "steer 2：别动 .env。", whenBusy: "steer" } });
  const follow1 = await h.channel("submit", { submission: { type: "input", content: "follow-up 1：完了总结。" } });
  const follow2 = await h.channel("submit", { submission: { type: "input", content: "follow-up 2：改成立即执行。", } });
  // 编辑：steer1 挪到末尾、follow2 提成 steer → 数组序 steer2, follow1, follow2(steer), steer1
  await h.channel("inbox", {
    edits: [
      { op: "move", id: (steer1.submission as { id: number }).id },
      { op: "setMode", id: (follow2.submission as { id: number }).id, mode: "steer" },
    ],
  });
  void firstId;
  await h.waitSettled(45000);
  // 等到全部落定（5 次提交）：轮询到 steer1 与 follow1 都 settled
  const deadline = Date.now() + 45000;
  for (;;) {
    const settled = h.events().filter((event) => event.event === "settled").length;
    if (settled >= 5) break;
    if (Date.now() > deadline) throw new Error(`queue 场景落定超时（settled=${settled}/5）`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/** failure：faux 抛模型错误 → pi.live.runFailure(model_error)，settled unanswered。 */
const failure: ScenarioScript = async (h) => {
  await h.channel("attach", { conversationId: h.conversationId });
  await h.channel("submit", { submission: { type: "input", content: "这条会撞上 provider 故障。" } });
  await h.waitSettled();
};

/** images：提交带一张内联 PNG → 用户条目带 image 块。 */
const images: ScenarioScript = async (h) => {
  await h.channel("attach", { conversationId: h.conversationId });
  await h.channel("submit", {
    submission: {
      type: "input",
      content: "这张图里是什么布局？",
      images: [{ dataBase64: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" }],
    },
  });
  await h.waitSettled();
};

/** 1x1 PNG（公开测试向量，<100 B）。 */
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** faux 应答脚本表。 */
type FauxResponses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
export const SCENARIOS: Record<string, { script: ScenarioScript; responses: () => FauxResponses }> = {
  chat: {
    script: chat,
    responses: () => [fauxAssistantMessage([fauxThinking("先判断窗口位置，再给结论。"), fauxText(CHAT_MARKDOWN)])],
  },
  tools: {
    script: tools,
    responses: () => [
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo hello-from-piano-mock" }, { id: "t1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("echo 输出符合预期，环境就绪。")]),
    ],
  },
  queue: {
    script: queue,
    responses: () => [
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.6 && echo slow-done" }, { id: "q1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("慢命令完成。")]),
      fauxAssistantMessage([fauxText("已看磁盘，占用正常。")]),
      fauxAssistantMessage([fauxText("改成立即执行，脚本已备。")]),
      fauxAssistantMessage([fauxText("不动 .env，已确认。")]),
      fauxAssistantMessage([fauxText("总结：窗口就绪，队列清空。")]),
    ],
  },
  failure: {
    script: failure,
    responses: () => [fauxAssistantMessage([fauxText("不应到达")], { stopReason: "error", errorMessage: "模拟的 provider 故障（model_error）" })],
  },
  images: {
    script: images,
    responses: () => [fauxAssistantMessage([fauxText("单像素 PNG，布局无从谈起——但图块已入上下文。")])],
  },
};

/** 录制一个场景：开 rig → 跑脚本 → 捕获 → 收尾。 */
export async function recordMock(scenario: string, options: RecordOptions = {}): Promise<{ recording: MockRecording; requests: MockRequests }> {
  const entry = SCENARIOS[scenario];
  if (entry === undefined) throw new Error(`未知场景：${scenario}（可选：${Object.keys(SCENARIOS).join(", ")}）`);
  const faux = fauxProvider({ tokensPerSecond: STREAM_TPS });
  faux.setResponses(entry.responses());
  const models = createModels();
  models.setProvider(faux.provider);
  const stateRoot = await mkdtemp(join(tmpdir(), "piano-record-"));
  const workspace = options.workspace ?? (await mkdtemp(join(tmpdir(), "piano-record-ws-")));
  const frames: SinkMessage[] = [];
  const events = createEventSink();
  events.subscribe((message) => frames.push(message));
  let piano: PianoHarness | undefined;
  try {
    piano = await openPianoHarness({ stateRoot, models, userSkillsDir: "", settings: { progress: { partialIntervalMs: 30 } } });
    const server = openPianoServer(piano, { events, selfcheck: async () => ({ ok: true }) });
    const handle = new RecordHandle(scenario, server, piano, "mock", frames, workspace);
    // 频道先 open，conversations.create（带 faux 模型与 workspace），再跑场景脚本
    server.openChannel("mock");
    // conversations.create 进 requests（读者据此知道会话与模型来源）；attach 由
    // 场景脚本的第一个频道请求完成（契约：频道第一条必须是 attach）
    await handle.control("conversations.create", { cwd: workspace, model: { provider: "faux", modelId: "faux-1" } });
    await entry.script(handle);
    const recording = handle.toRecording();
    const requests = handle.toRequests();
    await server.close();
    return { recording, requests };
  } finally {
    if (piano !== undefined) await piano.close(context).catch(() => undefined);
    await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
    if (options.workspace === undefined) await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}
