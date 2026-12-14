/**
 * 窗口重新获得焦点时，输入框要不要拿回焦点。
 *
 * 从别的应用或系统浮层切回本应用时，页面上别处的焦点若来自鼠标点击（展开过的
 * 工具行、按过的按钮），或者根本没有落点，随后的打字与粘贴应当进输入框。系统
 * 剪贴板历史（macOS Spotlight 的剪贴板面板等）就是这样送内容的：重新激活应用
 * 后紧跟一次 ⌘V，不会等人先点输入框。
 *
 * 两类落点不动：别的文本输入处（提问卡的输入行、菜单里的搜索框），以及键盘
 * 导航落下的焦点——Tab 走到一半切走再切回来，落点应当还在。键盘与鼠标的区分
 * 靠记录最近一次交互的输入方式（:focus-visible 在测试用的 DOM 环境里判定与
 * 浏览器不一致，不靠它）。
 */

/** 焦点落点是不是文本输入处：输入框、文本域、下拉、可编辑区 */
export function isTextEntry(element: Element): boolean {
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  if (!(element instanceof HTMLInputElement)) return false;
  return !["button", "checkbox", "radio", "file", "range", "color", "submit", "reset"].includes(element.type);
}

export function shouldReturnFocusToComposer(probe: {
  activeElement: Element | null;
  /** 最近一次交互是不是键盘（焦点由键盘导航落下的） */
  keyboardInteraction: boolean;
}): boolean {
  const active = probe.activeElement;
  // 没有落点，或落回文档体
  if (!active || active === active.ownerDocument.body) return true;
  if (isTextEntry(active)) return false;
  return !probe.keyboardInteraction;
}

let keyboardInteraction = false;
let tracking = false;

/**
 * 开始记录最近一次交互的输入方式：按键算键盘，指针按下算鼠标。装一次即可
 * （监听挂在文档上，不随组件卸载）。
 */
export function trackInteractionModality(): void {
  if (tracking) return;
  tracking = true;
  document.addEventListener("keydown", () => {
    keyboardInteraction = true;
  }, true);
  document.addEventListener("pointerdown", () => {
    keyboardInteraction = false;
  }, true);
}

/** 最近一次交互是不是键盘 */
export function lastInteractionWasKeyboard(): boolean {
  return keyboardInteraction;
}

/** 测试复位 */
export function resetInteractionModality(): void {
  keyboardInteraction = false;
}
