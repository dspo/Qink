# pi-harness 集成：决策记录

> 每条按「问题、裁决、依据」记录。依据的细节在各专题文档里。

## 1. 选型

| # | 问题 | 裁决 | 依据 |
|---|---|---|---|
| Q1 | 会话界面用什么渲染 | Qt WebEngine 里的 Web 页面，不用 QML 原生 | User 决定。富文本生态和生成式界面都靠 Web，而 WebEngine 已经在进程里 |
| Q2 | 前端用什么库 | React、TypeScript、Vite、Tailwind CSS，加 assistant-ui | User 决定。assistant-ui 全系 MIT，用 `useExternalStoreRuntime` 接外部数据源 |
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

## 2. 被否掉的路径

### 2.1 CopilotKit

它和两条约束都不符：

- **许可**。把自定义 agent 直接挂进前端的入口 `selfManagedAgents`，官方文档写明属于 CopilotKit Intelligence 的 Enterprise plan，生产使用需要谈许可。同形的 `agents__unsafe_dev_only` 写明只用于本地开发。【文档】
- **传输**。免费路径是前端经 CopilotKit Runtime 连接 agent，而 Runtime 是挂在应用服务器上的 HTTP 请求处理器，与「仅 IPC、不引入 HTTP 和 WebSocket」冲突。【文档】

代码包本身是 MIT，但「免费商用」这条红线不能只看代码许可。

### 2.2 AG-UI

AG-UI 本身没有问题：1.0.5，MIT，31 种事件，审批是一等语义。【类型定义】

否掉的理由是选了 assistant-ui 之后，前端不再需要它。在 Pi 事件和 assistant-ui 之间再插一层协议，只是多一次改写。

### 2.3 ACP

最初的定位是「ACP 的信封，Pi 原生事件做负载」。

核对 Pi 1.5.0 的发布包时发现，Pi 自带的 RPC 模式本身就是 stdin 与 stdout 上的 JSON 行协议：34 种命令、带 `id` 的应答、事件的线上形式、扩展界面的请求与应答，都有定义。既然 Pi 自己的词汇够用，按 Q13 就不再引入 ACP。

ACP 的结构化权限请求比 Pi 的宽。按 Q15 不引入它：审批用 Pi 的 `select`，三个选项，见[线协议](pi-harness-protocol.md) §4.4。

### 2.4 其他

| 路径 | 结论 | 原因 |
|---|---|---|
| 把 Node 以共享库嵌入 Qt 进程 | 不采用 | 崩溃域变成整个界面；嵌入接口的破坏性变更不提前通知；收益都能在独立进程里拿到 |
| 把 Pi 放进 WebEngine 页面 | 不可行 | Pi 需要同步读文件、运行时加载扩展、起子进程，浏览器都没有 |
| 一会话一进程、常驻 | 不采用 | 内存随打开的会话数线性增长 |
| HTTP 或 WebSocket | 不采用 | 与「仅 IPC」的约束冲突 |

## 3. 仍然待定

| 问题 | 现状 |
|---|---|
| 与  共用状态目录 | 两个应用同时运行时，`~/.steer` 和 `~/.pi` 存在双写者 |
| Pi SDK 升级到 1.6.x | 搬运完成后再评估。项目偏好最新稳定版 |

## 4. 我选的默认，可以否决

| 问题 | 默认 |
|---|---|
| 仓库布局 | 根目录 `pi-app/`、`pi-harness/`、`contracts/` 三个目录，理由见[架构](pi-harness-architecture.md) §4 |
| 审批 | 用 Pi 的 `select`，三个选项：允许一次、始终允许、拒绝 |
| 与 Pi 自带 `RpcClient` 的兼容 | 无路由前缀的行落到默认会话 |
| 休眠与回收的数值 | 45 秒、60 秒、512 MB |
| 大块内容的读取通道 | 首版不做，保留为预案 |
| 项目信任（信任对话框落地前） | 项目里有需要信任的本地资源、又没有已保存的决定时，按未信任处理，不加载项目本地扩展。沿用  的无界面行为，不默认信任。[进程模型](pi-harness-process-model.md) §6 |
