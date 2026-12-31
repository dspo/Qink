pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 批注编号气泡：正文标记、Composer chip、编辑卡三处共用（编号 = 作用域位置）。
// 有评论/已发送有评论实心；仅引用/已发送仅引用空心；sent 系换中性灰。
Item {
    id: root

    property int value: 0
    property string variant: "comment"
    property bool marked: false
    property bool highlighted: false

    readonly property bool solid: root.variant === "comment" || root.variant === "sent-comment"
    readonly property bool sent: root.variant === "sent-comment" || root.variant === "sent-quote"
    readonly property color tint: root.sent ? Theme.mutedForeground : Theme.info

    implicitWidth: root.marked ? 18 : 16
    implicitHeight: root.marked ? 18 : 16
    width: implicitWidth
    height: implicitHeight

    Rectangle {
        anchors.centerIn: parent
        width: parent.width + 4
        height: parent.height + 4
        radius: width / 2
        color: "transparent"
        border.width: 2
        border.color: Qt.alpha(Theme.info, 0.35)
        visible: root.highlighted && !root.sent
    }

    Rectangle {
        anchors.fill: parent
        radius: width / 2
        color: root.solid ? root.tint : "transparent"
        border.width: root.solid ? 0 : 1
        border.color: root.tint
    }

    Text {
        anchors.centerIn: parent
        text: String(root.value)
        color: root.solid ? (root.sent ? Theme.background : Theme.infoForeground) : root.tint
        font.family: PianoTokens.sans
        font.pixelSize: Theme.ui2xs
        font.weight: Theme.weightSemibold
        textFormat: Text.PlainText
        horizontalAlignment: Text.AlignHCenter
        verticalAlignment: Text.AlignVCenter
    }
}
