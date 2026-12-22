pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer
import "suggest"
import "editor"

// 输入区（编辑器级重写）：EditorInput（QuickMirror EditorView 包装），
// 键道/placeholder/行高语义同前（Enter 发送、Shift+Enter 换行、Ctrl+Z /
// Ctrl+Shift+Z / Ctrl+Y 撤销重做）+ 引用 chips 槽 + 编辑器级 suggest 弹层
//（/ 命令 · @ 文件，SuggestWidget 生产集成）。
//
// 视觉纪律：纯色 surface（磨砂禁用）；聚焦不改边框、无焦点描边——caret 即
// 焦点指示；placeholder 为输入框背景 Text（文本为空且无 preedit 时可见）。
//
// 结构（根卡容纳面）：根卡内**单一 ColumnLayout**（引用槽位/chips 行条件
// 显隐 + 输入区 + 工具条行），根 implicitHeight = layout.implicitHeight +
// 上下 margin；工具条宽绑卡内宽（Layout.fillWidth）——任何子件不越卡界，
// 多行增高时 layout implicit 随动、卡片整卡长高。
//
// 工具条（RowLayout 语义；左 / 右簇分工为用户裁决）：
//   leading  访问模式触发钮（完全访问 / 沙箱访问 二档，着色区分：full=warn
//            / sandbox=brand；即时生效会话端点 setAccessMode 运维面，
//            bench 无端点时本地镜像兜底，不报错）
//   middle   弹性 spacer（Layout.fillWidth）+ 键位提示（贴右端、窄宽隐藏，
//            恒在工具条行内——不浮于输入区、不压正文）
//   trailing 上下文用量触发钮（用量气泡入口）| 推理力度触发钮（off/low/medium/
//            high/max 五档菜单）| 模型触发钮（ModelPicker 自持）| 发送区三态
//            （空闲=圆形发送钮；busy+草稿=56×32 split 钮：左=排队、右 caret 拉出
//            排队/引导/打断；busy 无草稿=停止钮）
//
// 折叠优先级（原型 data-composer-collapse-priority 语义，窄宽自右向左收）：
//   模型钮标签先 elide（唯一可缩件，Layout.minimumWidth 56 吸收缺额至 icon+▾
//   下限）→ effort 转 icon+值（「推理力度」前缀隐藏）→ 访问钮/上下文用量钮
//   icon-only → micro（effort/模型 icon-only，I-206 极窄地板再降一档）→ 仍不够
//   工具条 clip 兜底 → 发送区永不截断（Layout minimum=maximum=sendSlotNat）。
//   级判全读布局外层 colLayout.width（读 toolbar.width 已实证成环）；阈值全按
//   自然宽（implicitWidth，内容驱动）推，与赋宽解耦无环；字体/locale 变化自动跟随。
//
// suggest：SuggestWidget 锚定 input.editor.cursorRectangle（只出现在光标上方，高度帽
// 不翻面）；键盘经 Keys.BeforeItem 优先喂 defaultKeymap——suggest 开启时
// Up/Down/PageUp/PageDown/Esc/Enter/Tab 全归弹层，Enter 优先接受补全不发送；
// 关闭时键道原样（Enter 发送、Shift+Enter 换行不变）。焦点始终留在输入框。
// IME 双守卫（composing 与 inputMethodComposing 两独立源）：包装键道组合态
// 守卫前移（组合中按键先落引擎，不进 suggest）+ suggest handleKey 自持守卫。
//
// 引用（quotes）双通道：
//   内建 quotes 属性 + chips（P1 通路，槽位为 null 时沿用）；
//   冻结槽位 quoteComposer（Component）：ThinkingSheet 注入 QuoteComposer，
//   非 null 时替换 chips 区渲染；compose(text, quotes, sendMode) 的 quotes 透传
//   槽位组件的 quotes 属性（组件暴露 clear() 则发送后调用清钩）。
//
// 浮层（访问/effort/发送模式菜单、模型清单、用量气泡）：全部是锚定触发钮的 Popup
//（Controls 语义承担越窗重定位、外点/Esc 收起、焦点）。Composer 恒在 sheet 底部、
// 下方没有空间，而 Popup 自带的重定位只平移不换边——选边由 PopupAnchor 判定
//（StyledMenu.popupAttachedTo / Popover.popupAttachedTo）：下方放得下贴触发钮底缘，
// 否则翻到其上方。触发钮 closePolicy 为 CloseOnPressOutsideParent，再点触发钮即收起。
// suggest 弹层是光标锚定的 inline Item（焦点须留在输入框），外点收起仍走 outsideClose。
//
// 图片粘贴 / 拖拽附件：规划槽（原型附录 A），本版不实现。
Rectangle {
    id: root

    // ---- 冻结槽位（ThinkingSheet 注入点）----
    property Component quoteComposer: null
    // 引用 chips 槽：[{text, comment, source{...}}]，发送后清空（内建通道）
    property list<var> quotes: []
    // 活态注入（ThinkingSheet 绑定）：busy 态发送区按草稿态切 split/停止，placeholder 换文案
    property bool busy: false
    // 待决审批守卫（ThinkingSheet 镜像 control_request/control_resolved）：阻止空草稿
    // Enter 的 fast-track（等待应答时 Enter 不像放弃回答并打断）
    property bool approvalPending: false
    // 暂存队首 id（""=无暂存；空草稿 busy Enter 立即发送队首 = fast-track）
    property string queueHeadId: ""
    // 模型清单镜像（models 事件按 source 装填；current 取清单 current 标记项）
    property list<var> thinkingModels: []
    property list<var> piModels: []
    // 模型来源（ModelPicker 当前展示源：thinking | pi）
    property string modelSource: "thinking"
    // 当前模型路由键（"provider/modelId"；旧名 piCurrent 保留兼容 bench 注入面）
    property string piCurrent: ""
    // 用户是否手动切换过来源（models 事件 current 项自动跟随 source 时的守卫）
    property bool _sourcePinned: false
    // 用量数据面（ThinkingSheet 捕获事件后以标量/JSON 串传入，避免 property var）
    property bool hasContextUsage: false
    property real contextUsed: 0
    property real contextWindowTokens: 0
    property string contextModel: ""
    property string goUsageJson: ""
    property string goUsageError: ""
    // 用量气泡 / 模型清单弹层开态（Popup.visible 别名：close() 即时为假）
    readonly property alias usageBubbleOpen: usagePopover.visible
    readonly property alias modelPickerOpen: modelPopover.visible
    // 弹层与触发钮的间隙
    readonly property int popoverGap: Theme.space2

    // ---- 会话端点（sheet 注入；台架 / qmltest 可空）----
    // 事件（models / model_switched / model_source / effort_changed）只订阅本 sheet 的
    // 会话端点——多 sheet 常驻时别的会话的模型事件不会串进来。
    property ThinkingSession session: null
    // ---- 运维面守卫（RowActions 同款惯例）----
    // opLink 缺省 = 会话端点（requestModelsFor / requestUsage / setModel / 三档真源）；
    // 端点缺席（bench 独跑 Composer）或未实现面 → 按缺省处理（sandbox 显示、切换走
    // 本地镜像）。可写注入缝（评审三轮 set_effort 覆盖）：qmltest 以 mock port 覆写
    // 断言 setEffort 收档
    property var opLink: session
    // C2 未落地 / mock 的本地镜像（bench 截图驱动面）：opLink 无 accessMode 属性
    // 时回退读取（QObject 缺属性读返回 undefined，不报错）
    property string _fallbackAccessMode: "sandbox"
    readonly property string accessMode: opLink !== null && opLink.accessMode !== undefined
        ? String(opLink.accessMode) : _fallbackAccessMode

    // 推理力度（effort 选择器）：档位 off/low/medium/high/max 以 business
    // EFFORT_BUDGET 键为准，缺省 off（business 缺省 = 不注入 thinking）。opLink 有
    // effort 属性（C++ 运维面）时读真源，缺面时本地镜像兜底（bench 可驱动）；
    // effort_changed 事件回流同步镜像（会话存活期即时生效面）
    property string _fallbackEffort: "off"
    readonly property string effort: opLink !== null && opLink.effort !== undefined
        ? String(opLink.effort) : _fallbackEffort
    // 档位中文标签（菜单与触发钮共用）
    readonly property var effortLabels: ({
        off: qsTr("关闭"), low: qsTr("低"), medium: qsTr("中"), high: qsTr("高"), max: qsTr("最大")
    })
    readonly property string effortLabel: effortLabels[root.effort] !== undefined
        ? effortLabels[root.effort] : qsTr("关闭")

    // ---- 契约面（signal 置 property 声明之后）----
    // 发送信号：quotes 来自 quoteComposer 槽位组件（未注入时内建 quotes）；
    // sendMode 为本次发送道（"interrupt"|"steer"|"queue"；空闲态 routeSend 忽略）
    signal compose(string text, var quotes, string sendMode)
    // 停止钮：中止当前轮（不发送新消息）
    signal stopRequested()
    // fast-track / 行尾 Zap：立即发送队首/指定暂存条目
    signal sendNowRequested(string id)

    // ---- 派生面 ----
    readonly property bool hasQuotes: quotes !== null && quotes !== undefined && quotes.length > 0
    // 槽位组件实例（var 中转：QuoteComposer 为他泳道组件，成员动态访问）
    readonly property var slotItem: quoteSlot.status === Loader.Ready ? quoteSlot.item : null
    // 托管槽位有无批注（QuoteComposer.quotes 动态访问； chips 行条件显隐同源）
    readonly property bool slotHasQuotes: slotItem !== null && slotItem.quotes !== undefined
        && slotItem.quotes !== null && slotItem.quotes.length > 0
    // 发送时的有效引用：槽位组件的 quotes 优先，回退内建 quotes
    readonly property var activeQuotes: slotItem !== null && slotItem.quotes !== undefined
        ? slotItem.quotes : quotes
    // 可发送（原型 hasDraft：文本非空或带批注；发送钮 disabled 态同源）
    readonly property bool hasDraft: input.text.trim() !== "" || activeQuotes.length > 0

    // 模型展示名（当前源 current 项优先；跨源兜底；缺省「模型」）
    readonly property string currentModelName: {
        const sourceItems = root.modelSource === "pi" ? root.piModels : root.thinkingModels
        for (let i = 0; i < sourceItems.length; i++) {
            const m = sourceItems[i]
            if (m.current === true)
                return String(m.name || m.id)
        }
        for (let j = 0; j < sourceItems.length; j++) {
            const m2 = sourceItems[j]
            if (root.piCurrent === (m2.provider + "/" + m2.id))
                return String(m2.name || m2.id)
        }
        const other = root.modelSource === "pi" ? root.thinkingModels : root.piModels
        for (let k = 0; k < other.length; k++) {
            const m3 = other[k]
            if (m3.current === true || root.piCurrent === (m3.provider + "/" + m3.id))
                return String(m3.name || m3.id)
        }
        return root.piCurrent !== "" ? root.piCurrent : qsTr("模型")
    }
    // 当前模型 provider（路由键前缀；Go 用量段开关判定用）
    readonly property string currentModelProvider: {
        const key = root.piCurrent
        const slash = key.indexOf("/")
        if (slash > 0)
            return key.substring(0, slash)
        const sourceItems = root.modelSource === "pi" ? root.piModels : root.thinkingModels
        for (let i = 0; i < sourceItems.length; i++) {
            const m = sourceItems[i]
            if (m.current === true)
                return String(m.provider || "")
        }
        return ""
    }

    // ---- 工具条折叠（U3 收拢级；自然宽快照：metrics/implicitWidth 内容驱动）----
    // 级判输入一律读布局外层 colLayout.width（读 toolbar.width 已实证成环：
    // toolbar 宽是 Layout 分配结果，级判→子件隐宽→行隐宽→分配宽反馈闭环）；
    // colLayout 宽只随宿主赋宽，与工具条子件赋宽无反馈通路。
    // 收拢顺序（窄→宽恢复）：模型钮标签 elide（min 56 吸收）→ effort 转
    // icon+值 → 访问钮 icon-only → micro（effort/模型 icon-only）→ 仍不够则
    // 工具条 clip 兜底（I-206 地板）。
    // 阈值专用常量（文本 metrics 测，无 flag/implicitWidth 反馈——级判阈值若引
    // 用按钮 implicitWidth，经子件 visible→flag→阈值回环成 Binding loop 实证）
    readonly property real accessNatConst: accessLabelMetrics.advanceWidth
        + root.caretBox + 21 // 内衬 16 + 缝 5
    readonly property real modelNatConst: Math.min(modelIconMetrics.advanceWidth
        + modelLabelMetrics.advanceWidth + root.caretBox + 26, 200)
    readonly property real modelLayoutConst: root.levelMicro
        ? root.modelIconOnlyNat : Math.max(root.modelNatConst, root.modelMinNat)
    readonly property real accessIconNat: accessIconMetrics.advanceWidth
        + root.caretBox + 21 // 内衬 16 + 缝 5
    // 上下文用量钮自然宽（完整/icon-only）：icon + 缝 4 + 标签 + 内衬 16
    readonly property real usageNatConst: usageIconMetrics.advanceWidth
        + 4 + usageLabelMetrics.advanceWidth + 16
    readonly property real usageIconNat: usageIconMetrics.advanceWidth + 16
    // 发送区三态：空闲=32 圆形发送钮；busy+草稿=56×32 split（主体排队+caret）；
    // busy 无草稿=32 停止钮
    readonly property bool sendSplit: root.busy && root.hasDraft
    readonly property bool sendStop: root.busy && !root.hasDraft
    readonly property real splitMainW: 32
    readonly property real splitCaretW: 24
    readonly property real splitSendNat: root.splitMainW + root.splitCaretW // 56
    readonly property bool _isMac: Qt.platform.os === "osx"
    readonly property string keyQueue: "Enter"
    readonly property string keySteer: root._isMac ? "⌘ Enter" : "Ctrl Enter"
    readonly property string keyInterrupt: root._isMac ? "⇧ ⌘ Enter" : "Shift Ctrl Enter"
    readonly property real modelNat: root.levelMicro ? root.modelIconOnlyNat
        : Math.min(modelBtn.implicitWidth, 200)
    // 模型钮「布局宽」：min(max(隐宽, 收缩下限))——分配现实（下限保底），
    // 级判/提示预算按它算（隐宽可能低于下限，预算失真）
    readonly property real modelLayoutW: root.levelMicro ? root.modelIconOnlyNat
        : Math.max(root.modelNat, root.modelMinNat)
    // 键位提示布局宽（隐藏即 0，进 max 绑定算式）
    readonly property real hintW: root.hintShown ? hintMetrics.advanceWidth : 0
    readonly property real modelIconOnlyNat: modelIconMetrics.advanceWidth
        + root.caretBox + 26 // 内衬 16 + 缝×2
    readonly property real sendNat: 32 // 空闲发送 / 停止钮宽度，永不截断（常量无隐宽回环）
    readonly property real sendSlotNat: root.sendSplit ? root.splitSendNat : root.sendNat
    // 缝隙常量：去掉模式组后恒 6 项 5 缝 × spacing 4（提示行不入式）
    readonly property real toolbarGaps: 20
    // effort 三态自然宽（文本 TextMetrics 测 + icon 固定 Glyph 盒；态间公式同源无回摆）
    readonly property real effortCompactNat: root.effortIconBox
        + effortValueMetrics.advanceWidth + root.caretBox + 10
    readonly property real effortFullNat: effortCompactNat
        + effortPrefixMetrics.advanceWidth + 5
    readonly property real effortIconOnlyNat: root.effortIconBox
        + root.caretBox + 10
    // 级判（U3 三级 + micro 地板）：全项自然宽 + 缝 + 8px 余量容不下即降级；
    // 各级阈值以「上一级的项宽」计（降级态逐级替换对应项），无自引用环
    // 级判阈值输入一律常量（accessNatConst/usageNatConst/modelNatConst/modeRowNat/
    // 三态 effort metrics）——不引 effort/访问钮/用量钮隐宽与 modelLayoutW/
    // sendSlotNat 等隐宽反馈值，否则经子件 visible 级联回环（Composer.qml:177 实证）
    readonly property bool effortCompact:
        colLayout.width < accessNatConst + usageNatConst + effortFullNat + modelLayoutConst
            + sendSlotNat + toolbarGaps + 8
    readonly property bool levelAccessIcon:
        colLayout.width < accessNatConst + usageNatConst + effortCompactNat + modelLayoutConst
            + sendSlotNat + toolbarGaps + 8
    // I-206 极窄再降一档：effort/模型都转 icon-only；低于 micro 阈值的自然宽
    // 再切工具条 clip 兜底（溢出收容在行内；浮层越卡顶可见，不受裁）
    readonly property bool levelMicro:
        colLayout.width < accessIconNat + usageIconNat + effortIconOnlyNat + modelIconOnlyNat
            + sendSlotNat + toolbarGaps + 8
    readonly property real microFloor: accessIconNat + usageIconNat + effortIconOnlyNat
        + modelIconOnlyNat + sendSlotNat + toolbarGaps
    // 模型钮吸收下限：icon + ▾ + 内衬 + 省略号余量
    readonly property real modelMinNat: 56
    // 键位提示（工具条右端）：窄宽隐藏——扣除非提示项自然宽后余量容不下
    // 全文 + 16px 缝时不出（elide 不适用：提示是辅助信息，宁隐不截）
    // 提示预算与模型 max 绑定都用实际隐宽（按钮 implicit 含内衬；metrics 级判
    // 常量只用于降级开关，无 flag 反馈环——effortBtn.implicitWidth 随
    // effortCompact 翻转，回读即环，故级判不可用 effort 钮隐宽）
    readonly property bool hintShown:
        colLayout.width - (accessBtn.implicitWidth + usageBtn.implicitWidth
            + effortBtn.implicitWidth + modelLayoutW + sendSlotNat + toolbarGaps)
        >= hintMetrics.advanceWidth + 16 // 运行时布局真相（阈值修常量后链收敛）

    // 验收面（bench/截图驱动用）：输入框与 suggest 弹层句柄；
    // 菜单探针（Popup 非 Item 不入 item children 树，bench 经别名直取）
    readonly property alias inputArea: input
    readonly property alias suggestWidget: suggest
    readonly property alias benchAccessMenu: accessMenu
    readonly property alias benchEffortMenu: effortMenu
    readonly property alias benchLaneMenu: laneMenu
    readonly property alias benchModelPopover: modelPopover // 模型弹层探针（抓 contentItem / 锚定断言）
    readonly property alias benchToolbar: toolbar // clip 下沉验收探针（qmltest）

    implicitWidth: 400
    // 根卡容纳面：全部子件在单一 ColumnLayout 内，卡片随内容整卡长高
    implicitHeight: colLayout.implicitHeight + 16
    // 原型 .composer：r-card 16px（rounded-2xl）
    radius: Theme.radiusCanvas
    color: Theme.card
    border.width: 1
    border.color: Theme.borderColor
    // I-206 极窄地板的 clip 已下沉工具条行（评审三轮：根卡 clip 会裁掉
    // z=49/60 越界浮层——suggest drop-up 悬于卡顶之上）。根卡恒不 clip，
    // 浮层越界可见；工具条是极窄唯一溢出源，就地裁剪等效收容
    Component.onCompleted: {
        root.requestModels()
    }

    // 键位提示宽测（10px 字号；hintShown 阈值用）
    TextMetrics {
        id: hintMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.ui2xs
        text: qsTr("Enter 发送 · Shift+Enter 换行")
    }
    // effort 折叠级宽测（12px 字号与工具条钮字同阶；文本宽 metrics 推，
    // icon 宽是固定 Glyph 盒 effortIconBox，同 caretBox 惯例）
    TextMetrics {
        id: effortPrefixMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: qsTr("推理力度") + "："
    }
    TextMetrics {
        id: effortValueMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: root.effortLabel
    }
    // caret-down Glyph box width (fixed by icon size, not font metrics)
    readonly property real caretBox: 10
    // circle-half Glyph box width (effort icon; same fixed-box convention)
    readonly property real effortIconBox: 14
    // 收拢级宽测（U3）：访问钮 icon-only / 模型钮 icon-only / 模式菜单单钮
    TextMetrics {
        id: accessIconMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: "▢"
    }
    TextMetrics {
        id: accessLabelMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: accessBtn.text
    }
    TextMetrics {
        id: modelLabelMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: root.currentModelName
    }
    TextMetrics {
        id: modelIconMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: "◈"
    }
    TextMetrics {
        id: usageIconMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: "◔"
    }
    TextMetrics {
        id: usageLabelMetrics
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: qsTr("上下文")
    }

    // 模型清单装填 + model_switched/model_source 事件回流重取：订阅会话端点 event
    //（real 模式端点只发本会话事件；mock 模式 sheet 的端点即 ThinkingPort，发夹具
    // 事件）；opLink 仍只用于方法调用（requestModelsFor/requestUsage/setModel/...）。
    // onEvent 在基线已是长函数（门禁口径：已有长函数内扩充不增加值）。
    Connections {
        target: root.session

        function onEvent(type, payload) {
            const p = payload !== null && payload !== undefined ? payload : {}
            if (type === "models") {
                const source = String(p.source || "thinking")
                const raw = p.items !== undefined && p.items !== null ? p.items : []
                // C++ QVariantList 经信号进 QML 是 Sequence 非真 Array（Array.isArray
                // 为 false；ShellStore.adoptLayout asArray 同款先例），按鸭子类型复制
                const items = Array.isArray(raw) ? raw : Array.from(raw)
                if (source === "pi")
                    root.piModels = items
                else if (source === "thinking")
                    root.thinkingModels = items
                let currentKey = ""
                for (let i = 0; i < items.length; i++) {
                    const m = items[i]
                    if (m.current === true) {
                        currentKey = String(m.provider || "") + "/" + String(m.id || "")
                        break
                    }
                }
                if (currentKey !== "") {
                    root.piCurrent = currentKey
                    // 某源有 current 项且用户未手动切源 → modelSource 跟随
                    if (!root._sourcePinned && (source === "pi" || source === "thinking"))
                        root.modelSource = source
                }
            } else if (type === "model_switched") {
                const to = p.to !== undefined && p.to !== null ? String(p.to) : ""
                if (to !== "") {
                    root.piCurrent = to
                    // router 键前缀：opencode-go/ 或 opencode/ → thinking，否则 pi
                    const isThinking = to.indexOf("opencode-go/") === 0
                        || to.indexOf("opencode/") === 0
                    root.modelSource = isThinking ? "thinking" : "pi"
                    root._sourcePinned = false
                }
                root.requestModels()
            } else if (type === "model_source") {
                // Pi 模型源引导完成 → 再请求 pi 源刷新
                if (root.opLink !== null && typeof root.opLink.requestModelsFor === "function")
                    root.opLink.requestModelsFor("pi")
            } else if (type === "effort_changed") {
                // effort_changed 回流（dispatch set_effort → 事件）：opLink 有运维面
                // 时属性已即时更新（绑定自会收敛），只补本地镜像（bench 无面驱动面）
                const lv = payload !== null && payload !== undefined ? String(payload.effort || "off") : "off"
                if (root.opLink === null || root.opLink.effort === undefined)
                    root._fallbackEffort = lv
            }
        }
    }

    // ---- 根卡容纳结构：单一 ColumnLayout（chips 行条件显隐 + 输入区 + 工具条）----
    ColumnLayout {
        id: colLayout
        anchors.fill: parent
        anchors.margins: Theme.space4 // 原型 .composer padding:8px
        spacing: Theme.space3         // 原型 .composer gap:6px

        // 引用冻结槽位区：quoteComposer 非 null 时渲染于此（chips 区）。
        // 条件显隐（原型 quote-row hidden）：无批注不占位不显示
        Loader {
            id: quoteSlot
            active: root.quoteComposer !== null
            sourceComponent: root.quoteComposer
            visible: active && status === Loader.Ready && root.slotHasQuotes
            Layout.fillWidth: true
        }

        Flow {
            id: chips
            spacing: Theme.space3
            visible: root.hasQuotes && root.quoteComposer === null
            Layout.fillWidth: true

            Repeater {
                model: root.quotes

                Rectangle {
                    id: chip
                    required property var modelData
                    required property int index
                    readonly property string label: {
                        const snippet = String(modelData.text || "").replace(/\s+/g, " ").trim()
                        const head = snippet.length > 26 ? snippet.slice(0, 26) + "…" : snippet
                        const comment = String(modelData.comment || "").trim()
                        return comment ? "❝ " + head + " · " + comment : "❝ " + head
                    }
                    width: Math.min(chipText.implicitWidth + 34, chips.width)
                    height: 26
                    radius: Theme.radiusFull
                    color: Theme.brandTint
                    opacity: removeMouse.pressed ? 0.6 : (removeMouse.containsMouse ? 0.85 : 1)
                    border.width: 1
                    border.color: Theme.primary

                    Text {
                        id: chipText
                        x: 12
                        width: parent.width - 30
                        anchors.verticalCenter: parent.verticalCenter
                        text: chip.label
                        color: Theme.primary
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiXs
                        textFormat: Text.PlainText // I-109：纯文本 chip 不富文本解析
                        elide: Text.ElideRight
                    }
                    MouseArea {
                        // 点 chip 尾部 × 移除：命中区在 chip 右缘 18px
                        id: removeMouse
                        x: parent.width - 18
                        width: 18
                        height: parent.height
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                            const next = root.quotes.slice()
                            next.splice(chip.index, 1)
                            root.quotes = next
                        }
                    }
                }
            }
        }

        // 编辑器：EditorInput 包装面（placeholder 背景 Text 与编辑区同
        // margins 单一源在包装内；透明融进卡面、聚焦不改卡边框、无焦点描边——
        // caret 即焦点指示）。多行自适应 + 高度帽（超出滚动）：原型 padding
        // 6px 8px、textarea min-height 34（border-box）/max 280、字号 14、
        // 行高 1.5（QuickMirror rowPitch 反解落地 21px）
        Item {
            id: inputWrap
            implicitHeight: input.implicitHeight
            Layout.fillWidth: true

            EditorInput {
                id: input
                anchors.fill: parent
                // placeholder 文案随宿主状态换装（busy/引用态），可见性（空文本
                // 且无 preedit）包装自持
                placeholder: root.busy ? qsTr("任务进行中，发送将入队…")
                    : root.hasQuotes || root.slotHasQuotes ? qsTr("就引用内容说点什么…")
                    : qsTr("给会话发消息…（/ 命令 · @ 文件）")
                // 键道分派（包装 Keys.BeforeItem 内建）：1) suggest 开态优先喂
                // handleKey（Enter 接受补全不发送）；2) undo/redo 键道；3) Enter
                // IME 组合中不发送、无 Shift 上抛 sendRequested（fire 语义含
                // quotes/sendMode 上抛宿主不变）、Shift+Enter 落回 EditorView 换行
                keyHandler: (event) => suggest.handleKey(event)
                Accessible.role: Accessible.Grouping // 外壳降普通 role（nit2，真接口在 EditorView 真件）
                Accessible.name: qsTr("消息输入区")
                onSendRequested: (modifiers) => root.handleEditorSend(modifiers)
            }
            // 键位提示已归位工具条行（右端、窄宽隐藏）——不浮于输入区、不压正文
        }

        // 工具条（原型 .toolbar：gap 4px、padding-top 2px、tool-btn 高 28、钮字
        // uiSm 与菜单项同档）：访问模式左置 | 弹性 spacer + 键位提示 | 上下文 |
        // 推理力度 | 模型触发钮 | 发送区（空闲发送 / busy+草稿 split / busy 无稿停止）
        RowLayout {
            id: toolbar
            objectName: "composerToolbar" // 验收探针（contain 断言明细）
            spacing: Theme.space2
            Layout.fillWidth: true
            // I-206 极窄地板（原根卡 clip 下沉于此，评审三轮）：收拢级全落后
            // 仍放不下时工具条钮溢出——就地裁剪收容「不越卡界」，且不裁
            // suggest 等越卡顶浮层（它是根卡子件，不在本行内；菜单/弹层是
            // Popup，挂窗口 overlay，天然不受裁）；
            // 正常宽不进渲染裁剪通路
            clip: colLayout.width < root.microFloor
            // 布局收缩前提：Qt Layouts 缺省 minimumWidth = implicitWidth（不可缩），
            // 不显式放行则 ColumnLayout 以隐宽为目标排布、整行溢出卡界。
            // 行内收缩配额由 modelBtn（Layout.minimumWidth 56）吸收。
            Layout.minimumWidth: 0
            Layout.topMargin: Theme.space1 // 原型 .toolbar padding-top:2px

            // 访问模式触发钮（二档：完全访问 / 沙箱访问）：着色区分
            //（full=warn 琥珀 / sandbox=sky，取色照原型 .tool-btn.c-sandbox），
            // 点开二档菜单即时生效。U3 收拢第三级：极窄转 icon-only（▢/▣ 表档位）
            Button {
                id: accessBtn
                objectName: "accessModeButton" // 验收探针（触发钮开关 / 菜单锚定断言）
                opacity: accessBtn.down ? 0.7 : 1
                readonly property bool full: root.accessMode === "full"
                implicitHeight: 28 // 原型 .tool-btn height:28px
                // 自然宽（内容驱动显式计隐；读子件 implicit/visible，不读 width
                // ——Layout 子件 width 与 Layout 赋宽互喂即成环）
                implicitWidth: (accessLabel.visible
                    ? accessLabel.implicitWidth + 5 : accessIcon.implicitWidth + 5)
                    + accessCaret.implicitWidth + 16
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                text: full ? qsTr("完全访问") : qsTr("沙箱访问")
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: accessBtn.hovered ? Theme.hover : Theme.hoverOff
                    border.width: 0 // 原型 .tool-btn 无边框纯字色（像素对齐收口）
                }
                contentItem: Row {
                    spacing: Theme.space2
                    Text {
                        id: accessIcon
                        visible: root.levelAccessIcon
                        text: accessBtn.full ? "▢" : "▣"
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiSm
                        color: accessBtn.full ? Theme.warn : Theme.sky
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        id: accessLabel
                        visible: !root.levelAccessIcon
                        text: accessBtn.text
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiSm
                        color: accessBtn.full ? Theme.warn : Theme.sky
                        textFormat: Text.PlainText
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Glyph {
                        id: accessCaret
                        name: "caret-down"
                        size: root.caretBox
                        tint: accessBtn.full ? Theme.warn : Theme.sky
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("访问模式：%1（点击切换）").arg(accessBtn.text)
                // 再点触发钮收起（closePolicy 为 CloseOnPressOutsideParent，钮内按压
                // 不自动收）；键盘同一路径
                Accessible.onPressAction: root.toggleAccessMenu()
                onClicked: root.toggleAccessMenu()
            }

            // 弹性 spacer：中段吃余量，发送簇贴工具条尾缘（原型 .sp flex:1）
            Item {
                implicitHeight: 1
                Layout.fillWidth: true
                Layout.minimumWidth: 4
            }

            // 键位提示（工具条右端、spacer 与发送簇之间；窄宽隐藏——hintShown
            // 阈值判，宁隐不截）：恒在工具条行内，多行增高随行走，不压正文
            Text {
                id: keyHint
                visible: root.hintShown
                text: hintMetrics.text
                color: Theme.faint
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.ui2xs
                textFormat: Text.PlainText
                Layout.alignment: Qt.AlignVCenter
            }

            // 上下文用量触发钮（用量气泡入口）：右簇首项（用户裁决：左侧只留访问
            // 模式，右侧依次 上下文 / 推理力度 / 模型 / 发送区；发送区三态同槽不变序）。
            // 窄宽收 icon-only（与访问钮同档）
            Button {
                id: usageBtn
                objectName: "contextUsageButton"
                opacity: usageBtn.down ? 0.7 : 1
                implicitHeight: 28
                implicitWidth: (usageLabel.visible
                    ? usageGlyph.implicitWidth + 4 + usageLabel.implicitWidth
                    : usageGlyph.implicitWidth) + 16
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: usageBtn.hovered || root.usageBubbleOpen ? Theme.hover : Theme.hoverOff
                    border.width: root.usageBubbleOpen ? 1 : 0
                    border.color: Theme.borderColor
                }
                contentItem: Row {
                    spacing: Theme.space2
                    Text {
                        id: usageGlyph
                        text: "◔"
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiSm
                        color: Theme.mutedForeground
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        id: usageLabel
                        visible: !root.levelAccessIcon
                        text: qsTr("上下文")
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiSm
                        color: Theme.mutedForeground
                        textFormat: Text.PlainText
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("上下文用量")
                Accessible.onPressAction: root.toggleUsageBubble()
                onClicked: root.toggleUsageBubble()
            }

            // 推理力度触发钮（effort 选择器，模型钮左邻）：点开五档菜单
            //（off/low/medium/high/max，business EFFORT_BUDGET 键为准）；窄宽
            // 转 icon+值（「推理力度」前缀 effortCompact 级隐藏）
            Button {
                id: effortBtn
                objectName: "effortButton" // 验收探针（触发钮开关 / 菜单锚定断言）
                opacity: effortBtn.down ? 0.7 : 1
                implicitHeight: 28 // 原型 .tool-btn height:28px
                // 自然宽（内容驱动）：contentItem 隐宽 + 内衬，帽 200
                implicitWidth: Math.min(effortBtn.contentItem.implicitWidth + 16, 200)
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: effortBtn.hovered ? Theme.hover : Theme.hoverOff
                    border.width: 0 // 原型 .tool-btn 无边框纯字色（像素对齐收口）
                }
                contentItem: Item {
                    // 隐宽读子件 implicit/visible（不读 width——width 若带
                    // assigned 反馈与 Layout 赋宽互喂即环）；值项同走 visible
                    // 守卫（M-5，姊妹 modelBtn 口径）：micro 档 icon-only 隐宽
                    // 不再计入隐藏值标签，与 effortIconOnlyNat 阈值常量同式
                    implicitWidth: rowIcon.implicitWidth + (effortPrefix.visible
                        ? effortPrefix.implicitWidth + 5 : 0)
                        + (effortValue.visible ? effortValue.implicitWidth : 0)
                        + rowCaret.implicitWidth + 10
                    implicitHeight: 20

                    Row {
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space2

                        Glyph {
                            id: rowIcon
                            name: "circle-half"
                            size: root.effortIconBox
                            tint: Theme.mutedForeground
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            id: effortPrefix
                            visible: !root.effortCompact
                            text: effortPrefixMetrics.text
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiSm
                            textFormat: Text.PlainText
                            color: Theme.mutedForeground
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            id: effortValue
                            visible: !root.levelMicro // I-206 极窄档再降：icon-only
                            text: root.effortLabel
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiSm
                            textFormat: Text.PlainText
                            color: Theme.mutedForeground
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Glyph {
                            id: rowCaret
                            name: "caret-down"
                            size: root.caretBox
                            tint: Theme.faint
                            anchors.verticalCenter: parent.verticalCenter
                        }
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("推理力度：当前 %1").arg(root.effortLabel)
                // 再点触发钮收起；键盘同一路径
                Accessible.onPressAction: root.toggleEffortMenu()
                onClicked: root.toggleEffortMenu()
            }

            // 模型触发钮（ModelPicker 入工具条，右置发送钮左邻）：显示当前模型名；
            // 宽帽照原型 .tool-btn max-width:200px。收缩优先级（U3 ②「嵌套单可缩
            // 项」口径）：全行唯一可缩件（minimum < implicit），缺额全落此钮标签
            // elide，不做 Layout 比例分配；micro 档标签整收（icon-only）
            Button {
                id: modelBtn
                objectName: "modelPickerButton" // 验收探针（弹层锚定 / 标签宽度断言）
                opacity: modelBtn.down ? 0.7 : 1
                implicitHeight: 28
                // 自然宽 = contentItem 隐宽（icon + 标签宽 + ▾ + 间距×2，
                // 全内容驱动无 width 反馈）+ 内衬 16，帽 200
                implicitWidth: Math.min(modelBtn.contentItem.implicitWidth + 16, 200)
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                text: root.currentModelName
                // 折叠一级吸收体：收缩配额全落此钮——收缩优先级用 max 绑定
                // 显式表达（U3 ②：Layout 过约束时的比例分配滞留 pref 不收缩，
                // 已实证），缺额 = 布局宽 - 其余项布局宽（含提示布局宽），下限
                // 保底；micro 档吸收下限随 icon-only 自然宽（不再保 56 标签位）
                Layout.minimumWidth: root.levelMicro ? root.modelIconOnlyNat : root.modelMinNat
                Layout.maximumWidth: Math.max(
                    root.levelMicro ? root.modelIconOnlyNat : root.modelMinNat,
                    colLayout.width - (accessBtn.implicitWidth + usageBtn.implicitWidth
                        + effortBtn.implicitWidth + root.sendSlotNat
                        + root.hintW + 4 /* spacer 下限 */ + root.toolbarGaps))
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: modelBtn.hovered ? Theme.hover : Theme.hoverOff
                    border.width: 1
                    border.color: Theme.borderColor
                }
                contentItem: Item {
                    // 隐宽走 implicitWidth（内容驱动）而非 label.width——width 带
                    // assigned 反馈（availableWidth），回读即 Layout 分配环
                    implicitWidth: modelIcon.implicitWidth
                        + (modelLabel.visible ? modelLabel.implicitWidth : 0)
                        + modelCaret.implicitWidth + 10
                    implicitHeight: 20

                    Row {
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space2

                        Text {
                            id: modelIcon
                            text: "◈"
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiSm
                            color: Theme.mutedForeground
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            id: modelLabel
                            objectName: "modelPickerButtonLabel"
                            visible: !root.levelMicro
                            // 随钮宽收缩 elide（吸收缺额时逐字截，非整钮裁切）：
                            // 帽 = 钮可用宽（已扣内衬）− icon/▾ − 间距。自然宽下恰为
                            // 标签隐宽——此前重复再扣 16 内衬，当前模型名恒被省略
                            width: visible
                                ? Math.max(0, Math.min(modelLabel.implicitWidth,
                                  modelBtn.availableWidth - modelIcon.width
                                  - modelCaret.width - 10)) : 0
                            text: modelBtn.text
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiSm
                            color: Theme.mutedForeground
                            textFormat: Text.PlainText
                            elide: Text.ElideRight
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Glyph {
                            id: modelCaret
                            name: "caret-down"
                            size: root.caretBox
                            tint: Theme.faint
                            anchors.verticalCenter: parent.verticalCenter
                        }
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("模型选择：当前 %1").arg(modelBtn.text)
                // 再点触发钮收起（Popover 的 closePolicy 同为 CloseOnPressOutsideParent）
                Accessible.onPressAction: root.toggleModelPicker()
                onClicked: root.toggleModelPicker()
            }

            // 发送区（pi-app 三态；永不截断）：空闲=32 圆形发送钮；busy+草稿=
            // 56×32 split（左 32 上箭头=排队，右 24 caret 拉出排队/引导/打断）；
            // busy 无草稿=32 停止钮。槽宽随三态（sendSlotNat），布局常量级判无环。
            Item {
                id: sendSlot
                objectName: "sendSlot"
                implicitWidth: root.sendSlotNat
                implicitHeight: 32
                Layout.minimumWidth: root.sendSlotNat
                Layout.maximumWidth: root.sendSlotNat
                Layout.alignment: Qt.AlignVCenter

                Button {
                    id: sendBtn
                    objectName: "sendButton" // 空闲态探针（工具条次序断言）
                    visible: !root.busy
                    anchors.fill: parent
                    opacity: sendBtn.down ? 0.8 : 1
                    enabled: root.hasDraft
                    hoverEnabled: true
                    leftPadding: 0
                    rightPadding: 0
                    topPadding: 0
                    bottomPadding: 0
                    background: Rectangle {
                        radius: Theme.radiusFull
                        color: sendBtn.enabled ? (sendBtn.hovered ? Qt.darker(Theme.brand, 1.08)
                                                                  : Theme.brand)
                                               : Theme.inset
                        border.width: sendBtn.enabled ? 0 : 1
                        border.color: Theme.borderColor
                    }
                    contentItem: Item {
                        Glyph {
                            anchors.centerIn: parent
                            name: "arrow-up"
                            size: 16
                            tint: sendBtn.enabled ? Theme.primaryForeground : Theme.faint
                        }
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: root.busy ? qsTr("发送 · 排队（%1）").arg(root.keyQueue)
                        : qsTr("发送（%1）").arg(root.keyQueue)
                    Accessible.onPressAction: root.fire("queue")
                    onClicked: root.fire("queue")
                }

                Rectangle {
                    id: splitSend
                    objectName: "sendSplitButton"
                    visible: root.sendSplit
                    anchors.fill: parent
                    radius: Theme.radiusControl
                    color: Theme.brand
                    clip: true

                    Row {
                        anchors.fill: parent
                        spacing: 0

                        Button {
                            id: splitMainBtn
                            objectName: "sendSplitMain"
                            width: root.splitMainW
                            height: 32
                            opacity: splitMainBtn.down ? 0.8 : 1
                            hoverEnabled: true
                            leftPadding: 0
                            rightPadding: 0
                            topPadding: 0
                            bottomPadding: 0
                            background: Rectangle {
                                color: splitMainBtn.hovered ? Qt.darker(Theme.brand, 1.08)
                                                            : "transparent"
                                border.width: 0
                            }
                            contentItem: Item {
                                Glyph {
                                    anchors.centerIn: parent
                                    name: "arrow-up"
                                    size: 16
                                    tint: Theme.primaryForeground
                                }
                            }
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("发送 · 排队（%1）").arg(root.keyQueue)
                            Accessible.onPressAction: root.fire("queue")
                            onClicked: root.fire("queue")
                        }
                        Button {
                            id: splitCaretBtn
                            objectName: "sendSplitCaret"
                            width: root.splitCaretW
                            height: 32
                            opacity: splitCaretBtn.down ? 0.8 : 1
                            hoverEnabled: true
                            leftPadding: 0
                            rightPadding: 0
                            topPadding: 0
                            bottomPadding: 0
                            background: Rectangle {
                                color: splitCaretBtn.hovered ? Qt.darker(Theme.brand, 1.08)
                                                             : "transparent"
                                border.width: 0
                            }
                            contentItem: Item {
                                Glyph {
                                    anchors.centerIn: parent
                                    name: "caret-down"
                                    size: 12
                                    tint: Theme.primaryForeground
                                }
                            }
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("更多消息操作")
                            Accessible.onPressAction: root.toggleLaneMenu()
                            onClicked: root.toggleLaneMenu()
                        }
                    }
                    Rectangle {
                        x: root.splitMainW - 0.5
                        anchors.verticalCenter: parent.verticalCenter
                        width: 1
                        height: 16
                        color: Qt.alpha(Theme.primaryForeground, 0.25)
                    }
                }

                Button {
                    id: stopBtn
                    objectName: "stopButton"
                    visible: root.sendStop
                    anchors.fill: parent
                    opacity: stopBtn.down ? 0.8 : 1
                    hoverEnabled: true
                    leftPadding: 0
                    rightPadding: 0
                    topPadding: 0
                    bottomPadding: 0
                    background: Rectangle {
                        radius: Theme.radiusFull
                        color: stopBtn.hovered ? Theme.hover : Theme.inset
                        border.width: 1
                        border.color: Theme.borderColor
                    }
                    contentItem: Item {
                        Glyph {
                            anchors.centerIn: parent
                            name: "stop"
                            size: 14
                            tint: Theme.foreground
                        }
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("停止")
                    Accessible.onPressAction: root.stopRequested()
                    onClicked: root.stopRequested()
                }
            }
        }
    }

    // 编辑面行高 1.5 已随 QuickMirror EditorView 落地（见
    // EditorInput::syncLineHeight）；原 ComposerEditFormat
    // （TextEdit 家族 QQuickTextDocument 逐块补涂）随换装退役

    // 访问模式二档菜单（StyledMenu——条目纯 [icon] label [对钩]，状态由对钩与
    // 触发钮着色表达）。三个触发钮菜单同款 closePolicy：钮内按压不自动收起，
    // 再点触发钮的开关交给钮的 clicked 切换
    StyledMenu {
        id: accessMenu
        objectName: "accessMenu" // bench 断言探针（开态/窗口内定位）
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent

        StyledMenuItem {
            text: qsTr("完全访问")
            glyph: "▢"
            checked: root.accessMode === "full"
            onTriggered: root.setAccess("full")
        }
        StyledMenuItem {
            text: qsTr("沙箱访问")
            glyph: "▣"
            checked: root.accessMode === "sandbox"
            onTriggered: root.setAccess("sandbox")
        }
    }

    // 发送道动作菜单（split caret 锚定、右缘对齐、上翻）：点选立即以该道发送当前草稿
    StyledMenu {
        id: laneMenu
        objectName: "sendLaneMenu"
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent
        onAboutToHide: root.releasePopoverFocus()

        StyledMenuItem {
            readonly property string level: "queue"
            text: qsTr("排队")
            shortcutText: root.keyQueue
            onTriggered: root.fire(level)
        }
        StyledMenuItem {
            readonly property string level: "steer"
            text: qsTr("引导")
            shortcutText: root.keySteer
            onTriggered: root.fire(level)
        }
        StyledMenuItem {
            readonly property string level: "interrupt"
            text: qsTr("打断")
            shortcutText: root.keyInterrupt
            onTriggered: root.fire(level)
        }
    }

    // 推理力度五档菜单（effort 选择器）：off/low/medium/high/max 以 business
    // EFFORT_BUDGET 键为准；当前档对钩；切换经会话端点 setEffort 运维面
    //（set_effort 命令 → cfg.reasoningEffort，下一请求即生效）。条目显式声明
    //（Menu 的 itemAt/count 面不走 Repeater 代理——StyledMenu 宽度自适应依赖它）
    StyledMenu {
        id: effortMenu
        objectName: "effortMenu" // bench 断言探针（开态/窗口内定位）
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent

        StyledMenuItem {
            readonly property string level: "off"
            text: root.effortLabels[level]
            glyphName: "circle-half"
            checked: root.effort === level
            onTriggered: root.setEffort(level)
        }
        StyledMenuItem {
            readonly property string level: "low"
            text: root.effortLabels[level]
            glyphName: "circle-half"
            checked: root.effort === level
            onTriggered: root.setEffort(level)
        }
        StyledMenuItem {
            readonly property string level: "medium"
            text: root.effortLabels[level]
            glyphName: "circle-half"
            checked: root.effort === level
            onTriggered: root.setEffort(level)
        }
        StyledMenuItem {
            readonly property string level: "high"
            text: root.effortLabels[level]
            glyphName: "circle-half"
            checked: root.effort === level
            onTriggered: root.setEffort(level)
        }
        StyledMenuItem {
            readonly property string level: "max"
            text: root.effortLabels[level]
            glyphName: "circle-half"
            checked: root.effort === level
            onTriggered: root.setEffort(level)
        }
    }

    // 外点收起事件面（suggest 专用——菜单/模型清单/用量气泡都是 Popup，外点收起
    // 由各自 closePolicy 承担，不经此面）：suggest 开态铺满宿主可视域（负向偏移
    // 上探转录区；父链无 clip，越界仍命中）。点击即收——焦点不夺（MouseArea 不进
    // 焦点链，输入框 caret 不动）；Esc 键道由 suggest 自持。
    // z 介于内容与弹层之间：suggest 60 之上的点击不受影响
    MouseArea {
        id: outsideClose
        enabled: suggest.open
        visible: enabled
        z: 49
        x: root.parent ? -root.x : 0
        y: root.parent ? -root.y : 0
        width: root.parent ? root.parent.width : root.width
        height: root.parent ? root.parent.height : root.height
        onClicked: suggest.close()
    }

    // 模型清单弹层：Popover 基座（右缘对齐模型钮、上方弹出、高度随内容、清单封顶
    // 内滚），ModelPicker 为内容件（装填/接线面在本文件）。
    Popover {
        id: modelPopover
        objectName: "modelPickerPopover"
        accessibleName: qsTr("模型选择")
        // 开弹复位过滤词（不跨开关持久——否则重开时清单停在上次过滤结果）
        onAboutToShow: picker.resetFilter()
        onAboutToHide: root.releasePopoverFocus()
        onOpened: picker.focusSearch()

        ModelPicker {
            id: picker
            objectName: "modelPicker"
            anchors.fill: parent
            source: root.modelSource
            models: root.modelSource === "thinking" ? root.thinkingModels : root.piModels
            current: root.piCurrent
            onSourceSelect: (source) => root.selectModelSource(source)
            onSelect: (provider, modelId) => {
                if (root.opLink !== null && typeof root.opLink.setModel === "function")
                    root.opLink.setModel(provider, modelId)
                root.closeModelPicker()
            }
        }
    }

    // 用量气泡：Popover 基座同构（右缘对齐「上下文」钮、上方弹出——钮在工具条
    // 右簇，左缘对齐会越窗右缘），UsageBubble 为内容件（卡片底板与内衬归 Popover，
    // 与模型清单同一浮层语言）
    Popover {
        id: usagePopover
        objectName: "usageBubblePopover"
        accessibleName: qsTr("上下文用量")
        padding: Theme.space6 // 原型气泡内衬 12
        onAboutToHide: root.releasePopoverFocus()

        UsageBubble {
            id: usageBubble
            objectName: "usageBubble"
            anchors.fill: parent
            hasContextUsage: root.hasContextUsage
            contextUsed: root.contextUsed
            contextWindowTokens: root.contextWindowTokens
            contextModel: root.contextModel
            goUsageJson: root.goUsageJson
            goUsageError: root.goUsageError
            modelProvider: root.currentModelProvider
            modelName: root.currentModelName
            onRefreshRequested: root.requestUsageRefresh()
        }
    }

    // suggest 触发注册表（真源/mock 回退装配见 SuggestTriggers）；应答只收本会话端点
    SuggestTriggers {
        id: suggestTriggers
        session: root.session
    }

    // suggest 弹层：与 root 同坐标系（widget 自带 x/y/width/height 几何绑定，
    // 不加 anchors）；z 60 高于外点收起事件面（49）——候选行点击照常接受。
    // editor 挂引擎件（包装内层 QuickMirror EditorView）：真焦点持有者，且其
    // text/cursorPosition/inputMethodComposing 为 TextEdit 同口径读写属性
    SuggestWidget {
        id: suggest
        z: 60
        editor: input.editor
        triggers: suggestTriggers.triggers
    }

    function fire(lane) {
        const mode = lane === "steer" || lane === "interrupt" ? lane : "queue"
        const text = input.text.trim()
        const q = root.activeQuotes
        const hasQ = q !== null && q !== undefined && q.length > 0
        if (text === "" && !hasQ)
            return
        root.compose(text, q, mode)
        input.clear()
        root.quotes = []
        // 槽位清钩：QuoteComposer 暴露 clear() 才调（annotate 泳道契约）
        if (root.slotItem !== null && root.slotItem.clear)
            root.slotItem.clear()
    }

    // 键盘发送道：无修饰=排队、⌘/Ctrl=引导、⇧⌘/Ctrl+Shift=打断（Enter 为主）；
    // 空草稿 busy + 队首 + 无待决审批时无修饰 Enter = fast-track 立即发送队首。
    function laneForModifiers(modifiers) {
        if ((modifiers & Qt.ControlModifier) === 0)
            return "queue"
        return (modifiers & Qt.ShiftModifier) !== 0 ? "interrupt" : "steer"
    }
    function handleEditorSend(modifiers) {
        const plain = (modifiers & (Qt.ControlModifier | Qt.ShiftModifier)) === 0
        if (plain && root.busy && !root.hasDraft && root.queueHeadId !== ""
                && !root.approvalPending) {
            root.sendNowRequested(root.queueHeadId)
            return
        }
        root.fire(root.laneForModifiers(modifiers))
    }

    // 编辑移回（QueuePanel.editRequested → ThinkingSheet.takeQueueEntry）：追加草稿；
    // 当前草稿非空时空两行相接（pi-app appendComposerDraft 同款）。
    function appendDraft(text) {
        if (text === "")
            return
        const current = input.text
        input.text = current.trim() === "" ? text : current + "\n\n" + text
        input.cursorPosition = input.text.length
    }
    function focusInput() {
        input.forceActiveFocus()
    }

    // 访问模式切换：C2 运维面即时生效；无面时本地镜像兜底（bench 可驱动）
    function setAccess(mode) {
        if (root.opLink !== null && typeof root.opLink.setAccessMode === "function") {
            root.opLink.setAccessMode(mode)
            return
        }
        root._fallbackAccessMode = mode
    }

    // 推理力度切换（effort 选择器）：C++ 运维面即时生效（setEffort → set_effort
    // 命令 → cfg.reasoningEffort，下一请求生效）；无面时本地镜像兜底（bench 可驱动）。
    // 非法档严格不动（评审三轮）：白名单单一源 effortLabels（business
    // EFFORT_BUDGET 键），白名单外既不发运维面也不落镜像
    function setEffort(level) {
        if (root.effortLabels[level] === undefined)
            return
        if (root.opLink !== null && typeof root.opLink.setEffort === "function") {
            root.opLink.setEffort(level)
            return
        }
        root._fallbackEffort = level
    }

    // 弹层收起收口（aboutToHide：选中 / 外点与 Esc / 再点触发钮 / 触发钮隐去）：
    // 焦点归还输入框——弹层开态持焦，关闭后焦点落点不可靠，显式拉回键盘不哑。
    // 触发钮随 Composer 一起析构时 input 已空，守卫跳过
    function releasePopoverFocus() {
        if (input)
            input.forceActiveFocus()
    }

    // 触发钮开关（菜单与弹层共用）：开则收起，否则锚定触发钮弹出。再点触发钮即
    // 收起——closePolicy 为 CloseOnPressOutsideParent，钮内按压不自动收，交给
    // clicked 切换。选边（下方放得下贴底缘，否则翻到上方）由 popupAttachedTo 承担
    function togglePopup(popup, anchor) {
        if (popup.visible)
            popup.close()
        else
            popup.popupAttachedTo(anchor, root.popoverGap)
    }

    // 访问模式 / 发送模式 / 推理力度菜单：触发钮与 Accessible 同一路径
    function toggleAccessMenu() {
        root.togglePopup(accessMenu, accessBtn)
    }

    // 发送道菜单（split caret 锚定、右缘对齐；开则收，否则上翻弹出）
    function toggleLaneMenu() {
        if (laneMenu.visible)
            laneMenu.close()
        else
            laneMenu.popupAttachedTo(splitCaretBtn, root.popoverGap, true)
    }

    function toggleEffortMenu() {
        root.togglePopup(effortMenu, effortBtn)
    }

    // 模型清单双侧刷新（Component.onCompleted / model_switched 回流）
    function requestModels() {
        if (root.opLink === null)
            return
        if (typeof root.opLink.requestModelsFor === "function") {
            root.opLink.requestModelsFor("thinking")
            root.opLink.requestModelsFor("pi")
        }
    }

    // ModelPicker 来源切换（onSourceSelect）：更新展示源 + 按源刷新清单
    function selectModelSource(source) {
        const src = String(source) === "pi" ? "pi" : "thinking"
        root.modelSource = src
        root._sourcePinned = true
        if (root.opLink !== null && typeof root.opLink.requestModelsFor === "function")
            root.opLink.requestModelsFor(src)
    }

    // 模型清单弹层：触发钮开关；openModelPicker 为显式入口（bench / 截图 / 自检
    // 驱动）。与用量气泡互斥
    function toggleModelPicker() {
        if (modelPopover.visible)
            root.closeModelPicker()
        else
            root.openModelPicker()
    }

    function openModelPicker() {
        usagePopover.close()
        modelPopover.popupAttachedTo(modelBtn, root.popoverGap)
    }

    function closeModelPicker() {
        modelPopover.close()
    }

    // 用量气泡开合：打开即拉一次用量（real → 会话端点 requestUsage；
    // bench/mock 经 opLink 注入面同路径）
    function toggleUsageBubble() {
        if (usagePopover.visible)
            root.closeUsageBubble()
        else
            root.openUsageBubble()
    }

    function openUsageBubble() {
        modelPopover.close()
        usagePopover.popupAttachedTo(usageBtn, root.popoverGap)
        if (root.opLink !== null && typeof root.opLink.requestUsage === "function")
            root.opLink.requestUsage()
    }

    function closeUsageBubble() {
        usagePopover.close()
    }

    function requestUsageRefresh() {
        if (root.opLink !== null && typeof root.opLink.requestUsage === "function")
            root.opLink.requestUsage()
    }

    // 托管 QuoteComposer 访问面（跨泳道对接点）：选区「引用并批注」落点、
    // 恢复批注（编辑移回不抢焦点）与清空入口，转发槽位 Loader.item
    //（QuoteComposer 冻结 API quotes/compose/clear/restoreQuotes）；槽位未就绪 no-op。
    function addQuote(q) {
        if (root.slotItem !== null && root.slotItem.addQuote)
            root.slotItem.addQuote(q)
    }

    function restoreQuotes(list) {
        if (list === null || list === undefined || list.length === 0)
            return
        if (root.slotItem !== null && root.slotItem.restoreQuotes) {
            root.slotItem.restoreQuotes(list)
            return
        }
        for (let i = 0; i < list.length; i++)
            root.addQuote(list[i])
    }

    function clearQuotes() {
        if (root.slotItem !== null && root.slotItem.clear)
            root.slotItem.clear()
    }
}
