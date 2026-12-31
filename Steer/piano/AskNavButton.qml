pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 提问卡头部的上一题/下一题箭头按钮（28px 方形；末题「预览」主色高亮）。
Rectangle {
    id: root
    objectName: "askNavButton"

    property string glyph: "chevron-right"
    property string accessibleName: ""
    property bool highlight: false
    signal activated()

    implicitWidth: 28
    implicitHeight: 28
    radius: Theme.radiusControl
    color: root.highlight ? Theme.accent
        : hover.hovered ? Theme.hover : "transparent"
    border.width: 1
    border.color: root.highlight ? Theme.primary : Theme.borderColor
    opacity: root.enabled ? 1 : 0.35

    HoverHandler { id: hover }

    Glyph {
        anchors.centerIn: parent
        name: root.glyph
        size: 15
        tint: root.highlight ? Theme.primary
            : hover.hovered ? Theme.foreground : Theme.mutedForeground
    }

    MouseArea {
        anchors.fill: parent
        enabled: root.enabled
        cursorShape: root.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
        onClicked: root.activated()
    }

    activeFocusOnTab: root.enabled
    Keys.onReturnPressed: if (root.enabled) root.activated()
    Keys.onEnterPressed: if (root.enabled) root.activated()
    Keys.onSpacePressed: if (root.enabled) root.activated()
    Accessible.role: Accessible.Button
    Accessible.name: root.accessibleName
    Accessible.onPressAction: if (root.enabled) root.activated()

    // 键盘焦点环（仅 Tab/Ctrl+Tab 授焦时可见）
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
