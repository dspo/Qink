pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer
import "suggest"

// 输入区：TextArea 原生（Enter 发送、Shift+Enter 换行）+ 引用 chips 槽 +
// 编辑器级 suggest 弹层（/ 命令 · @ 文件，SuggestWidget 生产集成）。
//
// suggest：SuggestWidget 锚定 input.cursorRectangle（只出现在光标上方，高度帽
// 不翻面）；键盘经 Keys.BeforeItem 优先喂 defaultKeymap——suggest 开启时
// Up/Down/PageUp/PageDown/Esc/Enter/Tab 全归弹层，Enter 优先接受补全不发送；
// 关闭时键道原样（Enter 发送、Shift+Enter 换行不变）。焦点始终留在输入框。
//
// 引用（quotes）双通道：
//   内建 quotes 属性 + chips（P1 通路，槽位为 null 时沿用）；
//   冻结槽位 quoteComposer（Component）：ThinkingSheet 注入 QuoteComposer，
//   非 null 时替换 chips 区渲染；compose(text, quotes) 的 quotes 透传槽位
//   组件的 quotes 属性（组件暴露 clear() 则发送后调用清钩）。
Rectangle {
    id: root

    // 冻结槽位（ThinkingSheet 注入点）：Component（QuoteComposer），null = 未注入
    property var quoteComposer: null
    // 引用 chips 槽：[{text, comment, source{...}}]，发送后清空（内建通道）
    property var quotes: []
    // 发送信号（契约面）：quotes 来自 quoteComposer 槽位组件（未注入时内建 quotes）
    signal compose(string text, var quotes)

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
    color: Theme.card

    function fire() {
        const text = input.text.trim()
        const q = root.activeQuotes
        const hasQ = q !== null && q !== undefined && q.length > 0
        if (text === "" && !hasQ)
            return
        root.compose(text, q)
        input.clear()
        root.quotes = []
        // 槽位清钩：QuoteComposer 暴露 clear() 才调（annotate 泳道契约）
        if (root.slotItem !== null && root.slotItem.clear)
            root.slotItem.clear()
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

        // 审批模式工具条（P3 泳道 J，方案 §3.3/§4）：sandbox 自动放行 / ask 逐次
        // 审批分段切换。即时生效：ThinkingLink.setApprovalMode（运维面）→
        // PostCommand{cmd:"set_approval"} → 业务 ApprovalGate.setMode，会话存活期
        // 翻转；徽标（状态色 chip）随 approvalModeChanged 即时联动，状态色+文本
        // 双 cue（键道/a11y 纪律）。无活跃会话时仅翻转真源（新会话带当前值起跑）。
        Row {
            id: approvalBar
            width: parent.width
            spacing: 6

            Repeater {
                model: [
                    { id: "sandbox", label: qsTr("sandbox 自动放行") },
                    { id: "ask", label: qsTr("ask 逐次审批") }
                ]

                delegate: Button {
                    id: modeBtn
                    required property var modelData
                    readonly property bool selected: ThinkingLink.approvalMode === modelData.id

                    text: modelData.label
                    font.pixelSize: 11
                    implicitHeight: 22
                    leftPadding: 8
                    rightPadding: 8
                    hoverEnabled: true
                    background: Rectangle {
                        radius: Theme.radiusControl
                        color: modeBtn.selected ? Theme.brandTint
                              : (modeBtn.hovered ? Theme.hover : "#00000000")
                        border.width: 1
                        border.color: modeBtn.selected ? Theme.primary : Theme.borderColor
                    }
                    contentItem: Text {
                        text: modeBtn.text
                        font.pixelSize: 11
                        color: modeBtn.selected ? Theme.primary : Theme.mutedForeground
                        verticalAlignment: Text.AlignVCenter
                        horizontalAlignment: Text.AlignHCenter
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: modelData.label
                        + (modeBtn.selected ? qsTr("（当前模式）") : qsTr(""))
                    Accessible.onPressAction: modeBtn.forceActiveFocus()
                    onClicked: ThinkingLink.setApprovalMode(modeBtn.modelData.id)
                }
            }

            // 徽标：当前模式明示（sandbox=绿 自动放行 / ask=琥珀 逐次审批），
            // 绑定 ThinkingLink.approvalMode 翻转即时变色
            Rectangle {
                width: badgeText.implicitWidth + 16
                height: 22
                radius: 11
                color: ThinkingLink.approvalMode === "ask" ? "#1fb26a00" : "#1f1a8f5f"

                Text {
                    id: badgeText
                    anchors.centerIn: parent
                    text: ThinkingLink.approvalMode === "ask"
                          ? qsTr("逐次审批") : qsTr("自动放行")
                    color: ThinkingLink.approvalMode === "ask" ? Theme.warn : Theme.up
                    font.pixelSize: 10
                }
                Accessible.role: Accessible.StaticText
                Accessible.name: badgeText.text
            }
        }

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

        Rectangle {
            id: inputWrap
            width: parent.width
            height: Math.min(120, Math.max(44, input.implicitHeight + 16))
            radius: Theme.radiusControl
            color: Theme.card
            border.width: 1
            border.color: input.activeFocus ? Theme.primary : Theme.borderColor

            TextArea {
                id: input
                x: 8
                y: 8
                width: parent.width - 16
                height: parent.height - 16
                placeholderText: root.hasQuotes ? qsTr("就引用内容说点什么…") : qsTr("给会话发消息…（/ 命令 · @ 文件）")
                wrapMode: TextEdit.Wrap
                font.pixelSize: 14
                color: Theme.foreground
                placeholderTextColor: Theme.faint
                background: null
                activeFocusOnTab: true

                // 键道分派（BeforeItem 先于 TextEdit 内建键道）：
                // suggest 开启 → defaultKeymap 优先（Enter 接受补全不发送）；
                // 否则 Enter/Return 无 Shift 发送，Shift+Enter 落回 TextEdit 换行
                Keys.priority: Keys.BeforeItem
                Keys.onPressed: (event) => {
                    if (suggest.handleKey(event)) {
                        event.accepted = true
                        return
                    }
                    if ((event.key === Qt.Key_Return || event.key === Qt.Key_Enter)
                            && !(event.modifiers & Qt.ShiftModifier)) {
                        root.fire()
                        event.accepted = true
                    }
                }

                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("消息输入框")
            }

            Text {
                x: 8
                y: parent.height - 18
                text: qsTr("Enter 发送 · Shift+Enter 换行")
                color: Theme.faint
                font.pixelSize: 10
                opacity: input.activeFocus ? 0 : 1
            }
        }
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
