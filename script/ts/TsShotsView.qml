pragma ComponentBehavior: Bound
import QtQuick
// TsShots 是 ts_shots_main.cpp qmlRegisterSingletonInstance 运行期注册的
// C++ 模块（无 qmldir/qmltypes），qmllint 静态不可解析（局部豁免）
// qmllint disable import
import TsShots

// 高亮对照视图：左列 tree-sitter（TsHighlighter）、右列词法器（Highlight
// 词法器回退路径），同码深/浅对照。调色板为 Theme.code*（GitHub Light/Dark）
// 语义 token 的镜像值（色相单一事实源在 Theme.qml；台架脱离 shell 独跑故取镜像），
// 两引擎共用同一 tokens，保证对照只差解析器。
Rectangle {
    id: root

    property bool light: false

    readonly property var tokens: root.light ? ({
        keyword: "#d73a49", string: "#032f62", comment: "#6a737d",
        function: "#6f42c1", number: "#005cc5", type: "#6f42c1",
        operator: "#d73a49", property: "#1a1a1a", constant: "#005cc5",
        variable: "#1a1a1a", punctuation: "#1a1a1a", escape: "#005cc5",
        preproc: "#d73a49", key: "#005cc5", builtin: "#005cc5",
        regex: "#032f62", label: "#6f42c1"
    }) : ({
        keyword: "#f97583", string: "#9ecbff", comment: "#8b949e",
        function: "#b392f0", number: "#79b8ff", type: "#b392f0",
        operator: "#f97583", property: "#eeeeee", constant: "#79b8ff",
        variable: "#eeeeee", punctuation: "#eeeeee", escape: "#79b8ff",
        preproc: "#f97583", key: "#79b8ff", builtin: "#79b8ff",
        regex: "#dbedff", label: "#b392f0"
    })
    readonly property var lexPalette: ({
        keyword: root.light ? "#d73a49" : "#f97583",
        string: root.light ? "#032f62" : "#9ecbff",
        number: root.light ? "#005cc5" : "#79b8ff",
        comment: root.light ? "#6a737d" : "#8b949e",
        func: root.light ? "#6f42c1" : "#b392f0"
    })
    readonly property string codeBg: root.light ? "#ffffff" : "#131316"
    readonly property string codeFg: root.light ? "#1a1a1a" : "#eeeeee"

    readonly property string jsSample: [
        "// 你好，tree-sitter：谓词求值与中文注释偏移映射",
        "import { parse } from \"./lib/parser.js\";",
        "export const MAX_RETRIES = 3;",
        "export function createAgent(options) {",
        "  const queue = [];",
        "  let retries = 0;",
        "  async function run(task) {",
        "    while (retries < MAX_RETRIES) {",
        "      try {",
        "        const result = await parse(task, { timeout: 1_000 });",
        "        return result.map((row) => row.value * 2);",
        "      } catch (err) {",
        "        retries += 1;",
        "        if (err.code === \"EAGAIN\") continue;",
        "        throw new Error(`failed: ${err.message}`);",
        "      }",
        "    }",
        "    return null;",
        "  }",
        "  return { run, queue };",
        "}",
        "",
        "# pseudo（非 JSON，测 error 容错不崩）",
        "{\"keep\": true, \"n\": 4.5, \"s\": \"x&y\"}"
    ].join("\n")

    readonly property string pySample: [
        "# Python：缩进/装饰器/中文标识符",
        "from dataclasses import dataclass, field",
        "",
        "@dataclass",
        "class Agent:",
        "    name: str = \"steer\"",
        "    retries: int = 3",
        "    tags: list = field(default_factory=list)",
        "",
        "    def run(self, task: str) -> bool:",
        "        for attempt in range(self.retries):",
        "            try:",
        "                return self._execute(task)",
        "            except TimeoutError:",
        "                continue",
        "        return False",
    ].join("\n")

    width: 880
    height: 1180
    color: root.light ? "#ffffff" : "#131316"

    Column {
        anchors.fill: parent
        anchors.margins: 12
        spacing: 8

        Row {
            spacing: 8

            ComparePanel {
                title: "tree-sitter · javascript"
                codeBg: root.codeBg
                // qmllint disable unqualified
                html: TsHighlighter.highlight(root.jsSample, "javascript", !root.light, root.tokens)
            }
            ComparePanel {
                title: "词法器 · javascript"
                codeBg: root.codeBg
                html: Highlight.highlight(root.jsSample, "js", root.lexPalette, root.light ? "light" : "dark")
            }
        }

        Row {
            spacing: 8

            ComparePanel {
                title: "tree-sitter · python"
                codeBg: root.codeBg
                // qmllint disable unqualified
                html: TsHighlighter.highlight(root.pySample, "python", !root.light, root.tokens)
            }
            ComparePanel {
                title: "词法器 · python"
                codeBg: root.codeBg
                html: Highlight.highlight(root.pySample, "python", root.lexPalette, root.light ? "light" : "dark")
            }
        }
    }

    component ComparePanel: Column {
        id: panel
        property string title
        property string codeBg
        property string html

        spacing: 4

        Text {
            text: panel.title
            color: root.light ? "#66666b" : "#a0a0a8"
            font.pixelSize: 12
        }
        Rectangle {
            width: 420
            height: panelText.implicitHeight + 16
            radius: 8
            color: panel.codeBg
            border.width: 1
            border.color: root.light ? "#dedee3" : "#2d2d33"

            Text {
                id: panelText
                x: 8
                y: 8
                width: parent.width - 16
                text: panel.html
                textFormat: Text.RichText
                color: root.codeFg
                font.family: "Menlo"
                font.pixelSize: 12
                lineHeight: 1.4
                lineHeightMode: Text.ProportionalHeight
            }
        }
    }
}
