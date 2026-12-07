/**
 * loadout 明细的视图开合态：目录级 collapsedRows（每会话每面每节点）与分区级
 * sectionOpenStates（每会话每分区，横幅明细的警告段共用这一仓），连同读/写
 * 函数一起放在 store（状态与 read-modify-write 同址，组件只负责画）。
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
 * 目录行的生效折叠：显式覆写优先，缺省由调用方给（根展开一级，更深收起——
 * 默认口径是视图层的结构知识，不搬进 store）。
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

/** 清一个会话的全部分区开合记录（定稿转换 editable true→false 时调） */
export function clearSectionStates(sessionId: string): void {
  if (!(sessionId in sectionOpenStates.value)) return;
  const next = { ...sectionOpenStates.value };
  delete next[sessionId];
  sectionOpenStates.value = next;
}

/** 清全部视图开合态（unbind / resetStore 调：桥拆掉即回到默认口径） */
export function resetLoadoutViewState(): void {
  collapsedRows.value = {};
  sectionOpenStates.value = {};
}
