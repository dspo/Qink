/**
 * 浮层宽度的统一口径（设计规格 §4 的组件契约）：不定宽。宽度由内容决定
 * （max-content）——短菜单就窄，长条目才宽；下限随触发器：至少 8rem，触发器
 * 更宽就跟触发器，但最多跟到 16rem（整行宽的触发器不把浮层也撑成整行）；
 * 上限是 20rem 与 Base UI Positioner 给的可用宽度（--available-width）里较小
 * 的那个——窄 sheet 里贴边也不溢出，放不下的内容由浮层内部的截断兜住。
 * Popover / DropdownMenu / ContextMenu 共用这一条，调用处不要再写死宽度。
 *
 * Select 不走这条：它的弹层照触发器等宽（选中型控件的惯例——选中项与触发器
 * 文字对齐），只补可用宽度上限。
 *
 * --anchor-width / --available-width 由 Positioner 挂在浮层的祖先上；不在
 * Positioner 里直接用组件时给兜底值，整条声明不至于失效。
 */
export const POPUP_WIDTH =
  "w-max min-w-[max(8rem,min(var(--anchor-width,0px),16rem))] max-w-[min(20rem,var(--available-width,20rem))]"
