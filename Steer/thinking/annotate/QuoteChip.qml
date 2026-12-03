pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 一条引用 chip：冻结的引用摘要 + 可编辑批注 + 删除。
// 引用文本在创建时固化（SelectionController 的 info.text 快照），
// 流式/滚动/复用不会回写这里——锚定稳定的承重面。
Rectangle {
    id: chip

    required property string quoteText
    required property string comment
    required property int index

    property bool startEditing: false

    signal commentEdited(string value)
    signal removeRequested()

    implicitHeight: body.implicitHeight + 20
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: editor.activeFocus ? Theme.primary : Theme.borderColor

    onStartEditingChanged: {
        if (startEditing)
            editor.forceActiveFocus()
    }

    Column {
        id: body
        x: 12
        y: 10
        width: chip.width - 24
        spacing: 6

        Row {
            width: parent.width
            spacing: 6

            Text {
                text: "❝"
                color: Theme.primary
                font.pixelSize: 12
                anchors.top: parent.top
                anchors.topMargin: 1
            }
            Text {
                width: parent.width - 40
                text: chip.quoteText
                color: Theme.foreground
                font.pixelSize: 12
                wrapMode: Text.Wrap
                maximumLineCount: 3
                elide: Text.ElideRight
                lineHeight: 1.4
                lineHeightMode: Text.ProportionalHeight
            }
        }

        TextArea {
            id: editor
            width: parent.width
            height: Math.min(72, Math.max(30, contentHeight + 12))
            text: chip.comment
            placeholderText: qsTr("写批注（可留空，随引用一起发送）")
            placeholderTextColor: Theme.faint
            color: Theme.foreground
            font.pixelSize: 12
            wrapMode: TextEdit.Wrap
            selectByMouse: true
            topPadding: 6
            bottomPadding: 6
            leftPadding: 8
            rightPadding: 8
            background: Rectangle {
                radius: 6
                color: Theme.card
                border.width: 1
                border.color: editor.activeFocus ? Theme.primary : Theme.borderColor
            }
            onTextChanged: {
                if (text !== chip.comment)
                    chip.commentEdited(text)
            }

            Accessible.role: Accessible.EditableText
            Accessible.name: qsTr("引用批注输入框")
        }
    }

    Text {
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.margins: 6
        text: "×"
        color: Theme.faint
        font.pixelSize: 14

        MouseArea {
            anchors.fill: parent
            anchors.margins: -4
            cursorShape: Qt.PointingHandCursor
            onClicked: chip.removeRequested()
        }

        Accessible.role: Accessible.Button
        Accessible.name: qsTr("删除引用")
    }
}
