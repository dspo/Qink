// InlineTextPrompt（单行文本内联弹层：重命名 / 编辑重发共用）qmltest：
//   1) openWith 设标题、预填文本、全选、焦点落输入框；
//   2) 非空文本确认（confirmText / Enter 键）上抛 confirmed(text)（trim 后）并关闭，
//      关闭后清框；
//   3) 空文本 / 纯空白不确认（不上抛、不关）；
//   4) Esc 关闭不上抛 confirmed。
// 本件不接 conversation（确认落点归 sheet），无需回放会话。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 600
    height: 400

    InlineTextPrompt {
        id: prompt

        x: 100
        y: 100
    }

    // 缺省值探针：全新实例（openWith 写入的标题 / 预填不随关闭复位，缺省值只能在
    // 未开过弹的实例上断言）
    Component {
        id: freshPromptComp

        InlineTextPrompt { }
    }

    SignalSpy { id: confirmSpy; target: prompt; signalName: "confirmed" }

    TestCase {
        name: "InlineTextPrompt"
        when: windowShown

        function init() {
            prompt.close()
            confirmSpy.clear()
        }

        function cleanup() {
            prompt.close()
        }

        function promptField() {
            return findChild(prompt, "renamePromptField")
        }

        function test_default_title_is_rename() {
            const fresh = freshPromptComp.createObject(root)
            verify(fresh !== null, "Component exists")
            compare(fresh.promptTitle, "重命名会话", "缺省标题为重命名")
            compare(fresh.initialText, "", "缺省无预填")
            verify(!fresh.visible, "缺省未开弹")
            fresh.destroy()
        }

        function test_openWith_prefills_selects_and_focuses() {
            prompt.openWith("重命名会话", "旧标题")
            tryVerify(function() { return prompt.visible }, 2000, "弹层打开")
            compare(prompt.promptTitle, "重命名会话", "标题经 openWith 写入")
            compare(prompt.initialText, "旧标题", "预填文本回显")
            const field = promptField()
            verify(field !== null, "Object exists")
            compare(field.text, "旧标题", "输入框预填")
            compare(field.selectedText, "旧标题", "预填整词全选")
            compare(field.selectionStart, 0, "选区起点")
            compare(field.selectionEnd, field.length, "选区终点")
            verify(field.activeFocus, "焦点落输入框")
            // 换标题重开：标题随之更新
            prompt.close()
            tryVerify(function() { return !prompt.visible }, 2000)
            prompt.openWith("编辑并重新发送", "原文")
            tryVerify(function() { return prompt.visible }, 2000)
            compare(prompt.promptTitle, "编辑并重新发送", "标题随重开更新")
            compare(promptField().text, "原文", "预填随重开更新")
        }

        function test_confirmText_emits_trimmed_text_and_closes() {
            prompt.openWith("重命名会话", "旧标题")
            tryVerify(function() { return prompt.visible }, 2000)
            const field = promptField()
            verify(field !== null, "Object exists")
            field.text = "  新标题  "
            prompt.confirmText()
            compare(confirmSpy.count, 1, "确认上抛 confirmed")
            compare(confirmSpy.signalArguments[0][0], "新标题", "载荷为 trim 后文本")
            tryVerify(function() { return !prompt.visible }, 2000, "确认即关闭")
            compare(field.text, "", "关闭后清框")
        }

        function test_enter_key_confirms() {
            prompt.openWith("编辑并重新发送", "原文")
            tryVerify(function() { return prompt.visible }, 2000)
            const field = promptField()
            verify(field !== null, "Object exists")
            verify(field.activeFocus, "焦点在输入框（Enter 走 accepted）")
            field.text = "改写后的输入"
            keyClick(Qt.Key_Return)
            compare(confirmSpy.count, 1, "Enter 确认上抛")
            compare(confirmSpy.signalArguments[0][0], "改写后的输入")
            tryVerify(function() { return !prompt.visible }, 2000, "Enter 确认即关闭")
        }

        function test_empty_text_does_not_confirm() {
            prompt.openWith("重命名会话", "")
            tryVerify(function() { return prompt.visible }, 2000)
            const field = promptField()
            verify(field !== null, "Object exists")
            prompt.confirmText()
            compare(confirmSpy.count, 0, "空文本不上抛")
            verify(prompt.visible, "空文本不关弹层")
            verify(field.activeFocus, "拦下后焦点仍留输入框（可继续键入）")
            // 纯空白同样视作空
            field.text = "    "
            prompt.confirmText()
            compare(confirmSpy.count, 0, "纯空白不上抛")
            verify(prompt.visible, "纯空白不关弹层")
            // 键入后可发
            field.text = "新"
            prompt.confirmText()
            compare(confirmSpy.count, 1, "键入后确认照发")
            compare(confirmSpy.signalArguments[0][0], "新")
        }

        function test_escape_closes_without_confirm() {
            prompt.openWith("重命名会话", "旧标题")
            tryVerify(function() { return prompt.visible }, 2000)
            const field = promptField()
            verify(field !== null, "Object exists")
            field.text = "改了一半"
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !prompt.visible }, 2000, "Esc 关闭")
            compare(confirmSpy.count, 0, "Esc 不上抛 confirmed")
            compare(field.text, "", "关闭后清框（纯取消不回滚不提示）")
        }

        // 关闭后重开：预填重新全选（不残留上次光标 / 选区）
        function test_reopen_selects_again() {
            prompt.openWith("重命名会话", "甲")
            tryVerify(function() { return prompt.visible }, 2000)
            const field = promptField()
            verify(field !== null, "Object exists")
            field.cursorPosition = field.length
            prompt.close()
            tryVerify(function() { return !prompt.visible }, 2000)
            prompt.openWith("重命名会话", "乙")
            tryVerify(function() { return prompt.visible }, 2000)
            compare(field.text, "乙")
            compare(field.selectedText, "乙", "重开再次整词全选")
            verify(field.activeFocus, "重开焦点回输入框")
        }
    }
}
