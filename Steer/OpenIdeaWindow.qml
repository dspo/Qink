pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtWebChannel
import QtWebEngine
import Qt.labs.platform as Labs

// OpenIDEA 顶层窗口：一个项目/文件一扇窗（工厂 OpenIdeaWindows 创建）。
// 承载 OpenIDEA 前端（qrc:///steer/openidea/index.html，上游 v0.1.55 构建产物 +
// 本仓库 glue 注入的 QWebChannel transport shim）+ 本窗口专属的桥
//（WebChannel.id 为 openidea）。窗口操作（拖拽/缩放/关闭）由桥发信号、这里执行；
// 关窗先经页面守卫（未保存变更），页面放行后 destroy。
ApplicationWindow {
    id: root

    // 工厂注入的路由地址（形如 project-1）
    required property string label
    // 工厂注入的项目路径（同目录去重聚焦用；LightEdit 单文件时为空）
    property string projectPath: ""

    // 强制关窗（页面守卫已放行，或应用退出）：跳过 onClosing 的页面把关
    property bool forceClose: false

    width: 1280
    height: 800
    minimumWidth: 900
    minimumHeight: 600
    // macOS 对齐独立安装版（Tauri titleBarStyle Overlay）：Qt 原生等价 =
    // ExpandedClientAreaHint（客户区扩进标题栏、保留原生红绿灯/缩放边）+
    // NoTitleBarBackgroundHint（标题栏透明）。页面 overlay 形态为原生灯留 82px。
    // Win/Linux 无此原生形态：frameless，页面自画 caption 与缩放把手。
    // 注意：去掉 WindowTitleHint 会连原生红绿灯一起没（Qt cocoa 把 titled
    // styleMask 绑在它上面）；保留它，标题文字居中落在页面标题栏中空区
    flags: Qt.platform.os === "osx"
        ? (Qt.Window | Qt.ExpandedClientAreaHint | Qt.NoTitleBarBackgroundHint)
        : (Qt.Window | Qt.FramelessWindowHint)
    // 安全区（原生标题栏）默认把 contentItem 推成双层栏：清零 padding 让客户区
    // 扩进标题栏（页面 overlay 形态自留 82px 红绿灯位），与独立安装版统一
    topPadding: 0
    leftPadding: 0
    rightPadding: 0
    bottomPadding: 0
    color: Theme.dark ? "#2b2d30" : "#f7f8fa"
    // macOS 统一标题栏里原生标题文字会压页面项目徽标（Qt 无法单独隐藏
    // titleVisibility）：置空原生标题，项目名由页面徽标承担；dock 显示应用名
    title: Qt.platform.os === "osx" ? "" : (bridge.title !== "" ? bridge.title : "OpenIDEA")

    // 桥：路由表的正主，窗口 lifetime 常驻
    OpenIdeaBridge {
        id: bridge
        label: root.label
        dark: Theme.dark
        WebChannel.id: "openidea"
    }

    // 窗口操作：桥发信号，这里执行。拖拽/缩放是页面 shim 合成的屏幕坐标增量
    // （startSystemMove 在 macOS 需原生鼠标事件上下文，IPC 路径必失效）；
    // edges 位掩码同 Qt：Left=1 Right=2 Top=4 Bottom=8
    Connections {
        target: bridge
        function onMoveByRequested(dx, dy) {
            root.x += dx
            root.y += dy
        }
        function onResizeByRequested(edges, dx, dy) {
            let x = root.x, y = root.y, w = root.width, h = root.height
            if (edges & 1) { x += dx; w -= dx }
            if (edges & 2) { w += dx }
            if (edges & 4) { y += dy; h -= dy }
            if (edges & 8) { h += dy }
            if (w < root.minimumWidth) {
                if (edges & 1) x -= root.minimumWidth - w
                w = root.minimumWidth
            }
            if (h < root.minimumHeight) {
                if (edges & 4) y -= root.minimumHeight - h
                h = root.minimumHeight
            }
            root.x = x; root.y = y; root.width = w; root.height = h
        }
        function onMinimizeRequested() { root.showMinimized() }
        function onToggleMaximizeRequested() {
            root.visibility = root.visibility === Window.Maximized ? Window.Windowed : Window.Maximized
        }
        function onFocusRequested() { root.requestActivate() }
        function onDestroyRequested() {
            // 页面守卫放行的是「关窗」不是「隐藏」：动态 createObject 的窗口必须
            // destroy。close() 只把 visible 置 false——对象还在，工厂 forget 不跑、
            // WebEngine 页面存活，僵尸条目会让同目录再次打开被去重吞掉。
            root.forceClose = true
            root.destroy()
        }
        function onQuitRequested() { OpenIdeaWindows.quitApp() }
        function onOpenProjectRequested(path) {
            if (path === "")
                OpenIdeaWindows.open("", [])
            else
                OpenIdeaWindows.openProject(path)
        }
    }

    WebEngineView {
        id: webView

        // 连续重载计数（渲染进程崩溃上限 3 次，间隔递增；成功后清零）
        property int reloadCount: 0

        anchors.fill: parent
        profile: OpenIdeaProfile
        webChannel: openIdeaChannel

        settings.javascriptCanOpenWindows: false
        // 剪贴板组合与 PiSessionSheet 同（实测结论见其注释）：写路径靠
        // javascriptCanAccessClipboard，读路径不用，权限处理器兜底把关
        settings.javascriptCanAccessClipboard: true
        settings.javascriptCanPaste: false
        settings.localContentCanAccessFileUrls: false
        settings.localContentCanAccessRemoteUrls: false
        settings.navigateOnDropEnabled: false
        settings.unknownUrlSchemePolicy: WebEngineSettings.DisallowUnknownUrlSchemes

        // 只放行 OpenIDEA 页自身（qrc 前缀），其余一律拒绝
        onNavigationRequested: function(request) {
            if (String(request.url).startsWith("qrc:///steer/openidea/"))
                request.accept()
            else
                request.reject()
        }

        // 权限：只放行本应用 qrc 页面的剪贴板读写（qrc origin 是裸 "qrc:"，
        // 实测结论见 PiSessionSheet 注释）
        onPermissionRequested: function(request) {
            const ownPage = String(request.origin).startsWith("qrc:")
            const granted = ownPage && request.permissionType === WebEnginePermission.PermissionType.ClipboardReadWrite
            if (granted)
                request.grant()
            else
                request.deny()
        }

        onRenderProcessTerminated: function(terminationStatus, exitCode) {
            if (webView.reloadCount >= 3)
                return
            webView.reloadCount++
            reloadTimer.interval = 1000 * Math.pow(2, webView.reloadCount - 1)
            reloadTimer.restart()
        }

        onLoadingChanged: function(loadRequest) {
            if (loadRequest.status === WebEngineView.LoadSucceededStatus) {
                webView.reloadCount = 0
                reloadTimer.stop()
            }
        }

        // 页面 console 转发到宿主日志（联调诊断；页面错误否则不可见）
        onJavaScriptConsoleMessage: function(level, message, lineNumber, sourceID) {
            console.log("[openidea-page]", message, "(" + sourceID + ":" + lineNumber + ")")
        }

        // 地址命令式设置；?window= 携带路由 label，shim 据此认领窗口
        Component.onCompleted: url = "qrc:///steer/openidea/index.html?window=" + root.label
            + (OpenIdeaLink.probeJs !== "" ? "&steerDebug=1" : "")

        Timer {
            id: reloadTimer
            repeat: false
            onTriggered: webView.reload()
        }
    }

    // 每窗口一个 QML WebChannel（WebEngineView.webChannel 只接受 QML 的 WebChannel）
    WebChannel {
        id: openIdeaChannel
        registeredObjects: [bridge]
    }

    // sidecar 缺失/握手失败：错误态 + 重试（S3：不能白屏无反馈）。
    // root 级浮层（复审 M1：曾误插进 WebEngineView 内部，visible 求值失败
    // 保持 default true 成常驻挡板）
    property bool backendDown: false
    Connections {
        target: bridge
        function onBackendExited(exitCode) {
            if (exitCode === -1 && !OpenIdeaLink.running)
                root.backendDown = true
        }
    }
    Rectangle {
        anchors.fill: parent
        visible: root.backendDown
        color: Theme.dark ? "#2b2d30" : "#f7f8fa"
        z: 20
        Column {
            anchors.centerIn: parent
            spacing: 12
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("OpenIDEA 后端不可用")
                color: Theme.foreground
                font.pixelSize: 15
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("sidecar 未构建或启动失败：make openidea-build 后点重试；侧栏入口需重启应用恢复")
                color: Theme.mutedForeground
                font.pixelSize: 12
            }
            Button {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("重试")
                onClicked: {
                    root.backendDown = false
                    OpenIdeaLink.retryBackend()
                }
            }
        }
    }

    // ---- macOS 原生菜单栏（对齐独立安装版；条目镜像 shim 最小菜单模型）----
    // 动作经 bridge.runAction → shim executeAction 进页面动作注册表。
    // 不设快捷键：键位归页面 keymap（避免原生菜单抢 ⌘W 等页内语义）。
    // Labs.MenuBar 无 visible 属性：Loader 门控平台
    Loader {
        active: Qt.platform.os === "osx"
        sourceComponent: Labs.MenuBar {
        Labs.Menu {
            title: qsTr("File")
            Labs.MenuItem { text: qsTr("New File…"); onTriggered: bridge.runAction("file.new") }
            Labs.MenuItem { text: qsTr("Open…"); onTriggered: bridge.runAction("file.openProject") }
            Labs.MenuItem { text: qsTr("Open File…"); onTriggered: bridge.runAction("file.openFile") }
            Labs.MenuSeparator {}
            Labs.MenuItem { text: qsTr("Close Project"); onTriggered: bridge.runAction("file.closeProject") }
            Labs.MenuSeparator {}
            Labs.MenuItem { text: qsTr("Save All"); onTriggered: bridge.runAction("file.save") }
            Labs.MenuItem { text: qsTr("Settings…"); onTriggered: bridge.runAction("file.settings") }
        }
        Labs.Menu {
            title: qsTr("Edit")
            Labs.MenuItem { text: qsTr("Undo"); onTriggered: bridge.runAction("edit.undo") }
            Labs.MenuItem { text: qsTr("Redo"); onTriggered: bridge.runAction("edit.redo") }
            Labs.MenuSeparator {}
            Labs.MenuItem { text: qsTr("Cut"); onTriggered: bridge.runAction("edit.cut") }
            Labs.MenuItem { text: qsTr("Copy"); onTriggered: bridge.runAction("edit.copy") }
            Labs.MenuItem { text: qsTr("Paste"); onTriggered: bridge.runAction("edit.paste") }
            Labs.MenuSeparator {}
            Labs.MenuItem { text: qsTr("Comment with Line Comment"); onTriggered: bridge.runAction("code.commentLine") }
            Labs.MenuItem { text: qsTr("Reformat Code"); onTriggered: bridge.runAction("code.reformat") }
        }
        Labs.Menu {
            title: qsTr("Find")
            Labs.MenuItem { text: qsTr("Find…"); onTriggered: bridge.runAction("find.inFile") }
            Labs.MenuItem { text: qsTr("Find in Files…"); onTriggered: bridge.runAction("find.inPath") }
            Labs.MenuItem { text: qsTr("Replace in Files…"); onTriggered: bridge.runAction("find.replaceInPath") }
        }
        Labs.Menu {
            title: qsTr("Navigate")
            Labs.MenuItem { text: qsTr("Search Everywhere"); onTriggered: bridge.runAction("navigate.searchEverywhere") }
            Labs.MenuItem { text: qsTr("File…"); onTriggered: bridge.runAction("navigate.gotoFile") }
            Labs.MenuItem { text: qsTr("Class…"); onTriggered: bridge.runAction("navigate.gotoClass") }
            Labs.MenuItem { text: qsTr("Symbol…"); onTriggered: bridge.runAction("navigate.gotoSymbol") }
            Labs.MenuItem { text: qsTr("Find Action…"); onTriggered: bridge.runAction("navigate.findAction") }
            Labs.MenuSeparator {}
            Labs.MenuItem { text: qsTr("Recent Files"); onTriggered: bridge.runAction("navigate.recentFiles") }
            Labs.MenuItem { text: qsTr("Back"); onTriggered: bridge.runAction("navigate.back") }
            Labs.MenuItem { text: qsTr("Forward"); onTriggered: bridge.runAction("navigate.forward") }
        }
        Labs.Menu {
            title: qsTr("Run")
            Labs.MenuItem { text: qsTr("Run…"); onTriggered: bridge.runAction("run.run") }
            Labs.MenuItem { text: qsTr("Debug…"); onTriggered: bridge.runAction("run.debug") }
        }
        Labs.Menu {
            title: qsTr("Window")
            Labs.MenuItem { text: qsTr("Minimize"); onTriggered: root.showMinimized() }
            Labs.MenuItem {
                text: qsTr("Zoom")
                onTriggered: root.visibility = root.visibility === Window.Maximized ? Window.Windowed : Window.Maximized
            }
            Labs.MenuSeparator {}
            Labs.MenuItem { text: qsTr("Next Tab"); onTriggered: bridge.runAction("window.nextTab") }
            Labs.MenuItem { text: qsTr("Close Tab"); onTriggered: bridge.runAction("window.closeTab") }
            Labs.MenuItem { text: qsTr("Close Window"); onTriggered: bridge.windowClose() }
        }
        }
    }

    // 关窗把关：先给页面机会（未保存变更守卫，shim 派发 tauri://close-requested），
    // 页面放行后调 destroy → forceClose 路径真正关闭
    onClosing: function(close) {
        if (root.forceClose)
            return
        close.accepted = false
        bridge.windowClose()
    }

    // 联调钩子：经页面 JS 走一次 plugin:dialog|open，验证非模态对话框不冻应用
    Timer {
        running: OpenIdeaLink.probeDialog
        interval: 6000
        onTriggered: webView.runJavaScript(
            'window.__TAURI_INTERNALS__.invoke("plugin:dialog|open", {options:{directory:true,title:"probe"}})'
            + '.then(function(p){ console.log("[probe] dialog result", JSON.stringify(p)); })')
    }
    // 对话框开着时页面 JS 仍应响应（模态吞事件则此日志不会来）
    Timer {
        running: OpenIdeaLink.probeDialog
        interval: 10000
        onTriggered: webView.runJavaScript('console.log("[probe] alive while dialog open", Date.now())')
    }
    // 通用诊断钩子：STEER_OPENIDEA_PROBE_JS
    Timer {
        running: OpenIdeaLink.probeJs !== ""
        interval: 8000
        onTriggered: webView.runJavaScript(OpenIdeaLink.probeJs)
    }

    Component.onCompleted: {
        show()
        requestActivate()
    }

    Component.onDestruction: OpenIdeaWindows.forget(root.label)
}