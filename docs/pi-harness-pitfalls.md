# 坑清单

> 每条带依据标签。§6 是实测后确认不成问题的担心。

## 1. 最可能先遇到的

1. **PATH 和代理变量到不了后端。**【源码】Pi 执行命令用 `bash -c`，不带登录 shell； 也没有做登录环境解析。从 Finder 或 Dock 启动时 `PATH` 只有系统目录，agent 找不到用户装的工具。shell 配置里的代理变量大概率同样到不了。【推断】从终端启动时看不出来。对策：拉起后端前解析一次登录 shell 环境。要用登录加交互的 shell，只加 `-l` 读不到 `.zshrc`。细节见[进程模型](pi-harness-process-model.md) §6。

2. **会话 sheet 不能沿用「常驻不重载」。**【实测】每个 `WebEngineView` 是一个独立的渲染进程。对策：隐藏即卸载，状态放后端，切回来重建。

3. **剪贴板 API 默认永久挂起。**【实测】真实点击后调用 `navigator.clipboard.readText()`，1.5 秒内没有任何返回，既不成功也不失败。对策：在 `onPermissionRequested` 里应答，或让页面不依赖剪贴板 API。

4. **桥对象的注册方式有约束。**【实测】见[传输](pi-harness-transport.md) §3.2。

5. **Qt 版本之间的 API 漂移。**【实测】`CMakeLists.txt` 要求 Qt 6.8，开发机是 Qt 6.12、Qt WebEngine 6.140。`WebEngineScript` 在 QML 里已经不可创建，报「Element is not creatable」。对策：下限定成实际开发的版本（2026-12 已把下限提到 6.12）；查文档时看模块版本。
6. **用 QML 建 `WebEngineProfile` 有一条弃用预告。**【实测，Qt 6.12】启动时报「Please use WebEngineProfilePrototype for profile creation from 6.9」。它指向的类型只在私有头文件里，注明随时可能变；公开的建法目前可用。先保留公开写法，见[决策记录](pi-harness-decisions.md) Q21。
7. **新建页面的入口写死在各处，容易漏。**【实测】能新建页面的入口：侧栏项目行的「+」、页签条的「+」、空容器页（曾经还有标题栏的「···」，已移除），各自把种类写死在 QML 里；页签条的「+」还要已有页签才显示。「对话」最初只加在页签条那一处，结果是找不到入口。自检现在按 `newSheetMenu` 前缀逐处查有没有「对话」，再加新种类时各处都要改。

7. **常规消息没有 `entry_appended`。**【源码】Pi 1.10.0 只对特殊条目发 `entry_appended`，用户、助手、工具结果消息落盘时不发。按「每条消息后跟一条 `entry_appended`」写的前端会让用户的消息永远等不到认领、被助手回复挤到后面；更坏的是照同一错误前提写的测试桩会让单测与自检全绿。对策：实时行以 `message_end` 定稿，快照按消息 `timestamp` 对齐；测试桩照真实协议（不给消息发 `entry_appended`）；端到端断言转录的 DOM 顺序。

8. **给 mermaid 的产物再套一层 SVG 消毒，节点标签会全丢。**（v2 的管线不再用 DOMPurify——消毒走 hast，mermaid 产物照样不经第二层消毒，教训不变。）【实测】DOMPurify 3.5.0 的 SVG profile 不认 `<foreignObject>`，连内容整段剥掉；mermaid 默认用 `<foreignObject>` 承载标签，于是 flowchart / class / state / ER / mindmap 画出来是一堆空盒子（sequence / pie / gantt 用 `<text>`，不受影响——只测这几类发现不了）。bun 的测试环境跑不了真 mermaid，手写「产物形状」的单测照样全绿。对策：产物直接内联，依赖 mermaid 的 `securityLevel: "strict"`（主流做法）；要动这条路径，先在真浏览器里把十类图各画一遍。

9. **mermaid 解析失败会往页面里插一张错误图。**【实测】默认配置下 `mermaid.render` 失败时把「Syntax error in text」的炸弹图插进 `document.body`，聊天页底下多出一大块。对策：`suppressErrorRendering: true`，失败由调用方处理（留代码占位）；每张图的渲染各自 try/catch，一张坏图不挡后面的图。

10. **模型写的 SVG 直接塞进 `<img>` 是空图。**【实测】`<img>` 里的 SVG 按严格的 XML 文档解析：漏 `xmlns`、属性不带引号、文本里裸 `&`、HTML 风格的未闭合标签，内联时浏览器宽容，作为独立文档就不渲染。对策：先按 XML 解析（良构的原样用），不成再按 HTML 解析并用 `XMLSerializer` 重新序列化（补 `xmlns`、转义该转义的）。测试环境（happy-dom）的 XML 解析器不支持 CDATA，这一条留给真浏览器验证。

11. **mermaid 图源里的指令能把 CSS 写进页面。**【实测】`%%{init: {"themeCSS": …}}%%`（以及开头的 YAML front matter）的内容会进产物的 `<style>`。mermaid 12.3.0 把这些规则限定在图自己的 id 之下，够不到 SVG 之外的宿主元素；主题变量里的注入会被它过滤掉。但其中的 `url()` 仍会让页面发请求——渲染期间（mermaid 为量文字尺寸会先把带 `<style>` 的 SVG 挂到文档上）和内联之后都是如此。这是「模型内容默认不出网」的一个已知缺口，靠逐条过滤堵不干净；结构性对策是给会话页加 CSP（`img-src data:`、`connect-src 'none'`），要先确认 qrc 来源下 `'self'` 的匹配与开发模式的差异，[待决策](pi-harness-decisions.md)。

## 2. WebEngineView 的设置与外壳集成

- **拖放会导航走。**【文档】`navigateOnDropEnabled` 默认开启，把文件拖到视图上会导航离开。关闭它。
- **未知 scheme。**【文档】`unknownUrlSchemePolicy` 默认允许用户点击未知 scheme，模型输出里的链接可能拉起外部应用。设为 `DisallowUnknownUrlSchemes`，`onNavigationRequested` 只放行应用页自身。这个属性在 `WebEngineView` 的 `settings` 上，不在视图本身。【实测，Qt WebEngine 6.140】
- **`window.open`。**【文档】`javascriptCanOpenWindows` 默认开启。`onNewWindowRequested` 一律拒绝。本版的 `WebEngineNewWindowRequest` 没有 `action` 属性，不调用 `openIn()` 就是拒绝。【实测，Qt WebEngine 6.140】
- **本地页面可读其他 file 地址。**【文档】`localContentCanAccessFileUrls` 默认开启。关闭它。
- **远程图片。**【文档】`autoLoadImages` 默认开启，模型输出里的图片地址可以当追踪信标。file 来源的页面默认不能访问远程地址，这是保护；换成自定义 scheme 后要重新确认。
- **profile 共用。**【推断】默认 profile 与浏览器 sheet 共用 cookie、缓存和权限。会话页用独立的 profile。
- **页面来源。**【文档】`loadHtml` 上限 2 MB。自定义 scheme 必须在创建 `QGuiApplication` 之前注册，否则被静默忽略。
- **快捷键的优先级。**【实测】视图有焦点时，QML 的 `Shortcut` 照常触发并截走按键，页面只收到修饰键。外壳注册过的组合，页面永远收不到。对策：快捷键表只在一处定义。
- **焦点。**【实测】点击视图内部才获得焦点。`focusOnNavigationEnabled` 默认关闭，重载不抢焦点。
- **渲染进程崩溃。**【文档】有 `renderProcessTerminated` 信号。页面必须能从后端状态重建；重载要有次数上限。
- **加载成功瞬间的 open 抢在通道就绪之前。**【推断】页面重载后，后端要在一条 open 上重放在途一轮的事件行并重发未决请求，这条 open 必须落在页面连上通道之后。所以桥在加载成功时只复位「已发过 open」，让页面接上通道后的第一条命令去触发它；当场 open 的话，重放的行会落在页面连上 QWebChannel 之前而丢掉。页面接上通道就连发 `get_state` 与 `get_entries`，第二条总会触发。
- **外观一致性。**【推断】字体、滚动条（`showScrollBars` 默认开）、右键菜单、主题、查找都要另做一套桥接。
- **超大会话内容。**【先例】Pi 上游 #12416：终端界面里一个超大段落把内存吃到 2.4 GB。转录渲染要设单条上限并做虚拟化。

## 3. QWebChannel

- **大负载占 GUI 线程。**【实测】8 MB 约 40 ms。大块内容走自定义 scheme 的单次读取。
- **槽在 GUI 线程执行。**桥方法里不做重活。
- **就绪握手。**【推断】页面每次重载通道都会重建。Store 要先握手再重放状态。宿主侧的对应物：重放在途一轮的事件行挂在页面接上通道后第一条命令触发的那次 open 上（见 §2 的 open 时序条目）。
- **子框架。**【实测】同源 iframe 里拿不到通道。跨源子框架没有测。

## 4. 后端宿主

- **stderr 不读会堆内存。**【实测】子进程的输出全部滞留在宿主缓冲区。后端的日志全走 stderr。对策：持续读，只留尾部。
- **Windows 的进程树。**【文档】`QProcess::kill()` 只终止直接子进程，工具起出来的孙进程会留下。对策：Job Object。Pi 自己在 Windows 上用 `taskkill /F /T` 清理 shell 进程树。【源码】
- **Windows 依赖 Git Bash。**【源码】Pi 在 Windows 上找不到 bash 就报错。
- **必须应答后端发来的请求。**表单（confirm/input/select）、提问（`_zu/ask/answer`），不应答这一轮就一直停着。
- **在途一轮的事件行缓存有上限（8 MiB）。**超限就放弃缓存且不再重放，日志里说明：重放半截只会得到一条永远补不全的消息。这一轮退回「`get_entries` 快照 + `message_end` 恢复」，页面在 `message_end` 到达前看不到这条消息的前半段。
- **取消。**Pi 的 `abort` 是命令，有应答。进程退出时所有未决的请求要显式失败。
- **空会话。**Pi 在首条消息之前不落盘，恢复时得到「会话不存在」要原地重建。
- **`_zu/*` 没有版本协商。**握手后校验版本，对「方法不存在」降级。
- **读取不能被渲染拖慢。**后端在宿主读得慢时会阻塞，而共享进程意味着所有会话一起停。宿主的读取和解析要与页面解耦。
- **自检不走事件循环时 `aboutToQuit` 不触发。**【实测】挂在 `aboutToQuit` 上的退出清理要自检里显式进一次事件循环才跑得到，析构函数里也要兜底。
- **自检会调到真实模型。**【实测】登录环境整份带过去之后，用户 shell 配置里的凭据会进后端。接真实后端的测试要关掉解析（`STEER_PI_NO_LOGIN_ENV=1`）、摘掉应用环境里的凭据，并确认后端选不出模型再发 `prompt`：没有凭据时 `get_state` 里 `model.id` 是 `unknown`，有一把 `ANTHROPIC_API_KEY` 时是一个具体的 Claude 模型。
- **后端的环境里有凭据，不要打印。**宿主和后端的日志只记变量的个数，不记内容。
- **会话索引。**由宿主读 `~/.pi/agent/sessions` 目录得到，不为此启动后端。不要把含 base64 图片的会话文件整份加载。

## 5. 打包、前端构建与分发

- **两个 helper。**【文档】`QtWebEngineProcess` 和后端二进制都要嵌套签名，前者要带 entitlements，后者要 JIT 权限。两者都没有用真的 Developer ID 验证过。
- **Mac App Store。**【文档】Qt 文档明确说带 Qt WebEngine 的应用不兼容 Mac App Store。
- **Linux 沙箱。**【文档】Debian 和 Ubuntu 系默认关闭非特权用户命名空间，Ubuntu 的 AppArmor 还会额外限制。随包安装 AppArmor profile，不要用 `--no-sandbox` 绕过。
- **Windows 部署。**【文档】`QtWebEngineProcess.exe`、resources、`qtwebengine_locales`、VC++ Redistributable 都要带上。
- **被 HTML 加载的资源内 JS 与 Qt Quick Compiler。**【文档】qmake 下要把这类资源列进 `QTQUICK_COMPILER_SKIPPED_RESOURCES`，否则页面会坏。它是 qmake 变量，CMake 没有对应物；本项目经 `qt_add_resources` 嵌入的前端产物不进 qmlcachegen 的管线。【实测，Qt 6.12】构建图里 54 处 qmlcachegen 命令无一引用 `pi-app/dist`，不需要也无法设置。
- **开发与测试。**前端产物是原生应用的构建输入：`cmake --build` 自动跑前端构建（源码没变不重跑），改前端不用手工重建。在浏览器里开发页面用开发夹具（脚本化后端经一个本地 WebSocket 服务扮演宿主，见[前端](pi-harness-frontend.md)）；端到端自检经 `runJavaScript` 驱动真实页面，不需要 CDP。【实测】
- **许可声明。**Bun 静态链接了 LGPL-2 的 JavaScriptCore，随包要有第三方声明和重链接说明。
- **编译目标。**【源码】目前只构建过 `bun-darwin-arm64`。其余四个目标上后端零验证。
- **测试环境与打包产物对 CommonJS 的互操作不一致。**（例子里的 `@vscode/markdown-it-katex` 已随 v1 的 Markdown 管线退役；教训对任何 CommonJS 依赖都成立。）【实测】TypeScript 编译出的 CommonJS 包（`exports.default = fn`、没有 ESM 入口，例如 `@vscode/markdown-it-katex`）在 `bun test` 里默认导入是函数，在打包产物里按 Node 语义是整个 `exports` 对象——页面在 Qt WebEngine 里启动即抛 `TypeError: x.apply is not a function`，而单测全绿。对策：导入处显式归一（函数则直接用，否则取 `.default`）；自检 P 组的「JS 控制台无错误」判据负责在真实引擎里抓住这一类问题，无头 Chrome 加载产物可以在更早的阶段复现。
- **产物文件名必须固定。**【实测】宿主把 `pi-app/dist` 逐文件嵌进 qrc：入口恒为 `app.js`、CSS 恒为 `app.css`，延迟加载的重依赖（mermaid、shiki、katex）各自成 chunk、文件名由 `manualChunks` 定，不随内容哈希。
- **前端构建与 rcc 同一次构建会慢一拍。**【实测】ninja 在构建开始时判定脏净；rcc 的输入若只是「恰好会被另一步更新的文件」，同一次构建里它拿到的是上一份 dist。把 dist 声明为前端构建步的 `OUTPUT` 才链式调度到位。表现为「改了 CSS 但应用里还是旧样式」，再构建一次才好。
- **文档级滚动条是弹出层溢出的信号。**【实测】body overflow 默认 visible 时，绝对定位的菜单/对话框溢出视口会把文档撑出双向滚动条，浏览器并自动滚动去显示弹出层——看起来像「页面不跟 sheet 尺寸」。锁 body overflow 与高度链，弹出层做视口内避让。

## 6. 已排除的担心

- **合成与层叠。**【实测】z 序、`opacity`、`clip` 对 `WebEngineView` 都生效，菜单和拖拽覆盖层可以罩住它。
- **SIGPIPE。**【实测】向已经退出的子进程的 stdin 写数据不会杀死宿主。
- **优雅退出。**【实测】关闭 stdin 即可让后端干净退出，退出码 0，没有残留进程。
- **通道暴露给子框架。**【实测】同源 iframe 里拿不到通道。
- **快捷键被视图吞掉。**【实测】不会被吞。

## 7. 还没验证的

- Windows 和 Linux 上的全部行为，以及签名与公证。
- 中文输入法在 composer 里的表现。
- 拖放和未知 scheme 的实际表现，目前只有文档依据。
- 切回 sheet 时的焦点恢复。
- `WebEngineScript` 在 Qt WebEngine 6.140 里的正确写法。
- 大帧 JSON 解析的耗时。
- 从 Finder 或 Dock 实际启动时的环境。自检用 `ZDOTDIR` 夹具近似了登录 shell 这一段。
- Linux 上的登录环境解析：代码路径已经具备，没有实测。Windows 不做。
- 开发期间出现过一次 `QQuickWebEngineView::setProfile` 里的段错误，崩在异步组件的收尾阶段。当时是返工前的中间代码，之后没有复现，显式把 `profile` 设成 `null` 也不崩。【实测】原因没有定位到；再出现时可以从这里查起。
- 用 AddressSanitizer 编出来的排查用构建（见[传输](pi-harness-transport.md) §7.1）在并发负载下，约 120 次运行里有 2 次，应用刚拉起的子进程被 SIGKILL 杀掉。宿主里几处主动终止后端的地方都有日志，那两次一条都没多出来；没有应用在场时用同样的方式起停子进程，150 次里没有出现；普通构建在同样的负载下 87 次里也没有出现。【实测】现象是应用收到 `backendExited(9)`，下一条命令到达时重新拉起，自己恢复了。来源没有定位到，倾向于是这种构建在重负载下的行为。
