pragma ComponentBehavior: Bound

import QtQuick
import Steer
import "vendor/katex-qml.js" as KatexLib
import "mathml-parse.js" as MathML

// mathLoader.item 的类型由 Component 决定，qmllint 无法推断。
// qmllint disable missing-property

// 原生数学公式：KaTeX(JS, MIT) -> MathML -> 递归 QML 布局（P2 泳道，来源
// pr_qml_ui_lab lab/math 16 用例验收版生产化移植）。不依赖 WebEngine；
// 解析/渲染失败时降级为原始 TeX 文本 + 徽标。KaTeX 字体 11 字面 OFL-1.1
//（TTF name 表实证）随包分发，许可见 fonts/README.md 与 fonts/OFL.txt。
Item {
    id: block

    property string tex: ""
    property bool displayMode: true
    property real fontSize: 16
    property bool dark: true
    property bool streaming: false

    readonly property color foregroundColor: dark ? "#e8e8ea" : "#000000"
    readonly property color mutedColor: dark ? "#a0a0a8" : "#66666b"
    readonly property color borderColor: dark ? "#2d2d33" : "#dedee3"
    readonly property color badgeColor: dark ? "#ff6170" : "#d93848"
    readonly property color badgeBackground: dark ? "#26ff6170" : "#1fd93848"
    readonly property real padding: fontSize * 0.25

    readonly property var parsedTree: {
        if (tex.length === 0)
            return null
        try {
            const html = KatexLib.katex.renderToString(tex, {
                output: "mathml",
                throwOnError: true,
                displayMode: displayMode,
                strict: "ignore"
            })
            return MathML.parseMathML(html)
        } catch (error) {
            if (!streaming)
                console.log("MathBlock: KaTeX failed for \"" + tex + "\": " + error)
            return null
        }
    }

    // 字体必须在 MathNode 创建前就绪：Text 的字体度量在 FontLoader 完成前是
    // 回退字体的值，之后虽会更新，但位置绑定不会自动重算。
    readonly property var mathFonts: [fontMain, fontMainBold, fontMainBoldItalic, fontMath,
        fontMathBoldItalic, fontAms, fontSize1, fontSize2, fontSize3, fontSize4]
    readonly property bool fontsReady: mathFonts.every(loader => loader.status === FontLoader.Ready)
    readonly property bool fontsFailed: mathFonts.some(loader => loader.status === FontLoader.Error)
    readonly property bool renderReady: parsedTree !== null && fontsReady
    // 流式期间 TeX 尚不完整：占位而非错误徽标（remend 语义的简化版）。
    readonly property bool generating: streaming && parsedTree === null && tex.length > 0
    readonly property real contentW: renderReady && mathLoader.item ? mathLoader.item.implicitWidth
        : generating ? genText.implicitWidth : fallbackRow.implicitWidth
    readonly property real contentH: renderReady && mathLoader.item ? mathLoader.item.implicitHeight
        : generating ? genText.implicitHeight : fallbackRow.implicitHeight

    implicitWidth: contentW + padding * 2
    implicitHeight: contentH + padding * 2

    Accessible.role: Accessible.StaticText
    Accessible.name: tex

    FontLoader { id: fontMain; source: "fonts/KaTeX_Main-Regular.ttf" }
    FontLoader { id: fontMainBold; source: "fonts/KaTeX_Main-Bold.ttf" }
    FontLoader { id: fontMainBoldItalic; source: "fonts/KaTeX_Main-BoldItalic.ttf" }
    FontLoader { id: fontMath; source: "fonts/KaTeX_Math-Italic.ttf" }
    FontLoader { id: fontMathBoldItalic; source: "fonts/KaTeX_Math-BoldItalic.ttf" }
    FontLoader { id: fontAms; source: "fonts/KaTeX_AMS-Regular.ttf" }
    FontLoader { id: fontSize1; source: "fonts/KaTeX_Size1-Regular.ttf" }
    FontLoader { id: fontSize2; source: "fonts/KaTeX_Size2-Regular.ttf" }
    FontLoader { id: fontSize3; source: "fonts/KaTeX_Size3-Regular.ttf" }
    FontLoader { id: fontSize4; source: "fonts/KaTeX_Size4-Regular.ttf" }

    Loader {
        id: mathLoader
        active: block.renderReady
        x: block.padding
        y: block.padding
        sourceComponent: Component {
            MathNode {
                node: block.parsedTree
                fontSize: block.fontSize
                displayMode: block.displayMode
                color: block.foregroundColor
                dark: block.dark
            }
        }
    }

    Text {
        id: genText
        visible: block.generating
        x: block.padding
        y: block.padding
        text: qsTr("公式生成中…")
        color: block.mutedColor
        font.pixelSize: block.fontSize * 0.9
        font.italic: true
    }

    Row {
        id: fallbackRow
        visible: (block.parsedTree === null || block.fontsFailed) && !block.generating
        x: block.padding
        y: block.padding
        spacing: 8

        Text {
            text: block.tex.length > 0 ? block.tex : "(empty TeX)"
            color: block.mutedColor
            font.family: Theme.monoFont
            font.pixelSize: block.fontSize * 0.9
        }

        Rectangle {
            width: badgeText.implicitWidth + 12
            height: badgeText.implicitHeight + 4
            radius: 4
            color: block.badgeBackground
            border.width: 1
            border.color: block.badgeColor
            y: (fallbackRow.height - height) / 2

            Text {
                id: badgeText
                anchors.centerIn: parent
                text: "TeX 渲染失败"
                color: block.badgeColor
                font.pixelSize: block.fontSize * 0.7
            }
        }
    }
}