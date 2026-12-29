pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import QtQml
import Steer
import "suggest"
import "editor"

// 输入区（编辑器级重写）：EditorInput（QuickMirror EditorView 包装），
// 键道/placeholder/行高语义同前（Enter 发送、Shift+Enter 换行、Ctrl+Z /
// Ctrl+Shift+Z / Ctrl+Y 撤销重做）+ 引用 chips 槽 + 编辑器级 suggest 弹层
//（/ 斜杠命令静态表——Phase 1 pi-durable 自有能力，无 @ 文件）。
//
// 视觉纪律：纯色 surface（磨砂禁用）；聚焦不改边框、无焦点描边——caret 即
// 焦点指示；placeholder 为输入框背景 Text（文本为空且无 preedit 时可见）。
//
// 结构（根卡容纳面）：根卡内**单一 ColumnLayout**（引用槽位/chips 行条件
// 显隐 + 输入区 + 工具条行），根 implicitHeight = layout.implicitHeight +
// 上下 margin；工具条宽绑卡内宽（Layout.fillWidth）——任何子件不越卡界，
// 多行增高时 layout implicit 随动、卡片整卡长高。
//
// 工具条（RowLayout 语义）：
//   middle   弹性 spacer（Layout.fillWidth；工具条收缩缺额全由它吃）
//   trailing 历史会话触发钮（icon-only；弹层与宿主 focus/instantiate 归 sheet，
//            本件只上抛 historyRequested）|
//            上下文用量触发钮（icon-only ◔；用量气泡入口）|
//            思考档位触发钮（pi 档位值 off/low/medium/high/max + ▾，五档菜单，
//            select → conversation.setThinkingLevel 直调）| 模型触发钮（标签
//            provider · model，定宽；ModelPicker 自持，select →
//            conversation.setModel 直调）| 发送区三态（空闲=圆形发送钮；busy+草稿=
//            56×32 split 钮：左=排队(followUp)、右 caret 拉出排队/引导/打断；
//            busy 无草稿=停止钮）
//
// 模型钮定宽：钮宽 = clamp(当前模型标签实测宽 + 钮内 chrome（icon + ▾ + 间距 +
//   内衬），56, 200)；清单宽幅不参与（Phase 1 目录来自 PianoModelModel，定宽只随
//   当前标签变即可避免选中跳动）；超帽由钮内 elide 兜底。
//
// 折叠优先级（窄宽自右向左收）：spacer 吃缺额 → 模型钮 icon-only（levelMicro，
//   I-206 极窄地板）→ 仍不够工具条 clip 兜底 → 发送区永不截断。历史/用量钮
//   icon-only 恒定宽，不参与收拢。
//
// 宽帽：composerMaxWidth = 160 × 输入体等宽列宽（contentColumns）+ 输入体内衬 +
//   卡内边距 + 边框；宿主（PianoSheet）据它居中限宽。
//
// suggest：SuggestWidget 锚定 input.editor.cursorRectangle（只出现在光标上方，高度帽
// 不翻面）；键盘经 Keys.BeforeItem 优先喂 defaultKeymap——suggest 开启时
// Up/Down/PageUp/PageDown/Esc/Enter/Tab 全归弹层，Enter 优先接受补全不发送；
// 关闭时键道原样（Enter 发送、Shift+Enter 换行不变）。焦点始终留在输入框。
// IME 双守卫（composing 与 inputMethodComposing 两独立源）：包装键道组合态
// 守卫前移（组合中按键先落引擎，不进 suggest）+ suggest handleKey 自持守卫。
//
// 斜杠命令（静态八条）：键入 "/" 弹候选（model/thinking/compact/rename/reset/
// new/history/help），Enter 接受插入 "/cmd "；发送时 trimmed 文本以 "/" 起首且首段命中
// 命令表 → commandRequested(name, args)（args = 余部去前导空白）替代 compose；
// 未知的 "/x" 按纯文本发送。帮助文案归 sheet（本件只上抛）。
//
// 引用（quotes）双通道：
//   内建 quotes 属性 + chips（P1 通路，槽位为 null 时沿用）；
//   冻结槽位 quoteComposer（Component）：PianoSheet 注入 QuoteComposer，
//   非 null 时替换 chips 区渲染；compose(text, quotes, sendMode) 的 quotes 透传
//   槽位组件的 quotes 属性（组件暴露 clear() 则发送后调用清钩）。
//
// 发送三车道（durable 原词）：sendMode ∈ "followUp" | "steer" | "interrupt"
//（空闲态 sheet 忽略 mode 直接 send）。键盘：Enter=排队（followUp）、⌘/Ctrl+Enter=
// 引导（steer）、⇧⌘/Ctrl+Shift+Enter=打断（interrupt）；split caret 菜单显式三选。
// 「边界一次全放」是 sidecar 的 steeringMode/followUpMode 职责，本件只管选道。
// busy + 空草稿 + 无修饰 Enter = fast-track 立即发送收件箱队首（sendNowRequested）。
//
// 无模型门控：会话在场且未选模型（modelId === ""）时，全部发送入口（发送钮 /
// split 主体 / 发送道菜单三车道 / 键盘 Enter 三道 / fast-track Enter）拦下——开
// 模型选择器 + 内联提示「先选择模型」，草稿保留；斜杠命令不拦（不依赖模型）。
// 模型钮换「选择模型」+ 工具条注意色（Theme.warn）警示装。目录为空时的成因
// 一句话由 sheet 的 catalogDiagnosis 生成、透传 ModelPicker 空态展示。
//
// 浮层（档位/发送模式菜单、模型清单、用量气泡、登录卡）：全部是锚定触发钮的
// Popup（Controls 语义承担越窗重定位、外点/Esc 收起、焦点）。Composer 恒在
// sheet 底部、下方没有空间，而 Popup 自带的重定位只平移不换边——选边由
// PopupAnchor 判定（StyledMenu.popupAttachedTo / Popover.popupAttachedTo）。
// 触发钮 closePolicy 为 CloseOnPressOutsideParent，再点触发钮即收起。
// suggest 弹层是光标锚定的 inline Item（焦点须留在输入框），外点收起仍走 outsideClose。
//
// 图片粘贴附件：⌘V 粘贴仲裁（ImageAttachment.arbitratePaste，C++ 静态判定）→
// 归一化（ImageAttachment.prepare，QtConcurrent 离 UI 线程）→ 附件条 ImageStrip
//（thumb 缩略、三态、移除/重试）→ 发送随 compose(images) 上抛。compose 携带的
// images 是协议形（ImageInput）：base64 条目 → {dataBase64, mimeType}（文件路径
// 条目经 addFromPath 读入同一归一化管线）。拖拽落图：sheet 持 DropArea（图片
// URL 判定与悬停遮罩归 sheet），落点上抛 addDroppedImages(urls) 逐个进管线。
// 能力门控恒放行：
// PianoModelModel 目录无 input 模态角色（「input 可用才拦，缺省放行」）。表格文本
// 优先按文本（不误判为图）。发送拦截：附件有 preparing / failed 条目时不发送
//（内联提示），不静默部分发送。
Rectangle {
    id: root

    // ---- 冻结槽位（PianoSheet 注入点）----
    property Component quoteComposer: null
    // 引用 chips 槽：[{text, comment, source{...}}]，发送后清空（内建通道）
    property list<var> quotes: []
    // ---- 数据面（sheet 注入）----
    // 会话端点：busy / inbox 队首 / 模型+思考档位 / 用量输入
    property PianoConversation conversation: null
    // 模型目录（PianoLink.models）：模型清单 + 登录入口
    property PianoModelModel models: null
    // 目录诊断（PianoSheet 生成注入）：目录为空时的成因一句话，透传 ModelPicker
    // 空态展示；"" = 目录健康或 report 未就绪
    property string catalogDiagnosis: ""

    // ---- 弹层开态（Popup.visible 别名：close() 即时为假）----
    readonly property alias usageBubbleOpen: usagePopover.visible
    readonly property alias modelPickerOpen: modelPopover.visible
    readonly property alias loginCardOpen: loginPopover.visible
    // 弹层与触发钮的间隙
    readonly property int popoverGap: Theme.space2

    // ---- 契约面（signal 置 property 声明之后）----
    // 发送信号：quotes 来自 quoteComposer 槽位组件（未注入时内建 quotes）；
    // sendMode 为本次发送道（"steer"|"followUp"|"interrupt"；空闲态 sheet 忽略）；
    // images 为协议形待发图片（[{dataBase64, mimeType} | {path, mimeType}]；空列表
    // = 无图）。既有消费者少写一个形参在 QML 合法。
    signal compose(string text, var quotes, string sendMode, var images)
    // 停止钮：中止当前轮（不发送新消息）
    signal stopRequested()
    // fast-track / 行尾 Zap：立即发送收件箱队首/指定条目（sheet：queueRemove + send）
    signal sendNowRequested(string submissionId)
    // 斜杠命令：name 不带 "/"，args = 余部去前导空白；未知 "/x" 不上抛（按纯文本发）
    signal commandRequested(string name, string args)
    // 历史会话弹层开关请求（工具条「历史」钮 / sheet 的 /history 命令同一路径）：
    // 弹层自持在本件（Popover 基座，与 ModelPicker / UsageBubble 同级互斥）
    signal historyRequested()
    // 分叉 graph 内点击子代理节点：宿主开只读页签（与 TranscriptView 同一意图）
    signal subagentOpenRequested(string conversationId)

    // ---- 会话派生面（全部读 conversation，无本地镜像）----
    readonly property bool busy: root.conversation !== null && root.conversation.busy
    readonly property string currentModelProvider: root.conversation !== null
        ? root.conversation.modelProvider : ""
    readonly property string currentModelModelId: root.conversation !== null
        ? root.conversation.modelId : ""
    // 无模型门控态：会话在场且未选模型（modelId === ""）——全部发送入口拦下
    //（开模型选择器 + 内联提示，草稿保留），模型钮换「选择模型」警示装
    readonly property bool needsModel: root.conversation !== null
        && root.currentModelModelId === ""
    // 思考档位（pi 档位 off/low/medium/high/max；durable Agent 解析缺省 off）
    readonly property string thinkingLevel: root.conversation !== null
        && root.conversation.thinkingLevel !== "" ? root.conversation.thinkingLevel : "off"
    readonly property list<string> thinkingLevels: ["off", "low", "medium", "high", "max"]
    // 收件箱队首 id（""=无；fast-track 用；write 行不计入面板但计入队首语义——
    // 队首即 inbox 首行原序；inboxRevision 使队首随行集变化重读）
    // qmllint disable missing-property
    readonly property string queueHeadId: root.inboxRevision >= 0 && inboxRows.count > 0
        ? String(inboxRows.objectAt(0).submissionId) : ""
    // qmllint enable missing-property
    // （queueHeadId 的 missing-property 局部 disable 在声明上方）

    // 当前模型行（PianoModelModel 按 provider+modelId 查行）：行查找经 Instantiator
    // 投影（QML 无声明式行读取）。两个名字各归其位：
    //   currentModelLabel  provider · model —— 触发钮标签 / 读屏名 / 定宽量尺
    //   currentContextWindow —— 当前模型上下文窗口（用量气泡）
    // Instantiator delegate 的 required 角色在 qmllint 6.12.1 不可推断
    //（objectAt 动态类型；运行时语义由 qmltest 钉住）——局部 disable
    // qmllint disable missing-property
    function findModelRow() {
        const stamp = root.modelRevision // 行集变化（含等行数 reset）→ 重查
        for (let i = 0; i < modelRows.count; i++) {
            const r = modelRows.objectAt(i)
            if (r.provider === root.currentModelProvider
                    && r.modelId === root.currentModelModelId)
                return r
        }
        return null
    }
    // /model 参数领地候选行（modelItemsFrom 的输入行：provider/providerName/id/name；
    // label/detail/routeKey 由内核投影）：每次现读，无本地镜像
    function catalogRows() {
        const out = []
        for (let i = 0; i < modelRows.count; i++) {
            const r = modelRows.objectAt(i)
            out.push({ provider: r.provider, providerName: r.providerName,
                id: r.modelId, name: r.modelName })
        }
        return out
    }
    // qmllint enable missing-property

    readonly property string currentModelLabel: {
        if (root.needsModel)
            return qsTr("选择模型")
        const r = root.findModelRow()
        const provider = r !== null && r.providerName !== "" ? r.providerName
            : root.currentModelProvider
        const name = r !== null && r.modelName !== "" ? r.modelName : root.currentModelModelId
        if (provider === "" && name === "")
            return qsTr("模型")
        if (name === "")
            return provider
        if (provider === "")
            return name
        return provider + " \u00b7 " + name
    }

    readonly property int currentContextWindow: {
        const r = root.findModelRow()
        return r !== null ? r.contextWindow : 0
    }

    Instantiator {
        id: modelRows
        model: root.models

        delegate: QtObject {
            required property string provider
            required property string providerName
            required property string modelId
            required property string modelName
            required property int contextWindow
        }
    }

    // 目录重置的缓存序号：等行数 reset 不触发 count 之外的绑定依赖，行查找靠它
    // 重算（Instantiator 先建连，delegate 已更新再投影）
    property int modelRevision: 0

    onModelsChanged: root.modelRevision++

    Connections {
        target: root.models

        function onDataChanged() { root.modelRevision++ }
        function onLayoutChanged() { root.modelRevision++ }
        function onRowsMoved() { root.modelRevision++ }
        function onRowsInserted() { root.modelRevision++ }
        function onRowsRemoved() { root.modelRevision++ }
        function onModelReset() { root.modelRevision++ }
    }

    Instantiator {
        id: inboxRows
        model: root.conversation !== null ? root.conversation.inbox : null

        delegate: QtObject {
            required property string submissionId
            required property string mode
        }
    }

    // 收件箱行集变化（含 dataChanged / rowsMoved 等行数变化）→ 队首重读
    property int inboxRevision: 0

    Connections {
        target: root.conversation !== null ? root.conversation.inbox : null

        function onDataChanged() { root.inboxRevision++ }
        function onLayoutChanged() { root.inboxRevision++ }
        function onRowsMoved() { root.inboxRevision++ }
        function onRowsInserted() { root.inboxRevision++ }
        function onRowsRemoved() { root.inboxRevision++ }
        function onModelReset() { root.inboxRevision++ }
    }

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
    // 可发送（hasDraft：文本非空或带批注）；有附件亦可发（纯图无文本）
    readonly property bool hasDraft: input.text.trim() !== "" || activeQuotes.length > 0
        || images.length > 0

    // ---- 图片附件 ----
    // 附件列表：[{type:"image", data, mimeType, width, height, byteLength, thumb,
    // thumbMime, state:"preparing"|"ready"|"failed", error?}]（ImageStrip 展示形）；
    // 发送后清空（与 quotes 同拍）。compose 携带协议形（见 protocolImages）。
    readonly property alias images: attacher.images
    // 门控内联提示（"图片处理中" / "有图片处理失败"）：被拦下时显示约 4s 后淡出
    property bool _gateHintVisible: false
    property string _gateHintText: ""
    // Phase 1 门控恒放行（PianoModelModel 无 input 模态角色）；写点保留在 handlePasteKey
    readonly property bool modelAcceptsImages: true

    // ---- 160 列宽帽（composer 最大宽度容纳 160 字符列）----
    readonly property int contentColumns: 160
    // 等宽列宽：以输入体字体（EditorInput 引擎真源）量 "0"；下限 0.6 em 兜底字体缺失环境
    readonly property real columnWidth: Math.max(columnMetrics.advanceWidth,
        columnMetrics.font.pixelSize * 0.6)
    // 卡宽帽：160 列文本 + 输入体内衬×2 + 卡内边距（colLayout margins）×2 + 边框×2
    readonly property real composerMaxWidth: Math.ceil(root.contentColumns * root.columnWidth)
        + input.hPad * 2 + Theme.space4 * 2 + root.border.width * 2

    // ---- 工具条折叠（收拢级；常量阈值：TextMetrics / C++ 实测，无按钮隐宽反馈）----
    // 级判输入一律读布局外层 colLayout.width（读 toolbar.width 已实证成环）。
    // 收拢顺序（窄→宽恢复）：spacer 吃缺额 → 模型钮 icon-only（levelMicro）→
    // 仍不够则工具条 clip 兜底（I-206 地板）。
    // 上下文用量钮（icon-only 单态）：icon + 内衬 16
    readonly property real usageIconNat: usageIconMetrics.advanceWidth + 16
    // 历史会话钮（icon-only 单态）：Glyph 14 + 内衬 16（fixed，不走量宽）
    readonly property real historyIconNat: 30
    // 思考档位钮（单态：值 + ▾）：值 + 缝 4 + ▾ + 内衬 16
    readonly property real effortNat: effortValueMetrics.advanceWidth + Theme.space2
        + root.caretBox + 16
    // 发送区三态：空闲=32 圆形发送钮；busy+草稿=56×32 split；busy 无草稿=32 停止钮
    readonly property bool sendSplit: root.busy && root.hasDraft
    readonly property bool sendStop: root.busy && !root.hasDraft
    readonly property real splitMainW: 32
    readonly property real splitCaretW: 24
    readonly property real splitSendNat: root.splitMainW + root.splitCaretW // 56
    readonly property bool _isMac: Qt.platform.os === "osx"
    readonly property string keyQueue: "Enter"
    readonly property string keySteer: root._isMac ? "⌘ Enter" : "Ctrl Enter"
    readonly property string keyInterrupt: root._isMac ? "⇧ ⌘ Enter" : "Shift Ctrl Enter"
    // 模型钮 chrome：icon + ▾ + 间距×2 + 内衬 16（即 icon-only 态自然宽）
    readonly property real modelIconOnlyNat: modelIconMetrics.advanceWidth
        + root.caretBox + 26 // 内衬 16 + 缝×2
    // 模型钮下限 / 上限：icon + ▾ + 内衬 + 省略号余量；帽照原型 .tool-btn max-width:200px
    readonly property real modelMinNat: 56
    readonly property real modelMaxNat: 200
    // 当前模型标签实测宽（定宽只随当前标签变）
    readonly property real modelLabelMaxNat: Math.max(modelLabelMetrics.advanceWidth,
        modelIconMetrics.advanceWidth)
    // 模型钮定宽
    readonly property real modelBtnWidth: Math.max(root.modelMinNat,
        Math.min(Math.ceil(root.modelLabelMaxNat) + root.modelIconOnlyNat, root.modelMaxNat))
    readonly property real sendNat: 32 // 空闲发送 / 停止钮宽度，永不截断（常量无隐宽回环）
    readonly property real sendSlotNat: root.sendSplit ? root.splitSendNat : root.sendNat
    // 缝隙常量：恒 6 项（含 spacer）5 缝 × spacing 4 + spacer min 4
    readonly property real toolbarGaps: 24
    // I-206 极窄：模型钮转 icon-only；低于 micro 阈值的自然宽再切工具条 clip 兜底
    //（溢出收容在行内；浮层越卡顶可见，不受裁）
    readonly property bool levelMicro:
        colLayout.width < historyIconNat + usageIconNat + effortNat + modelBtnWidth
            + sendSlotNat + toolbarGaps + 8
    readonly property real microFloor: historyIconNat + usageIconNat + effortNat
        + modelIconOnlyNat + sendSlotNat + toolbarGaps

    // caret-down Glyph box width (fixed by icon size, not font metrics)
    readonly property real caretBox: 10

    // 验收面（bench/截图驱动用）：输入框与 suggest 弹层句柄；
    // 菜单探针（Popup 非 Item 不入 item children 树，bench 经别名直取）
    readonly property alias inputArea: input
    readonly property alias suggestWidget: suggest
    readonly property alias benchEffortMenu: effortMenu
    readonly property alias benchLaneMenu: laneMenu
    readonly property alias benchModelPopover: modelPopover
    readonly property alias benchUsagePopover: usagePopover
    readonly property alias benchLoginPopover: loginPopover
    readonly property alias benchToolbar: toolbar // clip 下沉验收探针（qmltest）
    // 历史钮（sheet 侧弹层锚定件）
    readonly property alias historyButton: historyBtn

    implicitWidth: 400
    // 根卡容纳面：全部子件在单一 ColumnLayout 内，卡片随内容整卡长高
    implicitHeight: colLayout.implicitHeight + 16
    // 原型 .composer：r-card 16px（rounded-2xl）
    radius: Theme.radiusCanvas
    color: Theme.card
    border.width: 1
    border.color: Theme.borderColor
    // I-206 极窄地板的 clip 已下沉工具条行（评审三轮：根卡 clip 会裁掉
    // z=49/60 越界浮层——suggest drop-up 悬于卡顶之上）

    // 等宽列宽量尺（160 列宽帽用）：字体读输入体引擎真源，随字体/字号变化重量
    TextMetrics {
        id: columnMetrics
        font.family: input.editor.fontFamily
        font.pixelSize: input.editor.fontSize
        text: "0"
    }
    // 档位钮级判宽测（12px 字号与工具条钮字同阶）
    TextMetrics {
        id: effortValueMetrics
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiSm
        text: root.thinkingLevel
    }
    TextMetrics {
        id: modelLabelMetrics
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiSm
        text: root.currentModelLabel
    }
    TextMetrics {
        id: modelIconMetrics
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiSm
        text: "◈"
    }
    TextMetrics {
        id: usageIconMetrics
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiSm
        text: "◔"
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

        // 附件条：有附件才占位；Flow 在 160 列宽帽内排布不溢出
        ImageStrip {
            id: imageStrip
            objectName: "composerImageStrip"
            images: root.images
            visible: root.images.length > 0
            Layout.fillWidth: true
            onRemoveRequested: (index) => attacher.remove(index)
            onRetryRequested: (index) => attacher.retry(index)
        }

        // 门控内联提示：被拦下时显示约 4s 后淡出（reduceMotion 直接隐）；Theme.faint
        Text {
            id: gateHint
            objectName: "composerGateHint"
            visible: root._gateHintVisible
            Layout.fillWidth: true
            text: root._gateHintText
            color: Theme.faint
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiXs
            textFormat: Text.PlainText
            // 淡出遵守 Theme.reduceMotion：关动效时直接显隐
            opacity: 1
            Behavior on opacity {
                enabled: !Theme.reduceMotion
                OpacityAnimator { duration: 220 }
            }
            // 显式 restart（不被属性绑定驱动）：每次被拦下都重新计满 4s
            Timer {
                id: gateHintTimer
                interval: 4000
                repeat: false
                onTriggered: root._gateHintVisible = false
            }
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
                        font.family: PianoTokens.sans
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
        // caret 即焦点指示）。多行自适应 + 高度帽（超出滚动）
        Item {
            id: inputWrap
            implicitHeight: input.implicitHeight
            Layout.fillWidth: true

            EditorInput {
                id: input
                anchors.fill: parent
                // placeholder 文案随宿主状态换装（busy/引用态），可见性（空文本
                // 且无 preedit）包装自持
                placeholder: root.busy ? qsTr("任务进行中，发送将排入收件箱…")
                    : root.hasQuotes || root.slotHasQuotes ? qsTr("就引用内容说点什么…")
                    : qsTr("给会话发消息…（/ 命令）")
                // 键道分派（包装 Keys.BeforeItem 内建）：0) 粘贴仲裁：⌘V 且剪贴板
                // 有图 → 截获（返回 true，引擎内置 Paste 分支不可达——不双写）；表格
                // 文本优先按文本放行；1) suggest 开态优先喂 handleKey；2) Enter 分派
                // 见包装（⌘/Ctrl+Enter 先于 suggest 分派）
                keyHandler: (event) => {
                    if (root.handlePasteKey(event))
                        return true
                    return suggest.handleKey(event)
                }
                Accessible.role: Accessible.Grouping // 外壳降普通 role（真接口在 EditorView 真件）
                Accessible.name: qsTr("消息输入区")
                onSendRequested: (modifiers) => root.handleEditorSend(modifiers)
            }
        }

        // 工具条（原型 .toolbar：gap 4px、padding-top 2px、tool-btn 高 28、钮字
        // uiSm 与菜单项同档）：弹性 spacer | 上下文用量（icon）| 思考档位 |
        // 模型触发钮 | 发送区（空闲发送 / busy+草稿 split / busy 无稿停止）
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
            // 行内收缩缺额由 spacer（fillWidth，min 4）吃尽；各钮定宽不缩。
            Layout.minimumWidth: 0
            Layout.topMargin: Theme.space1 // 原型 .toolbar padding-top:2px

            // 弹性 spacer：中段吃余量，右簇贴工具条尾缘（原型 .sp flex:1）
            Item {
                implicitHeight: 1
                Layout.fillWidth: true
                Layout.minimumWidth: 4
            }

            // 历史会话触发钮（重开历史会话入口；弹层归 sheet——需要宿主
            // focusSheet / instantiate，本件只上抛）：icon-only 单态（读屏名补语义）
            Button {
                id: historyBtn
                objectName: "historyButton"
                opacity: historyBtn.down ? 0.7 : 1
                implicitHeight: 28
                implicitWidth: root.historyIconNat
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: historyBtn.hovered ? Theme.hover : Theme.hoverOff
                    border.width: 0
                }
                contentItem: Item {
                    Glyph {
                        anchors.centerIn: parent
                        name: "archive"
                        size: 14
                        tint: Theme.mutedForeground
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("历史会话")
                Accessible.onPressAction: root.toggleHistory()
                onClicked: root.toggleHistory()
            }

            // 上下文用量触发钮（用量气泡入口）：icon-only 单态（读屏名补语义）
            Button {
                id: usageBtn
                objectName: "contextUsageButton"
                opacity: usageBtn.down ? 0.7 : 1
                implicitHeight: 28
                implicitWidth: root.usageIconNat
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: usageBtn.hovered || root.usageBubbleOpen ? Theme.hover : Theme.hoverOff
                    border.width: root.usageBubbleOpen ? 1 : 0
                    border.color: Theme.borderColor
                }
                contentItem: Text {
                    id: usageGlyph
                    text: "◔"
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiSm
                    color: Theme.mutedForeground
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("本会话用量")
                Accessible.onPressAction: root.toggleUsageBubble()
                onClicked: root.toggleUsageBubble()
            }

            // 思考档位触发钮（pi 档位原词，模型钮左邻）：仅英文档位值 + ▾，点开
            // 五档菜单（off/low/medium/high/max）；无前缀文本、无 icon；读屏名
            // 保留「思考档位」语义；select → conversation.setThinkingLevel 直调
            Button {
                id: effortBtn
                objectName: "thinkingLevelButton" // 验收探针（触发钮开关 / 菜单锚定断言）
                opacity: effortBtn.down ? 0.7 : 1
                implicitHeight: 28 // 原型 .tool-btn height:28px
                // 自然宽（内容驱动：值 + 缝 + ▾ + 内衬），与级判常量 effortNat 同式
                implicitWidth: effortValue.implicitWidth + Theme.space2 + rowCaret.implicitWidth + 16
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: effortBtn.hovered ? Theme.hover : Theme.hoverOff
                    border.width: 0 // 原型 .tool-btn 无边框纯字色（像素对齐收口）
                }
                contentItem: Row {
                    spacing: Theme.space2

                    Text {
                        id: effortValue
                        text: root.thinkingLevel
                        font.family: PianoTokens.sans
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
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("思考档位：当前 %1").arg(root.thinkingLevel)
                // 再点触发钮收起；键盘同一路径
                Accessible.onPressAction: root.toggleThinkingPicker()
                onClicked: root.toggleThinkingPicker()
            }

            // 模型触发钮（ModelPicker 入工具条，右置发送钮左邻）：标签 provider · model。
            // 定宽（头注「模型钮定宽」）：min = max = implicit = modelBtnWidth，不参与
            // 收缩；超帽由钮内 elide 兜底；micro 档标签整收（icon-only）
            Button {
                id: modelBtn
                objectName: "modelPickerButton" // 验收探针（弹层锚定 / 标签宽度断言）
                opacity: modelBtn.down ? 0.7 : 1
                implicitHeight: 28
                readonly property real pinnedWidth: root.levelMicro ? root.modelIconOnlyNat : root.modelBtnWidth
                implicitWidth: pinnedWidth
                Layout.minimumWidth: pinnedWidth
                Layout.maximumWidth: pinnedWidth
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                text: root.currentModelLabel
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: modelBtn.hovered ? Theme.hover : Theme.hoverOff
                    border.width: 1
                    border.color: Theme.borderColor
                }
                contentItem: Item {
                    implicitHeight: 20

                    Row {
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space2

                        Text {
                            id: modelIcon
                            text: "◈"
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiSm
                            // 无模型警示装：工具条已有的注意色（Theme.warn，同凭据徽标）
                            color: root.needsModel ? Theme.warn : Theme.mutedForeground
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            id: modelLabel
                            objectName: "modelPickerButtonLabel"
                            visible: !root.levelMicro
                            // 填满钮内可用宽（已扣 icon/▾/间距）：定宽下短名左对齐留白，
                            // 超帽钮内省略。不回读自身 implicitWidth——width 赋值触发
                            // 布局重算、隐宽同步通知，回读即 Binding loop（实证）
                            width: visible
                                ? Math.max(0, modelBtn.availableWidth - modelIcon.width
                                  - modelCaret.width - 10) : 0
                            text: modelBtn.text
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiSm
                            color: root.needsModel ? Theme.warn : Theme.mutedForeground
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
                Accessible.name: root.needsModel
                    ? qsTr("模型选择：未选模型，点按打开选择器")
                    : qsTr("模型选择：当前 %1").arg(modelBtn.text)
                // 再点触发钮收起（Popover 的 closePolicy 同为 CloseOnPressOutsideParent）
                Accessible.onPressAction: root.toggleModelPicker()
                onClicked: root.toggleModelPicker()
            }

            // 发送区（三态；永不截断）：空闲=32 圆形发送钮；busy+草稿=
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
                    Accessible.name: qsTr("发送（%1）").arg(root.keyQueue)
                    Accessible.onPressAction: root.fire("followUp")
                    onClicked: root.fire("followUp")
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
                            Accessible.onPressAction: root.fire("followUp")
                            onClicked: root.fire("followUp")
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

    // 发送道动作菜单（split caret 锚定、右缘对齐、上翻）：点选立即以该道发送当前
    // 草稿。三车道 durable 原词：排队=followUp（边界后投递）、引导=steer、打断=interrupt
    StyledMenu {
        id: laneMenu
        objectName: "sendLaneMenu"
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent
        onAboutToHide: root.releasePopoverFocus()

        StyledMenuItem {
            readonly property string lane: "followUp"
            text: qsTr("排队")
            shortcutText: root.keyQueue
            onTriggered: root.fire(lane)
        }
        StyledMenuItem {
            readonly property string lane: "steer"
            text: qsTr("引导")
            shortcutText: root.keySteer
            onTriggered: root.fire(lane)
        }
        StyledMenuItem {
            readonly property string lane: "interrupt"
            text: qsTr("打断")
            shortcutText: root.keyInterrupt
            onTriggered: root.fire(lane)
        }
    }

    // 思考档位五档菜单（off/low/medium/high/max，pi 档位原词；条目文本即英文档位
    // 字面量，不入 i18n）；当前档对钩；切换 → conversation.setThinkingLevel 直调。
    // 条目显式声明（StyledMenu 宽度自适应依赖它）
    StyledMenu {
        id: effortMenu
        objectName: "thinkingMenu" // bench 断言探针（开态/窗口内定位）
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent

        StyledMenuItem {
            readonly property string level: "off"
            text: level
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "low"
            text: level
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "medium"
            text: level
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "high"
            text: level
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "max"
            text: level
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
    }

    // 外点收起事件面（suggest 专用——菜单/弹层都是 Popup，外点收起
    // 由各自 closePolicy 承担）：suggest 开态铺满宿主可视域（负向偏移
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
    // 内滚），ModelPicker 为内容件（select → conversation.setModel 直调；
    // loginRequested → openLogin 开登录卡）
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
            models: root.models
            diagnosis: root.catalogDiagnosis
            currentProvider: root.currentModelProvider
            currentModelId: root.currentModelModelId
            onSelect: (provider, modelId) => {
                if (root.conversation !== null)
                    root.conversation.setModel(provider, modelId)
                root.closeModelPicker()
            }
            onLoginRequested: (provider) => root.openLogin(provider)
        }
    }

    // 用量气泡：Popover 基座同构（右缘对齐「上下文用量」钮、上方弹出——钮在工具条
    // 右簇，左缘对齐会越窗右缘），UsageBubble 为内容件（卡片底板与内衬归 Popover）。
    // 用量随 conversation 视图流即时 NOTIFY，无需刷新面。
    Popover {
        id: usagePopover
        objectName: "usageBubblePopover"
        accessibleName: qsTr("本会话用量")
        padding: Theme.space6 // 原型气泡内衬 12
        onAboutToHide: root.releasePopoverFocus()

        UsageBubble {
            id: usageBubble
            objectName: "usageBubble"
            anchors.fill: parent
            conversation: root.conversation
            contextWindowTokens: root.currentContextWindow
        }
    }

    // 历史会话弹层：Popover 基座（锚「历史」钮上方弹出，清单封顶内滚），HistoryPopup
    // 为内容件（行激活的 focusSheet / instantiate 由它直接调宿主，不经本件）。
    // 当前会话 id 绑 conversation：排除自身；空 id（未附着）时清单不排除
    Popover {
        id: historyPopover
        objectName: "historyPopover"
        accessibleName: qsTr("历史会话")
        onAboutToShow: historyPopup.reset()
        onOpened: historyPopup.focusSearch()
        onAboutToHide: root.releasePopoverFocus()

        HistoryPopup {
            id: historyPopup
            objectName: "historyPopup"
            anchors.fill: parent
            currentConversationId: root.conversation !== null
                ? root.conversation.conversationId : ""
            onCloseRequested: historyPopover.close()
        }
    }

    // 分叉 graph 弹层：Popover 基座（锚 Composer 上方，宽随内容封顶），ForkGraphView
    // 为内容件（节点点击的 focusSheet / instantiate / 子代理直开由它直接调宿主）。
    // 开弹即刷新当前会话的 graph（conversations.graph 应答落 PianoLink.forkGraph）
    Popover {
        id: graphPopover
        objectName: "graphPopover"
        accessibleName: qsTr("会话分叉图")
        padding: Theme.space2
        onAboutToShow: {
            if (root.conversation !== null)
                PianoLink.refreshGraph(root.conversation.conversationId)
        }
        onAboutToHide: root.releasePopoverFocus()

        ForkGraphView {
            id: forkGraph
            objectName: "forkGraphView"
            anchors.fill: parent
            currentConversationId: root.conversation !== null
                ? root.conversation.conversationId : ""
            onCloseRequested: graphPopover.close()
            onSubagentOpenRequested: (cid) => root.subagentOpenRequested(cid)
        }
    }

    // 登录卡弹层：pi-ai 登录流 over PianoLink（choose provider → method →
    // loginStart → notify/prompt/done）。成功（ok）后 PianoLink 已刷新模型目录，
    // 关弹层即可；失败错误面留卡内短态。
    Popover {
        id: loginPopover
        objectName: "loginPopover"
        accessibleName: qsTr("登录 Provider")
        onAboutToHide: root.releasePopoverFocus()

        LoginCard {
            id: loginCard
            objectName: "loginCard"
            anchors.fill: parent
            models: root.models
            onCloseRequested: loginPopover.close()
            onFinished: (ok, message) => {
                if (ok)
                    loginPopover.close()
            }
        }
    }

    // suggest 触发注册表（Phase 1 静态斜杠命令表；parseSlash 与候选同一份）
    SuggestTriggers {
        id: suggestTriggers
        // /model 参数领地的目录行：本件 modelRows Instantiator 的投影（单一投影源；
        // 绑定 modelRevision 使目录任何变化都重投影——等行数 reset 也算）
        modelRows: {
            const stamp = root.modelRevision
            return root.catalogRows()
        }
        // @ 文件补全：会话 cwd 的工作区索引（WorkspaceFileIndex 异步重建，查询同步）
        fileIndex: workspaceFiles
    }

    // 工作区文件索引（@ 文件补全真源）：root 随会话 cwd；cwd 空则清空
    WorkspaceFileIndex {
        id: workspaceFiles
        objectName: "composerFileIndex"
        rootDir: root.conversation !== null ? root.conversation.cwd : ""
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

    // 归一化 + 附件列表控制器（每 Composer 一份；QtConcurrent 离 UI 线程；状态机在 C++）
    // 图片拖放落点（整卡）：只认带本地文件 url 的拖拽，悬停给一圈高亮提示
    property bool dropHasImages: false
    DropArea {
        id: imageDrop
        objectName: "composerImageDrop"
        anchors.fill: parent
        enabled: root.enabled
        keys: ["file"]
        onEntered: (drag) => {
            root.dropHasImages = root.hasLocalFileUrls(drag.urls)
        }
        onDropped: (drop) => {
            if (root.hasLocalFileUrls(drop.urls)) {
                root.addDroppedImages(drop.urls)
                drop.acceptProposedAction()
            }
        }

        // 悬停提示（2px 内描边）：只在本拖拽确实带本地文件时显示
        Rectangle {
            id: dragHint
            anchors.fill: parent
            anchors.margins: 2
            radius: root.radius
            color: "transparent"
            border.width: 2
            border.color: Theme.info
            visible: imageDrop.containsDrag && root.dropHasImages
        }
    }

    ImageAttachment {
        id: attacher
        objectName: "composerAttacher" // qmltest 注入面（findChild 喂图 / 读列表）
    }

    // 门控内联提示：显示并重新计满 4s（Timer.restart）；文案：图片处理中 / 处理失败 / 无模型
    readonly property string gateHintPreparing: qsTr("图片处理中，稍候再发送")
    readonly property string gateHintFailed: qsTr("有图片处理失败，请移除或重试")
    readonly property string gateHintNoModel: qsTr("先选择模型")
    function showGateHint(message) {
        root._gateHintText = message === undefined ? root.gateHintPreparing : message
        root._gateHintVisible = true
        gateHintTimer.restart()
    }

    // 粘贴仲裁：⌘V 且剪贴板有图（arbitratePaste = "image"）→ 截获（返回 true，
    // 引擎内置 Paste 分支不可达——不双写）。表格文本（"text"）与无图（"none"）放行
    // 引擎。门控（modelAcceptsImages）恒放行于 Phase 1，写点保留（目录补 input
    // 模态角色后单源生效）。
    function handlePasteKey(event) {
        if (event.key !== Qt.Key_V || (event.modifiers & Qt.ControlModifier) === 0)
            return false
        const verdict = attacher.arbitratePaste()
        if (verdict !== "image")
            return false
        input.paste()
        if (!root.modelAcceptsImages)
            root.showGateHint()
        else
            attacher.addFromClipboard()
        return true
    }

    // 拖拽落图：本地文件 url 逐个进附件管线（addFromPath 按内容判 mime；非图 url
    // 静默忽略、svg 落失败 chip，与粘贴路径同语义）。无本地文件 url 的拖拽不接受。
    // url 元素按 QML url（有 toLocalFile）或字符串（file:///…）两种形态解析
    function localPathOf(url) {
        if (url !== null && url !== undefined && typeof url.toLocalFile === "function")
            return String(url.toLocalFile())
        const s = String(url !== null && url !== undefined ? url : "")
        return s.indexOf("file://") === 0 ? decodeURIComponent(s.slice(7)) : ""
    }

    function hasLocalFileUrls(urls) {
        if (!urls) return false
        for (let i = 0; i < urls.length; i++)
            if (root.localPathOf(urls[i]) !== "") return true
        return false
    }

    // 落图（urls 为本地 / 远端混合；非本地静默跳过）
    function addDroppedImages(urls) {
        for (let i = 0; i < urls.length; i++) {
            const path = root.localPathOf(urls[i])
            if (path !== "") attacher.addFromPath(path)
        }
    }

    // 发送后清空草稿（文本 / 内建引用 / 附件 / 托管槽位清钩——QuoteComposer 暴露
    // clear() 才调，annotate 泳道契约）
    function clearDraft() {
        input.clear()
        root.quotes = []
        attacher.clear()
        if (root.slotItem !== null && root.slotItem.clear) root.slotItem.clear()
    }

    // 非 ready 附件拦发送：preparing 拦下等就绪，failed 拦下提示移除/重试；
    // hasDraft 语义不变（发送钮仍 enabled），用户点击即知为何未发。
    // 返回 true = 已拦下（已给内联提示，调用方直接 return）
    function blockedByAttachments() {
        const blocking = attacher.blockingState()
        if (blocking === "preparing")
            root.showGateHint(root.gateHintPreparing)
        else if (blocking === "failed")
            root.showGateHint(root.gateHintFailed)
        return blocking !== ""
    }

    // 无模型门控：会话未选模型（needsModel）时拦发送——开模型选择器并给内联提示，
    // 草稿保留待选模型后重发。返回 true = 已拦下（调用方直接 return）。
    // 斜杠命令不拦（不依赖模型）；fire 与 fast-track 两个发送写点各自守卫
    function blockedByMissingModel() {
        if (!root.needsModel)
            return false
        root.openModelPicker()
        root.showGateHint(root.gateHintNoModel)
        return true
    }

    // 发送内容判定：文本 / 引用 / 图片至少其一（纯图可发）。命令式求值，不做属性
    // 绑定——attacher 的 blockingState()/readyWireImages() 是 Q_INVOKABLE，绑定
    // 感知不到附件就绪。
    function hasSendPayload() {
        return input.text.trim() !== "" || activeQuotes.length > 0
            || attacher.readyWireImages().length > 0
    }

    // 斜杠命令解析：trimmed 文本以 "/" 起首且首段命中静态命令表 → {name, args}
    //（args = 余部去前导空白；无余部为 ""）；未知 "/x" → null（按纯文本发送）
    function parseSlash(text) {
        if (text.indexOf("/") !== 0)
            return null
        const sep = text.search(/[ \t]/)
        const name = sep < 0 ? text.substring(1) : text.substring(1, sep)
        for (let i = 0; i < suggestTriggers.commands.length; i++) {
            if (suggestTriggers.commands[i].label === name)
                return { name: name,
                    args: sep < 0 ? "" : text.substring(sep).replace(/^[ \t]+/, "") }
        }
        return null
    }

    // 协议形图片（ImageInput）：readyWireImages 的展示形条目剥成 {dataBase64,
    // mimeType}（sidecar 提交前 fitImages 归一化；path 形随拖拽面 Phase 2）
    function protocolImages() {
        const wire = attacher.readyWireImages()
        const out = []
        for (let i = 0; i < wire.length; i++) {
            const im = wire[i]
            out.push({ dataBase64: String(im.data || ""), mimeType: String(im.mimeType || "") })
        }
        return out
    }

    // 发送（三车道）：先斜杠命令后 compose；附件未就绪/空载荷静默不动；无模型
    // 拦下（开选择器 + 提示，草稿不清，斜杠命令不受拦）
    function fire(lane) {
        if (root.blockedByAttachments() || !root.hasSendPayload())
            return
        const cmd = root.parseSlash(input.text.trim())
        if (cmd === null && root.blockedByMissingModel())
            return
        root.dispatchSend(cmd, lane)
    }

    function dispatchSend(cmd, lane) {
        if (cmd !== null)
            root.fireCommand(cmd)
        else
            root.fireCompose(lane)
        root.clearDraft()
    }

    function fireCommand(cmd) {
        root.commandRequested(cmd.name, cmd.args)
    }

    function fireCompose(lane) {
        root.compose(input.text.trim(), root.activeQuotes, root.sendModeFor(lane),
            root.protocolImages())
    }

    function sendModeFor(lane) {
        return lane === "steer" || lane === "interrupt" ? lane : "followUp"
    }

    // 键盘发送道：无修饰=排队（followUp）、⌘/Ctrl=引导（steer）、
    // ⇧⌘/Ctrl+Shift=打断（interrupt）（Enter 为主；Shift 裸 Enter 是编辑器换行）
    function laneForModifiers(modifiers) {
        if ((modifiers & Qt.ControlModifier) === 0)
            return "followUp"
        return (modifiers & Qt.ShiftModifier) !== 0 ? "interrupt" : "steer"
    }

    // busy + 空草稿 + 无修饰 Enter = fast-track：立即发送收件箱队首（无模型同拦）
    function handleEditorSend(modifiers) {
        const plain = (modifiers & (Qt.ControlModifier | Qt.ShiftModifier)) === 0
        if (plain && root.busy && !root.hasDraft && root.queueHeadId !== "") {
            if (root.blockedByMissingModel())
                return
            root.sendNowRequested(root.queueHeadId)
            return
        }
        root.fire(root.laneForModifiers(modifiers))
    }

    // 编辑移回（QueuePanel.editRequested → sheet）：光标处/末尾插入草稿并拉焦
    function insertText(text) {
        if (text === undefined || text === null || String(text) === "")
            return
        input.insertAt(input.cursorPosition, String(text))
        root.focusInput()
    }

    function focusInput() {
        input.forceActiveFocus()
    }

    // 思考档位切换：conversation.setThinkingLevel 直调（configure op 原词）；
    // 非法档严格不动（白名单单一源 thinkingLevels）
    function setThinking(level) {
        if (!root.thinkingLevels.includes(level))
            return
        if (root.conversation !== null)
            root.conversation.setThinkingLevel(level)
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

    // 发送道菜单（split caret 锚定、右缘对齐；开则收，否则上翻弹出）
    function toggleLaneMenu() {
        if (laneMenu.visible)
            laneMenu.close()
        else
            laneMenu.popupAttachedTo(splitCaretBtn, root.popoverGap, true)
    }

    // 思考档位菜单：触发钮与 Accessible 同一路径；openThinkingPicker 为显式入口
    //（sheet /thinking 命令直开）
    function toggleThinkingPicker() {
        root.togglePopup(effortMenu, effortBtn)
    }

    function openThinkingPicker() {
        if (!effortMenu.visible)
            effortMenu.popupAttachedTo(effortBtn, root.popoverGap)
    }

    // 模型清单弹层：触发钮开关；openModelPicker 为显式入口（sheet /model 命令直开）。
    // 与用量气泡/登录卡互斥
    function toggleModelPicker() {
        if (modelPopover.visible)
            root.closeModelPicker()
        else
            root.openModelPicker()
    }

    function openModelPicker() {
        usagePopover.close()
        loginPopover.close()
        modelPopover.popupAttachedTo(modelBtn, root.popoverGap)
    }

    function closeModelPicker() {
        modelPopover.close()
    }

    // 用量气泡开合（用量随 conversation 即时 NOTIFY，无刷新面）；打开时顺带拉
    // OpenCode Go 配额（60 s 内不重复）
    property double goUsageFetchedAt: 0

    function refreshGoUsageIfStale() {
        const now = Date.now()
        if (now - root.goUsageFetchedAt < 60000) return
        root.goUsageFetchedAt = now
        PianoLink.refreshGoUsage()
    }

    function toggleUsageBubble() {
        if (usagePopover.visible)
            root.closeUsageBubble()
        else
            root.openUsageBubble()
    }

    function openUsageBubble() {
        root.refreshGoUsageIfStale()
        root.closeAllPopovers()
        usagePopover.popupAttachedTo(usageBtn, root.popoverGap)
    }

    function closeUsageBubble() {
        usagePopover.close()
    }

    // 互斥弹层开关（历史 / 分叉 graph 同一路径）：目标已开则收；否则收起其余弹层
    // 后锚 anchorItem 弹出。模型 / 用量 / 登录三弹层沿用各自入口（openModelPicker 等）
    function toggleExclusive(target, anchorItem) {
        if (target.visible) {
            target.close()
            return
        }
        root.closeAllPopovers()
        target.popupAttachedTo(anchorItem, root.popoverGap)
    }

    // 四弹层互斥：开任一前收齐其余
    function closeAllPopovers() {
        modelPopover.close()
        usagePopover.close()
        loginPopover.close()
        historyPopover.close()
        graphPopover.close()
    }

    // 历史会话弹层（触发钮 / /history）：HistoryPopup.reset 自带清过滤词 + 拉会话清单
    function toggleHistory() {
        root.toggleExclusive(historyPopover, historyBtn)
    }

    // 分叉 graph（/graph）：锚输入区上方；onAboutToShow 刷新当前会话的 graph
    function toggleGraph() {
        root.toggleExclusive(graphPopover, root.inputArea)
    }

    // 登录卡弹层：provider 预选（""=卡内自行选）；openLogin 为显式入口
    //（sheet 命令与 ModelPicker.loginRequested 同一路径）。与清单/用量互斥
    function openLogin(provider) {
        const target = String(provider === undefined ? "" : provider)
        modelPopover.close()
        usagePopover.close()
        loginCard.preselect(target)
        loginPopover.popupAttachedTo(modelBtn, root.popoverGap)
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
