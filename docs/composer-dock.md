# Composer Dock 设计规格（落地版）

> 决策记录：[pi-harness-decisions.md](pi-harness-decisions.md) Q47（v1 定稿）、Q48（v2 修订）。
> 本文是代码注释引用的自洽规格（§4 节语法 / §5 状态归位 / §8 高度预算）。
> v2 的界面方向（composer 无边框、选择器在右、暂存逐行）在 [pi-app-v2-design.md](pi-app-v2-design.md) §9.4；
> 本文只记落地后的不变量。

## 1. 问题与意图

Composer 上方的 bar 在概念上、布局上都**属于 Composer**：同一内容列、同一宽度真相源，
不跟转录宽度走。视觉形态：bar 堆在 Composer 顶部分隔线**上方**，分隔线位置不变；
可折叠的节统一为「摘要行 + 折叠展开体」语法（计划与子代理结果）。

**暂存不是 bar**（v2，W5 定稿）：对暂存的操作是高频的，没有一条藏在展开体里——逐行
堆放、恒可见，没有摘要行开关。

根因（v1 修复前）：`testID="composer"` 容器只有 paddingHorizontal、无宽度上限；
`maxWidth: 820` 是队列节与输入道各自写死的，无约束的 bar 撑满 pane−48。

**明确不做**：转录正文列宽（独立优化）；820 不升全局 token（只叫 composer 列宽）；
dock 阶梯不公开为扩展 API（上游 SDK `WidgetPlacement` 闭合联合，本仓契约层「一个字段不改」，
且零扩展消费者——`layers[]` 是内部预留插槽，待上游支持后再公开）。

## 2. 结构

```
pane（内边距归会话页）
├─ 转录区（flex-1）：装载块（列表 header）、行、导航 rail、回底浮标、页脚安静话
└─ ComposerDock（session/page/composer-dock.tsx，testID="composer"）
     bar 区（proximity 阶梯，近→远 = 下→上）：
       AgentPlanSection（当前工作：主计划 + 按 Agent 分组的 run 名册）
         → SubagentResultsSection（工作产出：已落定、待引导的只读结果卡）
     StagingRows（暂存，逐行堆放，不折叠）
     ── 发丝线（输入道的顶部边框，正好列宽）──
     输入道 ChatComposer：无模型行 / 等待行 / 图片提示 / 状态行 / 扩展 widget
       → 批注 chip 行 → 附件条 → CM6 → 页脚（上下文环 · 档位 · 模型 · 发送）
```

- **proximity = 与下一次发送的关系强度**：待发最近、工作产出其次（它会在下一个交付点
  自动进入上下文，不需要用户发送——「优先」的表达是位置）、当前工作最远。
  新 bar 按关系强度归档，不投票。
- **待答的卡不在停靠区**：提问卡与扩展请求卡是对话的最后一句，挂在转录末尾
  （`List` 的 footer），排在停靠区之上（设计规格 §9.9）。
- **暂存行不是 bar**：不参与风琴，也没有高度预算——条数直接决定行数。
- **只读形态**（桥的 readOnly → `sessionReadOnly`）：ComposerDock 整块不渲染，
  pane 级 drop 与 elicitation 一并让位（Q46）。
- **不变量**：列宽只由 dock 持有（`COMPOSER_COLUMN`：内容列 820px 居中，两侧内边距随
  容器宽度收放）；节、暂存行与输入组件不写 maxWidth/alignSelf。
- rail 让位只作用转录，dock 不动——rail 是转录的导航。

## 3. 模块

```
session/page/
  composer-dock.tsx      阶梯装配、COMPOSER_COLUMN、风琴消费、高度预算
session/plan/
  section.tsx            停靠区折叠节外壳（一处持有节语法；计划节与结果节共用）
  plan-section.tsx       AgentPlanSection（主计划 + 按 Agent 分组的 run 名册）
  subagent-results.tsx   SubagentResultsSection（待引导的只读结果卡，
                         数据源是名册投影的「终态可交付且未 collected」子集）
session/composer/
  staging.tsx            StagingRows（暂存行；v1 的 bars/queue.tsx 是动作语义的出处）
  composer.tsx           输入道 ChatComposer（发丝线在它顶部）
session/elicitation/
  ask-card.tsx           作答卡（挂在转录末尾）
  elicitation-card.tsx   扩展请求卡（确认 / 选择 / 输入 / 编辑）
  use-prompt-jump.ts     注意力跳转（滚到卡 + 聚焦 + 光环）
```

testID 契约：`composer`（dock）、`session-composer`（输入单元）、
`session-staging` / `session-staging-head` / `session-staging-paused` /
`session-staging-clear` / `session-staging-entry-${id}`（及其 text / images / quotes）、
`agent-plan` 一族与 `session-subagent-results*`（节摘要行，点击语义 = 开合）、
条目级 testID 原样；完整表格见 [pi-app/README.md](../pi-app/README.md) 的
「data-testid 契约」。

## 4. 统一折叠节语法

- **摘要行**：caret（展开旋转）+ 图标 slot + 标题 slot + 右侧动作 slot；
  整行 role=button 开合，aria-expanded 就位；读屏文案走 i18n 模板 `sectionState`。
- **展开体**：左侧发丝线（`ml-2 border-l border-line`，与转录开头的装载块同一语言）
  + 体帽内滚（§8）；滚动条不画（全局既有行为），截断方向渐隐提示——`ui/scroll-fade.tsx`
  的 `useScrollMore` / `ScrollFade`（与转录列表共用同一份）。
- **底栏**：已退役（常驻表单撤掉）——计划的追加待办与委派都是按需展开的内联编辑器
  （§6），不开不占高度。
- **动效**：caret 旋转与展开体淡入都是类，尊重 reduce-motion；dock 高度不做补间。
  JS 驱动的动画（计划节的 ticker / spinner / 呼吸）读 `ui/motion.ts` 的 reducedMotion 信号
  （装载页、提问卡、导航 rail 的 JS 动效同读这一份）。
- **last-layer 契约**：when 谓词由节模块导出（`agentPlanSectionVisible(id, open?)` /
  `subagentResultsVisible(id)`），dock 预算与节内 shown 共用同一函数，不写第二份。
  计划节**常驻**：可操作会话（桥活着且非只读镜像）无论有无待办、有无子代理、投影
  到没到，节头都在——派发子代理与追加待办没有别的大门，不能随清单退场（空会话
  的节头缺省收起，两个写入口就在节头上）；只有只读镜像沿旧谓词（条目 ∨ runs ∨
  open）兜底，镜像没有这些面，投影天然缺席即不画。结果节是纯投影（空即退场），
  因此不带 open 参数。

## 5. 状态归位（store/composer.ts）

per-session 独立信号根：`{ draft, attachments, notice, intakeBusy, pendingSubmit,
openSection, focusSeq, planInline, planAddDrafts, dispatchAgent, dispatchTask,
dispatchModel, dispatchThinking }`，与 stagingFor 同构。

- **绝不落 views**：patchView 换 views.value 身份，草稿落 views 则每次按键失效整棵对话树。
- **CM6 是草稿的 view，store 是真源**：doc→store 经 onDraftChange（同值不写回）；
  store→doc 经 `session/composer/composer.tsx` 的同步 effect（setText 写前比对防回环；
  IME composing 期间延后到 compositionend flush）；程序化写入进 CM6 历史，⌘Z 后
  store 跟随 doc 不发散。
- **风琴**：`openSection` 单值即「至多一节展开」的类型化表达，取值 `"plan"` |
  `"subagent-results"` | null。暂存不占风琴槽（v2）。
- **入列回执**（v2）：queue/steer 入列不再触发「自动展开」——暂存行本来恒可见。
  回执换成两条不打扰的反馈：新行滚入就近的滚动父容器（只在脱离可视盒时滚）并
  闪光一拍。闪光位与已见条目在模块级信号里，不在行组件的 state——行会随整块重渲染重挂。
- **节草稿住 store**：极矮视口 bar 区退场（组件卸载）时正在输入的文字不丢。
- **内联编辑器单开**：`planInline` 单值（哪个 agent 的追加编辑器，或委派面板），至多
  一个开着——「至多一节展开」在节内的同款表达。追加草稿按 agent 分桶
  （`planAddDrafts[group]`）；委派草稿（代理 / 模型 / 档位 / 事项）跨开合保留，派发
  成功才清事项（失败时草稿都在，改一改可以再发）。
- **unbind 取舍**：纯 UI 态（openSection/pendingSubmit）随桥撤下；草稿/附件/节草稿
  有意保留——队列是投递承诺（随桥撤下），草稿是用户未完成的输入（跨重载存活是好事）。
  **跨重载存活的落点**（2026-12-15，`store/page-state.ts`）：页面被卸载（隐藏即卸载）会丢
  整个 JS 堆，故这几样经宿主 `SheetBridge.pageState`（per-sheet 的不透明文本槽，随
  WebAppSheet 存活）落盘、重载时还原——草稿、就绪附件、批注作用域、节草稿、派发草稿，
  连同失败的消息行（`pending:` 乐观行 + 错误文案，重载后仍可「重试」= 重发原文/图/批注）。
- 跨组件命令式脚手架（useImperativeHandle / composerRef）全删；drop 与编辑移回都是
  store 写。SubmitModifiers 定义住 store 侧，输入道反向引类型。

## 6. 子代理行语义（沿 Q45/Q46 设计）

run 名册住在计划节的**按 Agent 分组的两级视图**里（双形态：仅主 Agent 退化为 Plan
todos 平铺无组头；有子 agent 升级为 agents-plan_todos——主「Pi Agent」恒首，与子
agent 同构）。一个 agent 一组，组 = 头行 + 它的 todos。

- **归属的画法**：组分隔线（`divide-y`）只画在组与组之间，绝不夹在 agent 与它自己的
  todos 之间；每个 agent 一条**状态色竖线**（进行中蓝 / 完成绿 / 失败红 / 其余安静），
  从 agent 图标正下方起、贯到它最后一条待办的圆心止，待办的图标骑在线上（圆底遮线，
  轨道式）；caret 在左（树的惯例），待办文字与 agent 名同列对齐
  （几何常量与示意见 `plan-section.tsx` 文件头）。
- **两级层级**：散件在前（与分组共存时立「草稿」小标签）；分组标题行更重（semibold）
  并带 done/total 与状态词，组内条目二级缩进——平铺用左侧引导线，轨道用第二条竖线
  + 主→子分支；父子关系一眼可辨。
- **头行**是网格：caret 与 agent 图标（lucide Bot / BotCheck）只占第一行（摘录折到
  第二行时不跟着居中飘走），名与摘录最多两行，右侧是状态文字、进度 n/m（无计划项
  不画）、「+」（可追加时，见下）、↗ / 中止。状态是**可见文字**（不只靠颜色与图标；
  running 带活时长，failed 走 destructive）；颜色统一为状态语义：进行中蓝（`--info`）、
  完成/已交付绿（`--success`）、失败 destructive、其余安静，不再按 agent 随机分配
  身份色。头行不挂任何 hover 提示——原生 title 提示词已退役，prompt
  全文在只读镜像页签；title 只留给纯图标动作钮（「+」/ 纸飞机 / ↗ / 中止 / 提升 / 删除）。
- **开合**：有计划项且未交付的组，头行才是开合钮；没有 plan 投影的 run 不画 caret、头行不是
  按钮，只剩 ↗ / 中止。默认开合：主组有计划项即开（与单 Agent 形态「展开即见计划」
  一致），在飞 sub（queued/running）默认开、落定收；缺省值按当前状态取。已完成的
  sub（settled/failed/aborted/interrupted）收纳在「查看更多已完成的子代理」开关后，
  一次展开才见组行、组行二次展开才见 todos；已交付（settled 或 collected）的 sub
  不再显示自己的 todos 与进度。
- **todo 三态图标**：未执行 Circle（淡色）/ 进行中蓝色 CircleChevronsRight / 已完成
  绿色 CircleCheckBig。
- **交互三分**：头行主体/caret = 组开合；↗ = 开只读镜像页签（`openSubagentSheet`，
  可注入 OpenSheet——转录的完整投影属于一个会话面，节不内嵌展开区）；中止只跟
  stopControl 能力位走（Q45），在途禁用降级。↗ / 中止住在头行内，点击与键盘都截停
  冒泡。
- **顺序与权限**：主恒首；在飞 sub（startedAt 升序）在上；已完成收纳区里最新在前。sub 组的
  勾选不可点（防跨会话误写）——往在飞 sub 的计划里追加只走它头行的「+」（后端限定
  该运行在飞、只收 add）；主 plan 的提升 / 删除在行 hover 或行内聚焦时揭示
  （键盘可达，DOM 恒在）。
- **追加待办（按 Agent，没有常驻表单）**：每个可追加的 agent 头行最右是「+」——主组
  与在飞 sub；落定的 run 没有 future，不给。平铺形态（单 Agent）没有 agent 头行，
  「+」落在节头。点开是该组自己的**内联编辑器**（至多一个开着）：多行文本，**每行
  一条**待办（title 按契约是单行字段）；Enter 换行，⌘/Ctrl+Enter 或「添加」提交，
  Esc / 「取消」收起且草稿留着。轨道排布下编辑器骑在该 agent 的竖线上：虚线圆占着
  勾选圆的位置、对齐框内第一行文字，像一条还没落盘的待办；框让开竖线、左缘对齐
  待办文字列；文本区体帽内滚，「取消 / 添加」在框内的流里（不压文字）。逐条上桥、
  第一条失败即停（原因落安静失败行），全部落盘才清草稿、收编辑器。主组的「+」写
  主计划，sub 的「+」经 `_zu/todos/write { runId, execution }` 写那条运行自己的计划。
- **委派（节头纸飞机）**：摘要行最右的纸飞机展开**委派面板**，画在节头正下方（列表
  长时不必滚到节底去找它）：代理 / 模型 / 思考档位三个选择器 + 多行委托事项
  （⌘/Ctrl+Enter 或「派发」）。代理名单来自 loadout 的 subagents 面（没有投影——旧
  后端——退回手输名字），没选过时默认名单头一个；模型与档位就是 composer 页脚的
  那两个菜单（`components/picker.tsx` 同一个 PickerMenu，field 紧凑形：有框触发钮
  配代理下拉的观感，选中即合；模型条目与 composer 模型菜单同一份形状，出
  `session/model-options.tsx`；档位不带搜索框），缺省「默认」＝不覆盖（随代理定义与本对话配置），选了就是
  **本次派发**的覆写（`_zu/subagents/dispatch` 的 `model` / `thinking`），不进本对话
  override；换模型后所选档位它不支持就复位「默认」，上桥前 `effortAllowed` 兜底。
  派发在途「派发」钮禁用；成功才清事项、收面板，失败时面板与草稿都留着（原因在
  面板上方的安静失败行）。「+」与纸飞机住在开合钮里面，点击与键盘都截停冒泡；
  节收着时点纸飞机先展开节。
- 状态色与图标：agent 图标 lucide Bot / BotCheck（`session/agent-icon.tsx`），名字/
  状态文字/它的 todos 竖线统一走状态色（进行中 `--info` 蓝、完成 `--success` 绿、
  失败 destructive、其余安静）；running 图标呼吸。标题统计：多 Agent 态两 chip
  「运行 n/m」「主任务 a/b」取代旧聚合，单 Agent 态保留 n/m。

## 7. 侧栏退役（能力守恒）

PlanPanel/SubagentRoster 抽屉删除，深操作内迁展开体：

| 原侧栏能力 | 去处 |
|---|---|
| 计划步骤勾选/提升/移除/添加 | AgentPlanSection 展开体 + 每个 agent 头行的「+」内联编辑器 |
| 计划 enabled=false 提示 | 摘要行 faint 徽标 |
| run 列表/状态/中止 | AgentPlanSection 的 sub 分组（单行密度） |
| 逐 run 转录 | **只读页签**（Q46，行头直达） |
| 派发形 | 节头纸飞机展开的委派面板 |
| 面板开合 signals | 删除，openSection 单值取代 |

**退场细化**：计划节不再退场——可操作会话节头常驻（空会话收起成一行：休眠
spinner +「计划」+「+」+ 纸飞机，两个写入口随点随开），只读镜像沿旧谓词兜底。
展开体的空态是一句诚实话（「还没有计划或子代理运行…」），清单来了它让位；
空态下节头缺省**收起**（「+」与纸飞机本就在节头上，点哪个开哪个——平铺形态的
「+」点下先把节展开再落编辑器），不为零内容预支一行体高。**结果暂存节是投影不是
容器**：投影空即退场（无任何残留动作、也没有「展开着才有的能力」），因此不保留；
退场时若 openSection 正指着它同样清 null——不然风琴槽会指着一个不存在的节，下一次
结果到达时它不请自来地以展开态登场（`sessions.syncSubagentResultsSection` 一处
收口，乐观收敛与权威重拉两条路共用）。

## 8. 高度预算

风琴下至多一节展开 → bar 区高度 = 摘要们 + 一个体。**bar 区无外层滚动**，
嵌套滚动在结构上不可能。暂存行与输入道不进预算，永不裁剪。

- 刚性开销 = 可见节数 × 28 + (可见节数 − 1) × 8（可见性含 open 保留的节）。
- `raw = 视口高 × 35% − 刚性开销`；**地板只看刚性开销**：`barsFit = raw ≥ 96`。
- `bodyMax = min(240, max(96, raw))`。内联编辑器（追加 / 委派面板）是展开体的一部分，
  占体预算、在体帽内滚——没有「展开后才有的刚性开销」，也就没有底栏时代那个坑
  （「展开的动作本身让预算掉一截」的判据自否）。
- 地板：raw < 96 时自动收起（只留摘要）；视口 < 240px 时 bar 区整体退场，保转录最小高。
- **视口高以停靠区所在容器为准**（`session-pane`，ResizeObserver 随动；样板页把页面
  放在定高的容器里，window.innerHeight 不等于 sheet 的高）；量不到容器高（happy-dom
  无布局）时退到窗口高。
