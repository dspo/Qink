/**
 * Composer 停靠坞：bar 与输入道属于同一内容列——列宽只有这里持有
 * （COMPOSER_COLUMN 单一真源），bar/输入组件不写 maxWidth/alignSelf，
 * 宽窗口下不再各自为政。820 叫 composer 列宽，不升全局 token：转录正文
 * 列宽是另一个独立决定。
 *
 * 停靠顺序是 proximity 阶梯（近→远 = 下→上，本项目决定，不再沿 nsh 现状）：
 * AgentPlanSection（当前工作＋环境背景，1207 issue_3 合并节）→
 * SubagentResultsSection（工作产出：已落定待引导的只读结果卡）→ QueueSection
 * （待发内容）→ 输入道。proximity = 与下一次发送的关系强度：待发内容最近，
 * 工作产出其次（它将在下一交付点自动进入上下文，无需用户发送），当前工作
 * 最远；新 bar 按关系强度归档，不投票。AskCard 不是 bar（阻塞作答
 * 属于输入道 L0），在 input.tsx 的发丝线之下渲染。
 *
 * 节统一折叠节语法（section.tsx），侧栏抽屉已退役——计划编辑、run 转录、
 * 派发全部内迁展开体。风琴纪律：任意时刻至多一节展开。plan bar × subagents bar
 * 已合并为按 Agent 分组的一节（预算两格回收一格）。
 * 发丝线不挪：仍是 ChatComposer 自己的 borderTop，正好列宽，节堆在线上方。
 */
import { useEffect, useState } from "react";
import { View } from "../../ui/nsh";
import { useReactive } from "../../ui/reactive";
import { composerFor, setOpenSection } from "../../store/composer";
import { stagingFor } from "../../store/sessions";
import { ChatComposer } from "./input";
import { QueueSection } from "./bars/queue";
import { AgentPlanSection, agentPlanSectionVisible } from "./bars/agent-plan";
import { SubagentResultsSection, subagentResultsVisible } from "./bars/subagent-results";

/** 列宽唯一真相源。不变量：只有 dock 持有列宽；bar/输入组件不写 maxWidth/alignSelf */
export const COMPOSER_COLUMN = { width: "100%", maxWidth: 820, alignSelf: "center" } as const;

/** 高度预算（§8）：风琴下至多一节展开，体帽自适应——bar 区永不外层滚动，
 * 嵌套滚动在结构上不可能。摘要/底栏/间距是刚性开销，体帽吃剩下的预算。 */
const SUMMARY_H = 29;
const GAP = 8;
const FOOTER_H = 38;
const BODY_CAP = 240;
const BODY_FLOOR = 96;
const BAR_RATIO = 0.35;
/** 视口矮到此值以下：bar 区整体收起为 0，保转录最小高（输入道永不裁剪） */
const BAR_ZONE_MIN_VH = 240;

export function ComposerDock(props: {
  sessionId: string;
  onSubmitted?: () => void;
}) {
  useReactive();
  // 风琴归 store（提交 3）：openSection 单值即「至多一节展开」的类型化表达，
  // per-session、入列回执同一笔写入。队列空即退场由 setStagingEntries 收口。
  const open = composerFor(props.sessionId).openSection;
  const toggle = (section: "plan" | "queue") =>
    setOpenSection(props.sessionId, open === section ? null : section);
  // 视口高（resize 随动）：预算的输入
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => {
    const onResize = () => setVh(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const visibleCount =
    (stagingFor(props.sessionId).entries.length > 0 ? 1 : 0) +
    (agentPlanSectionVisible(props.sessionId, open === "plan") ? 1 : 0) +
    (subagentResultsVisible(props.sessionId) ? 1 : 0);
  // 地板只看刚性开销（摘要行 + 间距）：底栏是展开后才有的开销，若计入
  // barsFit，「展开的动作本身让预算掉 38」会判据自否——特定视口下点摘要
  // 立刻被 effect 清回 null（死点击）。底栏从体预算里扣，不否决展开。
  const summaries = visibleCount * SUMMARY_H + Math.max(0, visibleCount - 1) * GAP;
  const raw = vh * BAR_RATIO - summaries;
  const footer = open === "plan" ? FOOTER_H : 0;
  const bodyMax = Math.min(BODY_CAP, Math.max(BODY_FLOOR, raw - footer));
  const barsFit = raw >= BODY_FLOOR;
  // 地板：预算装不下一个体时自动收起（只留摘要）；开合单值归 null
  useEffect(() => {
    if (!barsFit && open !== null) setOpenSection(props.sessionId, null);
  }, [barsFit, open, props.sessionId]);
  const showBars = vh >= BAR_ZONE_MIN_VH;
  return (
    <View testID="composer" class="bg-background" style={{ paddingHorizontal: "var(--space-8)", paddingTop: "var(--space-4)", paddingBottom: "var(--space-5)" }}>
      <View style={{ ...COMPOSER_COLUMN, gap: "var(--space-4)" }}>
        {showBars ? (
          <>
            <AgentPlanSection
              sessionId={props.sessionId}
              open={open === "plan"}
              onToggle={() => toggle("plan")}
              bodyMax={bodyMax}
            />
            <SubagentResultsSection sessionId={props.sessionId} bodyMax={bodyMax} />
            <QueueSection sessionId={props.sessionId} bodyMax={bodyMax} />
          </>
        ) : null}
        <ChatComposer sessionId={props.sessionId} autofocus onSubmitted={props.onSubmitted} />
      </View>
    </View>
  );
}
