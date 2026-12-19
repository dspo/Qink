pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 原型用紧凑动作按钮：popover/面板里的「切换」「新 Sheet」等小动作。
Rectangle {
    id: root

    property string label: ""
    property bool primary: false
    signal activated()

    implicitWidth: labelText.implicitWidth + 18
    implicitHeight: 22
    radius: Theme.radiusSmall
    color: root.primary
        ? (mouse.pressed ? Qt.darker(Theme.primary, 1.08)
                         : (mouse.containsMouse ? Qt.lighter(Theme.primary, 1.06) : Theme.primary))
        : (mouse.containsMouse ? Theme.hover : Theme.hoverOff)
    border.width: root.primary ? 0 : 1
    border.color: Theme.line
    opacity: enabled ? 1 : 0.45

    Accessible.role: Accessible.Button
    Accessible.name: root.label
    activeFocusOnTab: enabled
    Keys.onReturnPressed: if (enabled) root.activated()
    Keys.onEnterPressed: if (enabled) root.activated()
    Keys.onSpacePressed: if (enabled) root.activated()

    Text {
        id: labelText
        anchors.centerIn: parent
        text: root.label
        font.pixelSize: Theme.uiXs
        font.weight: Theme.weightMedium
        color: root.primary ? Theme.primaryForeground : Theme.foreground
    }

    MouseArea {
        id: mouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        enabled: root.enabled
        onClicked: root.activated()
    }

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
