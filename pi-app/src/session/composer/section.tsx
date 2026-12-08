/**
 * 统一折叠节外壳（docs/composer-dock.md §4 的节语法，一处持有）：
 * 摘要行（caret + 图标 slot + 标题 slot + 右侧动作 slot，整行 role=button 开合）
 * + 展开体（border-t，体帽 240 内滚）+ 可选底栏（border-t）。
 * 排队消息的形态推广到计划与子代理——三节同构，表面统一 bg-card +
 * --radius-card（首次启用该 token；raised 归浮起层，不再作节外壳）。
 *
 * 不变量：节组件不写 maxWidth/alignSelf——列宽归 dock（COMPOSER_COLUMN
 * 单一真源）。体帽由 dock 按视口预算自适应下发（bodyMax，缺省 240）。
 * 滚动条不出现是全局既有行为（theme.css 的 scrollbar-width:none），
 * 这里不加任何 scrollbar 样式。
 */
import type { ReactNode } from "react";
import { useState } from "react";
import { If, View } from "../../ui/nsh";
import { Glyph, motionStyle, reduceMotion } from "../../ui/glyphs";
import { token } from "../../ui/tokens";
import { ScrollFade, useScrollMore } from "../../ui/scroll-more";

export function Section(props: {
  /** 根外壳的 testID（如 session-staging）；摘要行自己另有 testID */
  testID?: string;
  summaryTestID: string;
  summaryLabel?: string;
  open: boolean;
  onToggle: () => void;
  /** caret 之后的图标 slot（spinner/branch 等），自带 flex:none 语义 */
  icon?: ReactNode;
  /** 标题 slot：11px muted、关键值可加粗；flex-1 截断由消费方的标题元素自持 */
  title: ReactNode;
  /** 摘要右侧动作 slot（徽标/清空等）：点击会冒泡到摘要行，与队列现状一致 */
  actions?: ReactNode;
  /** 展开体内容（open 时才挂载；If 急切求值，消费方须防御读） */
  body?: ReactNode;
  /** 可选底栏（添加/派发形），open 时才挂载 */
  footer?: ReactNode;
  /** 体帽（px）：dock 按视口预算自适应下发；缺省 240（队列现值） */
  bodyMax?: number;
}) {
  // 展开体的滚动节点：callback ref 收进 state，useScrollMore 的监听跟着 DOM 走
  const [bodyNode, setBodyNode] = useState<HTMLDivElement | null>(null);
  const more = useScrollMore(bodyNode);
  const bodyMax = props.bodyMax ?? 240;
  return (
    <View
      testID={props.testID}
      class="overflow-hidden rounded-[var(--radius-card)] border border-line bg-card"
      style={{ width: "100%" }}
    >
      <View
        role="button"
        testID={props.summaryTestID}
        accessibilityLabel={props.summaryLabel}
        accessibilityState={{ expanded: props.open }}
        class="flex-row items-center gap-1.5 px-2.5 py-1.5 hover:bg-hover active:opacity-70"
        style={{ ...motionStyle("fast") }}
        onPress={props.onToggle}
      >
        {/* caret 展开旋转 90°；reduceMotion 时 motionStyle 为空、无过渡 */}
        <View style={{ transform: props.open ? "rotate(90deg)" : "none", flex: "none", ...motionStyle("fast") }}>
          <Glyph name="caret-right" size={9} tint={token("faint")} />
        </View>
        {props.icon}
        {props.title}
        {props.actions}
      </View>
      <If when={props.open}>
        {/* 展开体：体帽内滚，滚动条不画（全局），截断方向渐隐提示（菜单同款）；
            淡入动效尊重 reduceMotion */}
        <div
          ref={setBodyNode}
          data-scroll-more={more}
          className="flex-col border-t border-line"
          style={{
            maxHeight: bodyMax,
            overflowY: "auto",
            animation: reduceMotion() ? undefined : "dock-body-in 120ms ease",
          }}
        >
          {more === "top" || more === "both" ? <ScrollFade edge="top" surface="var(--card)" /> : null}
          {props.body}
          {more === "bottom" || more === "both" ? <ScrollFade edge="bottom" surface="var(--card)" /> : null}
        </div>
        {props.footer ? (
          <View class="flex-row items-center gap-2 border-t border-line px-2.5 py-1.5">{props.footer}</View>
        ) : null}
      </If>
    </View>
  );
}
