pragma ComponentBehavior: Bound
import QtQuick
// TsShots 是 ts_shots_main.cpp qmlRegisterSingletonInstance 运行期注册的
// C++ 模块（无 qmldir/qmltypes），qmllint 静态不可解析（局部豁免）
// qmllint disable import
import TsShots
import "../../Steer/thinking/Highlight.js" as Highlight

// 高亮对照视图：左列 tree-sitter（TsHighlighter）、右列词法器（Highlight.js
// 词法器回退路径），同码深/浅对照。调色板为 Theme 语义 token 的镜像值
//（色相单一事实源在 Theme.qml；台架脱离 shell 独跑故取镜像），两引擎共用
// 同一 tokens，保证对照只差解析器。
Rectangle {
    id: root

    property bool light: false

    readonly property var tokens: root.light ? ({
        keyword: "#6d5ae0", string: "#1a8f5f", comment: "#8b8b91",
        function: "#3d63d1", number: "#b26a00", type: "#b35a00",
        operator: "#0077aa", property: "#c2410c", constant: "#b45309",
        variable: "#202024", punctuation: "#66666b", escape: "#a0522d",
        preproc: "#b91c1c", key: "#0369a1", builtin: "#b26a00",
        regex: "#0f766e", label: "#3d63d1"
    }) : ({
        keyword: "#8b7cf6", string: "#45d49a", comment: "#6f6f78",
        function: "#7ea8ff", number: "#ffb547", type: "#e0af68",
        operator: "#89ddff", property: "#f78c6c", constant: "#ff9e64",
        variable: "#cfcfd4", punctuation: "#9a9aa1", escape: "#ffd580",
        preproc: "#ff7b72", key: "#7ecbff", builtin: "#ffb547",
        regex: "#95e6cb", label: "#7ea8ff"
    })
    readonly property var lexPalette: ({
        keyword: root.light ? "#6d5ae0" : "#8b7cf6",
        string: root.light ? "#1a8f5f" : "#45d49a",
        number: root.light ? "#b26a00" : "#ffb547",
        comment: root.light ? "#8b8b91" : "#6f6f78",
        func: root.light ? "#3d63d1" : "#7ea8ff"
    })
    readonly property string codeBg: root.light ? "#f7f7f9" : "#101013"
    readonly property string codeFg: root.light ? "#41424a" : "#d9dde3"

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
