pragma ComponentBehavior: Bound
import QtQuick
import QtWebEngine

// WebPage：Qt WebEngine 承载的浏览器页（工具栏 + 地址栏 + 页面 + 进度条）
Item {
    id: root

    // 会话内可变地址；本轮不持久化
    property string currentUrl: "https://www.qt.io"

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
                border.color: Theme.borderColor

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
                        var t = text.trim()
                        if (t.indexOf("://") < 0)
                            t = "https://" + t
                        root.currentUrl = t
                        webView.url = t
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
            url: root.currentUrl
            onUrlChanged: address.text = String(url)
        }
    }
}
