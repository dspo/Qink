// CodeCard 回归：代码块正文/行号/语言标签统一 uiSm 12（不含行内代码）、
// 1px 边框 + 8 圆角无底纹、行号 gutter、最多 10 行可视 + 上下滚动、无 +16 底部空白。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 480
    height: 600

    SelectionController {
        id: selection
    }

    Component {
        id: cardComp

        CodeCard {
            width: 440
        }
    }

    TestCase {
        name: "CodeCardLayout"
        when: windowShown

        function cleanup() {
            Theme.dark = false
        }

        function test_chrome_and_font_size() {
            const card = cardComp.createObject(root, { code: "const a = 1;", lang: "js" })
            verify(card !== null)
            compare(card.radius, Theme.radiusControl, "radius 8")
            compare(card.border.width, 1, "1px border")
            verify(Qt.colorEqual(card.border.color, Theme.line), "border Theme.line")
            verify(Qt.colorEqual(card.color, "transparent"), "无底纹")
            const label = findChild(card, "codeLangLabel")
            const edit = findChild(card, "codeSegmentEdit")
            const gutter = findChild(card, "codeGutterLabels")
            verify(label !== null && edit !== null && gutter !== null)
            compare(label.font.pixelSize, Theme.uiSm, "语言标签 12")
            compare(edit.pixelSize, Theme.uiSm, "代码正文 12")
            compare(gutter.font.pixelSize, Theme.uiSm, "行号 12")
            card.destroy()
        }

        function test_gutter_and_ten_line_cap() {
            const lines = []
            for (let i = 1; i <= 15; i++) lines.push("line " + i)
            const card = cardComp.createObject(root, { code: lines.join("\n"), lang: "js" })
            verify(card !== null)
            compare(card.lineCount, 15)
            const gutter = findChild(card, "codeGutterLabels")
            const flick = findChild(card, "codeBodyFlick")
            verify(gutter !== null && flick !== null)
            const rows = gutter.text.split("\n")
            compare(rows.length, 15, "15 个行号")
            compare(rows[0], "1")
            compare(rows[14], "15")
            compare(flick.height, 10 * card.rowHeight, "视口恰 10 行")
            verify(flick.contentHeight > flick.height, "超出可上下滚动")
            compare(flick.interactive, true)
            compare(card.implicitHeight, 28 + 12 + flick.height, "上下 6 内衬、无 +16 底部空白")
            flick.contentY = 32
            tryCompare(gutter, "y", -32, 1000, "gutter 随 contentY 同步")
            card.destroy()
        }

        function test_streaming_plain_segments_use_code_line_box() {
            const card = cardComp.createObject(root, {
                code: "const a = 1;\nconst b = 2;\n",
                lang: "js",
                streaming: true
            })
            verify(card !== null)
            compare(card.lineCount, 2, "流式尾换行不计额外行")
            verify(card.segments[0].indexOf("<br/>") >= 0, "流式走实体化 <br/> 而非 <pre>")
            const flick = findChild(card, "codeBodyFlick")
            const gutter = findChild(card, "codeGutterLabels")
            verify(flick !== null && gutter !== null)
            compare(gutter.text, "1\n2")
            compare(flick.contentHeight, 2 * card.rowHeight, "流式行高与 gutter 对齐")
            card.destroy()
        }

        function test_theme_switch_recolors_segments() {
            Theme.dark = false
            const card = cardComp.createObject(root, { code: "const x = \"hi\";", lang: "js" })
            verify(card !== null)
            verify(card.segments[0].indexOf(Theme.codeString.toString()) >= 0, "浅色 string 色")
            Theme.dark = true
            tryVerify(function() {
                return card.segments[0].indexOf(Theme.codeString.toString()) >= 0
            }, 1000, "深色 string 色随 Theme 切换")
            Theme.dark = false
            wait(0)
            card.destroy()
        }

        function test_wheel_scrolls_inside_capped_block() {
            const lines = []
            for (let i = 1; i <= 20; i++) lines.push("line " + i)
            const card = cardComp.createObject(root, {
                code: lines.join("\n"),
                lang: "js",
                controller: selection
            })
            verify(card !== null)
            const flick = findChild(card, "codeBodyFlick")
            verify(flick !== null)
            const before = flick.contentY
            mouseWheel(flick, 80, 80, 0, -120)
            tryVerify(function() { return flick.contentY > before }, 1000, "滚轮可上下滚动")
            card.destroy()
        }

        function test_gutter_wheel_scrolls_capped_block() {
            const lines = []
            for (let i = 1; i <= 20; i++) lines.push("line " + i)
            const card = cardComp.createObject(root, { code: lines.join("\n"), lang: "js" })
            verify(card !== null)
            const gutter = findChild(card, "codeGutter")
            const flick = findChild(card, "codeBodyFlick")
            verify(gutter !== null && flick !== null)
            const before = flick.contentY
            mouseWheel(gutter, 8, 40, 0, -120)
            tryVerify(function() { return flick.contentY > before }, 1000, "gutter 滚轮滚动正文")
            card.destroy()
        }

        function test_multisegment_gutter_alignment() {
            const lines = []
            for (let i = 1; i <= 125; i++) lines.push("line " + i)
            const card = cardComp.createObject(root, { code: lines.join("\n"), lang: "js" })
            verify(card !== null)
            compare(card.segments.length, 2, "125 行按 120 行分两段")
            const gutter = findChild(card, "codeGutterLabels")
            const flick = findChild(card, "codeBodyFlick")
            verify(gutter !== null && flick !== null)
            compare(gutter.text.split("\n").length, 125, "gutter 125 行")
            compare(flick.contentHeight, 125 * card.rowHeight, "非尾段尾 <br/> 不占空行")
            card.wrap = true
            tryCompare(flick, "contentHeight", 125 * card.rowHeight, 1000,
                "wrap 模式同样 125 行对齐")
            card.destroy()
        }

        function test_multisegment_span_tail_gutter_alignment() {
            const lines = ["/*"]
            for (let i = 2; i <= 123; i++) lines.push("line " + i)
            lines.push("*/")
            const card = cardComp.createObject(root, { code: lines.join("\n"), lang: "js" })
            verify(card !== null)
            compare(card.lineCount, 124)
            compare(card.segments.length, 2, "124 行分两段")
            verify(card.segments[0].endsWith("<br/></span>"), "第 120 行换行落在注释 span 内")
            const gutter = findChild(card, "codeGutterLabels")
            const flick = findChild(card, "codeBodyFlick")
            verify(gutter !== null && flick !== null)
            compare(gutter.text.split("\n").length, 124)
            compare(flick.contentHeight, 124 * card.rowHeight, "跨段 span 尾 <br/> 不占空行")
            card.destroy()
        }

        function test_trailing_newline_and_wrapped_gutter() {
            const longLine = "very long line that wraps several times inside narrow width"
            const card = cardComp.createObject(root, {
                code: "one\n\n" + longLine + "\n",
                lang: "js",
                width: 180,
                wrap: true
            })
            verify(card !== null)
            compare(card.lineCount, 3, "尾换行不产生额外行")
            const gutter = findChild(card, "codeGutterLabels")
            const flick = findChild(card, "codeBodyFlick")
            verify(gutter !== null && flick !== null)
            tryVerify(function() { return gutter.text.split("\n").length > 3 }, 1000,
                "折行用空行占位")
            const rows = gutter.text.split("\n")
            verify(rows.length > 3, "折行用空行占位")
            compare(rows[0], "1")
            compare(rows[1], "2")
            compare(rows[2], "3")
            compare(rows[3], "")
            tryCompare(flick, "contentHeight", Math.ceil(rows.length * card.rowHeight),
                1000, "gutter 行数与正文折行高度一致")
            card.destroy()
        }
    }
}
