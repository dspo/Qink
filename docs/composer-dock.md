# Composer Dock 设计规格（落地版）

> 决策记录：[pi-harness-decisions.md](pi-harness-decisions.md) Q47。
> 本文是代码注释引用的自洽规格（§4 节语法 / §5 状态归位 / §7 侧栏退役 / §8 高度预算）。
> 视觉对齐过程稿与评审记录在 `.pi/artifacts/`（composer-dock-plan.md / composer-dock-mockup.html），
> 不随仓分发；本文只记落地后的不变量。

## 1. 问题与意图

Composer 上方的 bar 在概念上、布局上都**属于 Composer**：同一内容列、同一宽度真相源，
不跟转录宽度走。视觉形态：bar 堆在 Composer 顶部分隔线**上方**，分隔线位置不变；
所有 bar 统一为「摘要行 + 折叠展开体」语法（排队消息的形态推广到计划与子代理）。

根因（修复前）：`testID="composer"` 容器只有 paddingHorizontal、无宽度上限；
`maxWidth: 820` 是 QueueDock 与 ChatComposer 各自写死的，无约束的 bar 撑满 pane−48。

**明确不做**：转录正文列宽（独立优化）；820 不升全局 token（只叫 composer 列宽）；
dock 阶梯不公开为扩展 API（上游 SDK `WidgetPlacement` 闭合联合，本仓契约层「一个字段不改」，
且零扩展消费者——`layers[]` 是内部预留插槽，待上游支持后再公开）。

## 2. 结构

```
pane（gutter 24 归 chat-view）
├─ 转录容器（flex-1）：SessionBanner、行、Caret/QuietLine footer、MessageRail、回底浮标
└─ ComposerDock（session/composer/dock.tsx，testID="composer"）
     COMPOSER_COLUMN = { width:"100%", maxWidth:820, alignSelf:"center" }（唯一真相源）
     bar 区（proximity 阶梯，近→远 = 下→上）：
       AgentPlanSection（当前工作：主计划 + 按 Agent 分组的 run 名册）
         → SubagentResultsSection（工作产出：已落定、待引导的只读结果卡）
         → QueueSection（待发）
     ── 发丝线（输入单元 borderTop，位置不变）──
     输入道（input.tsx）：AskCard（不折叠）→ B 组行 → 附件条 → CM6 → 页脚
```

- **proximity = 与下一次发送的关系强度**：待发最近、工作产出其次（它会在下一个交付点
  自动进入上下文，不需要用户发送——「优先」的表达是位置）、当前工作最远。
  新 bar 按关系强度归档，不投票。
- **AskCard 不是 bar**：阻塞作答属于输入道（L0），发丝线之下、编辑器之上。
- **只读形态**（桥的 readOnly → `sessionReadOnly`）：ComposerDock 整块不渲染，
  pane 级 drop 与 elicitation 一并让位（Q46）。
- **不变量**：只有 dock 持有列宽；节/输入组件不写 maxWidth/alignSelf；
  全 dock 子树带 maxWidth 的元素恰好一个（结构断言测试钉住）。
- rail 让位只作用转录（paddingLeft 24→36），dock 仍 24——rail 是转录的导航。

## 3. 模块

```
session/composer/
  dock.tsx        阶梯装配、COMPOSER_COLUMN、风琴消费、高度预算
  section.tsx     统一折叠节外壳（一处持有节语法）
  input.tsx       输入道（ChatComposer；发丝线在它顶部）
  bars/queue.tsx  QueueSection（原 queue-dock）
  bars/agent-plan.tsx  AgentPlanSection（原 plan-banner × subagent-banner 合并：
                 主计划 + 按 Agent 分组的 run 名册，plan/subagents 两节退役）
  bars/subagent-results.tsx  SubagentResultsSection（待引导的只读结果卡，
                 数据源是名册投影的「终态可交付且未 collected」子集，零新 wire 面）
  ask-card.tsx    作答卡（归输入道）
```

testID 契约：`composer`（dock）、`session-composer`（输入单元）、`session-staging*`、
`agent-plan-banner`/`session-subagent-results*`（节摘要行，点击语义 = 开合）、
条目级 testID 原样内迁；`plan-banner`/`subagent-banner` 随两节合并退役，
`plan-panel`/`subagent-panel`/`*-close` 随抽屉退役消失。

## 4. 统一折叠节语法

- **摘要行**：caret（展开旋转 90°）+ 图标 slot + 标题 slot（11px muted）+ 右侧动作 slot；
  整行 role=button 开合，aria-expanded 就位。
- **展开体**：border-t + 体帽内滚（§8）；滚动条不画（全局既有行为，Q32），截断方向
  渐隐提示——`ui/scroll-more.tsx` 的 `useScrollMore`/`ScrollFade`（与菜单同一套，不重写）。
- **底栏**（可选）：计划 = 添加输入+按钮；子代理 = 派发形；队列无。
- **表面**：外壳 `bg-card` + `rounded-[var(--radius-card)]`（该 token 的首个消费者）；
  `raised` 归浮起层。浅色下若目视觉得塌进背景，预案是展开体保 raised 嵌套面（外壳仍统一）。
- **动效**：caret 旋转 + 体淡入（`dock-body-in` 120ms），尊重 reduceMotion；
  dock 高度不做补间。
- **last-layer 契约**：when 谓词由节模块导出（`agentPlanSectionVisible(id, open?)` /
  `subagentResultsVisible(id)`），dock 预算与节内 shown 共用同一函数，不写第二份；
  只有计划节把 **open 计入** when——展开着时 when 变 false 仍保留节（§7 退场细化），
  结果节是纯投影（空即退场），因此不带 open 参数。

## 5. 状态归位（store/composer.ts）

per-session 独立信号根：`{ draft, attachments, notice, intakeBusy, pendingSubmit,
openSection, focusSeq, planDraft, dispatchAgent, dispatchTask }`，与 stagingFor 同构。

- **绝不落 views**：patchView 换 views.value 身份，草稿落 views 则每次按键失效整棵对话树。
- **CM6 是草稿的 view，store 是真源**：doc→store 经 onDraftChange（同值不写回）；
  store→doc 经 input 的同步 effect（setText 写前比对防回环；IME composing 期间延后到
  compositionend flush）；程序化写入进 CM6 历史，⌘Z 后 store 跟随 doc 不发散。
- **风琴**：`openSection` 单值即「至多一节展开」的类型化表达。
- **入列回执**：queue/steer 入列在 sessions.ts 的同一笔 batch 里置 openSection="queue"
  （fast-track/interrupt 不经暂存，不触发）。
- **节草稿住 store**：极矮视口 bar 区退场（组件卸载）时正在输入的文字不丢。
- **unbind 取舍**：纯 UI 态（openSection/pendingSubmit）随桥撤下；草稿/附件/节草稿
  有意保留——队列是投递承诺（随桥撤下），草稿是用户未完成的输入（跨重载存活是好事）。
- 跨组件命令式脚手架（ChatComposerHandle/useImperativeHandle/onEdit/composerRef）全删；
  drop 与编辑移回都是 store 写。SubmitModifiers 定义住 store 侧，ui/input 反向引类型。

## 6. 子代理行语义（沿 main 的 Q45/Q46 设计）

run 行单行密度（chip + 代理名 + settled verdict + 任务摘录单行省略 + 中止钮）；
run 名册住在计划节的按 Agent 分组的树形里（✔ 双形态：仅主 Agent 退化为 Plan todos
平铺无组头；有子 agent 升级为 agents-plan_todos——主「Pi Agent」恒首，与子 agent
同构：狐獴＋agent 专属色名＋摘录＋chip＋进度，todos 竖线引导缩进挂在组下，组标题/
草稿为灰色微型行分区；组默认全收起，todos 须二次点开；running sub 升序、settled
sub 最新在前；sub 组只读）；身份色：agent-colors.ts 7 基色轮转 ±6°、明度＝主题档
--agent-fg-l ＋各基色补偿（青/橙压暗、靛提亮，全 7 色 × 浅/深 ×（background,
muted）≥4.5:1 有门禁），与绿/琥珀/红语义色相留 ≥5° 带距（同有门禁），蓝/紫两区
与 info/brand 色相重叠是配色环容量限制、靠 S/L 区分（如实记录不假装避开）；
running 狐獴呼吸；标题统计：多 Agent 态两 chip「运行 n/m」「主
任务 a/b」取代旧聚合，单 Agent 态保留 n/m；
行头是**直达入口**：点它经 `openSubagentSheet`（可注入 OpenSheet）请宿主开该运行的
只读页签——转录的完整投影属于一个会话面，节不内嵌展开区，压扁的 transcript 通道零消费者。
中止钮只跟 stopControl 能力位走（Q45），是行头的兄弟（点击互不冒泡），在途禁用降级。
分区两区：运行中（queued/running，startedAt 升序）在前、已结束（最新在前）在后，
空分区连标题不画。

## 7. 侧栏退役（能力守恒）

PlanPanel/SubagentRoster 抽屉删除，深操作内迁展开体：

| 原侧栏能力 | 去处 |
|---|---|
| 计划步骤勾选/提升/移除/添加 | AgentPlanSection 展开体 + 底栏（testID 原样） |
| 计划 enabled=false 提示 | 摘要行 faint 徽标 |
| run 列表/状态/中止 | AgentPlanSection 的 sub 分组（单行密度） |
| 逐 run 转录 | **只读页签**（Q46，行头直达） |
| 派发形 | 展开体底栏 |
| 面板开合 signals | 删除，openSection 单值取代 |

**退场细化**：计划节展开着时 when 变 false 仍保留节（干完的计划仍可勾选重开/删除，
空名册仍可派发），收起后才退场；队列空即退场（无残留操作），openSection 若指向队列则清 null
（不动计划节）。**结果暂存节是投影不是容器**：投影空即退场（无任何残留动作、也没有
「展开着才有的能力」），因此不保留；退场时若 openSection 正指着它同样清 null——不然
风琴槽会指着一个不存在的节，下一次结果到达时它不请自来地以展开态登场
（`sessions.syncSubagentResultsSection` 一处收口，乐观收敛与权威重拉两条路共用）。

## 8. 高度预算

风琴下至多一节展开 → bar 区高度 = 摘要们 + 一个体 + 一个底栏。**bar 区无外层滚动**，
嵌套滚动在结构上不可能。

- 刚性开销 = 可见节数×29 + (可见节数−1)×8（可见性含 open 保留的节）。
- `raw = 视口高×35% − 刚性开销`；**地板只看刚性开销**：`barsFit = raw ≥ 96`。
  底栏（38）是展开后才有的开销，从**体预算**里扣，不否决展开——否则「展开的动作本身
  让预算掉 38」会判据自否，特定视口下点摘要立刻被清回 null（死点击，P1 回归测试钉住）。
- `bodyMax = min(240, max(96, raw − 底栏))`。
- 地板：raw < 96 时自动收起（只留摘要）；视口 < 240px 时 bar 区整体退场，保转录最小高。
  **输入道永不裁剪**（editor 自帽 240 + 附件条 + 页脚是刚性下限）。
- AskCard 选项列表补 240 帽（纳入输入道刚性预算）。