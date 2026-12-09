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
    radius: Theme.radiusSmall
    color: mouse.containsMouse && enabled ? Theme.hover : Theme.hoverOff
    opacity: enabled ? (mouse.pressed ? 0.6 : 1) : 0.4
    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

    Accessible.role: Accessible.Button
    Accessible.name: name

    activeFocusOnTab: enabled
    Keys.onReturnPressed: if (root.enabled) root.activated()
    Keys.onEnterPressed: if (root.enabled) root.activated()
    Keys.onSpacePressed: if (root.enabled) root.activated()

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

    // Keyboard focus ring, offset 2 outside the hover face. Keyboard-only by
    // construction: the MouseArea grants no focus on click (focusReason is a
    // Control property, unavailable on this Rectangle root), so activeFocus
    // here can only come from Tab navigation.
    Rectangle {
        anchors.fill: parent
        anchors.margins: -2
        radius: root.radius + 2
        color: "transparent"
        border.width: 2
        border.color: Theme.primary
        visible: root.activeFocus
    }
}
