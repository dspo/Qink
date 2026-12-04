pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import QtWebChannel
import QtWebEngine

// 「对话」sheet 的 body：Pi 会话前端（pi-app 构建产物，qrc:///steer/pi-app/index.html）+
// 本 sheet 专属的桥（WebChannel.id 为 piSession）。
// 同一种 body 也承载「子代理只读页签」（kind subsession，地址 subsession:<captainId>/<runId>）：
// 后端那条是只读镜像通道（pi-harness/src/subagent-mirror.ts，决策记录 Q46），宿主侧
// 只多三件事——桥的 readOnly 旗标、活态里 unread 不置位、终止不问用户只释表项；其余
// （open/路由/标题上报）同路。
//   - 桥对象在视图之外创建：视图因隐藏而卸载时桥仍在——它是路由的落点，
//     后端仍会向该会话的 id 发行（瞬态事件可丢，切回时 open 会重放在途
//     一轮的事件行并重发未决的界面请求）。
//   - 页面地址命令式设置（声明式绑定会与视图自身的导航互相干扰）。
//   - 隐藏即卸载（Loader.active 跟随 shown）：每个 WebEngineView 是独立渲染
//     进程，切回来时重建并重载；卸载时桥即复位「已发过 open」（pageUnloaded，
//     桥常驻而页面已死，pageOpen 不能残留 stale true）；重载后 pageLoaded 再
//     复位一次，页面接上通道后的第一条命令再触发 open，后端借此重放与重发。
Item {
    id: root

    // 自检按名字定位本 body（V/P 组读 WebChannel 登记探针）
    objectName: "piSessionSheet"

    // SheetHost 注入
    required property string sheetId
    // 是否正被显示（投影 place === 0）：false 时卸载视图
    property bool shown: true
    // 属性上报协议句柄（docs/sheet-handle-protocol.md）；会话名上报待接桥层元数据
    required property SheetHandle handle
    // 终止契约对象（docs/sheet-termination-protocol.md）：graceful kind，必须实现
    required property SheetLifecycle lifecycle

    readonly property string sessionId: sheetId.startsWith("session:") ? sheetId.substring(8) : sheetId
    // 子代理只读页签（kind subsession，地址 `subsession:<captainId>/<runId>`）：
    // 地址就是形态——上面的派生式对它原样透传，故前缀即结论（不加 required 属性、
    // 不读 seed）。只读页的活态裁决、终止策略与桥的只读旗标都从这一条派生
    readonly property bool subsession: root.sessionId.startsWith("subsession:")
    // 镜像地址的两段：只按第一个 '/' 切（与 pi-harness 的 parseSubagentMirrorAddress
    // 同法，故 runId 段不含 '/'）。解不出合法两段时 valid=false：地址由 ShellStore
    // 亲铸，解不出意味着落盘文件被手改过
    readonly property var subsessionParts: {
        if (!root.subsession)
            return { valid: false, captainId: "", runId: "" }
        const rest = root.sessionId.substring("subsession:".length)
        const at = rest.indexOf("/")
        const captainId = at > 0 ? rest.substring(0, at) : ""
        const runId = at > 0 ? rest.substring(at + 1) : ""
        if (!ShellStore.subsessionSegmentOk(captainId) || !ShellStore.subsessionSegmentOk(runId))
            return { valid: false, captainId: "", runId: "" }
        return { valid: true, captainId: captainId, runId: runId }
    }
    // 「sheet 可见 + 窗口活跃」：unread 的唯一抑制条件（不可见时要留下未读，
    // 回来才清）。Window.window 在 body 尚未挂上窗口时为空，按不可见处理
    readonly property var hostWindow: Window.window
    readonly property bool visibleActive: root.shown && root.hostWindow !== null
        && root.hostWindow.active
    // transport 级失败（open 失败、后端退出/启动失败、未写出的命令作废）：
    // 与「最后一轮以 error 结束」合并成同一个 failed 红点。open ok 是唯一可靠的
    // 恢复信号（pageLoaded 只说明 WebEngine 加载成功，不代表后端可达）
    property bool transportFailed: false
    // 上一份 activity 的主 turn 状态：true→false 是 unread 的事件沿
    property bool prevTurnRunning: false
    // 上一份 activity 的阻塞待答态：false→true 且页签非聚焦时请求跨 sheet
    // 注意力 toast（issue_14，只在上升沿请一次，不随 reconcile 周期重弹）
    property bool prevWaiting: false
    // 会话 cwd：取所属容器的 cwd（~ 由 PiSessionLink 展开），拿不到容器时回退
    readonly property string sessionCwd: {
        const cid = ShellStore.sheetContainer[sheetId] || ""
        return ShellStore.containerOf(cid).cwd || ""
    }
    // 页面地址带 hash 路由（/containers/<cid>/pi-sessions/<sid>），定位到所属
    // 容器下的会话；页面在功能上不依赖路由参数（桥才是地址），路由只是给宿主
    // 留的定位方式，拿不到所属容器时退回只带会话 id 的形式（兜底路由同一页）
    // 只读页签走 /containers/<cid>/subsessions/<captainId>/<runId>：两段各占一个
    // path segment（不把 runId 拼进单段参数）；解不出合法两段时退回按整个地址
    // 编码（页面不依赖路由，B3 加匹配的路由）
    readonly property url pageUrl: {
        const cid = ShellStore.sheetContainer[sheetId] || ""
        const parts = root.subsessionParts
        let route
        if (root.subsession) {
            route = parts.valid
                ? "/subsessions/" + parts.captainId + "/" + parts.runId
                : "/" + encodeURIComponent(root.sessionId)
            if (cid !== "")
                route = "/containers/" + cid + route
        } else {
            route = cid !== ""
                ? "/containers/" + cid + "/pi-sessions/" + sessionId
                : "/" + sessionId
        }
        return "qrc:///steer/pi-app/index.html#" + route
    }

    // 桥：路由表的正主，常驻（不进 Loader）；dark 经 QWebChannel 同步给页面
    PiSessionBridge {
        id: bridge
        sessionId: root.sessionId
        cwd: root.sessionCwd
        dark: Theme.dark
        // 只读旗标按地址派生（页面不许自己解析地址——「桥才是地址」的延伸）：
        // B3 的只读形态读它，不必知道 subsession: 前缀的存在
        readOnly: root.subsession
        WebChannel.id: "piSession"

        // 会话名上报（属性上报协议）：页面写桥的 title，这里转写自己的 handle；
        // 空值维持上一值（写侧语义，docs/sheet-handle-protocol.md §4）
        onTitleChanged: {
            if (bridge.title !== "")
                root.handle.title = bridge.title
        }
        // 容器行活态（控制面 activity 转发）：桥收到后端快照即映射到 handle
        onActivityChanged: root.applyActivity()
    }

    // 外壳通道桥（Q37）：与 piSession 并列注册（对象名 shell）。cwd 供 openFile
    // 解析相对路径；桥只发请求，浏览器 sheet 的创建归 ShellStore（见下方
    // Connections）
    ShellBridge {
        id: shellBridge
        cwd: root.sessionCwd
        WebChannel.id: "shell"
    }

    // 外壳请求：桥不碰画布，新浏览器 sheet 走 ShellStore 现有的创建路径；
    // 关本 sheet（/quit）走 closeSheetById → closeTab 产品路径（终止 drain：
    // 空闲即 settled、在跑问用户——与页签 X 同路；settled 后摘除并立即持久化，
    // runtime 由 drain 优雅释放）。id 闭包自己的——页面递不出别的 sheet
    Connections {
        target: shellBridge
        function onBrowserSheetRequested(url) {
            ShellStore.openBrowserWithUrl(url)
        }
        function onCloseSheetRequested() {
            ShellStore.closeSheetById(root.sheetId)
        }
        // 名册行直达：请外壳开（或聚焦）子代理只读页签。**只有主会话的桥转发动作**
        // ——名册只在主会话页里，只读页签自己没有可点的行；接了也只会被同一个
        // 镜像地址重复请事（focus-or-create 幂等，但语义上不归查看器）
        function onSubagentSheetRequested(captainId, runId, title) {
            if (root.subsession)
                return
            ShellStore.openSubsessionSheet(captainId, runId, title)
        }
        // 待答注意力 toast 的点击动作（issue_14）：聚焦那个会话的页签并跳到
        // 首张待答 ask 卡。只读页没有作答面，不接（与名册行同款纪律）
        function onSessionFocusRequested(sessionId) {
            if (root.subsession)
                return
            ShellStore.focusSessionSheet(sessionId)
        }
    }

    // 视图：隐藏即卸载。pageView 暴露给 SheetHost 的视口重同步探针（innerWidth
    // 对账），隐藏未装载时为 null
    Loader {
        id: viewLoader
        anchors.fill: parent
        active: root.shown
        sourceComponent: viewComponent
    }
    readonly property var pageView: viewLoader.item

    Component {
        id: viewComponent

        WebEngineView {
            id: webView

            // 自检按名字定位视图（页面冒烟：地址断言与 runJavaScript 探针）
            objectName: "piSessionWebView"

            // 连续重载计数（渲染进程崩溃上限 3 次，间隔递增；成功后清零）
            property int reloadCount: 0

            anchors.fill: parent
            profile: PiSessionProfile
            webChannel: sessionChannel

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

            // 只放行应用页自身，其余一律拒绝（模型输出里的链接不走导航）。
            // accept()/reject() 是现行 API；action 属性自 Qt 6.2 弃用
            //（QWebEngineNavigationRequest 头文件的 QT_DEPRECATED_X 原话）
            onNavigationRequested: function(request) {
                if (String(request.url).startsWith("qrc:///steer/pi-app/"))
                    request.accept()
                else
                    request.reject()
            }

            // 权限：只放行本应用自己页面（qrc 来源）的剪贴板读写，其余一律拒绝。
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
                if (webView.reloadCount >= 3)
                    return
                webView.reloadCount++
                reloadTimer.interval = 1000 * Math.pow(2, webView.reloadCount - 1)
                reloadTimer.restart()
            }

            onLoadingChanged: function(loadRequest) {
                if (loadRequest.status !== WebEngineView.LoadSucceededStatus)
                    return
                // 加载成功：重载计数清零；桥只复位「已发过 open」，页面接上通道
                // 后的第一条命令再触发 open——在途一轮的重放必须落在这条 open 上，
                // 加载成功瞬间就 open 会抢在通道就绪之前，重放的行会丢
                webView.reloadCount = 0
                reloadTimer.stop()
                bridge.pageLoaded()
            }

            // 地址命令式设置；fragment 携带路由，页面按 hash 路由定位会话
            //（桥才是地址，路由只是定位方式）
            Component.onCompleted: url = root.pageUrl

            Timer {
                id: reloadTimer
                repeat: false
                onTriggered: webView.reload()
            }
        }
    }

    // 每 sheet 一个 QML WebChannel（WebEngineView.webChannel 只接受 QML 的 WebChannel）；
    // piSession 是路由的落点，shell 是页面向外壳请事的通道
    WebChannel {
        id: sessionChannel
        registeredObjects: [bridge, shellBridge]
    }

    // 自检探针：本页 WebChannel 登记的 WebChannel.id 列表（附件属性只在 QML
    // 侧读取，C++ 不碰私有实现）
    function registeredChannelIds() {
        let ids = []
        let objects = sessionChannel.registeredObjects
        for (let i = 0; i < objects.length; i++)
            ids.push(String(objects[i].WebChannel.id))
        return JSON.stringify(ids)
    }

    // ---- 容器行活态（handle 的 busy / unread / failed / lastActiveAt）----
    // 后端 activity 快照是运行时事实，这里只做展示侧裁决：哪些算 unread、
    // transport 失败怎么并进 failed。running 与 unread 可同时亮。
    // unread 的唯一写入口：只读页签一律短路——User 定案「纯只读：只有转录」的
    // 连带面。镜像没有「等人」语义（pendingAskCount 恒 0），turn 收尾也不算新
    // 动静：看的是别人的转录，没有自己错过的东西。集中一处，applyActivity /
    // clearUnreadWhenVisible / markTransportFailed 都经它
    function reportUnread(value) {
        if (root.subsession)
            return
        root.handle.unread = value
    }

    function applyActivity() {
        const a = bridge.activity
        if (a.running === undefined)
            return
        const turnRunning = a.turnRunning === true
        const pendingAsk = Number(a.pendingAskCount) || 0
        // 阻塞待答（issue_14）：权威是 activity 的 state 折叠（contracts
        // foldSessionState，waiting = pendingUi 或 pendingAsk 非零）；旧后端
        // 没有 state 字段时按同语义的计数谓词兑底。只读镜像没有「等人」
        // 语义（pending 恒 0），与 reportUnread 同款短路
        const waitingNow = !root.subsession && (a.state !== undefined
            ? a.state === "waiting"
            : (pendingAsk > 0 || (Number(a.pendingUICount) || 0) > 0))
        // turn 收尾：不在「可见 + 活跃」时留下未读
        if (root.prevTurnRunning && !turnRunning && !root.visibleActive)
            root.reportUnread(true)
        // 提问到达：人不在跟前也算未读
        if (pendingAsk > 0 && !root.visibleActive)
            root.reportUnread(true)
        if (root.visibleActive)
            root.reportUnread(false)
        // 新一轮开跑（用户发消息/自动续跑）：上一轮的未读已被这次操作取代
        if (!root.prevTurnRunning && turnRunning)
            root.reportUnread(false)
        root.prevTurnRunning = turnRunning

        // busy / failed 对只读页照镜像亮：running = 那条 run 在飞（Q46 的现算
        // 口径），lastTurnFailed = run 本身失败——那是页签自己的事实，不是 captain 的。
        // 优先级 error > waiting > running：阻塞待答不算「在跑」（busy 压灭，
        // 容器行不把等人画成运行中）；failed 时 waiting 也压灭，红点语义不变
        const failed = root.transportFailed || a.lastTurnFailed === true
        root.handle.failed = failed
        root.handle.waiting = !failed && waitingNow
        root.handle.busy = !root.transportFailed && !waitingNow && a.running === true
        root.handle.lastActiveAt = Number(a.lastActiveAt) || Date.now()

        // 跨 sheet 注意力：进入阻塞的上升沿且本页非「可见 + 活跃」时，请
        // ShellStore 挑一座可见会话页弹 toast；聚焦页不弹（visibleActive 短路）
        if (waitingNow && !root.prevWaiting && !root.visibleActive && !failed)
            ShellStore.requestWaitingAttention(root.sheetId)
        root.prevWaiting = waitingNow
    }

    // ask 跳转的投递（issue_14）：消费待投递标记后递增桥的 askJumpSeq，
    // 页面订阅后滚到首张待答 ask 卡并 flash。两条路：聚焦时页已连接→
    // askJumpRequested 信号即时投；页在重载→open ok 到达时补投
    function deliverAskJump() {
        if (ShellStore.consumeAskJump(root.sheetId))
            bridge.requestAskJump()
    }

    // 可见 + 活跃时清未读；window.active 变化与 shown 变化都走这里
    function clearUnreadWhenVisible() {
        if (root.visibleActive)
            root.reportUnread(false)
    }

    // transport 级失败：活动立刻收口，未读按「turn 在跑时出事」补上
    //（只读页经 reportUnread 短路，桥断了只红不未读）
    function markTransportFailed() {
        root.transportFailed = true
        root.handle.failed = true
        root.handle.busy = false
        // 桥断了就没有可靠的待答事实：waiting 收口（error 优先），重连后由
        // 下一份 activity 重算
        root.handle.waiting = false
        root.prevWaiting = false
        if (root.prevTurnRunning && !root.visibleActive)
            root.reportUnread(true)
        root.prevTurnRunning = false
    }

    // 后端恢复（open ok）后按最后一轮的失败重新裁决红点
    function refreshFailed() {
        root.handle.failed = root.transportFailed || bridge.activity.lastTurnFailed === true
    }

    onShownChanged: {
        root.clearUnreadWhenVisible()
        // 隐藏即卸载：桥常驻而视图已销毁，「已发过 open」随视图复位——
        // 否则 pageOpen 残留 stale true，聚焦时 requestAskJump 的即时路会把
        // 待投递标记消费给不存在的页面（重载后 open ok 补投落空），
        // requestWaitingAttention 也会把 toast 投给已卸载的桥（静默丢失）
        if (!root.shown)
            bridge.pageUnloaded()
    }

    Connections {
        target: root.hostWindow
        function onActiveChanged() {
            root.clearUnreadWhenVisible()
        }
    }

    // ask 跳转的即时路（issue_14）：目标页已连接（pageOpen）时直接投；
    // 未连接时标记留在 ShellStore.pendingAskJumps，等 open ok 补投
    Connections {
        target: ShellStore
        function onAskJumpRequested(sheetId) {
            if (sheetId === root.sheetId && bridge.pageOpen)
                root.deliverAskJump()
        }
    }

    Connections {
        target: bridge
        function onBackendExited(exitCode) {
            // 空闲进程正常退出（exitCode 0 且没有在跑的 turn）不是失败——后端
            // 休眠后会自己退出，不能给所有会话点红点；崩溃/启动失败才是
            const wasRunning = root.prevTurnRunning || bridge.activity.running === true
            root.handle.busy = false
            // 空闲回收（exitCode 0）只在无 pending 时发生，waiting 理应已灭；
            // 异常退出走 markTransportFailed 收口。这里显式清一遍防残留
            root.handle.waiting = false
            root.prevWaiting = false
            if (exitCode !== 0 || wasRunning)
                root.markTransportFailed()
        }
        function onOpenFailed(reason) {
            root.markTransportFailed()
        }
        function onPendingDropped() {
            root.markTransportFailed()
        }
    }

    // ---- 终止契约（graceful，docs/sheet-termination-protocol.md）----
    // 状态权威在后端：隐藏页签的页面已卸载，桥缓存不可信，故走控制面 status
    // 查询裁决（复用器元数据，不破盲透传）。在跑 → 问用户；空闲 → 处理后事。
    // proceed 后优雅 close（abort+级联子代理+落定），close 应答即 done。
    // 只读页签（subsession）是例外：不查 status 也不问用户，直接 needsTime →
    // close（释放镜像表项；为什么不用 status/askUser 见下方分支）。
    property string pendingReason: ""

    Connections {
        target: root.lifecycle
        function onRequested(reason) {
            root.pendingReason = reason
            if (root.subsession) {
                // 只读页签：不问用户也不查 status——释放一个查看器没有可打断的
                // 工作（镜像没有在途一轮，那条 run 归 captain 管，Q46「不牵连」）。
                // status 问的是会话的在途活动，拿它裁决会把「关一个查看器」拖成
                // 「去问主会话忙不忙」，甚至白等一次 1.5s 超时
                root.lifecycle.needsTime()
                return
            }
            PiSessionLink.status(root.sessionId)
        }
        function onProceed(graceMs) {
            PiSessionLink.close(root.sessionId, graceMs)
        }
        function onAborted() {
            root.pendingReason = ""   // 尚未动手，原样恢复
        }
    }

    Connections {
        target: PiSessionLink
        function onStatusReply(id, status) {
            if (id !== root.sessionId || root.pendingReason === "")
                return
            // failure-safe：status 超时/失败时宿主回 running=true，据此询问
            if (status.running)
                root.lifecycle.askUser(status.summary || qsTr("会话仍在运行"))
            else
                root.lifecycle.needsTime()
        }
        function onControlReply(reply) {
            // open ok 是后端可达的唯一可靠凭据：清掉 transport 失败并按最后一轮
            // 的 stopReason 重新裁决红点（pageLoaded 不代表后端可达，不清）
            if (reply.op === "open" && reply.id === root.sessionId && reply.ok === true) {
                root.transportFailed = false
                root.refreshFailed()
                // 页面接上通道后的首条 open 落定：重载期间攒下的 ask 跳转
                // 请求在这里补投（即时路没赶上页面绑定的那一半）
                root.deliverAskJump()
            }
            if (root.pendingReason === "" || reply.op !== "close" || reply.id !== root.sessionId)
                return
            root.pendingReason = ""
            root.lifecycle.done()
        }
    }

    // auto 恢复：body 常驻即 open（幂等），不等视图加载——容器装载时即便页签
    // 不在第一屏，会话 runtime 也在后台建立（docs/canvas-persistence.md）；
    // 视图本身保持懒加载（每个 WebEngineView 是独立渲染进程）
    Component.onCompleted: {
        // WebEngine 懒初始化（P3 泳道 J）：首个 web sheet 实例化时触发 Chromium
        // 引导（WebEngineInit 单例幂等；调用必须先于 Loader 内 WebEngineView
        // 构造，onCompleted 次序天然成立）。无 web sheet 的启动全程不付此成本。
        WebEngineInit.ensureInitialized()
        PiSessionLink.open(root.sessionId, root.sessionCwd)
        // 强制兜底：宽限到点宿主调用，立即释放（mux 立即 dispose，级联清子代理）
        root.lifecycle.forceHook = function() { PiSessionLink.close(root.sessionId, 0) }
    }
}
