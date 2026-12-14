/**
 * 停靠区折叠节外壳（v1 的 session/composer/section.tsx 的 v2 版）：摘要行
 * （caret + 图标 slot + 标题 slot + 右侧动作 slot，整行 role=button 开合）
 * + 展开体（左侧发丝线，体帽内滚 + 截断方向渐隐提示）。只被同目录的两个节
 * （plan-section / subagent-results）使用。节里没有常驻底栏：计划节的两个写入口
 * （追加待办 / 委派）是展开体里的内联编辑器，随体一起受体帽约束。
 *
 * 不变量：节组件不写 maxWidth——列宽归 dock（composer-dock 的 COMPOSER_COLUMN
 * 单一真源）。体帽由 dock 按视口预算自适应下发（bodyMax，缺省 240）。
 * 滚动条不出现是全局既有行为（globals.css 的 scrollbar-width:none）。
 *
 * a11y 契约沿 v1 的 collapsible-section-head：整行 role=button（Tab 停驻、
 * Enter/Space 触发），开合走 aria-expanded，读屏文案走 i18n 模板
 * `sectionState`（`%{label} · %{state}`，分隔符不硬编码中文全角标点）。
 *
 * 动效两处，都尊重 reduce-motion：摘要行的色彩过渡与 caret 旋转是类（带
 * motion-reduce 变体），展开体的淡入也是类；JS 驱动的动画（plan 节的
 * ticker/spinner/呼吸）读 ui/motion.ts 的 reducedMotion 信号。滚动渐隐与转录
 * 列表共用 ui/scroll-fade.tsx（同一份 useScrollMore / ScrollFade）。
 */
import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { ScrollFade, useScrollMore } from "@/ui/scroll-fade";
import { cn } from "cn";

// --- 节外壳 -----------------------------------------------------------------------

export function DockSection(props: {
  /** 根外壳的 testID（如 session-subagent-results）；摘要行自己另有 testID */
  testID?: string;
  summaryTestID: string;
  /** 摘要行的读屏文案（sectionState 模板的 label 段；不进可视表面） */
  summaryLabel?: string;
  open: boolean;
  onToggle: () => void;
  /** caret 之后的图标 slot（spinner/绿点等），自带不收缩 */
  icon?: ReactNode;
  /** 标题 slot：flex-1 截断由消费方的标题元素自持 */
  title: ReactNode;
  /** 摘要右侧动作 slot（统计 chip/禁用提示/动作钮）：点击冒泡到摘要行；slot 里的
   *  动作钮自己截停冒泡（它们是开合钮里面的兄弟动作） */
  actions?: ReactNode;
  /** 展开体内容（open 时才挂载） */
  body?: ReactNode;
  /** 体帽（px）：dock 按视口预算自适应下发；缺省 240 */
  bodyMax?: number;
}) {
  const bodyMax = props.bodyMax ?? 240;
  const [bodyNode, setBodyNode] = useState<HTMLDivElement | null>(null);
  const more = useScrollMore(bodyNode);
  const summaryAria = props.summaryLabel
    ? t(K.session.loadout.sectionState, {
        label: props.summaryLabel,
        state: t(props.open ? K.session.loadout.sectionExpanded : K.session.loadout.sectionCollapsed),
      })
    : undefined;
  return (
    // 无框：composer 只有顶部一条发丝线（W5 定稿），停靠节不另起卡片；摘要行是
    // 一行安静话，展开体挂在左侧发丝线下（与转录开头的装载块同一语言）
    <div data-testid={props.testID} className="w-full">
      <div
        role="button"
        tabIndex={0}
        data-testid={props.summaryTestID}
        aria-expanded={props.open}
        aria-label={summaryAria}
        onClick={props.onToggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          const target = event.target as HTMLElement;
          // 交互子元素（输入框）里的 Enter/Space 归输入框自己的键道
          if (event.target !== event.currentTarget && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
          event.preventDefault();
          props.onToggle();
        }}
        className="flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 transition-colors duration-100 hover:bg-hover focus-visible:bg-hover focus-visible:outline-none active:opacity-70 motion-reduce:transition-none"
      >
        {/* caret 展开旋转 90°；reduce-motion 无过渡 */}
        <span className={cn("flex-none transition-transform duration-100 motion-reduce:transition-none", props.open && "rotate-90")}>
          <ChevronRight className="size-2.5 text-faint" aria-hidden="true" />
        </span>
        {props.icon}
        {props.title}
        {props.actions}
      </div>
      {props.open ? (
        <>
          {/* 展开体：体帽内滚（滚动条不画是全局裁决），截断方向渐隐；淡入尊重 reduce-motion */}
          <div
            ref={setBodyNode}
            className="ml-2 flex flex-col border-l border-line pl-2.5 animate-in fade-in duration-100 motion-reduce:animate-none"
            style={{ maxHeight: bodyMax, overflowY: "auto" }}
          >
            {more === "top" || more === "both" ? <ScrollFade edge="top" surface="var(--background)" /> : null}
            {props.body}
            {more === "bottom" || more === "both" ? <ScrollFade edge="bottom" surface="var(--background)" /> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
