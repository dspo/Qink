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
| Q6 | 事件流用什么协议 | ACP 的信封，Pi 原生事件做负载 | [线协议](pi-harness-protocol.md) §1 |
| Q7 | 后端起几个进程 | 一个进程承载全部会话，按需启动 | [进程模型](pi-harness-process-model.md) §3 |
| Q8 | 一个 turn 一个进程 | 否决 | [进程模型](pi-harness-process-model.md) §4.3 |
| Q9 | 页面与宿主之间走什么 | QWebChannel 走命令和事件，自定义 scheme 走大块内容 | [传输](pi-harness-transport.md) §1 |
| Q10 | 信封怎么分帧 | 一行一个 JSON | User 决定 |
| Q11 | 首版带不带  的扩展 | 带：子代理、待办计划、结构化提问、产出物 | User 决定。这部分基本是搬运 |
| Q12 | 扩展的命名空间 | `_zu/*`，纪念祖冲之对 Pi 的贡献 | User 决定 |
| Q13 | 设计私有约定时的原则 | 先在 ACP、AHP、AG-UI、assistant-ui、Pi 自带的 RPC 里找原型，不自己发明 | User 决定。[线协议](pi-harness-protocol.md) §2 逐项列了原型 |

## 2. 被否掉的路径

### 2.1 CopilotKit

它和两条约束都不符：

- **许可**。把自定义 agent 直接挂进前端的入口 `selfManagedAgents`，官方文档写明属于 CopilotKit Intelligence 的 Enterprise plan，生产使用需要谈许可。同形的 `agents__unsafe_dev_only` 写明只用于本地开发。【文档】
- **传输**。免费路径是前端经 CopilotKit Runtime 连接 agent，而 Runtime 是挂在应用服务器上的 HTTP 请求处理器，与「仅 IPC、不引入 HTTP 和 WebSocket」冲突。【文档】

代码包本身是 MIT，但「免费商用」这条红线不能只看代码许可。

### 2.2 AG-UI 胶水

AG-UI 本身没有问题：1.0.5，MIT，31 种事件，审批是一等语义。【类型定义】

否掉的理由是选了 assistant-ui 之后，前端不再需要它。在 Pi 事件和 assistant-ui 之间再插一层协议，只是多一次改写。

### 2.3 ACP 的类型化流式块

保留与去掉各一半：

- **保留**：JSON-RPC 2.0 信封、按会话 id 寻址、握手、会话方法、权限请求、表单请求。
- **去掉**：把 Pi 事件改写成 `agent_message_chunk` 这类标准块的映射层，也就是  的 `mapping.ts` 和 `replay.ts`。

去掉之后它不再是合规的 ACP agent，标准 ACP 客户端看不懂它的事件流。

### 2.4 其他

| 路径 | 结论 | 原因 |
|---|---|---|
| 把 Node 以共享库嵌入 Qt 进程 | 不采用 | 崩溃域变成整个界面；嵌入接口的破坏性变更不提前通知；收益都能在独立进程里拿到 |
| 把 Pi 放进 WebEngine 页面 | 不可行 | Pi 需要同步读文件、运行时加载扩展、起子进程，浏览器都没有 |
| 一会话一进程、常驻 | 不采用 | 内存随打开的会话数线性增长 |
| Pi 自带的 RPC 模式 | 传输不采用，命令词汇作为原型 | 它走 HTTP。命令名见[线协议](pi-harness-protocol.md) §6 |

## 3. 仍然待定

| 问题 | 现状 |
|---|---|
| 后端源码放哪 | 在  的 `pi-harness` 上改，还是搬进本仓库。User 倾向于把扩展搬过来，但源码归属没有定 |
| Pi SDK 版本 |  锁定 1.5.0，最新是 1.6.1。项目偏好最新稳定版，升级需要重新验证 |
| 命令用哪套名字 | ACP 的方法名，或 Pi 自带 RPC 的命令名。见[线协议](pi-harness-protocol.md) §6 |
| 与  共用状态目录 | 两个应用同时运行时，`~/.steer` 和 `~/.pi` 存在双写者 |
