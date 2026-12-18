pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 选区浮动动作菜单：贴选区包围盒上方（放不下翻下方），点击创建「引用并批注」。
// 定位由宿主（TranscriptView）按 SelectionController 的 info.rect 给出；
// Esc/滚动/流式重排会经控制器 clearSelection 让菜单作废。
Rectangle {
    id: root

    property var info: null

    signal commentRequested()

    width: menuRow.implicitWidth + 24
    height: 34
    radius: Theme.radiusControl
    color: menuMouse.containsMouse ? Theme.hover : Theme.popover
    opacity: menuMouse.pressed ? 0.8 : 1
    border.width: 1
    border.color: Theme.borderColor

    Row {
        id: menuRow
        anchors.centerIn: parent
        spacing: Theme.space4

        Text {
            text: "❝"
            color: Theme.primary
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: qsTr("引用并批注")
            color: Theme.foreground
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
            anchors.verticalCenter: parent.verticalCenter
        }
        Rectangle {
            width: 1
            height: 14
            color: Theme.borderColor
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.info ? qsTr("%1 块 · %2 字").arg(root.info.blockCount).arg(root.info.text.length) : ""
            color: Theme.faint
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            anchors.verticalCenter: parent.verticalCenter
        }
    }

    MouseArea {
        id: menuMouse
        anchors.fill: parent
        cursorShape: Qt.PointingHandCursor
        hoverEnabled: true
        onClicked: root.commentRequested()
    }

    Accessible.role: Accessible.Button
    Accessible.name: qsTr("引用并批注")
}
