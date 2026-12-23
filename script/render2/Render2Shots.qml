pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// render2 泳道验收页（bench-only 产物台架）：mermaid 混合分派
// （sequence/class/gantt 服务 SVG + flowchart Shapes 对照）、行内数学
// 机制 B（基线探针 / copy 重建证明 / 按需滑杆两档）。自存截图到
// build/shots/render2/（CWD 相对路径，从 worktree 根跑）。
Window {
    id: win

    readonly property string outDir: "build/shots/render2/"

    width: 1080
    height: 400
    visible: true
    color: Theme.background
    title: "render2 shots"

    Component.onCompleted: Theme.dark = true

    // ---- mermaid 混合分派页 ----
    Column {
        id: mermaidPage

        visible: false
        x: 0
        y: 0
        width: 1040
        spacing: 24

        Label { text: "① sequenceDiagram（服务 SVG）" }
        MermaidBlock {
            id: seqBlock
            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "sequenceDiagram\n  participant 用户\n  participant 服务器\n  用户->>服务器: 请求登录\n  服务器-->>用户: 返回令牌"
        }
        Label { text: "② classDiagram（服务 SVG）" }
        MermaidBlock {
            id: classBlock
            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "classDiagram\n  class 订单 {\n    +String id\n    +提交()\n  }\n  class 用户 {\n    +String 名称\n  }\n  用户 --> 订单 : 创建"
        }
        Label { text: "③ gantt（服务 SVG）" }
        MermaidBlock {
            id: ganttBlock
            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "gantt\n  title 迭代计划\n  dateFormat YYYY-MM-DD\n  section 设计\n  原型 :a1, 2026-01-01, 5d\n  section 开发\n  实现 :a2, after a1, 10d"
        }
        Label { text: "④ flowchart（自研 Shapes 对照）" }
        MermaidBlock {
            id: flowBlock
            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "flowchart TD\n  A[开始 Start] --> B{是否通过?}\n  B -->|是 yes| C[完成 Done]\n  B -->|否 no| D[重试 Retry]\n  D --> A"
        }
    }

    component Label: Text {
        color: Theme.mutedForeground
        font.pixelSize: 12
    }

    // ---- 数学机制 B 页 ----
    Column {
        id: mathPage

        visible: false
        x: 0
        y: 0
        width: 1040
        spacing: 18

        Label { text: "⑤ 行内基线探针（机制 B：对象 PNG + AlignBaseline，浅底正文块）" }
        Rectangle {
            width: mathPage.width
            height: 140
            color: "#f7f7f9"
            radius: 8

            StreamSelectableTextEdit {
                id: probeRich
                x: 16
                y: 12
                width: parent.width - 32
                pixelSize: probeSlider.value
                foreground: "#111111"
                mathMode: true
                richHtml: "<p>H <span data-tex=\"E=mc^2\">emc2</span> <span data-tex=\"\\frac{a}{b}\">frac</span> <span data-tex=\"\\sum_{i=1}^{n} i\" data-display=\"true\">sum</span> Hh  基线探针 baseline probe</p><p>正文随行：动能 E=mc² 与行内分式 a/b 应与中文基线对齐。</p>"
            }
        }
        Label { text: "⑥ copy 重建证明（全选 + Ctrl+C → 重建 markdown 回显）" }
        Rectangle {
            width: mathPage.width
            height: 96
            color: "#f7f7f9"
            radius: 8

            StreamSelectableTextEdit {
                id: copyRich
                x: 16
                y: 12
                width: parent.width - 32
                pixelSize: 16
                foreground: "#111111"
                mathMode: true
                richHtml: "<p>前文 <span data-tex=\"E=mc^2\">emc2</span> 后文，行内分式 <span data-tex=\"\\frac{a}{b}\">frac</span>。</p>"
                Component.onCompleted: {
                    selectAll()
                    MathDoc.copySelection(textDocument, selectionStart, selectionEnd)
                }
            }
            Text {
                x: 16
                y: 64
                width: parent.width - 32
                text: "剪贴板重建 → " + MathDoc.selectionMarkdown(
                    copyRich.textDocument, 0, copyRich.length)
                color: "#8b7cf6"
                font.pixelSize: 12
                elide: Text.ElideRight
            }
        }
        Label { text: "⑦ 按需渲染两档滑杆（整数档 16 / 0.5px 浮点档 20.5）" }
        Row {
            spacing: 12
            Slider {
                id: probeSlider
                from: 12
                to: 28
                stepSize: 0.5
                value: 16
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                text: "字号 " + probeSlider.value.toFixed(1) + "px"
                color: Theme.foreground
                font.pixelSize: 12
            }
        }
    }

    // MathCache 必须挂在可见场景里（隐藏页的子树无 scene graph 节点，
    // grabToImage 拿不到图）——移到窗口根、挪出视口
    MathCache {
        id: mathCache

        x: -2000
        y: -2000
    }

    // ---- 就绪判定与截图编排 ----
    property int readyCount: 0

    Connections {
        target: MermaidService

        function onRendered(requestId, svgPath, width, height, cached, renderMs, flattenMs, error) {
            win.readyCount++
            console.log("RENDER2 rendered #" + requestId + " " + width + "x" + height
                        + " cached=" + cached + " renderMs=" + renderMs.toFixed(1)
                        + " flattenMs=" + flattenMs.toFixed(2) + (error !== "" ? " error=" + error : ""))
            if (win.readyCount >= 3)
                waitMaths.start()
        }
    }

    Timer {
        id: waitMaths

        interval: 3500
        onTriggered: {
            shoot(mermaidPage, "mermaid-hybrid.png", Math.max(400, mermaidPage.implicitHeight))
            shoot(mathPage, "math-mechb.png", 620)
            // 按需第二档：0.5px 浮点档 20.5（整数档 16 已在上面截图）。
            // 换档须等整数档抓图落地：grabToImage 渲染在下一拍，同步改
            // bodySize 会重建文档使首拍抓到换档后的占位态（P3 泳道 G 实证）
            sliderTier.restart()
        }
    }

    Timer {
        id: sliderTier

        interval: 400
        onTriggered: {
            probeSlider.value = 20.5
            secondTier.restart()
        }
    }

    Timer {
        id: secondTier

        interval: 1200
        onTriggered: {
            shoot(mathPage, "math-mechb-20.5.png", 620)
            perfTimer.start()
        }
    }

    Timer {
        id: perfTimer

        interval: 1500
        onTriggered: Qt.exit(0)
    }

    function shoot(item, name, height) {
        const target = Qt.size(item.width, height)
        item.grabToImage(function(result) {
            const ok = result.saveToFile(win.outDir + name)
            console.log("RENDER2 shot " + name + " -> " + (ok ? "saved" : "SAVE FAIL"))
        }, target)
    }
}
