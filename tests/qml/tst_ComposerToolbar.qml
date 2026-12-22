// Composer 工具条收口回归（qmltestrunner；issues-1222 #1 / #4 / #5）：
//   1) 模型触发钮定宽：宽度只随清单最宽标签变，与所选模型无关；帽 200 内不省略；
//   2) 标签形状 provider · model 单一源（ModelPickerLogic.displayLabel）；两个名字各归
//      其位——触发钮读 currentModelLabel，用量气泡读纯名 currentModelName；
//   3) 160 列宽帽：composerMaxWidth = 160 × 等宽列宽 + 输入体 chrome；超宽宿主下
//      ThinkingSheet 的 composer 被帽住且水平居中；
//   4) 工具条无「Enter 发送…」提示文本；
//   5) 上下文用量钮 icon-only、hover 不出 ToolTip（目视验收裁决）；
//   6) effort 钮 / 菜单：英文档位字面量、无 circle-half 字形、非法档不动。
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtTest
import Steer

Item {
    id: root

    width: 1600
    height: 900

    // mock port（opLink 注入缝）：effort 真源回读
    QtObject {
        id: mockPort
        property string effort: "off"
        function setEffort(level) {
            mockPort.effort = level
        }
    }

    // 对照量尺：等宽列宽（输入体字体同源）与工具条钮字（uiSm sans）
    TextMetrics {
        id: colProbe
        font.family: Theme.monoFont
        font.pixelSize: 14
        text: "0"
    }
    TextMetrics {
        id: labelProbe
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
    }

    // 超宽宿主下的生产 ThinkingSheet（宽帽 / 居中 / 底缘锚断言）；与底部 Composer
    // 独占各自高度带，鼠标事件不串
    Item {
        id: wideHost
        width: 1600
        height: 420

        SheetHandle {
            id: sheetHandle
            sheetId: "toolbar"
        }
        SheetLifecycle {
            id: sheetLifecycle
            sheetId: "toolbar"
        }
        ThinkingSheet {
            id: sheet
            anchors.fill: parent
            sheetId: "thinking:toolbar-cap"
            handle: sheetHandle
            lifecycle: sheetLifecycle
            shellReporting: false
            autoOpen: false
        }
    }

    // 生产 Composer（底缘锚定照 ThinkingSheet 装配）
    Composer {
        id: comp
        width: 680
        y: root.height - 160
        opLink: mockPort
    }

    // ---- 探针（根作用域拿不到 TestCase 方法：断言件以 tc 传入）----
    // 布局赋宽按整数像素落位（RowLayout 整数算），容差 1px
    function near(tc, a, b, what) {
        tc.verify(Math.abs(a - b) <= 1, what + ": " + a + " vs " + b)
    }
    // 可视子树内全部 Text 件（按 textFormat 识别，排除 Button.text；含隐藏项）
    function collectTexts(it, out) {
        for (let i = 0; i < it.children.length; i++) {
            const c = it.children[i]
            if (typeof c.text === "string" && c.textFormat !== undefined)
                out.push(c)
            collectTexts(c, out)
        }
        return out
    }
    // 可视子树内全部 Glyph 的注册名（Glyph 自带 tint 属性，据此识别）
    function collectGlyphNames(it, out) {
        for (let i = 0; i < it.children.length; i++) {
            const c = it.children[i]
            if (c.tint !== undefined && typeof c.name === "string")
                out.push(c.name)
            collectGlyphNames(c, out)
        }
        return out
    }
    // 窗口系找可见文本件（ToolTip 实例挂在窗口 overlay，不在 Composer 子树）
    function findVisibleText(it, text) {
        for (let i = 0; i < it.children.length; i++) {
            const c = it.children[i]
            if (c.text === text && c.visible && c.width > 0)
                return c
            const deep = findVisibleText(c, text)
            if (deep !== null)
                return deep
        }
        return null
    }
    function resetModels() {
        comp.piModels = []
        comp.thinkingModels = []
        comp.piCurrent = ""
        comp.modelSource = "thinking"
        comp.width = 680
    }

    TestCase {
        name: "ModelButtonFixedWidth"

        function cleanup() {
            resetModels()
        }

        // 宽度与所选模型无关：同一清单下长短名互换 current，钮宽恒一
        function test_width_independent_of_selection() {
            comp.width = 1000
            const wide = { provider: "anthropic", providerName: "Anthropic", id: "claude-opus-4-6",
                           name: "Opus 4.6" }
            const narrow = { provider: "zhipu", id: "glm", name: "GLM" }
            comp.piModels = [Object.assign({}, wide, { current: true }), narrow]
            comp.piCurrent = "anthropic/claude-opus-4-6"
            comp.modelSource = "pi"
            wait(50)
            const btn = findChild(comp, "modelPickerButton")
            const label = findChild(comp, "modelPickerButtonLabel")
            const wideText = "Anthropic · Opus 4.6"
            compare(label.text, wideText)
            compare(btn.width, comp.modelBtnWidth, "钮宽即定宽常量")
            labelProbe.text = wideText
            const want = Math.max(comp.modelMinNat,
                Math.min(Math.ceil(labelProbe.advanceWidth) + comp.modelIconOnlyNat, 200))
            verify(want < 200, "前提：夹具标签在帽内：" + want)
            compare(btn.width, want, "钮宽 = 清单最宽标签 + chrome（帽 200）")
            verify(!label.truncated && label.width >= label.implicitWidth, "帽内最宽标签不省略")

            // 切到短名模型：标签换、钮宽不变
            comp.piModels = [wide, Object.assign({}, narrow, { current: true })]
            comp.piCurrent = "zhipu/glm"
            wait(50)
            compare(label.text, "zhipu · GLM")
            compare(btn.width, want, "短名模型钮宽不变")
            verify(!label.truncated, "短名标签不省略")

            // 宽度只随清单内容变：最宽标签换短，钮宽随之收窄
            comp.piModels = [Object.assign({}, narrow, { current: true })]
            wait(50)
            verify(btn.width < want, "清单变短钮宽收窄：" + btn.width)
        }

        // 宽度按两份清单并集取最宽：展示源之外的清单长名同样撑宽（切源不跳宽）
        function test_width_covers_both_lists() {
            comp.width = 1000
            comp.piModels = [{ provider: "zhipu", id: "glm", name: "GLM", current: true }]
            comp.piCurrent = "zhipu/glm"
            comp.modelSource = "pi"
            comp.thinkingModels = [{ provider: "opencode-go", providerName: "OpenCode Go",
                                     id: "kimi-k3", name: "Kimi K3" }]
            wait(50)
            const btn = findChild(comp, "modelPickerButton")
            labelProbe.text = "OpenCode Go · Kimi K3"
            compare(btn.width, Math.ceil(labelProbe.advanceWidth) + comp.modelIconOnlyNat,
                    "展示源之外的清单长名同样撑宽")
            labelProbe.text = "zhipu · GLM"
            verify(btn.width > Math.ceil(labelProbe.advanceWidth) + comp.modelIconOnlyNat)
        }

        // 超帽：钮宽停 200，标签钮内省略（缺额不再外溢）
        function test_cap_elides_overlong_label() {
            comp.width = 1000
            comp.piModels = [{ provider: "p", id: "x", name: "A model name that goes on and on and on \
and on and on and on until it is far beyond two hundred pixels", current: true }]
            comp.piCurrent = "p/x"
            comp.modelSource = "pi"
            wait(50)
            const btn = findChild(comp, "modelPickerButton")
            const label = findChild(comp, "modelPickerButtonLabel")
            compare(btn.width, 200, "帽 200")
            const row = btn.contentItem.children[0].children
            compare(label.width, btn.availableWidth - row[0].width - row[2].width - 10,
                    "标签填满钮内可用宽（扣 icon/▾/间距）")
            verify(label.width < label.implicitWidth && label.truncated, "超帽标签省略")
        }

        // 常规宽：模型钮定宽不参与收缩，工具条各级折叠不触发、不进 clip
        function test_toolbar_settles_at_common_width() {
            comp.piModels = [{ provider: "zhipu", id: "glm-5.2", name: "GLM-5.2", current: true }]
            comp.piCurrent = "zhipu/glm-5.2"
            comp.modelSource = "pi"
            wait(50)
            compare(comp.width, 680)
            verify(!comp.levelAccessIcon && !comp.levelMicro, "常规宽不折叠")
            verify(!comp.benchToolbar.clip, "常规宽不 clip")
            compare(findChild(comp, "modelPickerButton").width, comp.modelBtnWidth)
            // spacer 吃尽余量：右簇贴工具条尾缘
            const tb = comp.benchToolbar
            const send = findChild(comp, "sendSlot")
            near(this, send.x + send.width, tb.width, "发送区贴尾缘")
        }
    }

    TestCase {
        name: "ProviderModelLabel"

        function cleanup() {
            resetModels()
        }

        // 单一源形状：provider 展示名缺省回落 provider id；模型段 name 缺省回落 id；
        // 缺 provider 段只显模型段
        function test_display_label_shapes() {
            compare(ModelPickerLogic.displayLabel({ provider: "anthropic", providerName: "Anthropic",
                                                     id: "claude-opus-4-6", name: "Claude Opus 4.6" }),
                    "Anthropic · Claude Opus 4.6")
            compare(ModelPickerLogic.displayLabel({ provider: "zhipu", id: "glm-5.2", name: "GLM-5.2" }),
                    "zhipu · GLM-5.2")
            compare(ModelPickerLogic.displayLabel({ provider: "zhipu", id: "glm-5.2" }),
                    "zhipu · glm-5.2")
            compare(ModelPickerLogic.displayLabel({ id: "bare", name: "Bare" }), "Bare")
            compare(ModelPickerLogic.displayLabel({ providerName: "Only Name" }), "Only Name")
            compare(ModelPickerLogic.displayLabel({}), "")
        }

        // 触发钮 / 标签 / 读屏名读 currentModelLabel（provider · model）；同一行 currentModelName
        // 保持纯名（用量气泡回落文案契约：不含 provider）；跨源兜底与路由键回落两者同源
        function test_button_label_and_bubble_name_split() {
            comp.piModels = [{ provider: "anthropic", providerName: "Anthropic", id: "opus",
                               name: "Claude Opus 4.6", current: true }]
            comp.piCurrent = "anthropic/opus"
            comp.modelSource = "pi"
            wait(50)
            compare(comp.currentModelLabel, "Anthropic · Claude Opus 4.6")
            compare(comp.currentModelName, "Claude Opus 4.6", "纯名：气泡契约不含 provider")
            const btn = findChild(comp, "modelPickerButton")
            compare(btn.text, "Anthropic · Claude Opus 4.6")
            compare(findChild(comp, "modelPickerButtonLabel").text, "Anthropic · Claude Opus 4.6")
            compare(btn.Accessible.name, qsTr("模型选择：当前 %1").arg("Anthropic · Claude Opus 4.6"))

            // 路由键命中（无 current 标记）：两接口同一行
            comp.piModels = [{ provider: "zhipu", id: "glm-5.2", name: "GLM-5.2" }]
            comp.piCurrent = "zhipu/glm-5.2"
            wait(50)
            compare(comp.currentModelLabel, "zhipu · GLM-5.2")
            compare(comp.currentModelName, "GLM-5.2")

            // 跨源兜底：当前源清单无命中，另一源 current 项胜出
            comp.piModels = []
            comp.thinkingModels = [{ provider: "opencode-go", providerName: "OpenCode Go",
                                     id: "kimi-k3", name: "Kimi K3", current: true }]
            comp.piCurrent = ""
            wait(50)
            compare(comp.currentModelLabel, "OpenCode Go · Kimi K3")
            compare(comp.currentModelName, "Kimi K3")

            // 清单缺项回落路由键（自带 provider，两名同形）；全空 → 「模型」
            comp.thinkingModels = []
            comp.piCurrent = "x/y"
            wait(50)
            compare(comp.currentModelLabel, "x/y", "未命中回落路由键")
            compare(comp.currentModelName, "x/y")
            comp.piCurrent = ""
            wait(50)
            compare(comp.currentModelLabel, qsTr("模型"))
            compare(comp.currentModelName, qsTr("模型"))
        }

        // groups() 的 provider 展示名与 displayLabel 同口径（缺 providerName 回落 provider id）
        function test_groups_share_provider_resolution() {
            const groups = ModelPickerLogic.groups([
                { provider: "zhipu", id: "a", name: "A" },
                { provider: "anthropic", providerName: "Anthropic", id: "b", name: "B" }
            ], "")
            compare(groups[0].label, "zhipu")
            compare(groups[1].label, "Anthropic")
            compare(ModelPickerLogic.displayLabel({ provider: "zhipu", id: "a", name: "A" }),
                    groups[0].label + " · A")
        }
    }

    TestCase {
        name: "ComposerWidthCap"

        function cleanup() {
            wideHost.width = 1600
        }

        // 属性级：160 × 等宽列宽（输入体字体量 "0"，下限 0.6 em）+ 输入体内衬 +
        // 卡内边距 + 边框
        function test_max_width_formula() {
            const colW = Math.max(colProbe.advanceWidth, 14 * 0.6)
            compare(comp.contentColumns, 160)
            near(this, comp.columnWidth, colW, "列宽以输入体字体实测")
            compare(comp.composerMaxWidth, Math.ceil(160 * colW) + 8 * 2 + Theme.space4 * 2 + 1 * 2)
        }

        // 宿主装配：超宽宿主下 composer 被帽住并水平居中，底缘锚与边距不变；
        // 宿主窄于帽时铺满可用宽
        function test_sheet_host_caps_and_centers() {
            ThinkingPort.close()
            const c = sheet.composerItem
            verify(c.composerMaxWidth < wideHost.width - Theme.space6 * 2, "前提：宽帽低于宿主可用宽")
            compare(c.width, c.composerMaxWidth, "超宽宿主被帽住")
            near(this, c.x, (sheet.width - c.width) / 2, "水平居中")
            near(this, c.y + c.height, sheet.height - Theme.space6, "底缘锚与边距不变")

            wideHost.width = 800
            wait(50)
            compare(c.width, 800 - Theme.space6 * 2, "窄宿主铺满可用宽")
            near(this, c.x, Theme.space6)
        }
    }

    TestCase {
        name: "NoEnterHint"

        // 工具条内不存在键位提示件、无「Enter」文本（宽窄三档：提示昔日只在宽档出现）
        function init() {
            resetModels()
        }

        function test_no_enter_hint_text() {
            const widths = [1200, 680, 420]
            for (let w = 0; w < widths.length; w++) {
                comp.width = widths[w]
                wait(50)
                verify(findChild(comp.benchToolbar, "keyHint") === null, "无键位提示件 @" + widths[w])
                const texts = collectTexts(comp.benchToolbar, [])
                for (let i = 0; i < texts.length; i++)
                    verify(texts[i].text.indexOf("Enter") < 0,
                           "工具条无 Enter 提示文本 @" + widths[w] + ": " + texts[i].text)
            }
            // 宽档可见文本 = 访问模式标签 / ◔ / effort 档位 / 模型标签，别无其他
            comp.width = 1200
            wait(50)
            const visible = collectTexts(comp.benchToolbar, []).filter(function(t) { return t.visible })
            compare(visible.map(function(t) { return t.text }).join("|"),
                    qsTr("沙箱访问") + "|◔|off|◈|" + qsTr("模型"))
            comp.width = 680
        }
    }

    TestCase {
        name: "ContextUsageIconOnly"

        function cleanup() {
            comp.closeUsageBubble()
            comp.width = 680
        }

        // 宽宽态亦 icon-only：钮内唯一文本件是 ◔；读屏名保留；hover 不出 ToolTip
        //（目视验收裁决：icon 语义只由读屏名承担）
        function test_icon_only_no_tooltip() {
            comp.width = 1000
            wait(50)
            const btn = findChild(comp, "contextUsageButton")
            const texts = collectTexts(btn, [])
            compare(texts.length, 1, "钮内只余 icon 文本件")
            compare(texts[0].text, "◔")
            compare(btn.Accessible.name, qsTr("上下文用量"))
            near(this, btn.width, comp.usageIconNat, "钮宽 = icon + 内衬")

            verify(!btn.hovered, "前提：未 hover")
            mouseMove(btn, btn.width / 2, btn.height / 2)
            tryCompare(btn, "hovered", true)
            // 停留超过旧 ToolTip 延时（400ms）仍不出任何可见文本件
            wait(700)
            compare(findVisibleText(root.Window.window.contentItem, qsTr("上下文用量")), null)
            mouseMove(root, 5, 5)
            tryCompare(btn, "hovered", false)
        }
    }

    TestCase {
        name: "EffortEnglish"

        function cleanup() {
            comp.opLink = mockPort
            comp.setEffort("off")
        }

        // 档位英文白名单；触发钮只剩「值 + ▾」；菜单五条英文档位、无 circle-half 字形
        function test_levels_english_without_glyph() {
            compare(comp.effortLevels.join(","), "off,low,medium,high,max")
            const btn = findChild(comp, "effortButton")
            const texts = collectTexts(btn, [])
            compare(texts.length, 1, "触发钮只余档位值文本件")
            compare(texts[0].text, "off")
            const glyphs = collectGlyphNames(btn, [])
            compare(glyphs.join(","), "caret-down", "触发钮无 circle-half，仅 caret")

            const menu = comp.benchEffortMenu
            const levels = ["off", "low", "medium", "high", "max"]
            compare(menu.count, 5)
            for (let i = 0; i < menu.count; i++) {
                const item = menu.itemAt(i)
                compare(item.text, levels[i], "菜单条目英文档位")
                compare(item.glyphName, "", "菜单条目无字形")
                compare(item.glyph, "")
            }
        }

        // 非法档不动（白名单 effortLevels）；档位值直达触发钮与读屏名
        function test_set_effort_whitelist_and_label() {
            comp.opLink = null
            comp.setEffort("high")
            compare(comp.effortLabel, "high")
            compare(findChild(comp, "effortButton").Accessible.name, qsTr("推理力度：当前 %1").arg("high"))
            comp.setEffort("HIGH")
            comp.setEffort("ultra")
            comp.setEffort("")
            compare(comp.effortLabel, "high", "白名单外不动")
        }
    }
}
