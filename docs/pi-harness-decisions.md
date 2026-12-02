# pi-harness 集成：决策记录

> 每条按「问题、裁决、依据」记录。依据的细节在各专题文档里。

## 1. 选型

| # | 问题 | 裁决 | 依据 |
|---|---|---|---|
| Q1 | 会话界面用什么渲染 | Qt WebEngine 里的 Web 页面，不用 QML 原生 | User 决定。富文本生态和生成式界面都靠 Web，而 WebEngine 已经在进程里 |
| Q2 | 前端用什么库 | React、TypeScript、Vite、Tailwind CSS，基于 signals 的 Store；界面照  的对话界面复刻，不用 assistant-ui | User 决定复刻  的界面。assistant-ui 的部件模型与它的行模型不对应，接它只是多一层翻译；Markdown 另有要求，见 Q25。[前端](pi-harness-frontend.md) §2 |
| Q3 | 用不用 CopilotKit | 不用 | §2.1 |
| Q4 | 用不用 AG-UI | 不用。一个生态能解决的事，不引入第二个生态 | User 决定 |
| Q5 | Pi 运行时放在哪 | 独立进程，Bun 单文件 | [进程模型](pi-harness-process-model.md) §4 |
| Q6 | 线协议用什么 | Pi 自带的 RPC 协议做负载；寻址在路由层，控制面走 `/process`，扩展 `_zu/*` | [线协议](pi-harness-protocol.md) §1 |
| Q7 | 后端起几个进程 | 一个进程承载全部会话，按需启动 | [进程模型](pi-harness-process-model.md) §3 |
| Q8 | 一个 turn 一个进程 | 否决 | [进程模型](pi-harness-process-model.md) §4.3 |
| Q9 | 页面与宿主之间走什么 | QWebChannel | [传输](pi-harness-transport.md) §1 |
| Q10 | 后端源码放哪 | 搬进本仓库 | [架构](pi-harness-architecture.md) §4 |
| Q11 | 首版带不带  的扩展 | 带：子代理、待办计划、结构化提问、产出物 | User 决定。这部分基本是搬运 |
| Q12 | 扩展的命名空间 | `_zu/*`，纪念祖冲之对 Pi 的贡献 | User 决定 |
| Q13 | 设计私有约定时的原则 | Pi 有自有词汇的用 Pi 的；Pi 没有的先在成熟协议里找原型；不自己发明 | User 决定。[线协议](pi-harness-protocol.md) §3 逐项列了原型 |
| Q14 | Pi SDK 版本 | 暂时锁定 1.5.0，减少搬运的变量 | User 决定 |
| Q15 | 纪律：不引入 ACP 的事件和词汇 | Pi 原生的事件和词汇已经够用，许多 Pi 发行版验证过。审批也用 Pi 的 `select` | User 决定 |
| Q16 | 寻址与负载分层 | 仿网络分层：信封（路由前缀 `/sessions/<id>`）+ 信纸（纯 Pi JSON）。信封只在共享的 host↔backend 管道上；复用器靠 runtime 输出口身份知道寄信人，绝不裸投；宿主一张 id↔sheet 表双向用，会话与 sheet 1:1 | User 提出，讨论确认。[线协议](pi-harness-protocol.md) §2 |
| Q17 | 会话开/关与握手放哪 | 走控制路由 `/process`，是复用器自己的控制面，不混进 Pi 信纸。取代 `_zu/session/*`、`_zu/hello` | User 同意。[线协议](pi-harness-protocol.md) §4.2 |
| Q18 | 扩展怎么承载 |  扩展保留 `_zu/*`，作为明确标记的扩展层，走会话路由 | User 同意。[线协议](pi-harness-protocol.md) §4.3 |
| Q19 | 登录环境怎么带到后端 | 整份登录 shell 的环境盖到后端继承的环境上，规则对标 VS Code：两边都有的以登录 shell 为准；宿主自定的两个键最后写；不采信 `XDG_RUNTIME_DIR`；`STEER_PI_NO_LOGIN_ENV=1` 可关 | User 决定「对标 VS Code 做法」。[进程模型](pi-harness-process-model.md) §6 |
| Q20 | 握手与版本校验 | 每次拉起后端自动发 `hello`；`protocolVersion` 不匹配就关停并停止自动重启，直到重启应用 | `hello` 的应答本来就是「进程就绪」信号。[传输](pi-harness-transport.md) §6 |
| Q21 | 会话页的 profile 怎么建 | QML 单例 `WebEngineProfile`，off-the-record | 与浏览器 sheet 隔离。Qt 6.12 对这种建法有弃用预告，指向的替代品是私有类，暂不跟随。[坑清单](pi-harness-pitfalls.md) §2 |
| Q22 | 自检分几层 | P 接测试桩，R 接真实后端，T 走退出路径，逐层可选 | 桩稳定；真实后端证明协议实现；T 覆盖最常见的生命周期路径。[传输](pi-harness-transport.md) §7 |
| Q23 | 怎么排查宿主的内存问题 | 用 AddressSanitizer 单独编一份应用，只用于排查 | 验收时的间歇段错误只有它能定位，表现与根因相距很远。[传输](pi-harness-transport.md) §7.1 |
| Q24 | 登录环境解析的耗时 | 暂时接受（本机 1.2 秒）。等真实的前端就位后按实际体验再定，跨启动缓存结果暂时不做 | User 决定 |
| Q25 | Markdown 用什么渲染 | markdown-it 管线，围栏渲染器可注册；原始 HTML 关闭，产物过 DOMPurify | User 的要求：要能扩展到 LaTeX、SVG、mermaid，还要方便接 A2UI。A2UI 的渲染器也建立在 markdown-it 上。[前端](pi-harness-frontend.md) §6 |
| Q26 | 前端产物怎么进应用 | 前端产物是原生应用的构建输入：CMake 接线自动构建，`dist` 整目录打进 qrc，文件名固定 | `cmake --build` 不需要额外步骤；产物文件名可枚举才能逐文件嵌入。[前端](pi-harness-frontend.md) §3.1 |
| Q27 | 工具卡的事实从哪来 | Store 从 Pi 自己的数据派生：`result.details`、参数、Pi 追加的状态行；实时与快照同一个出口 |  的这些事实由 distro 提供，这条线上在 Pi 的原生数据里都有，整条消息落进会话文件所以重放也有。[前端](pi-harness-frontend.md) §4.3 |
| Q28 | 前端怎么验证 | 单测用 bun test；自检 P 组冒烟页面装载；浏览器开发夹具看界面；端到端自检用脚本化后端驱动真实页面 | bun 的测试环境与打包产物对 CommonJS 的互操作不一致，单测全绿也可能在真实引擎里启动即崩，必须在引擎里也验一次。[前端](pi-harness-frontend.md) §9 |
| Q29 | 正文字体 | Geist / Geist Mono 可变字体随包（SIL OFL 1.1，许可证同包），与  的 sheet 字面一致 |  DESIGN §3.4；OFL 允许随包分发。两个 woff2 共约 141 kB |
| Q30 | 审批策略（approval policy） | 不实现：Pi 原生没有这个概念，User 决定不做；前端相关 UI 与 Store 动作移除。审批门本身保留（Pi 原生 select；Q44 已撤销） | User 决定 |
| Q31 | 菜单组件 | Radix UI DropdownMenu（MIT）+ 本仓库令牌样式；UI 以  为参考但允许偏离 | User 决定「可以偏离  的 UI」；手搓菜单二级被祖先 overflow 裁剪、观感差 |
| Q32 | 滚动条与聚焦描边 | 全局不画滚动条（滚动能力保留）；任何元素不画聚焦 outline，键盘焦点用底色/下划线高亮 | User 决定「我讨厌滚动条」「永远不要让用户感受到这里有个边框」 |
| Q33 | 菜单交互 | 非模态（一次点击即切换）、宽度随内容自适应、内容截断时渐隐提示 | User 要求按成熟 web 实践；Radix 默认 modal 导致「要点两次」【实测】 |
| Q34 | 围栏渲染器的信任模型与 SVG 的嵌入方式 | 渲染器产物是受信内容，走槽位（不进待消毒字符串，消毒与图片过滤之后放回）；`svg` 围栏按图片嵌入（`<img>` + data URL，平台级沙箱）；mermaid 产物直接内联，依赖库的 strict 级别，不再套第二层 SVG 消毒；渲染串行、失败退回代码 | 评审发现 svg 围栏被二次消毒成空；【实测】DOMPurify 的 SVG profile 剥掉 `<foreignObject>`，mermaid 节点标签全丢；参考  的做法（`securityLevel: strict` + 内联 + 串行队列 + 失败退回纯文本），User 指示对齐参考实现 |
| Q35 | ask 提问的推送通道 | 走 Pi 原生 `entry_appended`（ask 扩展把问题写成 `zu.ask` 自定义条目）；协议 §4.3 的 `_zu/ask/create` 移除，保留 `pending`/`answer` 命令 | User 拍板（按推荐）。Pi RPC 没有 server→client 命令通道，按 Q13 不发明词汇；announce 本就落会话文件，与「文件是事实」一致 |
| Q36 | 子代理形态 | 保留  的进程内子 AgentSession 方案；mux 的空闲判定必须把 live 子代理运行计入 busy | User 拍板（按推荐）。官方示例的子进程方案与单进程 mux 的内存模型冲突；现谓词只看 `sleepable` + 未决界面请求，captain 空闲但子代理在跑时会被 45s 休眠误杀 |
| Q37 | 外壳通道（sheet 请外壳做事）的时机 | 提前，与扩展移植的交互阶段并行落地 | User 拍板（按推荐）。一处通道解锁多处功能：visualize 卡片的打开/对比、工具卡「打开文件」、`/new` `/clear` `/resume`、Markdown 链接。首个落地：`/quit` 关本 sheet（信号不带 id，页面只能说「关我」；会话文件保留） |
| Q38 | 与  共用状态目录 | 沿用共享（`~/.pi` 登录态本就刻意复用）； 路线已放弃，双写风险随其退役消失 | User 拍板（按推荐） |
| Q39 | 搬运期间的 SDK 版本 | 保持 1.5.0 锁版，搬运完成后统一评估升级（重申 Q14） | User 拍板（按推荐）。official.ts 的漂移门禁测试就是为升级时刻准备的 |
| Q40 | composer 粘贴图片并发送 | 纳入首版。这是新增能力而非移植： 明确拒绝图片块（`promptCapabilities.image=false`）。发送走 Pi 原生 `prompt`/`steer`/`follow_up` 的 `images` 字段（本线 runtime 已透传）；前端粘贴捕获、客户端降采样、附件 chips、转录图片渲染为新写 | User 提出。SDK `processImage` 按模型 `inputLimits.images.resize` 归一化（photon wasm 已随包）；图片 base64 落会话文件，重放经 `get_entries` 原生回读；模型 `input` 能力可做附件门控 |
| Q41 | 会话装载的加载播报 | 控制面新增装载进度通知（`op:"progress"`，先于 open 应答）；宿主经桥的 `bootState` 属性转发。**每个会话独立装载**：每次 attach 一律发 models + resources 两阶段，加载屏画播报清单（启动/模型目录/上下文/技能/扩展，带名单与耗时），会话横幅显示已装载清单（上下文/技能/警告/扩展名单默认展开，对齐 Pi TUI 启动横幅）——用户视角里每个对话都装载自己的资源，后端复用不泄漏到协议与 UI（无 new/resume 之分）。bootState 现值保留到下一次 attach 覆盖（warm 进程里 attach 早于页面连接，清空会让横幅永远空白）。模型目录预取从 composer 挂载提前到绑定。协议版本 1→2。**修订一（User 纠正初版）**：播报不挂在会话装载上——初版进入历史对话也播「Loading Skills…」被否。**修订二（User 对齐 Pi TUI）**：接受「Pi 的 resume 本来就重装载资源」后，resume 也显示已装载清单。**修订三（User：每会话独立装载）**：撤销 new/resume 区分（kind 字段移除）——从用户视角每个对话都是独立的、没有复用的资源，后端多路复用用户不关心 | User 拍板 + 三次演进。SDK 的 attach 是纯 await 链没有进度事件，插桩点在 harness 的 await 边界；启动语义归控制面（Pi 信纸保持纯净）。被否：`_zu/*` 事件行（破信纸纯净）、复用 setStatus/setWidget（语义错位）、resume 差异化呈现（User 最终定案：无复用）。[线协议](pi-harness-protocol.md) §4.2、[前端](pi-harness-frontend.md) §4.5 |

| Q42 | 用户消息导航 rail 参考  ConversationTurnNavigator | Clean-room 参数对齐：独立 agent 只提取行为规格（左 12/宽 24、10px 槽、山形 2.6/1.7/1.25/1 渲染夹 2、120/80ms 气泡宽限、320 宽两段预览 220 字两段、864px 宽度门、align-start 跳转、scroll-spy 取离视口顶最近提问），实现按本仓库原语/令牌/虚拟化 List 从头写，不搬参考源码；hover/focus 两源分离、List contentInset 口径是本线自增 | User 指示参考  设计实现（截图 + 仓库）。照 Q34 先例（mermaid 参考  strict）记参数对齐依据；规格提取与实现分离符合技术红线 Clean Room 条款。评审补记：pointer 触发的 focus 不算 focus 源（否则点过一次山形钉死、气泡关不掉）；tick 底色走 class 保 :focus-visible 高亮生效。[前端](pi-harness-frontend.md) §5.4 |

| Q43 | 品牌 tray 与桌面集成的产品语义 | macOS 应用图标一律走 bundle icns（Apple 网格 824/1024 留白，`script/gen-brand-icons.sh` 再生成），运行时禁用 `setWindowIcon`——Qt 在 macOS 会经 NSApp icon 覆盖 Dock/Cmd+Tab 图标，满幅 PNG 会顶掉网格留白版（main.cpp 已 `#ifndef Q_OS_MACOS` 限到 Windows/Linux）；tray 随窗口退出，不做菜单栏常驻——应用保持 quit on last window closed，关窗即退、托盘随之消失，「显示 Steer」只覆盖最小化/被遮挡两场景；常驻菜单栏需 `setQuitOnLastWindowClosed(false)` + 关窗改 hide，属行为变更，产品拍板前不做 | 评审 r2 nit 1。探针实证 setWindowIcon 前后 NSApp.applicationIconImage 变化（评审 r1 #1）；tray 寿命两轮评审确认非缺陷而是产品拍板项（评审 r2 #7），落册防再次追问 |
| Q44 | 工具审批门整体移除 | 撤销 Q30 的「审批门本身保留」：harness 不再挂 PermissionGate（`tool_call` 钩子上的三选项 select 门），非只读工具直接执行；pi-app 删审批卡（ApprovalCard）与工具卡启发式配对，扩展界面请求只剩对话框（confirm/input/editor/select）。依据：Pi 原生没有审批能力（官方 security.md：不在工具调用前征求批准），门是自建的应用层策略；产品决定不要这层 | User 指示（2026-12-01）。[线协议](pi-harness-protocol.md) §4.4、[前端](pi-harness-frontend.md) §7 随改 |
| Q45 | 子代理执行世代 | 一次执行一个 `execution` 世代：`begin()`（spawn 与 resume 的公共入口）每次铸一个新值（`node:crypto` 的 `randomUUID`），写进 `run.execution` 并钉在 live 条目上不可变，随终态落进 `subagents/index.json`。控制面：`abort(runId, execution?)` 与 `inject(runId, message, execution?)` 带了期望世代就与 live 条目严格比对，不匹配则**不中止、不改状态、不发消息**，只回原因（`stale execution for run <runId>: expected <期望值>, live <现值>`，无 live 条目时现值为 `(none)`）；不带则保持旧行为（兼容旧页面/旧模型）。终态面：`settle()` 是唯一写入点且入口就是闸门，`execute()` 的成功/招错两条路与 archive/dispose 级联都过同一道门，丢掉时记 `subagent terminal dropped: <from> for run <runId> execution <e> is superseded`。投影面：`list()` 只对 live 且还能停的行现算现给 `stopControl{runId, execution}`（落定行一律剥掉）。模型面：`dispatch` 的 abort/inject 透传 `execution`，拒受理以 `isError` 把原因回给模型；`list_agents` 行内报 `execution=` 现值（无则 `unknown`）与 ` [stoppable]` 标记。命令面：`_zu/subagents/abort` 透传 `execution`，拒受理回 `success: false` + 原因原话 | `runId` 不够用：`resume` 沿用它（重开的是同一个子代理会话文件），于是两代执行能并存于一条异步链上——迟到的 abort 会停掉后来者，迟到的终态会把过期状态/索引记录盖在新执行身上，主会话的模型还会读到一份过期结果。**闸门比条目引用（`live.get(runId) === entry`）而不是比世代值**：引用比对严格蕴含值比对（同值重铸也算换代），且不必为「值相等但条目已换」再留额外分支。**`stopControl` 是投影字段而不是持久字段**：它回答的是「这一代此刻可停」，只有管理器在 live 表上现算才为真；落进 `index.json` 就会随终态留下一个按不动也按得坏的钮（重启遗留行的 status 可能仍是 running 形状，靠 status 猜钮语义不确定）。交互与设计参考  的 `stopControl` / `expectedExecutionId`，按 Clean Room 红线自行实现（只借设计，不抄代码）。[线协议](pi-harness-protocol.md) §4.3、`contracts/src/zu.ts`、`pi-harness/src/subagents.ts` |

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

全系 MIT，本来的角色是渲染层。Q2 改成复刻  的界面之后它不合适了：

- **模型不对应。**  的转录是行模型，assistant-ui 是消息加部件。界面要照  的组件搬，接它等于在中间再立一层翻译，而它的现成组件一个都用不上。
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

**原因。** codemode 不是普通扩展：它要在 QuickJS worker 里执行模型生成的脚本，运行时依赖 `quickjs.wasm`，还需要一条把 worker 入口与 wasm 一起打进宿主的打包 seam。pi 只在自家 CLI 的产物里准备这条路径：发布包里的 `bun-binary` worker specifier 指向 `src/extensions/codemode/worker.ts`，而该源码不在 npm 发布物中；上游 1.7.0 仍未导出 `setEmbeddedQuickJSWasmPath`，第三方 SDK / Bun 单文件宿主没有公开途径指定 wasm 路径与 worker 入口。同类宿主同样不加载 codemode，Steer 取同一结论。

**现状。** `official.ts` 不注册 codemode（`KNOWN_UNPACKAGED_BUILTINS`），构建不拷贝 `quickjs.wasm`，会话的工具清单与系统提示都不会出现 codemode。用户在 `~/.pi/agent/settings.json` 的 `defaultTools` 里写 `+codemode` 时，Pi 的装载器会把未知工具名静默丢弃：会话照常建立，模型既看不到也不可调用。

**复查条件。** 上游导出 wasm 路径注入，并给出第三方宿主可用的 worker 入口与打包方案后再评估接回；只导出 wasm 路径而 worker specifier 仍指向未发布源码不算可用。升级 SDK 时 `pi-harness/src/official.test.ts` 的漂移门禁会提醒重看这份登记。

## 3. 仍然待定

| 问题 | 现状 |
|---|---|
| Pi SDK 升级到 1.6.x | 搬运完成后再评估（Q39 重申）。项目偏好最新稳定版 |
| Linux 上的登录环境解析 | 代码路径已经具备，对标 VS Code 的做法（它在 macOS 和 Linux 上都做）。没有实测 |
| 会话页 profile 的建法 | Qt 6.12 预告 QML 的 `WebEngineProfile {}` 将被弃用，替代品是私有类。等公开路径真的移除时再定 |
| sheet 应用怎么请外壳做事 | 打开别的 sheet、用外部应用打开链接、在编辑器里打开文件。页面里的应用自己管理自己，这几件只有外壳能做；外壳还没有给 sheet 应用的通道。通道落地前，依赖它们的界面（工具卡的「打开文件」、composer 的 `/new` `/clear` `/resume`、Markdown 里的链接）不画。[前端](pi-harness-frontend.md) §5.3 |
| A2UI 的传输通道 | 接缝已留：Markdown 的围栏注册表、Store 的 custom 条目与扩展事件流。接入时对齐 markdown-it 的大版本 |

## 4. 我选的默认，可以否决

| 问题 | 默认 |
|---|---|
| 仓库布局 | 根目录 `pi-app/`、`pi-harness/`、`contracts/` 三个目录，理由见[架构](pi-harness-architecture.md) §4 |
| 与 Pi 自带 `RpcClient` 的兼容 | 无路由前缀的行落到默认会话 |
| 休眠与回收的数值 | 45 秒、60 秒、512 MB |
| 大块内容的读取通道 | 首版不做，保留为预案 |
| 项目信任（信任对话框落地前） | 项目里有需要信任的本地资源、又没有已保存的决定时，按未信任处理，不加载项目本地扩展。沿用  的无界面行为，不默认信任。[进程模型](pi-harness-process-model.md) §6 |
| 登录 shell 的解析方式 | 用户的登录 shell（`$SHELL`）加 `-i -l -c`，超时 10 秒，失败时沿用当前环境。[进程模型](pi-harness-process-model.md) §6 |
| 协议版本不匹配时 | 关停后端，本次运行内不再自动重启。[传输](pi-harness-transport.md) §6 |
| 远程图片 | 模型输出的 `<img>` 默认不发网络请求：远程地址可以当追踪信标。[前端](pi-harness-frontend.md) §6 |
| 模型内容不出网的强制性保证 | 目前靠各处过滤（`<img>` 来源、svg 围栏的图片沙箱）。mermaid 图源里的 CSS 指令仍能让页面发请求（[坑清单](pi-harness-pitfalls.md) §1 第 11 条）。候选方案是给会话页加 CSP，要先确认 qrc 来源下 `'self'` 的匹配与开发模式的差异，待决策 |

## 4. OpenIDEA 集成决策（P0，feat/openidea_p0）

| 决策 | 理由 |
|---|---|
| 上游按 `OPENIDEA_TAG` fetch 到构建目录，不 fork 不 vendor | 上游迭代快（v0.1.x 密集 tag）；胶水只做 transport 层，升级摩擦最小；Apache-2.0 合规随产物保留 LICENSE/NOTICE |
| QWebChannel + stdio JSON-RPC 薄中继，不选上游 `--web`（HTTP+WS） | 本仓库 transport 教义（pi-harness-transport.md）：无 localhost 网络、无 token、无 Qt 6.10+ WebEngine 本地网络权限问题；宿主只解析路由信封（盲透传） |
| 一项目一扇顶层窗 + 单 sidecar 多路复用 | 协议 `{window,cmd,args}` 天生多路复用，同桌面版单 Host 多 project 模型；窗口工厂铸 label + pending Launch，上游 consumeLaunch 原样领取 |
| invoke/channel id 用宿主 slot 做窗口基址（shim 侧铸 id） | 回程帧只有 id 无第二维度；每窗各自从 1 起会跨窗串台（评审 B2）。基址由构造保证唯一，宿主不重写 payload；宿主对异窗同 id 另有防御告警 |
| macOS 用 Qt 原生 Overlay 等价 flags（ExpandedClientAreaHint + NoTitleBarBackgroundHint）+ 原生菜单栏 | 对齐独立安装版（Tauri titleBarStyle Overlay）；safe-area padding 清零消双层栏；原生标题置空防压页面徽标；Win/Linux frameless 页面自画 chrome |
| locale 首启对齐 system + profile httpAcceptLanguage 跟系统 | 上游默认 en；独立版常已配置；首启写一次 appearance.locale（value 须 JSON 编码字符串）+ 主动 setLocale |
| 对话框非模态异步 + 启动/关窗期伪 save 静默 | macOS 无父窗模态面板不可见吞事件=整应用假死；blur/pagehide 自动 saveAll 撞项目未开完/已关属伪错误 |
| glue 独立 tsc 门禁（ambient 声明定型上游依赖面）+ link_test headless 回归 | CI 不 fetch 上游；胶水 shape 变化与中继路由（含双窗串台）都要有门禁（评审 B3） |
