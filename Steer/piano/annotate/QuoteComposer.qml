pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

// 引用批注 composer（P2 注释链路，S 泳道 Composer 槽位件）。
//
// 冻结 API（Composer 槽位只依赖这三个成员）：
//   property var quotes: []                 // payload 就绪：{text, comment,
//                                           //   source{rowId, blockId, start, end}, anchors?}
//   signal compose(string text, var quotes) // 发送意图（text 为消息正文）
//   function clear()                        // 清空引用（消息正文归宿主输入框管）
//
// 注入路径：PianoSheet 以 Component 槽位注入 Composer（S 泳道交付前，
// sheet 回退宿主直挂本组件——槽位落地后回退宿主自动收起，双挂免疫）。
// chips 内部用 ListModel 承载（批注逐键编辑不重建 chip、不丢焦点），
// quotes 是每次变更后重投影的 payload 数组。
Rectangle {
    id: root

    property var quotes: []

    // 回退宿主模式需要自带输入框；被 Composer 槽位托管时由宿主置 false
    // （消息正文用 Composer 的输入框，避免双输入）
    property bool showInput: true
    property int activeIndex: -1
    // 消息正文（自带输入框模式；托管模式由宿主输入框承担正文）
    property alias messageText: input.text

    readonly property int count: quoteStore.count
    readonly property alias quotesModel: quoteStore

    // 发送意图（text 为消息正文）——ORD-1：信号声明置于属性段之后
    signal compose(string text, var quotes)

    implicitHeight: column.implicitHeight + 16
    radius: Theme.radiusCard
    color: Theme.card
    border.width: 1
    border.color: Theme.borderColor

    function addQuote(info) {
        const row = QuoteComposerLogic.rowFromQuote(info || ({}))
        if (row === undefined)
            return
        quoteStore.append(row)
        // 新 chip 即进编辑态（评审 D-301/D-2）：callLater 等到 Repeater 建好
        // delegate 再置 activeIndex——同步置会在 delegate 创建前翻转
        // startEditing 绑定，chip 侧 changed 信号（聚焦面）两层断
        const last = quoteStore.count - 1
        Qt.callLater(function () {
            if (last < quoteStore.count)
                activeIndex = last
        })
        _syncQuotes()
    }

    // 恢复批注（编辑移回等场景）：逐行 append + 同步 quotes，不置 activeIndex
    // （不抢输入框焦点；pi-app takeEntryForEdit 语义）。
    function restoreQuotes(list) {
        if (list === null || list === undefined) return
        for (let i = 0; i < list.length; i++) {
            const row = QuoteComposerLogic.rowFromQuote(list[i] || ({}))
            if (row !== undefined)
                quoteStore.append(row)
        }
        _syncQuotes()
    }

    function setComment(i, value) {
        if (i >= 0 && i < quoteStore.count) {
            quoteStore.setProperty(i, "comment", value)
            _syncQuotes()
        }
    }

    function removeQuote(i) {
        if (i >= 0 && i < quoteStore.count) {
            quoteStore.remove(i)
            if (activeIndex >= quoteStore.count)
                activeIndex = quoteStore.count - 1
            _syncQuotes()
        }
    }

    function clearQuotes() {
        quoteStore.clear()
        activeIndex = -1
        _syncQuotes()
    }

    // 冻结 API：清空引用
    function clear() {
        clearQuotes()
    }

    function _syncQuotes() {
        const rows = []
        for (let i = 0; i < quoteStore.count; i++) {
            const q = quoteStore.get(i)
            rows.push({ quoteText: q.quoteText, comment: q.comment, spansJson: q.spansJson })
        }
        root.quotes = QuoteComposerLogic.buildQuotes(rows)
    }

    function fire() {
        const text = input.text.trim()
        if (!QuoteComposerLogic.canFire(text, root.count))
            return
        root.compose(text, root.quotes)
        root.clearQuotes()
        input.clear()
    }

    ListModel { id: quoteStore }

    ColumnLayout {
        id: column
        x: 10
        y: 8
        width: root.width - 20
        spacing: Theme.space4

        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space4

            Text {
                text: qsTr("引用批注")
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
            }
            Text {
                text: root.count > 0 ? qsTr("%1 条").arg(root.count) : qsTr("无")
                color: root.count > 0 ? Theme.primary : Theme.faint
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
            }
            Item { Layout.fillWidth: true }
            Button {
                id: clearBtn
                text: qsTr("清空")
                flat: true
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                enabled: root.count > 0
                hoverEnabled: true
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: clearBtn.down ? Theme.muted : clearBtn.hovered ? Theme.hover : "transparent"
                    border.width: clearBtn.visualFocus ? 2 : 0
                    border.color: Theme.primary
                }
                onClicked: root.clearQuotes()
            }
        }

        Flickable {
            id: chipsFlick
            Layout.fillWidth: true
            Layout.preferredHeight: root.count > 0 ? Math.min(chipsColumn.implicitHeight, 200) : 0
            visible: root.count > 0
            contentWidth: width
            contentHeight: chipsColumn.implicitHeight
            clip: true
            boundsBehavior: Flickable.StopAtBounds

            Column {
                id: chipsColumn
                width: chipsFlick.width
                spacing: Theme.space4

                Repeater {
                    model: root.quotesModel

                    QuoteChip {
                        width: chipsColumn.width
                        startEditing: index === root.activeIndex
                        onCommentEdited: (value) => root.setComment(index, value)
                        onRemoveRequested: root.removeQuote(index)
                    }
                }
            }
        }

        RowLayout {
            Layout.fillWidth: true
            visible: root.showInput
            spacing: Theme.space4

            TextArea {
                id: input
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(96, Math.max(42, implicitHeight))
                placeholderText: root.count > 0
                    ? qsTr("就引用内容说点什么…")
                    : qsTr("输入消息，引用与批注会随消息发送…")
                placeholderTextColor: Theme.faint
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                wrapMode: TextEdit.Wrap
                topPadding: 8
                bottomPadding: 8
                leftPadding: 10
                rightPadding: 10
                background: Rectangle {
                    radius: Theme.radiusControl
                    color: Theme.background
                    border.width: 1
                    border.color: input.activeFocus ? Theme.primary : Theme.borderColor
                }
                Keys.onReturnPressed: (event) => {
                    if (!(event.modifiers & Qt.ShiftModifier)) {
                        root.fire()
                        event.accepted = true
                    }
                }
                Keys.onEnterPressed: (event) => {
                    if (!(event.modifiers & Qt.ShiftModifier)) {
                        root.fire()
                        event.accepted = true
                    }
                }

                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("引用消息输入框")
            }

            Button {
                id: sendBtn
                text: qsTr("发送")
                Layout.preferredHeight: 42
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                enabled: root.count > 0 || input.text.trim() !== ""
                hoverEnabled: true
                opacity: sendBtn.down ? 0.8 : (sendBtn.hovered ? 0.9 : 1)
                onClicked: root.fire()
            }
        }
    }
}
