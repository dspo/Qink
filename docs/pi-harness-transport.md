# 页面与宿主之间的进程内传输

## 1. 结论

不监听端口，不使用 HTTP 和 WebSocket。进程内通道用两种，各用实测下来最合适的部分：

- **QWebChannel** 走命令和事件。页面侧是纯 Pi JSON 行，不带地址；寻址由路由层负责（见[线协议](pi-harness-protocol.md) §2）。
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

- 每个 `WebEngineView` 一个 QML `WebChannel`，里面注册一个桥对象。**桥本身就是地址**：一个 sheet 一座桥，页面不需要在消息里写自己是谁。
- 桥对象带 `WebChannel.id` 附加属性，页面经 `qrc:///qtwebchannel/qwebchannel.js` 连接。
- 成员只有三个：方法 `send(jsonLine)`，页面到宿主；信号 `lineReceived(jsonLine)`，宿主到页面（不叫 `event`，避免与 `QObject::event` 重名）；信号 `backendExited(exitCode)`，后端进程意外退出。
- 页面发的、收的都是**纯 Pi JSON**。宿主写进后端管道时替它加上路由前缀 `/sessions/<id>`，回程剥掉前缀投回对应的桥。

`backendExited` 让页面能把等待中的一轮标成失败。宿主不为此产生协议消息。

### 3.2 路由表与生命周期

宿主维护**一张 id↔sheet 表**，双向都用（会话和 sheet 一对一）。路由本身是确定性的，准确与否取决于这几条生命周期规则：

- **登记时机**：发 `open` 之前就登记映射，所以应答/事件不可能早于映射到达。close/丢弃时注销。
- **1:1 约束**：同一会话不开进两个 sheet。用户要打开一个已开着的会话时，聚焦已有 sheet，不新建。
- **隐藏/已卸载的 sheet**：视图卸载了但会话可能还活着（turn 在跑）。此时后端仍发该 id 的行——**瞬态流式事件可以丢**（页面切回时 `get_entries` 从文件重建，不丢持久状态）；**阻塞式请求（审批 `select`、提问）不能丢**，宿主给页签打「等待输入」标记，并让后端在重新附着时重发未决请求。
- **后端重启/崩溃**：id 在文件里持久，映射还在；重启后重新 `open`，事件仍带原 id，路由不受影响。在途的 turn 用 `backendExited` 标失败。
- **畸形行/未知 id**：记日志丢弃，不能让整个管道失步。

### 3.3 注册上的约束【实测】

- `WebEngineView.webChannel` 只接受 QML 的 `WebChannel`，C++ 创建的 `QWebChannel` 报「Unable to assign」。
- 被注册的对象必须带 `WebChannel.id` 附加属性。
- 上下文属性和 C++ 单例不能直接注册，报「Cannot register an object without WebChannel attached property」。现有的 `Workspaces` 是 C++ 单例，桥不能照它的写法。

### 3.4 安全面

- 通道默认不暴露给子框架。同源的 `srcdoc` iframe 里拿不到 `qt.webChannelTransport`。【实测】跨源子框架没有测。
- 桥是特权面：它能发命令、能批准工具调用。页面里任何一次 HTML 注入都等于提权。页面不得把模型产出和工具产出当 HTML 渲染。

## 4. 大块内容

### 4.1 设计

1. 后端发现一条消息的序列化体积超过阈值（起始值 64 KB）时，不直接发送。它把内容存进内存里的一张表，发送一条引用：`{ type: "_zu/blob", blobId, bytes, mime }`（地址在信封上，负载不含 id）。
2. 页面需要时发一次 GET：`steer:/harness/blob/<sessionId>/<blobId>`。
3. Qt 的 scheme 处理器收到 GET 后，向后端发一条请求 `_zu/blob/get`，等到应答，把内容作为单次回复交还页面。

原型是 Pi 自己的做法：bash 工具的输出超过 2000 行或 50 KB 时，只传截断后的部分，完整输出存成文件并给出路径。【源码】

scheme 处理器是宿主里唯一知道一个方法名的部分。路由器对这些引用一无所知，它们和其他行一样按信封上的 id 路由。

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

## 6. 桥的职责

| 做 | 不做 |
|---|---|
| 按行分帧，单行上限 32 MiB | 解释协议，除了读取路由前缀 |
| 按信封上的 id 查表路由 | 保存会话状态 |
| 进程不在运行时拉起，启动后写出排队的命令 | 决定会话何时休眠 |
| 持续读 stderr，只留尾部 | 解析事件负载 |
| 应用退出时结束后端 | |

QProcess 的两个行为【实测】：

- 向已经退出的子进程的 stdin 写数据不会杀死宿主，只是返回错误。
- 不读子进程的输出，数据会全部滞留在宿主的缓冲区里。后端的日志全走 stderr，必须持续读。

## 7. 未验证

- 跨来源读取，也就是应用页从 `qrc:` 加载、读取接口在 `steer:` 下。
- 多个视图并发时的路由开销。
- Windows 和 Linux 上的全部数字。
