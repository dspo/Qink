/**
 * loadout 明细的视图开合态：装载块整块的 blockOpenOverrides（每会话一条）、
 * 目录级 collapsedRows（每会话每面每节点）与分区级 sectionOpenStates（每会话
 * 每分区，警告段共用这一仓），连同读/写函数一起放在 store（状态与
 * read-modify-write 同址，组件只负责画）。
 *
 * 纯 UI、不持久化，但按 pi 会话 id 建键活在模块级——List 的 header 会被窗口化，
 * 状态不能放行里。生命周期归 store：unbind / resetStore 一并清（resetStore 先走
 * unbind，所以生产侧的「桥拆掉」与单测夹具同一条道）。生产页面重载本来就丢
 * 模块态，这里的清仓价值在两点：同一 sessionId 换桥重开回到默认口径（编辑态
 * 全展开、定稿态全折叠），以及不让这张表在页面存活期内无限长。
 *
 * editable true→false 的清仓（定稿一刻回到全折叠）同样属 store 事实，落在
 * store/loadout 的 patchLoadout（评审 M2）：投影怎么变是 store 的事，挂在可能
 * 被窗口化卸载的横幅组件上会漏掉卸载期间到达的定稿应答。
 */
import { signal } from "@preact/signals-core";

/**
 * 目录级折叠位：key = `${sessionId}|${face}|${nodeId}`，值是对默认（根展开
 * 一级）的覆写——true=收起，false=展开。
 */
export const collapsedRows = signal<Record<string, boolean>>({});

/** 分区级开合位：每会话一张 { faceId | "warnings": open }，缺席随 editable 推导 */
export const sectionOpenStates = signal<Record<string, Record<string, boolean>>>({});

/**
 * 装载块整块的开合覆写（装载块是对话开头的一块内容，见 session/loadout/
 * loadout-block.tsx）：每会话一条，缺席随 editable——编辑态（首条消息前）缺省
 * 展开，让人看得到、改得动；定稿态缺省收起成一行摘要。
 */
export const blockOpenOverrides = signal<Record<string, boolean>>({});

/** 装载块的生效开合：显式选择优先，缺省随 editable */
export function blockOpen(sessionId: string, editable: boolean): boolean {
  return blockOpenOverrides.value[sessionId] ?? editable;
}

/** 落装载块的显式开合（调用方按「生效状态」决定要不要翻） */
export function setBlockOpen(sessionId: string, open: boolean): void {
  blockOpenOverrides.value = { ...blockOpenOverrides.value, [sessionId]: open };
}

/** 翻转装载块开合：对生效状态取反 */
export function toggleBlockOpen(sessionId: string, editable: boolean): void {
  setBlockOpen(sessionId, !blockOpen(sessionId, editable));
}

/** 分区的生效开合：显式记录优先，缺省随 editable */
export function sectionOpen(sessionId: string, sectionKey: string, editable: boolean): boolean {
  return sectionOpenStates.value[sessionId]?.[sectionKey] ?? editable;
}

/** 翻转分区开合：对「生效状态」取反落显式记录（对 undefined 取反会原地踏步，同 banner 的 toggle 教训） */
export function toggleSection(sessionId: string, sectionKey: string, editable: boolean): void {
  const current = sectionOpen(sessionId, sectionKey, editable);
  const forSession = { ...(sectionOpenStates.value[sessionId] ?? {}), [sectionKey]: !current };
  sectionOpenStates.value = { ...sectionOpenStates.value, [sessionId]: forSession };
}

/** 目录行的折叠键 */
function rowKey(sessionId: string, face: string, nodeId: string): string {
  return `${sessionId}|${face}|${nodeId}`;
}

/**
 * 目录行（分组行与 server 行）的生效折叠：显式覆写优先，缺省由调用方给
 * （装载块的分组行缺省全展开，调用方传 false——默认口径是视图层的结构知识，
 * 不搬进 store）。
 */
export function rowCollapsed(sessionId: string, face: string, nodeId: string, defaultCollapsed: boolean): boolean {
  return collapsedRows.value[rowKey(sessionId, face, nodeId)] ?? defaultCollapsed;
}

/** 翻转目录行折叠：同样对「生效状态」取反后落显式记录 */
export function toggleRowCollapsed(sessionId: string, face: string, nodeId: string, defaultCollapsed: boolean): void {
  const key = rowKey(sessionId, face, nodeId);
  const current = collapsedRows.value[key] ?? defaultCollapsed;
  collapsedRows.value = { ...collapsedRows.value, [key]: !current };
}

/**
 * 清一个会话的整块与分区开合记录（定稿转换 editable true→false 时调）：定稿
 * 一刻回到缺省口径——整块收起成一行摘要、六面全折叠。编辑态里用户拨过的
 * 开合是「首条消息前调整装载」这件事的一部分，事毕即弃。
 */
export function clearSectionStates(sessionId: string): void {
  const nextSections = { ...sectionOpenStates.value };
  delete nextSections[sessionId];
  sectionOpenStates.value = nextSections;
  const nextBlocks = { ...blockOpenOverrides.value };
  delete nextBlocks[sessionId];
  blockOpenOverrides.value = nextBlocks;
}

/** 清全部视图开合态（unbind / resetStore 调：桥拆掉即回到默认口径） */
export function resetLoadoutViewState(): void {
  collapsedRows.value = {};
  sectionOpenStates.value = {};
  blockOpenOverrides.value = {};
}
