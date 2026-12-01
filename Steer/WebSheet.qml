pragma ComponentBehavior: Bound
import QtQuick
import QtWebEngine

// WebPage：Qt WebEngine 承载的浏览器页（工具栏 + 地址栏 + 页面 + 进度条）
// url 一律命令式设置（声明式绑定会与视图自身的导航互相干扰）；
// target=_blank 的链接经 newViewRequested 回到本视图内打开。
Item {
    id: root

    objectName: "webSheet"

    // SheetHost 注入：属性上报协议句柄（docs/sheet-handle-protocol.md）
    required property SheetHandle handle

    // 暴露给 SheetHost 的视口重同步探针（innerWidth 对账）
    readonly property var pageView: webView

    // 恢复种子（SheetHost 从描述符 params 注入）：装载恢复时从最后地址起航
    property string initialUrl: ""

    // 会话内可变地址；跨启动经描述符 params.url 持久化（导航时回写）
    property string currentUrl: initialUrl !== "" ? initialUrl : "https://www.qt.io"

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

    Column {
        anchors.fill: parent
        spacing: 0

        // 工具条 h=36
        Item {
            id: toolbar
            width: parent.width
            height: 36

            Row {
                anchors.verticalCenter: parent.verticalCenter
                x: 8
                spacing: 2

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
                anchors.leftMargin: 92
                anchors.right: parent.right
                anchors.rightMargin: 8
                height: 26
                radius: 8
                color: Theme.background
                border.width: 1
                border.color: address.activeFocus ? Theme.ring : Theme.borderColor

                TextInput {
                    id: address
                    anchors.fill: parent
                    anchors.leftMargin: 8
                    anchors.rightMargin: 8
                    anchors.verticalCenter: parent.verticalCenter
                    font.pixelSize: 12
                    color: Theme.foreground
                    clip: true
                    text: root.currentUrl
                    verticalAlignment: TextInput.AlignVCenter
                    onAccepted: {
                        root.navigate(text)
                        focus = false
                    }

                    Text {
                        visible: address.text === ""
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("输入地址")
                        font.pixelSize: 12
                        color: Theme.faint
                    }
                }
            }
        }

        // 进度条 h=2
        Rectangle {
            width: parent.width
            height: 2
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
            width: parent.width
            height: parent.height - toolbar.height - 2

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
}
