# 页面与宿主之间的进程内传输

## 1. 结论

不监听端口，不使用 HTTP 和 WebSocket。进程内通道用两种，各用实测下来最合适的部分：

- **QWebChannel** 走命令和事件。页面侧是纯 Pi JSON 行，不带地址；寻址由路由层负责（见[线协议](pi-harness-protocol.md) §2）。页面**不感知 WebChannel**：宿主在 sheet 里声明一个频道对象并注册给页面，页面经 npm 包 `@steer/plugin-shell` 拿到有类型的客户端，加载 qwebchannel.js、连 transport、订阅信号都封在包里。
- **自定义 scheme 的单次读取** 走大块内容：打开会话时的历史快照、完整的工具输出。

长连接的流和脚本注入都不采用，原因见 §5。

## 2. 实测对比

| | QWebChannel | 自定义 scheme 加 `fetch` | `runJavaScript` |
|---|---|---|---|
| 页面到宿主的往返 | 0.17 ms | 0.60 ms | 只能宿主到页面 |
| 宿主到页面的延迟 | 500 条共 18 ms 送达 | 中位 0.4 ms，最大 1.0 ms | 500 条共 22 ms 送达 |
| 8 MB 到页面 | GUI 线程约 40 ms，约 50 ms 送达 | 端到端 15 ms，GUI 线程 0 ms | 不适用 |
| 8 MB 到宿主 | 未测 | 26 ms，GUI 线程 0 ms | 不适用 |
| 结束一条长连接 | 不涉及 | 宿主侧没有做到，页面侧中止可用 | 不涉及 |

以上都是【实测】。小消息两者都是亚毫秒级。差别在大块内容：QWebChannel 要把字符串再编码一次 JSON，8 MB 约 40 ms 的 GUI 线程时间，折合每兆字节约 5 ms；自定义 scheme 是原始字节直通。

## 3. QWebChannel 路径

### 3.1 结构

宿主侧没有 Pi 专属的 sheet：所有 `hosting: "web-app"` 的 kind（浏览器除外）共用一个通用的 `WebAppSheet.qml`，按 manifest 工作，每个 `WebEngineView` 一个 QML `WebChannel`，里面注册三件（应用自带的桥走 `extraBridges` 扩展槽，如 codespace 的 fs 桥）：

| 注册为 | 对象 | 干什么 |
|---|---|---|
| `"channel"` | `SidecarChannel`（qink-plugin-shell 的频道级句柄；sidecar 类应用才有） | **路由的落点，频道即地址**。属性 `address` / `established` / `state` / `stateData` / `lastActiveAt` / `stateSummary`；方法 `send(text)`、`establish(params)`、`close(params)`；信号 `messageReceived(text)`、`opened`、`openFailed(reason)`、`closed`、`exited(exitCode)`、`startFailed(reason)`、`pendingDropped`、`stateChanged` |
| `"sheet"` | `SheetBridge`（宿主集成面，与 sidecar 无关） | `dark`（外壳主题是否为深色，sheet 绑 `Theme.dark`，QWebChannel 把带 NOTIFY 的属性同步给页面，页面据此切换浅色与深色；本机 Qt WebEngine 6.140 的 QML 设置里没有 colorScheme）；`title`（页面写回宿主，sheet 转写 handle）；`attached` / `attach()`（页面声明自己已接上通道）；`notice(name, data)` / `noticed(name, data)`（宿主 → 页面的通知）；`pageState`（页面状态备忘：不透明文本，跨页面重载仍在，sheet 关闭随桥销毁——pi-app 存 composer 未完成的输入与失败的消息行） |
| `"shell"` | `ShellBridge`（host API 桥） | 页面向外壳请事：打开外部链接、文件、浏览器 sheet，关本 sheet，直达子代理页签，聚焦会话 |

- 对象都带 `WebChannel.id` 附加属性。页面经 `@steer/plugin-shell` 的 `connectSidecarChannel()` 消费频道、经 `@steer/web-sdk` 的 `connectSheetBridge()` 消费 sheet 桥、经 `connectShellApi()` 消费 shell 桥——页面代码里没有 `qrc:///qtwebchannel/qwebchannel.js`，也不摸 Qt 对象。
- 频道与两座桥在视图之外创建：视图因隐藏而卸载时它们仍在（§3.2）。
- 页面发的、收的都是**纯 Pi JSON**。宿主写进后端管道时替它加上频道地址，回程按地址投回对应的频道。

**页面绑定流：attach → establish → 快照。** 页面每次加载成功、连上通道后依次做三件事：`sheet.attach()`（声明页面活着，宿主据此补投页面不在时攒下的通知，§3.2）；`channel.establish()`（= `channel.open`，页面每次重载后调一次，不带参数 = 复用宿主上次 open 的 cwd）；随后发 `get_state` 与 `get_entries` 取快照。establish 必须落在通道就绪之后——加载成功瞬间就 open 会抢在页面连上通道之前，后端在 open 上重放的行会丢——所以宿主不在加载成功时 establish，由页面接上通道后自己调。`restore: "auto"` 的 sheet 在 body 创建时宿主已 establish 过一次（带容器 cwd，幂等），页面这次只是重发：命中活着的 runtime 时后端先按序重放在途一轮的事件行，再重发未决的界面请求，最后应答（见[协议](pi-harness-protocol.md) §4.2）。

失败信号都让页面把等待中的一轮标成失败，成因不同；`closed` 不是失败，是关闭的收口回执。宿主（WebAppSheet）把前四个并进同一个 `failed` 红点，`opened` 是唯一可靠的恢复信号：

| 信号 | 何时发 | 页面做什么 |
|---|---|---|
| `exited(exitCode)` | 后端进程退出或起不来。`exitCode` 为 0 是正常退出，也就是空闲退出或回收退出；大于 0 是后端自己的退出码，或者终止它的信号号；-1 是启动失败（FailedToStart）或握手失败 | 把在途的一轮标失败。正常退出时没有在途的一轮 |
| `startFailed(reason)` | 找不到后端程序，或握手失败后本次运行不再自动重启：每条到达的命令都当场走一遍，队列不积压 | 标失败并提示重试。重试就是重发命令，宿主会再试拉起 |
| `openFailed(reason)` | `/host` 的 `channel.open` 应答 `ok: false`。应答归宿主（插件），不投信纸，所以经频道转告页面 | 标失败并提示重试。重试就是重新 establish |
| `pendingDropped()` | 本频道有命令被作废：进程退出时还没写出的，或者后端不可用时当场作废的 | 把在途的命令标失败 |
| `closed()` | `close()` 的收口回执：sidecar 的 `channel.close` 应答到达、或进程没跑 / 已退出而立即收口之后 | 页签正在关闭，把在途的一轮标失败，不再重试 |

子进程被信号终止时，QProcess 的 `finished` 给出的 `exitCode` 就是信号号，SIGSEGV 是 11，SIGKILL 是 9。【实测，Qt 6.12】

### 3.2 路由表与生命周期

宿主的「路由表」是**插件的频道表**（`SidecarProcess`：地址 → 频道句柄，条目存 `QPointer`），双向都用（会话和 sheet 一对一）。路由本身是确定性的，准确与否取决于这几条生命周期规则：

- **登记时机**：sheet 声明频道时地址已写——地址就是 sheet id 去掉 kind 前缀，sheet id 落盘在前、开频道在后（建 sheet 前 id 就要有，所以 uuid 由插件 `mintAddress` 铸）。写 `address` 即登记（attach：找回不重建，不通知 sidecar），所以应答/事件不可能早于登记到达；频道销毁即自动注销。`findChannel(address)` 只读查找、不建句柄（QML 绑定与自检探针用；`getChannel` 会顺手建一个，与 sheet 声明式持有的频道撞地址）。
- **地址 1:1**：同一个地址不许两个活频道——第二个来登记会被拒并告警，地址不动。同一会话不开进两个 sheet：用户要打开一个已开着的会话时，聚焦已有 sheet，不新建（`ShellStore` 的 focus-or-create）。
- **`close` 只对运行中的进程发。** 后端按需启动，不为「释放」把它拉起来。进程没跑就无事可做；正在启动时，把该地址还没写出去的 `channel.open` 从启动队列摘掉——close 取消了这次建立；两种情形都立即收口 `closed()`。进程在跑则等 sidecar 的 `channel.close` 应答才收口（等 ack 期间本频道的帧照常投递，比如释放时的收口状态）。
- **隐藏/已卸载的 sheet**：视图卸载了但会话可能还活着（turn 在跑）。频道与 sheet 桥留在表里，后端发来的行照常投给频道，只是没有页面在听——**瞬态流式事件不用丢**：页面切回时重载，绑定流里的 `establish` 先重放在途一轮的事件行（缓存上限 8 MiB，超限放弃不重放），页面把它与 `get_entries` 快照合并重建，条目按 id 去重；超限的那一轮退回「快照 + `message_end` 恢复」。同一趟 open 还让后端重发未决请求，所以**阻塞式请求（待应答的表单、提问）不会丢**。视图卸载时 sheet 桥的 `attached` 复位——宿主 → 页面的通知（跨 sheet 提醒、ask 跳转）只投给活页面，没投出的留在 `ShellStore` 的待投表里，等页面 `attach()` 或频道 `opened` 时补投。「等待输入」的页签标记留给真实前端做。
- **后端重启/崩溃**：地址在文件里持久，频道表不变（频道句柄常驻）；下一条命令到达时宿主拉起进程，页面重新 establish，事件仍带原地址，路由不受影响。在途的 turn 用 `exited` 标失败。
- **畸形行/未知地址**：记日志丢弃，不能让整个管道失步。单行超过 32 MiB 时整行丢弃；超限的半行丢到下一个换行为止，之后的正常行照常分发。无空格的整帧是公共频道（Pi 当 `default` 会话），投给进程句柄的公共频道面，没有监听者就丢弃。

### 3.3 注册上的约束【实测】

- `WebEngineView.webChannel` 只接受 QML 的 `WebChannel`，C++ 创建的 `QWebChannel` 报「Unable to assign」。
- 被注册的对象必须带 `WebChannel.id` 附加属性。
- 上下文属性和 C++ 单例不能直接注册，报「Cannot register an object without WebChannel attached property」。现有的 `Workspaces` 是 C++ 单例，桥不能照它的写法。
- `QML_SINGLETON` 的类带默认构造时，引擎不经过 `create()`，直接实例化。C++ 侧要拿到同一实例必须向引擎要（`singletonInstance`）；自己 `new` 会得到两份链路、两个后端进程。

### 3.4 安全面

- 通道默认不暴露给子框架。同源的 `srcdoc` iframe 里拿不到 `qt.webChannelTransport`。【实测】跨源子框架没有测。
- 频道与桥是特权面：它能发命令、能批准工具调用。页面里任何一次 HTML 注入都等于提权。页面不得把模型产出和工具产出当 HTML 渲染。

## 4. 大块内容

### 4.1 设计

1. 后端发现一条消息的序列化体积超过阈值（起始值 64 KB）时，不直接发送。它把内容存进内存里的一张表，发送一条引用：`{ type: "_zu/blob", blobId, bytes, mime }`（地址在信封上，负载不含 id）。
2. 页面需要时发一次 GET：`steer:/harness/blob/<sessionId>/<blobId>`。
3. Qt 的 scheme 处理器收到 GET 后，向后端发一条请求 `_zu/blob/get`，等到应答，把内容作为单次回复交还页面。

原型是 Pi 自己的做法：bash 工具的输出超过 2000 行或 50 KB 时，只传截断后的部分，完整输出存成文件并给出路径。【源码】

scheme 处理器是宿主里唯一知道一个方法名的部分。路由器对这些引用一无所知，它们和其他行一样按信封上的地址路由。

### 4.2 实施顺序

Pi 本身就把超大工具输出截断、完整内容存成文件并给出路径，历史也能用 `get_entries` 的 `since` 游标分页。所以这条通道只是兜底。

按本机会话文件的大小（中位数 40 KB，p99 1.1 MB），首版全走 QWebChannel 的代价是 p99 的会话多花约 5 ms 的 GUI 线程时间。所以大块内容路径先设计好、在协议里占位，等真的出现多兆字节的历史再启用。

### 4.3 scheme 的注意事项

- scheme 必须在创建 `QGuiApplication` 之前注册，晚注册会被静默忽略。【文档】
- 需要的标志：`SecureScheme`、`CorsEnabled`、`FetchApiAllowed`。带请求体的 POST 需要 `FetchApiAllowed`。【实测】
- 实测用的是 `Syntax::Path`，所有地址共用一个来源，页面和读取接口同源，不需要 CORS 头。【实测】应用页如果仍然从 `qrc:` 加载，跨来源读取是否需要额外的头没有测。
- 这个 Qt 版本的 `reply()` 只有 `QIODevice*` 一种重载，字节要包进 `QBuffer`。【实测】

## 5. 不采用的通道

### 5.1 自定义 scheme 的长连接

速度最快，但宿主没有办法结束它。置 EOF 标记、发 `readyRead`、发 `readChannelFinished`、关闭设备、销毁设备，五种做法页面都没有收到流结束，最后是页面侧超时中止才结束的。【实测】Qt 源码里 `reply()` 只把设备的 `readyRead` 转发到 IO 线程，判定流结束的代码没有找到。【源码】

「先发快照、再结束」这类请求响应语义因此做不了。单次回复不受影响。

### 5.2 `runJavaScript`

只能从宿主推到页面，页面到宿主还得另找通道；参数要拼进脚本源码；没有来源校验。

### 5.3 HTTP 或 WebSocket

与「仅 IPC」的约束冲突。

## 6. 谁负责什么

Pi 原生对接 qink-plugin-shell 后，宿主里没有 Pi 专属的通信代码；一件事只归一处：

| 角色 | 位置 | 做 | 不做 |
|---|---|---|---|
| **WebAppSheet**（通用 body） | `Steer/WebAppSheet.qml` | 按 manifest 找应用与入口；从 sheet id 派生频道地址；声明频道 / sheet 桥 / shell 桥并注册；`restore: "auto"` 时建 sheet 即 `establish({ cwd })`；把频道状态的框架级字段推到 sheet handle（busy / waiting / failed / unread / lastActiveAt）；终止契约（读最近一次状态裁决，proceed → `close({ graceMs })`，`closed` → `done`）；隐藏即卸载；跨 sheet 提醒与跳转经 `SheetHandle.noticeRequested` 转给 sheet 桥 | 解释 `stateData`；解释任何 Pi 负载；认具体应用 |
| **插件**（qink-plugin-shell） | `src/backend/plugins/shell/` | 频道表（地址 1:1）；按地址加/剥信封；`channel.open` / `channel.close` 的发送与应答配对（close 等 ack 才 `closed()`）；`channel.state` 转成频道的 `state` / `stateData` / `stateSummary` / `lastActiveAt` 属性；进程事件转发给全部活频道；对全部 sidecar 注入 `STEER_STATE_DIR` | 解释负载；决定会话何时休眠 |
| **sidecar-sdk** | `framework/sidecar-sdk/` | 行读写与背压；stdin 分帧；hello 握手编排；`/host` 的 open/close 应答编排（应用的 `channels` 回调 resolve → `ok:true`，抛错 → `ok:false` + 原话）；`channelState()` 报告状态 | 频道的含义（建会话？装载什么？）；Pi 的任何词汇 |
| **页面 SDK** | `@steer/plugin-shell`、`@steer/web-sdk` | 加载 qwebchannel.js、连 transport、取对象；把 Qt 对象包成有类型的客户端（属性 getter 读现值、`on(event)` 订阅、方法原样调）；dev 降级策略 | sidecar 协议；业务语义 |

进程监管本身（懒启动、启动前排队、登录环境、hello 版本校验、按行分帧、stderr 尾部、退出收尾）在 `steer::host::SidecarRuntime`，插件只组合它并解释自己的路由词汇——这一层的抽取记录见 [subapp-framework.md](subapp-framework.md) §5.2。

**握手。** `hello` 的应答里 `protocolVersion` 不等于宿主期望的值时，宿主关停进程、作废排队的命令并通知受影响的频道（`pendingDropped` + `exited(-1)`），本次运行内不再自动重启。否则每来一条命令就重启一次。「不再重启」按后端程序的路径记，测试时换一个程序路径还能再试（桩的 `STUB_PROTOCOL_VERSION` 就是干这个的）。期望的版本号两处：manifest `runtime.protocolVersion`（`subapps/pi.ts`，宿主从声明读）与 `contracts/src/frame.ts` 的 `PROTOCOL_VERSION`（后端 SDK 盖戳进应答），改一处要改另一处。

**后端不可用。** 找不到后端程序时，每条到达的命令都当场作废并通知，页面收到 `pendingDropped` 和 `startFailed`，队列不积压。程序在但起不来（FailedToStart）或握手失败走 `exited(-1)`。

**启动环境。** 后端的环境是应用当前的环境叠上登录 shell 的环境，两边都有的以登录 shell 为准，规则对标 VS Code；宿主自定的 `STEER_STATE_DIR`（宿主的状态根，对全部 sidecar 的约定）最后写、不被登录环境盖掉。细节见[进程模型](pi-harness-process-model.md) §6。解析是异步的，解析期间到达的命令照旧排队。

**退出。** 应用退出时（`aboutToQuit`；自检不走事件循环，链路析构兜底）宿主关后端 stdin，最多等 2 秒，超时连进程组一起杀。后端启动时进了独立的会话，按进程组杀不会波及宿主。宿主主动杀后端的几处都打带 pid 的告警。

QProcess 的三个行为【实测】：

- 向已经退出的子进程的 stdin 写数据不会杀死宿主，只是返回错误。
- 不读子进程的输出，数据会全部滞留在宿主的缓冲区里。后端的日志全走 stderr，必须持续读。
- 子进程被信号终止时，`finished` 给出的 `exitCode` 是信号号，`ExitStatus` 是 `CrashExit`。

## 7. 自检

自检驱动在 `src/selftest.cpp`，用环境变量逐层打开。判据是终端里的 PASS、FAIL 行，加上进程退出码。它会显示真实的窗口；不想让它弹出来就在前面加 `QT_QPA_PLATFORM=offscreen`，macOS 上整条链路（含 WebEngine 和真实后端）照常工作。【实测】

| 组 | 开关 | 接的是什么 | 证明什么 |
|---|---|---|---|
| P | `STEER_SELFTEST=1` | 测试桩 `script/stub-pi-harness.mjs`，经真实管道 | 路由、频道面（`channel.open` / `close` 的应答、`channel.state` → 频道属性 → handle）、按需启动、超长行、open 失败通知（桩地址 `fail-`）、装载状态转发（`boot-` 地址的独立频道）、登录环境整份覆盖的规则、协议版本不匹配（`STUB_PROTOCOL_VERSION`）、找不到后端程序（`startFailed`，不积压）、三处新建入口都有「对话」、页面经 `@steer/plugin-shell` 的频道发命令、真实前端产物的装载冒烟（`webAppSheet` / `webAppWebView` 探针：视图地址、根节点挂载、JS 控制台无错误） |
| W | 随 P | web sheet 导航到 qrc 自检夹具页 | 页面 `<title>` 与 favicon 经属性上报协议写入 handle，页签标签与图标跟随 |
| R | 再加 `STEER_SELFTEST_REAL_HARNESS=1` | 真实后端 `pi-harness/dist/zu`，状态目录指向临时目录，不叠登录 shell 环境，不碰 `~/.pi` | 页面自己的 `get_state` 往返；隔离环境里选不出模型；空闲退出后重新拉起并重新 establish；`prompt` 拿到失败应答 |
| T | 再加 `STEER_SELFTEST_QUIT_OPEN=1` | 最后一组的末尾不关会话页，进事件循环并立刻退出 | 退出关停了后端；引擎带着开着的会话页销毁不崩 |

```sh
make selftest       # P
make selftest-all   # P、P 加 T、R、R 加 T；任何一次退出码不是 0 就停
```

T 组判「不崩」只能靠进程退出码，所以 `selftest-all` 要检查退出码。R 组需要先构建后端，并调短后端的休眠和退出计时，这两个值由自检经环境变量传给子进程。

**串行纪律。** 自检各组合一律串行，同一台机器上也不要并行跑多份 selftest 或 `selftest-all`：剪贴板、输入焦点等 OS 级共享资源会互扰，并行会跑出互不相同的假失败（issues-1209 issue_5；CI 各平台腿本来就是独立机器、`make selftest-all` 内部顺序执行）。`src/main.cpp` 在装载 Main QML（建窗/抢焦点）之前以临时目录下按用户隔离的锁文件（`steer-selftest-<家目录 key>.lock`）兜底，持有到进程退出：拿不到锁会等前一实例结束；等满 15 分钟退出码 2，持锁进程已死则由 PID 判为陈旧锁并接管；锁文件建不了（如 TMPDIR 不可写）告警后跳过并发保护继续。

**自检（迁移后）**：Pi 对接 qink-plugin-shell 后，`src/selftest_pi.cpp` 的 TERMINATE / SUBSESSION / P / WAITFOCUS / R / SC 各组已按频道与进程句柄重写（TERMINATE 的 T5 换成 failure-safe 的新口径「崩溃仍问」；SC 组的页面层断言经频道事件、`stateData` 与 `@steer/plugin-shell` 的页面事实；对照迁移前：`git show d14e390d:src/selftest_pi.cpp`），断言语义逐条保留、四条 DOM 断言之外没有删除；上表「证明什么」一列就是迁移后的探针面。SC 组是真窗用例：窗口未上屏（`exposed=false`，后台进程拉起的 App 抢不到前台时有之）按 0×0 排版、合成点击全落空——`[SC 环境]` 行如实打印，`exposed=true` 才算有效跑法；并发负载下合成鼠标偶有落空（既有 flake），`回归S1/S2` 中缝拖拽同款。此外能跑且绿的是：外壳默认组（shell groups）、RESTORE（频道登记/注销探针经 `findChannel`）、CODESPACE（`webAppSheet` 探针）、CAPABILITIES，以及 headless 的 `shell_plugin_test` / `sidecar_runtime_test` 与 qmltestrunner 的 `tst_SheetBridge` / `tst_SidecarChannelWebChannel`。

R 组不发真实的模型请求。它关掉登录 shell 环境的解析，把各家模型的凭据从应用环境里摘掉，并断言后端选不出模型：没有凭据时 `get_state` 里的 `model.id` 是 `unknown`。【实测】断言不过就不发 `prompt`，否则这一条就真的打到模型上去了。

终止契约与子代理只读页签两组（TERMINATE / SUBSESSION）见 [sheet-termination-protocol.md](sheet-termination-protocol.md) §9。

### 7.1 排查内存问题

AddressSanitizer 是编译器自带的内存错误检测。打开它重新编译一份应用，访问已释放的内存、越界这类错误会当场报出来，并给出出错的位置和那块内存是在哪里释放的。它只用于排查：编出来的程序慢，日常的 `make dev` 和 `make selftest-all` 用的构建不带它。

用的时候编到单独的目录里，不动日常的构建目录：

```sh
cmake -S . -B /tmp/steer-asan -G Ninja -DCMAKE_PREFIX_PATH=/opt/homebrew \
      -DCMAKE_BUILD_TYPE=RelWithDebInfo \
      -DCMAKE_CXX_FLAGS="-fsanitize=address -fno-omit-frame-pointer" \
      -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=address"
cmake --build /tmp/steer-asan
STEER_SELFTEST=1 STEER_SELFTEST_REAL_HARNESS=1 /tmp/steer-asan/Steer.app/Contents/MacOS/Steer
```

这类问题的表现离根因很远：一次崩溃在页签条的 Repeater 里，栈底是自己写的自检，根因是自检夹具里一个悬空的引用。【实测】

写自检时有一处容易错。以长寿命对象为上下文的连接，lambda 不能按引用捕获块内的局部变量。块结束后连接还在，信号再来就是往已经失效的栈里写。【实测】`src/selftest.cpp` 里的 `ScopedConnection` 出作用域即断开，就是为此。

## 8. 未验证

- 跨来源读取，也就是应用页从 `qrc:` 加载、读取接口在 `steer:` 下。
- 多个视图并发时的路由开销。
- 从 Finder 或 Dock 实际启动时的环境。自检用 `ZDOTDIR` 夹具近似。
- Windows 和 Linux 上的全部数字。
