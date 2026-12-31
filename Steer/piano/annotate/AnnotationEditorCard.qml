pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 选区批注编辑卡（新增/编辑共用）：编号气泡 + 原文一行截断 + 多行输入。
// Enter 保存 / Shift+Enter 换行 / Esc 取消；IME 组合中的回车不保存。评论可空。
// 位置由锚点（选区或正文气泡）决定，优先上方、放不下翻下方，钳在宿主视口内。
Rectangle {
    id: root

    property string mode: "add"
    property int number: 1
    property string variant: "pending"
    property string quoteText: ""
    property string initialComment: ""
    property string errorText: ""
    property real anchorCenter: 0
    property real anchorTop: 0
    property real anchorBottom: 0

    signal saveRequested(string comment)
    signal cancelRequested()

    visible: false

    width: Math.min(380, (parent ? parent.width : 380) - Theme.space6 * 2)
    height: implicitHeight
    implicitHeight: cardColumn.implicitHeight + Theme.space7 * 2
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Qt.rgba(Theme.foreground.r, Theme.foreground.g, Theme.foreground.b, 0.12)
    x: root._clampedX()
    y: root._clampedY()

    onVisibleChanged: {
        if (!root.visible) return
        editor.text = root.initialComment
        Qt.callLater(function() { if (root.visible) editor.forceActiveFocus() })
    }

    function _clampedX() {
        const parentWidth = root.parent ? root.parent.width : root.width + Theme.space6 * 2
        return Math.max(Theme.space6, Math.min(parentWidth - root.width - Theme.space6,
            root.anchorCenter - root.width / 2))
    }
    function _clampedY() {
        const parentHeight = root.parent ? root.parent.height : root.height + Theme.space6 * 2
        const above = root.anchorTop - root.height - Theme.space4 >= Theme.space6
        const preferred = above ? root.anchorTop - root.height - Theme.space4
            : root.anchorBottom + Theme.space4
        return Math.max(Theme.space6, Math.min(parentHeight - root.height - Theme.space6, preferred))
    }
    function _handleKey(event) {
        if (event.key !== Qt.Key_Return && event.key !== Qt.Key_Enter) return
        if (event.modifiers & (Qt.ShiftModifier | Qt.AltModifier)) return
        if (editor.inputMethodComposing) return
        event.accepted = true
        root.saveRequested(editor.text.trim())
    }

    Accessible.role: Accessible.Grouping
    Accessible.name: root.mode === "edit" ? qsTr("编辑注释") : qsTr("添加注释 · 评论可选")

    // 卡面吞掉点击，避免穿透到全屏 dismiss catcher 误取消（输入框在其后、优先级更高）
    MouseArea {
        anchors.fill: parent
        acceptedButtons: Qt.LeftButton
        preventStealing: true
        onPressed: (mouse) => { mouse.accepted = true }
    }

    Column {
        id: cardColumn
        x: Theme.space7
        y: Theme.space7
        width: root.width - Theme.space7 * 2
        spacing: Theme.space5

        Row {
            width: parent.width
            height: 20
            spacing: Theme.space5

            AnnotationBadge {
                value: root.number
                variant: root.variant
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                width: parent.width - 16 - parent.spacing
                anchors.verticalCenter: parent.verticalCenter
                text: root.quoteText
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiSm
                textFormat: Text.PlainText
                elide: Text.ElideRight
                maximumLineCount: 1
                wrapMode: Text.NoWrap
            }
        }

        TextArea {
            id: editor
            objectName: "annotationEditorInput"
            width: parent.width
            height: Math.min(120, Math.max(64, contentHeight + 16))
            placeholderText: qsTr("添加评论…（Enter 保存，留空仅引用）")
            placeholderTextColor: Theme.faint
            color: Theme.foreground
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiBase
            wrapMode: TextEdit.Wrap
            selectByMouse: true
            topPadding: Theme.space4
            bottomPadding: Theme.space4
            leftPadding: Theme.space5
            rightPadding: Theme.space5
            background: Rectangle {
                radius: Theme.radiusSmall
                color: Theme.background
                border.width: 1
                border.color: editor.activeFocus ? Theme.primary : Theme.borderColor
            }
            Keys.onPressed: (event) => root._handleKey(event)
            Keys.onEscapePressed: root.cancelRequested()
            Accessible.role: Accessible.EditableText
            Accessible.name: root.mode === "edit" ? qsTr("编辑注释输入框") : qsTr("添加注释输入框")
        }

        Text {
            objectName: "annotationEditorError"
            width: parent.width
            visible: root.errorText !== ""
            text: root.errorText
            color: Theme.warn
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiSm
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
        }
    }
}
