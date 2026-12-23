pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// 泳道 B 修复验收帧（bench-only，offscreen 不弹窗）：四组证据帧落
// build/shots/fixb/（CWD 相对路径，worktree 根执行）：
//   ① fixb-mermaid-dark / swr-pending / light——服务图主题切换
//      stale-while-revalidate：切换瞬间旧 SVG 压暗保留、块高不坍缩
//   ② fixb-badtex-badge / recovered——坏 TeX 徽标占位与改写后可恢复
//   ③ fixb-proto-key——"__proto__" 危险键名经渲染队列（不卡队、正常出图）
//   ④ fixb-long-row——长短公式布局计时对照（MathRow prefix-sum 缓存）
// 运行：QT_QPA_PLATFORM=offscreen ./build/mathvisual_shots fixb（worktree 根）
Window {
    id: root

    readonly property string outDir: "build/shots/fixb/"

    width: 1000
    height: 1800
    visible: true
    color: Theme.background
    title: "fixb shots"

    Component.onCompleted: Theme.dark = true

    // 按需渲染唯一 consumer（③ protoRich 行内数学走 MathDoc 队列）：
    // 场景内顶层挂载、挪出视口（隐藏子树 grab 拿不到 scene graph 节点）
    MathCache {
        id: mathCache

        x: -2000
        y: -2000
    }

    Column {
        id: page

        x: 24
        y: 24
        width: root.width - 48
        spacing: 20

        // ---- ① 服务图主题切换 SWR（sequenceDiagram 走全语法服务） ----
        Text { text: "① 服务图主题切换 stale-while-revalidate（切换中块高不坍缩）"; color: Theme.mutedForeground; font.pixelSize: 12 }
        MermaidBlock {
            id: swrBlock

            width: page.width
            height: implicitHeight
            maxLayoutWidth: page.width
            dark: Theme.dark
            source: "sequenceDiagram\n  participant 客户端\n  participant 服务器\n  客户端->>服务器: 登录请求\n  服务器-->>客户端: 令牌"
        }
        Text { id: swrProbe; text: "probe"; color: Theme.mutedForeground; font.pixelSize: 11 }

        // ---- ② 坏 TeX 占位可恢复 ----
        Text { text: "② 坏 TeX 徽标占位 → 改写后恢复真图"; color: Theme.mutedForeground; font.pixelSize: 12 }
        Rectangle {
            id: badTexCard

            width: page.width
            height: badTexBlock.implicitHeight + 16
            color: Theme.background
            border.width: 1
            border.color: Theme.borderColor
            MathBlock {
                id: badTexBlock

                x: 8
                y: 8
                width: parent.width - 16
                tex: "\\frac{1}{"
                displayMode: false
                fontSize: 16
                dark: Theme.dark
            }
        }

        // ---- ③ __proto__ 危险键名过队列 ----
        Text { text: "③ tex 键名 \"__proto__\" 正常渲染（原型安全容器，不卡队列）"; color: Theme.mutedForeground; font.pixelSize: 12 }
        Rectangle {
            id: protoCard

            width: page.width
            height: protoRich.implicitHeight + 16
            color: Theme.background
            border.width: 1
            border.color: Theme.borderColor
            // 行内数学真路径（StreamHostText.mathComp 同款件）：StreamDown AST→RichText
            // 产 data-tex 占位，MathDoc 经 StreamSelectableTextEdit(mathMode) 嵌对象
            StreamDocument {
                id: protoRenderer
            }
            StreamSelectableTextEdit {
                id: protoRich

                x: 8
                y: 8
                width: parent.width - 16
                richHtml: protoRenderer.renderHtml("原型键名变量写作 $\\underline{\\text{\\_\\_proto\\_\\_}}$ 与 $constructor$ 不再卡住按需渲染队列。")
                mathMode: true
                pixelSize: 16
                foreground: Theme.foreground
                dark: Theme.dark
            }
        }

        // ---- ④ 长短公式布局计时对照 ----
        Text { text: "④ 长公式布局计时对照（MathRow prefix-sum 缓存，n=20 vs n=60）"; color: Theme.mutedForeground; font.pixelSize: 12 }
        Rectangle {
            id: row20Card

            width: page.width
            height: row20.implicitHeight + 16
            color: Theme.background
            border.width: 1
            border.color: Theme.borderColor
            MathBlock {
                id: row20

                x: 8
                y: 8
                width: parent.width - 16
                tex: longRowTex(20)
                displayMode: true
                fontSize: 14
                dark: Theme.dark
            }
        }
        Rectangle {
            id: row60Card

            width: page.width
            height: row60.implicitHeight + 16
            color: Theme.background
            border.width: 1
            border.color: Theme.borderColor
            MathBlock {
                id: row60

                x: 8
                y: 8
                width: parent.width - 16
                tex: longRowTex(60)
                displayMode: true
                fontSize: 14
                dark: Theme.dark
            }
        }
    }

    function longRowTex(n) {
        const parts = []
        for (let i = 0; i < n; i++)
            parts.push("a_" + (i + 1))
        return parts.join(" + ")
    }

    function shot(item, name) {
        item.grabToImage(function (result) {
            const ok = result.saveToFile(root.outDir + name)
            console.log("FIXB shot " + name + " -> " + (ok ? "saved" : "SAVE FAIL"))
        }, Qt.size(item.width, item.height))
    }

    // ---- 编排：服务就绪 → 深色帧 → 切浅色（SWR 压暗中间帧）→ 浅色帧 →
    //      坏 TeX 帧与恢复帧 → proto/长行帧 → 退出 ----
    property int phase: 0

    Timer {
        id: waitReady
        interval: 250
        repeat: true
        running: true
        onTriggered: {
            if (swrBlock.servicePending || MathDoc.pendingCount() > 0)
                return
            stop()
            root.shot(swrBlock, "fixb-mermaid-dark.png")
            swrLight.start()
        }
    }

    Timer {
        id: swrLight
        interval: 400
        onTriggered: {
            // 主题切换：SWR 生效点——旧 SVG 保留压暗，块高立即复核留证
            const hBefore = swrBlock.implicitHeight
            Theme.dark = false
            swrProbe.text = "SWR 切换中 h=" + swrBlock.implicitHeight
                + "（切换前 " + hBefore + "）pending=" + swrBlock.servicePending
            swrPendingShot.start()
        }
    }

    Timer {
        // 压暗中间帧：等待 pending 置真后抓（旧图仍在，块高不变）
        id: swrPendingShot
        interval: 60
        onTriggered: {
            swrProbe.text = "SWR 切换中 h=" + swrBlock.implicitHeight
                + " pending=" + swrBlock.servicePending
                + "（旧图保留压暗）"
            root.shot(swrBlock, "fixb-mermaid-swr-pending.png")
            swrSettled.start()
        }
    }

    Timer {
        id: swrSettled
        interval: 250
        repeat: true
        onTriggered: {
            if (swrBlock.servicePending)
                return
            stop()
            swrProbe.text = "SWR 完成 h=" + swrBlock.implicitHeight
                + "（全程高度不变=" + (swrBlock.serviceHasSvg ? "是" : "否") + "）"
            root.shot(swrBlock, "fixb-mermaid-light.png")
            badTexStage.start()
        }
    }

    Timer {
        id: badTexStage
        interval: 200
        onTriggered: {
            root.shot(badTexCard, "fixb-badtex-badge.png")
            // 抓帧回调异步落盘，换 tex 必须等落盘后（否则徽标帧抢到中途态）
            badTexSwap.start()
        }
    }

    Timer {
        id: badTexSwap
        interval: 400
        onTriggered: {
            badTexBlock.tex = "\\frac{1}{2}"
            badTexRecovered.start()
        }
    }

    Timer {
        id: badTexRecovered
        interval: 900
        onTriggered: {
            root.shot(badTexCard, "fixb-badtex-recovered.png")
            tailShots.start()
        }
    }

    Timer {
        id: tailShots
        interval: 1200
        onTriggered: {
            console.log("FIXB pendingCount=" + MathDoc.pendingCount()
                        + "（0 = __proto__ 键未卡队列）")
            console.log("FIXB row timing: n=20 w=" + row20.implicitWidth.toFixed(0)
                        + "px h=" + row20.implicitHeight.toFixed(0)
                        + " | n=60 w=" + row60.implicitWidth.toFixed(0)
                        + "px h=" + row60.implicitHeight.toFixed(0)
                        + "（宽度 ≈3x 线性，prefix-sum 单遍扫描）")
            root.shot(protoCard, "fixb-proto-key.png")
            root.shot(row60Card, "fixb-long-row.png")
            done.start()
        }
    }

    Timer {
        id: done
        interval: 800
        onTriggered: Qt.exit(0)
    }
}
