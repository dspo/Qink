pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 引用批注 composer 槽位件（S 泳道 Composer 槽位件；PianoSheet 以 Component
// 槽位注入）。冻结 API（Composer 槽位只依赖这三个成员）：
//   property var quotes: []                 // payload 就绪：{text, comment,
//                                           //   source{rowId, blockId, start, end}, anchors?}
//   signal compose(string text, var quotes) // 发送意图（text 为消息正文）
//   function clear()                        // 清空引用（消息正文归宿主输入框管）
//
// 批注作用域住在 rows（不可变数组，C++ 纯逻辑改）：chips 列在 Composer 输入框
// 上方；正文标记（markItems）由同一作用域派生，发送后 rows 转 sentRows 供正文
// 画灰色「已发送」标记。编辑走 TranscriptView 的锚定编辑卡（editRequested 上抛）。
Rectangle {
    id: root

    property var quotes: []

    // 回退宿主模式需要自带输入框；被 Composer 槽位托管时由宿主置 false
    // （消息正文用 Composer 的输入框，避免双输入）
    property bool showInput: true
    property int activeIndex: -1
    // 消息正文（自带输入框模式；托管模式由宿主输入框承担正文）
    property alias messageText: input.text

    // 当前作用域行：[{id, quoteText, comment, spansJson}]；已发送表同形（正文灰标）。
    property list<var> rows: []
    property list<var> sentRows: []
    property string hoveredId: ""
    property int _nextId: 1
    property string _undoId: ""
    property string _undoText: ""
    property string _undoComment: ""
    property string _undoSpansJson: "[]"
    property int _undoIndex: -1
    // 排队等待发送的批注（随 inbox 条目冻结；取回编辑时恢复 chips / 发送后转灰）
    property PianoInboxModel inbox: null
    property bool inboxLive: true
    property list<var> queued: []

    readonly property int count: root.rows.length
    readonly property bool undoAvailable: root._undoId !== ""
    readonly property list<var> markItems: QuoteComposerLogic.markItems(root.rows, root.sentRows)

    // 发送意图（text 为消息正文）——ORD-1：信号声明置于属性段之后
    signal compose(string text, var quotes)
    // 已提交批注的铅笔编辑请求（宿主转录层开锚定编辑卡）
    signal editRequested(string id)
    // 删除撤销窗开关（宿主 toast 可见性）
    signal undoStateChanged(bool available)

    implicitWidth: 300
    implicitHeight: column.implicitHeight + (root.showInput ? Theme.space7 * 2 : 0)
    width: root.showInput ? implicitWidth : (parent ? parent.width : implicitWidth)
    height: implicitHeight
    radius: Theme.radiusCard
    color: root.showInput ? Theme.card : "transparent"
    border.width: root.showInput ? 1 : 0
    border.color: Theme.borderColor

    onRowsChanged: root._syncQuotes()
    onInboxChanged: root._syncQueued()
    onInboxLiveChanged: root._syncQueued()

    function _syncQuotes() {
        root.quotes = QuoteComposerLogic.buildQuotes(root.rows)
    }

    function addQuoteWithComment(info, comment) {
        const id = "q" + root._nextId
        const res = QuoteComposerLogic.appendRow(root.rows, info || {}, comment, id)
        if (!res.ok) return res
        if (!res.duplicate) root._nextId += 1
        root.rows = res.rows
        return res
    }

    function findDuplicate(info) {
        return QuoteComposerLogic.duplicateInfo(root.rows, info || {})
    }

    function _inboxIds() {
        const out = []
        if (root.inbox === null) return out
        const ids = root.inbox.submissionIds()
        for (let i = 0; i < ids.length; i++) out.push(String(ids[i]))
        return out
    }

    function freezeQueued(bodyText, wireText) {
        if (root.rows.length === 0) return
        const entry = { submissionId: "", bodyText: String(bodyText || ""),
            wireText: String(wireText || ""), rows: root.rows.slice(), createdAt: Date.now(),
            knownIds: root._inboxIds(), accepted: false, seenInInbox: false }
        root.queued = root.queued.concat([entry]).slice(-32)
        root.clearQuotes()
        root._syncQueued()
    }

    function _queuedIndex(submissionId, wireText) {
        for (let i = 0; i < root.queued.length; i++) {
            const entry = root.queued[i]
            if (entry.submissionId !== "" && String(entry.submissionId) === submissionId) return i
            if (entry.submissionId === "" && String(entry.wireText) === wireText) return i
        }
        return -1
    }

    function _unboundIndex(wireText) {
        for (let i = 0; i < root.queued.length; i++) {
            const entry = root.queued[i]
            if (String(entry.submissionId || "") === ""
                    && String(entry.wireText || "") === wireText) return i
        }
        return -1
    }

    function _existingBindings(entries) {
        const used = []
        for (let i = 0; i < entries.length; i++) {
            if (entries[i].submissionId !== "") used.push(String(entries[i].submissionId))
        }
        return used
    }

    function _syncQueuedBind(entry, ids, used) {
        if (String(entry.submissionId || "") !== "") return entry
        for (let i = 0; i < ids.length; i++) {
            const id = String(ids[i])
            if (used.indexOf(id) >= 0 || (entry.knownIds || []).indexOf(id) >= 0) continue
            if (root.inbox.textOf(id) === String(entry.wireText || ""))
                return Object.assign({}, entry, { submissionId: id, seenInInbox: true })
        }
        return entry
    }

    function _bindQueued(entries, ids) {
        const used = root._existingBindings(entries)
        const out = []
        for (let i = 0; i < entries.length; i++) {
            const entry = root._syncQueuedBind(entries[i], ids, used)
            out.push(entry)
            if (entry.submissionId !== "") used.push(String(entry.submissionId))
        }
        return out
    }

    function _markSeenQueued(entries, ids) {
        const out = []
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i]
            const seen = e.seenInInbox
                || (e.submissionId !== "" && ids.indexOf(String(e.submissionId)) >= 0)
            out.push(seen === e.seenInInbox ? e : Object.assign({}, e, { seenInInbox: seen }))
        }
        return out
    }

    function bindQueuedSubmission(wireText, submissionId, whenBusy) {
        const idx = root._unboundIndex(String(wireText || ""))
        if (idx < 0) return
        const entry = Object.assign({}, root.queued[idx], {
            submissionId: String(submissionId), accepted: true,
            acceptedMode: String(whenBusy || ""), acceptedAt: Date.now(), seenInInbox: false })
        root.queued = root.queued.map((e, i) => i === idx ? entry : e)
        queueSettleTimer.restart()
        root._syncQueued()
    }

    function _queuedGone(entry, ids) {
        if (String(entry.submissionId || "") === "") return false
        if (ids.indexOf(String(entry.submissionId)) >= 0) return false
        if (entry.seenInInbox) return true
        return entry.accepted === true
            && Date.now() - Number(entry.acceptedAt || 0) > 3000
    }

    function _queuedExpired(entry) {
        if (String(entry.submissionId || "") !== "") return false
        return Date.now() - Number(entry.createdAt || 0) > 60000
    }

    function _partitionQueued(entries, ids) {
        const keep = [], gone = [], expired = []
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i]
            if (root._queuedGone(e, ids)) gone.push(e)
            else if (root._queuedExpired(e)) expired.push(e)
            else keep.push(e)
        }
        return { keep: keep, gone: gone, expired: expired }
    }

    function _flushQueuedGone(gone) {
        for (let i = 0; i < gone.length; i++) {
            root.sentRows = QuoteComposerLogic.markSentRows(gone[i].rows, root.sentRows)
        }
    }

    function _flushQueuedExpired(expired) {
        for (let i = 0; i < expired.length; i++) {
            const res = QuoteComposerLogic.restoreRows(root.rows, expired[i].rows, root._nextId)
            root.rows = res.rows
            root._nextId = Number(res.nextId)
        }
    }

    function _settleQueued(entries, ids) {
        const parts = root._partitionQueued(entries, ids)
        root.queued = parts.keep
        root._flushQueuedGone(parts.gone)
        root._flushQueuedExpired(parts.expired)
    }

    function _syncQueued() {
        if (!root.inboxLive || root.inbox === null || root.queued.length === 0) return
        const ids = root.inbox.submissionIds()
        const bound = root._markSeenQueued(root._bindQueued(root.queued, ids), ids)
        root._settleQueued(bound, ids)
    }

    function recoverUnboundQueued() {
        const idx = root.queued.findIndex(e => String(e.submissionId || "") === "")
        if (idx < 0) return
        const entry = root.queued[idx]
        root.queued = root.queued.filter((_, i) => i !== idx)
        const res = QuoteComposerLogic.restoreRows(root.rows, entry.rows, root._nextId)
        root.rows = res.rows
        root._nextId = Number(res.nextId)
    }

    function restoreQueued(submissionId, wireText) {
        const idx = root._queuedIndex(String(submissionId), String(wireText || ""))
        if (idx < 0) return null
        const entry = root.queued[idx]
        root.queued = root.queued.filter((_, i) => i !== idx)
        const res = QuoteComposerLogic.restoreRows(root.rows, entry.rows, root._nextId)
        root.rows = res.rows
        root._nextId = Number(res.nextId)
        return entry
    }

    function dropQueued(submissionId, wireText) {
        const idx = root._queuedIndex(String(submissionId), String(wireText || ""))
        if (idx < 0) return
        root.queued = root.queued.filter((_, i) => i !== idx)
    }

    function addQuote(info) {
        return root.addQuoteWithComment(info || {}, "")
    }

    function restoreQuotes(list) {
        if (list === null || list === undefined) return
        const res = QuoteComposerLogic.restoreRows(root.rows, list, root._nextId)
        root.rows = res.rows
        root._nextId = Number(res.nextId)
    }

    function rowById(id) {
        for (let i = 0; i < root.rows.length; i++) {
            if (String(root.rows[i].id) === id) return root.rows[i]
        }
        return null
    }

    function indexOf(id) {
        for (let i = 0; i < root.rows.length; i++) {
            if (String(root.rows[i].id) === id) return i
        }
        return -1
    }

    function updateComment(id, value) {
        root.rows = QuoteComposerLogic.updateComment(root.rows, id, value)
    }

    function setComment(index, value) {
        if (index < 0 || index >= root.rows.length) return
        root.updateComment(String(root.rows[index].id), value)
    }

    function removeQuote(index) {
        if (index < 0 || index >= root.rows.length) return
        root.removeById(String(root.rows[index].id))
    }

    function removeById(id) {
        const res = QuoteComposerLogic.removeRow(root.rows, id)
        if (!res.ok) return
        root._startUndo(res.item, res.index)
        root.rows = res.rows
        if (root.hoveredId === id) root.hoveredId = ""
    }

    function _startUndo(item, index) {
        root._undoId = String(item.id || "")
        root._undoText = String(item.quoteText || "")
        root._undoComment = String(item.comment || "")
        root._undoSpansJson = String(item.spansJson || "[]")
        root._undoIndex = Number(index)
        undoReset.restart()
        root.undoStateChanged(true)
    }

    function _clearUndo() {
        undoReset.stop()
        if (root._undoId === "") return
        root._undoId = ""
        root._undoText = ""
        root._undoComment = ""
        root._undoSpansJson = "[]"
        root._undoIndex = -1
        root.undoStateChanged(false)
    }

    function undoRemove() {
        if (root._undoId === "") return
        const item = { id: root._undoId, quoteText: root._undoText,
            comment: root._undoComment, spansJson: root._undoSpansJson }
        root.rows = QuoteComposerLogic.insertRow(root.rows, item, root._undoIndex)
        root._clearUndo()
    }

    function markSent() {
        if (root.rows.length === 0) return
        root.sentRows = QuoteComposerLogic.markSentRows(root.rows, root.sentRows)
        root.rows = []
        root.hoveredId = ""
        root._clearUndo()
    }

    function clear() {
        root.rows = []
        root.hoveredId = ""
        root._clearUndo()
    }

    function clearQuotes() {
        root.clear()
    }

    function setHovered(id) {
        if (root.hoveredId === id) return
        root.hoveredId = id
    }

    function fire() {
        const text = input.text.trim()
        if (!QuoteComposerLogic.canFire(text, root.count)) return
        root.compose(text, root.quotes)
        root.clearQuotes()
        input.clear()
    }

    Connections {
        target: root.inbox

        function onCountChanged() { root._syncQueued() }
        function onRowsInserted() { root._syncQueued() }
        function onRowsRemoved() { root._syncQueued() }
        function onDataChanged() { root._syncQueued() }
        function onModelReset() { root._syncQueued() }
    }

    Timer {
        id: queueSettleTimer
        interval: 3200
        repeat: false
        onTriggered: root._syncQueued()
    }

    Timer {
        id: undoReset
        interval: 6000
        onTriggered: root._clearUndo()
    }

    Column {
        id: column
        x: root.showInput ? Theme.space5 : 0
        y: root.showInput ? Theme.space4 : 0
        width: root.width - (root.showInput ? Theme.space5 * 2 : 0)
        spacing: Theme.space4

        Text {
            objectName: "quoteChipHeader"
            width: parent.width
            visible: root.count > 0
            text: qsTr("将随下一条消息发送 %1 条批注").arg(root.count)
            color: Theme.faint
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiSm
            textFormat: Text.PlainText
        }

        Flickable {
            id: chipsFlick
            width: parent.width
            height: root.count > 0 ? Math.min(chipsColumn.implicitHeight, 220) : 0
            visible: root.count > 0
            contentWidth: width
            contentHeight: chipsColumn.implicitHeight
            clip: true
            boundsBehavior: Flickable.StopAtBounds

            Column {
                id: chipsColumn
                width: chipsFlick.width
                spacing: Theme.space2

                Repeater {
                    model: root.rows

                    delegate: QuoteChip {
                        required property var modelData
                        required property int index

                        quoteId: String(modelData.id || "")
                        quoteText: String(modelData.quoteText || "")
                        comment: String(modelData.comment || "")
                        number: index + 1
                        chipIndex: index
                        hovered: root.hoveredId === quoteId
                        onEditRequested: root.editRequested(quoteId)
                        onRemoveRequested: root.removeById(quoteId)
                        onHoverEntered: root.setHovered(quoteId)
                        onHoverExited: if (root.hoveredId === quoteId) root.setHovered("")
                    }
                }
            }
        }

        Row {
            id: inputRow
            visible: root.showInput
            width: parent.width
            height: visible ? Math.max(42, input.height) : 0
            spacing: Theme.space4

            TextArea {
                id: input
                objectName: "quoteFallbackInput"
                width: parent.width - sendBtn.width - parent.spacing
                height: Math.min(96, Math.max(42, contentHeight + 16))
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
                height: 42
                enabled: root.count > 0 || input.text.trim() !== ""
                hoverEnabled: true
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                onClicked: root.fire()
            }
        }
    }
}
