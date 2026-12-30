pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

// InlineTextPrompt —— 单行文本内联弹层（重命名 / 编辑重发共用）：TextField 预填，
// Enter 确认、Esc 取消。确认上抛 confirmed(text)；落点归 sheet（setTitle 或 editFrom，
// 本件不接 conversation）。纯取消即 close，不回滚不提示。标题 / 提示语 / 占位由
// 宿主经 openWith 的参数给。
//
// 定位归调用方（parent 锚 Composer，y 负向上浮——Composer 恒在 sheet 底部，
// 上方空间充裕）；底板复用 PopoverPlate（StyledMenu / Popover 同款表面）。
Popup {
    id: root

    // 弹层标题与预填文本（openWith 写入；只回显）
    property string promptTitle: qsTr("重命名会话")
    property string initialText: ""

    // 确认上抛（空文本不确认——与 sheet.rename 守卫同口径）
    signal confirmed(string text)

    implicitWidth: 340
    padding: Theme.space4
    closePolicy: Popup.CloseOnEscape
    modal: false
    focus: true

    background: PopoverPlate {
        open: root.visible
    }

    contentItem: ColumnLayout {
        spacing: Theme.space3

        Text {
            text: root.promptTitle
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightSemibold
            color: Theme.foreground
        }

        TextField {
            id: titleField
            objectName: "renamePromptField" // qmltest 探针

            Layout.fillWidth: true
            placeholderText: qsTr("会话标题")
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            Accessible.role: Accessible.EditableText
            Accessible.name: qsTr("会话标题")
            // Enter 确认（accepted 即 Return/Enter；空标题拦下不关，键入后可发）
            onAccepted: root.confirmText()
            background: Rectangle {
                color: Theme.inset
                radius: Theme.radiusControl
                border.color: titleField.activeFocus ? Theme.primary : Theme.borderColor
            }
        }

        Text {
            text: qsTr("Enter 确认 · Esc 取消")
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            color: Theme.faint
        }
    }

    function confirmText() {
        const value = titleField.text.trim()
        if (value === "")
            return
        root.confirmed(value)
        root.close()
    }

    // 锚定打开：设标题、预填文本、全选便于整词替换、焦点落输入框
    function openWith(title, text) {
        root.promptTitle = String(title)
        root.initialText = String(text)
        titleField.text = root.initialText
        root.open()
        titleField.selectAll()
        titleField.forceActiveFocus()
    }

    onClosed: {
        titleField.text = ""
    }
}
