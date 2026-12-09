pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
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

    // 恢复种子（SheetHost 从描述符 params 注入）：装载恢复时从最后地址起航
    property string initialUrl: ""

    // 会话内可变地址；跨启动经描述符 params.url 持久化（导航时回写）。
    // 默认落地 google.com（1207 issue_1）：仅新建 sheet；存量描述符
    // initialUrl（params.url）优先现状不变。常量集中 Omnibox 一处。
    property string currentUrl: initialUrl !== "" ? initialUrl : Omnibox.homeUrl

    // AI 模式选择态（1207 issue_1）：sheet 级、跨导航保留；不随重启持久化。
    // 只影响关键词查询道（Omnibox.resolve），URL 导航不受模式影响。
    property bool aiMode: false

    function navigate(target) {
        let t = String(target).trim()
        if (t === "")
            return
        if (t.indexOf("://") < 0 && t.indexOf("about:") < 0)
            t = "https://" + t
        root.currentUrl = t
        webView.url = t
        address.text = t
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

        Rectangle {
            id: addressBar
            anchors.verticalCenter: parent.verticalCenter
            anchors.left: parent.left
            anchors.leftMargin: 92 // tuned: traffic-light clearance
            anchors.right: parent.right
            anchors.rightMargin: Theme.space4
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
        y: PixelGrid.snap(38)
        width: parent.width
        height: PixelGrid.snap(root.height) - y

        onUrlChanged: {
            address.text = String(url)
            // 状态回写：最后导航地址进描述符 params.url（浅合并、随常规写点落盘）
            ShellStore.updateSheetParams(root.handle.sheetId, { url: String(url) })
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