pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// Composer × EditorInput 集成验收台架（QGuiApplication 独跑，offscreen 不弹窗）：
// 真引擎装配的完整 Composer（工具条 G2 面 + suggest + 外点收起 + IME）逐帧
// 断言抓图。integrate_shots main 装载；配置走 JSON 文件路径（shotConfigPath）。
// 会话面：PianoReplay.load(piano-harness/mock/chat.json) 录制回放（无 sidecar
// 进程；仓库根由 config 路径 <root>/build/controls-config.json 反推）；busy 与
// 思考档位经 handleFrame 注入视图 op（pi.live.run / pi.agent.thinkingLevel，
// durable 原词面），模型目录缺席（PianoModelModel 由 link 持有）→ 模型弹层空态。
// config: { "shot": "落盘路径", "light": true|false,
//           "kind": "empty|suggest|ime|mono|toolbar|outside|contain|effortmenu|lanemenu",
//           "text": "种子文本", "width": composer 卡宽（contain/menu 用）,
//           "busy": true|false, "text": 草稿（busy+草稿=split / 无草稿=停止钮）,
//           "lines": N（多行增高种子）, "clickAt": [x,y]（outside 真鼠标投递，main 消费） }
ApplicationWindow {
    id: root

    FontLoader { source: "qrc:/steer/pi-app/geist-latin-wght-normal.woff2" }

    // 菜单帧抓取约定属性（缺陷返工）：Controls Popup 挂 window overlay，QML 侧
    // contentItem.grabToImage 无 QML engine 抓不了（QQuickRootItem 报错实证，
    // 回调永不触发 → 90s 兜底退出、帧不落盘）——断言完成后置位，由
    // integrate_shots main C++ 侧轮询到后 grabWindow 落盘
    property bool menuShotArmed: false

    width: 640
    height: 420
    visible: true
    color: Theme.background
    title: "integrate bench"

    property var cfg: null
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property string kind: cfg ? (cfg.kind || "") : ""

    // 断言失败计数（评审三轮阻断项 5）：任一 ASSERT FAIL 或抓帧/落盘失败
    // 即非零退出。菜单帧由 main 抓窗口层后退出——main 退出前读本计数
    //（integrate_shots_main.cpp 同口径），其余帧在末帧 grab 回调里 Qt.exit
    property int failCount: 0
    // 卡宽走声明式绑定（begin 内命令式赋宽在首布局竞态下 ColumnLayout 不重排）
    property int composerWidth: 600

    // 会话端点（chat 录制回放；busy/思考档位经视图 op 注入，见 injectRun/injectThinking）
    property PianoConversation conversation: null
    // 仓库根由 config 路径反推：shotConfigPath = <root>/build/controls-config.json
    // qmllint disable unqualified
    readonly property url chatRecording: typeof shotConfigPath === "undefined" || shotConfigPath === ""
        ? ""
        : root.recordingUrlFor(String(shotConfigPath))
    // qmllint enable unqualified

    // config 路径是 main 经 QUrl::fromLocalFile 注入的 file:// URL：
    // 剥 scheme → 最后一处 /build/ 之前即仓库根（fixc=controls-config.json、
    // integrate=integrate-config.json 同式）→ + 录制素材
    function recordingUrlFor(cfgUrl) {
        const path = cfgUrl.replace(/^file:\/\//, "")
        const buildIdx = path.lastIndexOf("/build/")
        const root_ = buildIdx >= 0 ? path.slice(0, buildIdx) : path
        return Qt.resolvedUrl("file://" + root_ + "/piano-harness/mock/chat.json")
    }

    Item {
        id: stage
        anchors.fill: parent
        Rectangle {
            anchors.fill: parent
            color: Theme.background
        }

        // 底部停靠语义（y 大半窗）：光标上方留转录区空间，suggest drop-up
        // 与外点收起事件面的真实几何都有据可断
        Composer {
            id: composer
            x: 20
            y: 240
            width: root.composerWidth
            conversation: root.conversation
            onCompose: (text, quotes, sendMode, images) =>
                console.log("BENCH compose:", JSON.stringify({ text: text, sendMode: sendMode,
                    images: images.length }))
        }
    }

    // 外点收起真鼠标通道：integrate_shots main 按 config.clickAt 对窗口投递
    // 合成 QMouseEvent（Qt 真投递通路；QML 侧 closeCheck 轮询收起结果）
    property bool outsideArmed: root.kind === "outside"

    Timer {
        id: boot
        interval: 16
        onTriggered: root.begin()
    }

    Component.onCompleted: {
        // shotConfigPath 是 C++ main 注入的上下文属性，qmllint 静态不可见（局部豁免）
        // qmllint disable unqualified
        if (typeof shotConfigPath === "undefined" || shotConfigPath === "") {
            console.warn("integrate bench 缺 config 路径")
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

    function begin() {
        if (!root.cfg) {
            boot.restart() // config 未就绪（Composer 构建重于 xhr 回调）再等一拍
            return
        }
        if (root.conversation === null) {
            root.conversation = PianoReplay.load(root.chatRecording, composer)
            root.conversation.replayAll()
        }
        composer.conversation = root.conversation
        const input = composer.inputArea
        const ed = input.editor
        // 生产路径：宿主对输入区 FocusScope 调 forceActiveFocus（焦点转发给引擎件）
        input.forceActiveFocus()
        // busy（pi.live.run 视图注入）先于宽变注入（可见性切换与宽变同拍会叠加重排
        // 触发）；toolbar 帧断言 busy 发送区三态，kind 即注入
        if (root.cfg.busy === true || root.kind === "toolbar")
            root.injectRun()
        if (root.cfg.width !== undefined) {
            root.composerWidth = root.cfg.width
            // 卡宽超过窗宽时抬窗（卡自身不裁切，containment 帧观感完整）
            if (root.cfg.width + 40 > root.width)
                root.width = root.cfg.width + 40
        }
        if (root.cfg.lines !== undefined) {
            let t = ""
            for (let i = 1; i <= root.cfg.lines; i++)
                t += (i > 1 ? "\n" : "") + "第" + i + "行：多行增高链路对照"
            ed.text = t
        } else if (root.cfg.text !== undefined)
            ed.text = root.cfg.text

        if (root.kind === "toolbar") {
            // 思考档位视图注入（pi.agent.thinkingLevel，durable Agent 解析同源）；
            // 当前模型读会话 pi.agent.model（chat 录制 = faux/faux-1，目录缺席 →
            // 标签回落路由键 provider · modelId）。cfg.busy=1 供 contain 帧
            // 在 busy 态做容纳断言（fixc：320/384 busy 极档），已在上文注入 run
            root.injectThinking("high")
        }
        if (root.kind === "outside")
            composer.openModelPicker()
        if (root.kind === "ime") {
            ed.composePreedit("你好世界排列")
        } else if (root.kind === "suggest") {
            ed.text = "/"
            ed.cursorPosition = 1
        }
        settle.restart()
    }

    // 视图 op 注入（handleFrame 直投，回放模式传输为无操作汇）：
    // pi.live.run 在场 = busy；pi.agent.thinkingLevel = 档位真源
    function injectRun() {
        root.conversation.handleFrame({ event: "view",
            ops: [["s", ["docs", "pi.live", "run"], { taskId: 1, inputs: [], turns: 0 }]] })
    }

    function injectThinking(level) {
        root.conversation.handleFrame({ event: "view",
            ops: [["s", ["docs", "pi.agent", "thinkingLevel"], level]] })
    }

    Timer {
        id: settle
        interval: 450 // 查询回装/菜单锚定/密度收敛落定
        onTriggered: root.runAssertAndShoot()
    }

    function assertLine(name, ok, detail) {
        if (!ok)
            root.failCount++
        console.log("ASSERT " + name + ":", ok ? "PASS" : "FAIL", detail)
    }

    // 末帧抓图完成后的统一退出判定（grab 回调异步，退出必须晚于全部断言与落盘）
    function finish() {
        Qt.exit(root.failCount > 0 ? 1 : 0)
    }

    // 递归找 RowLayout 工具条（Composer 内 objectName "composerToolbar"）
    function findToolbar(item) {
        return root.findNamed(item, "composerToolbar")
    }

    // 递归按 objectName 找可视子件（通用；placeholderOf/hint 探针共用）
    function findNamed(item, name) {
        if (item.objectName === name)
            return item
        for (let i = 0; i < item.children.length; i++) {
            const r = root.findNamed(item.children[i], name)
            if (r !== null)
                return r
        }
        return null
    }

    // ---- 根卡容纳面断言（controls mandate）：colLayout 管辖子树的全部可见
    // 子件 boundingRect 须落在根卡 rect 内（±1px 容差）。浮层（z ≥ 49：
    // outsideClose 49 / suggest 60）按设计越卡（drop-up 悬于转录区），不入断言；
    // 菜单/弹层是 Popup 挂窗口 overlay，不在 item 树，天然不入。
    function collectOverflow(item, issues) {
        for (let i = 0; i < item.children.length; i++) {
            const c = item.children[i]
            if (c.z >= 49)
                continue
            if (c.visible) {
                const r = c.mapToItem(composer, 0, 0, c.width, c.height)
                if (r.x < -1 || r.y < -1
                        || r.x + r.width > composer.width + 1
                        || r.y + r.height > composer.height + 1)
                    issues.push(c + " @" + Math.round(r.x) + "," + Math.round(r.y)
                        + " " + Math.round(r.width) + "x" + Math.round(r.height))
            }
            collectOverflow(c, issues)
        }
    }

    // 菜单帧（effortmenu=思考档位选择器 / lanemenu=发送道菜单）：开态 + 窗口内定位
    // 断言（选边由 popupAttachedTo 判定：Composer 贴 sheet 底部 → 菜单翻到触发钮
    // 上方，坐标恒在窗口界内），抓窗口层（Popup 挂 overlay 不在 sheet 树）。
    // accessmenu 随访问模式面退役（Phase 1 无审批/沙箱档）。
    // placeholder 探针（五轮评审 nit3：objectName 定位，插队子件不静默取错）
    function placeholderOf(inp) {
        for (let i = 0; i < inp.children.length; i++)
            if (inp.children[i].objectName === "composerPlaceholder")
                return inp.children[i]
        return null
    }
    // 模型弹层内容件（Popover.contentItem 树内 objectName "modelPicker"）：
    // 目录缺席空态断言用
    function pickerOf() {
        const host = composer.benchModelPopover.contentItem
        return host !== undefined && host !== null ? root.findNamed(host, "modelPicker") : null
    }
    function assertAndShootMenu(menuName) {
        // Popup 非 Item（不入 composer item children 树），经 bench 别名直取
        const menu = menuName === "laneMenu" ? composer.benchLaneMenu : composer.benchEffortMenu
        if (menu === undefined || menu === null) {
            root.assertLine("menu_found_" + menuName, false, "别名未找到")
            Qt.exit(1)
            return
        }
        // Popup.visible 为开态属性（open 是方法）；x/y 相对锚定钮（parentItem），
        // 窗口内判据按锚定钮场景坐标 + 相对偏移合成（翻面即 y 翻负的实证）
        const origin = menu.parent.mapToItem(null, 0, 0)
        const wx = origin.x + menu.x
        const wy = origin.y + menu.y
        const inWin = menu.visible && wx >= 0 && wy >= 0
            && wx + menu.width <= root.width + 1
            && wy + menu.height <= root.height + 1
        root.assertLine("menu_open_" + menuName, menu.visible, "visible=" + menu.visible)
        root.assertLine("menu_in_window_" + menuName, inWin,
            "wx=" + Math.round(wx) + " wy=" + Math.round(wy)
            + " w=" + Math.round(menu.width) + " h=" + Math.round(menu.height)
            + " win=" + root.width + "x" + root.height)
        // 抓帧上抛 main（窗口层 grabWindow 通路）：Popup 不在 item 树，
        // QML 侧抓不了窗口层；置位约定属性，main 轮询到后抓帧退出
        root.menuShotArmed = true
    }

    function runAssertAndShoot() {
        const input = composer.inputArea
        const ed = input.editor
        if (root.kind === "contain") {
            // 容纳面（mandate）：colLayout 子树全部可见子件不出根卡 + 多行增高
            // 链路（lineCount → implicitHeight 帽 280）
            console.log("DBG:", "sendSplit=" + composer.sendSplit,
                "sendStop=" + composer.sendStop,
                "sendSlotNat=" + Math.round(composer.sendSlotNat))
            const issues = []
            collectOverflow(composer, issues)
            // 溢出时附工具条各行宽明细（implicit/assigned 对，级判回归定位用）
            let detail = issues.length === 0 ? "all inside" : issues.join(" | ")
            if (issues.length > 0) {
                const names = []
                for (let i = 0; i < composer.children.length; i++) {
                    const c = composer.children[i]
                    if (c.objectName === "colLayoutHost" || c.children) {
                        // 定位 RowLayout（objectName 见 Composer 工具条）
                        const tb = findToolbar(c)
                        if (tb !== null) {
                            for (let k = 0; k < tb.children.length; k++) {
                                const it = tb.children[k]
                                names.push(Math.round(it.x) + ":" + Math.round(it.width) + (it.visible ? "v" : "h"))
                            }
                        }
                    }
                }
                detail += " toolbar[i/w] " + names.join(" ")
                detail += " flags lmicro=" + composer.levelMicro
                    + " mW=" + Math.round(composer.modelBtnWidth)
                    + " sSlot=" + Math.round(composer.sendSlotNat)
                    + " split=" + composer.sendSplit + " stop=" + composer.sendStop
                    + " g=" + composer.toolbarGaps
                    + " col=" + Math.round(composer.children[0].width)
            }
            root.assertLine("contain_children", issues.length === 0,
                detail + " [composer " + Math.round(composer.width) + "x"
                + Math.round(composer.height) + " col "
                + Math.round(composer.children[0] ? composer.children[0].width : -1) + "]")
            if (root.cfg.lines !== undefined) {
                // 行框取引擎实测 lineHeightPx()（评审三轮 D 泳道：生产高度链
                // 已去硬编码 21px 改 SCI_TEXTHEIGHT 实测）——台架期望随活面
                // 同源，判据语义不变：帽 280 / 底 34 / 行框×行数 + 2×vPad(6)
                const want = Math.min(280, Math.max(34,
                    ed.lineHeightPx * root.cfg.lines + 12))
                root.assertLine("multiline_height", input.implicitHeight === want,
                    "implicitHeight=" + input.implicitHeight + " want=" + want
                    + " lh=" + ed.lineHeightPx)
                // 卡高 = 输入区 + 工具条行(32) + 行距(6+2) + 上下 margin(16)
                root.assertLine("multiline_card_grows",
                    composer.height >= input.implicitHeight + 50
                        && composer.height <= input.implicitHeight + 60,
                    "composerH=" + Math.round(composer.height)
                    + " input=" + input.implicitHeight)
            }
            root.shoot()
            return
        }
        if (root.kind === "effortmenu" || root.kind === "lanemenu") {
            if (root.kind === "effortmenu")
                composer.toggleThinkingPicker()
            else
                composer.toggleLaneMenu()
            assertAndShootMenu(root.kind === "effortmenu" ? "effortMenu" : "laneMenu")
            return
        }
        if (root.kind === "empty") {
            // ① 空态：placeholder 可见且 caret 与其同基线（中心差 ≤ 3px）
            const ph = root.placeholderOf(input)
            const cur = ed.cursorRectangle
            const caretMid = cur.y + cur.height / 2 + input.vPad
            const phMid = ph.y + ph.height / 2
            root.assertLine("empty_caret_placeholder",
                ph.visible && Math.abs(caretMid - phMid) <= 3,
                "caretMid=" + caretMid + " phMid=" + phMid)
            root.assertLine("empty_state", ed.text === "" && !ed.composing,
                "text=" + JSON.stringify(ed.text))
            root.assertLine("empty_focus_forwarded", ed.activeFocus === true,
                "edActive=" + ed.activeFocus + " inputActive=" + input.activeFocus)
        } else if (root.kind === "suggest") {
            // ③ 输入中 suggest 锚定：弹层开且整体悬于光标顶边（drop-up）
            const sug = composer.suggestWidget
            const cur = ed.cursorRectangle
            const cursorScene = ed.mapToItem(null, cur.x, cur.y)
            const sugBottomScene = composer.mapToItem(null, 0, sug.y + sug.height).y
            root.assertLine("suggest_open", sug.open && sug.items.length > 0,
                "open=" + sug.open + " items=" + sug.items.length)
            root.assertLine("suggest_anchor_above",
                sugBottomScene <= cursorScene.y + 1,
                "sugBottom=" + sugBottomScene + " cursorY=" + cursorScene.y)
        } else if (root.kind === "ime") {
            // ④ IME 合成组合态：composing 置位、placeholder 让位、preedit 画布
            root.assertLine("ime_composing_on", input.composing === true,
                "composing=" + input.composing)
            root.assertLine("ime_ph_hidden", !root.placeholderOf(input).visible,
                "phVisible=" + root.placeholderOf(input).visible)
        } else if (root.kind === "mono") {
            // ⑤ 行高落地：行框 21px ±1（14 × 1.5；EditorView lineHeightPx
            // 实测，editor 台架同口径）
            root.assertLine("mono_line_height", Math.abs(ed.lineHeightPx - 21) <= 1,
                "lineHeightPx=" + ed.lineHeightPx)
        } else if (root.kind === "toolbar") {
            // ⑥ 工具条 G2 面：busy 发送区三态（split/stop）+ 思考档位/当前模型读会话
            //（thinkingLevel 视图注入 high；模型目录缺席 → 标签回落路由键段）
            root.assertLine("toolbar_busy_row",
                composer.busy && (composer.sendSplit || composer.sendStop)
                    && composer.sendSlotNat === (composer.sendSplit ? 56 : 32),
                "busy=" + composer.busy + " split=" + composer.sendSplit
                    + " stop=" + composer.sendStop + " slot=" + composer.sendSlotNat)
            root.assertLine("toolbar_effort_model",
                composer.thinkingLevel === "high" && composer.currentModelProvider !== ""
                    && composer.currentModelLabel.indexOf("faux") >= 0,
                "thinkingLevel=" + composer.thinkingLevel
                    + " provider=" + composer.currentModelProvider
                    + " label=" + composer.currentModelLabel)
        } else if (root.kind === "outside") {
            // ⑦ 外点收起：面板开（目录缺席 = 空态 + 登录入口）→ main 于 900ms
            // 投递面板外真鼠标事件 → 面板收起；收起断言等投递落定后再取（1200ms）
            const opened = composer.modelPickerOpen
            root.assertLine("outside_pre", opened, "modelPickerOpen=" + opened)
            const picker = root.pickerOf()
            const rows = picker !== null && picker.rows !== undefined ? picker.rows.length : -1
            root.assertLine("outside_empty_catalog", rows === 0,
                "rows=" + rows + "（模型目录缺席 → 空态清单）")
            const hint = picker !== null ? root.findNamed(picker, "modelPickerEmptyHint") : null
            root.assertLine("outside_empty_hint",
                hint !== null && hint.visible,
                "hint=" + (hint !== null ? hint.visible : "null"))
            closeCheck.interval = 1200
            closeCheck.restart()
            return
        }
        root.shoot()
    }

    Timer {
        id: closeCheck
        interval: 250
        onTriggered: {
            const closed = !composer.modelPickerOpen
            root.assertLine("outside_click_closes", closed,
                "modelPickerOpen=" + composer.modelPickerOpen)
            root.shoot()
        }
    }
    // 外点轮询兜底：clickAt 投递窗口与轮询竞速时以收起结果为准（真收起才过）
    Timer {
        id: outsidePoll
        running: root.outsideArmed
        interval: 100
        repeat: true
        onTriggered: if (root.outsideArmed && !composer.modelPickerOpen) {
            root.outsideArmed = false
            root.assertLine("outside_poll_closed", true, "modelPickerOpen=false")
        }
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
        if (!stage.grabToImage(done))
            Qt.exit(1)
    }
}
