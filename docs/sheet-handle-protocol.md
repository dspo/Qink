# Sheet 属性上报协议（SheetHandle）

## 1. 一句话

页签上展示的表现元数据（当前只有标题）不归页签猜、也不归 store 按 kind 特判，而是每种 sheet 的 body 向自己的运行时句柄对象（`SheetHandle`）写属性，读侧只读不解释——谁承载内容，谁定义自己的标题。

## 2. 架构与依赖方向

```mermaid
flowchart LR
    subgraph Writers["写侧：各 sheet 的 body"]
        Web["WebSheet（title 标签）"]
        Term["TerminalSheet（cwd / OSC 序列）"]
        Session["WebAppSheet（Pi 会话 / 子代理只读页：sheet 桥 title → handle）"]
        Qml["QML 原生 body（Binding / onXChanged）"]
    end
    H["SheetHandle：每 sheet 一个<br/>ShellStore 所有，SheetHost 注入"]
    UI["读侧：TabGroup 页签标签、侧栏容器派生标题、CanvasDragOverlay 拖拽幽灵"]
    Web --> H
    Term --> H
    Session --> H
    Qml --> H
    H --> UI
```

- 依赖单向：body → handle → 读侧。没有 UI-to-UI 依赖，也没有按 hosting 类型内建标题规则的特判；连 sheet 的承载方式（原生 QML 还是 WebEngine）都不影响页签侧协议。
- `SheetHandle` 是 QtObject（`Steer/SheetHandle.qml`），字段：`sheetId`、`kind`、`title`、`glyph`、`icon`（图像 URL）、`busy` / `waiting` / `unread` / `failed` / `lastActiveAt`（状态通道，§9）、`bellAt` / `progressPercent` / `progressError`（终端 body 的扩展状态写入口，§9 终端行）、`pageAttached` 与信号 `noticeRequested(name, data)`（宿主 → 页面的通知面，§9 末）；`badge` 是预留扩展位。
- 曾经的方案（页签经 `ShellStore.sheetInfo()` 取 ListModel 条目）废弃：`ListModel.get()` 返回的对象【文档】明确「不保证保持有效，不该用于属性绑定或跨修改存储」，标题一旦动态化该路径即失效。现在唯一注册表是 `ShellStore.sheetHandles`（id → handle），`handleFor(id)` 供宿主与读侧查表。

## 3. 所有权与生命周期

| 环节 | 约定 |
|---|---|
| 创建 | `ShellStore.ensureSheet` 创建 handle 并登记（初始 title/glyph 来自 kindSpecs 的静态串，即实例化时的「Web 浏览器 1」） |
| 注入 | `SheetHost` 把 handle 注入给每个 body（与 sheetId/shown 同款注入惯例），body 写自己的 handle，不查表 |
| 销毁 | sheet 被真正关闭（页签关闭/容器归档/项目移除，`syncOpenSheets` 移出 `openSheetsModel`）时销毁；容器切换不销毁（不驱逐） |
| 未知 id | `ShellStore.handleFor(id)` 对未登记 id 返回共享兜底句柄（空标题、file 字形），不抛错、不按需创建 |

body 与 handle 同以 `openSheetsModel` 移除为生命周期终点，同一触发点销毁，不存在「body 向已销毁 handle 写」的悬挂窗口。

## 4. 写侧规则（协议约定）

1. **last-writer-wins**：`handle.title` 是普通最后写入属性。仲裁优先级（如 shell 重置标题 vs 程序设置标题）是 body 内部策略，不进协议。
2. **语义分散**：标题来源的选择、空值兜底、上报节流，由各 body 自行负责。web 空 title 维持上一值；未来终端 OSC 标题与 host 侧 cwd 的优先级由终端 body 定。
3. **卫生集中**：剥离控制字符（U+0000–U+001F、U+007F）、去首尾空白、超长截断（>200 字符）在 `SheetHandle` 写入口统一完成。清理是共性（任何 body 都不该把控制字符写进页签），语义是个性（什么算好标题各 body 自知）。
4. **输出流通道**：PTY 承载物（集成终端、TUI agent）借输出流设置标题——OSC 0/2 转义序列，`printf '\e]2;…\a'` 即此，iTerm 同款机制。终端 body 从流中解析后上报。PTY 里没有结构化通道，把运行状态拼进 title 是合理用法，handle 照单全收。
5. **结构化状态走兄弟字段**：body 有结构化通道时（如桥层），状态语义（running / 未读 / 退出码）应上报到预留字段，由页签画成角标/图标而非塞进标题串。兄弟字段是增强通道，不是强制约束。

## 5. 读侧规则

- 读侧（页签标签、侧栏、拖拽幽灵、未来的窗口标题）只读属性，不解释内容、不按 kind 特判。QML 绑定直读 handle 属性，天然响应变更。
- 派生量（侧栏容器行的「首个 sheet 标题」）：`SheetHandle.title` 变化回调 `ShellStore.handleTitleChanged` → `updateCounts()` 重算。容器数少，代价可忽略；高频上报的节流是写侧责任（§4.2）。
- title 是运行时态，不持久化：布局恢复时先落静态初值，body 就绪后经上报自动覆盖。session 未来若要持久标题，权威在后端会话文件，不走本协议。
  **修订（画布持久化落地）**：持久化另存 `titleCache`（handle 最近值的缓存，随每次布局落盘刷新），恢复时作为 handle 的静态初值——运行时权威仍在 body，上句「不持久化」指的是本协议通道自身不带持久语义。manual 恢复占位的页签因此带真实标题，见 docs/canvas-persistence.md §4。

## 6. 各 sheet 类型的上报来源

| sheet 类型 | title 来源 | 上报方式 | 兜底 | 状态 |
|---|---|---|---|---|
| web 浏览器 | 页面的 title 标签（`WebEngineView.title`，【文档】read-only，反映 `<title>` 内容） | `onTitleChanged` 赋值 | 空则维持上一值 | 已落地（示范） |
| web 承载的编辑器/应用（Monaco 等） | body 自己的文档模型（页面的 `<title>` 常是无意义固定串） | 属性变化赋值 | 文件名 → 初值 | 未实现 |
| 对话（session） | harness 标题权威（`zu.session_title` 条目：first_input 截断 / generated sidecar / custom 改名），原生 sessionName 镜像 | 页面 store 投影 → `reportTitle` → 信纸桥 `title`（`@steer/web-sdk` 的 `connectSheetBridge`）→ `SheetBridge.onTitleChanged` 赋值 | 初值（「对话 N」）；空/坏标题不覆盖真值 | 已落地 |
| 集成终端 | host 侧 cwd、job 表，或进程内的 OSC 序列 | PTY 事件赋值 | cwd → 初值 | 已落地（OSC 0/2 → handle.title，空值维持上一值） |
| QML 原生 | body 自己派生 | `Binding { target: handle }` 或 `onXChanged` | 初值 | 未实现 |
| 占位 sheet（未实现 kind） | 无 | 不上报 | 静态初值 | 已落地 |

**图标通道（`icon`，图像 URL）现状**：web 浏览器已落地——上报 `WebEngineView.icon`（Qt favicon provider 的内部 URL【文档】；读侧 `Image` 必须设 `sourceSize`，provider 按请求尺寸缩放，不设则给最大分辨率），空则维持上一值。favicon 是真彩品牌资产，不吃主题 tint（有意区别于 Glyph 的 monochrome）。其余 body 不上报，读侧回退 `glyph`；`icon` 不限网络图，body 可上报任意 url（含 qrc 本地资产）。`busy` / `unread` / `failed` / `lastActiveAt` 状态通道已落地（§9），页签条本轮只读标题/图标，容器行是首个消费方。终端 body 另写扩展状态（`bellAt` / `progressPercent` / `progressError`，PR6 OSC 接线，§9 终端行）：页签读侧画注意力脉冲与底缘进度条，busy 复用容器行 spinner 聚合。

## 7. QML 原生 body 的两种等价写法

```qml
// 派生型：纯 QML 状态，声明式绑定
Binding { target: handle; property: "title"; value: computedTitle }

// 事件型：状态经命令式流转进来
onSomeStateChanged: handle.title = …
```

同一通道、两种写法；写侧按自己的状态来源选，读侧无感。

## 8. 后续接入清单与定案

- **读侧组合优先级（定案未落地）**：`busy` > `icon` > `glyph`，页签统一应用、不按 kind 特判。
- **集成终端**：VT 解析提取 OSC 0/2 → 上报 title（已落地，PR5 三源合成）；`OSC 9;4` 进度状态 → `busy` + `progressPercent`/`progressError`（已落地，PR6：页签画底缘 2px 进度条——确定态按百分比铺宽、错误态整条 destructive——不透传 TUI 动画帧；无百分比的进行中不画条，由容器行 busy spinner 外显）；`OSC 1337` 内联图 → `icon`（届时配一个喂字节的小 image provider，未落地）。`BEL` → `bellAt` 注意力脉冲 + 系统提示音、`OSC 9/777` → 系统通知中心（macOS，issues-1208 issue_6：`TerminalSheet` → `HostNotifier.notifyTerminal` → `SystemNotifier`；非 macOS 降级 tray 气泡；通知是窗口级关注，不落 handle）。循环 printf 式高频改标题的节流是写侧责任（进度同值重发在 TerminalSession 层去重）。若走原生集成，选 VT 解析库须过 license 红线（qtermwidget 系 Konsole 血统，届时核验）；若走 xterm.js-in-WebEngine，其 `onTitleChange` 事件直接可绑，落 §6 第二行。
- **session（已落地）**：标题是持久的会话身份状态， 同款（权威状态条目 + 派生投影）——harness 单写者，权威以 `zu.session_title` 自定义条目（带 source）落会话文件，优先级链 `custom > generated > first_input > default`：首条用户消息截断立即上屏，首轮并发的 sidecar 小请求精炼（一次会话一次，写回 CAS），用户 `/rename`（Pi 原生 `set_session_name`）永远赢并短路自动生成；中途话题漂移不重生成，老会话（有历史、无条目）不补写。页面 store 从条目派生 `view.name`（快照与增量同一条推导，占位不覆盖真值），经既有 `reportTitle → 桥 title → handle` 链上页签与侧栏。OSC 带内标题不用于 session（那是 §8 集成终端的通道）。品牌标走 glyph 线稿（`claude`/`codex`/`copilot` 已在 Glyph 库）或 qrc 位图走 `icon`，不捆绑 nerd font（字体补丁 MIT 但基底字体各有 license，核验成本高于自绘）。
- **窗口标题**：活动 sheet 的 `handle.title` 直读即可，无需新机制。

## 9. 状态通道（busy / waiting / unread / failed / lastActiveAt）

会话页是首个写侧（issue #2；waiting 是 issue_14 补的第五个字段）。数据源是 sidecar 经 `/host` 报告的 `channel.state`（[pi-harness-protocol.md](pi-harness-protocol.md) §4.2），落在频道句柄 `SidecarChannel` 的 `state` / `stateSummary` / `lastActiveAt` / `stateData` 属性上；`WebAppSheet.applyState` 只用三个框架级字段做展示侧裁决后写入自己的 handle（`stateData` 对宿主不透明，不读）：

| 字段 | 语义 | 写侧口径 |
|---|---|---|
| `busy` | 物理在跑 | 频道 `state === "running"`（复用器折叠：turn / 后台 bash / 压缩 / live 子代理；pending 界面请求与待答提问不算——它们是「等人」，走 waiting），阻塞待答时 busy 压灭（issue_14 优先级）；transport 失败时也压灭 |
| `waiting` | 阻塞待人（issue_14） | 频道 `state === "waiting"`（contracts `foldSessionState`：`pendingUICount > 0 \|\| pendingAskCount > 0`，与页面 `waitingUser` 谓词同语义；折叠在后端一处盖戳，宿主不再自己拼谓词）。failed 时压灭（error 优先）；只读 surface 恒 false |
| `unread` | 用户还没看到的新动静 | 频道 `state` 由 `running` 变为非 `running`，或进入 `waiting`，且当前不是「sheet 可见 + 窗口活跃」时置位；变为可见+活跃、或用户开新一轮时清除。与 `busy`/`waiting` 可同时亮 |
| `failed` | 需要用户看一眼的失败 | 频道 `state === "error"`（主 agent 最后一轮以 `stopReason === "error"` 结束，复用器折叠）；transport 级失败（open 失败、后端启动失败/异常退出、未写出的命令作废——`openFailed` / `startFailed` / `pendingDropped` / 非零 `exited`）并进同一个红点，`opened` 是唯一可靠的恢复信号（页面加载成功只说明 WebEngine 加载成功） |
| `lastActiveAt` | 最近活动时刻（epoch ms） | 频道 `lastActiveAt`（随每份状态报告；后台子代理长跑没有主事件时，后端每 30s 心跳续期）；未报过用当前时刻兜底。`real` 承载毫秒时间戳（int 不够） |

**展示态优先级（issue_14）**：`failed > waiting > busy`，与 contracts `foldSessionState`（error > waiting > running > ready）同款。写侧先压（waiting 时 busy 灭、failed 时 waiting 灭），读侧聚合再按同一优先级分桶——一个 sheet 只进一个计数桶，阻塞待答不被画成「运行中」。

读侧（侧栏容器行）按容器树汇总计数：`runningCount` / `waitingCount` / `unreadCount` / `errorCount` / `lastActiveAt`，写入 `containersModel` 行角色；waiting 段用 PixelSpinner 的 waiting 变体（本家 info 色）+ 计数 + tooltip「n 个会话待你回答」，running 段的 spinner 变体按优先级取（error > waiting > working）；页签侧 waiting 画 warn 琥珀点（与未读蓝圈/错误红点区分）+ tooltip「待你回答」。状态不是布局：聚合**不**触发 layouts 落盘，也不走 `schedulePersist`；`lastActiveAt` 前进时只按容器节流（≥10s）调用 `Workspaces.touchActivity` 推进 registry 的 `updatedAt`（保留 `activeContainerId`）。侧栏刷新分两档：计数变化即时（`statusVersion`），`lastActiveAt` 只以 ≥30s 低频驱动「最近」分组的排序刷新（`activityVersion`），避免运行中每秒重建列表。

**跨 sheet 注意力（issues-1207 issue_7；issues-1208 issue_7 迁到事件）与 ask 跳转（issue_14）**：阻塞待答的跨 sheet 提醒由宿主窗口级 toast 层呈现（`HostToastLayer`，挂 `Main.qml`，常驻不依赖任何 sheet 页生命周期）。事实单源是宿主事件/事实面的 `steer.attention` / `steer.attentionCleared` 事件（可对账边沿，Pi 的 waiting 电平边沿；subapp-framework.md §5.8）：ShellStore 把来源解析为 sheetId 后写入宿主唯一注意力投影 `AttentionRegistry`（去重 / 清除），toast 是它的呈现策略之一——该 sheet 非「可见 + 活跃」时展示 `attention:<sheetId>`（逐会话去重；聚焦页不弹；`attentionCleared` / failed / 句柄销毁 / 真关闭撤下；同一次注意手动关闭后不重弹；`updateStatusCounts` 的 reconcile 兑底把句柄不存在或 failed 的来源 `dropSheet`）。点击落点 `focusSheet(sheetId)` + `requestAskJump`（`steer.jumpToPending`）——通知经 `noticeRequested` → sheet 桥 `notice()` 投给页面；页面活着即时投，否则留在 `ShellStore.pendingNotices` 待投表里，等页面 `attach()`（`pageAttached` 变 true）或频道 `opened` 时 `flushNotices` 补投。整条链宿主通用：只认 `SheetHandle` / `AttentionRegistry`，不认 Pi。宿主 toast 是通用宿主设施（`showHostToast` 行为参数：`durationMs`/`sticky`/`dismissible`/`actionLabel`/`action`/`severity`）。attention toast 同时最多 3 条（逐条堆叠；超出撤最旧，容器行/页签 waiting 外显不变）。`handle.waiting` 电平仍供容器行/页签/终止询问，不驱动 toast。（issues-1208 issue_6）主窗口不活跃（后台）时同一注意力事实改发系统通知（`HostNotifier` → `SystemNotifier`，macOS UNUserNotificationCenter）：前台 toast / 后台通知同一事实不双弹；转后台对仍活跃的注意补发、回前台补弹 toast；`attentionCleared` / 来源关闭撤下通知（同 id 替换）。（issues-1207 issue_2）宿主 dock 未读 badge 亦读 `AttentionRegistry`：不可见条目数（`!sheetAttentionVisibleActive`）→ `DockBadge.setCount`（subapp-framework.md §5.10）。

**子代理只读页签（kind `subsession`）的口径差异**：同一个 `WebAppSheet` 承载，manifest surface 声明 `readOnly: true`，由它派生：`unread` 与 `waiting` **不适用**——镜像的 `pendingAskCount` 恒 0 且查看器没有「等人」语义，turn 收尾沿也不算新动静（写侧收敛在 `reportUnread()` 一处，对只读 surface 短路）。`busy` 与 `failed` 照镜像活动亮：`running` = 那条 run 在飞，`lastTurnFailed` = run 本身失败（是页签自己的事实，不是 captain 的）。读侧仍不按 kind 特判——上表字段对两种页签一律成立。

**终端 body 的写入口（PR6 OSC 接线，docs/terminal-architecture.md §4.7 parity）**：与上表同通道、另有三个扩展字段，全部由 `TerminalSheet` 一处写：

| 字段 | 语义 | 写侧口径 |
|---|---|---|
| `busy` | 终端程序在跑可见进度 | OSC 9;4 state SET/INDETERMINATE/PAUSE → true，REMOVE → false；前台命令结束（shell 提示符返回）→ false（终端侧复位，issues-1210 issue_1）；session 退出清 false。进容器行 `runningCount` 聚合（spinner） |
| `bellAt` | 页签注意力脉冲 | 每次终端 BEL 刷新为当前 epoch ms；页签读侧据变化重放一次短促 wash（不可见页签不补放——瞬态提醒，不积压）。不进容器行聚合 |
| `progressPercent` | 确定态进度百分比 | OSC 9;4 state SET 且 percent ≥ 0 → 该值（0–100），其余 −1；页签底缘 2px 进度条按百分比铺宽 |
| `progressError` | 进度错误态 | OSC 9;4 state ERROR → true，其余 false；页签底缘整条 destructive。不写 `failed`（那是 sheet 级失败语义，进度错误是程序自报的瞬态任务状态） |

页签条（TabGroup）本轮不同步 session spinner，保持现状（§8 读侧组合优先级仍是后续接入项）；终端的 bell 脉冲与进度条是 PR6 落地的页签级读侧，绑定 `handle` 属性直读、不按 kind 特判。

**前台命令结束清运行/进度态（issues-1210 issue_1）**：`TerminalSession` 在 `Pty::foregroundChanged` 的「运行→空闲」跳变（shell 提示符返回）时把进度态复位为 REMOVE（`progressState=0`、`progressPercent=-1`）并 `emit progressChanged`，`TerminalSheet.onProgressChanged` 随之把 `busy/progressError/progressPercent` 三字段清零——不依赖程序发 REMOVE（被 ⌃C 打断、崩溃、工具不发「完成」都清）；中途改名（vim→less，有→有）不清；会话退出/启动失败的清理保留（`onExited`/`onFailed`）。Windows 无前台检测（`foregroundChanged` 恒不发）保持现状。

**宿主 → 页面的通知面（`pageAttached` / `noticeRequested`，web-app 类 sheet）**：handle 不只是 body → 读侧的上报口，还是宿主 → 页面的投递口。Pi 原生对接 qink-plugin-shell 后跨 sheet 提醒与 ask 跳转要宿主通用化（`ShellStore` 不认 Pi），而页面隐藏即卸载、toast 只能住在活页面里，所以需要知道「这座 sheet 后面有没有活页面」：

| 成员 | 方向 | 语义 |
|---|---|---|
| `pageAttached`（bool） | body → 宿主 | `WebAppSheet` 用 `Binding` 绑到 sheet 桥 `SheetBridge.attached`：页面每次加载成功、连上 WebChannel 后调 `attach()` 置 true，视图卸载（隐藏即卸载）时写回 false。`ShellStore.flushNotices` 只在它为 true 时投递；宿主 toast 不依赖页面（注意力事实来自事件总线，无活页面也可弹） |
| `noticeRequested(name, data)`（信号） | 宿主 → body | `ShellStore` 发，`WebAppSheet` 收到后转给 sheet 桥的 `notice(name, data)`，页面经 `@steer/web-sdk` 的 `onNotice` 订阅。`name` 是框架级词汇（宿主定，现为 `steer.jumpToPending` / `steer.notificationReply`——系统通知内联回复文本 `{ text }`，issues-1208 issue_6），`data` 不透明原样投递 |

没投出的通知留在 `ShellStore.pendingNotices`（sheetId → `[{ name, data }]`），等页面 `attach()` 或频道 `opened` 时补投，sheet 真关闭时随句柄消亡。非 web-app 承载的 sheet 没人接 `noticeRequested`，发了无事。
