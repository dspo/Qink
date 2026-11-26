# 坑清单

> 每条带依据标签。§6 是实测后确认不成问题的担心。

## 1. 最可能先遇到的

1. **PATH 和代理变量到不了后端。**【源码】Pi 执行命令用 `bash -c`，不带登录 shell； 也没有做登录环境解析。从 Finder 或 Dock 启动时 `PATH` 只有系统目录，agent 找不到用户装的工具。shell 配置里的代理变量大概率同样到不了。【推断】从终端启动时看不出来。对策：启动后端前解析一次登录 shell 环境。

2. **会话 sheet 不能沿用「常驻不重载」。**【实测】每个 `WebEngineView` 是一个独立的渲染进程。对策：隐藏即卸载，状态放后端，切回来重建。

3. **剪贴板 API 默认永久挂起。**【实测】真实点击后调用 `navigator.clipboard.readText()`，1.5 秒内没有任何返回，既不成功也不失败。对策：在 `onPermissionRequested` 里应答，或让页面不依赖剪贴板 API。

4. **桥对象的注册方式有约束。**【实测】见[传输](pi-harness-transport.md) §3.2。

5. **Qt 版本之间的 API 漂移。**【实测】`CMakeLists.txt` 要求 Qt 6.8，开发机是 Qt 6.12、Qt WebEngine 6.140。`WebEngineScript` 在 QML 里已经不可创建，报「Element is not creatable」。对策：下限定成实际开发的版本；查文档时看模块版本。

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
- **外观一致性。**【推断】字体、滚动条（`showScrollBars` 默认开）、右键菜单、主题、查找都要另做一套桥接。
- **超大会话内容。**【先例】Pi 上游 #12416：终端界面里一个超大段落把内存吃到 2.4 GB。转录渲染要设单条上限并做虚拟化。

## 3. QWebChannel

- **大负载占 GUI 线程。**【实测】8 MB 约 40 ms。大块内容走自定义 scheme 的单次读取。
- **槽在 GUI 线程执行。**桥方法里不做重活。
- **就绪握手。**【推断】页面每次重载通道都会重建。Store 要先握手再重放状态。
- **子框架。**【实测】同源 iframe 里拿不到通道。跨源子框架没有测。

## 4. 后端宿主

- **stderr 不读会堆内存。**【实测】子进程的输出全部滞留在宿主缓冲区。后端的日志全走 stderr。对策：持续读，只留尾部。
- **Windows 的进程树。**【文档】`QProcess::kill()` 只终止直接子进程，工具起出来的孙进程会留下。对策：Job Object。Pi 自己在 Windows 上用 `taskkill /F /T` 清理 shell 进程树。【源码】
- **Windows 依赖 Git Bash。**【源码】Pi 在 Windows 上找不到 bash 就报错。
- **必须应答后端发来的请求。**审批、表单、`_zu/ask/create`，不应答这一轮就一直停着。
- **取消。**Pi 的 `abort` 是命令，有应答。进程退出时所有未决的请求要显式失败。
- **空会话。**Pi 在首条消息之前不落盘，恢复时得到「会话不存在」要原地重建。
- **`_zu/*` 没有版本协商。**握手后校验版本，对「方法不存在」降级。
- **读取不能被渲染拖慢。**后端在宿主读得慢时会阻塞，而共享进程意味着所有会话一起停。宿主的读取和解析要与页面解耦。
- **会话索引。**由宿主读 `~/.pi/agent/sessions` 目录得到，不为此启动后端。不要把含 base64 图片的会话文件整份加载。

## 5. 打包与分发

- **两个 helper。**【文档】`QtWebEngineProcess` 和后端二进制都要嵌套签名，前者要带 entitlements，后者要 JIT 权限。两者都没有用真的 Developer ID 验证过。
- **Mac App Store。**【文档】Qt 文档明确说带 Qt WebEngine 的应用不兼容 Mac App Store。
- **Linux 沙箱。**【文档】Debian 和 Ubuntu 系默认关闭非特权用户命名空间，Ubuntu 的 AppArmor 还会额外限制。随包安装 AppArmor profile，不要用 `--no-sandbox` 绕过。
- **Windows 部署。**【文档】`QtWebEngineProcess.exe`、resources、`qtwebengine_locales`、VC++ Redistributable 都要带上。
- **资源里的前端 JS。**【文档】使用 Qt Quick Compiler 时，被 HTML 加载的资源内 JS 要加进 `QTQUICK_COMPILER_SKIPPED_RESOURCES`，否则页面会坏。
- **开发与测试。**【推断】前端进资源后每次改动都要重编；端到端测试要走 CDP。
- **许可声明。**Bun 静态链接了 LGPL-2 的 JavaScriptCore，随包要有第三方声明和重链接说明。
- **编译目标。**【源码】目前只构建过 `bun-darwin-arm64`。其余四个目标上后端零验证。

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
