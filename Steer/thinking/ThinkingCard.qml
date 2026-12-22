pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// 思考泳道（pi-app v2）：首行触发条无 chevron，静默次要色、hover 提亮；
// 展开体沿 1px 竖线缩进，13/20 正体次级墨色；流式自动展开、settle 自动收起，
// 用户手动开合后以手动为准。
//
// 新流式路径：document 由 TranscriptRowModel 在 C++ 侧持有并直接增量 append；
// 正文走 StreamHostMarkdown（块级增量 + AST→RichText HTML），不再每帧全文
// split/MarkdownText 重排。thoughts 字符串仅保留给独立测试/兼容调用方。
Item {
    id: root

    property string thoughts: ""
    property StreamDocument document: null
    property bool streaming: false
    property string rowId: ""
    property QtObject selectionController: null

    property bool userToggled: false
    property bool open: streaming
    property bool hovered: false

    readonly property StreamDocument legacyDocument: StreamDocument {
        breaks: true
    }
    readonly property StreamDocument activeDocument: root.document !== null
        ? root.document : root.legacyDocument
    readonly property string firstLine: activeDocument ? activeDocument.firstBlockText : ""
    readonly property string titleText: firstLine !== ""
        ? firstLine : (streaming ? qsTr("思考中…") : qsTr("思考过程"))
    // 块 0 承载首行标题；正文从块 1 起，避免标题重复渲染。
    readonly property int bodyStart: activeDocument !== null
        && activeDocument.count > 0 ? 1 : 0
    readonly property bool bodyVisible: open && activeDocument !== null
        && activeDocument.count > root.bodyStart

    onThoughtsChanged: {
        if (root.document === null)
            root.legacyDocument.setMarkdown(root.thoughts)
    }
    Component.onCompleted: {
        if (root.document === null)
            root.legacyDocument.setMarkdown(root.thoughts)
    }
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
    implicitHeight: head.height + (bodyVisible ? 8 + bodyMarkdown.implicitHeight + 4 : 0)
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
            font.pixelSize: Theme.uiBase
            font.weight: Theme.weightRegular
            lineHeightMode: Text.FixedHeight
            lineHeight: Theme.uiBase * 1.6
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
        height: bodyMarkdown.implicitHeight + 4

        Rectangle {
            x: 0
            y: 0
            width: 1
            height: bodyMarkdown.implicitHeight
            color: Theme.line
        }

        StreamHostMarkdown {
            id: bodyMarkdown
            objectName: "thinkingBody"
            x: 17
            width: parent.width - 17 - 4
            document: root.activeDocument
            startIndex: root.bodyStart
            streaming: root.streaming
            rowId: root.rowId
            selectionController: root.selectionController
            foregroundColor: Theme.mutedForeground
            pixelSize: Theme.uiBase
            fontFamily: ThinkTokens.sans
            lineHeightFactor: 1.6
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
