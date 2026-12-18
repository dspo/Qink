# pi-harness 集成：决策记录

> 每条按「问题、裁决、依据」记录。依据的细节在各专题文档里。

## 1. 选型

| # | 问题 | 裁决 | 依据 |
|---|---|---|---|
| Q1 | 会话界面用什么渲染 | Qt WebEngine 里的 Web 页面，不用 QML 原生 | User 决定。富文本生态和生成式界面都靠 Web，而 WebEngine 已经在进程里 |
| Q2 | 前端用什么库 | React、TypeScript、Vite、Tailwind CSS，基于 signals 的 Store；界面照参考设计复刻，不用 assistant-ui 〔v2 修订，见 Q48〕 | User 决定复刻参考界面。assistant-ui 的部件模型与它的行模型不对应，接它只是多一层翻译；Markdown 另有要求，见 Q25。[前端](pi-harness-frontend.md) §2 |
| Q3 | 用不用 CopilotKit | 不用 | §2.1 |
| Q4 | 用不用 AG-UI | 不用。一个生态能解决的事，不引入第二个生态 | User 决定 |
| Q5 | Pi 运行时放在哪 | 独立进程，Bun 单文件 | [进程模型](pi-harness-process-model.md) §4 |
| Q6 | 线协议用什么 | Pi 自带的 RPC 协议做负载；寻址在路由层，控制面走 `/process`，扩展 `_zu/*` | [线协议](pi-harness-protocol.md) §1 |
| Q7 | 后端起几个进程 | 一个进程承载全部会话，按需启动 | [进程模型](pi-harness-process-model.md) §3 |
| Q8 | 一个 turn 一个进程 | 否决 | [进程模型](pi-harness-process-model.md) §4.3 |
| Q9 | 页面与宿主之间走什么 | QWebChannel | [传输](pi-harness-transport.md) §1 |
| Q10 | 后端源码放哪 | 搬进本仓库 | [架构](pi-harness-architecture.md) §4 |
| Q11 | 首版带不带参考实现的扩展 | 带：子代理、待办计划、结构化提问、产出物 | User 决定。这部分基本是搬运 |
| Q12 | 扩展的命名空间 | `_zu/*`，纪念祖冲之对 Pi 的贡献 | User 决定 |
| Q13 | 设计私有约定时的原则 | Pi 有自有词汇的用 Pi 的；Pi 没有的先在成熟协议里找原型；不自己发明 | User 决定。[线协议](pi-harness-protocol.md) §3 逐项列了原型 |
| Q14 | Pi SDK 版本 | 暂时锁定 1.5.0，减少搬运的变量〔2026-12 由 Q52 升级到 1.10.0〕 | User 决定 |
| Q15 | 纪律：不引入 ACP 的事件和词汇 | Pi 原生的事件和词汇已经够用，许多 Pi 发行版验证过。审批也用 Pi 的 `select` | User 决定 |
| Q16 | 寻址与负载分层 | 仿网络分层：信封（路由前缀 `/sessions/<id>`）+ 信纸（纯 Pi JSON）。信封只在共享的 host↔backend 管道上；复用器靠 runtime 输出口身份知道寄信人，绝不裸投；宿主一张 id↔sheet 表双向用，会话与 sheet 1:1 | User 提出，讨论确认。[线协议](pi-harness-protocol.md) §2。〔已随 Pi 迁移到 qink-plugin-shell 改变（2026-12-15，线协议 v3）：信封是行首的**频道地址**（无 `/sessions/` 前缀，无空格整帧 = 公共频道）；宿主那张表是插件的频道表（`SidecarProcess`，地址 ↔ `SidecarChannel` 1:1）；分层与「绝不裸投」不变。〕 |
| Q17 | 会话开/关与握手放哪 | 走控制路由 `/process`，是复用器自己的控制面，不混进 Pi 信纸。取代 `_zu/session/*`、`_zu/hello` | User 同意。[线协议](pi-harness-protocol.md) §4.2。〔已随 Pi 迁移到 qink-plugin-shell 改变（2026-12-15）：开/关是 `/host` 的频道 op `channel.open` / `channel.close`（宿主 ↔ sidecar，sidecar-sdk 编排应答，复用器只给回调），状态经 `channel.state` 报告；`/process` 只剩握手 `hello`；`status` 删，终止裁决改读状态快照。「控制不混进 Pi 信纸」的裁决不变。〕 |
| Q18 | 扩展怎么承载 |  扩展保留 `_zu/*`，作为明确标记的扩展层，走会话路由 | User 同意。[线协议](pi-harness-protocol.md) §4.3 |
| Q19 | 登录环境怎么带到后端 | 整份登录 shell 的环境盖到后端继承的环境上，规则对标 VS Code：两边都有的以登录 shell 为准；宿主自定的两个键最后写；不采信 `XDG_RUNTIME_DIR`；`STEER_PI_NO_LOGIN_ENV=1` 可关 | User 决定「对标 VS Code 做法」。[进程模型](pi-harness-process-model.md) §6 |
| Q20 | 握手与版本校验 | 每次拉起后端自动发 `hello`；`protocolVersion` 不匹配就关停并停止自动重启，直到重启应用 | `hello` 的应答本来就是「进程就绪」信号。[传输](pi-harness-transport.md) §6 |
| Q21 | 会话页的 profile 怎么建 | QML 单例 `WebEngineProfile`，off-the-record | 与浏览器 sheet 隔离。Qt 6.12 对这种建法有弃用预告，指向的替代品是私有类，暂不跟随。[坑清单](pi-harness-pitfalls.md) §2 |
| Q22 | 自检分几层 | P 接测试桩，R 接真实后端，T 走退出路径，逐层可选 | 桩稳定；真实后端证明协议实现；T 覆盖最常见的生命周期路径。[传输](pi-harness-transport.md) §7 |
| Q23 | 怎么排查宿主的内存问题 | 用 AddressSanitizer 单独编一份应用，只用于排查 | 验收时的间歇段错误只有它能定位，表现与根因相距很远。[传输](pi-harness-transport.md) §7.1 |
| Q24 | 登录环境解析的耗时 | 暂时接受（本机 1.2 秒）。等真实的前端就位后按实际体验再定，跨启动缓存结果暂时不做 | User 决定 |
| Q25 | Markdown 用什么渲染 | markdown-it 管线，围栏渲染器可注册；原始 HTML 关闭，产物过 DOMPurify 〔v2 修订，见 Q48〕 | User 的要求：要能扩展到 LaTeX、SVG、mermaid，还要方便接 A2UI。A2UI 的渲染器也建立在 markdown-it 上。[前端](pi-harness-frontend.md) §6 |
| Q26 | 前端产物怎么进应用 | 前端产物是原生应用的构建输入：CMake 接线自动构建，`dist` 整目录打进 qrc，文件名固定 | `cmake --build` 不需要额外步骤；产物文件名可枚举才能逐文件嵌入。[前端](pi-harness-frontend.md) §3.1 |
| Q27 | 工具卡的事实从哪来 | Store 从 Pi 自己的数据派生：`result.details`、参数、Pi 追加的状态行；实时与快照同一个出口 | 参考实现的这些事实由 distro 提供，这条线上在 Pi 的原生数据里都有，整条消息落进会话文件所以重放也有。[前端](pi-harness-frontend.md) §4.3 |
| Q28 | 前端怎么验证 | 单测用 bun test；自检 P 组冒烟页面装载；浏览器开发夹具看界面；端到端自检用脚本化后端驱动真实页面 | bun 的测试环境与打包产物对 CommonJS 的互操作不一致，单测全绿也可能在真实引擎里启动即崩，必须在引擎里也验一次。[前端](pi-harness-frontend.md) §9 |
| Q29 | 正文字体 | Geist / Geist Mono 可变字体随包（SIL OFL 1.1，许可证同包） 〔v2 修订，见 Q48〕 | DESIGN §3.4；OFL 允许随包分发。两个 woff2 共约 141 kB |
| Q30 | 审批策略（approval policy） | 不实现：Pi 原生没有这个概念，User 决定不做；前端相关 UI 与 Store 动作移除。审批门本身保留（Pi 原生 select；Q44 已撤销） | User 决定 |
| Q31 | 菜单组件 | Radix UI DropdownMenu（MIT）+ 本仓库令牌样式；UI 以参考设计为参考但允许偏离 〔v2 修订，见 Q48〕 | User 决定「可以偏离参考 UI」；手搓菜单二级被祖先 overflow 裁剪、观感差 |
| Q47 | Composer 停靠栈（dock）：bar 归属、节语法、状态真源 | **bar 属于 Composer**：列宽单一真源 `COMPOSER_COLUMN`（820）只在 `session/composer/dock.tsx` 持有，节/输入组件不写 maxWidth/alignSelf；发丝线不挪（输入单元顶部），bar 堆在线上方。三节统一**折叠节语法**（摘要行 + 展开体 + 可选底栏，`section.tsx` 一处持有），proximity 阶梯（近→远 = 下→上）：排队 → 子代理结果（待引导的只读卡）→ 计划（plan × subagents 已合并为一节）；AskCard 不是 bar（阻塞作答归输入道）。**侧栏抽屉退役**：计划编辑/派发内迁展开体，run 转录走 Q46 只读页签（行头直达）；退场细化——计划节展开着时 when 变 false 仍保留（能力守恒），队列空即退场，结果节投影空即退场（不保留、并清 openSection）。**风琴**：`openSection` 单值（store/composer）即「至多一节展开」；queue/steer 入列同一笔 batch 展开队列（入列回执）。**状态归 store**（独立信号根，绝不落 views）：CM6 降为草稿的 view（doc→store 同值不写回；store→doc 经 setText 防回环 + IME composing 门；程序化写入进历史，⌘Z 后 store 跟随）；跨组件 ref 脚手架全删。**高度预算**：地板只看刚性开销（摘要+间距），底栏从体预算扣不否决展开（否则死点击）；bodyMax=min(240, max(96, 视口×35%−刚性开销−底栏))；bar 区无外层滚动（嵌套滚动结构上不可能）；极矮视口 bar 区退场、输入道永不裁剪。滚动条不画沿 Q32，截断渐隐沿菜单的 useScrollMore 共享 〔v2 修订，见 Q48〕 | User 三轮讨论 + mockup 对齐拍板（2026-12）：宽度不齐的根因是列宽无单一真源而非 bar 挂错父级；统一折叠式后侧栏的存在理由（bar 只是入口）消失，删它比修它的锚点几何更正确；风琴 + 自适应体帽让嵌套滚动不可能而非被测试兜住。dock 阶梯不公开为扩展位（上游 WidgetPlacement 闭合联合 + 零消费者），内部预留待上游支持。[规格](composer-dock.md)、[前端](pi-harness-frontend.md) §5.3 |
| Q32 | 滚动条与聚焦描边 | 全局不画滚动条（滚动能力保留）；任何元素不画聚焦 outline，键盘焦点用底色/下划线高亮 〔v2 修订，见 Q48〕 | User 决定「我讨厌滚动条」「永远不要让用户感受到这里有个边框」 |
| Q33 | 菜单交互 | 非模态（一次点击即切换）、宽度随内容自适应、内容截断时渐隐提示。〔v2：组件层换成 Base UI 1.9，Menu 与 Select 缺省同样是模态，组件层把 `modal={false}` 包成默认值，契约测试钉死〕 | User 要求按成熟 web 实践；Radix 默认 modal 导致「要点两次」【实测】 |
| Q34 | 围栏渲染器的信任模型与 SVG 的嵌入方式 | 渲染器产物是受信内容，不走消毒（v1 走 HTML 槽位：不进待消毒字符串，消毒与图片过滤之后放回）；`svg` 围栏按图片嵌入（`<img>` + data URL，平台级沙箱）；mermaid 产物直接内联，依赖库的 strict 级别，不再套第二层 SVG 消毒；渲染串行、失败退回代码。〔v2：管线没有 HTML 字符串阶段——围栏渲染器是 React 组件，产物直接是受信子树；svg 与 mermaid 两条不变〕 | 评审发现 svg 围栏被二次消毒成空；【实测】DOMPurify 的 SVG profile 剥掉 `<foreignObject>`，mermaid 节点标签全丢；按主流做法（`securityLevel: strict` + 内联 + 串行队列 + 失败退回纯文本），User 指示对齐参考实现 |
| Q35 | ask 提问的推送通道 | 走 Pi 原生 `entry_appended`（ask 扩展把问题写成 `zu.ask` 自定义条目）；协议 §4.3 的 `_zu/ask/create` 移除，保留 `pending`/`answer` 命令 | User 拍板（按推荐）。Pi RPC 没有 server→client 命令通道，按 Q13 不发明词汇；announce 本就落会话文件，与「文件是事实」一致 |
| Q36 | 子代理形态 | 保留进程内子 AgentSession 方案；mux 的空闲判定必须把 live 子代理运行计入 busy | User 拍板（按推荐）。官方示例的子进程方案与单进程 mux 的内存模型冲突；现谓词只看 `sleepable` + 未决界面请求，captain 空闲但子代理在跑时会被 45s 休眠误杀 |
| Q37 | 外壳通道（sheet 请外壳做事）的时机 | 提前，与扩展移植的交互阶段并行落地 | User 拍板（按推荐）。一处通道解锁多处功能：visualize 卡片的打开/对比、工具卡「打开文件」、`/new` `/clear` `/resume`、Markdown 链接。首个落地：`/quit` 关本 sheet（信号不带 id，页面只能说「关我」；会话文件保留） |
| Q38 | 共用状态目录 | 沿用共享（`~/.pi` 登录态本就刻意复用）；备选路线已放弃，双写风险随其退役消失 | User 拍板（按推荐） |
| Q39 | 搬运期间的 SDK 版本 | 保持 1.5.0 锁版，搬运完成后统一评估升级（重申 Q14）〔已由 Q52 升级到 1.10.0〕 | User 拍板（按推荐）。official.ts 的漂移门禁测试就是为升级时刻准备的 |
| Q40 | composer 粘贴图片并发送 | 纳入首版。这是新增能力而非移植： 明确拒绝图片块（`promptCapabilities.image=false`）。发送走 Pi 原生 `prompt`/`steer`/`follow_up` 的 `images` 字段（本线 runtime 已透传）；前端粘贴捕获、客户端降采样、附件 chips、转录图片渲染为新写 | User 提出。SDK `processImage` 按模型 `inputLimits.images.resize` 归一化（photon wasm 已随包）；图片 base64 落会话文件，重放经 `get_entries` 原生回读；模型 `input` 能力可做附件门控 |
| Q41 | 会话装载的加载播报 | 控制面新增装载进度通知（`op:"progress"`，先于 open 应答）；宿主经桥的 `bootState` 属性转发。**每个会话独立装载**：每次 attach 一律发 models + resources 两阶段，加载屏画播报清单（启动/模型目录/上下文/技能/扩展，带名单与耗时），会话横幅显示已装载清单（上下文/技能/警告/扩展名单默认展开，对齐 Pi TUI 启动横幅）——用户视角里每个对话都装载自己的资源，后端复用不泄漏到协议与 UI（无 new/resume 之分）。bootState 现值保留到下一次 attach 覆盖（warm 进程里 attach 早于页面连接，清空会让横幅永远空白）。模型目录预取从 composer 挂载提前到绑定。协议版本 1→2。**修订一（User 纠正初版）**：播报不挂在会话装载上——初版进入历史对话也播「Loading Skills…」被否。**修订二（User 对齐 Pi TUI）**：接受「Pi 的 resume 本来就重装载资源」后，resume 也显示已装载清单。**修订三（User：每会话独立装载）**：撤销 new/resume 区分（kind 字段移除）——从用户视角每个对话都是独立的、没有复用的资源，后端多路复用用户不关心。**修订四（User：恢复历史 ≠ 重新初始化）**：热重开（页签切回、页面重载，活 runtime 幂等 open）的加载屏不得回放上一轮装载的播报清单——bootState 保留现值原样流向加载屏，用户会看到「技能/上下文 ✓」以为在重装，实际只是快照飞行。页面侧拆两个消费面：播报清单（bootPhases）只画本次绑定后活到的阶段（订阅不回放现值；无活阶段时标题再看 bootFacts 有无——有事实即热重开画「正在恢复对话…」，无事实即从未装载过（新建会话/绑定后首帧）画「正在加载对话…」，恢复不得用在无历史可恢复处）；横幅事实（bootFacts）保留订阅即得现值、跨重连不清（它描述的是「本会话装载了什么」）。桥接口随之拆两订阅：onBootProgress（纯 NOTIFY 活流）/ onBootFacts（现值 + 增量）。已知降级：附着进行中页面重载，播报清单缺席（现值分不清在飞与陈旧），横幅事实不受影响 〔v2 修订，见 Q48〕 | User 拍板 + 三次演进。SDK 的 attach 是纯 await 链没有进度事件，插桩点在 harness 的 await 边界；启动语义归控制面（Pi 信纸保持纯净）。被否：`_zu/*` 事件行（破信纸纯净）、复用 setStatus/setWidget（语义错位）、resume 差异化呈现（User 最终定案：无复用）。[线协议](pi-harness-protocol.md) §4.2、[前端](pi-harness-frontend.md) §4.5。〔已随 Pi 迁移到 qink-plugin-shell 改变（2026-12-15）：`progress` 通知并入 `channel.state`（`state: "loading"` + `data.boot`），宿主不再经桥的 `bootState` 转发——频道句柄的 `stateData` 原样给页面，页面经 `@steer/plugin-shell` 订阅 `state` 事件；「先于 open 应答」「每个会话独立装载」两条不变，另加「`boot` 跨休眠保留」。〕 |
| Q42 | 用户消息导航 rail 的行为规格 | Clean-room 参数对齐：独立 agent 只提取行为规格（左 12/宽 24、10px 槽、山形 2.6/1.7/1.25/1 渲染夹 2、120/80ms 气泡宽限、320 宽两段预览 220 字两段、864px 宽度门、align-start 跳转、scroll-spy 取离视口顶最近提问），实现按本仓库原语/令牌/虚拟化 List 从头写，不搬参考源码；hover/focus 两源分离、List contentInset 口径是本线自增 〔v2 修订，见 Q48〕 | User 指示参考设计实现（截图 + 仓库）。照 Q34 先例（mermaid 参考 strict 做法）记参数对齐依据；规格提取与实现分离符合技术红线 Clean Room 条款。评审补记：pointer 触发的 focus 不算 focus 源（否则点过一次山形钉死、气泡关不掉）；tick 底色走 class 保 :focus-visible 高亮生效。演进补记：User 后定案 rail 恒显示——宽度门、左缘热区、overlay 伸出与收回宽限整套机制退役，恒显渲染只由「有无提问」门控，onEnabled 语义不变。[前端](pi-harness-frontend.md) §5.4 |
| Q43 | 品牌 tray 与桌面集成的产品语义 | macOS 应用图标一律走 bundle icns（Apple 网格 824/1024 留白，`script/gen-brand-icons.sh` 再生成），运行时禁用 `setWindowIcon`——Qt 在 macOS 会经 NSApp icon 覆盖 Dock/Cmd+Tab 图标，满幅 PNG 会顶掉网格留白版（main.cpp 已 `#ifndef Q_OS_MACOS` 限到 Windows/Linux）；tray 随窗口退出，不做菜单栏常驻——应用保持 quit on last window closed，关窗即退、托盘随之消失，「显示 Steer」只覆盖最小化/被遮挡两场景；常驻菜单栏需 `setQuitOnLastWindowClosed(false)` + 关窗改 hide，属行为变更，产品拍板前不做 | 评审 r2 nit 1。探针实证 setWindowIcon 前后 NSApp.applicationIconImage 变化（评审 r1 #1）；tray 寿命两轮评审确认非缺陷而是产品拍板项（评审 r2 #7），落册防再次追问 |
| Q44 | 工具审批门整体移除 | 撤销 Q30 的「审批门本身保留」：harness 不再挂 PermissionGate（`tool_call` 钩子上的三选项 select 门），非只读工具直接执行；pi-app 删审批卡（ApprovalCard）与工具卡启发式配对，扩展界面请求只剩 confirm/input/editor/select 四种（界面见 Q49）。依据：Pi 原生没有审批能力（官方 security.md：不在工具调用前征求批准），门是自建的应用层策略；产品决定不要这层 | User 指示（2026-12-01）。[线协议](pi-harness-protocol.md) §4.4、[前端](pi-harness-frontend.md) §7 随改 |
| Q45 | 子代理执行世代 | 一次执行一个 `execution` 世代：`begin()`（spawn 与 resume 的公共入口）每次铸一个新值（`node:crypto` 的 `randomUUID`），写进 `run.execution` 并钉在 live 条目上不可变，随终态落进 `subagents/index.json`。控制面：`abort(runId, execution?)` 与 `inject(runId, message, execution?)` 带了期望世代就与 live 条目严格比对，不匹配则**不中止、不改状态、不发消息**，只回原因（`stale execution for run <runId>: expected <期望值>, live <现值>`，无 live 条目时现值为 `(none)`）；不带则保持旧行为（兼容旧页面/旧模型）。终态面：`settle()` 是唯一写入点且入口就是闸门，`execute()` 的成功/招错两条路与 archive/dispose 级联都过同一道门，丢掉时记 `subagent terminal dropped: <from> for run <runId> execution <e> is superseded`。投影面：`list()` 只对 live 且还能停的行现算现给 `stopControl{runId, execution}`（落定行一律剥掉）。模型面：`dispatch` 的 abort/inject 透传 `execution`，拒受理以 `isError` 把原因回给模型；`list_agents` 行内报 `execution=` 现值（无则 `unknown`）与 ` [stoppable]` 标记。命令面：`_zu/subagents/abort` 透传 `execution`，拒受理回 `success: false` + 原因原话 | `runId` 不够用：`resume` 沿用它（重开的是同一个子代理会话文件），于是两代执行能并存于一条异步链上——迟到的 abort 会停掉后来者，迟到的终态会把过期状态/索引记录盖在新执行身上，主会话的模型还会读到一份过期结果。**闸门比条目引用（`live.get(runId) === entry`）而不是比世代值**：引用比对严格蕴含值比对（同值重铸也算换代），且不必为「值相等但条目已换」再留额外分支。**`stopControl` 是投影字段而不是持久字段**：它回答的是「这一代此刻可停」，只有管理器在 live 表上现算才为真；落进 `index.json` 就会随终态留下一个按不动也按得坏的钮（重启遗留行的 status 可能仍是 running 形状，靠 status 猜钮语义不确定）。stopControl / expectedExecutionId 的交互设计按 Clean Room 红线自行实现（只借设计，不抄代码）。[线协议](pi-harness-protocol.md) §4.3、`contracts/src/zu.ts`、`pi-harness/src/subagents.ts` |
| Q46 | 子代理会话怎么给只读页签：新造 RPC 通道，还是给它一条可路由的会话？ | **只读镜像会话**（read-only mirror，`pi-harness/src/subagent-mirror.ts`）：宿主用 sheetId `subsession:<captainId>/<runId>`，PiSessionSheet 的派生式原样透传，信封路由即 `/sessions/subsession:…`，控制面 `open` 的 `id` 同串——**宿主侧零改动，判别全在 harness**。镜像是 `SessionRuntime` 的只读实现：放行 `get_state`/`get_entries`/`get_messages`，写面（`prompt`、`steer`、`follow_up`、`abort`、`clear_queue`、`set_model`、`set_thinking_level`、`compact`、`set_session_name`、全部 `_zu/*`）统一回 `success: false` + `read-only subagent session`；数据源沿用 `SubagentManager.mirrorSource()` 的三源裁决（live 子会话 / 落定读转录文件 / 不可证显式失败），但给的是**原样会话面**（`SessionManager.getEntries()` + `session.subscribe(toWireEvent)`）而不是压扁的 `PlainMessage`。其余裁决：**硬闸**——含 `:` 的会话 id 一律不许进普通附着路（那条路找不到文件就 `SessionManager.create`，会在默认会话根下造出一条根本不存在的空会话，对齐「不创建占位 session」的纪律）；**不按需启动**——镜像只查询已活着的 captain，永远不为「看一眼子代理」把它拉起来（captain 休眠后自动退只读文件态）；**不进回收候选**——镜像表项在休眠与内存回收遍历里一律跳过（它是查看器，没内存代价，45s 休眠只会让只读页签在子代理长跑时莫名断流），`sleepable` 恒 true 只表示「随时可释放」，释放只由宿主的 `close` 驱动；**不级联**——`close`/释放只摘镜像自己的订阅，不碰 captain、不动那条 run（也不 `claim()`、不改 `collected`、不写索引）；**不污染被查看者**——事件只走镜像自己的出站口，不 bump captain 的 `lastActivityAt`，`markActive()` 对镜像是空操作；`status`/`activity` 从运行记录现算（`running` = `queued`/`running` 且未落定，`lastTurnFailed` = `run.status === "failed"`，`lastActiveAt` = `settledAt ?? startedAt`）；**重放语义照抄 captain**（本轮事件行缓存的窗口边界与 8 MiB 上限同口径，超限就弃重放并记日志）。**世代随挂**：镜像的订阅跟着子代理运行的**当前执行世代**走（Q45 的 `execution`），换代检测搭在复用器既有的 1s 活态心跳上（mux `tickActivity` → `SubagentMirror.liveState()` → `syncGeneration()`）——不新增计时器，也不让派发面反向钩住镜像，重挂时机与容器行活态的刷新时机天然同频。判据是「**该不该有订阅**」与「**现在有没有订阅**」比一比，故同拍必不抖，三种情形各动一次：换代（`resume` 开新一代，快照与事件流都跟到新一代）、排队→开跑（世代未变但子会话刚建出来，第一跳补挂第一代）、落定退成文件面（摘掉那条握着一个已 dispose 会话的死订阅，否则每个看过一遍的只读页签都漏一条子会话）。**重挂即弃旧一代的在途缓存**：旧一代的行对新一代没有意义，拿它们重放会画出两条不相干的消息头，页面靠 `get_entries` 快照重建。裁决暂时失败（换代窗口里旧会话已释、新会话未建）时订阅不动，下一拍再看。**被否：`SubagentManager` 在 `begin()`/`settle()` 上通知镜像重挂**（派发面凭空多一条指向查看器的边，没人看时也得带着它跑）；**被否：镜像自轮询**（第二个计时器，与活态心跳各走各的节奏，多一份唤醒） | 子会话本来就是真 Pi 会话（`SessionManager.create(captain.cwd, dir, { id: runId })`），页面要的富转录投影（EntryRow / 工具卡 / 思考块 / rail）只认 Pi 的条目与事件词汇——换成新的 `_zu/subagents/*` 读命令就得把投影重写一遍，也破了「信纸是纯 Pi、地址在信封上」的分层。**被否：新造一条只读 RPC 通道**（要么把控制语义混进 Pi 信纸，要么给页面再开一套消费者）；**被否：把 `_zu/subagents/transcript` 的压扁面升级成富对象**（等于在信纸里自造一种转录格式，与事件流两处真相）；**被否：把镜像地址塞进普通 attach 路**（造出占位空会话，且把它当普通会话去休眠/级联）。磁盘事实要先验形状再信（与 `readSettledRuns`、`subagentRunOf` 同一条纪律）：`run.sessionPath` 来自可陈旧可被手工改过的索引，所以解析出的转录必须按 **canonical 路径**落在 `subagentsRoot(stateDir)/<captainId>/` 之下（两侧 realpath，符号链接算越界，不做字符串前缀碰运气），后缀兜底解析出来的路径同样过这一关；地址段还先拒 `.`/`..`——这与「记录里的 captainId 与地址相符」是两道独立的闸，一道管磁盘事实、一道管名册事实，不合并。**镜像计入 `liveRuntimeCount`（有只读镜像在 = 复用器不自判空闲退出）的理由是失败安全，不是资源偏好**：只读页没有再发命令的通路——captain 会话页靠用户下一次 `send` 触发重 open、后端自动拉起，只读页既不 send 也无 retry 入口，后端一旦因空闲退出，那张页签就**静默搁浅**成打开那一刻的快照，用户除了切走再切回（重载）没有恢复动作。镜像也不进休眠/回收候选：它是查看器，没有内存代价，唯一代价是一个事件订阅，而掉事件流的代价由用户承担。《线协议》§4.1、§4.2（open/close/status/activity 四行）、`pi-harness/src/subagent-mirror.ts`、`pi-harness/src/subagents.ts`（`SubagentManager.mirrorSource()`、`createSubagentMirrorResolver()`）。**交付边界**：页面侧的只读形态呈现（藏 composer 等）与宿主的 `subsession` kind 注册不在本裁决范围。**宿主承载（后续已落地）**：kind `subsession`（web-app 承载 / restore never / graceful 2000）、graceful 轻量释放（不查 status、不问用户，`close(镜像地址)` 只释镜像表项——**绝不 drain captain**）、focus-or-create 幂等（路由表按 id 与桥 1:1，同一条 run 恒一个页签）；页面侧只读形态（已落地）：判据是桥的 `readOnly`（`PiSessionBridge.readOnly` → 页面 `sessionReadOnly`，页面不解析地址）；composer 那一整块**不渲染**（非 disabled、无「只读」横幅），elicitation 弹层与 pane 级图片 drop 一并让位；转录侧全留；自动预取（斜杠命令/模型与档位目录/待答/计划/名册）一条不发，标题也不写桥。名册行改为整条直达：点行头 → `ShellBridge.openSubagentSheet` → `ShellStore.openSubsessionSheet`。压扁的 `_zu/subagents/transcript` 随之整条退役。〔已随 Pi 迁移到 qink-plugin-shell 改变（2026-12-15）：sheet id `subsession:<captainId>/<runId>` 不变，但**频道地址**是它去前缀的 `<captainId>/<runId>`（宿主通用规则），信封上就是这一串（无 `/sessions/subsession:` 前缀）；硬闸从「含 `:`」改为「含 `/`」（uuid 不含 `/`），恰好两段才认镜像；`get_state` 恒带 `readOnly: true`，页面据此走只读形态（不再由宿主喂 `readOnly` 属性）；宿主承载是通用 `WebAppSheet`（manifest surface `readOnly: true` 派生不计 unread / 终止不问用户），kind 注册与「不 drain captain」不变；`status`/`activity` 改为 `channel.state` 的 `data.live`，从运行记录现算的口径不变。〕 |
| Q48 | 会话页 v2 的界面层与 Markdown 选型（2026-12） | 界面按 **shadcn/ui**（base-nova 风格，Base UI 1.9 底座，MIT）的设计语言重做，不复刻参考设计；Markdown 换 **Streamdown**（Apache-2.0）加 remark/rehype 管线，高亮是自写的 Shiki 插件（精选 53 种语言进固定的 `shiki.js`），mermaid 12.4.1 经自有围栏渲染器，KaTeX 输出 HTML 并随包带字体；字体取 npm 包资产 `@fontsource-variable/geist` 与 `geist-mono`（OFL-1.1）；图标 `lucide-react`（ISC）。**保留 v1 的五处交互**（W5 评审）：user 气泡的表面样式、导航 rail、批注放在 composer、composer 的无边框外观与选择器位置、暂存逐行可见。应用入口不包 StrictMode（Base UI 1.9 在开发模式双重挂载下会把对话框嵌套计数算错） | 目的：统一 UI 视觉、提升界面审美，功能一项不丢。pi-app 豁免于全应用的视觉统一，令牌自成一套。被修订的旧裁决：Q2（不复刻参考界面）、Q25（Markdown 管线）、Q29（字体来源）、Q31（组件层）、Q32（聚焦描边：shadcn 件带 focus ring，composer 编辑器仍无框无环）、Q41（会话横幅撤，已装载清单成为转录开头的一块内容「装载块」，页脚的装载钮是它的入口）、Q47（暂存不再折叠）。规格全文见 [pi-app-v2-design.md](pi-app-v2-design.md) |
| Q49 | pi-app 不设对话框（2026-12） | 凡是要用户当场回应的请求——`ask_user_question` 的提问、扩展的 confirm / select / input / editor——都是对话的一部分：共用一组对话原语 `prompt-card`，画在转录末尾（计划面板与输入区之上），排版与对话正文同刻度。`AlertDialog` 与 `Questionnaire` 退役；看图面随后也改为就地展开的查看器（`image-viewer`：开在消息的缩略图行下方，不盖住页面）——`Dialog` 一并退役，pi-app 没有对话框。理由：对话框把一次应答从对话里拎出去，遮住上下文、打断阅读位置，用户要去找弹层；卡片留在对话流里，问的是什么、答了什么都有前后文。 |
| Q50 | 后台 bash（2026-12） | Pi 1.5.0 只有前台 `bash`，没有后台执行。新增三个扩展工具与内置 `bash` 并存、不改它：`background_bash`（独立进程树起 shell，立即返回每会话自增的短 id `bg-N`，输出落 `<stateDir>/tasks/<sessionId>/bg-N.log`，单任务 16 MiB 封顶后只排空不写盘）、`task_output`（模型侧每任务一个读游标，`wait` 最多阻塞 60 秒，单次返回 16–64 KiB）、`task_stop`（SIGTERM，宽限 1 秒后 SIGKILL；Windows 没有进程组也没有优雅终止，走 `taskkill /F /T` 整树强杀）。裁决：**不加参数给 `bash`**——前台路径零回归风险，工具描述也让模型一眼分清「等结果」与「放后台」；**任务不跨 sidecar 进程存活**（进程退出全杀，新进程把索引里残留的 running 改判 killed）——不留孤儿进程、不占磁盘，代价是会话休眠满 60 秒且无人再碰时进程退出、任务随之终止；**不计入忙**——会话可以带着在跑的任务休眠，这正是本能力的目的之一，与 Q36（子代理在跑不休眠）刻意相反；子代理拿不到这三个工具（任务归属主会话）；**页面拉而不是推**——控制面与会话事件共用一条管道，逐块推输出是洪水，`_zu/tasks/read` 是一次文件区间读。同会话最多 8 个任务在跑，索引只留最近 30 条。**落定以 close 为准，但 exit 之后只等一个排空宽限（8 秒）**——命令自己退了、它起的子进程还握着管道写端时（`cmd &`），close 迟迟不来，宽限到点就按 shell 的退出码落定（记录不再卡在 running、完成通知照发、名额释放）；仍握着管道的子孙进程 POSIX 上留在进程组里，进程退出清理时一并收，Windows 上 shell 退出后树的根已不在、taskkill 够不着（SDK 同样的限制）。shell 的 spawn 选项与 SDK 前台 bash 同款：`detached` 按 win32 闸、恒设 `windowsHide`，免得每次起任务弹控制台窗口。 |
| Q51 | 有界前台 bash（2026-12） | 修订 Q50「不加参数给 bash」：前台 `bash` 改成有界等待 + 超时自动转后台。同名扩展工具覆盖内置 `bash`（`pi-harness/src/bounded-bash.ts`；pi 扩展文档允许同名注册替换内置，沿用 `createBashToolDefinition` 的输出/流式/截断/壳设置与 PI_* 环境契约）：默认前台等待预算 120s（`timeout` 参数按秒可覆盖、上限 600s）；预算内退出按正常 bash 结果返回；到点仍在跑**不杀进程**，把未公告前台任务（内部号 `fg-M`，不列清单/不落索引/不发事件）`promote` 为正式后台任务（领 `bg-N`、改输出文件名、落索引、发 started、进任务卡，复用 Q50 管理器），返回 `Command did not complete within its Ns timeout and was moved to the background (ID: bg-N)` + 输出文件 + `task_output`/`task_stop` 指引，本轮继续；首 token 为 `sleep` 的命令不转后台、到点硬超时杀掉，前台 `sleep` ≥25s 启动前拒绝（对齐 ZCode / Claude Code）；abort 立即 SIGKILL 进程树；未公告任务不占 8 个后台名额。子代理与 `zu dispatch` 没有后台任务面，走硬超时模式（同默认/上限，到点杀进程并返回带部分输出的超时错误）。壳设置由 runtime/subagents/headless 在 services 建出后回填。前端 `bash` 条件注册 `BackgroundCard`（`details.task` 形状合法才走后台卡，普通结果仍走通用工具行）。Q50 其余语义（bg-N 每会话自增、任务不跨进程、不计入忙、最多 8 个后台任务、拉取式预览）不变。 |

| Q52 | Pi SDK 升级到 1.10.0（2026-12） | 1.5.0 → 1.10.0 一次升级（跨 1.6.x–1.10.x；`pi-coding-agent` / `pi-tui` / `contracts` 同锁 1.10.0，`typebox` 仍随 SDK 钉 1.3.27）。适配：1.8.0 `getShellConfig()` 的 Windows `env` 传输接入 `BackgroundTaskManager`（命令走 `SHELL_COMMAND_ENV_VAR`，不拼 args）；所有 `createAgentSessionServices` 传 `packageCommandOutput: "capture"` + `onPackageProgress`（git/npm 输出不进 sidecar stdout，进度走日志）；sidecar/headless/auth 在退出前等 `ModelRuntime.settleCredentialWrites()`（OAuth 刷新写回完成）；系统提示 1.9.1+ 的 `model` 章节归 `system_prompt`，`!!` 的 `bashExecution.excludeFromContext` 对齐 SDK 上下文估算；1.6.0 起 `pi-ai` lazyStream 原生按 signal 分类 abort，退役 `abort-classification` 守卫；测试与隔离清单同步（OpenAI Codex 显示名、版本断言、Qwen 分计划环境变量、入队图片用合法 PNG——1.5.1+ 会按图片归一化）。RPC 线类型与内置扩展列表未变，codemode 仍不支持（Q2.6）。 | 逐版比对 1.6–1.10 的 changelog/发布包 d.ts 与实现后的完整落地；`bun run typecheck`、`bun run test` 与真 SDK 回归通过。 |

## 2. 被否掉的路径

### 2.1 CopilotKit

它和两条约束都不符：

- **许可**。把自定义 agent 直接挂进前端的入口 `selfManagedAgents`，官方文档写明属于 CopilotKit Intelligence 的 Enterprise plan，生产使用需要谈许可。同形的 `agents__unsafe_dev_only` 写明只用于本地开发。【文档】
- **传输**。免费路径是前端经 CopilotKit Runtime 连接 agent，而 Runtime 是挂在应用服务器上的 HTTP 请求处理器，与「仅 IPC、不引入 HTTP 和 WebSocket」冲突。【文档】

代码包本身是 MIT，但「免费商用」这条红线不能只看代码许可。

### 2.2 AG-UI

AG-UI 本身没有问题：1.0.5，MIT，31 种事件，审批是一等语义。【类型定义】

否掉的理由是渲染层自持之后，前端不再需要它。在 Pi 事件和界面之间再插一层协议，只是多一次改写。

### 2.3 assistant-ui

全系 MIT，本来的角色是渲染层。Q2 改成复刻参考界面之后它不合适了（v2 之后界面以 shadcn/ui 为基准、Markdown 以 remark/rehype 为基，否决理由照样成立，见 Q48）：

- **模型不对应。** 参考设计的转录是行模型，assistant-ui 是消息加部件。界面要照参考组件搬，接它等于在中间再立一层翻译，而它的现成组件一个都用不上。
- **Markdown 另有要求。** 它的 Markdown 走 react-markdown；要扩展到 LaTeX、SVG、mermaid 并方便接 A2UI，建在 markdown-it 上更顺。

### 2.4 ACP

最初的定位是「ACP 的信封，Pi 原生事件做负载」。

核对 Pi 1.5.0 的发布包时发现，Pi 自带的 RPC 模式本身就是 stdin 与 stdout 上的 JSON 行协议：34 种命令、带 `id` 的应答、事件的线上形式、扩展界面的请求与应答，都有定义。既然 Pi 自己的词汇够用，按 Q13 就不再引入 ACP。

ACP 的结构化权限请求比 Pi 的宽。按 Q15 不引入它。Q30 曾以 Pi 的 `select` 三选项自建审批门，Q44 已整体移除，见[线协议](pi-harness-protocol.md) §4.4。

### 2.5 其他

| 路径 | 结论 | 原因 |
|---|---|---|
| 把 Node 以共享库嵌入 Qt 进程 | 不采用 | 崩溃域变成整个界面；嵌入接口的破坏性变更不提前通知；收益都能在独立进程里拿到 |
| 把 Pi 放进 WebEngine 页面 | 不可行 | Pi 需要同步读文件、运行时加载扩展、起子进程，浏览器都没有 |
| 一会话一进程、常驻 | 不采用 | 内存随打开的会话数线性增长 |
| HTTP 或 WebSocket | 不采用 | 与「仅 IPC」的约束冲突 |

### 2.6 codemode 不支持

**原因。** codemode 不是普通扩展：它要在 QuickJS worker 里执行模型生成的脚本，运行时依赖 `quickjs.wasm`，还需要一条把 worker 入口与 wasm 一起打进宿主的打包 seam。pi 只在自家 CLI 的产物里准备这条路径：发布包里的 `bun-binary` worker specifier 指向 `src/extensions/codemode/worker.ts`，而该源码不在 npm 发布物中；上游 1.10.0 仍未导出 `setEmbeddedQuickJSWasmPath`，第三方 SDK / Bun 单文件宿主没有公开途径指定 wasm 路径与 worker 入口。同类宿主同样不加载 codemode，Steer 取同一结论。

**现状。** `official.ts` 不注册 codemode（`KNOWN_UNPACKAGED_BUILTINS`），构建不拷贝 `quickjs.wasm`，会话的工具清单与系统提示都不会出现 codemode。用户在 `~/.pi/agent/settings.json` 的 `defaultTools` 里写 `+codemode` 时，Pi 的装载器会把未知工具名静默丢弃：会话照常建立，模型既看不到也不可调用。

**复查条件。** 上游导出 wasm 路径注入，并给出第三方宿主可用的 worker 入口与打包方案后再评估接回；只导出 wasm 路径而 worker specifier 仍指向未发布源码不算可用。升级 SDK 时 `pi-harness/src/official.test.ts` 的漂移门禁会提醒重看这份登记。

## 3. 仍然待定

| 问题 | 现状 |
|---|---|
| Pi SDK 后续升级 | 现锁 1.10.0（Q52）。项目偏好最新稳定版，下次升级前先读 changelog 与官方漂移门禁 |
| Linux 上的登录环境解析 | 代码路径已经具备，对标 VS Code 的做法（它在 macOS 和 Linux 上都做）。没有实测 |
| 会话页 profile 的建法 | Qt 6.12 预告 QML 的 `WebEngineProfile {}` 将被弃用，替代品是私有类。等公开路径真的移除时再定 |
| sheet 应用怎么请外壳做事 | 打开别的 sheet、用外部应用打开链接、在编辑器里打开文件。页面里的应用自己管理自己，这几件只有外壳能做；外壳还没有给 sheet 应用的通道。外壳通道落地了一部分（打开链接、打开文件、聚焦会话——Markdown 链接与工具卡的「打开文件」已经接上）；会话与视图的通道还没有，依赖它的 composer `/new` `/clear` `/resume` 仍不画。[前端](pi-harness-frontend.md) §5.3 |
| A2UI 的传输通道 | 接缝已留：Markdown 的围栏注册表、Store 的 custom 条目与扩展事件流。接入时对齐 remark / rehype 的大版本（v2 的管线基座是 Streamdown 加 remark/rehype，已无 markdown-it） |

## 4. 我选的默认，可以否决

| 问题 | 默认 |
|---|---|
| 仓库布局 | 根目录 `pi-app/`、`pi-harness/`、`contracts/` 三个目录，理由见[架构](pi-harness-architecture.md) §4 |
| 与 Pi 自带 `RpcClient` 的兼容 | 无路由前缀的行落到默认会话 |
| 休眠与回收的数值 | 45 秒、60 秒、512 MB |
| 大块内容的读取通道 | 首版不做，保留为预案 |
| 项目信任（信任对话框落地前） | 项目里有需要信任的本地资源、又没有已保存的决定时，按未信任处理，不加载项目本地扩展。沿用无界面行为，不默认信任。[进程模型](pi-harness-process-model.md) §6 |
| 登录 shell 的解析方式 | 用户的登录 shell（`$SHELL`）加 `-i -l -c`，超时 10 秒，失败时沿用当前环境。[进程模型](pi-harness-process-model.md) §6 |
| 协议版本不匹配时 | 关停后端，本次运行内不再自动重启。[传输](pi-harness-transport.md) §6 |
| 远程图片 | 模型输出的 `<img>` 默认不发网络请求：远程地址可以当追踪信标。[前端](pi-harness-frontend.md) §6 |
| 模型内容不出网的强制性保证 | 目前靠各处过滤（`<img>` 来源、svg 围栏的图片沙箱）。mermaid 图源里的 CSS 指令仍能让页面发请求（[坑清单](pi-harness-pitfalls.md) §1 第 11 条）。候选方案是给会话页加 CSP，要先确认 qrc 来源下 `'self'` 的匹配与开发模式的差异，待决策 |

## 4. OpenIDEA 集成：已全量移除（feat/pr_remove_openidea）

P0 曾以「独立顶层窗口承载上游 workbench + openidea-server sidecar 薄中继」形态集成 OpenIDEA。
经多轮迭代后决定**全量移除**（前端、后端、中继、构建/打包/门禁脚本一个不留）：
窗口形态与 Steer 自身的 sheet/画布体系重复，最贵的胶水全在为整窗 chrome 服务；
人看的代码界面改走自建 workspace sheet（纯原生 fs + 客户端 CM6/shiki），
IDEA 式 Git 视图以 clean-room 方式重新实现；agent 的 IDE 级语义工具（LSP/索引/诊断）
不内置——pi 本身支持 MCP，用户可在自己环境配置（OpenIDEA 自带 `--mcp-stdio` 无头 MCP 服务）。

决策全过程、实测事实与知识归档见 [openidea-removal.md](openidea-removal.md)。

