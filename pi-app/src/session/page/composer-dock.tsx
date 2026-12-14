/**
 * composer 的停靠区：计划节、子代理结果节、暂存行、输入道，自上而下同列。
 *
 * 列宽只在这里持有（内容列 820px 居中）——节与输入组件不写 maxWidth。与 v1 的
 * 差别（设计规格 §9.4）：没有会话头，暂存不再折叠而是逐行堆放，发丝线是输入道
 * 自己的顶部边框、正好列宽。
 *
 * 高度预算照 v1（docs/composer-dock.md §8）：可折叠的两节至多一节展开，展开体有
 * 体帽——停靠区永不外层滚动，嵌套滚动在结构上不可能。体帽吃视口预算：摘要与
 * 输入道是刚性开销，展开体拿剩下的。视口高以停靠区所在容器为准（样板页把页面
 * 放在定高的容器里）；量不到容器高（ happy-dom 无布局）时退到窗口高。
 */
import { useEffect, useRef, useState } from "react";
import { composerFor, setOpenSection } from "@/store/composer";
import { ChatComposer } from "@/session/composer/composer";
import { StagingRows } from "@/session/composer/staging";
import { AgentPlanSection, agentPlanSectionVisible } from "@/session/plan/plan-section";
import { SubagentResultsSection, subagentResultsVisible } from "@/session/plan/subagent-results";
import { useReactive } from "@/ui/reactive";
import { cn } from "cn";

/** 摘要行高、节间距（与 v1 同值）。节没有常驻底栏——计划节的写入口是展开体里的
 *  内联编辑器，与内容一起受体帽约束 */
const SUMMARY_H = 28;
const GAP = 8;
/** 展开体的体帽：上限、下限、占视高的比例 */
const BODY_CAP = 240;
const BODY_FLOOR = 96;
const BAR_RATIO = 0.35;
/** 视口矮到此值以下：两节整体收起（保转录最小高；输入道与暂存行永不裁剪） */
const BAR_ZONE_MIN_VH = 240;

/** 停靠区的列：每个直接子块都套它。820px，比转录区的列（944px）窄——两者不等是
 * 有意设计，不要统一 */
export const COMPOSER_COLUMN = "mx-auto flex w-full max-w-[820px] flex-col";

export function ComposerDock(props: { sessionId: string; onSubmitted?: () => void }) {
  useReactive();
  // 风琴归 store：openSection 单值即「至多一节展开」，per-session
  const open = composerFor(props.sessionId).openSection;
  const toggle = () => setOpenSection(props.sessionId, open === "plan" ? null : "plan");
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 容器高（resize 随动）：预算的输入
  const [height, setHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const node = rootRef.current?.parentElement ?? null;
    if (!node || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const measured = node.getBoundingClientRect().height;
      if (measured > 0) setHeight(measured);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const planShown = agentPlanSectionVisible(props.sessionId, open === "plan");
  const resultsShown = subagentResultsVisible(props.sessionId);
  const visibleCount = (planShown ? 1 : 0) + (resultsShown ? 1 : 0);
  const summaries = visibleCount * SUMMARY_H + Math.max(0, visibleCount - 1) * GAP;
  const raw = height * BAR_RATIO - summaries;
  const bodyMax = Math.min(BODY_CAP, Math.max(BODY_FLOOR, raw));
  const barsFit = raw >= BODY_FLOOR;
  // 预算装不下一个体时自动收起（只留摘要）
  useEffect(() => {
    if (!barsFit && open !== null) setOpenSection(props.sessionId, null);
  }, [barsFit, open, props.sessionId]);
  const showBars = height >= BAR_ZONE_MIN_VH;
  return (
    <div ref={rootRef} data-testid="composer" className="flex shrink-0 flex-col bg-background">
      {showBars && (planShown || resultsShown) ? (
        <div className={cn(COMPOSER_COLUMN, "gap-2 px-4 pb-2 pt-3 @lg:px-6 @2xl:px-8")}>
          <AgentPlanSection sessionId={props.sessionId} open={open === "plan"} onToggle={toggle} bodyMax={bodyMax} />
          <SubagentResultsSection sessionId={props.sessionId} bodyMax={bodyMax} />
        </div>
      ) : null}
      <StagingRows sessionId={props.sessionId} />
      <ChatComposer
        sessionId={props.sessionId}
        autofocus
        onSubmitted={props.onSubmitted}
      />
    </div>
  );
}
