# 会话 sheet 的前端

## 1. 结论

每个会话 sheet 是一个 `WebEngineView`，里面跑一个 React 应用（TypeScript、Vite、Tailwind CSS），用 assistant-ui 渲染。自研的 Store 监听桥上的事件，把 Pi 的事件流和会话记录归约成 assistant-ui 的消息列表。

## 2. 依赖

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| `@assistant-ui/react` | 0.15.38 | MIT | 运行时、消息部件、原始组件 |
| `@assistant-ui/react-markdown` | 0.14.26 | MIT | Markdown 渲染 |

assistant-ui 还是 0.x，小版本之间可能有破坏性变更。锁定版本，升级时跑单测。

## 3. 结构

- **一个 sheet 一个视图，一个 React 应用实例。** 一个视图对应一个渲染进程。
- **Store 是投影。** 权威在后端和会话文件。页面任何时候都可以丢弃，重建时先握手，再 `_zu/session/ensure` 加 `get_entries`。
- **消息列表是线性的。** Pi 的会话是树（分支、切换、上下文压缩），首版只呈现当前分支。

## 4. 归约

### 4.1 事件流与会话记录是两层

- **事件流**是实时的：增量、工具调用的开始与结束、队列变化。
- **会话记录**是持久的：Pi 每追加一条就发一次 `entry_appended`。

以会话记录为事实源：打开时 `get_entries` 取快照，之后靠 `entry_appended` 增量追。流式增量只是叠在最后一条助手消息上的临时层，`message_end` 到达时用完整消息替换它。同一条消息会经 `message_end` 和 `entry_appended` 到达两次，按消息 id 去重。

历史和实时走同一个归约函数。

### 4.2 Pi 到 assistant-ui 的映射

assistant-ui 的消息由「部件」组成。它认的部件类型有七种：`text`、`reasoning`、`tool-call`、`image`、`file`、`source`、`data`。【类型定义】

| Pi | assistant-ui 部件 |
|---|---|
| 文本块，以及 `text_delta` | `text` |
| 思考块，以及 `thinking_delta` | `reasoning`，字段是 `text` |
| `toolcall_start`、`tool_execution_start` | `tool-call`：`toolCallId`、`toolName`、`args` |
| `toolcall_delta`、`tool_execution_update` | 同一个部件的 `args` 与中间结果 |
| `tool_execution_end` | 同一个部件的 `result` 和 `isError` |
| 图片块 | `image` |

`tool-call` 部件的可选字段里有 `interrupt`（类型为 `human`）、`approval`、`timing`、`isPreliminary`。【类型定义】

消息状态有四种：

| 状态 | 原因 |
|---|---|
| `running` | |
| `requires-action` | `tool-calls`、`interrupt` |
| `complete` | `stop`、`unknown` |
| `incomplete` | `cancelled`、`tool-calls`、`length`、`content-filter`、`other`、`error` |

### 4.3 不属于消息的状态

模型、思考档位、审批策略、用量、队列、压缩，这些不进消息列表，放进 Store 里的侧边状态，供 composer 的菜单和状态条使用。

## 5. 审批

后端发来一条 `extension_ui_request`（`method` 为 `select`，选项是允许一次、始终允许、拒绝）。Store 把它对到那个已开始执行、还没结束的工具调用，置为「需要操作」，页面显示审批卡。用户选择后，Store 经 `extension_ui_response` 把选中的字符串送回，后端放行，这一轮继续。

Pi 那边这是一个阻塞调用。页面关闭或重建时，应答先回 `cancelled`。

## 6. 进行中状态

Pi 的扩展可以设置状态文字和工作指示。这件事在 assistant-ui 生态内解决，不引入 AG-UI。

assistant-ui 没有专门的「活动」消息类型。它能用的有三处：

| 手段 | 形状 | 适合 |
|---|---|---|
| 线程的运行状态 | `isRunning` | 整体是否在跑 |
| 进行中的 `tool-call` 部件 | `result` 加 `isPreliminary` | 某个工具正在执行、已有中间输出 |
| `data` 部件 | `{ type: "data", name, data }` | 扩展设置的状态文字、工作指示、通知 |

状态文字用 `data` 部件承载，`name` 取 Pi 扩展调用的名字，例如 `status`、`working`。`data` 部件不持久化，随消息结束一起丢弃。

Pi 扩展的 widget、header、footer 是终端界面专用的，没有图形界面的对应物，降级成通知。

## 7. 接入 assistant-ui

用 `useExternalStoreRuntime`。Store 提供消息数组、是否在运行、发送与取消等回调。【文档】确切的字段名以安装版本的类型定义为准。

渲染完全自己控制：可以用它的原始组件拼，也可以自写组件。

## 8. 生命周期与安全

- **隐藏即卸载。** 每个视图是一个渲染进程，真实窗口模式下空白页的渲染进程私有内存约 61 MB。【实测】`SheetHost` 现在让 body 常驻、切页签不重载，这对浏览器 sheet 是对的，对会话 sheet 太贵。隐藏的会话 sheet 卸载视图，切回来时从后端重建。
- **渲染进程崩溃后重载页面**，页面先握手再重建会话。连续重载要有次数上限，避免崩溃循环。
- **安全基线**见[坑清单](pi-harness-pitfalls.md) §2，每一条都有关闭或拒绝的做法。
- **快捷键只在一处定义。** 外壳注册过的组合键，页面永远收不到。【实测】
- **主题经桥同步。** `prefers-color-scheme` 反映的是系统，不是应用主题。

## 9. 未验证

- 中文输入法在 composer 里的候选窗定位和组合输入。
- 切回 sheet 时怎样把焦点交还给 composer。
- 长会话里 Store 的内存增长。
- `useExternalStoreRuntime` 各选项在 0.15.38 里的确切字段名。
