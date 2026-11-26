pragma ComponentBehavior: Bound
import QtQuick

// 方形 ghost 图标按钮（SheetIconButton / BarIcon 家族）
Rectangle {
    id: root

    property string name
    property real iconSize: 12
    property real baseSize: 24
    property color tint: Theme.mutedForeground
    signal activated()

    implicitWidth: baseSize
    implicitHeight: baseSize
    radius: 6
    color: mouse.containsMouse && enabled ? Theme.hover : Theme.hoverOff
    opacity: enabled ? (mouse.pressed ? 0.6 : 1) : 0.4
    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

    Accessible.role: Accessible.Button
    Accessible.name: name

    MouseArea {
        id: mouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        enabled: root.enabled
        onClicked: root.activated()
    }

    Glyph {
        anchors.centerIn: parent
        name: root.name
        size: root.iconSize
        tint: root.tint
    }
}
