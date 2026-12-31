/**
 * 频道操作（docs/piano-protocol.md §5–§6）：一个频道对应一个附着（attach）的
 * 会话；第一条请求必须是 attach（挂上 `Conversation.watch()`），此后全部 op
 * 作用于该会话。应答与推送（view / settled）都经汇发往频道地址；同频道请求
 * 串行（队列链），应答顺序 = 请求顺序。
 *
 * 全部 op 处理都是纯 async 函数，不碰 stdio——单元测试直接驱动本层。
 */

import { readFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Op } from "@earendil-works/chord/delta";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { ImageContent, ModelThinkingLevel, Models, TextContent } from "@earendil-works/pi-ai";
import type { AgentChange, Conversation, ConversationId, ConversationView, ConversationWindow, Cursor, DocumentWatch, EntryId, EntryQuery, Harness, SubmissionDraft, SubmissionId, TaskId } from "@earendil-works/pi-durable";
import { InboxDoc } from "@earendil-works/pi-durable";
import { imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { CHILD_SESSION_READ_ONLY, conversationSummary, ConversationKeyIndex, readKey, truncateTitle, writeForkOrigin, writeKey, writeTitle } from "./meta";
import { EconomizerConvDoc, emptyConvState, normalizeConvState } from "../economizer/docs";
import { PianoAskDoc } from "../ask/doc";
import { AskAnswerSignal, askSignalKey, parseAskResponse, pendingAskOf, type AskResponse, type PianoAskState } from "../ask/types";
import { PianoTodoDoc, todoItemsOf } from "../todo/doc";
import { rewindApply, rewindList } from "../rewind/ops";
import { activeRewindStateRoot } from "../rewind/store";
import type { UserDefaults } from "../pi-settings";
import type { EventSink } from "./events";
import { namedError, requireId } from "./process";
import { errorMessage, isRecord } from "./util";

const CONTEXT = BACKGROUND_CONTEXT;

/** 契约 §5 的 ImageInput：path 引用或内联 base64。 */
export interface ImageInput {
  path?: string;
  dataBase64?: string;
  mimeType?: string;
}

/** 契约 §5 的 InboxEdit。 */
export interface InboxEdit {
  op: "move" | "setMode" | "remove";
  id: number;
  beforeId?: number;
  mode?: "steer" | "followUp";
}

/** 频道面依赖。 */
export interface ChannelDeps {
  readonly harness: Harness;
  readonly models: Models;
  readonly images: ImageProcessor;
  /** 宿主会话键 → 会话 id 索引（attach-by-key 用）。 */
  readonly keys: ConversationKeyIndex;
  /** 用户默认（pi settings）；attach-by-key 建会话未显式给 model/thinkingLevel 时应用。 */
  readonly userDefaults: UserDefaults;
  readonly sink: EventSink;
  readonly log: (line: string) => void;
}

interface ChannelSession {
  readonly address: string;
  conversation?: Conversation;
  watch?: WatchHandle<ConversationView>;
  /** piano.ask 文档 watch（待答提问快照变化 → ask 事件）；detach/close 同停。 */
  askWatch?: DocumentWatch<PianoAskState>;
  /** attach 应答发出后才启动 watch（避免 watch 事件先于 attach 应答造成旧快照覆盖新状态）。 */
  afterReply?: () => void;
  /** 同频道串行链：应答顺序 = 请求顺序。 */
  queue: Promise<unknown>;
  /** 已 close：此后任何帧（在途请求的应答、提交的 settled、watch 推送）都不再发往该地址。 */
  closed: boolean;
  /** 附着的是子会话（summary.child）：写操作一律 Forbidden（owner 不可变，attach 时判一次即可）。 */
  child: boolean;
}

/** channel.close 等在途请求落定的上限：请求都是受理级（不等运行结束），卡住不拖死 close。 */
const CLOSE_DRAIN_MS = 2000;

/** path 输入的 mime 兜底（fitImage 会从字节重读真实类型）。 */
const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function imageMime(image: ImageInput): string {
  if (image.mimeType !== undefined && image.mimeType !== "") return image.mimeType;
  if (image.path !== undefined) {
    const dot = image.path.lastIndexOf(".");
    const ext = dot >= 0 ? image.path.slice(dot).toLowerCase() : "";
    if (MIME_BY_EXTENSION[ext] !== undefined) return MIME_BY_EXTENSION[ext]!;
  }
  return "image/png";
}

async function loadImageBytes(image: ImageInput): Promise<Uint8Array> {
  if (typeof image.dataBase64 === "string" && image.dataBase64 !== "") {
    return new Uint8Array(Buffer.from(image.dataBase64, "base64"));
  }
  if (typeof image.path === "string" && image.path !== "") {
    return new Uint8Array(await readFile(image.path));
  }
  throw new Error("ImageInput 需要 path 或 dataBase64");
}

/** 根替换判定：chord 保证 `r` 只出现在批次开头（isBase 契约）。导出仅供测试钉住。 */
export function isRootReplacement(ops: readonly Op[]): boolean {
  return ops.length > 0 && ops[0] !== undefined && ops[0]![0] === "r";
}

/** 对子会话只读的 op（契约 §5）：宿主不能向子会话输入、中止或改配置。 */
const CHILD_READ_ONLY_OPS = new Set(["submit", "submissionAbort", "abort", "configure", "compact", "reset", "fork", "setTitle", "rewind.list", "rewind.apply", "ask.answer"]);

export class ChannelLayer {
  private readonly channels = new Map<string, ChannelSession>();

  constructor(private readonly deps: ChannelDeps) {}

  /** /host channel.open：登记频道（不附着；attach 才挂会话）。幂等。 */
  open(address: string): void {
    if (!this.channels.has(address)) {
      this.channels.set(address, { address, queue: Promise.resolve(), closed: false, child: false });
    }
  }

  /**
   * /host channel.close：脱离并注销。幂等。先标 closed（在途请求落定后的应答、提交的
   * settled 推送、watch 推送都不再发往已关闭的地址——服务端已注销、宿主也已关频道），
   * 再等串行链落定（有界：卡住的请求不拖死 close）。
   */
  async close(address: string): Promise<void> {
    const channel = this.channels.get(address);
    if (channel === undefined) return;
    this.channels.delete(address);
    channel.closed = true;
    if (channel.watch !== undefined) await channel.watch.stop().catch(() => undefined);
    if (channel.askWatch !== undefined) await channel.askWatch.stop().catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_DRAIN_MS);
    });
    await Promise.race([channel.queue.catch(() => undefined).then(() => undefined), bounded]);
    clearTimeout(timer);
  }

  /** 观测面：频道当前附着的会话 id（测试与 record-mock 用）。 */
  attachedConversationId(address: string): ConversationId | undefined {
    return this.channels.get(address)?.conversation?.id;
  }

  /** 观测面：全部登记在场的频道地址（server.close 收尾用）。 */
  listAddresses(): string[] {
    return [...this.channels.keys()];
  }

  /**
   * 频道上的一帧：串行链上处理并推送应答。返回本帧处理完成（应答已推出）。
   * 未打开的频道照样应答错误（宿主在等应答，沉默会挂住）。
   */
  handle(address: string, payload: string): Promise<void> {
    const channel = this.channels.get(address);
    if (channel === undefined) {
      this.deps.sink.emit(address, { op: null, ok: false, error: { name: "Error", message: `频道未打开：${address}` } });
      return Promise.resolve();
    }
    const task = channel.queue.then(() => this.dispatchOne(channel, payload));
    channel.queue = task.catch(() => undefined);
    return task;
  }

  private async dispatchOne(channel: ChannelSession, payload: string): Promise<void> {
    let request: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isRecord(parsed) && typeof parsed.op === "string") request = parsed;
    } catch {
      request = undefined;
    }
    if (request === undefined) {
      this.reply(channel, null, undefined, { name: "Error", message: "不是合法的频道请求（缺 op 字段或非 JSON）" });
      return;
    }
    const { op, id, ...body } = request as { op: string; id?: unknown };
    try {
      const result = await this.dispatchOp(channel, op, body);
      this.replyOk(channel, op, id, result);
      const afterReply = channel.afterReply;
      channel.afterReply = undefined;
      if (afterReply !== undefined && !channel.closed) afterReply();
    } catch (error) {
      this.deps.log(`频道 ${channel.address} ${op} 失败：${errorMessage(error)}`);
      this.reply(channel, op, id, { name: error instanceof Error ? error.name : "Error", message: errorMessage(error) });
    }
  }

  private async dispatchOp(channel: ChannelSession, op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (op === "attach") return await this.attach(channel, body);
    const conversation = channel.conversation;
    const watch = channel.watch;
    if (conversation === undefined || watch === undefined) {
      throw new Error("频道尚未 attach：第一条请求必须是 attach");
    }
    // 子会话只读（契约 §5）：宿主不能向子会话输入或改其状态；detach/entries/agent/inbox 照常
    if (channel.child && CHILD_READ_ONLY_OPS.has(op)) {
      throw namedError("Forbidden", CHILD_SESSION_READ_ONLY);
    }
    switch (op) {
      case "detach":
        return await this.detach(channel);
      case "submit":
        return await this.submit(channel, conversation, body);
      case "submissionAbort":
        // 参数名 submissionId（契约 §5 已订正）：`id` 与请求相关 id 在同一对象上撞名
        return { result: await this.deps.harness.abortSubmission(requireId(body.submissionId, "submissionId") as unknown as SubmissionId, CONTEXT, conversation.id) };
      case "abort": {
        // 透传 durable 的 ConversationAbortOptions.background：缺省/Stop=false
        // （只停普通任务，后台作业存活）；`/quit` 传 true（跨 background 边界级联
        // 子会话/后台作业，并等所有 reached task 的 abort handler 收尾）。
        const background = body.background === true;
        return {
          ...(background
            ? await conversation.abort(CONTEXT, { background: true })
            : await conversation.abort(CONTEXT)),
        };
      }
      case "configure": {
        if (!isRecord(body.change)) throw new Error("change 必须是 AgentChange 对象");
        await conversation.configure(body.change as AgentChange, CONTEXT);
        return {};
      }
      case "compact": {
        const instructions = typeof body.instructions === "string" ? body.instructions : undefined;
        return { taskId: await conversation.compact(instructions, CONTEXT) };
      }
      case "reset": {
        const handoff = typeof body.handoff === "string" ? body.handoff : undefined;
        await conversation.reset(handoff, CONTEXT);
        return {};
      }
      case "fork":
        return await this.fork(conversation, body);
      case "rewind.list":
        return await this.rewindList(conversation, body);
      case "rewind.apply":
        return await this.rewindApply(conversation, body);
      case "entries": {
        const query = (isRecord(body.query) ? body.query : {}) as Omit<EntryQuery, "conversationId">;
        const limit = typeof body.limit === "number" && Number.isInteger(body.limit) && body.limit > 0 ? body.limit : 50;
        const cursor = body.cursor === undefined ? undefined : (body.cursor as Cursor);
        return { ...(await conversation.entries(query, limit, cursor, CONTEXT)) };
      }
      case "agent":
        return { ...(await conversation.agent(CONTEXT)) };
      case "inbox":
        return await this.inbox(conversation.id, body);
      case "ask.answer":
        return await this.answerAsk(conversation.id, body);
      case "todo": {
        // piano.todo 不是挂载视图文档（ConversationView.docs 只有 durable 五个内建），
        // 宿主读清单走这里；清单为空（从未写过/分叉空白）返回空数组
        const state = await this.deps.harness.snapshot(PianoTodoDoc, conversation.id, CONTEXT);
        return { items: todoItemsOf(state) };
      }
      case "economizer": {
        // 会话级 economizer 状态（loop guard notice / 最近 judge verdict）；repo 级状态与
        // restore/forget 走 /process 的 economizer.* op。
        const snap = await this.deps.harness.snapshot(EconomizerConvDoc, conversation.id, CONTEXT);
        const conv = normalizeConvState(snap, emptyConvState(0, false));
        return {
          notice: conv.loopguard.notice ?? null,
          judge: conv.loopguard.judge ?? null,
        };
      }
      case "setTitle": {
        const title = typeof body.title === "string" ? body.title : undefined;
        if (title === undefined) throw new Error("title 必须是字符串");
        await this.deps.harness.commit(async (tx) => {
          await writeTitle(tx, conversation.id, title);
        }, CONTEXT);
        // 摘要随应答回去：宿主刷新标题等不必再走一次 list
        return { summary: await this.summaryOf(conversation.id) };
      }
      default: {
        const error = new Error(`未知 op：${op}`);
        error.name = "UnknownOp";
        throw error;
      }
    }
  }

  // ── attach / detach ──────────────────────────────────────────────────────

  private async attach(channel: ChannelSession, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (channel.conversation !== undefined) throw new Error("频道已 attach：先 detach 才能换会话");
    const window = (isRecord(body.window) ? body.window : undefined) as ConversationWindow | undefined;
    // 会话寻址：conversationId（数值，既有行为）或宿主键 key（§5；未命中而有
    // cwd 则按该键建会话再附；两者皆无 → NotFound）。key + conversationId 同给：
    // 把宿主键绑到既有会话（fork 出的新会话进新 sheet、从列表重开历史），
    // 会话已有别的键 → Conflict
    let conversationId: ConversationId;
    if (typeof body.conversationId === "number") {
      conversationId = requireId(body.conversationId, "conversationId");
      if (typeof body.key === "string" && body.key !== "") await this.bindKey(conversationId, body.key);
    } else if (typeof body.key === "string" && body.key !== "") {
      conversationId = await this.resolveByKey(body.key, body);
    } else {
      throw namedError("NotFound", "attach 需要 conversationId 或 key（key 未命中时须带 cwd）");
    }
    const conversation = await this.deps.harness.conversation(conversationId, CONTEXT);
    if (conversation === undefined) throw namedError("NotFound", `conversation not found: ${conversationId}`);
    const watch = await conversation.watch(CONTEXT, window);
    channel.conversation = conversation;
    channel.watch = watch;
    const first = watch.value;
    // 摘要随应答（契约 §5）：piano.meta 不是挂载视图文档，标题/cwd/model 宿主
    // 从视图流里读不到——attach 直接给全量 summary（与 conversations.list 一致）；
    // 子会话标记同取自此（owner 不可变，频道期缓存一次）
    const summary = await this.summaryOf(conversation.id);
    channel.child = summary.child === true;
    // piano.ask 文档（老会话可能还没有：先物化初值再挂 watch）
    const askWatch = await this.ensureAskWatch(conversation.id);
    channel.askWatch = askWatch;
    // watch 延后到 attach 应答发出之后启动（dispatchOne 在 replyOk 后调用
    // afterReply）：否则 start() 的 drain 微任务可能抢在应答前推送新事件，随后
    // attach 应答里的 acquisition 旧快照又把宿主状态覆盖回去。
    channel.afterReply = () => {
      // 之后每次提交 → view 事件（根替换发整值，其余发 ops；契约 §6）
      watch.start(async (call) => {
        if (call.kind !== "value") {
          this.deps.log(`频道 ${channel.address} watch 失败：${errorMessage(call.error)}`);
          return;
        }
        if (isRootReplacement(call.ops)) {
          this.emit(channel, { event: "view", value: call.value });
        } else {
          this.emit(channel, { event: "view", ops: call.ops });
        }
      });
      // 待答提问文档变化 → ask 事件（与 attach 应答里的初始快照同源）
      askWatch.start(async (call) => {
        if (call.kind !== "value") {
          this.deps.log(`频道 ${channel.address} ask watch 失败：${errorMessage(call.error)}`);
          return;
        }
        this.emit(channel, { event: "ask", pending: pendingAskOf(call.value) });
      });
    };
    return {
      conversation: { ...first.conversation, ...(summary.key !== undefined ? { key: summary.key } : {}) },
      summary,
      view: first,
      ask: { pending: pendingAskOf(askWatch.value) },
    };
  }

  /** 一个会话的完整摘要（attach 应答 / setTitle 应答共用）。 */
  private async summaryOf(conversationId: ConversationId): Promise<ReturnType<typeof conversationSummary>> {
    return this.deps.harness.commit(async (tx) => {
      const record = await tx.conversation(conversationId);
      if (record === undefined) throw namedError("NotFound", `conversation not found: ${conversationId}`);
      return conversationSummary(tx, record);
    }, CONTEXT);
  }

  /**
   * 按宿主键寻址：命中即返回；未命中而有 cwd 则按该键新建（key 写创建提交）。
   * 新建未显式给 model/thinkingLevel 时应用用户默认（pi settings，契约 §5）。
   */
  private async resolveByKey(key: string, body: Record<string, unknown>): Promise<ConversationId> {
    await this.deps.keys.ensureBuilt();
    const known = this.deps.keys.idOf(key);
    if (known !== undefined) return known;
    const cwd = typeof body.cwd === "string" && body.cwd !== "" ? body.cwd : undefined;
    if (cwd === undefined) throw namedError("NotFound", `会话键不存在且未给 cwd：${key}`);
    const model = (isRecord(body.model) ? body.model : undefined) ?? this.deps.userDefaults.model;
    const thinkingLevel = this.deps.userDefaults.thinkingLevel;
    const created = await this.deps.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          ...(model !== undefined ? { model: model as { provider: string; modelId: string } } : {}),
          // thinkingLevel 档位合法性已由 pi-settings 的解析收口，这里只是 JSON 边界的类型过桥
          ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as ModelThinkingLevel } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
        },
        init: async (tx, conversationId: ConversationId) => {
          await writeKey(tx, conversationId, key);
        },
      },
      CONTEXT,
    );
    this.deps.keys.register(key, created.id);
    return created.id;
  }

  /**
   * 把宿主键绑到既有会话（attach 同给 key + conversationId）：会话尚无键则写入
   * piano.meta.key（此后重放同键即续上）；已有别的键、或键已被别的会话占用 → Conflict。
   */
  private async bindKey(conversationId: ConversationId, key: string): Promise<void> {
    await this.deps.keys.ensureBuilt();
    const known = this.deps.keys.idOf(key);
    if (known !== undefined && known !== conversationId) {
      throw namedError("Conflict", `会话键已被会话 ${known} 占用：${key}`);
    }
    const current = await this.deps.harness.commit(async (tx) => readKey(tx, conversationId), CONTEXT);
    if (current !== undefined && current !== key) {
      throw namedError("Conflict", `会话 ${conversationId} 已有键 ${current}`);
    }
    if (current === undefined) {
      await this.deps.harness.commit(
        async (tx) => {
          await writeKey(tx, conversationId, key);
          return undefined;
        },
        CONTEXT,
      );
    }
    this.deps.keys.register(key, conversationId);
  }

  private async detach(channel: ChannelSession): Promise<Record<string, unknown>> {
    const watch = channel.watch;
    const askWatch = channel.askWatch;
    channel.conversation = undefined;
    channel.watch = undefined;
    channel.askWatch = undefined;
    channel.afterReply = undefined;
    if (watch !== undefined) await watch.stop();
    if (askWatch !== undefined) await askWatch.stop();
    return {};
  }

  /** 取 piano.ask 文档 watch；老会话（本特性前创建）没有文档时先物化初值。 */
  private async ensureAskWatch(conversationId: ConversationId): Promise<DocumentWatch<PianoAskState>> {
    let watch = await this.deps.harness.watchDoc(PianoAskDoc, conversationId, CONTEXT);
    if (watch !== undefined) return watch;
    await this.deps.harness.commit(async (tx) => {
      await tx.doc(PianoAskDoc, conversationId);
    }, CONTEXT);
    watch = await this.deps.harness.watchDoc(PianoAskDoc, conversationId, CONTEXT);
    if (watch === undefined) throw new Error(`piano.ask 文档无法 watch：${conversationId}`);
    return watch;
  }

  /** 待答提问快照（给 ask.answer / submit supersede 用）。 */
  private async pendingAsk(conversationId: ConversationId): Promise<ReturnType<typeof pendingAskOf>> {
    const snap = await this.deps.harness.snapshot(PianoAskDoc, conversationId, CONTEXT);
    return pendingAskOf(snap);
  }

  /**
   * 一个 commit 内：投答案信号 + 清 pending（原子）。pending 已不匹配返回 false。
   * 信号先于文档写（tx.signal 的 ReadAfterWrite 语义）；文档读不影响。
   */
  private async deliverAskAnswer(
    conversationId: ConversationId,
    callId: string,
    response: AskResponse,
  ): Promise<boolean> {
    return await this.deps.harness.commit(async (tx) => {
      const doc = await tx.doc(PianoAskDoc, conversationId);
      const pending = pendingAskOf({ pending: doc.pending });
      if (pending === null || pending.callId !== callId) return false;
      const result = await tx.signal(
        pending.taskId as unknown as TaskId,
        AskAnswerSignal,
        askSignalKey(callId),
        response,
      );
      if (result === "invalid") return false;
      if (doc.pending?.callId === callId) doc.pending = null;
      return result === "delivered" || result === "duplicate";
    }, CONTEXT);
  }

  /** ask.answer：页面/宿主投递用户应答。幂等：没有匹配的待答项返回 delivered:false。 */
  private async answerAsk(conversationId: ConversationId, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const callId = typeof body.callId === "string" ? body.callId : "";
    if (callId === "") throw namedError("Error", "ask.answer 需要非空 callId");
    const response = parseAskResponse(body.response);
    if (response === null) throw namedError("Error", "response 不是合法的 AskResponse");
    const pending = await this.pendingAsk(conversationId);
    if (pending === null || pending.callId !== callId) return { delivered: false };
    if (response.action === "accept" && response.answers.length !== pending.questions.length) {
      throw namedError(
        "Error",
        `accept answers 长度（${response.answers.length}）与待答题数（${pending.questions.length}）不一致`,
      );
    }
    return { delivered: await this.deliverAskAnswer(conversationId, callId, response) };
  }

  /** 用户直接输入新消息：先把待答提问以 supersede 结算（工具回 ack+terminate，新输入接管）。 */
  private async supersedePendingAsk(conversationId: ConversationId): Promise<void> {
    const pending = await this.pendingAsk(conversationId);
    if (pending === null) return;
    await this.deliverAskAnswer(conversationId, pending.callId, { action: "supersede" });
  }

  // ── submit / fork / inbox ────────────────────────────────────────────────

  private async submit(channel: ChannelSession, conversation: Conversation, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const draft = body.submission;
    if (!isRecord(draft)) throw new Error("submission 必须是 SubmissionDraft 对象");
    const requestId =
      typeof body.requestId === "string" && body.requestId !== ""
        ? body.requestId
        : typeof draft.requestId === "string" && draft.requestId !== ""
          ? draft.requestId
          : undefined;
    const { images, rest } = splitImages(draft);
    let content: unknown = rest.content;
    if (images.length > 0) {
      if (draft.type !== "input") throw new Error("images 只对 type:input 的提交有意义");
      const blocks: (TextContent | ImageContent)[] = contentBlockList(content);
      const agent = await conversation.agent(CONTEXT);
      const model = agent.model !== undefined ? this.deps.models.getModel(agent.model.provider, agent.model.modelId) : undefined;
      const limits = imageLimits(model);
      for (const image of images) {
        const fitted = await fitImage(await loadImageBytes(image), imageMime(image), limits, this.deps.images);
        if (fitted.kind === "fitted") blocks.push(fitted.image);
        else this.deps.log(`图片被舍弃：${fitted.note}`);
      }
      content = blocks;
    }
    // JSON 契约边界：wire draft 按 SubmissionDraft 形状透传（union 判别交给 durable）
    const wireDraft = {
      ...rest,
      ...(content !== undefined ? { content } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    } as SubmissionDraft;
    // 用户发新消息 = 让待答提问让位（工具回 ack+terminate，这条输入接管下一轮）
    if (wireDraft.type === "input") await this.supersedePendingAsk(conversation.id);
    const admitted = await conversation.submit(wireDraft, CONTEXT);
    // 落定推送（契约 §6 settled）：宿主据此做未读与提示
    void admitted
      .wait(CONTEXT)
      .then((settled) => {
        this.emit(channel, {
          event: "settled",
          submissionId: admitted.id,
          status: settled.status,
          ...(settled.status === "unanswered" ? { reason: settled.reason } : {}),
        });
      })
      .catch((error: unknown) => this.deps.log(`submission ${admitted.id} wait 失败：${errorMessage(error)}`));
    return { submission: { id: admitted.id } };
  }

  /**
   * fork（契约 §5）：`options.reason`（"fork"|"retry"|"edit"，缺省 "fork"）随
   * piano.meta.forkOrigin 落库（graph 的 fork 边标签）；`options.then` 在 fork
   * 后立即向新会话提交（见 parseForkThen）：重试 = fork at 本轮 pi.user + continue；
   * 编辑重发 = fork at 本轮 pi.user（含）+ reset + send 新文本。then 抛错不回滚
   * 已提交的 fork——应答仍带 conversation，并附 `thenError` 供宿主提示。
   * 应答形状：`{ conversation: ConversationSummary, thenError?: string }`。
   */
  private async fork(conversation: Conversation, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const at = requireId(body.at, "at") as unknown as EntryId;
    const options = isRecord(body.options) ? body.options : {};
    const key = typeof options.key === "string" && options.key !== "" ? options.key : undefined;
    const reason = parseForkReason(options.reason);
    const then = parseForkThen(options.then);
    if (key !== undefined) {
      await this.deps.keys.ensureBuilt();
      if (this.deps.keys.has(key)) throw namedError("Conflict", `会话键已存在：${key}`);
    }
    const sourceId = conversation.id;
    const created = await conversation.fork(
      at,
      {
        ownership: { kind: "ownerless" },
        ...(isRecord(options.agent) ? { agent: options.agent as AgentChange } : {}),
        // fork 默认不带键（piano.meta fork:"initial" 起空白）；调用方给 key 才写。
        // forkOrigin 每次分叉都写（graph 需要每个 fork 边的 reason 标签）
        init: async (tx, conversationId: ConversationId) => {
          if (key !== undefined) await writeKey(tx, conversationId, key);
          await writeForkOrigin(tx, conversationId, { conversationId: sourceId, entryId: at, reason });
        },
      },
      CONTEXT,
    );
    if (key !== undefined) this.deps.keys.register(key, created.id);
    // then 提交在新会话上（受理级，不等收束）。提交失败不回滚已提交的 fork：
    // 新会话已存在，宿主照常开 sheet，thenError 让 UI 提示「已分叉，自动提交失败」
    let thenError: string | undefined;
    if (then !== undefined) {
      try {
        const forked = await this.deps.harness.conversation(created.id, CONTEXT);
        if (forked === undefined) throw new Error("forked conversation unavailable");
        if (then.type === "edit") {
          // 编辑重发：新会话的首条真实上下文是新文本，标题随之（否则缺省标题会取到
          // 分叉历史里被替换的旧输入）
          await this.deps.harness.commit(
            async (tx) => {
              await writeTitle(tx, created.id, truncateTitle(then.text));
            },
            CONTEXT,
          );
          await forked.reset(undefined, CONTEXT);
          await forked.submit({ type: "input", content: then.text }, CONTEXT);
        } else if (then.type === "send") {
          await forked.submit({ type: "input", content: then.text }, CONTEXT);
        } else {
          await forked.submit({ type: "continue" }, CONTEXT);
        }
      } catch (error) {
        thenError = error instanceof Error ? error.message : String(error);
      }
    }
    // 摘要在 then 之后构造：busy / newestEntryId 如实反映新会话（then 已受理）
    const summary = await this.deps.harness.commit(async (tx) => {
      const record = await tx.conversation(created.id);
      if (record === undefined) throw namedError("NotFound", `conversation not found: ${created.id}`);
      return conversationSummary(tx, record);
    }, CONTEXT);
    return thenError === undefined ? { conversation: summary } : { conversation: summary, thenError };
  }

  /** rewind.list（契约 §5/§12）：本轮 write/edit/ast_edit 改过的文件与前镜像实况。 */
  private async rewindList(conversation: Conversation, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const at = requireId(body.at, "at") as unknown as EntryId;
    const { stateRoot, cwd } = await this.rewindEnv(conversation);
    return { files: await rewindList(stateRoot, this.deps.harness, conversation.id, at, cwd) };
  }

  /** rewind.apply（契约 §5/§12）：把前镜像写回（force 越过轮后改动检查）。 */
  private async rewindApply(conversation: Conversation, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const at = requireId(body.at, "at") as unknown as EntryId;
    const paths = Array.isArray(body.paths) ? (body.paths as unknown[]).filter((p): p is string => typeof p === "string") : undefined;
    const force = body.force === true;
    const { stateRoot, cwd } = await this.rewindEnv(conversation);
    return { ...(await rewindApply(stateRoot, this.deps.harness, conversation.id, at, cwd, { paths, force })) };
  }

  /** rewind 双 op 的公共环境：状态根（rewind 扩展登记）与会话 cwd（无显式 cwd 回落进程 cwd，与钩子同口径）。 */
  private async rewindEnv(conversation: Conversation): Promise<{ stateRoot: string; cwd: string }> {
    const stateRoot = activeRewindStateRoot();
    if (stateRoot === undefined) throw new Error("rewind 未启用：harness 未安装 piano-rewind 扩展");
    const agent = await conversation.agent(CONTEXT);
    return { stateRoot, cwd: agent.cwd ?? process.cwd() };
  }

  /** 三类 inbox 编辑在一个 harness.commit 内按序应用（契约 §5，原子）。 */
  private async inbox(conversationId: ConversationId, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!Array.isArray(body.edits)) throw new Error("edits 必须是 InboxEdit[]");
    const edits = body.edits as InboxEdit[];
    await this.deps.harness.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, conversationId);
      for (const edit of edits) {
        if (!isRecord(edit)) continue;
        if (edit.op === "move") {
          const index = inbox.items.findIndex((item) => item.id === edit.id);
          if (index < 0) continue;
          const [item] = inbox.items.splice(index, 1);
          if (item === undefined) continue;
          const before = typeof edit.beforeId === "number" ? inbox.items.findIndex((candidate) => candidate.id === edit.beforeId) : -1;
          if (before >= 0) inbox.items.splice(before, 0, item);
          else inbox.items.push(item);
        } else if (edit.op === "setMode") {
          const item = inbox.items.find((candidate) => candidate.id === edit.id);
          if (item === undefined) continue;
          if (item.mode === "write") continue; // write 条目没有 steer/followUp 语义
          if (edit.mode === "steer" || edit.mode === "followUp") item.mode = edit.mode;
        } else if (edit.op === "remove") {
          const index = inbox.items.findIndex((candidate) => candidate.id === edit.id);
          if (index < 0) continue;
          inbox.items.splice(index, 1);
          // 撤回 = 公共撤回（abort）同一口径：unanswered + reason "aborted"
          tx.settleSubmission(edit.id as SubmissionId, { status: "unanswered", reason: "aborted" });
        }
      }
    }, CONTEXT);
    return {};
  }

  // ── 出站 ─────────────────────────────────────────────────────────────────

  /** 频道帧出口：已关闭的频道静默丢弃（见 close）。 */
  private emit(channel: ChannelSession, frame: Record<string, unknown>): void {
    if (channel.closed) return;
    this.deps.sink.emit(channel.address, frame);
  }

  private replyOk(channel: ChannelSession, op: string, id: unknown, result: Record<string, unknown>): void {
    this.emit(channel, { op, ...(id !== undefined ? { id } : {}), ok: true, ...result });
  }

  private reply(channel: ChannelSession, op: string | null, id: unknown, error: { name: string; message: string }): void {
    this.emit(channel, { op, ...(id !== undefined ? { id } : {}), ok: false, error });
  }
}

/** fork 的合法 reason（契约 §5）；缺省 "fork"。 */
const FORK_REASONS = new Set(["fork", "retry", "edit"]);

/** 解析 fork options.reason：缺席 → "fork"；非法值报错（写库前拦住）。 */
function parseForkReason(value: unknown): "fork" | "retry" | "edit" {
  if (value === undefined) return "fork";
  if (typeof value === "string" && FORK_REASONS.has(value)) return value as "fork" | "retry" | "edit";
  throw new Error(`fork reason 必须是 "fork" | "retry" | "edit"，收到：${String(value)}`);
}

/** fork 的 then 动作：continue（重试）/ send（fork 后直接发）/ edit（编辑重发）。 */
type ForkThen =
  | { readonly type: "continue" }
  | { readonly type: "send"; readonly text: string }
  | { readonly type: "edit"; readonly text: string };

/**
 * 解析 options.then。`edit` 是编辑重发的几何：fork at 目标 user 条目（durable 的
 * at 必须是真实条目，第一轮之前没有条目可用），sidecar 在新会话上先 reset（活动
 * 上下文切到空白）再 send——模型看到的正是「system + 新文本」，与「丢弃该轮之后
 * 重说」一致；原输入与 pi.reset 留在条目历史里（转录如实可见）。
 */
function parseForkThen(value: unknown): ForkThen | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("fork then 必须是 { type: \"continue\" | \"send\" | \"edit\", text }");
  if (value.type === "continue") return { type: "continue" };
  if (value.type === "send" || value.type === "edit") {
    if (typeof value.text !== "string" || value.text === "") throw new Error(`fork then ${value.type} 需要非空 text`);
    return { type: value.type, text: value.text };
  }
  throw new Error(`fork then.type 必须是 "continue" | "send" | "edit"，收到：${String(value.type)}`);
}

/** wire draft 拆出 images（契约 §5：images 不是 SubmissionDraft 的字段）。 */
function splitImages(draft: Record<string, unknown>): { images: ImageInput[]; rest: Record<string, unknown> } {
  const { images, ...rest } = draft;
  return { images: Array.isArray(images) ? (images as ImageInput[]) : [], rest };
}

/** content 归一成内容块数组：字符串 → [{type:"text",text}]；数组 → 拷贝。 */
function contentBlockList(content: unknown): (TextContent | ImageContent)[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return [...content] as (TextContent | ImageContent)[];
  throw new Error("带 images 的提交 content 必须是字符串或内容块数组");
}
