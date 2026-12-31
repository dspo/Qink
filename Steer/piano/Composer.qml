pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import QtQml
import Steer
import "suggest"
import "editor"

// 键盘优先；模型、思考档和用量读数保留鼠标与键盘入口。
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
    // 测试/台架目录行注入（qmltest 无 PianoModelModel 创建面；生产为空，读 models 投影）
    // qml-var-exempt（BND-1）：宿主→测试的注入契约，行形状与 catalogRows() 同构
    property list<var> catalogRowsOverride: []
    // 目录诊断（PianoSheet 生成注入）：目录为空时的成因一句话，透传 ModelPicker
    // 空态展示；"" = 目录健康或 report 未就绪
    property string catalogDiagnosis: ""
    // 可登录 Provider 清单（PianoLink.loginProviders）：登录卡的 Provider 面——
    // 含未登录的内置 provider（目录里没有模型 ≠ 没有登录入口）
    property list<var> loginProviders: []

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
    // 空输入时将焦点转交给队首
    signal focusQueueRequested(string submissionId)
    // 斜杠命令：name 不带 "/"，args = 余部去前导空白（已按命令内核规范化 canonical）；
    // 未知 "/x" 不上抛（按纯文本发）
    signal commandRequested(string name, string args)
    // 本地命令校验失败（保留草稿；PianoSheet 接 commandRejected 显示瞬态错误行）
    signal commandRejected(string message)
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
    // 思考档位（单源 SuggestSources.thinkingLevels：off/minimal/low/medium/high/xhigh/max；
    // durable Agent 解析缺省 off）
    readonly property string thinkingLevel: root.conversation !== null
        && root.conversation.thinkingLevel !== "" ? root.conversation.thinkingLevel : "off"
    readonly property list<string> thinkingLevels: SuggestSources.thinkingLevels()
    // 收件箱队首 id（""=无；定位用；write 行不计入面板但计入队首语义——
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
    // label/detail/routeKey 由内核投影）：每次现读，无本地镜像。
    function catalogRows() {
        if (root.catalogRowsOverride.length > 0) return root.overrideRows()
        const out = []
        for (let i = 0; i < modelRows.count; i++) {
            const r = modelRows.objectAt(i)
            out.push({ provider: r.provider, providerName: r.providerName,
                id: r.modelId, name: r.modelName })
        }
        return out
    }
    function overrideRows() {
        const out = []
        for (let i = 0; i < root.catalogRowsOverride.length; i++) {
            const r = root.catalogRowsOverride[i]
            out.push({ provider: String(r.provider || ""), providerName: String(r.providerName || ""),
                id: String(r.id || ""), name: String(r.name || "") })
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

    // 原型底部读数行的拆件：provider（info）与 model 名分开着色
    readonly property string modelProviderLabel: {
        const r = root.findModelRow()
        return r !== null && r.providerName !== "" ? r.providerName : root.currentModelProvider
    }
    readonly property string modelNameLabel: {
        const r = root.findModelRow()
        const name = r !== null && r.modelName !== "" ? r.modelName : root.currentModelModelId
        return name
    }
    // 用量读数（原型同款）：used/limit pct% · cache% cache（无用量时为空）
    // 上下文占用读 conversation.contextTokens（pi.live 优先，否则由最近有效
    // assistant usage 推导）；缓存率按 pi 口径累计 cacheRead/(input+cacheRead+cacheWrite)。
    readonly property string usageReadout: {
        const conv = root.conversation
        if (conv === null) return ""
        return ModelPickerLogic.contextUsageReadout(conv.contextTokens, root.currentContextWindow,
            conv.inputTokens, conv.cacheReadTokens, conv.cacheWriteTokens)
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
    // 托管 QuoteComposer 的强类型视图（TranscriptView.annotationSource 绑定用）
    readonly property QuoteComposer quoteSource: quoteSlot.status === Loader.Ready
        ? quoteSlot.item as QuoteComposer : null
    // 托管槽位有无批注（QuoteComposer.quotes 动态访问； chips 行条件显隐同源）
    readonly property bool slotHasQuotes: slotItem !== null && slotItem.quotes !== undefined
        && slotItem.quotes !== null && slotItem.quotes.length > 0
    // 发送时的有效引用：槽位组件的 quotes 优先，回退内建 quotes
    readonly property var activeQuotes: slotItem !== null && slotItem.quotes !== undefined
        ? slotItem.quotes : quotes
    // 可发送（hasDraft：live 文本非空或带批注）；有附件亦可发（纯图无文本）
    readonly property bool hasDraft: input.liveText.trim() !== "" || activeQuotes.length > 0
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

    // 宽度由宿主（PianoSheet）按转录区栏宽对齐限制，不再自行按 160 字符列放宽。

    // 验收面（bench/截图驱动用）：输入框与 suggest 弹层句柄；
    // 菜单探针（Popup 非 Item 不入 item children 树，bench 经别名直取）
    readonly property alias inputArea: input
    readonly property alias suggestWidget: suggest
    readonly property alias benchEffortMenu: effortMenu
    readonly property alias benchModelPopover: modelPopover
    readonly property alias benchUsagePopover: usagePopover
    readonly property alias benchLoginPopover: loginPopover
    readonly property alias benchHistoryPopover: historyPopover
    readonly property alias benchToolbar: toolbar // clip 下沉验收探针（qmltest）
    // 历史钮（sheet 侧弹层锚定件）

    implicitWidth: 400
    // 根卡容纳面：全部子件在单一 ColumnLayout 内，卡片随内容整卡长高
    implicitHeight: colLayout.implicitHeight + 24
    // 原型定稿窗格：平底 inset、无圆角、无边框（原型 Composer）
    radius: 0
    color: Theme.inset
    border.width: 0
    Timer {
        id: stopArm
        interval: 1000
    }
    onBusyChanged: stopArm.stop()
    onConversationChanged: stopArm.stop()
    readonly property string stopShortcut: Qt.platform.os === "osx" ? "⌘C" : "Ctrl+C"
    function handleStop(event): bool {
        // Qt 平台主修饰键：mac 物理 ⌘ = ControlModifier、⌃ = MetaModifier；仅容忍 Keypad。
        // Shift/Alt/Meta 组合不误吞（Shift+⌘C 等仍归编辑器复制）。
        const mods = event.modifiers & (Qt.ControlModifier | Qt.ShiftModifier
                                        | Qt.AltModifier | Qt.MetaModifier)
        if (!root.busy || !input.activeFocus || event.key !== Qt.Key_C || mods !== Qt.ControlModifier)
            return false
        if (input.editor.selectionStart !== input.editor.selectionEnd) return false
        if (event.isAutoRepeat) return true
        if (stopArm.running) { stopArm.stop(); root.stopRequested() }
        else stopArm.start()
        return true
    }
    // I-206 极窄地板的 clip 已下沉工具条行（评审三轮：根卡 clip 会裁掉
    // z=49/60 越界浮层——suggest drop-up 悬于卡顶之上）

    ColumnLayout {
        id: colLayout
        anchors.fill: parent
        // 原型定稿 Composer 内距：左右 6 + 输入体自带 8 = 14；上下 12；块距 10
        anchors.leftMargin: 6
        anchors.rightMargin: 6
        anchors.topMargin: 12
        anchors.bottomMargin: 12
        spacing: 10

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
            font.pixelSize: Theme.uiLg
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
                    width: Math.min(chipText.implicitWidth + 30, chips.width)
                    height: 24
                    radius: Theme.radiusSmall
                    color: Theme.muted
                    opacity: removeMouse.pressed ? 0.6 : 1

                    Text {
                        id: chipText
                        x: 10
                        width: parent.width - 30
                        anchors.verticalCenter: parent.verticalCenter
                        text: chip.label
                        color: Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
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
            clip: true // 输入区自身防御裁剪（suggest 是根卡下 z=60 兄弟节点，不受影响）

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
                    if (root.handleStop(event) || root.handlePasteKey(event))
                        return true
                    if (event.key !== Qt.Key_Control && event.key !== Qt.Key_Meta)
                        stopArm.stop()
                    return suggest.handleKey(event)
                }
                // 鼠标点输入区：suggest 开态先关弹层，再放行本次 press 落光标/拖选。
                // history / graph 弹层以整个输入区为 anchor（即 Popup.parent），
                // CloseOnPressOutsideParent 把编辑器上的按下当「parent 内」不收，
                // 这里同样按一下即收——点输入框的意图是继续输入，不是操作弹层
                mouseHandler: (event) => {
                    if (event.button === Qt.LeftButton) {
                        if (suggest.open) suggest.close()
                        root.closeHistoryAndGraph()
                    }
                    return false
                }
                onActiveFocusChanged: if (!activeFocus) stopArm.stop()
                Accessible.role: Accessible.Grouping // 外壳降普通 role（真接口在 EditorView 真件）
                Accessible.name: qsTr("消息输入区")
                onSendRequested: (modifiers) => root.handleEditorSend(modifiers)
            }
        }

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
            clip: colLayout.width < 200
            // 布局收缩前提：Qt Layouts 缺省 minimumWidth = implicitWidth（不可缩），
            // 不显式放行则 ColumnLayout 以隐宽为目标排布、整行溢出卡界。
            // 行内收缩缺额由 spacer（fillWidth，min 4）吃尽；各钮定宽不缩。
            Layout.minimumWidth: 0
            Layout.topMargin: Theme.space1 // 原型 .toolbar padding-top:2px

            // 左簇读数（原型底部读数行）：完全访问 · provider · model · 思考档。
            // 全为无壳等宽 uiLg 纯文本（同字体同基线、无 hover 态、无按钮底）
            Row {
                id: factsLeft
                spacing: 8
                Layout.leftMargin: 8
                Layout.alignment: Qt.AlignVCenter
                // 可收缩：空间不足时裁切左簇，不把右簇（用量/发送）挤出 Composer
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                clip: true

                Text {
                    id: accessLabel
                    visible: factsLeft.width > 260 && !stopArm.running
                    text: qsTr("完全访问")
                    color: Theme.mutedForeground
                    font.family: PianoTokens.mono
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    anchors.verticalCenter: parent.verticalCenter
                }

                // provider · model 读数（点击打开模型选择器；无 hover 视觉）
                Item {
                    id: modelBtn
                    objectName: "modelPickerButton"
                    width: Math.max(0, Math.min(providerLabel.implicitWidth + modelLabel.implicitWidth + 14,
                        factsLeft.width - (accessLabel.visible ? accessLabel.width + 8 : 0) - effortBtn.width - 8))
                    activeFocusOnTab: true
                    Keys.onReturnPressed: root.toggleModelPicker()
                    Keys.onSpacePressed: root.toggleModelPicker()
                    height: 22
                    anchors.verticalCenter: parent.verticalCenter

                    Row {
                        id: modelRow
                        anchors.centerIn: parent
                        width: Math.max(0, parent.width - 8)
                        spacing: 6

                        Text {
                            id: providerLabel
                            objectName: "modelPickerButtonProvider"
                            visible: !root.needsModel && modelRow.width > implicitWidth + 70
                            text: root.modelProviderLabel
                            color: Theme.info
                            font.family: PianoTokens.mono
                            font.pixelSize: Theme.uiLg
                            textFormat: Text.PlainText
                        }
                        Text {
                            id: modelLabel
                            width: Math.max(0, modelRow.width - (providerLabel.visible ? providerLabel.width + 6 : 0))
                            objectName: "modelPickerButtonLabel"
                            text: root.needsModel ? qsTr("选择模型")
                                : root.modelNameLabel ? "· " + root.modelNameLabel : ""
                            color: root.needsModel ? Theme.warn : Theme.foreground
                            font.family: PianoTokens.mono
                            font.pixelSize: Theme.uiLg
                            textFormat: Text.PlainText
                            elide: Text.ElideRight
                        }
                    }
                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.toggleModelPicker()
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: root.needsModel
                        ? qsTr("模型选择：未选模型，点按打开选择器")
                        : qsTr("模型选择：当前 %1").arg(root.currentModelLabel)
                    Accessible.onPressAction: root.toggleModelPicker()
                }

                // 思考档位读数（点击打开七档菜单；无 hover 视觉）
                Item {
                    id: effortBtn
                    activeFocusOnTab: true
                    Keys.onReturnPressed: root.toggleThinkingPicker()
                    Keys.onSpacePressed: root.toggleThinkingPicker()
                    objectName: "thinkingLevelButton"
                    width: effortText.implicitWidth + 8
                    height: 22
                    anchors.verticalCenter: parent.verticalCenter

                    Text {
                        id: effortText
                        anchors.centerIn: parent
                        text: root.thinkingLevel
                        color: Theme.warn
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiLg
                        textFormat: Text.PlainText
                    }
                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.toggleThinkingPicker()
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("思考档位：当前 %1").arg(root.thinkingLevel)
                    Accessible.onPressAction: root.toggleThinkingPicker()
                }
            }

            // 用量读数（原型底部右侧；纯文本无壳、无 hover、无圆环）
            Item {
                id: usageBtn
                activeFocusOnTab: !stopArm.running
                Keys.onReturnPressed: root.toggleUsageBubble()
                Keys.onSpacePressed: root.toggleUsageBubble()
                objectName: "contextUsageButton"
                implicitWidth: usageText.visible ? usageText.implicitWidth + 8 : 0
                implicitHeight: 22
                Layout.rightMargin: 8
                Layout.alignment: Qt.AlignVCenter

                Text {
                    id: usageText
                    objectName: "stopHint"
                    anchors.centerIn: parent
                    text: stopArm.running ? qsTr("再按 %1 停止").arg(root.stopShortcut) : root.usageReadout
                    visible: text !== ""
                    color: stopArm.running ? Theme.warn : Theme.mutedForeground
                    font.family: PianoTokens.mono
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                }
                MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.toggleUsageBubble()
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("本会话用量")
                Accessible.onPressAction: root.toggleUsageBubble()
            }

        }
    }

    // 思考档位七档菜单（off/minimal/low/medium/high/xhigh/max，单源
    // SuggestSources.thinkingLevels；条目文本即英文档位字面量，不入 i18n）；当前档对钩；
    // 切换 → conversation.setThinkingLevel 直调。条目显式声明（StyledMenu 宽度自适应依赖它）
    StyledMenu {
        id: effortMenu
        objectName: "thinkingMenu" // bench 断言探针（开态/窗口内定位）
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent

        StyledMenuItem {
            readonly property string level: "off"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "minimal"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "low"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "medium"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "high"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "xhigh"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
        StyledMenuItem {
            readonly property string level: "max"
            text: level
            fontSize: Theme.uiLg
            checked: root.thinkingLevel === level
            onTriggered: root.setThinking(level)
        }
    }

    // 外点收起事件面（suggest 专用——菜单/弹层都是 Popup，外点收起由各自
    // closePolicy 承担）：只覆盖 Composer 卡之外（上方转录区 + 左右两侧 + 下方底边距），
    // 不再吞 Composer 内部编辑器/工具栏/候选行点击；编辑器内点击由
    // EditorInput.mouseHandler 先关弹层再放行落光标/拖选。z 介于内容与弹层之间。
    MouseArea {
        id: outsideClose
        enabled: suggest.open
        visible: enabled
        z: 49
        x: root.parent ? -root.x : 0
        y: root.parent ? -root.y : 0
        width: root.parent ? root.parent.width : root.width
        height: root.parent ? Math.max(0, root.y) : 0
        onClicked: suggest.close()
    }
    MouseArea {
        enabled: suggest.open
        visible: enabled
        z: 49
        x: root.parent ? -root.x : 0
        y: 0
        width: root.parent ? Math.max(0, root.x) : 0
        height: root.height
        onClicked: suggest.close()
    }
    MouseArea {
        enabled: suggest.open
        visible: enabled
        z: 49
        x: root.width
        y: 0
        width: root.parent ? Math.max(0, root.parent.width - root.x - root.width) : 0
        height: root.height
        onClicked: suggest.close()
    }
    // 下方底边距条带（PianoSheet 的 bottomMargin）：同样属于卡外
    MouseArea {
        enabled: suggest.open
        visible: enabled
        z: 49
        x: root.parent ? -root.x : 0
        y: root.height
        width: root.parent ? root.parent.width : root.width
        height: root.parent ? Math.max(0, root.parent.height - root.y - root.height) : 0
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
            loginProviders: root.loginProviders
            diagnosis: root.catalogDiagnosis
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
    readonly property string gateHintComposing: qsTr("请先完成输入法输入")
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

    // 暂存行取回：把 inbox 留存的 wire 图片恢复进附件条（takeBack 用）
    function restoreImages(images) {
        if (images === null || images === undefined || images.length === 0) return false
        return attacher.restoreWireImages(images)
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
        return input.liveText.trim() !== "" || activeQuotes.length > 0
            || attacher.readyWireImages().length > 0
    }

    // 斜杠命令解析：trimmed 文本以 "/" 起首且首段命中单一命令表 → {name, args}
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

    // 本地命令校验（与 /model /thinking 参数补全同一 C++ 内核；失败保留草稿）
    function validateCommand(name, args) {
        return SuggestSources.validateSlashCommand(String(name),
            args === undefined || args === null ? "" : String(args), root.catalogRows())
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
    // 拦下（开选择器 + 提示，草稿不清，斜杠命令不受拦）；IME 组合态不静默——
    // 给可见提示（Enter 仍归 IME 选字/提交，鼠标点发送也不发送）；本地命令校验
    // 失败保留草稿并 commandRejected。
    function fire(lane) {
        if (root.blockedByAttachments() || !root.hasSendPayload()) return
        if (root.composingGuard()) return
        const cmd = root.parseSlash(input.liveText.trim())
        if (cmd === null) root.sendPlain(lane)
        else root.sendCommand(cmd, lane)
    }
    function composingGuard() {
        if (!(input.composing || input.inputMethodComposing)) return false
        root.showGateHint(root.gateHintComposing)
        return true
    }
    function sendPlain(lane) {
        if (root.blockedByMissingModel()) return
        root.dispatchSend(null, lane)
    }
    function sendCommand(cmd, lane) {
        const check = root.validateCommand(cmd.name, cmd.args)
        if (!check.ok) {
            root.commandRejected(String(check.error !== undefined ? check.error : qsTr("命令无效")))
            return
        }
        const normalized = check.normalizedArgs !== undefined
            ? String(check.normalizedArgs) : cmd.args
        root.dispatchSend({ name: cmd.name, args: normalized }, lane)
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
        root.compose(input.liveText.trim(), root.activeQuotes, root.sendModeFor(lane),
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

    // 空草稿只定位队首，第二次 Enter 由该行确认。
    function handleEditorSend(modifiers) {
        const plain = (modifiers & (Qt.ControlModifier | Qt.ShiftModifier)) === 0
        stopArm.stop()
        if (plain && !root.hasDraft && root.queueHeadId !== "") {
            if (root.blockedByMissingModel()) return
            root.focusQueueRequested(root.queueHeadId)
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

    // history / graph 两弹层锚整个输入区，编辑器按下时由此收起（见 mouseHandler）
    function closeHistoryAndGraph() {
        if (historyPopover.visible) historyPopover.close()
        if (graphPopover.visible) graphPopover.close()
    }

    // 四弹层互斥：开任一前收齐其余
    function closeAllPopovers() {
        modelPopover.close()
        usagePopover.close()
        loginPopover.close()
        historyPopover.close()
        graphPopover.close()
    }

    // 窗口失活 / 应用退到后台 / sheet 不再显示：弹层随之收起。Popup 的
    // closePolicy 只覆盖外点与 Esc，窗口整体失焦（切应用、切别的窗口）没有
    // 按压事件可收；焦点链里弹层持焦，宿主窗口失活是它唯一可靠的收起信号。
    // 宿主失活收口（窗口失活 / 应用退后台共用；qmltest 可直接调用）
    function hostDeactivated() {
        root.closeAllPopovers()
    }
    property Connections hostFocusLink: Connections {
        target: root.Window.window
        function onActiveChanged() {
            if (!root.Window.window.active)
                root.hostDeactivated()
        }
    }
    Connections {
        target: Qt.application
        function onStateChanged() {
            // 6.12 的 qmllint 对 QQmlApplication.state 无类型信息（运行时属性，局部豁免）
            // qmllint disable missing-property
            if (Qt.application.state !== Qt.ApplicationActive)
                root.hostDeactivated()
            // qmllint enable missing-property
        }
    }

    // 历史会话弹层（触发钮 / /history）：HistoryPopup.reset 自带清过滤词 + 拉会话清单
    function toggleHistory() {
        root.toggleExclusive(historyPopover, root.inputArea)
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

    function undoQuoteRemove() {
        if (root.slotItem !== null && root.slotItem.undoRemove)
            root.slotItem.undoRemove()
    }
}
