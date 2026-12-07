pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// Composer 输入区 Scintilla 重写验收台架（脱离 shell 独跑，editor_shots 主程序
// 装载；配置走 JSON 文件路径——上下文属性 shotConfigPath 注入）。
// config: { "shot": "落盘路径", "light": true|false,
//           "text": "种子文本", "focus": true|false,
//           "seed": [{op:"insert",at:0,s:"..."},{op:"undo"},{op:"redo"},
//                    {op:"commit",s:"..."},{op:"preedit",s:"IME 组合串"},{op:"return"}],
//           "width": 200, "dpr": 2（contentsScale 驱动）, "grabScale": 2（抓帧倍率）,
//           "assert": "baseline|themetruth|mono|ime|undo|anchor|nofocus|wrap|sharp",
//           "compare": "1x 基帧路径（sharp 对照，main 消费）",
//           "pixel": {x,y,r,g,b}（themetruth 逐通道对照，main 消费） }
ApplicationWindow {
    id: root

    width: 640
    height: 240
    visible: true
    color: Theme.background
    title: "editor bench"

    property var cfg: null
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property var seedOps: cfg && cfg.seed ? cfg.seed : []

    // 断言失败计数（评审三轮阻断项 5）：台架是判据不是截图生成器——
    // 任一 ASSERT FAIL 或抓帧/落盘失败，末帧回调里 Qt.exit(1) 非零退出
    property int failCount: 0

    // 被摄舞台（具体 Item 才能抓图：QQuickWindow contentItem 无 QML 引擎，
    // grabToImage 拒收——render2 台架同款结论）
    Item {
        id: stage
        anchors.fill: parent
        Rectangle {
            anchors.fill: parent
            color: Theme.background
        }

        // 驱动句柄：ScintillaInput 实例（acceptance frames 的被摄体）
        ScintillaInput {
            id: input
            x: 16
            y: 16
            width: 480
            placeholder: "给会话发消息…（/ 命令 · @ 文件）"
            onSendRequested: console.log("BENCH sendRequested fired:", editor.text)
        }
    }

    Timer {
        id: boot
        interval: 16
        onTriggered: root.begin()
    }

    Component.onCompleted: {
        // shotConfigPath 是 C++ main 注入的上下文属性，qmllint 静态不可见（局部豁免）
        // qmllint disable unqualified
        if (typeof shotConfigPath === "undefined" || shotConfigPath === "") {
            console.warn("editor bench 缺 config 路径")
            Qt.exit(1)
            return
        }
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("bench config 解析失败", xhr.responseText)
                    Qt.exit(1) // config 解析失败：台架失败而非静默成功
                    return
                }
                console.log("BENCH shot:", root.shotPath, "light:", root.cfg.light === true)
                Theme.dark = root.cfg.light !== true
                boot.restart()
            }
        }
        // qmllint disable unqualified
        xhr.open("GET", shotConfigPath)
        xhr.send()
    }

    // 场景装配 + 断言 + 抓帧（按 config.assert 分派）
    function begin() {
        if (!root.cfg) {
            Qt.exit(1) // config 解析失败：台架失败而非静默成功
            return
        }
        const ed = input.editor
        ed.forceActiveFocus()
        // ops 顺序驱动（undo/redo/组合态走包装驱动钩，真路径）
        for (let i = 0; i < root.seedOps.length; i++) {
            const op = root.seedOps[i]
            if (op.op === "insert")
                ed.insertAt(op.at || ed.cursorPosition, op.s)
            else if (op.op === "undo")
                ed.undo()
            else if (op.op === "redo")
                ed.redo()
            else if (op.op === "commit")
                ed.commitPreedit(op.s)
            else if (op.op === "preedit")
                ed.composePreedit(op.s)
            else if (op.op === "return")
                ed.pressReturn()
        }
        if (root.cfg.text !== undefined)
            ed.text = root.cfg.text // QML 属性赋值（WRITE 方法非 invokable）
        if (root.cfg.width !== undefined)
            input.width = root.cfg.width // 折行场景（评审 B-3）驱动宽度
        if (root.cfg.focus === false)
            stage.forceActiveFocus() // 失焦对照帧（无焦点描边纪律）
        if (root.cfg.dpr !== undefined) {
            ed.contentsScale = root.cfg.dpr // 2x 画布密度驱动（dpr 校准同通路）
            ed.selectAll() // contentsScale 变化无专属事件钩：补一次 polish+update 收敛 textureSize
        }
        shootTimer.restart()
    }

    Timer {
        id: shootTimer
        interval: 120 // 等一跳渲染（blink 节拍器首跳前 caret 已在画布）
        onTriggered: root.runAssertAndShoot()
    }

    function assertLine(name, ok, detail) {
        if (!ok)
            root.failCount++
        console.log("ASSERT " + name + ":", ok ? "PASS" : "FAIL", detail)
    }

    // 末帧抓图完成后的统一退出判定（grab 回调异步，退出必须晚于全部断言与落盘）
    // placeholder 探针（五轮评审 nit3：objectName 定位，插队子件不静默取错）
    function placeholderOf(inp) {
        for (let i = 0; i < inp.children.length; i++)
            if (inp.children[i].objectName === "composerPlaceholder")
                return inp.children[i]
        return null
    }
    function finish() {
        Qt.exit(root.failCount > 0 ? 1 : 0)
    }

    function runAssertAndShoot() {
        const ed = input.editor
        const kind = root.cfg.assert || ""
        if (kind === "baseline") {
            // ①空态：caret 与 placeholder 同基线（垂直中心差 ≤ 3px），placeholder 可见
            const ph = root.placeholderOf(input)
            const cur = ed.cursorRectangle
            const caretMid = cur.y + cur.height / 2 + input.vPad
            const phMid = ph.y + ph.height / 2
            root.assertLine("baseline_caret_placeholder",
                ph.visible && Math.abs(caretMid - phMid) <= 3,
                "caretMid=" + caretMid + " phMid=" + phMid + " phVisible=" + ph.visible)
            root.assertLine("baseline_empty_composing", !ed.composing && ed.text === "",
                "composing=" + ed.composing)
        } else if (kind === "themetruth") {
            // 评审 A1/B3 像素真值：通道差显著取色注入 → 抓帧后 main 按 cfg.pixel
            // 逐通道对照（R/B 互换在此现形；近灰主题差 4 掩盖不了通道差 190）
            const fg = Qt.rgba(10 / 255, 200 / 255, 30 / 255, 1)
            const bg = Qt.rgba(200 / 255, 10 / 255, 30 / 255, 1)
            ed.applyTheme(fg, bg, Qt.rgba(30 / 255, 10 / 255, 200 / 255, 1),
                Qt.rgba(42 / 255, 35 / 255, 64 / 255, 1))
            // N-9：color 比较归队 Qt.colorEqual（仓库 20+ 处同型口径）
            root.assertLine("themetruth_readback", Qt.colorEqual(ed.themeForeground(), fg),
                "readback=" + ed.themeForeground())
            // 抓编辑器 item 本身（窗口帧含卡外底色，采样点会落窗口背景）
            const done = function(result) {
                if (!result.saveToFile(root.shotPath)) {
                    console.warn("BENCH save 失败:", root.shotPath)
                    root.failCount++
                }
                console.log("BENCH saved:", root.shotPath)
                root.finish()
            }
            if (!ed.grabToImage(done))
                Qt.exit(1)
            return
        } else if (kind === "mono") {
            // ②等宽+行距：行框 21px（14 × 1.5），第二行 y 差 = 行框
            const p0l1 = ed.pointFromPosition(0)
            const secondLinePos = ed.text.indexOf("\n") + 1
            const p0l2 = ed.pointFromPosition(secondLinePos)
            root.assertLine("mono_line_height",
                Math.abs((p0l2.y - p0l1.y) - 21) <= 1,
                "lineDelta=" + (p0l2.y - p0l1.y))
        } else if (kind === "ime") {
            // ③组合态：composing 置位 + preedit 画布（Scintilla 内绘 preedit）
            root.assertLine("ime_composing_on", ed.composing === true,
                "composing=" + ed.composing)
            // 组合态 Enter 不发送：引擎半边守卫吞键（无换行落入；preedit 以
            // tentative 文本在 doc，由提交/取消收口——Scintilla inline IME 模型）
            ed.pressReturn()
            root.assertLine("ime_enter_guard", !ed.text.includes("\n"),
                "textAfterReturn=" + JSON.stringify(ed.text))
        } else if (kind === "undo") {
            // ④undo/redo 键道：驱动钩走真路径（undo()=SCI_UNDO）
            root.assertLine("undo_text", ed.text === "one ",
                "text=" + JSON.stringify(ed.text))
        } else if (kind === "anchor") {
            // ⑤补全锚定：widget 像素 → item 坐标 → 场景坐标映射单调且在框内
            const p0 = ed.pointFromPosition(0)
            const p5 = ed.pointFromPosition(5)
            const cur = ed.cursorRectangle
            const scene = input.mapToItem(null, cur.x, cur.y)
            root.assertLine("anchor_mono_x", p5.x > p0.x,
                "x0=" + p0.x + " x5=" + p5.x)
            root.assertLine("anchor_scene_map",
                Math.abs(scene.x - cur.x - 16) < 0.01 && Math.abs(scene.y - cur.y - 16) < 0.01,
                "scene=" + JSON.stringify(scene))
            root.assertLine("anchor_caret_rect",
                cur.x >= 0 && cur.y >= 0 && cur.height > 0,
                "rect=" + JSON.stringify(cur))
        } else if (kind === "nofocus") {
            root.assertLine("nofocus_state", !ed.activeFocus,
                "activeFocus=" + ed.activeFocus)
            // 无焦点描边：QML 包装面无任何 border 属性（纪律静态面），
            // 边界像素取底色断言由目视帧承担（editor-unfocused.png 对照）
        } else if (kind === "sharp") {
            // ⑥ dpr 校准：画布纹理密度 = 逻辑宽 × contentsScale × window dpr
            //（syncCanvasDensity 钉死；offscreen 平台 window dpr = 1，故
            // 纹理宽 = 逻辑宽 × dpr 配置）；锐度像素差由 main 在落盘后对照
            //（config.compare 指向 1x 基帧，边缘梯度均值 2x 须显著更高）
            const expect = Math.round(ed.width * (root.cfg.dpr || 1))
            root.assertLine("sharp_canvas_density", ed.textureSize.width === expect,
                "textureWidth=" + ed.textureSize.width + " expect=" + expect)
        } else if (kind === "wrap") {
            // ⑦软换行增高（评审 B-3/I-4）：宽 200 + 100+ 汉字单行 → 物理
            // 行数恒 1、displayLineCount（SCI_WRAPCOUNT 求和）≥ 7、高度链
            // 随折行增高至 ≥ 7*21+12 且 ≤ 280 帽
            root.assertLine("wrap_physical_lines", ed.lineCount === 1,
                "physical=" + ed.lineCount)
            root.assertLine("wrap_display_lines", input.editorLineCount >= 7,
                "display=" + input.editorLineCount)
            root.assertLine("wrap_height_band",
                input.height >= 7 * 21 + 12 - 1 && input.height <= 280,
                "h=" + input.height + " display=" + input.editorLineCount)
        }
        root.shoot()
    }

    function shoot() {
        const done = function(result) {
            if (!result.saveToFile(root.shotPath)) {
                console.warn("BENCH save 失败:", root.shotPath)
                root.failCount++
            }
            console.log("BENCH saved:", root.shotPath)
            root.finish()
        }
        // grabScale 帧按倍数目标尺寸抓（QQuickPaintedItem 的 2x 纹理 1:1
        // 进图，抓图环节不再降采样毁锐度；1x 纹理基帧同样 2x 抓，对照
        // 同像素尺寸——差异只剩画布原生密度）
        const grabScale = root.cfg.grabScale || 1
        if (grabScale !== 1) {
            const scaled = Qt.size(Math.round(stage.width * grabScale),
                                   Math.round(stage.height * grabScale))
            if (!stage.grabToImage(done, scaled))
                Qt.exit(1)
            return
        }
        if (!stage.grabToImage(done))
            Qt.exit(1)
    }
}
