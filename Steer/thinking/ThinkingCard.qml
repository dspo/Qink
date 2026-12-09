pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 思考卡：流式期间自动展开、message_end 后自动收起；用户手动开合后以手动为准。
Item {
    id: root

    required property string thoughts
    required property bool streaming

    // 手动开合记忆：一旦用户点过，自动开合让位
    property bool userToggled: false
    property bool open: streaming

    onStreamingChanged: {
        if (!userToggled)
            open = streaming
    }

    // 复用池复位（ListView.reuseItems，D-102）：手动开合记忆归零、开态随
    // 新行流式态重判——delegate 内自由可变态不跨行泄漏
    function resetForReuse(): void {
        userToggled = false
        open = streaming
    }

    implicitWidth: 400
    implicitHeight: head.height + (open ? body.implicitHeight + 6 : 0)

    Row {
        id: head
        height: 24
        spacing: Theme.space3
        opacity: toggleMouse.pressed ? 0.7 : 1

        Text {
            text: "✦"
            color: Theme.primary
            font.pixelSize: Theme.uiSm
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.streaming ? qsTr("思考中…") : qsTr("思考过程")
            color: Theme.faint
            font.pixelSize: Theme.uiSm
            anchors.verticalCenter: parent.verticalCenter
        }
        Glyph {
            name: root.open ? "caret-down" : "caret-right"
            size: 10
            tint: toggleMouse.containsMouse ? Theme.primary : Theme.faint
            anchors.verticalCenter: parent.verticalCenter
        }
    }

    // 开合命中区：盖在 Row 上（Row 子项不能用 anchors，故作兄弟层）
    MouseArea {
        id: toggleMouse
        anchors.fill: head
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: {
            root.userToggled = true
            root.open = !root.open
        }
    }

    Text {
        id: body
        y: head.height + 4
        width: parent.width
        visible: root.open
        text: root.thoughts
        color: Theme.mutedForeground
        font.pixelSize: Theme.readingBase
        font.weight: Theme.weightRegular
        font.italic: true
        wrapMode: Text.Wrap
        lineHeight: 1.6
        lineHeightMode: Text.ProportionalHeight
    }
}
