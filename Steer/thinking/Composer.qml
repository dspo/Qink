pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer
import "suggest"

// 输入区（编辑器级重写）：等宽 TextEdit（Enter 发送、Shift+Enter 换行、
// Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y 撤销重做键道）+ 引用 chips 槽 + 编辑器级
// suggest 弹层（/ 命令 · @ 文件，SuggestWidget 生产集成）。
//
// 视觉纪律：纯色 surface（磨砂禁用）；聚焦不改边框、无焦点描边——caret 即
// 焦点指示；placeholder 为输入框背景 Text（文本为空且无 preedit 时可见）。
//
// 工具条（编辑器下方，参照 review.html 原型行为）：
//   leading  访问模式触发钮（完全访问 / 沙箱访问 二档，着色区分：full=warn
//            / sandbox=brand；即时生效 ThinkingLink.setAccessMode 运维面，
//            C2 未落地 / bench 无单例时本地镜像兜底，不报错）
//            + 模型触发钮（ModelPicker 自持入工具条：requestModels/modelsReady
//            装填、select → setModel；装填逻辑自 ThinkingSheet 迁入）
//   trailing 发送模式选择器（仅 busy 态可见：打断 / 引导 / 排队，默认排队；
//            fire 经 compose(text, quotes, sendMode) 上抛宿主路由）
//
// suggest：SuggestWidget 锚定 input.cursorRectangle（只出现在光标上方，高度帽
// 不翻面）；键盘经 Keys.BeforeItem 优先喂 defaultKeymap——suggest 开启时
// Up/Down/PageUp/PageDown/Esc/Enter/Tab 全归弹层，Enter 优先接受补全不发送；
// 关闭时键道原样（Enter 发送、Shift+Enter 换行不变）。焦点始终留在输入框。
// IME 双守卫：suggest 侧 inputMethodComposing 守卫（生产件自持）+ 发送侧
// 组合态守卫（组合中 Enter 不发送）。
//
// 引用（quotes）双通道：
//   内建 quotes 属性 + chips（P1 通路，槽位为 null 时沿用）；
//   冻结槽位 quoteComposer（Component）：ThinkingSheet 注入 QuoteComposer，
//   非 null 时替换 chips 区渲染；compose(text, quotes, sendMode) 的 quotes 透传
//   槽位组件的 quotes 属性（组件暴露 clear() 则发送后调用清钩）。
//
// 图片粘贴 / 拖拽附件：规划槽（原型附录 A），本版不实现。
Rectangle {
    id: root

    // 冻结槽位（ThinkingSheet 注入点）：Component（QuoteComposer），null = 未注入
    property var quoteComposer: null
    // 引用 chips 槽：[{text, comment, source{...}}]，发送后清空（内建通道）
    property var quotes: []
    // 发送信号（契约面）：quotes 来自 quoteComposer 槽位组件（未注入时内建 quotes）；
    // sendMode 为 busy 态发送模式（"interrupt"|"steer"|"queue"）
    signal compose(string text, var quotes, string sendMode)

    // 活态注入（ThinkingSheet 绑定）：busy 态显示发送模式选择器 + placeholder 换文案
    property bool busy: false

    // 发送模式（busy 态）：打断 / 引导 / 排队，默认排队；发送后归位默认
    property string sendMode: "queue"

    // ---- ThinkingLink 运维面守卫（RowActions 同款惯例）----
    // bench（qml 独跑）无 C++ 单例 → 标识符不求值短路为 null；C2 泳道落地
    // accessMode/setAccessMode 前按缺省处理（sandbox 显示、切换走本地镜像）。
    readonly property var opLink: typeof ThinkingLink !== "undefined" ? ThinkingLink : null
    // C2 未落地 / mock 的本地镜像（bench 截图驱动面）：opLink 无 accessMode 属性
    // 时回退读取（QObject 缺属性读返回 undefined，不报错）
    property string _fallbackAccessMode: "sandbox"
    readonly property string accessMode: opLink !== null && opLink.accessMode !== undefined
        ? String(opLink.accessMode) : _fallbackAccessMode

    // 模型清单镜像（requestModels/modelsReady 装填；current 取清单 current 标记项）
    property var piModels: []
    property string piCurrent: ""
    // 模型面板开态（inline 面板，Esc/选中/再点触发钮关闭）
    property bool modelPickerOpen: false

    readonly property bool hasQuotes: quotes !== null && quotes !== undefined && quotes.length > 0
    // 槽位组件实例（var 中转：QuoteComposer 为他泳道组件，成员动态访问）
    readonly property var slotItem: quoteSlot.status === Loader.Ready ? quoteSlot.item : null
    // 发送时的有效引用：槽位组件的 quotes 优先，回退内建 quotes
    readonly property var activeQuotes: slotItem !== null && slotItem.quotes !== undefined
        ? slotItem.quotes : quotes

    // 验收面（bench/截图驱动用）：输入框与 suggest 弹层句柄
    readonly property alias inputArea: input
    readonly property alias suggestWidget: suggest

    implicitWidth: 400
    implicitHeight: col.implicitHeight + 12
    radius: Theme.radiusCard
    color: Theme.card
    border.width: 1
    border.color: Theme.borderColor

    // 模型展示名（piCurrent 路由键反查清单；缺省给中性文案）
    readonly property string currentModelName: {
        for (let i = 0; i < piModels.length; i++) {
            const m = piModels[i]
            if (piCurrent === (m.provider + "/" + m.id))
                return String(m.name || m.id)
        }
        return piCurrent !== "" ? piCurrent : qsTr("模型")
    }

    Component.onCompleted: {
        if (opLink !== null)
            opLink.requestModels()
    }

    // 模型清单装填 + model_switched/model_source 事件回流重取（自 ThinkingSheet 迁入；
    // target 守卫：bench 无单例时 Connections 空挂不报错）
    Connections {
        target: root.opLink

        function onModelsReady(list) {
            root.piModels = Array.isArray(list) ? list : []
            let cur = ""
            for (let i = 0; i < root.piModels.length; i++) {
                const m = root.piModels[i]
                if (m.current) {
                    cur = m.provider + "/" + m.id
                    break
                }
            }
            root.piCurrent = cur
        }
        function onEvent(type, payload) {
            if (type === "model_switched" || type === "model_source")
                root.opLink.requestModels()
        }
    }

    function fire() {
        const text = input.text.trim()
        const q = root.activeQuotes
        const hasQ = q !== null && q !== undefined && q.length > 0
        if (text === "" && !hasQ)
            return
        root.compose(text, q, root.sendMode)
        input.clear()
        root.quotes = []
        root.sendMode = "queue" // 默认排队：发送后归位（「默认排队」口径）
        // 槽位清钩：QuoteComposer 暴露 clear() 才调（annotate 泳道契约）
        if (root.slotItem !== null && root.slotItem.clear)
            root.slotItem.clear()
    }

    // 访问模式切换：C2 运维面即时生效；无面时本地镜像兜底（bench 可驱动）
    function setAccess(mode) {
        if (root.opLink !== null && typeof root.opLink.setAccessMode === "function") {
            root.opLink.setAccessMode(mode)
            return
        }
        root._fallbackAccessMode = mode
    }

    // 模型面板显式入口（触发钮/bench/截图驱动用）
    function openModelPicker() {
        root.modelPickerOpen = true
    }

    function closeModelPicker() {
        root.modelPickerOpen = false
    }

    // 访问模式菜单显式入口（bench/截图驱动用）
    function openAccessMenu() {
        accessMenu.popup()
    }

    // 托管 QuoteComposer 访问面（跨泳道对接点）：选区「引用并批注」落点与
    // 清空入口，转发槽位 Loader.item（QuoteComposer 冻结 API quotes/compose/
    // clear）；槽位未就绪时 no-op。
    function addQuote(q) {
        if (root.slotItem !== null && root.slotItem.addQuote)
            root.slotItem.addQuote(q)
    }

    function clearQuotes() {
        if (root.slotItem !== null && root.slotItem.clear)
            root.slotItem.clear()
    }

    Column {
        id: col
        anchors.fill: parent
        anchors.margins: 6
        spacing: 6

        // 引用冻结槽位区：quoteComposer 非 null 时渲染于此（chips 区）
        Loader {
            id: quoteSlot
            width: parent.width
            active: root.quoteComposer !== null
            sourceComponent: root.quoteComposer
            visible: active && status === Loader.Ready
        }

        Flow {
            id: chips
            width: parent.width
            spacing: 6
            visible: root.hasQuotes && root.quoteComposer === null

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
                    radius: 13
                    color: Theme.brandTint
                    border.width: 1
                    border.color: Theme.primary

                    Text {
                        id: chipText
                        x: 12
                        width: parent.width - 30
                        anchors.verticalCenter: parent.verticalCenter
                        text: chip.label
                        color: Theme.primary
                        font.pixelSize: 11
                        elide: Text.ElideRight
                    }
                    MouseArea {
                        // 点 chip 尾部 × 移除：命中区在 chip 右缘 18px
                        x: parent.width - 18
                        width: 18
                        height: parent.height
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

        // 编辑器栈：placeholder 背景 Text + 等宽 TextEdit。聚焦不改边框、无
        // 焦点描边（caret 即焦点指示）；多行自适应 + 高度帽（超出滚动）
        Rectangle {
            id: inputWrap
            width: parent.width
            height: Math.min(200, Math.max(44, input.implicitHeight + 16))
            radius: Theme.radiusControl
            color: Theme.inset
            border.width: 1
            border.color: Theme.borderColor

            // placeholder（背景 Text 绑定）：空文本且无 preedit（IME 组合中不抢位）
            Text {
                x: 8
                y: 8
                width: parent.width - 16
                text: root.busy ? qsTr("任务进行中，发送将入队…")
                     : root.hasQuotes ? qsTr("就引用内容说点什么…")
                     : qsTr("给会话发消息…（/ 命令 · @ 文件）")
                color: Theme.faint
                font.family: Theme.monoFont
                font.pixelSize: 13
                elide: Text.ElideRight
                visible: input.length === 0 && input.preeditText === ""
            }

            TextArea {
                id: input
                x: 8
                y: 8
                width: parent.width - 16
                height: parent.height - 16
                wrapMode: TextEdit.Wrap
                clip: true
                font.family: Theme.monoFont
                font.pixelSize: 13
                color: Theme.foreground
                background: null
                activeFocusOnTab: true
                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("消息输入框")

                // 键道分派（BeforeItem 先于 TextEdit 内建键道）：
                // 1) suggest 开启 → defaultKeymap 优先（Enter 接受补全不发送）
                // 2) IME 组合态守卫（双守卫之发送半边）：组合中 Enter 不发送
                // 3) undo/redo 键道：Ctrl/Cmd+Z 撤销、Ctrl/Cmd+Shift+Z 与
                //    Ctrl/Cmd+Y 重做（TextEdit.undo()/redo()，跨平台键位）
                // 4) Enter/Return 无 Shift 发送，Shift+Enter 落回 TextEdit 换行
                Keys.priority: Keys.BeforeItem
                Keys.onPressed: (event) => {
                    if (suggest.handleKey(event)) {
                        event.accepted = true
                        return
                    }
                    const mods = event.modifiers
                    const accel = (mods & Qt.ControlModifier) || (mods & Qt.MetaModifier)
                    if (accel && event.key === Qt.Key_Z) {
                        if (mods & Qt.ShiftModifier)
                            input.redo()
                        else
                            input.undo()
                        event.accepted = true
                        return
                    }
                    if (accel && event.key === Qt.Key_Y) {
                        input.redo()
                        event.accepted = true
                        return
                    }
                    if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                        // IME 组合中不发送（preedit 未落 text；双守卫之发送半边）
                        if (input.inputMethodComposing || input.preeditText !== "")
                            return
                        if (!(mods & Qt.ShiftModifier)) {
                            root.fire()
                            event.accepted = true
                        }
                    }
                }
            }

            // 键位提示（静态弱化，不随焦点变化——caret 即焦点指示）
            Text {
                anchors.right: parent.right
                anchors.rightMargin: 8
                anchors.bottom: parent.bottom
                anchors.bottomMargin: 3
                text: qsTr("Enter 发送 · Shift+Enter 换行")
                color: Theme.faint
                font.pixelSize: 10
                opacity: input.length === 0 && input.preeditText === "" ? 0 : 1
            }
        }

        // 工具条：访问模式触发钮 + 模型触发钮 | spacer | 发送模式选择器（busy）
        Row {
            id: toolbar
            width: parent.width
            spacing: 6

            // 访问模式触发钮（二档：完全访问 / 沙箱访问）：着色区分
            //（full=warn 琥珀 / sandbox=brand），点开二档菜单即时生效
            Button {
                id: accessBtn
                implicitHeight: 24
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                readonly property bool full: root.accessMode === "full"
                text: full ? qsTr("完全访问") : qsTr("沙箱访问")
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: accessBtn.hovered ? Theme.hover : "#00000000"
                    border.width: 1
                    border.color: accessBtn.full ? Theme.warn : Theme.primary
                }
                contentItem: Row {
                    spacing: 4
                    Text {
                        text: accessBtn.text
                        font.pixelSize: 11
                        color: accessBtn.full ? Theme.warn : Theme.primary
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        text: "▾"
                        font.pixelSize: 10
                        color: accessBtn.full ? Theme.warn : Theme.primary
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("访问模式：%1（点击切换）").arg(accessBtn.text)
                Accessible.onPressAction: accessMenu.popup(accessBtn.x, accessBtn.y - accessMenu.implicitHeight - 4)
                onClicked: accessMenu.popup()
            }

            // 模型触发钮（ModelPicker 入工具条）：显示当前模型名，点开清单弹层
            Button {
                id: modelBtn
                implicitHeight: 24
                leftPadding: 8
                rightPadding: 8
                hoverEnabled: true
                text: root.currentModelName
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: modelBtn.hovered ? Theme.hover : "#00000000"
                    border.width: 1
                    border.color: Theme.borderColor
                }
                contentItem: Row {
                    spacing: 4
                    Text {
                        text: "◈"
                        font.pixelSize: 11
                        color: Theme.mutedForeground
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        text: modelBtn.text
                        font.pixelSize: 11
                        color: Theme.mutedForeground
                        elide: Text.ElideRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        text: "▾"
                        font.pixelSize: 10
                        color: Theme.faint
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("模型选择：当前 %1").arg(modelBtn.text)
                Accessible.onPressAction: root.modelPickerOpen = !root.modelPickerOpen
                onClicked: root.modelPickerOpen = !root.modelPickerOpen
            }

            // 弹性 spacer：发送模式组推到工具条尾缘（原型 .sp 同位；busy 隐藏时宽 0）
            Item {
                width: Math.max(4, toolbar.width - accessBtn.implicitWidth
                    - modelBtn.implicitWidth - sendModeRow.implicitWidth - 24)
                height: 1
            }

            // 发送模式选择器（busy 态三模式：打断 / 引导 / 排队，默认排队）；
            // idle 态整组隐藏（Enter 即发送，无需选择）
            Row {
                id: sendModeRow
                spacing: 2
                visible: root.busy

                Repeater {
                    model: [
                        { id: "interrupt", label: qsTr("打断"), color: Theme.destructive },
                        { id: "steer", label: qsTr("引导"), color: Theme.warn },
                        { id: "queue", label: qsTr("排队"), color: Theme.info }
                    ]

                    delegate: Button {
                        id: sendModeBtn
                        required property var modelData
                        readonly property bool selected: root.sendMode === modelData.id

                        text: modelData.label
                        font.pixelSize: 11
                        implicitHeight: 24
                        leftPadding: 8
                        rightPadding: 8
                        hoverEnabled: true
                        background: Rectangle {
                            radius: Theme.radiusControl
                            color: sendModeBtn.selected ? Qt.rgba(sendModeBtn.modelData.color.r,
                                       sendModeBtn.modelData.color.g,
                                       sendModeBtn.modelData.color.b, 0.16)
                                 : (sendModeBtn.hovered ? Theme.hover : "#00000000")
                            border.width: 1
                            border.color: sendModeBtn.selected ? sendModeBtn.modelData.color : "#00000000"
                        }
                        contentItem: Text {
                            text: sendModeBtn.text
                            font.pixelSize: 11
                            color: sendModeBtn.selected ? sendModeBtn.modelData.color : Theme.mutedForeground
                            verticalAlignment: Text.AlignVCenter
                            horizontalAlignment: Text.AlignHCenter
                        }
                        Accessible.role: Accessible.Button
                        Accessible.name: modelData.label
                            + (sendModeBtn.selected ? qsTr("（当前发送模式）") : qsTr(""))
                        Accessible.onPressAction: root.sendMode = sendModeBtn.modelData.id
                        onClicked: root.sendMode = sendModeBtn.modelData.id
                    }
                }
            }
        }
    }

    // 访问模式二档菜单（触发钮着色 + 菜单双通道；状态色 + 文本双 cue）
    StyledMenu {
        id: accessMenu

        StyledMenuItem {
            text: qsTr("完全访问（工具直跑，无沙箱围栏）")
            highlighted: root.accessMode === "full"
            onTriggered: root.setAccess("full")
        }
        StyledMenuItem {
            text: qsTr("沙箱访问（围栏内执行，出栏审批）")
            highlighted: root.accessMode === "sandbox"
            onTriggered: root.setAccess("sandbox")
        }
    }

    // 模型清单面板：ModelPicker 自持（装填/接线面在本文件，头部 Loader 已移除）。
    // inline Item 面板（SuggestWidget 同构，非 Popup）：与 root 同坐标系、渲染于
    // sheet 场景内（bench 抓图可达）；浮于工具条上方，z 最高。
    Item {
        id: modelPanel
        visible: root.modelPickerOpen
        z: 50
        x: 6
        // 面板底缘贴工具条上缘（toolbar 行高 24 + 间距 6 的静态布局）
        y: root.height - panelPlate.height - 36
        width: 300
        height: 372 // ModelPicker implicitHeight 360 + 上下 padding；清单内自滚动

        // Esc 关闭（键盘可达；开态持焦承接 Esc，关态焦点自然回落输入框）
        focus: visible
        Keys.onEscapePressed: (event) => {
            root.closeModelPicker()
            event.accepted = true
        }

        Rectangle {
            id: panelPlate
            anchors.fill: parent
            radius: Theme.radiusCard
            color: Theme.popover
            border.width: 1
            border.color: Theme.borderColor
        }

        ModelPicker {
            anchors.fill: parent
            anchors.margins: 6
            models: root.piModels
            current: root.piCurrent
            onSelect: (provider, modelId) => {
                if (root.opLink !== null && typeof root.opLink.setModel === "function")
                    root.opLink.setModel(provider, modelId)
                root.closeModelPicker()
            }
        }
        Accessible.role: Accessible.Dialog
        Accessible.name: qsTr("模型选择")
    }

    // suggest 触发注册表（真源/mock 回退装配见 SuggestTriggers）
    SuggestTriggers {
        id: suggestTriggers
    }

    // suggest 弹层：与 root 同坐标系（widget 自带 x/y/width/height 几何绑定，
    // 不加 anchors）；声明在最后 = 渲染于最上（含 chips 与输入框之上）
    SuggestWidget {
        id: suggest
        editor: input
        triggers: suggestTriggers.triggers
    }
}
