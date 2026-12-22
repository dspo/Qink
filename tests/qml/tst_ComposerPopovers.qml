// Composer 浮层回归（qmltestrunner）：菜单 / 模型清单 / 用量气泡都是锚定触发钮的
// Popup（Composer 恒贴 sheet 底部，下方没有空间）。
//   1) PopupAnchor 选边纯函数；
//   2) 三菜单翻到触发钮上方（不盖钮、不出窗），再点触发钮收起，外点 / Esc 收起；
//   3) 模型弹层右缘对齐模型钮、底缘贴钮顶，高度随内容、按上方净空封顶，切来源
//      增高时底缘不漂移；
//   4) 模型行双行面不出行框（第二行不再下溢邻行），行名称字号与菜单项同档；
//   5) 用量气泡同构锚定；模型钮标签在放得下时不省略；
//   6) 弹层内容根承 Dialog 无障碍语义；过滤词不跨开关持久；
//   7) 隐宽约 15 汉字、超宽文案裁掉；第二行 = 能力标签 · 上下文（K / M）；
//   8) 工具条左簇只留访问模式，右簇 上下文用量（icon）/ effort / 模型 / 发送。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 720
    height: 900

    // mock port（opLink 注入缝）：记录 setModel 调用
    QtObject {
        id: mockPort
        property var modelCalls: []
        function setModel(provider, modelId) {
            mockPort.modelCalls.push(provider + "/" + modelId)
        }
    }

    // 净空不足的对照窗（高 320）：模型弹层按上方净空封顶、清单视口内滚动。封顶隐高
    //= 6 行视口帽 + 分段 + 搜索 + 内衬，随字体度量浮动（约 320–345），窗口须矮到放不下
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

    // 生产 Composer（底缘锚定照 ThinkingSheet 装配）
    Composer {
        id: comp
        width: 680
        anchors.bottom: parent.bottom
        opLink: mockPort
    }

    SignalSpy { id: composeSpy; target: comp; signalName: "compose" }
    SignalSpy { id: stopSpy; target: comp; signalName: "stopRequested" }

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
    function sceneBottom(p) {
        const r = popupSceneRect(p)
        return r.y + r.height
    }
    // n 个模型：前一半 zhipu、后一半 anthropic（分组按 provider 连续段），首个为 current
    function models(n) {
        const out = []
        for (let i = 0; i < n; i++)
            out.push({ provider: i < Math.floor(n / 2) ? "zhipu" : "anthropic", id: "m" + i,
                       name: "Model " + i,
                       contextWindow: 200000, reasoning: true, current: i === 0 })
        return out
    }
    function seed(c, n) {
        c.piModels = models(n)
        c.piCurrent = "zhipu/m0"
        c.modelSource = "pi"
    }
    function closeAll(c) {
        c.closeModelPicker()
        c.closeUsageBubble()
        c.benchAccessMenu.close()
        c.benchEffortMenu.close()
        c.benchLaneMenu.close()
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
    // Quick Test 无 findChildren：沿可视子树收集行探针
    function rowsIn(it, out) {
        for (let i = 0; i < it.children.length; i++) {
            const c = it.children[i]
            if (c.objectName === "modelPickerRow")
                out.push(c)
            rowsIn(c, out)
        }
        return out
    }
    function pickerRows(tc, c) {
        return rowsIn(tc.findChild(c, "modelPicker"), [])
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
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: "一二三四五六七八九十壹贰叁肆伍"
    }
    // 字号对照探针：真实菜单项的标签（模型行名称须与它同档）
    StyledMenu {
        id: probeMenu

        StyledMenuItem {
            id: probeItem
            text: "probe"
        }
    }
    function findTextIn(item, text) {
        for (let i = 0; i < item.children.length; i++) {
            const c = item.children[i]
            if (c.text === text) return c
            if (c.children && c.children.length > 0) {
                const deep = findTextIn(c, text)
                if (deep !== null) return deep
            }
        }
        return null
    }
    function probeItemLabel() {
        // StyledMenuItem 内容件改为 Item（labelRow + 右对齐 shortcutText 尾标）：
        // 递归找 label Text（text === "probe"）。
        return findTextIn(probeItem.contentItem, "probe")
    }
    function assertRowContained(tc, row) {
        const picker = tc.findChild(comp, "modelPicker")
        tc.compare(row.height, picker.rowHeight, "行高单源")
        const lines = row.contentItem.children
        tc.compare(lines.length, 2)
        // 内容件落在行内衬处；两行文字（字体自然行高）都不出行框（此前第二行下溢
        // 7px 压到邻行）。行高按「含 CJK 样本」量尺算、行高与文案无关：主字体行高不低于
        // CJK 回退的环境（macOS + Geist）余量为 0；主字体回退为系统字体的环境（本运行器）
        // CJK 行更高，纯拉丁文案的行余量为正——只允许出现在这个口径差内
        near(tc, row.contentItem.y, 5, "内容件距行顶 = 内衬")
        const top = row.contentItem.y
        tc.verify(lines[0].y >= 0 && top + lines[1].y + lines[1].height <= row.height, "两行不出行框")
        const slack = row.height - (top + row.contentItem.implicitHeight + row.bottomPadding)
        tc.verify(slack >= 0 && slack <= 4, "余量在口径差内：" + slack)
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
            comp.busy = false
            comp.inputArea.clear()
            comp.width = 680
        }

        function test_menus_flip_above_trigger() {
            assertMenuAbove(this, comp.toggleAccessMenu, comp.benchAccessMenu, "accessModeButton")
            assertMenuAbove(this, comp.toggleEffortMenu, comp.benchEffortMenu, "effortButton")
            near(this, comp.benchAccessMenu.background.width, comp.benchAccessMenu.width, "菜单底板铺满")
            // 发送道菜单仅 busy+草稿（split caret 触发）可见/可开，右缘对齐、上翻
            comp.busy = true
            comp.inputArea.text = "草稿"
            wait(50)
            assertMenuAbove(this, comp.toggleLaneMenu, comp.benchLaneMenu, "sendSplitCaret", true)
        }

        function test_trigger_click_toggles_menu() {
            const btn = findChild(comp, "effortButton")
            const menu = comp.benchEffortMenu
            clickItem(this, btn)
            tryVerify(function() { return menu.visible }, 500, "点触发钮打开")
            clickItem(this, btn)
            verify(!menu.visible, "再点触发钮收起")
        }

        function test_outside_click_and_escape_close() {
            comp.toggleAccessMenu()
            tryVerify(function() { return comp.benchAccessMenu.visible }, 500)
            mouseClick(root, 400, 100)
            tryVerify(function() { return !comp.benchAccessMenu.visible }, 500, "外点收起")
            comp.toggleEffortMenu()
            tryVerify(function() { return comp.benchEffortMenu.visible }, 500)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.benchEffortMenu.visible }, 500, "Esc 收起")
        }
    }

    TestCase {
        name: "ModelPopover"

        function init() {
            mockPort.modelCalls = []
        }

        function cleanup() {
            closeAll(comp)
            closeAll(shortComp)
            comp.piModels = []
            comp.modelSource = "thinking"
        }

        function test_popover_anchored_to_model_button() {
            seed(comp, 3)
            const pop = openPicker(this, comp)
            const btn = findChild(comp, "modelPickerButton")
            assertAboveTrigger(this, pop, btn, root)
            const pr = popupSceneRect(pop)
            const br = sceneRect(btn)
            near(this, pr.x + pr.width, br.x + br.width, "右缘对齐模型钮")
            // 隐宽 = max(15 汉字实测宽, 15 em) + 行左右内衬：真 CJK 字体下两者同值
            //（≈ 15 汉字宽，用户裁决）；缺 CJK 字体的环境样本落 tofu（宽不足 1em），
            // 由下限兜底不塌缩——不赌「汉字宽 = 1em」
            const picker = findChild(comp, "modelPicker")
            compare(picker.implicitWidth,
                Math.max(Math.ceil(cjkRulerProbe.advanceWidth), 15 * Theme.uiSm) + 20, "隐宽随量尺")
            verify(picker.implicitWidth >= 15 * Theme.uiSm + 20
                && picker.implicitWidth <= 15 * Theme.uiSm + 8 + 20, "隐宽约 15 汉字：" + picker.implicitWidth)
            near(this, pop.width, picker.implicitWidth + 2 * pop.padding, "弹层宽随内容")
            near(this, pop.height, pop.implicitHeight, "高度随内容")
            verify(pop.height < 372, "不再是写死的 372：" + pop.height)
        }

        function test_empty_state_text_laid_out() {
            const pop = openPicker(this, comp) // thinking 源空态
            const picker = findChild(comp, "modelPicker")
            const hint = findChild(comp, "modelPickerEmptyHint")
            verify(hint.visible && hint.text.indexOf("/login") >= 0, "空态引导可见")
            near(this, hint.width, picker.width, "引导文案铺满内容宽")
            const hr = sceneRect(hint)
            const pr = popupSceneRect(pop)
            verify(hr.y >= pr.y && hr.y + hr.height <= pr.y + pr.height, "引导文案落在弹层内")
        }

        function test_popover_background_fills_popup() {
            seed(comp, 3)
            const pop = openPicker(this, comp)
            // 底板随弹层铺满（离屏 window grab 不出 layer 投影，几何在此兜底断言）
            near(this, pop.background.width, pop.width, "底板宽 = 弹层宽")
            near(this, pop.background.height, pop.height, "底板高 = 弹层高")
        }

        function test_trigger_click_toggles() {
            const btn = findChild(comp, "modelPickerButton")
            seed(comp, 3)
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

        function test_search_focused_on_open_and_escape_closes() {
            seed(comp, 3)
            const pop = openPicker(this, comp)
            const search = findChild(comp, "modelPickerSearch")
            verify(search.activeFocus, "开弹后焦点在搜索框")
            keyClick(Qt.Key_A)
            keyClick(Qt.Key_N)
            compare(search.text, "an", "直接敲字进搜索框")
            wait(50)
            verify(pop.height < 200 + 72, "过滤后清单收缩：" + pop.height)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.modelPickerOpen }, 500, "搜索框内 Esc 仍收起")
        }

        function test_filter_resets_on_reopen() {
            seed(comp, 3)
            openPicker(this, comp)
            keyClick(Qt.Key_A)
            keyClick(Qt.Key_N)
            wait(50)
            compare(pickerRows(this, comp).length, 2, "「an」只剩 anthropic 组")
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.modelPickerOpen }, 500)
            openPicker(this, comp)
            compare(findChild(comp, "modelPickerSearch").text, "", "过滤词不跨开关持久")
            compare(pickerRows(this, comp).length, 3, "重开见全量清单")
        }

        function test_popover_has_dialog_a11y_role() {
            seed(comp, 3)
            const pop = openPicker(this, comp)
            // Popup 自身不是 Item：Dialog 语义壳落在内容宿主（内容件的祖父），
            // 内容件归它、隐尺寸仍随内容
            const host = findChild(comp, "modelPicker").parent.parent
            compare(host.Accessible.role, Accessible.Dialog, "内容宿主承 Dialog 语义")
            compare(host.Accessible.name, "模型选择")
            compare(host.parent, pop.contentItem, "宿主挂在 Popup 内容根下")
            near(this, pop.height, pop.implicitHeight, "隐尺寸仍随内容")
            comp.openUsageBubble()
            const bubbleHost = findChild(comp, "usageBubble").parent.parent
            compare(bubbleHost.Accessible.role, Accessible.Dialog)
            compare(bubbleHost.Accessible.name, "上下文用量")
        }

        function test_row_select_routes_and_closes() {
            seed(comp, 3)
            openPicker(this, comp)
            const rows = pickerRows(this, comp)
            compare(rows.length, 3)
            clickItem(this, rows[2])
            compare(mockPort.modelCalls, ["anthropic/m2"], "选中 → setModel")
            verify(!comp.modelPickerOpen, "选中即收")
        }

        function test_rows_fill_height_without_overflow() {
            seed(comp, 3)
            openPicker(this, comp)
            const rows = pickerRows(this, comp)
            for (let i = 0; i < rows.length; i++)
                assertRowContained(this, rows[i])
            // 各组是各自的 Column：行距按窗口系比
            const picker = findChild(comp, "modelPicker")
            const ys = rows.map(function(r) { return sceneRect(r).y })
            near(this, ys[1] - ys[0], picker.rowHeight + picker.groupHeaderHeight + Theme.space1,
                "跨组间隔 = 分组标 + spacing")
            near(this, ys[2] - ys[1], rows[1].height, "同组行首尾相接")
        }

        // 第二行 = 能力标签 · 上下文（K / M）：支持的属性才出，缺的不出；无凭据尾缀
        function test_meta_line_capabilities() {
            comp.piModels = [
                { provider: "opencode-go", id: "glm", name: "GLM", contextWindow: 200000,
                  reasoning: true, input: ["text", "image"], hasKey: true },
                { provider: "bailian", id: "glm-p", name: "GLM Plain", contextWindow: 1000000,
                  reasoning: false, hasKey: false },
                { provider: "openai", id: "gpt", name: "No Window", reasoning: true }
            ]
            comp.piCurrent = "opencode-go/glm"
            comp.modelSource = "pi"
            openPicker(this, comp)
            const metas = pickerRows(this, comp).map(function(r) { return r.contentItem.children[1].text })
            compare(metas[0], "reasoning · text · image · 200K")
            compare(metas[1], "text · 1M · no key")
            compare(metas[2], "reasoning · text", "无窗口 / 无凭据标注则不出")
        }

        // 超宽文案就地裁掉：不省略、不换行、不撑宽
        function test_overflowing_text_is_clipped() {
            comp.piModels = [
                { provider: "p", id: "x", name: "a-very-long-model-name-that-cannot-fit-in-fifteen-cjk-columns",
                  contextWindow: 200000, reasoning: true, input: ["text", "image", "audio"] }
            ]
            comp.piCurrent = "p/x"
            comp.modelSource = "pi"
            const before = findChild(comp, "modelPicker").implicitWidth
            openPicker(this, comp)
            const lines = pickerRows(this, comp)[0].contentItem.children
            compare(findChild(comp, "modelPicker").implicitWidth, before, "长名不撑宽")
            verify(lines[0].clip && lines[0].implicitWidth > lines[0].width, "名称超宽被裁")
            verify(!lines[0].truncated, "裁掉而非省略号")
            compare(lines[0].lineCount, 1, "不换行")
            compare(lines[1].text, "reasoning · text · image · 200K", "未知模态不出")
        }

        // 字号统一回归（用户反馈：模型面板字号比菜单大得多）：行名称与菜单项同档，
        // 元信息行小一档；工具条触发钮字与它弹出的菜单同档
        function test_row_font_matches_menu_item() {
            seed(comp, 3)
            openPicker(this, comp)
            const lines = pickerRows(this, comp)[0].contentItem.children
            compare(lines[0].font.pixelSize, Theme.uiSm, "行名称走 Theme.uiSm")
            compare(lines[0].font.pixelSize, probeItemLabel().font.pixelSize, "与菜单项同档")
            compare(lines[1].font.pixelSize, Theme.uiXs, "元信息行小一档")
            compare(findChild(comp, "modelPickerButtonLabel").font.pixelSize, Theme.uiSm, "触发钮同档")
            compare(findChild(comp, "usageBubbleTitle").font.pixelSize, Theme.uiBase, "气泡标题 uiBase")
        }

        function test_hover_highlight_matches_row() {
            seed(comp, 3)
            openPicker(this, comp)
            const row = pickerRows(this, comp)[1]
            mouseMove(row, row.width / 2, row.height / 2)
            tryVerify(function() { return row.hovered }, 500, "行可 hover")
            verify(row.background.visible, "hover 画底色")
            const bg = sceneRect(row.background)
            const rr = sceneRect(row)
            near(this, bg.y, rr.y, "底色顶缘同行框")
            near(this, bg.height, rr.height, "底色高度同行框")
        }

        function test_source_switch_grows_upward() {
            comp.piModels = models(3)
            const pop = openPicker(this, comp) // thinking 源空态
            verify(pop.height < 200, "空态紧凑：" + pop.height)
            const emptyHeight = pop.height
            const bottom = sceneBottom(pop)
            clickItem(this, findChild(comp, "modelSourcePi"))
            compare(comp.modelSource, "pi", "切到 Pi 源")
            verify(pop.height > emptyHeight + 60, "清单撑高：" + pop.height)
            near(this, sceneBottom(pop), bottom, "底缘钉在触发钮顶缘")
        }

        function test_height_capped_to_room_above() {
            seed(shortComp, 24)
            const pop = openPicker(this, shortComp)
            assertAboveTrigger(this, pop, findChild(shortComp, "modelPickerButton"), shortWindow.contentItem)
            verify(pop.height < pop.implicitHeight, "净空不足即封顶：" + pop.height)
            const list = findChild(shortComp, "modelPickerList")
            verify(list.height < findChild(shortComp, "modelPicker").listNaturalHeight, "清单视口内滚动")
        }
    }

    TestCase {
        name: "UsageBubblePopover"

        function cleanup() {
            closeAll(comp)
        }

        function test_bubble_anchored_to_usage_button() {
            comp.openUsageBubble()
            tryVerify(function() { return comp.usageBubbleOpen }, 500)
            wait(250)
            const pop = findChild(comp, "usageBubblePopover")
            verify(pop !== null, "Popover 对象可达")
            const btn = findChild(comp, "contextUsageButton")
            assertAboveTrigger(this, pop, btn, root)
            near(this, popupSceneRect(pop).x + popupSceneRect(pop).width, sceneRect(btn).x + sceneRect(btn).width,
                "右缘对齐「上下文」钮（钮在工具条右簇，左缘对齐会越窗）")
            const bubble = findChild(comp, "usageBubble")
            verify(bubble !== null && bubble.visible, "内容件经 Popup 可达")
            near(this, pop.height, pop.implicitHeight, "高度随内容")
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
            comp.busy = false
            comp.inputArea.clear()
            comp.approvalPending = false
            comp.queueHeadId = ""
            composeSpy.clear()
            stopSpy.clear()
        }

        // 用户裁决：工具条左侧只留访问模式；右侧依次 上下文 / 推理力度 / 模型 / 发送
        function test_trailing_cluster_order() {
            const names = ["accessModeButton", "contextUsageButton", "effortButton",
                           "modelPickerButton", "sendButton"]
            const items = names.map(function(n) { return findChild(comp, n) })
            for (let i = 0; i < items.length; i++)
                verify(items[i] !== null && items[i].visible, names[i] + " 在场")
            const xs = items.map(function(it) { return sceneRect(it).x })
            verify(xs[0] + items[0].width < xs[1], "访问模式独居左簇")
            verify(xs[1] < xs[2] && xs[2] < xs[3] && xs[3] < xs[4], "右簇次序：上下文用量 / effort / 模型 / 发送")
        }

        // busy 态三态：空草稿=停止钮；有草稿=56×32 split（主体排队 + caret）；右簇次序不变
        function test_busy_split_and_stop_states() {
            comp.busy = true
            comp.inputArea.clear()
            wait(50)
            const stop = findChild(comp, "stopButton")
            const split = findChild(comp, "sendSplitButton")
            const idleSend = findChild(comp, "sendButton")
            verify(stop !== null && stop.visible, "busy 无草稿 → 停止钮可见")
            verify(split !== null && !split.visible, "busy 无草稿 → split 收起")
            verify(!idleSend.visible, "空闲发送钮隐藏")
            verify(findChild(comp, "sendSplitMain") !== null)
            verify(findChild(comp, "sendSplitCaret") !== null)

            comp.inputArea.text = "草稿"
            wait(50)
            verify(split.visible, "busy+草稿 → split 可见")
            verify(!stop.visible, "有草稿不再显示停止钮")
            near(this, split.width, 56, "split 槽宽 56（32+24）")
            const usageX = sceneRect(findChild(comp, "contextUsageButton")).x
            const effortX = sceneRect(findChild(comp, "effortButton")).x
            const modelX = sceneRect(findChild(comp, "modelPickerButton")).x
            const sendX = sceneRect(split).x
            verify(usageX < effortX && effortX < modelX && modelX < sendX,
                "busy 态右簇：上下文用量 / effort / 模型 / 发送区")
        }

        function test_split_click_and_lane_menu_actions() {
            comp.busy = true
            comp.inputArea.text = "消息一"
            wait(50)
            composeSpy.clear()
            mouseClick(findChild(comp, "sendSplitMain"), 16, 16)
            compare(composeSpy.count, 1, "split 主体 = 排队发送")
            compare(composeSpy.signalArguments[0][0], "消息一")
            compare(composeSpy.signalArguments[0][2], "queue")
            compare(comp.inputArea.text, "", "发送清框")

            comp.inputArea.text = "消息二"
            wait(50)
            composeSpy.clear()
            comp.benchLaneMenu.itemAt(1).trigger()
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][2], "steer", "菜单第二项 = 引导")

            comp.inputArea.text = "消息三"
            wait(50)
            composeSpy.clear()
            comp.benchLaneMenu.itemAt(2).trigger()
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][2], "interrupt", "菜单第三项 = 打断")

            const keys = comp.benchLaneMenu
            verify(keys.itemAt(0).shortcutText !== "", "菜单项带快捷键尾标")
            verify(keys.itemAt(1).shortcutText !== "")
            verify(keys.itemAt(2).shortcutText !== "")
        }

        function test_stop_button_emits_stop_requested() {
            comp.busy = true
            comp.inputArea.clear()
            wait(50)
            stopSpy.clear()
            mouseClick(findChild(comp, "stopButton"), 16, 16)
            compare(stopSpy.count, 1, "停止钮 → stopRequested")
        }
    }

    TestCase {
        name: "ModelButtonLabel"

        function cleanup() {
            comp.width = 680
            comp.piModels = []
            comp.modelSource = "thinking"
        }

        function test_label_keeps_natural_width_when_room() {
            comp.width = 1000
            seed(comp, 3)
            wait(50)
            const label = findChild(comp, "modelPickerButtonLabel")
            verify(label.visible)
            // 标签形状 provider · model（夹具行无 providerName，回落 provider id）
            compare(label.text, "zhipu · Model 0")
            verify(!label.truncated && label.width >= label.implicitWidth, "当前模型标签不省略")
        }
    }
}
