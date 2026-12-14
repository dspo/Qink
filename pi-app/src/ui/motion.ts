/**
 * prefers-reduced-motion 的唯一信号（pi-app 自有）。JS 驱动的动画——计划节的
 * ticker / spinner / 呼吸、装载页的精灵与转轮帧、提问卡跳转的 smooth 滚动、导航
 * rail 的跳转——都读它；类驱动的过渡与动画走 Tailwind 的 motion-reduce: 变体，
 * 不经这里。
 *
 * 信号导出即测试缝：happy-dom 的 matchMedia 返回一次性对象，change 监听不可达，
 * 测试直接写 .value（照 i18n setLocale 的先例）。系统偏好中途变了，监听把信号
 * 翻过来，订阅它的组件跟着重渲染。
 */
import { signal } from "@preact/signals-core";

export const reducedMotion = signal(
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
);
if (typeof matchMedia === "function") {
  const media = matchMedia("(prefers-reduced-motion: reduce)");
  media.addEventListener("change", () => (reducedMotion.value = media.matches));
}
