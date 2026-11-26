# pi-harness 集成：总体架构

## 1. 一句话

会话界面是跑在 Qt WebEngine 里的 React 应用，用 assistant-ui 渲染；Qt 宿主在页面与后端之间搬运 JSON 行；后端是一个 Bun 单文件进程，内嵌 Pi SDK，把 Pi 的原生事件流交给页面。

## 2. 分层

```mermaid
flowchart TB
    subgraph Host["Steer 进程"]
        Shell["QML 外壳：Sidebar、CanvasView、TabGroup、SheetHost"]
        Bridge["C++ 桥：分帧、按会话路由、进程生命周期"]
        Bulk["scheme 处理器：大块内容的单次读取"]
        Shell --> Bridge
    end
    subgraph Page["页面：每个 sheet 一个 WebEngineView"]
        UI["assistant-ui"]
        Store["Store：把 Pi 事件归约成消息"]
        UI --> Store
    end
    subgraph Backend["后端：Bun 单文件，一个进程"]
        Entry["ACP 信封"]
        Pi["Pi SDK 与  的扩展"]
        Entry --> Pi
    end
    Store <-->|"QWebChannel，一行一个 JSON"| Bridge
    Store -->|"steer: 单次读取"| Bulk
    Bridge <-->|"stdin 与 stdout，一行一个 JSON"| Entry
    Bulk -.->|"经同一条管道请求 _zu/blob/get"| Entry
    Pi --> Files["~/.pi 会话文件"]
```

全程不监听端口，不使用 HTTP 或 WebSocket。

## 3. 各层的职责

| 层 | 负责 | 不负责 |
|---|---|---|
| 页面 | 渲染；把事件流和会话记录归约成消息；发命令 | 持有权威状态；直接访问文件、进程或模型 API |
| 宿主 | 进程的启动与终止；按行分帧；按会话 id 把行路由到对应的 sheet | 解释协议；任何 agent 语义 |
| 后端 | Pi 会话的全部语义：运行、审批、配置、扩展、休眠与恢复 | 界面 |

三条边界原则：

1. **宿主不解协议。** 它只认 `sessionId` 这一个字段，用来路由。大块内容的读取是唯一的例外，见[传输](pi-harness-transport.md) §4。
2. **agent 语义只住在后端和页面的 Store 里。** 两边锁定同一个 Pi SDK 版本。
3. **文件是事实。** 会话的权威是 `~/.pi` 里的会话文件。页面是投影，随时可以丢弃，再从会话记录重建。

## 4. harness 属于 sheet 的 kind

后端不属于容器，也不属于外壳。它是「会话」这种 sheet 的实现。`SheetRegistry` 登记这种 kind，`SheetHost` 为它选择承载方式。

会话 sheet 的 id 用 Pi 的会话 id，形如 `session:<uuid>`，不沿用现在的「kind 冒号容器加序号」。原因有两个：

- 会话 id 是持久身份，重开应用后还要靠它找回会话文件。
- uuid 由客户端先铸，经 `session/new` 传给后端。Pi 在首条消息之前不落盘，所以要先占住 id，避免空会话重建时顶掉已有的历史。

## 5. 与  的 `pi-harness` 的关系

首版带上  的扩展。做法是把它的 ACP 适配层换成新入口，其余保留。

| 部分 | 行数 | 处理 |
|---|---|---|
| `acp/pi-session.ts`：Pi 粘合 | 1334 | 保留，去掉对 ACP 类型的依赖 |
| `acp/subagents.ts`：子代理 | 904 | 保留，`_zu/subagents/*` 方法接到新入口 |
| `pi/services.ts`、`pi/trust.ts`、`pi/mcp.ts`、`pi/official.ts`：装配、信任、MCP | 470 | 保留 |
| `extensions/`：ask、todos、artifacts、visualize、prompt-section、registry | 905 | 保留，`_zu/*` 方法接到新入口 |
| `todos/`、`interactions.ts`、`settings.ts` | 1388 | 保留 |
| `acp/app.ts`、`acp/mapping.ts`、`acp/replay.ts`、`acp/errors.ts`：ACP 面 | 1258 | 替换为新入口 |
| `acp/title-tap.ts`：标题通道 | 89 | 不搬。它按「一个会话一个进程」设计 |

行数是不含测试的源码行数。

## 6. 构建与分发

- **前端**：Vite 构建，产物经 `qt_add_resources` 进资源，`WebEngineView` 从资源加载。
- **后端**：由 `bun build --compile` 产出单文件，两个 wasm 资产与二进制同目录。需要 darwin-arm64、darwin-x64、linux-x64、linux-arm64、windows-x64 五个目标。
- **Qt 依赖**：`CMakeLists.txt` 需要增加 `WebChannel` 和 `WebEngineCore` 两个组件。

## 7. 许可

| 组件 | 许可 | 备注 |
|---|---|---|
| assistant-ui | MIT | |
| Pi SDK，`@earendil-works/pi-coding-agent` | MIT | 旧名 `@mariozechner/*` 已弃用 |
| ACP SDK | Apache-2.0 | 只在用它做编解码时才引入 |
| AG-UI | MIT | 不采用 |
| CopilotKit | MIT | 不采用。`selfManagedAgents` 属于企业版 |
| Bun | MIT | 它静态链接了 LGPL-2 的 JavaScriptCore 和 LGPL 2.1 的 tinycc |
| Qt、Qt WebEngine | LGPL v3 | 动态链接 |

Bun 这一项需要在随包的第三方声明里写明重链接路径，即 `oven-sh/webkit` 的源码加 Bun 的本地构建流程。 目前没有这份声明。
