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
    radius: Theme.radiusControl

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

    activeFocusOnTab: enabled
    Keys.onReturnPressed: if (root.enabled) root.activated()
    Keys.onEnterPressed: if (root.enabled) root.activated()
    Keys.onSpacePressed: if (root.enabled) root.activated()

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
        font.pixelSize: Theme.uiSm
        font.weight: Theme.weightMedium
        color: root.danger ? Theme.destructive : (root.primary ? Theme.primaryForeground : Theme.foreground)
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
