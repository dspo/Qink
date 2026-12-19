pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 紧凑单行输入框（QuickIdea 弹出面板/表单共用）：别名 text 两向同步，
// 用户编辑发 edited(text)，回车发 accepted()，Esc 发 escapePressed()。
Rectangle {
    id: root

    // text 是声明式外部值：调用方保持 `text: model.xxx` 绑定；用户输入只发 edited，
    // 由外部模型回写属性再经 onTextChanged 同步到 TextInput，避免首次键入打断绑定。
    property string text: ""
    readonly property string currentText: input.text
    property alias inputItem: input
    property string placeholderText: ""
    property bool monospace: true
    property bool invalid: false

    signal edited(string text)
    signal accepted()
    signal escapePressed()
    signal focusGained()

    onTextChanged: {
        if (input.text !== root.text) input.text = root.text
    }
    Component.onCompleted: input.text = root.text

    implicitHeight: 26
    radius: Theme.radiusSmall
    color: Theme.background
    border.width: 1
    border.color: root.invalid ? Theme.destructive
        : (input.activeFocus ? Theme.primary : Theme.borderColor)

    Text {
        visible: input.text === ""
        anchors.left: parent.left
        anchors.leftMargin: Theme.space3
        anchors.right: parent.right
        anchors.rightMargin: Theme.space3
        anchors.verticalCenter: parent.verticalCenter
        text: root.placeholderText
        elide: Text.ElideRight
        font.family: root.monospace ? Theme.monoFont : ""
        font.pixelSize: Theme.uiXs
        color: Theme.faint
    }

    TextInput {
        id: input

        anchors.fill: parent
        anchors.leftMargin: Theme.space3
        anchors.rightMargin: Theme.space3
        verticalAlignment: TextInput.AlignVCenter
        clip: true
        color: Theme.foreground
        selectionColor: Theme.accent
        selectedTextColor: Theme.foreground
        font.family: root.monospace ? Theme.monoFont : ""
        font.pixelSize: Theme.uiXs
        selectByMouse: true
        onTextEdited: root.edited(text)
        onActiveFocusChanged: if (activeFocus) root.focusGained()
        onAccepted: root.accepted()
        Keys.onEscapePressed: root.escapePressed()

        Accessible.role: Accessible.EditableText
        Accessible.name: root.placeholderText
    }

    function focusInput() {
        input.forceActiveFocus()
        input.selectAll()
    }
}
