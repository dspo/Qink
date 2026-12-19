pragma ComponentBehavior: Bound
import QtQuick
import Steer
import QuickMirror.Editor

// inline completion ghost：跟随光标矩形显示建议文本，Tab/点击接受。
Item {
    id: root

    required property QuickIdeaController controller
    required property EditorView editor
    readonly property EditorAssistController assist: controller.assist

    visible: assist.inlineCompletionVisible
    z: 84
    x: Math.min(editor.width - width - 4, editor.cursorRectangle.x + 1)
    y: editor.cursorRectangle.y
    width: ghostLabel.implicitWidth
    height: Math.max(editor.cursorRectangle.height, 16)

    Text {
        id: ghostLabel
        anchors.verticalCenter: parent.verticalCenter
        text: root.assist.inlineCompletionText
        color: Theme.faint
        font.family: root.editor.fontFamily
        font.pixelSize: root.editor.fontSize
    }

    MouseArea {
        anchors.fill: parent
        onClicked: root.controller.acceptInlineCompletion()
    }
}
