// Composer 浮层回归（qmltestrunner）：思考档位菜单 / 模型清单 / 用量气泡 / 登录卡
// 都是锚定触发钮的 Popup（Composer 恒贴 sheet 底部，下方没有空间）。
//   1) PopupAnchor 选边纯函数；
//   2) 档位菜单 / 发送道菜单翻到触发钮上方（不盖钮、不出窗），再点触发钮收起，
//      外点 / Esc 收起；
//   3) 模型弹层右缘对齐模型钮、底缘贴钮顶，高度随内容、按上方净空封顶；空目录态
//      引导 + 通用登录入口（loginRequested → 登录卡弹层）；
//   4) 用量气泡同构锚定 + 数值读 conversation（录制回放）；
//   5) 弹层内容根承 Dialog 无障碍语义；过滤词不跨开关持久；
//   6) 工具条右簇 上下文用量（icon）/ 档位 / 模型 / 发送；busy 态三态（split/停止）。
//   7) 无模型门控（ModelGate）：会话未选模型时全部发送入口拦下（开选择器 + 提示
//      「先选择模型」，草稿保留；斜杠命令不受拦）；模型钮「选择模型」警示装；
//      空目录态诊断行（catalogDiagnosis 透传）。
// busy / inbox 来自 piano-harness/mock 录制回放（PianoReplay.load + replayStep），
// 无 sidecar 进程。模型目录在测试内为 null（PianoModelModel 不可创建、进程装配
// 不入 qmltest）：清单空态 + 登录入口可测，分组行渲染由台架/真机验收（报告注明）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 720
    height: 900

    // 净空不足的对照窗（高 320）：模型弹层按上方净空封顶、清单视口内滚动
    Window {
        id: shortWindow
        width: 720
        height: 320
        visible: true

        Item {
            anchors.fill: parent

            Composer {
                id: shortComp
                width: 680
                anchors.bottom: parent.bottom
            }
        }
    }

    // 生产 Composer（底缘锚定照生产 sheet 装配惯例）
    Composer {
        id: comp
        width: 680
        anchors.bottom: parent.bottom
    }

    SignalSpy { id: composeSpy; target: comp; signalName: "compose" }
    SignalSpy { id: stopSpy; target: comp; signalName: "stopRequested" }
    SignalSpy { id: focusQueueSpy; target: comp; signalName: "focusQueueRequested" }

    // 录制回放会话：chat 前一步 = busy 在场；queue 前五步 = busy + 收件箱 4 行
    readonly property url chatRecording: Qt.resolvedUrl("../../piano-harness/mock/chat.json")
    readonly property url queueRecording: Qt.resolvedUrl("../../piano-harness/mock/queue.json")

    // busy 会话（chat 事件 0：pi.live.run 在场）
    function busyConversation() {
        const conv = PianoReplay.load(root.chatRecording, root)
        conv.replayStep()
        return conv
    }

    // busy + 收件箱 4 行会话（queue 事件 0–4）
    function queuedConversation() {
        const conv = PianoReplay.load(root.queueRecording, root)
        for (let i = 0; i < 5; i++)
            conv.replayStep()
        return conv
    }

    // ---- 探针与判据（根作用域拿不到 TestCase 方法：断言件以 tc 传入）----
    // Popup 非 Item：parent 为触发钮，x/y 相对它——按触发钮场景坐标合成窗口系矩形
    function popupSceneRect(p) {
        const o = p.parent.mapToItem(null, 0, 0)
        return Qt.rect(o.x + p.x, o.y + p.y, p.width, p.height)
    }
    function sceneRect(it) {
        const p = it.mapToItem(null, 0, 0)
        return Qt.rect(p.x, p.y, it.width, it.height)
    }
    function near(tc, a, b, what) {
        tc.verify(Math.abs(a - b) <= 0.5, what + ": " + a + " vs " + b)
    }
    function closeAll(c) {
        c.closeModelPicker()
        c.closeUsageBubble()
        c.benchEffortMenu.close()
        c.benchLoginPopover.close()
    }
    function clickItem(tc, it) {
        tc.mouseClick(it, it.width / 2, it.height / 2)
        tc.wait(250) // 入场过渡 + 排版
    }
    function openPicker(tc, c) {
        c.openModelPicker()
        tc.tryVerify(function() { return c.modelPickerOpen }, 500)
        tc.wait(250)
        return c.benchModelPopover
    }
    // 上方锚定的共同判据：parent 即触发钮、底缘贴其顶缘 − gap、不出窗
    function assertAboveTrigger(tc, p, anchor, win) {
        const pr = popupSceneRect(p)
        tc.compare(p.parent, anchor, "锚定关系：parent 即触发钮")
        near(tc, pr.y + pr.height, sceneRect(anchor).y - comp.popoverGap, "底缘贴触发钮顶缘")
        tc.verify(pr.y >= 0, "不出窗顶：" + pr.y)
        tc.verify(pr.x >= 0 && pr.x + pr.width <= win.width, "横向不出窗")
    }
    function assertMenuAbove(tc, openMenu, menu, btnName, alignRight) {
        openMenu()
        tc.tryVerify(function() { return menu.visible }, 500)
        const btn = tc.findChild(comp, btnName)
        assertAboveTrigger(tc, menu, btn, root)
        const wantX = alignRight ? sceneRect(btn).x + btn.width - menu.width : sceneRect(btn).x
        near(tc, popupSceneRect(menu).x, wantX, alignRight ? "右缘对齐触发钮" : "左缘对齐触发钮")
    }
    // 隐宽量尺的对照量具（与 ModelPicker 同样本、同字体档）
    TextMetrics {
        id: cjkRulerProbe
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: "一二三四五六七八九十壹贰叁肆伍"
    }

    TestCase {
        name: "PopupAnchor"

        function test_below_when_room() {
            compare(PopupAnchor.opensAbove(100, 300, 28, 4, 900), false, "下方放得下")
        }

        function test_above_when_no_room_below() {
            compare(PopupAnchor.opensAbove(100, 868, 28, 4, 900), true, "下方差 100，上方净空足")
        }

        function test_roomier_side_when_neither_fits() {
            compare(PopupAnchor.opensAbove(500, 250, 28, 4, 700), false, "下方余量更大")
            compare(PopupAnchor.opensAbove(500, 450, 28, 4, 700), true, "上方余量更大")
        }

        function test_rooms() {
            compare(PopupAnchor.roomAbove(250, 4), 246)
            compare(PopupAnchor.roomAbove(2, 4), 0, "下限 0")
            compare(PopupAnchor.roomBelow(300, 28, 4, 900), 568)
            compare(PopupAnchor.roomBelow(868, 28, 4, 900), 0, "下限 0")
        }
    }

    TestCase {
        name: "MenuAnchoring"

        function cleanup() {
            closeAll(comp)
            comp.conversation = null
            comp.inputArea.clear()
            comp.width = 680
        }

        function test_thinking_menu_flip_above_trigger() {
            assertMenuAbove(this, comp.toggleThinkingPicker, comp.benchEffortMenu,
                            "thinkingLevelButton")
        }

        function test_trigger_click_toggles_menu() {
            const btn = findChild(comp, "thinkingLevelButton")
            const menu = comp.benchEffortMenu
            clickItem(this, btn)
            tryVerify(function() { return menu.visible }, 500, "点触发钮打开")
            clickItem(this, btn)
            verify(!menu.visible, "再点触发钮收起")
        }

        function test_outside_click_and_escape_close() {
            comp.toggleThinkingPicker()
            tryVerify(function() { return comp.benchEffortMenu.visible }, 500)
            mouseClick(root, 400, 100)
            tryVerify(function() { return !comp.benchEffortMenu.visible }, 500, "外点收起")
            comp.toggleThinkingPicker()
            tryVerify(function() { return comp.benchEffortMenu.visible }, 500)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.benchEffortMenu.visible }, 500, "Esc 收起")
        }


    }

    TestCase {
        name: "ModelPopover"

        function cleanup() {
            closeAll(comp)
            closeAll(shortComp)
        }

        function test_popover_anchored_to_model_button() {
            const pop = openPicker(this, comp)
            const btn = findChild(comp, "modelPickerButton")
            assertAboveTrigger(this, pop, btn, root)
            const pr = popupSceneRect(pop)
            const br = sceneRect(btn)
            verify(pr.x <= br.x + br.width && pr.x + pr.width >= br.x,
                "弹层与模型钮水平重叠（贴钮上方）")
            // 隐宽 = max(15 汉字实测宽, 15 em) + 行左右内衬：真 CJK 字体下两者同值；
            // 缺 CJK 字体的环境样本落 tofu（宽不足 1em），由下限兜底不塌缩
            const picker = findChild(comp, "modelPicker")
            compare(picker.implicitWidth,
                Math.max(Math.ceil(cjkRulerProbe.advanceWidth), 15 * Theme.uiLg) + 20, "隐宽随量尺")
            near(this, pop.width, picker.implicitWidth + 2 * pop.padding, "弹层宽随内容")
            near(this, pop.height, pop.implicitHeight, "高度随内容")
        }

        function test_empty_state_shows_login_guidance() {
            const pop = openPicker(this, comp) // 目录空态
            const hint = findChild(comp, "modelPickerEmptyHint")
            verify(hint !== null && hint.visible, "空态引导可见")
            verify(hint.text.indexOf("登录") >= 0, "空态引导指向登录")
            const entry = findChild(comp, "modelLoginAny")
            verify(entry !== null && entry.visible, "通用登录入口可见")
            const pr = popupSceneRect(pop)
            const er = sceneRect(entry)
            verify(er.y >= pr.y && er.y + er.height <= pr.y + pr.height, "登录入口落在弹层内")
        }

        function test_login_entry_opens_login_card() {
            openPicker(this, comp)
            const picker = findChild(comp, "modelPicker")
            loginSpy.target = picker
            loginSpy.clear()
            const entry = findChild(comp, "modelLoginAny")
            mouseClick(entry, entry.width / 2, entry.height / 2)
            compare(loginSpy.count, 1, "通用入口 loginRequested(\"\")")
            compare(loginSpy.signalArguments[0][0], "")
            tryVerify(function() { return comp.loginCardOpen }, 500, "登录卡弹层随开")
            verify(!comp.modelPickerOpen, "开登录卡即收模型弹层")
        }

        function test_openLogin_preselects_provider() {
            comp.openLogin("zhipu")
            tryVerify(function() { return comp.loginCardOpen }, 500)
            const card = findChild(comp, "loginCard")
            verify(card !== null, "登录卡可达")
            compare(card.selectedProvider, "zhipu", "预选 provider 落卡")
            compare(card.phase, "method", "预选直达方式选择")
            // qmltest findChild 不穿 Popup 链找深层行探针：从卡内起 search
            const apiKey = findChild(card, "loginMethod_api_key")
            verify(apiKey !== null && apiKey.visible, "api_key 方式恒在")
            verify(findChild(card, "loginMethod_oauth") === null,
                   "目录缺席（oauth 支持位不可知）不出 oauth 方式")
        }

        function test_trigger_click_toggles() {
            const btn = findChild(comp, "modelPickerButton")
            clickItem(this, btn)
            tryVerify(function() { return comp.modelPickerOpen }, 500, "点触发钮打开")
            clickItem(this, btn)
            tryVerify(function() { return !comp.modelPickerOpen }, 500, "再点触发钮收起")
        }

        function test_escape_closes() {
            openPicker(this, comp)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.modelPickerOpen }, 500, "Esc 收起")
        }

        function test_search_focus_and_typing() {
            openPicker(this, comp)
            const search = findChild(comp, "modelPickerSearch")
            verify(search.activeFocus, "开弹后焦点在搜索框")
            keyClick(Qt.Key_A)
            keyClick(Qt.Key_N)
            compare(search.text, "an", "直接敲字进搜索框")
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.modelPickerOpen }, 500, "搜索框内 Esc 仍收起")
        }

        function test_filter_resets_on_reopen() {
            openPicker(this, comp)
            keyClick(Qt.Key_A)
            keyClick(Qt.Key_N)
            wait(50)
            compare(findChild(comp, "modelPickerSearch").text, "an")
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.modelPickerOpen }, 500)
            openPicker(this, comp)
            compare(findChild(comp, "modelPickerSearch").text, "", "过滤词不跨开关持久")
        }

        function test_popover_has_dialog_a11y_role() {
            const pop = openPicker(this, comp)
            // Popup 自身不是 Item：Dialog 语义壳落在内容宿主（内容件的祖父）
            const host = findChild(comp, "modelPicker").parent.parent
            compare(host.Accessible.role, Accessible.Dialog, "内容宿主承 Dialog 语义")
            compare(host.Accessible.name, "模型选择")
            compare(host.parent, pop.contentItem, "宿主挂在 Popup 内容根下")
            comp.openUsageBubble()
            const bubbleHost = findChild(comp, "usageBubble").parent.parent
            compare(bubbleHost.Accessible.role, Accessible.Dialog)
            compare(bubbleHost.Accessible.name, "本会话用量")
        }

        function test_popover_background_fills_popup() {
            const pop = openPicker(this, comp)
            // 底板随弹层铺满（离屏 window grab 不出 layer 投影，几何在此兜底断言）
            near(this, pop.background.width, pop.width, "底板宽 = 弹层宽")
            near(this, pop.background.height, pop.height, "底板高 = 弹层高")
        }

        function test_height_capped_to_room_above() {
            const pop = openPicker(this, shortComp)
            assertAboveTrigger(this, pop, findChild(shortComp, "modelPickerButton"),
                               shortWindow.contentItem)
            verify(pop.height <= pop.implicitHeight, "高度按净空封顶：" + pop.height)
        }
    }

    TestCase {
        name: "ModelGate"

        function cleanup() {
            closeAll(comp)
            comp.conversation = null
            comp.inputArea.clear()
            comp.catalogDiagnosis = ""
            composeSpy.clear()
            focusQueueSpy.clear()
            commandSpy.clear()
        }

        // 无模型会话：chat 录制 + handleFrame 删 pi.agent.model（modelId → ""）
        function modellessConversation() {
            const conv = PianoReplay.load(root.chatRecording, root)
            conv.handleFrame({ event: "view", ops: [["d", ["docs", "pi.agent", "model"]]] })
            return conv
        }

        // 发送钮/车道菜单共同走 fire()：无模型拦下 → 不 compose、开选择器、
        // 内联提示「先选择模型」、草稿保留
        function test_send_blocked_and_picker_opened() {
            comp.conversation = modellessConversation()
            verify(comp.needsModel, "无模型门控态在场")
            comp.insertText("你好")
            wait(50)
            composeSpy.clear()
            comp.fire("followUp")
            compare(composeSpy.count, 0, "无模型不 compose")
            tryVerify(function() { return comp.modelPickerOpen }, 500, "拦下即开模型选择器")
            const hint = findChild(comp, "composerGateHint")
            tryCompare(hint, "visible", true)
            compare(hint.text, "先选择模型", "门控提示指向选模型")
            compare(comp.inputArea.text, "你好", "草稿保留待选模型后重发")
        }

        // 空闲态键盘 Enter 同走 fire()，同样拦下
        function test_keyboard_enter_blocked_when_idle() {
            comp.conversation = modellessConversation()
            comp.insertText("你好")
            wait(50)
            comp.focusInput()
            tryVerify(function() { return comp.inputArea.activeFocus }, 500)
            composeSpy.clear()
            keyClick(Qt.Key_Return)
            compare(composeSpy.count, 0, "空闲 Enter 同拦")
            verify(comp.modelPickerOpen, "Enter 拦下开选择器")
        }

        // 队首定位（busy + 空草稿 + 无修饰 Enter）同拦：不 sendNow、开选择器
        function test_fast_track_blocked_without_model() {
            const conv = queuedConversation()
            conv.handleFrame({ event: "view", ops: [["d", ["docs", "pi.agent", "model"]]] })
            comp.conversation = conv
            comp.inputArea.clear()
            comp.focusInput()
            tryVerify(function() { return comp.inputArea.activeFocus }, 500)
            compare(comp.queueHeadId, "12", "队首在场")
            focusQueueSpy.clear()
            keyClick(Qt.Key_Return)
            compare(focusQueueSpy.count, 0, "队首定位 无模型不上抛 sendNow")
            compare(composeSpy.count, 0)
            verify(comp.modelPickerOpen, "队首定位 拦下同样开选择器")
        }

        // 斜杠命令不依赖模型，不受拦（compose 仍为 0）
        function test_slash_command_not_blocked() {
            comp.conversation = modellessConversation()
            comp.insertText("/help")
            wait(50)
            comp.fire("followUp")
            compare(commandSpy.count, 1, "斜杠命令照常上抛")
            compare(commandSpy.signalArguments[0][0], "help")
            compare(composeSpy.count, 0)
            verify(!comp.modelPickerOpen, "斜杠命令不开选择器")
        }

        // 录制会话自带模型：行为不变（compose 照发、清框、不开选择器）
        function test_send_unchanged_with_model() {
            const conv = PianoReplay.load(root.chatRecording, root)
            conv.replayAll()
            comp.conversation = conv
            verify(!comp.needsModel, "录制会话自带模型")
            comp.insertText("你好")
            wait(50)
            composeSpy.clear()
            comp.fire("followUp")
            compare(composeSpy.count, 1, "有模型照常发送")
            verify(!comp.modelPickerOpen, "不开选择器")
            compare(comp.inputArea.text, "", "发送清框")
        }

        // 模型钮警示装：无模型读「选择模型」+ 工具条注意色（Theme.warn）
        function test_model_button_warns_when_no_model() {
            comp.conversation = modellessConversation()
            wait(50)
            const label = findChild(comp, "modelPickerButtonLabel")
            verify(label.visible)
            compare(label.text, "选择模型", "无模型模型钮读「选择模型」")
            compare(label.color, Theme.warn, "无模型警示色（工具条注意色）")
        }

        // 空目录态诊断行：文案透传、位于登录引导之上、空诊断不占位
        function test_empty_state_shows_diagnosis() {
            comp.catalogDiagnosis =
                "未找到凭据文件 /tmp/auth.json——在下方登录一个 provider（与 pi CLI / zu 共用）"
            openPicker(this, comp)
            const dx = findChild(comp, "modelPickerEmptyDiagnosis")
            verify(dx !== null && dx.visible, "诊断行可见")
            compare(dx.text, comp.catalogDiagnosis, "诊断文案透传")
            compare(dx.wrapMode, Text.WordWrap, "长路径换行")
            const hint = findChild(comp, "modelPickerEmptyHint")
            verify(hint.visible && hint.y >= dx.y + dx.height, "诊断在登录引导之上")
            comp.catalogDiagnosis = ""
            verify(!dx.visible && hint.y <= dx.y + 0.5, "空诊断不占位，引导回标题下方")
        }
    }

    TestCase {
        name: "UsageBubblePopover"

        function cleanup() {
            closeAll(comp)
            comp.conversation = null
        }

        function test_bubble_anchored_to_usage_button() {
            comp.openUsageBubble()
            tryVerify(function() { return comp.usageBubbleOpen }, 500)
            wait(250)
            const pop = comp.benchUsagePopover
            verify(pop !== null, "Popover 对象可达")
            const btn = findChild(comp, "contextUsageButton")
            assertAboveTrigger(this, pop, btn, root)
            near(this, popupSceneRect(pop).x + popupSceneRect(pop).width,
                sceneRect(btn).x + sceneRect(btn).width,
                "右缘对齐「上下文」钮（钮在工具条右簇，左缘对齐会越窗）")
            const bubble = findChild(comp, "usageBubble")
            verify(bubble !== null && bubble.visible, "内容件经 Popup 可达")
            near(this, pop.height, pop.implicitHeight, "高度随内容")
        }

        function test_bubble_reads_recording_usage() {
            // 数值面读 conversation（chat 录制收尾用量：output 38 / cacheWrite 1458）。
            // qmltest findChild 不穿 Popup 链找深层行探针：从内容件 usageBubble 起 search
            comp.conversation = PianoReplay.load(root.chatRecording, root)
            comp.conversation.replayAll()
            comp.openUsageBubble()
            tryVerify(function() { return comp.usageBubbleOpen }, 500)
            const bubble = findChild(comp, "usageBubble")
            verify(bubble !== null, "内容件可达")
            const out = findChild(bubble, "usageValue_1")
            const cw = findChild(bubble, "usageValue_3")
            verify(out !== null && cw !== null, "用量行探针可达")
            compare(out.text, "38", "输出 tokens 直读 conversation")
            compare(cw.text, "1,458", "缓存写 tokens 千分位")
            const model = findChild(bubble, "usageModelLine")
            verify(model !== null && model.visible)
            verify(model.text.indexOf("faux \u00b7 faux-1") >= 0, "模型行 = provider · modelId")
        }

        function test_bubble_mutually_exclusive_with_model_picker() {
            comp.openUsageBubble()
            comp.openModelPicker()
            verify(!comp.usageBubbleOpen, "开模型弹层即收气泡")
            verify(comp.modelPickerOpen)
            comp.openUsageBubble()
            verify(!comp.modelPickerOpen, "开气泡即收模型弹层")
            verify(comp.usageBubbleOpen)
        }
    }

    TestCase {
        name: "ToolbarLayout"

        function cleanup() {
            closeAll(comp)
            comp.conversation = null
            comp.inputArea.clear()
            composeSpy.clear()
            stopSpy.clear()
            focusQueueSpy.clear()
        }

        function test_keyboard_only_toolbar() {
            comp.conversation = busyConversation()
            comp.inputArea.text = "草稿"
            verify(findChild(comp, "sendButton") === null)
            verify(findChild(comp, "sendSplitButton") === null)
            verify(findChild(comp, "stopButton") === null)
            const model = findChild(comp, "modelPickerButton")
            const effort = findChild(comp, "thinkingLevelButton")
            verify(!!model)
            verify(!!effort)
            tryVerify(() => sceneRect(model).x < sceneRect(effort).x)
        }

        function test_stop_needs_two_ctrl_c() {
            comp.conversation = busyConversation()
            comp.inputArea.text = "草稿"
            comp.focusInput()
            tryCompare(comp.inputArea, "activeFocus", true)
            const primary = Qt.ControlModifier // mac 物理 ⌘ / 其它平台 Ctrl
            keyClick(Qt.Key_C, primary)
            compare(stopSpy.count, 0)
            keyClick(Qt.Key_C, primary)
            tryCompare(stopSpy, "count", 1)
            compare(comp.inputArea.text, "草稿")
        }

        function test_selection_copies_without_arming_stop() {
            comp.conversation = busyConversation()
            comp.inputArea.text = "选中这段"
            comp.focusInput()
            tryCompare(comp.inputArea, "activeFocus", true)
            comp.inputArea.selectAll()
            stopSpy.clear()
            const primary = Qt.ControlModifier // mac 物理 ⌘ / 其它平台 Ctrl
            keyClick(Qt.Key_C, primary)
            compare(stopSpy.count, 0, "有选区时 ⌘/Ctrl+C 让位原生复制")
            comp.inputArea.clear()
            keyClick(Qt.Key_C, primary)
            compare(stopSpy.count, 0, "第一次无选区仅进入确认态")
            const hint = findChild(comp, "stopHint")
            verify(hint !== null && hint.visible)
            verify(hint.text.indexOf(Qt.platform.os === "osx" ? "⌘C" : "Ctrl+C") >= 0,
                   "确认提示使用平台快捷键")
            keyClick(Qt.Key_C, primary)
            compare(stopSpy.count, 1)
        }

        function test_suggest_open_click_editor_closes_and_keeps_toolbar_usable() {
            comp.conversation = null
            closeAll(comp)
            comp.inputArea.clear()
            comp.focusInput()
            tryVerify(function() { return comp.inputArea.activeFocus }, 500)
            const ed = comp.inputArea.editor
            const sug = comp.suggestWidget
            // 两行文本：点击第二行（非斜杠命令行）既移光标又不再触发补全
            ed.text = "/model\nhello"
            ed.cursorPosition = 1
            tryVerify(function() { return sug.open }, 500, "suggest 开")
            // 一次点击编辑器：先关弹层，再由编辑器落光标（outsideClose 不再吞）
            mouseClick(comp.inputArea, comp.inputArea.width - 8, comp.inputArea.height - 6)
            tryVerify(function() { return !sug.open }, 500, "点编辑器关闭 suggest")
            tryVerify(function() { return ed.cursorPosition > 1 }, 500,
                       "同一次点击落光标（不被外点层吞）")
            // 工具栏按钮不被外点层吞：suggest 开态点档位钮仍可开菜单
            comp.inputArea.clear()
            comp.focusInput()
            tryVerify(function() { return comp.inputArea.activeFocus }, 500)
            ed.text = "/"
            ed.cursorPosition = 1
            tryVerify(function() { return sug.open }, 500)
            const effortBtn = findChild(comp, "thinkingLevelButton")
            clickItem(this, effortBtn)
            tryVerify(function() { return comp.benchEffortMenu.visible }, 500,
                       "工具栏按钮仍可用")
            closeAll(comp)
            comp.inputArea.clear()
        }

        function test_history_popup_closes_when_window_deactivates() {
            comp.conversation = null
            closeAll(comp)
            comp.toggleHistory()
            tryVerify(function() { return comp.benchHistoryPopover.visible }, 500, "历史弹层打开")
            // 窗口失活（切应用 / 切别的窗口）：弹层自动收起
            comp.hostDeactivated() // 窗口失活 / 应用退后台的共用收口
            tryVerify(function() { return !comp.benchHistoryPopover.visible }, 500,
                       "窗口失活后历史弹层收起")
            // 回焦后重新打开仍正常；Esc 照常收起
            comp.toggleHistory()
            tryVerify(function() { return comp.benchHistoryPopover.visible }, 500)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.benchHistoryPopover.visible }, 500, "Esc 收起")
        }

        function test_history_popup_closes_when_clicking_editor() {
            comp.conversation = null
            closeAll(comp)
            comp.inputArea.text = "hello world hello world"
            comp.inputArea.cursorPosition = 0
            comp.focusInput()
            tryVerify(function() { return comp.inputArea.activeFocus }, 500)
            comp.toggleHistory()
            tryVerify(function() { return comp.benchHistoryPopover.visible }, 500, "历史弹层打开")
            // 点编辑器：history/graph 弹层锚的是整个输入区（Popup.parent），
            // CloseOnPressOutsideParent 不会收它——必须由编辑器按下路径收起
            mouseClick(comp.inputArea, comp.inputArea.width - 8, comp.inputArea.height / 2)
            tryVerify(function() { return !comp.benchHistoryPopover.visible }, 500,
                       "点输入框收起历史弹层")
            tryVerify(function() { return comp.inputArea.editor.cursorPosition > 0 }, 500,
                       "同一次点击仍落到编辑器（光标移位，不被吞）")
        }

        function test_empty_input_focuses_queue_head() {
            const conv = queuedConversation()
            verify(conv.busy, "回放中 busy 在场")
            compare(conv.inbox.count, 4, "收件箱 4 行在场")
            comp.conversation = conv
            comp.inputArea.clear()
            comp.focusInput()
            tryVerify(function() { return comp.inputArea.activeFocus }, 500)
            compare(comp.queueHeadId, "12", "队首 id = inbox 首行 submissionId")
            focusQueueSpy.clear()
            keyClick(Qt.Key_Return)
            compare(focusQueueSpy.count, 1, "队首定位 上抛 focusQueueRequested")
            compare(focusQueueSpy.signalArguments[0][0], "12")
            compare(composeSpy.count, 0, "队首定位 不走 compose")
        }
    }

    TestCase {
        name: "ModelButtonLabel"

        function cleanup() {
            comp.width = 680
        }

        function test_label_falls_back_without_models() {
            comp.width = 1000
            wait(50)
            const label = findChild(comp, "modelPickerButtonLabel")
            verify(label.visible)
            compare(label.text, "", "无目录无会话 → 模型段为空")
            verify(!label.truncated && label.width >= label.implicitWidth, "当前模型标签不省略")
        }

        function test_label_from_conversation_model() {
            comp.width = 1000
            comp.conversation = PianoReplay.load(root.chatRecording, root)
            comp.conversation.replayAll()
            wait(50)
            const provider = findChild(comp, "modelPickerButtonProvider")
            const label = findChild(comp, "modelPickerButtonLabel")
            // 原型读数行拆两段：provider（info 色）+ 「· model」
            compare(provider.text, "faux", "provider 段")
            compare(label.text, "\u00b7 faux-1", "model 段 = · modelId（目录缺席兜底）")
            comp.conversation = null
        }
    }

    SignalSpy {
        id: loginSpy
        target: null
        signalName: "loginRequested"
    }

    SignalSpy {
        id: commandSpy
        target: comp
        signalName: "commandRequested"
    }
}
