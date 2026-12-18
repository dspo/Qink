pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 思考泳道（pi-app v2）：首行触发条无 chevron，静默次要色、hover 提亮；
// 展开体沿 1px 竖线缩进，13/20 正体次级墨色；流式自动展开、settle 自动收起，
// 用户手动开合后以手动为准。
Item {
    id: root

    required property string thoughts
    required property bool streaming

    property bool userToggled: false
    property bool open: streaming
    property bool hovered: false

    readonly property string firstLine: _firstLine()
    readonly property string restText: _restText()
    readonly property string titleText: firstLine !== ""
        ? firstLine : (streaming ? qsTr("思考中…") : qsTr("思考过程"))
    readonly property bool bodyVisible: open && restText !== ""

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

    function _firstLine(): string {
        const lines = String(thoughts || "").split("\n")
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim() !== "")
                return lines[i].trim()
        }
        return ""
    }

    function _firstIndex(): int {
        const lines = String(thoughts || "").split("\n")
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim() !== "")
                return i
        }
        return -1
    }

    function _restText(): string {
        const lines = String(thoughts || "").split("\n")
        const first = _firstIndex()
        if (first < 0)
            return ""
        return lines.slice(first + 1).join("\n").replace(/\s+$/, "")
    }

    implicitWidth: 400
    implicitHeight: head.height + (bodyVisible ? 8 + bodyText.implicitHeight + 4 : 0)
    height: implicitHeight
    activeFocusOnTab: true

    function toggle() {
        userToggled = true
        open = !open
    }

    Keys.onSpacePressed: root.toggle()
    Keys.onReturnPressed: root.toggle()
    Keys.onEnterPressed: root.toggle()
    Accessible.onPressAction: root.toggle()

    Row {
        id: head
        x: 4
        y: 4
        width: parent.width - 8
        spacing: 4
        opacity: toggleMouse.pressed ? 0.7 : 1

        Item {
            width: 16
            height: 20

            Glyph {
                anchors.centerIn: parent
                name: "sparkles"
                size: 14
                tint: (root.hovered || root.activeFocus) ? Theme.foreground
                    : Theme.mutedForeground
            }
        }

        Text {
            id: title
            width: parent.width - 20
            text: root.titleText
            color: (root.hovered || root.activeFocus) ? Theme.foreground : Theme.mutedForeground
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.thinkSize
            font.weight: ThinkTokens.regular
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.thinkLeading
            wrapMode: root.open ? Text.Wrap : Text.NoWrap
            elide: root.open ? Text.ElideNone : Text.ElideRight
            maximumLineCount: root.open ? 1000 : 1
            textFormat: Text.PlainText
        }
    }

    Item {
        id: bodyWrap
        visible: root.bodyVisible
        x: 7
        y: head.height + 8
        width: parent.width
        height: bodyText.implicitHeight + 4

        Rectangle {
            x: 0
            y: 0
            width: 1
            height: bodyText.implicitHeight
            color: Theme.line
        }

        Text {
            id: bodyText
            x: 17
            width: parent.width - 17 - 4
            text: root.restText
            textFormat: Text.MarkdownText
            color: Theme.mutedForeground
            wrapMode: Text.Wrap
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.thinkSize
            font.weight: ThinkTokens.regular
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.thinkLeading
            linkColor: Theme.primary
            onLinkActivated: (link) => Qt.openUrlExternally(link)
        }
    }

    // 开合命中区：只盖首行触发条；展开正文放行链接点击与选区
    MouseArea {
        id: toggleMouse
        anchors.fill: head
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onEntered: root.hovered = true
        onExited: root.hovered = false
        onClicked: root.toggle()
    }

    Accessible.role: Accessible.Button
    Accessible.name: qsTr("思考：%1").arg(root.titleText)
    Accessible.expanded: root.open
}
