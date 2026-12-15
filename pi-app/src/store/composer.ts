/**
 * Composer 的会话级状态（docs/composer-dock.md §5，c2 全量）：草稿、附件、
 * 图片提示、降采样在途、排队的发送、停靠节开合——全部 per-session，与
 * stagingFor 同构。此前草稿/附件是组件私有（无会话身份），暂存却在 store，
 * 同一条发送流水线一半有身份一半没有；且 draft 的 signal+editor 双写靠人
 * 记得三处（预填/取走/编辑移回）。归 store 后双写由同步协议保证。
 *
 * **独立信号根**（规格 1）：绝不落 views——patchView 换 views.value 身份，
 * 草稿落 views 则每次按键失效整棵对话树（composer.test 的 usage-patch 不变量）。
 *
 * CM6 是草稿的 view 而非真源：doc→store 投影经 onDraftChange（同值不写回）；
 * store→doc 经 session/composer/composer.tsx 的同步 effect（setText 写前比对防回环，IME composing
 * 期间延后到 compositionend——规格 2/3）。程序化写入进 CM6 历史（规格 4），
 * ⌘Z 经 doc→store 投影保持一致。
 *
 * 本模块不 import sessions.ts（sessions 反向 import 本模块做入列回执，
 * 单向依赖）：模型能力门控由调用方以 opts.acceptsImages 传入。
 */
import { signal } from "@preact/signals-react";
import type { RpcImageContent } from "@steer/pi-contracts";
import { K, t } from "../ui/i18n";
import {
  MAX_ATTACHMENTS,
  beginAttachment,
  prepareImageAttachment,
  removeAttachmentEntry,
  retryAttachment,
  settleAttachment,
  toRpcImagesFromEntries,
  type AttachmentEntry,
  type PreparedResult,
} from "../session/attachments";

/** 提交回车携带的修饰键：mod 已按平台归一（mac＝metaKey，其余＝ctrlKey）。
 * 定义住 store 侧（领域状态），ui/input 反向引类型——store 不依赖 UI 基元。 */
export interface SubmitModifiers {
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

/** 停靠节开合的单值表达：单值即风琴不变量（不可能两节同开）。
 * 1207 issue_3：plan bar × subagents bar 合并为按 Agent 分组的一节，统一用
 * "plan" 键；"subagents" 节键随之退役。"subagent-results" 是子代理结果
 * 暂存节（待引导只读卡，bars/subagent-results）。"queue" 也已退役（W6
 * staging）：暂存逐行堆放、恒可见，不再是折叠节，开合与它无关。 */
export type OpenSection = "plan" | "subagent-results" | null;

/** 计划节里开着的那个内联编辑器（至多一个，单值即互斥）：某个 agent 头行下
 *  「追加待办」（group = 组键：主 "main" 或 runId），或节头的「委派」面板。 */
export type PlanInline = { kind: "add"; group: string } | { kind: "dispatch" };

export interface ComposerState {
  draft: string;
  attachments: AttachmentEntry[];
  /** 安静的图片提示（模型不收/超过张数），4 秒自散 */
  notice: string;
  /** 降采样在途张数：非 0 时发送位禁用 */
  intakeBusy: number;
  /** 在途期间按下的发送：图全部落地后自动补发（不丢图、不丢话） */
  pendingSubmit: { modifiers?: SubmitModifiers } | null;
  openSection: OpenSection;
  /** 聚焦请求计数：编辑移回/预填等 store 侧动作经它通知 input 聚焦编辑器 */
  focusSeq: number;
  /** 计划节的内联编辑器：哪个开着（纯 UI 态，随桥撤下）与各自的草稿。草稿住
   *  store 而非节组件——极矮视口 bar 区退场（组件卸载）时正在输入的文字不丢，
   *  与草稿/附件同生命周期 */
  planInline: PlanInline | null;
  /** 「追加待办」草稿，按组键各一份 */
  planAddDrafts: Record<string, string>;
  dispatchAgent: string;
  dispatchTask: string;
  /** 本次委派的模型 / 思考档位：没选（空串）或面板的「默认」项 = 不覆盖（随代理
   *  定义与本对话配置） */
  dispatchModel: string;
  dispatchThinking: string;
}

const BLANK: ComposerState = {
  draft: "",
  attachments: [],
  notice: "",
  intakeBusy: 0,
  pendingSubmit: null,
  openSection: null,
  focusSeq: 0,
  planInline: null,
  planAddDrafts: {},
  dispatchAgent: "",
  dispatchTask: "",
  dispatchModel: "",
  dispatchThinking: "",
};

export const composers = signal<Record<string, ComposerState>>({});

/** 一个会话的 composer 状态；没有则给空态（不写回，读侧免判空） */
export function composerFor(id: string | null | undefined): ComposerState {
  return (id ? composers.value[id] : undefined) ?? BLANK;
}

function patchComposer(id: string, patch: Partial<ComposerState>): void {
  composers.value = { ...composers.value, [id]: { ...composerFor(id), ...patch } };
}

export function resetComposers(): void {
  composers.value = {};
  attachmentSeq = 0;
  for (const timer of noticeTimers.values()) clearTimeout(timer);
  noticeTimers.clear();
}

/** 草稿写入（doc→store 投影与外部写共用）：同值不写回，免按键风暴 */
export function setComposerDraft(id: string, text: string): void {
  if (composerFor(id).draft === text) return;
  patchComposer(id, { draft: text });
}

/** 风琴开合：单值替换，开一个自然关其他（只服务可折叠的计划/结果节） */
export function setOpenSection(id: string, section: OpenSection): void {
  if (composerFor(id).openSection === section) return;
  patchComposer(id, { openSection: section });
}

/** 图片提示：4 秒自散（计时器按会话，重挂不复活过期提示） */
const noticeTimers = new Map<string, ReturnType<typeof setTimeout>>();
export function setComposerNotice(id: string, text: string): void {
  patchComposer(id, { notice: text });
  const existing = noticeTimers.get(id);
  if (existing) clearTimeout(existing);
  if (!text) {
    noticeTimers.delete(id);
    return;
  }
  noticeTimers.set(
    id,
    setTimeout(() => {
      noticeTimers.delete(id);
      patchComposer(id, { notice: "" });
    }, 4_000),
  );
}

let attachmentSeq = 0;

/**
 * 暂存编辑移回（store→store，原 onEdit ref 链的替代）：文本追加（有草稿则
 * 空两行接在后）、图片回挂就绪附件、请求聚焦。图片已是归一化 base64，
 * 直接成就绪 chip（尺寸事实缺失不影响渲染与再发）。
 */
export function appendComposerDraft(id: string, text: string, images: RpcImageContent[]): void {
  const current = composerFor(id);
  const draft = current.draft.trim() ? `${current.draft}\n\n${text}` : text;
  const restored: AttachmentEntry[] = images.map((image) => {
    attachmentSeq += 1;
    const attachmentId = `image:${attachmentSeq}`;
    return {
      id: attachmentId,
      status: "ready",
      file: new File([], attachmentId),
      // 尺寸事实缺失（width/height 0、byteLength 是 base64 字符数不是字节）：
      // 恢复条目只供渲染与再发（imageDataUri 只用 mimeType+data），勿喂 planImage
      image: { id: attachmentId, mimeType: image.mimeType, data: image.data, byteLength: image.data.length, width: 0, height: 0 },
    };
  });
  patchComposer(id, {
    draft,
    attachments: images.length > 0 ? [...current.attachments, ...restored] : current.attachments,
    focusSeq: current.focusSeq + 1,
  });
}

/** 页面状态（store/page-state.ts）恢复的一份 composer 未完成输入：只收可序列化
 * 的部分——草稿、就绪附件、节草稿、派发草稿 */
export interface RestoredComposerState {
  draft?: string;
  attachments?: Array<{ id: string; image: { mimeType: string; data: string } }>;
  planAddDrafts?: Record<string, string>;
  dispatch?: { agent?: string; task?: string; model?: string; thinking?: string };
}

/**
 * 从页面状态恢复 composer（页面被卸载后重载的启动路径）：草稿写回、就绪附件
 * 重建成就绪 chip（File 是空壳：只供渲染与再发，imageDataUri 只用 mimeType+data）、
 * 节草稿与派发草稿还原。失败/占位的附件不跨重载（手头没有那份 File 了）。
 */
export function restoreComposerState(id: string, restored: RestoredComposerState): void {
  const patch: Partial<ComposerState> = {};
  if (typeof restored.draft === "string" && restored.draft.length > 0) patch.draft = restored.draft;
  if (Array.isArray(restored.attachments) && restored.attachments.length > 0) {
    const entries: AttachmentEntry[] = [];
    for (const item of restored.attachments) {
      const entryId = typeof item?.id === "string" ? item.id : "";
      const image = item?.image;
      if (!entryId || !image || typeof image.data !== "string" || typeof image.mimeType !== "string") continue;
      // 序号接上：之后新加的附件 id 不能撞恢复出来的这些
      const seq = Number.parseInt(entryId.split(":").pop() ?? "", 10);
      if (Number.isFinite(seq) && seq > attachmentSeq) attachmentSeq = seq;
      entries.push({
        id: entryId,
        status: "ready",
        file: new File([], entryId),
        image: { id: entryId, mimeType: image.mimeType, data: image.data, byteLength: image.data.length, width: 0, height: 0 },
      });
    }
    if (entries.length > 0) patch.attachments = entries;
  }
  if (restored.planAddDrafts && Object.keys(restored.planAddDrafts).length > 0) {
    patch.planAddDrafts = { ...restored.planAddDrafts };
  }
  if (restored.dispatch) {
    const d = restored.dispatch;
    if (typeof d.agent === "string") patch.dispatchAgent = d.agent;
    if (typeof d.task === "string") patch.dispatchTask = d.task;
    if (typeof d.model === "string") patch.dispatchModel = d.model;
    if (typeof d.thinking === "string") patch.dispatchThinking = d.thinking;
  }
  if (Object.keys(patch).length > 0) patchComposer(id, patch);
}

/** 取走草稿与就绪附件（失败的留下可重试）；编辑器清空由 input 的同步协议落 */
export function takeComposerPayload(id: string): { text: string; images: RpcImageContent[] } {
  const current = composerFor(id);
  const text = current.draft;
  const images = toRpcImagesFromEntries(current.attachments);
  patchComposer(id, {
    draft: "",
    attachments: images.length > 0 ? current.attachments.filter((entry) => entry.status === "failed") : current.attachments,
  });
  return { text, images };
}

export function removeComposerAttachment(id: string, attachmentId: string): void {
  patchComposer(id, { attachments: removeAttachmentEntry(composerFor(id).attachments, attachmentId) });
}

export function setComposerPendingSubmit(id: string, modifiers?: SubmitModifiers): void {
  patchComposer(id, { pendingSubmit: { modifiers } });
}

/** 计划节内联编辑器的开合（单值：开一个自然关另一个；同值不写回） */
export function setPlanInline(id: string, inline: PlanInline | null): void {
  // 同值不写回：两个字面量键序固定，序列化比对即可（union 上没有公共的 group 可取）
  if (JSON.stringify(composerFor(id).planInline) === JSON.stringify(inline)) return;
  patchComposer(id, { planInline: inline });
}

/** 「追加待办」草稿（按组键；节组件卸载不丢） */
export function setPlanAddDraft(id: string, group: string, text: string): void {
  if (composerFor(id).planAddDrafts[group] === text) return;
  patchComposer(id, { planAddDrafts: { ...composerFor(id).planAddDrafts, [group]: text } });
}

/** 委派面板的草稿（agent / task / model / thinking） */
export function setComposerDispatchDraft(
  id: string,
  patch: { agent?: string; task?: string; model?: string; thinking?: string },
): void {
  const next: Partial<ComposerState> = {};
  if (patch.agent !== undefined) next.dispatchAgent = patch.agent;
  if (patch.task !== undefined) next.dispatchTask = patch.task;
  if (patch.model !== undefined) next.dispatchModel = patch.model;
  if (patch.thinking !== undefined) next.dispatchThinking = patch.thinking;
  patchComposer(id, next);
}

/** 桥断开时撤纯 UI 态（开合/排队发送）；草稿/附件/节草稿有意保留——
 * 跨重载存活是好事（与 staging「随桥撤下」的语义不同：队列是投递承诺，
 * 草稿是用户未完成的输入）。见 unbind 的调用点。 */
export function unbindComposerUi(id: string): void {
  patchComposer(id, { openSection: null, pendingSubmit: null, planInline: null });
}

export function clearComposerPendingSubmit(id: string): void {
  if (composerFor(id).pendingSubmit === null) return;
  patchComposer(id, { pendingSubmit: null });
}

type Prepare = (blob: Blob) => Promise<PreparedResult>;

/** 一张图落地：成功换就绪缩略图，失败换带重试的 chip（File 留着） */
async function runPrepare(id: string, attachmentId: string, file: File, prepare: Prepare): Promise<void> {
  let result: PreparedResult;
  try {
    result = await prepare(file);
  } catch {
    result = { ok: false, reason: "unreadable" };
  }
  patchComposer(id, { attachments: settleAttachment(composerFor(id).attachments, attachmentId, result, file) });
}

/** intake 收尾：在途归零。排队的发送由 input 的 effect 消费（submit 住 input） */
function finishIntake(id: string): void {
  patchComposer(id, { intakeBusy: Math.max(0, composerFor(id).intakeBusy - 1) });
}

/**
 * 粘贴/拖拽进来的文件（原 intakeRef 链的替代）：先验模型能力（调用方传入），
 * 再逐张走降采样管线。每张图在管线开始时就挂占位——在途可见、落地可见、
 * 失败也可见（带重试/移除）。
 */
export async function addComposerFiles(
  id: string,
  files: File[],
  opts: { acceptsImages: boolean; prepare?: Prepare },
): Promise<void> {
  if (files.length === 0) return;
  if (!opts.acceptsImages) {
    setComposerNotice(id, t(K.session.imageUnsupported));
    return;
  }
  const prepare = opts.prepare ?? prepareImageAttachment;
  const accepted: Array<{ id: string; file: File }> = [];
  let list = composerFor(id).attachments;
  let full = false;
  for (const file of files) {
    attachmentSeq += 1;
    const attachmentId = `image:${attachmentSeq}`;
    const next = beginAttachment(list, attachmentId, file);
    list = next.list;
    if (next.rejected) {
      full = true;
      continue;
    }
    accepted.push({ id: attachmentId, file });
  }
  patchComposer(id, { attachments: list });
  if (full) setComposerNotice(id, t(K.session.imageLimit, { count: MAX_ATTACHMENTS }));
  if (accepted.length === 0) return;
  patchComposer(id, { intakeBusy: composerFor(id).intakeBusy + 1 });
  try {
    for (const item of accepted) await runPrepare(id, item.id, item.file, prepare);
  } finally {
    finishIntake(id);
  }
}

/** 失败 chip 的重试：回到占位，同一份 File 再走一遍管线 */
export async function retryComposerAttachment(id: string, attachmentId: string, prepare?: Prepare): Promise<void> {
  const entry = composerFor(id).attachments.find((candidate) => candidate.id === attachmentId);
  if (!entry || entry.status !== "failed") return;
  patchComposer(id, { attachments: retryAttachment(composerFor(id).attachments, attachmentId), intakeBusy: composerFor(id).intakeBusy + 1 });
  try {
    await runPrepare(id, attachmentId, entry.file, prepare ?? prepareImageAttachment);
  } finally {
    finishIntake(id);
  }
}

