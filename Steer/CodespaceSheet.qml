pragma ComponentBehavior: Bound
import QtQuick
import QtWebChannel
import QtWebEngine

// 「代码空间」sheet 的 body：codespace-app 构建产物（qrc:///steer/codespace-app/index.html）
// + 本 sheet 专属的桥（WebChannel.id 为 codespace）。本期只读预览，无子进程、
// 无终止 drain（kind 注册为 immediate），故不接 SheetLifecycle。
//   - 桥在视图之外创建：视图因隐藏卸载时桥仍在（root/dark/title 属性常驻）。
//   - 隐藏即卸载（Loader.active 跟随 shown）：每个 WebEngineView 是独立渲染进程。
//   - 页面地址命令式设置（声明式绑定会与视图自身导航互相干扰）。
Item {
    id: sheet

    // SheetHost 注入
    required property string sheetId
    required property SheetHandle handle
    // 沙箱根（指定仓库/目录）：SheetHost 从描述符 params.root 注入
    required property string root
    // 是否正被显示（投影 place === 0）：false 时卸载视图
    property bool shown: true

    readonly property url pageUrl: "qrc:///steer/codespace-app/index.html"
    // 暴露给 SheetHost 的视口重同步探针（声明前置，绑定 viewLoader.item）
    readonly property var pageView: viewLoader.item

    objectName: "codespaceSheet"

    // 桥：fs 请求的落点，常驻（不进 Loader）；dark 经 QWebChannel 同步给页面
    CodespaceBridge {
        id: bridge
        root: sheet.root
        dark: Theme.dark
        WebChannel.id: "codespace"

        // 标题上报（属性上报协议）：页面写桥的 title，这里转写自己的 handle；
        // 空值维持上一值（写侧语义，docs/sheet-handle-protocol.md §4）
        onTitleChanged: {
            if (bridge.title !== "")
                sheet.handle.title = bridge.title
        }
    }

    // 视图：隐藏即卸载。pageView 暴露给 SheetHost 的视口重同步探针
    Loader {
        id: viewLoader
        anchors.fill: parent
        active: sheet.shown
        sourceComponent: viewComponent
    }

    Component {
        id: viewComponent

        WebEngineView {
            id: webView

            objectName: "codespaceWebView"

            property int reloadCount: 0

            anchors.fill: parent
            profile: CodespaceProfile
            webChannel: codespaceChannel

            settings {
                javascriptCanOpenWindows: false
                // 剪贴板：页面受控写入（复制路径/代码，需用户操作）；读取不用，
                // javascriptCanPaste 保持关（同 PiSessionSheet 的开关纪律）
                javascriptCanAccessClipboard: true
                javascriptCanPaste: false
                localContentCanAccessFileUrls: false
                localContentCanAccessRemoteUrls: false
                navigateOnDropEnabled: false
                unknownUrlSchemePolicy: WebEngineSettings.DisallowUnknownUrlSchemes
            }

            // 只放行应用页自身，其余一律拒绝
            onNavigationRequested: function(request) {
                if (String(request.url).startsWith("qrc:///steer/codespace-app/"))
                    request.accept()
                else
                    request.reject()
            }

            // 权限：只放行本应用 qrc 来源的剪贴板读写（qrc origin 是裸 "qrc:"）
            onPermissionRequested: function(request) {
                const ownPage = String(request.origin).startsWith("qrc:")
                const granted = ownPage
                    && request.permissionType === WebEnginePermission.PermissionType.ClipboardReadWrite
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
                webView.reloadCount = 0
                reloadTimer.stop()
            }

            Component.onCompleted: url = sheet.pageUrl

            Timer {
                id: reloadTimer
                repeat: false
                onTriggered: webView.reload()
            }
        }
    }

    // 每 sheet 一个 QML WebChannel（WebEngineView.webChannel 只接受 QML WebChannel）
    WebChannel {
        id: codespaceChannel
        registeredObjects: [bridge]
    }

    // WebEngine 懒初始化（P3 泳道 J）：首个 web sheet 实例化时触发 Chromium 引导
    //（WebEngineInit 单例幂等；调用先于 Loader 内 WebEngineView 构造成立）。
    Component.onCompleted: WebEngineInit.ensureInitialized()

    // 自检探针：本页 WebChannel 登记的 WebChannel.id 列表
    function registeredChannelIds() {
        let ids = []
        const objects = codespaceChannel.registeredObjects
        for (let i = 0; i < objects.length; i++)
            ids.push(String(objects[i].WebChannel.id))
        return JSON.stringify(ids)
    }
}