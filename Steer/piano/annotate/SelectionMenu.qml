pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 选区浮动工具条（pi-app SelectionToolbar 同款；原型定稿版）：
// [批注 | 拷贝] 并列，圆角 popover 浮条、1px 细分隔线、按钮内边距 12px、字号 14。
// 拷贝后图标短暂变对钩（Theme.up，900ms 回落），文案保持「拷贝」。
// 定位由宿主（TranscriptView）按 SelectionController 的 info.rect 给出；
// 拷贝经 copyRequested 上抛宿主直调控制器 copyCurrent（写系统剪贴板）。
// commentEnabled=false（只读页签：没有可落的 QuoteComposer）时「批注」与其后的
// 分隔线整组不出现，菜单只剩拷贝。
Item {
    id: root

    property var info: null
    property bool commentEnabled: true
    property string warningText: ""
    property bool copied: false

    signal commentRequested()
    signal copyRequested()

    readonly property string accessibleName:
        root.warningText !== "" ? qsTr("选区过长 / 拷贝")
        : commentEnabled ? qsTr("批注 / 拷贝") : qsTr("拷贝")

    implicitWidth: row.implicitWidth
    implicitHeight: 32
    width: implicitWidth
    height: implicitHeight

    // 拷贝成功：图标短暂变对钩（pi-app 同款 900ms 回落）
    function flashCopied() {
        root.copied = true
        copyReset.restart()
    }

    Timer {
        id: copyReset
        interval: 900
        onTriggered: root.copied = false
    }

    Rectangle {
        anchors.fill: parent
        radius: Theme.radiusControl
        color: Theme.popover
        border.width: 1
        border.color: Qt.rgba(Theme.foreground.r, Theme.foreground.g, Theme.foreground.b, 0.1)
    }

    Row {
        id: row
        anchors.fill: parent

        // 超长选区警告（只给拷贝）
        Text {
            visible: root.warningText !== ""
            height: row.height
            verticalAlignment: Text.AlignVCenter
            leftPadding: Theme.space6
            rightPadding: Theme.space6
            text: root.warningText
            color: Theme.warn
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiSm
            textFormat: Text.PlainText
        }

        // 批注
        Item {
            id: annotateButton
            objectName: "selectionMenuComment" // qmltest 探针
            visible: root.commentEnabled
            width: annotateRow.implicitWidth + 24
            height: row.height

            Rectangle {
                anchors.fill: parent
                color: annotateMouse.containsMouse ? Theme.accent : "transparent"
            }
            Row {
                id: annotateRow
                anchors.centerIn: parent
                spacing: 6
                Glyph {
                    anchors.verticalCenter: parent.verticalCenter
                    name: "message-square-plus"
                    size: 12
                    tint: Theme.mutedForeground
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("批注")
                    color: Theme.foreground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                }
            }
            MouseArea {
                id: annotateMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.commentRequested()
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("批注")
            }
        }

        // 细分隔线（批注按钮或超长警告在时）
        Rectangle {
            visible: root.commentEnabled || root.warningText !== ""
            width: 1
            height: row.height
            color: Theme.borderColor
        }

        // 拷贝
        Item {
            id: copyButton
            objectName: "selectionMenuCopy" // qmltest 探针
            width: copyRow.implicitWidth + 24
            height: row.height

            Rectangle {
                anchors.fill: parent
                color: copyMouse.containsMouse ? Theme.accent : "transparent"
            }
            Row {
                id: copyRow
                anchors.centerIn: parent
                spacing: 6
                Glyph {
                    anchors.verticalCenter: parent.verticalCenter
                    name: root.copied ? "check" : "copy"
                    size: 12
                    tint: root.copied ? Theme.up : Theme.mutedForeground
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("拷贝")
                    color: Theme.foreground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                }
            }
            MouseArea {
                id: copyMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.copyRequested()
                Accessible.role: Accessible.Button
                Accessible.name: root.copied ? qsTr("已复制") : qsTr("拷贝")
            }
        }
    }

    Accessible.role: Accessible.Button
    Accessible.name: root.accessibleName
}
