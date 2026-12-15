pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import QtWebChannel
import QtWebEngine

// WebEngine 承载的 sheet 的通用 body（manifest hosting "web-app"；浏览器 kind 除外，
// 那是 WebSheet）：按 manifest 工作，宿主 QML 里没有任何应用的专属文件——Pi 的
// 对话/子代理只读页签、代码空间都是它，差异（入口 URL、运行时声明、surface 策略）
// 全在 subapps/<id>.ts。SheetHost 按 kind 分派到这里并注入 sheetId/shown/handle/
// lifecycle/seed，应用自带的桥走 extraBridges 扩展槽。
//   - 频道 / sheet 桥 / shell 桥在视图之外创建：视图因隐藏而卸载时它们仍在——
//     频道是路由的落点，sidecar 仍会向该地址投帧（瞬态事件可丢，页面重载后
//     establish 重放在途一轮的事件并重发未决的界面请求）。
//   - 页面地址命令式设置（声明式绑定会与视图自身的导航互相干扰），不带 hash
//     路由：页面从频道对象的 address 知道自己是谁（桥才是地址）。
//   - 隐藏即卸载（Loader.active 跟随 shown）：每个 WebEngineView 是独立渲染
//     进程，切回来时重建并重载；卸载时 sheet 桥的 attached 复位（页面不在，
//     宿主 → 页面的通知不能投给不存在的页面）。
//   - 状态 → handle 只用频道报告的框架级字段（state / lastActiveAt /
//     stateSummary），不解析 stateData（对宿主不透明，页脚/装载清单归页面）。
Item {
    id: root

    // 自检按名字定位本 body（V/P 组读 WebChannel 登记探针）
    objectName: "webAppSheet"

    // SheetHost 注入
    required property string sheetId
    // 是否正被显示（投影 place === 0）：false 时卸载视图
    property bool shown: true
    // 属性上报协议句柄（docs/sheet-handle-protocol.md）；标题由页面经 sheet 桥上报
    required property SheetHandle handle
    // 终止契约对象（docs/sheet-termination-protocol.md）：graceful kind 必须实现
    required property SheetLifecycle lifecycle
    // 恢复种子：描述符 params（描述符自带参数，应用自带的桥在调用方按它取值）
    property var seed: ({})
    // 应用自带的桥（如 codespace 的 fs 桥）：元素在调用方声明并挂 WebChannel.id，
    // 与频道 / sheet 桥 / shell 桥并列注册进本 sheet 的 WebChannel
    property list<QtObject> extraBridges: []

    // ---- 找应用：manifest 是唯一的差异源 ----
    // kind → surface spec（带 appId），appId → 整份 manifest（runtime 与入口）
    readonly property var spec: AppRegistry.surfaceSpec(root.handle.kind)
    readonly property var app: AppRegistry.app(root.spec.appId || "")
    // sidecar 类应用才有频道（qink-plugin-shell 的进程级句柄 + 频道级句柄）
    readonly property bool isSidecar: root.app.runtime !== undefined && root.app.runtime.type === "sidecar"
    // 有进程句柄才有频道可开：非 sidecar 应用，或句柄取不到（声明非 singleton /
    // 未声明，原因在 SidecarPlugin.lastError）都按「无频道」走——不 establish、
    // 终止直接 needsTime
    readonly property bool hasChannel: root.process !== null
    // 声明了 shell.* 能力的应用才注册 shell 桥（capabilities「声明 == 接线」纪律，
    // docs/subapp-framework.md §8.2：未声明的能力不得出现在通道里；codespace 只读
    // 预览就没有外壳动作）。桥对象照旧声明，只是不进通道
    readonly property bool hasShell: {
        const caps = root.app.capabilities
        if (!caps || typeof caps !== "object")
            return false
        for (let i = 0; i < caps.length; i++)
            if (String(caps[i]).startsWith("shell."))
                return true
        return false
    }
    // 只读查看器类 surface：不计 unread、终止不问用户直接 needsTime（页面从自己的
    // 后端读 readOnly）——三条都由 manifest 的这一个旗标派生，这里不认具体 kind
    readonly property bool readOnlySurface: root.spec.readOnly === true
    // 入口 URL（manifest webApp.entry，如 qrc:///steer/pi-app/index.html）
    readonly property string entry: root.app.webApp !== undefined ? (root.app.webApp.entry || "") : ""
    // 导航只放行本应用 qrc 目录前缀（入口所在的目录，如 qrc:///steer/pi-app/）
    readonly property string entryDir: root.entry.substring(0, root.entry.lastIndexOf("/") + 1)

    // 频道地址 = sheet id 去掉第一个 ':' 及之前的 kind 前缀（session:<uuid> →
    // <uuid>；subsession:<captain>/<run> → <captain>/<run>）：sheet id 是宿主铸的
    // 持久身份，落盘在前、开频道在后——地址由 sheet 带进来，频道不另铸
    readonly property string address: {
        const at = root.sheetId.indexOf(":")
        return at >= 0 ? root.sheetId.substring(at + 1) : root.sheetId
    }
    // 工作目录：取所属容器的（registry 里可能存 ~ 简写，展开成家目录），拿不到
    // 容器则空串——不替 sidecar 回退（Pi 的 __chat__ 回退归 pi-harness 自己）
    readonly property string sessionCwd: {
        const cid = ShellStore.sheetContainer[root.sheetId] || ""
        const cwd = ShellStore.containerOf(cid).cwd || ""
        return cwd !== "" ? Workspaces.expandPath(cwd) : ""
    }

    // 进程级句柄：宿主监管的单实例（SidecarPlugin.instance 懒建句柄，进程在首条
    // 出站帧到达时才拉起）；非 sidecar 应用为 null
    readonly property SidecarProcess process: root.isSidecar ? SidecarPlugin.instance(root.spec.appId) : null

    // 「sheet 可见 + 窗口活跃」：unread 的唯一抑制条件（不可见时要留下未读，
    // 回来才清）。Window.window 在 body 尚未挂上窗口时为空，按不可见处理
    readonly property var hostWindow: Window.window
    readonly property bool visibleActive: root.shown && root.hostWindow !== null
        && root.hostWindow.active
    // transport 级失败（open 失败、后端退出/启动失败、未写出的命令作废）：
    // 与「频道报告 error」合并成同一个 failed 红点。opened 是唯一可靠的恢复信号
    //（页面加载成功只说明 WebEngine 加载成功，不代表后端可达）
    property bool transportFailed: false
    // 上一份频道状态是否在跑：running → 非 running 是 unread 的事件沿
    property bool prevRunning: false
    // 上一份频道状态是否阻塞待答：false → true 且不可见时留未读（注意力 toast 的
    // 事实来源已由 issues-1208 issue_7 迁到事件总线 steer.attention / AttentionRegistry；
    // handle.waiting 电平仍供容器行/页签/终止询问）
    property bool prevWaiting: false

    // ---- 频道（路由的落点，常驻不进 Loader）----
    // 地址写入 = attach（找回不重建，不通知 sidecar）；establish 发 channel.open
    //（地址已设则用它不铸新地址；params 省略 = 复用上次 open 的参数）。注册为
    // "channel" 给页面，页面经 @steer/plugin-shell 直接消费
    SidecarChannel {
        id: channel
        // process 属性的类型工具局限，局部豁免：qmltyperegistrar 把命名空间里的
        // 类记作 steer::plugin::SidecarProcess，属性类型却按头文件写法记作裸的
        // SidecarProcess，静态检查对不上号（本文件按导出名声明的 process 属性不受
        // 影响）。根治在插件头文件（Q_PROPERTY 写全限定名），归插件任务
        // qmllint disable missing-type
        process: root.process
        // qmllint enable missing-type
        address: root.address
        WebChannel.id: "channel"
    }

    // ---- sheet 桥：宿主 ↔ 页面的框架级面（dark / title / attached / notice）----
    SheetBridge {
        id: sheetBridge
        dark: Theme.dark
        WebChannel.id: "sheet"

        // 标题上报（属性上报协议）：页面写桥的 title，这里转写自己的 handle；
        // 空值维持上一值（写侧语义，docs/sheet-handle-protocol.md §4）
        onTitleChanged: {
            if (sheetBridge.title !== "")
                root.handle.title = sheetBridge.title
        }
    }

    // 页面活着与否经 handle 暴露给宿主（ShellStore 的待投通知按它裁决投不投）。
    // handle 是 Loader 注入的 required 属性，创建期还是 null——「handle.pageAttached: …」
    // 这种直写外对象属性的绑定会落空且不再重建，须经 Binding 元素跟着 target 走。
    // 声明须在下面 onAttachedChanged 的 Connections 之前：它的 value 绑定先接上
    // attachedChanged，处理器跑时 pageAttached 已是真值
    Binding {
        target: root.handle
        property: "pageAttached"
        value: sheetBridge.attached
    }

    Connections {
        target: sheetBridge
        // 页面接上通道：补投宿主在页面不在时攒下的通知（隐藏即卸载，重载期间
        // 的 steer.jumpToPending 等的就是这一刻）
        function onAttachedChanged() {
            if (sheetBridge.attached)
                ShellStore.flushNotices(root.sheetId)
        }
    }

    // 宿主 → 页面的通知（ShellStore 经 handle 发）：页面活着才转给 sheet 桥——
    // 投给没有页面的桥就是静默丢失，不投则留在 ShellStore 待投表里等补投
    Connections {
        target: root.handle
        function onNoticeRequested(name, data) {
            if (sheetBridge.attached)
                sheetBridge.notice(name, data)
        }
    }

    // ---- shell 桥：页面向外壳请事的通道（Q37）----
    // cwd 供 openFile 解析相对路径；桥只发请求，落点都在 ShellStore
    ShellBridge {
        id: shellBridge
        cwd: root.sessionCwd
        WebChannel.id: "shell"
    }

    Connections {
        target: shellBridge
        // 外壳请求：桥不碰画布，新浏览器 sheet 走 ShellStore 现有的创建路径；
        // 关本 sheet（/quit）走 closeSheetById → closeTab 产品路径（终止 drain：
        // 空闲即 settled、在跑问用户——与页签 X 同路）。id 闭包自己的——页面递
        // 不出别的 sheet
        function onBrowserSheetRequested(url) {
            ShellStore.openBrowserWithUrl(url)
        }
        function onCloseSheetRequested() {
            ShellStore.closeSheetById(root.sheetId)
        }
        // 名册行直达（Pi 页面的外壳动作，能力声明在 subapps/pi.ts）：落点是
        // ShellStore 的通用入口（按 kind 与 sheet id 找页签，不认应用）；只读页
        // 没有作答面与名册，不接
        function onSubagentSheetRequested(captainId, runId, title) {
            if (root.readOnlySurface)
                return
            ShellStore.openSubsessionSheet(captainId, runId, title)
        }
    }

    // 视图：隐藏即卸载
    Loader {
        id: viewLoader
        anchors.fill: parent
        active: root.shown
        sourceComponent: viewComponent
    }

    Component {
        id: viewComponent

        WebEngineView {
            id: webView

            // 自检按名字定位视图（页面冒烟：地址断言与 runJavaScript 探针）
            objectName: "webAppWebView"
            // 底色随宿主主题：页面加载期不闪白
            backgroundColor: Theme.background

            // 连续重载计数（渲染进程崩溃上限 3 次，间隔递增；成功后清零）
            property int reloadCount: 0

            anchors.fill: parent
            profile: WebAppProfile
            webChannel: appChannel

            settings.javascriptCanOpenWindows: false
            // 剪贴板：页面只用受控写入（writeText，需用户操作）。写路径靠
            // javascriptCanAccessClipboard 开着（实测本版 Qt 开着时不发
            // ClipboardReadWrite 权限请求，下面的权限处理器是兜底把关：只放行
            // 本应用自己的 qrc 来源，其余一律 deny）；读取（readText）页面不用，
            // javascriptCanPaste 保持关。开关与应答的组合别乱动：开关关掉且
            // 无人应答时 API 会永久挂起（坑清单 §1.3）
            settings.javascriptCanAccessClipboard: true
            settings.javascriptCanPaste: false
            settings.localContentCanAccessFileUrls: false
            settings.localContentCanAccessRemoteUrls: false
            settings.navigateOnDropEnabled: false
            // 本版 Qt（6.140）的 unknownUrlSchemePolicy 在 settings 上
            settings.unknownUrlSchemePolicy: WebEngineSettings.DisallowUnknownUrlSchemes
            // window.open / target=_blank：不接 newWindowRequested 处理器——
            // 不调用 openIn 的请求一律被拒（本版请求对象已无 action 可设）

            // 只放行应用页自身（入口所在目录），其余一律拒绝（模型输出里的链接
            // 不走导航）。accept()/reject() 是现行 API；action 属性自 Qt 6.2 弃用
            //（QWebEngineNavigationRequest 头文件的 QT_DEPRECATED_X 原话）
            onNavigationRequested: function(request) {
                if (String(request.url).startsWith(root.entryDir))
                    request.accept()
                else
                    request.reject()
            }

            // 权限：只放行本应用自己页面（qrc 来源）的剪贴板写，其余一律拒绝。
            // 复制按钮走 navigator.clipboard.writeText——受控写入需要用户操作，
            // javascriptCanAccessClipboard 已开（写路径靠它，只关
            // javascriptCanPaste：页面不用 readText）。判据用 startsWith("qrc:")：
            // 【实测】自检里打印过 request.origin，qrc 页面的值是裸的 "qrc:"——
            // qrc 是非分层 scheme，origin 不含路径，"qrc:///steer/pi-app/" 这类
            // 页面前缀永远匹配不上；视图只加载本应用的 qrc 页（上面的导航放行
            // 前缀收着口），"qrc:" 在这里就等于「本应用自己的页面」。默认无人
            // 应答时页面侧的 Promise 会永久挂起，所以必须显式应答
            onPermissionRequested: function(request) {
                const ownPage = String(request.origin).startsWith("qrc:")
                const granted = ownPage && request.permissionType === WebEnginePermission.PermissionType.ClipboardReadWrite
                if (granted)
                    request.grant()
                else
                    request.deny()
            }

            // 渲染进程崩溃：间隔递增重载（1s/2s/4s），上限 3 次
            onRenderProcessTerminated: function(terminationStatus, exitCode) {
                // 渲染进程没了：页面不在，attached 立刻复位（重载后新页面 attach()
                // 会出现 attachedChanged 边沿，宿主攒下的通知才补投得出去）
                sheetBridge.attached = false
                if (webView.reloadCount >= 3)
                    return
                webView.reloadCount++
                reloadTimer.interval = 1000 * Math.pow(2, webView.reloadCount - 1)
                reloadTimer.restart()
            }

            onLoadingChanged: function(loadRequest) {
                // 加载开始 = 页面正在替换：attached 复位，等新页面 attach() 再置真
                if (loadRequest.status === WebEngineView.LoadStartedStatus)
                    sheetBridge.attached = false
                if (loadRequest.status !== WebEngineView.LoadSucceededStatus)
                    return
                // 加载成功：重载计数清零。频道不在这里 establish——页面接上通道
                // 后自己调（SDK 页面每次加载后 establish 一次，幂等 open 的重发面：
                // 在途一轮的重放必须落在页面连上之后，加载成功瞬间就 open 会抢在
                // 通道就绪之前，重放的行会丢）
                webView.reloadCount = 0
                reloadTimer.stop()
            }

            // 地址命令式设置；入口不带路由（桥才是地址）
            Component.onCompleted: url = root.entry

            Timer {
                id: reloadTimer
                repeat: false
                onTriggered: webView.reload()
            }
        }
    }

    // 每 sheet 一个 QML WebChannel（WebEngineView.webChannel 只接受 QML 的 WebChannel）：
    // channel 是路由的落点（sidecar 类应用才有），sheet 是宿主集成面，shell 是页面
    // 向外壳请事的通道（声明了 shell.* 的应用才有），其后是应用自带的桥
    WebChannel {
        id: appChannel
        registeredObjects: {
            const objects = []
            if (root.hasChannel)
                objects.push(channel)
            objects.push(sheetBridge)
            if (root.hasShell)
                objects.push(shellBridge)
            for (let i = 0; i < root.extraBridges.length; i++)
                objects.push(root.extraBridges[i])
            return objects
        }
    }

    // 自检探针：本页 WebChannel 登记的 WebChannel.id 列表（附件属性只在 QML
    // 侧读取，C++ 不碰私有实现）
    function registeredChannelIds() {
        const ids = []
        const objects = appChannel.registeredObjects
        for (let i = 0; i < objects.length; i++)
            ids.push(String(objects[i].WebChannel.id))
        return JSON.stringify(ids)
    }

    // ---- 频道状态 → handle（busy / waiting / failed / unread / lastActiveAt）----
    // 频道报告的 state 是运行时事实（sidecar 的封闭词汇 loading / ready / running /
    // waiting / error），这里只做展示侧裁决：哪些算 unread、transport 失败怎么并进
    // failed。running 与 unread 可同时亮。
    // unread 的唯一写入口：只读 surface 一律短路——User 定案「纯只读：只有转录」
    // 的连带面。镜像没有「等人」语义，turn 收尾也不算新动静：看的是别人的转录，
    // 没有自己错过的东西。集中一处，applyState / clearUnreadWhenVisible /
    // markTransportFailed 都经它
    function reportUnread(value) {
        if (root.readOnlySurface)
            return
        root.handle.unread = value
    }

    // 频道状态变化（stateChanged）时重算。边沿按 prevRunning / prevWaiting 判，
    // 重报同值不加新边沿（applyState 幂等）
    function applyState() {
        const state = channel.state
        const running = state === "running"
        const waiting = state === "waiting"
        // 优先级 error > waiting > running：阻塞待答不算「在跑」（busy 压灭，
        // 容器行不把等人画成运行中）；failed 时 waiting 也压灭，红点语义不变
        const failed = root.transportFailed || state === "error"
        // turn 收尾（running → 非 running）：不在「可见 + 活跃」时留下未读
        if (root.prevRunning && !running && !root.visibleActive)
            root.reportUnread(true)
        // 进入阻塞待答：人不在跟前也算未读
        if (waiting && !root.prevWaiting && !root.visibleActive)
            root.reportUnread(true)
        if (root.visibleActive)
            root.reportUnread(false)
        // 新一轮开跑（非 running → running，用户发消息/自动续跑）：上一轮的未读
        // 已被这次操作取代
        if (!root.prevRunning && running)
            root.reportUnread(false)
        root.handle.failed = failed
        root.handle.waiting = !failed && waiting
        root.handle.busy = !root.transportFailed && running
        root.handle.lastActiveAt = channel.lastActiveAt || Date.now()

        // 写侧只上报状态（handle.waiting 电平供容器行/页签/终止询问）；跨 sheet
        // 注意力 toast 已改由事件总线 steer.attention / AttentionRegistry 驱动
        //（issues-1207 issue_7 → issues-1208 issue_7）
        root.prevRunning = running
        root.prevWaiting = waiting
    }

    // 可见 + 活跃时清未读；window.active 变化与 shown 变化都走这里。已经聚焦
    // 到待答会话（或切回窗口正看着它）时，本轮注意力 toast 随之撤下
    function clearUnreadWhenVisible() {
        if (root.visibleActive) {
            root.reportUnread(false)
            ShellStore.dismissWaitingAttention(root.sheetId)
        }
    }

    // transport 级失败：活动立刻收口，未读按「turn 在跑时出事」补上（只读页经
    // reportUnread 短路，桥断了只红不未读）
    function markTransportFailed() {
        root.transportFailed = true
        root.handle.failed = true
        root.handle.busy = false
        // 频道断了就没有可靠的待答事实：waiting 收口（error 优先），重连后由
        // 下一份状态重算
        root.handle.waiting = false
        root.prevWaiting = false
        if (root.prevRunning && !root.visibleActive)
            root.reportUnread(true)
        root.prevRunning = false
    }

    // 后端恢复（opened）后按频道现状态重新裁决红点（waiting / busy 等下一份
    // 状态报告再算——进程退出后频道里的 state 是旧值，不拿它复活 waiting）
    function refreshFailed() {
        root.handle.failed = root.transportFailed || channel.state === "error"
    }

    onShownChanged: {
        root.clearUnreadWhenVisible()
        // 隐藏即卸载：视图已销毁、页面不在，attached 随视图复位（pageAttached 跟着
        // 复位）——否则宿主 → 页面的通知会投给一个不存在的页面
        if (!root.shown)
            sheetBridge.attached = false
    }

    Connections {
        target: root.hostWindow
        function onActiveChanged() {
            root.clearUnreadWhenVisible()
        }
    }

    Connections {
        target: channel
        function onStateChanged() {
            root.applyState()
        }
        // opened：后端可达的唯一可靠凭据——清掉 transport 失败并按频道现状态重新
        // 裁决红点（页面加载成功不代表后端可达，不清）；页面接上通道后的首条
        // open 落定，顺手补投一遍待投通知（页面附着时已补过一次，这里兜底）
        function onOpened() {
            root.transportFailed = false
            root.refreshFailed()
            ShellStore.flushNotices(root.sheetId)
        }
        function onOpenFailed(reason) {
            root.markTransportFailed()
        }
        function onStartFailed(reason) {
            root.markTransportFailed()
        }
        function onPendingDropped() {
            root.markTransportFailed()
        }
        function onExited(exitCode) {
            // 空闲进程正常退出（exitCode 0 且没有在跑的）不是失败——后端休眠后
            // 会自己退出，不能给所有页签点红点；崩溃/启动失败才是
            const wasBusy = root.handle.busy
            root.handle.busy = false
            // 空闲回收（exitCode 0）只在无 pending 时发生，waiting 理应已灭；
            // 异常退出走 markTransportFailed 收口。这里显式清一遍防残留
            root.handle.waiting = false
            root.prevWaiting = false
            if (exitCode !== 0 || wasBusy)
                root.markTransportFailed()
        }
        // close() 的收口回执（sidecar ack / 进程没跑 / 进程退出之后）：终止契约
        // 的 done 由它发——有始有终，不靠 close() 返回
        function onClosed() {
            if (root.pendingReason === "")
                return
            root.pendingReason = ""
            root.lifecycle.done()
        }
    }

    // ---- 终止契约（graceful，docs/sheet-termination-protocol.md）----
    // 在跑与否的权威是 sidecar 最近一次状态报告（最多晚 1 秒），不单独问后端：
    // running / waiting → 问用户；否则 needsTime。proceed 后优雅 close（等 sidecar
    // 的 ack），closed 即 done。只读查看器没有可打断的工作，不问用户。
    property string pendingReason: ""

    Connections {
        target: root.lifecycle
        function onRequested(reason) {
            root.pendingReason = reason
            // 只读页 / 无频道（非 sidecar 应用）：不问用户——释放一个查看器没有
            // 可打断的工作（镜像没有在途一轮，那条 run 归 captain 管，Q46「不牵连」）
            if (root.readOnlySurface || !root.hasChannel) {
                root.lifecycle.needsTime()
                return
            }
            const state = channel.state
            if (state === "running" || state === "waiting")
                root.lifecycle.askUser(channel.stateSummary || qsTr("会话仍在运行"))
            else
                root.lifecycle.needsTime()
        }
        function onProceed(graceMs) {
            if (root.hasChannel)
                channel.close({ graceMs: graceMs })
            else
                root.lifecycle.done()
        }
        function onAborted() {
            root.pendingReason = ""   // 尚未动手，原样恢复
        }
    }

    Component.onCompleted: {
        // WebEngine 懒初始化（P3 泳道 J）：首个 web sheet 实例化时触发 Chromium
        // 引导（WebEngineInit 单例幂等；调用必须先于 Loader 内 WebEngineView
        // 构造，onCompleted 次序天然成立）。无 web sheet 的启动全程不付此成本。
        WebEngineInit.ensureInitialized()
        // 频道来源登记（issues-1208 issue_7）：事件只带频道地址，宿主据此把 address
        // 解析回 sheetId；token 是本对象身份（同 sheetId 新旧实例交替销毁时不误删）。
        // 必须早于 establish（频道一活就可能来事件）
        if (root.hasChannel)
            ShellStore.registerChannelSource(root.address, root.sheetId, root)
        // auto 恢复：body 常驻即开频道（幂等），不等页面——容器装载时即便页签
        // 不在第一屏，后端 runtime 也在后台建立（docs/canvas-persistence.md）；
        // 视图本身保持懒加载（每个 WebEngineView 是独立渲染进程）。页面接上
        // 通道后的 establish 不带参数 = 复用这次的 cwd
        if (root.hasChannel && root.spec.restore === "auto")
            channel.establish({ cwd: root.sessionCwd })
        // 强制兜底：宽限到点宿主调用，立即释放（sidecar 收到 graceMs 0 立即收尾）
        root.lifecycle.forceHook = function() {
            if (root.hasChannel)
                channel.close({ graceMs: 0 })
            else
                root.lifecycle.done()
        }
    }

    Component.onDestruction: {
        if (root.hasChannel)
            ShellStore.unregisterChannelSource(root.address, root)
    }
}
