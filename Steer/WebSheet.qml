pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtWebChannel
import QtWebEngine

// WebPage：Qt WebEngine 承载的浏览器页（工具栏 + 地址栏 + 页面 + 进度条）
// url 一律命令式设置（声明式绑定会与视图自身的导航互相干扰）；
// target=_blank 的链接经 newViewRequested 回到本视图内打开。
// 布局不用 Column：webView 的顶边/高度必须过设备像素网格（PixelGrid），
// 分数 dpr 下 38pt chrome 偏移自身不在网格上，Column 的整数堆叠会把
// 页面纹理四边形顶到半像素上（与 sheet 投影同族的发糊）。
Item {
    id: root

    objectName: "webSheet"

    // SheetHost 注入：属性上报协议句柄（docs/sheet-handle-protocol.md）
    required property SheetHandle handle

    // SheetHost 注入：Sheet 自描述能力端点（可空：独立实例化时不暴露 API）
    property SheetExposure exposure: null

    // 恢复种子（SheetHost 从描述符 params 注入）：装载恢复时从最后地址起航
    property string initialUrl: ""

    // 会话内可变地址；跨启动经描述符 params.url 持久化（导航时回写）。
    // 默认落地 google.com（1207 issue_1）：仅新建 sheet；存量描述符
    // initialUrl（params.url）优先现状不变。常量集中 Omnibox 一处。
    property string currentUrl: initialUrl !== "" ? initialUrl : Omnibox.homeUrl

    // AI 模式选择态（1207 issue_1）：sheet 级、跨导航保留；不随重启持久化。
    // 只影响关键词查询道（Omnibox.resolve），URL 导航不受模式影响。
    property bool aiMode: false

    // 元素拾取态（demo）：工具栏按钮切换；页面内 Esc/完成点选经 bridge 的
    // pickerFinished 复位。页面加载中禁用，避免脚本尚未注入时误开。
    property bool picking: false

    function navigate(target) {
        const t = Omnibox.navigationTarget(String(target))
        if (t === "")
            return
        root.currentUrl = t
        webView.url = t
        address.text = t
    }

    function toggleElementPicker() {
        if (webView.loading)
            return
        root.picking = !root.picking
        const script = root.picking
            ? "window.__steerElementPicker && window.__steerElementPicker.start()"
            : "window.__steerElementPicker && window.__steerElementPicker.stop()"
        webView.runJavaScript(script)
    }

    // 浏览器上下文 Demo：把回显 sheet 向右拆分到当前浏览器页旁边（可见性保证，
    // 不占用浏览器标签位）。当前浏览器 sheet 所在 tabs 组由 locateSheetTab 定位，
    // 不依赖 activeNodeNid（点过 demo 面板后它可能指向另一组）。
    function openContextDemo() {
        const tab = ShellDeriveLogic.locateSheetTab(ShellStore.layout, root.handle.sheetId)
        if (tab.found)
            ShellStore.splitWithNew(String(tab.nid), "right", "browsercontext")
    }

    function registeredChannelIds() {
        const ids = []
        const objects = browserChannel.registeredObjects
        for (let i = 0; i < objects.length; i++)
            ids.push(String(objects[i].WebChannel.id))
        return JSON.stringify(ids)
    }

    Component.onDestruction: {
        BrowserContext.clearForSheet(root.handle.sheetId)
        browserApi.shutdown()
    }

    // 工具条 h=36
    Item {
        id: toolbar
        width: parent.width
        height: 36

        Row {
            anchors.verticalCenter: parent.verticalCenter
            x: 8
            spacing: Theme.space1

            IconButton {
                baseSize: 26
                name: "chevron-left"
                iconSize: 13
                enabled: webView.canGoBack
                onActivated: webView.goBack()
            }
            IconButton {
                baseSize: 26
                name: "chevron-right"
                iconSize: 13
                enabled: webView.canGoForward
                onActivated: webView.goForward()
            }
            IconButton {
                baseSize: 26
                name: "reload"
                iconSize: 13
                onActivated: webView.reload()
            }
        }

        Row {
            id: rightActions
            anchors.verticalCenter: parent.verticalCenter
            anchors.right: parent.right
            anchors.rightMargin: Theme.space2
            spacing: Theme.space1

            IconButton {
                objectName: "browserElementPickerButton"
                baseSize: 26
                name: "search"
                iconSize: 13
                enabled: !webView.loading
                tint: root.picking ? Theme.brand : Theme.mutedForeground
                onActivated: root.toggleElementPicker()

                HoverHandler { id: pickHover }
                ToolTip.visible: pickHover.hovered
                ToolTip.delay: 400
                ToolTip.text: root.picking ? qsTr("取消选择元素") : qsTr("选择页面元素（Demo）")
            }

            IconButton {
                objectName: "browserContextDemoButton"
                baseSize: 26
                name: "file-text"
                iconSize: 13
                onActivated: root.openContextDemo()

                HoverHandler { id: demoHover }
                ToolTip.visible: demoHover.hovered
                ToolTip.delay: 400
                ToolTip.text: qsTr("打开上下文回显（Demo）")
            }
        }

        Rectangle {
            id: addressBar
            anchors.verticalCenter: parent.verticalCenter
            anchors.left: parent.left
            anchors.leftMargin: 92 // tuned: traffic-light clearance
            anchors.right: rightActions.left
            anchors.rightMargin: Theme.space2
            height: 26
            radius: Theme.radiusControl
            color: Theme.background
            border.width: 1
            border.color: address.activeFocus ? Theme.primary : Theme.borderColor

            // AI 模式 chip（地址栏左缘，Chrome omnibox AI Mode 同位语义）：
            // toggle + tooltip；选中态关键词回车走 Google AI Mode（Omnibox
            // .aiModeSuffix）。键盘可达：Tab 聚焦、Enter/Space 切换；
            // 选中态 brandTint 底 + brand 图标，明暗随主题令牌。
            Rectangle {
                id: aiChip
                objectName: "aiModeChip"
                anchors.left: parent.left
                anchors.leftMargin: Theme.space1
                anchors.verticalCenter: parent.verticalCenter
                width: 20
                height: 20
                radius: Theme.radiusSmall
                // 未选中态照 IconButton 习语 hover↔hoverOff（同 RGB alpha 0
                // 端点，避 ColorAnimation 插黑伪影）；选中态 brandTint 常显
                color: root.aiMode ? Theme.brandTint
                    : chipHover.hovered ? Theme.hover : Theme.hoverOff
                border.width: aiChip.activeFocus ? 1 : 0
                border.color: Theme.primary
                // 按压反馈（issue_3）：TapHandler.pressed 降透明度，不碰布局
                opacity: chipTap.pressed ? 0.7 : 1
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                activeFocusOnTab: true
                Accessible.role: Accessible.CheckBox
                Accessible.name: qsTr("AI 模式")
                Accessible.description: qsTr("切换后关键词回车走 Google AI Mode")
                Accessible.checkable: true
                Accessible.checked: root.aiMode
                Accessible.focusable: true
                Accessible.onPressAction: root.aiMode = !root.aiMode

                Glyph {
                    anchors.centerIn: parent
                    name: "sparkles"
                    size: 13
                    tint: root.aiMode ? Theme.brand : Theme.mutedForeground
                }

                HoverHandler {
                    id: chipHover
                    cursorShape: Qt.PointingHandCursor
                }
                TapHandler { id: chipTap; onTapped: root.aiMode = !root.aiMode }
                Keys.onReturnPressed: root.aiMode = !root.aiMode
                Keys.onEnterPressed: root.aiMode = !root.aiMode
                Keys.onSpacePressed: root.aiMode = !root.aiMode

                ToolTip.visible: chipHover.hovered
                ToolTip.delay: 400
                ToolTip.text: root.aiMode
                    ? qsTr("AI 模式已开启：关键词回车走 Google AI Mode")
                    : qsTr("开启 AI 模式（关键词回车走 Google AI Mode）")
            }

            TextInput {
                id: address
                objectName: "addressInput"
                anchors.left: aiChip.right
                anchors.leftMargin: Theme.space2
                anchors.right: parent.right
                anchors.rightMargin: Theme.space4
                anchors.top: parent.top
                anchors.bottom: parent.bottom
                font.pixelSize: Theme.uiSm
                color: Theme.foreground
                clip: true
                text: root.currentUrl
                verticalAlignment: TextInput.AlignVCenter
                // omnibox（1207 issue_1）：Enter 经 Omnibox.resolve 分流——
                // URL 形导航 / 关键词 Google search（AI 态走 udm=50）。
                // 空输入不导航；导航回写仍写导航 URL（onUrlChanged 现状）。
                onAccepted: {
                    const target = Omnibox.resolve(text, root.aiMode)
                    if (target !== "")
                        root.navigate(target)
                    focus = false
                }

                Text {
                    visible: address.text === ""
                    anchors.verticalCenter: parent.verticalCenter
                    text: root.aiMode ? qsTr("向 Google AI 模式提问") : qsTr("输入地址或搜索")
                    font.pixelSize: Theme.uiSm
                    color: Theme.faint
                }
            }
        }
    }

    // 页面上下文桥：注入脚本经 QWebChannel 调用 browserPage.report(payload)。
    // pageTitle/pageUrl 由宿主绑定（不采信页面自报）；报告时随当前选区/元素一起
    // 进 BrowserContext。每浏览器 sheet 一个桥，页面重载后脚本自动重连。
    BrowserPageBridge {
        id: pageBridge
        WebChannel.id: "browserPage"
        sheetId: root.handle.sheetId
        pageTitle: webView.title
        pageUrl: String(webView.url)
        onPickerFinished: root.picking = false
    }

    // 安全约束：page-facing WebChannel 只能注册 pageBridge（report/cancelPicker）；
    // BrowserSheetApi 等宿主侧能力严禁挂到这里，必须走 SheetBroker/SheetExposure。
    WebChannel {
        id: browserChannel
        registeredObjects: [pageBridge]
    }

    // 浏览器 SheetExposure 实现：声明 browser.v1 API、上报页面状态；
    // DOM 脚本经宿主要求转给 WebEngineView.runJavaScript，回调交还 completeScript。
    BrowserSheetApi {
        id: browserApi
        exposure: root.exposure
        pageTitle: webView.title
        pageUrl: String(webView.url)
        loading: webView.loading
    }

    Connections {
        target: browserApi
        function onNavigateRequested(url) { root.navigate(url) }
        function onScriptRequested(requestId, script) {
            // 约束：script 只允许来自 BrowserSheetApi 常量模板 + JSON 转义参数（见其头文件）
            webView.runJavaScript(script, function(result) {
                browserApi.completeScript(requestId, String(result))
            })
        }
    }

    // 进度条：底边与 webView 顶边同源 snap(38)——条高随吸附单元伸缩
    //（整数 dpr 恒 2px；1.25/1.75 为 4px），保页面纹理四边形整体过网格
    Rectangle {
        y: toolbar.height
        width: parent.width
        height: PixelGrid.snap(38) - toolbar.height
        color: Theme.track
        Rectangle {
            anchors.left: parent.left
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            width: parent.width * webView.loadProgress / 100
            color: Theme.primary
            visible: webView.loading
        }
    }

    WebEngineView {
        id: webView
        objectName: "browserWebView"
        // 底色随宿主主题：页面加载期不闪白
        backgroundColor: Theme.background
        // 浏览器专用 profile（issue_13）：Chrome 兼容别名 + window.chrome
        // 存在性 shim 的身份边界；Chromium 引导前置也在其 onCompleted
        //（绑定求值先于视图 componentComplete，浏览器先开也可靠）。
        // 第一方页 profile（pi/codespace）不受影响。
        profile: BrowserProfile
        webChannel: browserChannel
        y: PixelGrid.snap(38)
        width: parent.width
        height: PixelGrid.snap(root.height) - y

        // 开始新导航：旧页选区/元素上下文作废（只清本 sheet 的来源，别清别的
        // 浏览器页）；拾取态随页面脚本销毁一起复位。
        onLoadingChanged: function(loadRequest) {
            if (loadRequest.status === WebEngineView.LoadStartedStatus) {
                root.picking = false
                BrowserContext.clearForSheet(root.handle.sheetId)
            }
        }

        onUrlChanged: {
            address.text = String(url)
            // 状态回写：最后导航地址进描述符 params.url（浅合并、随常规写点落盘）
            ShellStore.updateSheetParams(root.handle.sheetId, { url: String(url) })
            // SPA pushState 不触发 LoadStarted：URL 变化也清本页旧上下文
            BrowserContext.clearForSheet(root.handle.sheetId)
        }

        // 属性上报：页面 title 标签 → 页签标题（协议首个示范）。
        // 空标题（加载中/无 <title>）维持上一值——兜底语义归 body，见协议 §4.2
        onTitleChanged: {
            if (webView.title !== "")
                root.handle.title = webView.title
        }

        // 属性上报：favicon → 页签图标。icon 是 Qt favicon provider 的内部 URL，
        // 读侧 Image 需配 sourceSize（provider 按请求尺寸缩放）；空则维持上一值
        onIconChanged: {
            if (webView.icon !== "")
                root.handle.icon = webView.icon
        }

        // target=_blank / window.open 的链接在本视图内打开
        onNewWindowRequested: function(request) {
            if (request.userInitiated)
                request.openIn(webView)
        }

        Component.onCompleted: url = root.currentUrl
    }
}