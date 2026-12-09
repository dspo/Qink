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
    id: root

    property string tex: ""
    property bool displayMode: true
    property real fontSize: 16
    property bool dark: true
    property bool streaming: false

    readonly property color foregroundColor: Theme.foreground
    readonly property color mutedColor: Theme.mutedForeground
    readonly property color borderColor: Theme.borderColor
    readonly property color badgeColor: Theme.destructive
    readonly property color badgeBackground: Qt.alpha(Theme.destructive, dark ? 0.15 : 0.12)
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
    // 字体装载空窗（I-609）：解析已成而 KaTeX 字体未落定——genText 占位
    //（复用流式占位件），不再白板等待；Error 集合走降级不在此列
    readonly property bool fontsWaiting: parsedTree !== null && !fontsReady && !fontsFailed
    readonly property bool placeholderMode: generating || fontsWaiting
    readonly property real contentW: renderReady && mathLoader.item ? mathLoader.item.implicitWidth
        : placeholderMode ? genText.implicitWidth : fallbackRow.implicitWidth
    readonly property real contentH: renderReady && mathLoader.item ? mathLoader.item.implicitHeight
        : placeholderMode ? genText.implicitHeight : fallbackRow.implicitHeight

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
        active: root.renderReady
        x: root.padding
        y: root.padding
        sourceComponent: Component {
            MathNode {
                node: root.parsedTree
                fontSize: root.fontSize
                displayMode: root.displayMode
                color: root.foregroundColor
            }
        }
    }

    Text {
        id: genText
        visible: root.placeholderMode
        x: root.padding
        y: root.padding
        text: root.generating ? qsTr("公式生成中…") : qsTr("公式字体装载中…")
        color: root.mutedColor
        font.pixelSize: root.fontSize * 0.9
        font.italic: true
    }

    Row {
        id: fallbackRow
        visible: (root.parsedTree === null || root.fontsFailed) && !root.generating
        x: root.padding
        y: root.padding
        spacing: Theme.space4

        Text {
            text: root.tex.length > 0 ? root.tex : "(empty TeX)"
            color: root.mutedColor
            font.family: Theme.monoFont
            font.pixelSize: root.fontSize * 0.9
        }

        Rectangle {
            width: badgeText.implicitWidth + 12
            height: badgeText.implicitHeight + 4
            radius: Theme.radiusSmall
            color: root.badgeBackground
            border.width: 1
            border.color: root.badgeColor
            y: (fallbackRow.height - height) / 2

            Text {
                id: badgeText
                anchors.centerIn: parent
                text: "TeX 渲染失败"
                color: root.badgeColor
                font.pixelSize: root.fontSize * 0.7
            }
        }
    }
}