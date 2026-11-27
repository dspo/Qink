pragma ComponentBehavior: Bound
import QtQuick
import QtWebChannel
import QtWebEngine

// 「对话」sheet 的 body：诊断占位页（qrc:///steer/pi-session/index.html）+
// 本 sheet 专属的桥（WebChannel.id 为 piSession）。
//   - 桥对象在视图之外创建：视图因隐藏而卸载时桥仍在——它是路由的落点，
//     后端仍会向该会话的 id 发行（瞬态事件可丢，阻塞式请求靠 open 幂等重发）。
//   - 页面地址命令式设置（声明式绑定会与视图自身的导航互相干扰）。
//   - 隐藏即卸载（Loader.active 跟随 shown）：每个 WebEngineView 是独立渲染
//     进程，切回来时重建并重载；重载后的 open 幂等，后端会重发未决的界面请求。
Item {
    id: root

    // SheetHost 注入
    required property string sheetId
    // 是否正被显示（投影 place === 0）：false 时卸载视图
    property bool shown: true
    // 属性上报协议句柄（docs/sheet-handle-protocol.md）；会话名上报待接桥层元数据
    required property SheetHandle handle

    readonly property string sessionId: sheetId.startsWith("session:") ? sheetId.substring(8) : sheetId
    // 会话 cwd：取所属容器的 cwd（~ 由 PiSessionLink 展开），拿不到容器时回退
    readonly property string sessionCwd: {
        const cid = ShellStore.sheetContainer[sheetId] || ""
        return ShellStore.containerOf(cid).cwd || ""
    }
    readonly property url pageUrl: "qrc:///steer/pi-session/index.html#" + sessionId

    // 桥：路由表的正主，常驻（不进 Loader）
    PiSessionBridge {
        id: bridge
        sessionId: root.sessionId
        cwd: root.sessionCwd
        WebChannel.id: "piSession"
    }

    // 视图：隐藏即卸载
    Loader {
        anchors.fill: parent
        active: root.shown
        sourceComponent: viewComponent
    }

    Component {
        id: viewComponent

        WebEngineView {
            id: webView

            // 连续重载计数（渲染进程崩溃上限 3 次，间隔递增；成功后清零）
            property int reloadCount: 0

            anchors.fill: parent
            profile: PiSessionProfile
            webChannel: sessionChannel

            settings.javascriptCanOpenWindows: false
            settings.javascriptCanAccessClipboard: false
            settings.javascriptCanPaste: false
            settings.localContentCanAccessFileUrls: false
            settings.localContentCanAccessRemoteUrls: false
            settings.navigateOnDropEnabled: false
            // 本版 Qt（6.140）的 unknownUrlSchemePolicy 在 settings 上
            settings.unknownUrlSchemePolicy: WebEngineSettings.DisallowUnknownUrlSchemes
            // window.open / target=_blank：不接 newWindowRequested 处理器——
            // 不调用 openIn 的请求一律被拒（本版请求对象已无 action 可设）

            // 只放行应用页自身，其余一律拒绝（模型输出里的链接不走导航）
            onNavigationRequested: function(request) {
                request.action = String(request.url).startsWith("qrc:///steer/pi-session/")
                    ? WebEngineView.AcceptRequest : WebEngineView.IgnoreRequest
            }

            // 一律拒绝：默认无人应答时页面侧的 Promise 会永久挂起，显式 deny
            onPermissionRequested: function(request) {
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
                // 加载成功：重载计数清零；open 幂等——首次建立会话，
                // 之后每次重载都让后端重发未决的界面请求
                webView.reloadCount = 0
                reloadTimer.stop()
                PiSessionLink.open(root.sessionId, root.sessionCwd)
            }

            // 地址命令式设置；fragment 携带会话 id 供诊断页定位自己
            Component.onCompleted: url = root.pageUrl

            Timer {
                id: reloadTimer
                repeat: false
                onTriggered: webView.reload()
            }
        }
    }

    // 每 sheet 一个 QML WebChannel（WebEngineView.webChannel 只接受 QML 的 WebChannel）
    WebChannel {
        id: sessionChannel
        registeredObjects: [bridge]
    }

    // auto 恢复：body 常驻即 open（幂等），不等视图加载——容器装载时即便页签
    // 不在第一屏，会话 runtime 也在后台建立（docs/canvas-persistence.md）；
    // 视图本身保持懒加载（每个 WebEngineView 是独立渲染进程）
    Component.onCompleted: PiSessionLink.open(root.sessionId, root.sessionCwd)
}
