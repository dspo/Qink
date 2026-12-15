# pi-harness 集成：总体架构

## 1. 一句话

会话界面是跑在 Qt WebEngine 里的 React 应用，用 assistant-ui 渲染；Qt 宿主在页面与后端之间搬运 JSON 行；后端是本仓库里的一个 Bun 单文件进程，内嵌 Pi SDK，按 Pi 自带的 RPC 协议把事件流交给页面。

## 2. 分层

```mermaid
flowchart TB
    subgraph Host["Steer 进程"]
        Shell["QML 外壳：Sidebar、CanvasView、TabGroup、SheetHost"]
        Bridge["宿主 C++：qink-plugin-shell（进程监管、频道表、按地址路由）+ SheetBridge（主题/标题/通知）"]
        Shell --> Bridge
    end
    subgraph Page["页面：每个 sheet 一个 WebEngineView"]
        UI["React"]
        Store["Store：把 Pi 事件归约成消息"]
        UI --> Store
    end
    subgraph Backend["后端：Bun 单文件，一个进程"]
        Entry["复用器：频道表 + 状态报告"]
        Pi["每会话一个 Pi runtime +  扩展"]
        Entry --> Pi
    end
    Store <-->|"@steer/plugin-shell 封装的 QWebChannel，纯 Pi JSON"| Bridge
    Bridge <-->|"stdin/stdout，地址 + 纯 Pi JSON"| Entry
    Pi --> Files["~/.pi 会话文件"]
```

全程不监听端口，不使用 HTTP 或 WebSocket。

## 3. 各层的职责

| 层 | 负责 | 不负责 |
|---|---|---|
| 页面 | 渲染；把事件流和会话记录归约成消息；发命令 | 持有权威状态；直接访问文件、进程或模型 API |
| 宿主 | 进程的启动与终止；按行分帧；按会话 id 把行路由到对应的 sheet | 解释协议；任何 agent 语义 |
| 后端 | Pi 会话的全部语义：运行、配置、扩展、休眠与恢复 | 界面 |

三条边界原则：

1. **宿主不解协议。** 它只认路由前缀里的 id，用来查表路由；负载是纯 Pi，不解析。
2. **agent 语义只住在后端和页面的 Store 里。** 两边锁定同一个 Pi SDK 版本。
3. **文件是事实。** 会话的权威是 `~/.pi` 里的会话文件。页面是投影，随时可以丢弃，再从会话记录重建。

## 4. 仓库布局

```text
Steer.app/
├─ CMakeLists.txt、src/、Steer/    Qt 宿主（现有）
├─ pi-app/                         会话页前端：Vite、React、TypeScript
├─ pi-harness/                     后端：入口与扩展，构建成 Bun 单文件
├─ contracts/                      前端与后端共享的线上类型
├─ docs/、script/
└─ package.json                    Bun workspaces 与脚本
```

为什么是这三个目录：

- **沿用参考布局。** 前端、原生宿主、引擎、共享类型分目录，对应的裁决是「三包加一共享面」。
- **后端叫 `pi-harness`，不叫 `pi-runtime`。** `runtime` 容易和 JS 运行时混淆。
- **多一个 `contracts/`。** 页面只应该看到线上的类型，不应该看到整个 SDK 的接口。它从 Pi SDK 转出这些类型，并补充 `_zu/*` 的类型。Pi SDK 的版本只在这里和 `pi-harness/` 各锁一次。
- **命名上有一处要注意。** 根目录的 `src/backend/` 是 Qt 的 C++ 类，README 里叫它「C++ 后端」。本文档说的「后端」是 `pi-harness/`。

工具链的细节（Bun workspaces 能否顺畅带动 Vite）留到实施时验证。

## 5. 后端：搬进 `pi-harness/`

首版带上参考实现的扩展。做法是把 ACP 适配层换成新入口，其余保留。

| 部分 | 行数 | 处理 |
|---|---|---|
| `acp/pi-session.ts`：Pi 粘合 | 1334 | 保留，去掉对 ACP 类型的依赖 |
| `acp/subagents.ts`：子代理 | 904 | 保留，`_zu/subagents/*` 方法接到新入口；mux 空闲判定须计入 live 子代理运行（Q36） |
| `pi/services.ts`、`pi/trust.ts`、`pi/mcp.ts`、`pi/official.ts`：装配、信任、MCP | 470 | 保留 |
| `extensions/`：ask、todos、artifacts、visualize、prompt-section、registry | 905 | 保留，`_zu/*` 方法接到新入口 |
| `todos/`、`interactions.ts`、`settings.ts` | 1388 | 保留 |
| `acp/app.ts`、`acp/mapping.ts`、`acp/replay.ts`、`acp/errors.ts`：ACP 面 | 1258 | 替换为新入口 |
| `acp/title-tap.ts`：标题通道 | 89 | 不搬。它按「一个会话一个进程」设计 |

行数是不含测试的源码行数。

入口要自己写，它是一个**复用器**。Pi 的 `runRpcMode` 把进程的 stdin 与 stdout 绑在一个会话上，一个进程只有一个活动会话；不能直接跑 N 份绑死 stdout 的 `runRpcMode`。新入口：

- 给**每个会话 runtime 一个独立的、绑定地址的输出口**，复用器据此知道每条出站行是谁寄的，加上信封地址。命令词汇、应答形状、事件、界面请求照 Pi 的 `rpc-mode.js` 逐条对应。
- 开/关频道不自己定义 op：宿主经 `/host` 发 `channel.open` / `channel.close`，`@steer/sidecar-sdk` 编排应答，复用器只提供 `channels.open / close` 两个回调；装载与运行态经 `/host` 的 `channel.state` 报告（`channelState()`）。控制路由 `/process` 只剩握手 `hello`。
- 数据行 `<address> <负载>` 上承载纯 Pi 命令和 `_zu/*` 扩展：地址就是频道地址（Pi 的会话 id），没有 `/sessions/` 前缀（线协议 v3，Pi 原生对接 qink-plugin-shell 时改；之前是路由前缀 + 控制面 open/close/status/progress/activity 五个 op）。

细节见[线协议](pi-harness-protocol.md) §2 与 §4。ACP SDK 的依赖不再需要。

## 6. harness 属于 sheet 的 kind

后端不属于容器，也不属于外壳。它是「会话」这种 sheet 的实现。`SheetRegistry` 登记这种 kind，`SheetHost` 为它选择承载方式。

会话 sheet 的 id 用 Pi 的会话 id，形如 `session:<uuid>`，不沿用现在的「kind 冒号容器加序号」。原因有两个：

- 会话 id 是持久身份，重开应用后还要靠它找回会话文件。
- uuid 由客户端先铸，传给后端。Pi 在首条消息之前不落盘，所以要先占住 id，避免空会话重建时顶掉已有的历史。

会话的索引由宿主读会话文件目录得到，不需要为此启动后端。这与后端按需启动的原则一致。

## 7. 构建与分发

- **前端**：Vite 构建，产物经 `qt_add_resources` 进资源，`WebEngineView` 从资源加载。
- **后端**：在 `pi-harness/` 里由 `bun build --compile` 产出单文件，图片处理用的 photon wasm 资产与二进制同目录（codemode 不随包，见[决策 §2.6](pi-harness-decisions.md#26-codemode-不支持)）。需要 darwin-arm64、darwin-x64、linux-x64、linux-arm64、windows-x64 五个目标。
- **脚本**：根目录的 `package.json` 串起前端的构建、后端的构建与测试，`Makefile` 调用它。
- **Qt 依赖**：`CMakeLists.txt` 需要增加 `WebChannel` 组件。

## 8. 许可

| 组件 | 许可 | 备注 |
|---|---|---|
| assistant-ui | MIT | |
| Pi SDK，`@earendil-works/pi-coding-agent` | MIT | 旧名 `@mariozechner/*` 已弃用 |
| AG-UI | MIT | 不采用 |
| CopilotKit | MIT | 不采用。`selfManagedAgents` 属于企业版 |
| Bun | MIT | 它静态链接了 LGPL-2 的 JavaScriptCore 和 LGPL 2.1 的 tinycc |
| Qt、Qt WebEngine | LGPL v3 | 动态链接 |

Bun 这一项需要在随包的第三方声明里写明重链接路径，即 `oven-sh/webkit` 的源码加 Bun 的本地构建流程。 目前没有这份声明。
