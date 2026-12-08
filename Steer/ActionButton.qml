pragma ComponentBehavior: Bound
import QtQuick

// h-7 文本动作按钮（SheetAction）：primary 实心 / outline 描边
Rectangle {
    id: root

    property string label
    property bool primary: false
    property bool danger: false
    signal activated()

    implicitHeight: 28
    implicitWidth: row.implicitWidth + 20
    radius: 8

    color: {
        if (primary)
            return Theme.primary
        return mouse.containsMouse ? Theme.hover : Theme.hoverOff
    }
    border.width: primary ? 0 : 1
    border.color: Theme.line
    opacity: mouse.pressed ? (primary ? 0.8 : 0.7) : (primary && mouse.containsMouse ? 0.9 : 1)
    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

    Accessible.role: Accessible.Button
    Accessible.name: label

    MouseArea {
        id: mouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: root.activated()
    }

    Text {
        id: row
        anchors.centerIn: parent
        text: root.label
        font.pixelSize: 12
        font.weight: Font.Medium
        color: root.danger ? Theme.destructive : (root.primary ? Theme.primaryForeground : Theme.foreground)
    }
}
