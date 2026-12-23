// thinking 子树点击反馈审计（issues-1208 issue_3 / issues-1207 issue_6 返工）
// 的注入级回归：可实例化件的 hover/pressed 视觉响应（C++ 单例由
// steer_qmltest_runner 注册）。思考块开合 / hover / 字面 HTML 的生产路径
//（TranscriptView thinkingHead + StreamHostBlock）见 tst_TranscriptView.qml。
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
