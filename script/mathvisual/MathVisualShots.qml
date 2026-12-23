pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// 泳道 G 视觉残差清零验收页（bench-only 产物台架）：md 块行内数学接线
// （StreamHostMarkdown 真路径 + copy 重建证明 / 基线探针直接驱动
// StreamSelectableTextEdit(mathMode)，与 StreamHostText.mathComp 同款）、mermaid 深色四图
// （sequence alt/class/gantt/state 逐图对照，class viewBox padding 补偿）、
// display Σ 基线探针（行内机制 B 对照块级 MathBlock）、0.5px 档栅格清晰度
// 对照。自存截图到 build/shots/mathvisual/（CWD 相对路径，从 worktree 根跑）。
Window {
    id: root

    FontLoader { source: "qrc:/steer/pi-app/geist-latin-wght-normal.woff2" }

    readonly property string outDir: "build/shots/mathvisual/"

    width: 1080
    height: 720
    visible: true
    color: Theme.background
    title: "mathvisual shots"

    // 浅色主题跑页（行内机制 B PNG 为黑字形浅色语义，wave2 既定）；mermaid
    // 四图显式 dark:true 不随 Theme——深色板验收不受影响
    Component.onCompleted: {
        Theme.dark = false
        console.log("MATHVISUAL theme dark=" + Theme.dark + " background=" + Theme.background)
    }

    // MathCache 必须挂在可见场景里（隐藏页的子树无 scene graph 节点，
    // grabToImage 拿不到图）——挪出视口。声明置于各页之前：唯一 renderer
    // 所有权（D-601）归首个完成注册者，页内 StreamHostMarkdown 惰性挂载的
    // 缓存实例在完成波次晚于本实例，只会闲置
    MathCache {
        id: mathCache

        x: -2000
        y: -2000
    }

    // ---- ①② md 块行内数学：流动真路径 + copy 重建证明 ----
    // 页根用不透明 Rectangle：grabToImage 只抓页子树（不含窗口底色）
    component ShotPage: Rectangle {
        visible: false
        width: 1000
        height: pageCol.implicitHeight + 24
        color: Theme.background
        default property alias content: pageCol.children
        Column {
            id: pageCol
            x: 0
            y: 12
            width: parent.width
            spacing: 16
        }
    }

    ShotPage {
        id: inlinePage


        component Caption: Text {
            color: Theme.mutedForeground
            font.pixelSize: 12
        }

        Caption { text: "① 行内数学流动（StreamDown AST→RichText + MathDoc 机制 B 真路径）" }
        Item {
            width: inlinePage.width - 32
            height: mdb.implicitHeight

            StreamDocument {
                id: inlineDoc
                breaks: true
            }

            StreamHostMarkdown {
                id: mdb
                width: parent.width
                rowId: "mathvisual-inline"
                document: inlineDoc
            }

            Component.onCompleted: inlineDoc.setMarkdown(
                "行内数学接线：质能方程写作 $E=mc^2$，行内分式 $\\frac{a}{b+1}$，上标 $x^{2n}$。\n\n" +
                "价格与代码不误判：一杯 $5 与 $10、`cost $x$ per unit` 保持字面。\n\n" +
                "display 内嵌：伽马和 $$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$ 应与正文基线对齐。\n\n" +
                "**粗体**、`行内代码`、[链接](https://example.com) 与中文混排保真。")
        }

        Caption { text: "② copy 重建证明（markdown 源路径全选 + Ctrl+C → 重建回显）" }
        Rectangle {
            width: inlinePage.width
            height: 96
            radius: 8
            color: "#f7f7f9"

            StreamDocument {
                id: copyRenderer
                breaks: true
            }
            StreamSelectableTextEdit {
                id: copyRich

                x: 16
                y: 12
                width: parent.width - 32
                pixelSize: 14
                foreground: "#111111"
                mathMode: true
                richHtml: copyRenderer.renderHtml("选区重建：动能 $E=mc^2$ 与行内分式 $\\frac{a}{b}$，display 态 $$\\sum_{i=1}^{n} i$$ 计数。")
                Component.onCompleted: {
                    copyRich.selectAll()
                    MathDoc.copySelection(copyRich.textDocument, copyRich.selectionStart, copyRich.selectionEnd)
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
    }

    // ---- ③ mermaid 深色四图（逐图对照；class 含 viewBox padding 补偿） ----
    ShotPage {
        id: mermaidPage


        component Caption2: Text {
            color: Theme.mutedForeground
            font.pixelSize: 12
        }

        Caption2 { text: "③ sequenceDiagram（actor 底/框线/alt 框深色对照）" }
        MermaidBlock {
            id: seqBlock

            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "sequenceDiagram\n" +
                "  participant 用户\n" +
                "  participant 服务器\n" +
                "  用户->>服务器: 请求登录\n" +
                "  alt 成功\n" +
                "    服务器-->>用户: 返回令牌\n" +
                "  else 失败\n" +
                "    服务器-->>用户: 错误码\n" +
                "  end"
        }
        Caption2 { text: "④ classDiagram（底行贴 viewBox 下缘 → padding 补偿验证）" }
        MermaidBlock {
            id: classBlock

            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "classDiagram\n" +
                "  class 订单 {\n" +
                "    +String id\n" +
                "    +提交()\n" +
                "  }\n" +
                "  class 用户 {\n" +
                "    +String 名称\n" +
                "  }\n" +
                "  用户 --> 订单 : 创建"
        }
        Caption2 { text: "⑤ gantt（条带四态/区段底/网格深色对照）" }
        MermaidBlock {
            id: ganttBlock

            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "gantt\n" +
                "  title 迭代计划\n" +
                "  dateFormat YYYY-MM-DD\n" +
                "  section 设计\n" +
                "  原型 :done, a1, 2026-01-01, 5d\n" +
                "  评审 :active, a2, after a1, 3d\n" +
                "  section 开发\n" +
                "  实现 :crit, a3, after a2, 10d\n" +
                "  联调 :a4, after a3, 6d"
        }
        Caption2 { text: "⑥ stateDiagram（state 面深色对照）" }
        MermaidBlock {
            id: stateBlock

            width: mermaidPage.width
            height: implicitHeight
            maxLayoutWidth: mermaidPage.width
            dark: true
            source: "stateDiagram-v2\n" +
                "  [*] --> 空闲\n" +
                "  空闲 --> 运行: 启动\n" +
                "  运行 --> 空闲: 停止\n" +
                "  空闲 --> [*]"
        }
    }

    // ---- ⑦ display Σ 基线探针：行内机制 B 对照块级 MathBlock（浅底同屏） ----
    ShotPage {
        id: probePage


        Text {
            text: "⑦ display Σ 基线探针：上行 H 锚点 + 行内 display Σ；下行块级 MathBlock 同式对照"
            color: Theme.mutedForeground
            font.pixelSize: 12
        }
        Rectangle {
            width: probePage.width
            height: 190
            radius: 8
            color: "#f7f7f9"

            StreamSelectableTextEdit {
                id: probeRich

                x: 16
                y: 14
                width: parent.width - 32
                pixelSize: 16
                foreground: "#111111"
                mathMode: true
                richHtml: "<p>H <span data-tex=\"E=mc^2\">emc2</span> <span data-tex=\"\\frac{a}{b}\">frac</span> " +
                    "<span data-tex=\"\\sum_{i=1}^{n} i\" data-display=\"true\">sum</span> Hh 基线探针 baseline probe</p>" +
                    "<p>正文随行：display Σ 的数学基线应与中文正文基线重合。</p>"
            }
            MathBlock {
                id: probeBlock

                x: 16
                y: 110
                tex: "\\sum_{i=1}^{n} i"
                displayMode: true
                fontSize: 16
                dark: false
            }
        }
    }

    // ---- ⑧⑨ 0.5px 档栅格清晰度对照（整数档 21 / 量化档 20.5 同屏） ----
    // 像素尺寸直接下发不取整，与生产 StreamHostText.mathComp 口径一致（生产把
    // pixelSize 原值交给 StreamSelectableTextEdit，MathDoc 内部按半像素档量化；
    // 只有 textComp 的标题缩放才 Math.round）；render2 基线探针同口径。原
    // StreamMathText 包装层的 Math.round 取整已随其退役。
    ShotPage {
        id: halfPixPage


        component Caption3: Text {
            color: Theme.mutedForeground
            font.pixelSize: 12
        }

        Caption3 { text: "⑧ 整数档 21px（基准）" }
        Rectangle {
            width: halfPixPage.width
            height: 64
            radius: 8
            color: "#f7f7f9"

            StreamSelectableTextEdit {
                x: 16
                y: 14
                width: parent.width - 32
                pixelSize: 21
                foreground: "#111111"
                mathMode: true
                richHtml: "<p>动能 <span data-tex=\"E=mc^2\">emc2</span> 分式 <span data-tex=\"\\frac{a}{b}\">frac</span> 上标 <span data-tex=\"x^{2n}\">x2n</span></p>"
            }
        }
        Caption3 { text: "⑨ 量化档 20.5px（raster 邻整数档 3x 超采样 + 量化逻辑尺寸 Image 缩放）" }
        Rectangle {
            width: halfPixPage.width
            height: 64
            radius: 8
            color: "#f7f7f9"

            StreamSelectableTextEdit {
                x: 16
                y: 14
                width: parent.width - 32
                pixelSize: 20.5
                foreground: "#111111"
                mathMode: true
                richHtml: "<p>动能 <span data-tex=\"E=mc^2\">emc2</span> 分式 <span data-tex=\"\\frac{a}{b}\">frac</span> 上标 <span data-tex=\"x^{2n}\">x2n</span></p>"
            }
        }
    }

    // MathCache 挂可见场景的实例已声明于页前（唯一 renderer 所有权，
    // 见文件头注）；StreamHostMarkdown 内的按需缓存实例闲置不抢注
    // ---- 就绪判定与截图编排 ----
    property int mermaidReady: 0
    // copy 重建回显（浅/深两阶段各采一次，一致性断言在 shell 层比对日志）
    property string copyEchoLight: ""
    property string copyEchoDark: ""

    Connections {
        target: MermaidService

        function onRendered(requestId, svgPath, width, height, cached, renderMs, flattenMs, error) {
            root.mermaidReady++
            console.log("MATHVISUAL rendered #" + requestId + " " + width + "x" + height
                        + " cached=" + cached + (error !== "" ? " error=" + error : ""))
            if (root.mermaidReady >= 4)
                waitMaths.start()
        }
    }

    Timer {
        id: waitMaths

        interval: 4500
        onTriggered: {
            root.shoot(inlinePage, "md-inline-flow.png", inlinePage.height)
            root.shoot(mermaidPage, "mermaid-dark-all.png", mermaidPage.height)
            root.shoot(seqBlock, "mermaid-dark-sequence.png", seqBlock.implicitHeight)
            root.shoot(classBlock, "mermaid-dark-class.png", classBlock.implicitHeight)
            root.shoot(ganttBlock, "mermaid-dark-gantt.png", ganttBlock.implicitHeight)
            root.shoot(stateBlock, "mermaid-dark-state.png", stateBlock.implicitHeight)
            root.shoot(probePage, "sum-baseline-probe.png", probePage.height)
            root.shoot(halfPixPage, "half-pixel-tiers.png", halfPixPage.height)
            root.copyEchoLight = MathDoc.selectionMarkdown(
                copyRich.textDocument, 0, copyRich.length)
            themeSwitch.start()
        }
    }

    // 深色阶段（P3 泳道 G 续：颜色维度取证）——切主题后行内数学件
    // StreamSelectableTextEdit.dark binding 更新 → applyDoc 重嵌（跨色借用即时换浅色字形，新色档渲染后
    // relayout 换真档）；浅色页其余内容不受影响（mermaid 页显式 dark:true）
    Timer {
        id: themeSwitch

        interval: 600
        onTriggered: {
            Theme.dark = true
            darkSettle.start()
        }
    }

    Timer {
        id: darkSettle

        interval: 2500
        onTriggered: {
            copyRich.selectAll()
            MathDoc.copySelection(copyRich.textDocument, copyRich.selectionStart,
                                  copyRich.selectionEnd)
            copyEcho.start()
        }
    }

    Timer {
        id: copyEcho

        interval: 200
        onTriggered: {
            root.copyEchoDark = MathDoc.selectionMarkdown(
                copyRich.textDocument, 0, copyRich.length)
            console.log("MATHVISUAL copy echo same=" + (root.copyEchoDark === root.copyEchoLight))
            root.shoot(inlinePage, "md-inline-dark.png", inlinePage.height)
            doneTimer.start()
        }
    }

    Timer {
        id: doneTimer

        interval: 1500
        onTriggered: Qt.exit(0)
    }

    function shoot(item, name, height) {
        const target = Qt.size(item.width, Math.max(60, height))
        item.grabToImage(function(result) {
            const ok = result.saveToFile(root.outDir + name)
            console.log("MATHVISUAL shot " + name + " -> " + (ok ? "saved" : "SAVE FAIL"))
        }, target)
    }
}
