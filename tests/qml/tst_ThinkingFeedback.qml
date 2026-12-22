// thinking 子树点击反馈审计（issues-1208 issue_3 / issues-1207 issue_6 返工）
// 的注入级回归：可实例化件的 hover/pressed 视觉响应（MarkdownCompat 等 C++
// 单例由 steer_qmltest_runner 注册）。
// 依赖 ThinkingLink/ThinkingPort/TsHighlighter/AnsiHighlighter/QuickMirror 的面
//（TranscriptView/ToolCard/Composer/AnsiOutput/CodeCard 等）由构建门禁 +
// qmllint + STEER_SELFTEST 承跑，清单见 docs/ui-feedback-audit.md §7。
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtTest
import Steer

Item {
    id: root

    width: 600
    height: 500

    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

    QuoteChip {
        id: chip
        width: 300
        quoteText: "q"
        comment: ""
        spansJson: "[]"
        index: 0
    }

    ThinkingCard {
        id: tc
        y: 120
        width: 300
        thoughts: "x"
        streaming: false
    }

    ThinkingCard {
        id: tcHtml
        y: 420
        width: 300
        thoughts: "思考标题\n\nA <path> B plain text.\n\n- bullet one\n- bullet two"
        streaming: true
    }

    SelectionMenu {
        id: sm
        y: 200
        info: null
    }

    FindBar {
        id: fb
        y: 260
        width: 400
    }

    QuoteComposer {
        id: qc
        y: 320
        width: 400
    }

    TestCase {
        name: "ThinkingFeedback"
        when: windowShown

        function test_quote_chip_remove_hover_press() {
            const x = root.findAll(chip, function(o) { return o.name === "close" })[0]
            verify(x !== null && x !== undefined)
            compare(x.tint, Theme.faint)
            mouseMove(x, x.width / 2, x.height / 2)
            compare(x.tint, Theme.destructive)
            mousePress(x, x.width / 2, x.height / 2)
            compare(x.opacity, 0.6)
            mouseRelease(x, x.width / 2, x.height / 2)
            compare(x.opacity, 1)
            mouseMove(x, -10, -10)
        }

        function test_thinking_card_toggle_hover_press() {
            const head = root.findAll(tc, function(o) { return o instanceof Row })[0]
            const ma = root.findAll(tc, function(o) { return o instanceof MouseArea })[0]
            verify(head !== null && head !== undefined)
            verify(ma !== null && ma !== undefined)
            compare(head.opacity, 1)
            mousePress(ma, ma.width / 2, ma.height / 2)
            compare(head.opacity, 0.7)
            mouseRelease(ma, ma.width / 2, ma.height / 2)
            compare(head.opacity, 1)
        }

        function test_selection_menu_hover_press() {
            compare(sm.color, Theme.popover)
            mouseMove(sm, sm.width / 2, sm.height / 2)
            compare(sm.color, Theme.hover)
            mousePress(sm, sm.width / 2, sm.height / 2)
            compare(sm.opacity, 0.8)
            mouseRelease(sm, sm.width / 2, sm.height / 2)
            compare(sm.opacity, 1)
            mouseMove(sm, -10, -10)
        }

        function test_thinking_card_escapes_html_tags() {
            const bodies = root.findAll(tcHtml, function(o) {
                return o instanceof Text
                    && (o.textFormat === Text.RichText || o.textFormat === Text.PlainText)
            })
            const joined = bodies.map(function(o) { return o.text }).join("\n")
            verify(joined.indexOf("A &lt;path&gt; B plain text.") >= 0)
            verify(joined.indexOf("A <path>") < 0)
            verify(joined.indexOf("bullet one") >= 0)
            verify(joined.indexOf("bullet two") >= 0)
        }

        function test_thinking_card_body_starts_after_title_block() {
            const body = findChild(tcHtml, "thinkingBody")
            verify(body !== null)
            compare(body.startIndex, 1)
            verify(tcHtml.firstLine === "思考标题")
        }

        function test_thinking_card_keyboard_toggle() {
            tc.userToggled = false
            tc.open = false
            tc.forceActiveFocus()
            tryVerify(function() { return tc.activeFocus }, 500)
            keyClick(Qt.Key_Return)
            compare(tc.open, true)
            compare(tc.userToggled, true)
            keyClick(Qt.Key_Space)
            compare(tc.open, false)
        }

        function test_findbar_close_press() {
            const x = root.findAll(fb, function(o) { return o.name === "close" })[0]
            verify(x !== null && x !== undefined)
            compare(x.opacity, 1)
            mousePress(x, x.width / 2, x.height / 2)
            compare(x.opacity, 0.6)
            mouseRelease(x, x.width / 2, x.height / 2)
            compare(x.opacity, 1)
        }

        function test_quote_composer_send_hover_press() {
            // 加一条引用使发送钮可用（count>0）
            qc.addQuote({ text: "q", anchors: [] })
            const send = root.findAll(qc, function(o) { return o.text === "发送" })[0]
            verify(send !== null && send !== undefined)
            compare(send.opacity, 1)
            mouseMove(send, send.width / 2, send.height / 2)
            compare(send.opacity, 0.9)
            mousePress(send, send.width / 2, send.height / 2)
            compare(send.opacity, 0.8)
            mouseRelease(send, send.width / 2, send.height / 2)
            mouseMove(send, -10, -10)
        }
    }
}
