pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "TranscriptStore.js" as TranscriptStore

// 转录视图：QML ListModel（P1 行模型决策）+ DelegateChooser 分派 + 复用池 +
// 滚动权状态机。行状态（开合、文本）全部存行模型，delegate 无自由可变状态——
// 复用池回收/重挂安全。
//
// 滚动权：48px 吸底 epsilon；仅真实用户输入（滚轮/拖拽/键盘）夺权，
// 程序化贴底与测高补偿不夺权；离底超 48px 浮「回到底部」圆钮，点击归还跟随权。
Item {
    id: root

    // 行模型（QML ListModel，P1 决策；Sidebar 同款 typed property 惯例）
    property ListModel rowsModel: ListModel {}
    readonly property int rowCount: rowsModel.count

    // 跟随权在手：内容生长时程序化贴底（不夺权）
    property bool follow: true

    // ---- 注释面（P2，跨泳道契约消费）----
    // SelectionController 实例由 ThinkingSheet 注入（QtObject，sheet 级装配）。
    // MarkdownBlocks 的 selectionController 属性由 R2 泳道交付——这里守卫式
    // 注入（属性未落地时 no-op，落地即激活）， TranscriptView 自身只消费
    // 控制器的 current/dragging 面驱动菜单与清选。
    property var annotationController: null
    // 「引用并批注」意图上抛：sheet 负责把 info 装进 QuoteComposer
    signal quoteRequested(var info)

    // ---- 轮折叠/导航（行上标签非容器：turnId 存行模型，开合状态也存行模型）----
    property var turnRows: []

    // ---- 会话内查找（模型侧索引 + 高亮 role + 虚拟定位跳转）----
    property bool findOpen: false
    property var _hits: []
    property int _hitCursor: -1

    readonly property alias listView: list

    function reduce(ev) {
        TranscriptStore.reduce(rowsModel, ev)
        _refreshTurns()
    }

    function clearAll() {
        rowsModel.clear()
        _refreshTurns()
    }

    // ---- 轮折叠：开合源头是 turnHeader 行的 open，逐行落 folded 角色 ----
    // 最新轮不折（latest 由归约器维护）；bench/测试可按行号驱动 toggleTurnAt。
    function toggleTurn(turnId) {
        const wanted = String(turnId)
        const headerIdx = _headerIndexOf(wanted)
        if (headerIdx < 0)
            return
        toggleTurnAt(headerIdx)
    }

    function toggleTurnAt(headerRow) {
        const headerIdx = Math.max(0, Math.min(rowsModel.count - 1, headerRow))
        const header = rowsModel.get(headerIdx)
        if (header.kind !== "turnHeader" || header.latest)
            return
        const nextOpen = !header.open
        rowsModel.setProperty(headerIdx, "open", nextOpen)
        const wanted = String(header.turnId)
        for (let i = 0; i < rowsModel.count; i++) {
            if (i === headerIdx)
                continue
            const r = rowsModel.get(i)
            if (String(r.turnId) === wanted)
                rowsModel.setProperty(i, "folded", !nextOpen)
        }
        _refreshTurns()
    }

    function _headerIndexOf(turnId) {
        const wanted = String(turnId)
        for (let i = 0; i < rowsModel.count; i++) {
            const r = rowsModel.get(i)
            if (r.kind === "turnHeader" && String(r.turnId) === wanted)
                return i
        }
        return -1
    }

    function _refreshTurns() {
        const out = []
        for (let i = 0; i < rowsModel.count; i++) {
            const r = rowsModel.get(i)
            if (r.kind !== "turnHeader")
                continue
            out.push({
                rowIndex: i, turnId: String(r.turnId), label: r.text,
                durationMs: r.durationMs, open: r.open, latest: r.latest
            })
        }
        turnRows = out
    }

    function fmtDuration(ms) {
        const s = ms / 1000
        if (s < 60)
            return s.toFixed(1) + "s"
        const m = Math.floor(s / 60)
        const rest = Math.round(s % 60)
        return m + "m" + (rest < 10 ? "0" : "") + rest + "s"
    }

    // ---- 导航跳转（虚拟定位：positionViewAtIndex 直达未实例化行）----
    function jumpToRow(i) {
        follow = false
        list.positionViewAtIndex(Math.max(0, Math.min(rowsModel.count - 1, i)), ListView.Beginning)
    }

    // ---- 注释面：守卫式注入（R2 契约面）----
    function attachSelection(block) {
        if (block === null || annotationController === null)
            return
        // 属性未落地（R2 未交付）→ no-op；落地后此处激活注释模式
        if (block.selectionController === undefined)
            return
        if (block.selectionController !== annotationController)
            block.selectionController = annotationController
    }

    function _walkAttach(node) {
        const kids = node.children
        for (let i = 0; i < kids.length; i++) {
            const c = kids[i]
            if (!c)
                continue
            if (c.rowId !== undefined && c.selectableBlock === undefined)
                attachSelection(c)
            _walkAttach(c)
        }
    }

    onAnnotationControllerChanged: {
        if (list.contentItem)
            _walkAttach(list.contentItem)
    }

    // ---- 查找：扫描行模型，命中写 hit/hitSeq 角色（delegates 可消费）----
    // openFind(query)：程序化开查找（bench 驱动）时回填查询词
    function openFind(query) {
        findOpen = true
        if (query !== undefined && query !== null && String(query) !== "") {
            findBar.inputText = String(query)
            return
        }
        findBar.focusInput()
    }

    function closeFind() {
        findOpen = false
        _clearHits()
    }

    function runFind(q) {
        _clearHits()
        const needle = String(q).toLowerCase()
        if (needle === "")
            return
        const seqs = []
        for (let i = 0; i < rowsModel.count; i++) {
            const r = rowsModel.get(i)
            if (r.kind === "turnHeader")
                continue
            if (_rowMatches(r, needle)) {
                rowsModel.setProperty(i, "hit", true)
                rowsModel.setProperty(i, "hitSeq", seqs.length)
                seqs.push({ row: i, seq: seqs.length })
            }
        }
        _hits = seqs
        findBar.total = seqs.length
        findBar.current = 0
        _hitCursor = seqs.length > 0 ? 0 : -1
        if (seqs.length > 0)
            _gotoHit(0)
    }

    function _rowMatches(r, needle) {
        const fields = [r.text, r.thoughts, r.output, r.toolName]
        for (let i = 0; i < fields.length; i++) {
            if (String(fields[i] || "").toLowerCase().indexOf(needle) >= 0)
                return true
        }
        return false
    }

    function findNext() {
        if (_hits.length === 0)
            return
        _gotoHit((_hitCursor + 1) % _hits.length)
    }

    function findPrevious() {
        if (_hits.length === 0)
            return
        _gotoHit((_hitCursor - 1 + _hits.length) % _hits.length)
    }

    function _gotoHit(k) {
        _hitCursor = k
        findBar.current = k
        jumpToRow(_hits[k].row)
        hitSettle.restart()
    }

    function _clearHits() {
        for (let i = 0; i < _hits.length; i++) {
            rowsModel.setProperty(_hits[i].row, "hit", false)
            rowsModel.setProperty(_hits[i].row, "hitSeq", -1)
        }
        _hits = []
        _hitCursor = -1
        findBar.total = 0
        findBar.current = 0
        hitRing.visible = false
    }

    function _placeHitRing() {
        if (_hitCursor < 0 || _hitCursor >= _hits.length) {
            hitRing.visible = false
            return
        }
        const item = list.itemAtIndex(_hits[_hitCursor].row)
        if (!item) {
            hitRing.visible = false
            return
        }
        const p = item.mapToItem(root, 0, 0)
        hitRing.x = p.x - 4
        hitRing.y = p.y - 2
        hitRing.width = item.width + 8
        hitRing.height = Math.min(item.height + 4, root.height)
        hitRing.visible = true
    }

    function nearBottom() {
        return list.contentY + list.height >= list.contentHeight - 48
    }

    function recheckFollow() {
        if (nearBottom())
            follow = true
    }

    // 程序化贴底：唯一合法调用点都伴随跟随权在手或归还
    function stickBottom() {
        list.positionViewAtEnd()
    }

    // 验收用：回顶（夺权语义同真实用户输入）
    function scrollTop() {
        follow = false
        list.positionViewAtBeginning()
    }

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    ListView {
        id: list
        anchors.fill: parent
        anchors.leftMargin: 24
        anchors.rightMargin: 24
        model: root.rowsModel
        spacing: 14
        reuseItems: true
        cacheBuffer: 1200
        boundsBehavior: Flickable.StopAtBounds
        clip: true
        activeFocusOnTab: true
        Accessible.role: Accessible.List
        Accessible.name: qsTr("会话转录")

        // ---- 夺权：仅真实用户输入 ----
        // 滚轮/触摸板（观察者：blocking=false 让事件继续到 ListView，自己只记夺权）
        WheelHandler {
            blocking: false
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: (ev) => {
                root.follow = false
                // 离散滚动落点若仍在吸底 epsilon 内，跟随权即刻归还
                Qt.callLater(root.recheckFollow)
            }
        }
        // 拖拽/甩动（ListView 的 movement 只由用户手势触发；程序化
        // positionViewAtEnd 不发 movement 信号，天然不夺权）
        onMovementStarted: root.follow = false
        onMovementEnded: root.recheckFollow()
        // 键盘滚动（放行给 ListView 默认处理，只夺权）+ 查找/注释的键盘面
        Keys.onPressed: (event) => {
            if (event.matches(StandardKey.Find)) {
                root.openFind()
                event.accepted = true
                return
            }
            if (event.key === Qt.Key_Escape) {
                if (root.findOpen) {
                    root.closeFind()
                    event.accepted = true
                    return
                }
                if (root.annotationController !== null
                        && root.annotationController.current !== null) {
                    root.annotationController.clearSelection()
                    event.accepted = true
                    return
                }
            }
            const steal = event.key === Qt.Key_Up || event.key === Qt.Key_Down
                || event.key === Qt.Key_PageUp || event.key === Qt.Key_PageDown
                || event.key === Qt.Key_Home || event.key === Qt.Key_End
            if (steal) {
                root.follow = false
                Qt.callLater(root.recheckFollow)
                event.accepted = false
            }
        }

        // 内容生长 → 跟随权在手才贴底（测高补偿不夺权）
        onContentHeightChanged: {
            if (root.follow)
                Qt.callLater(root.stickBottom)
        }

        // 复用池/流式重排边界：一旦滚动位移，已提交选区与菜单作废；
        // 已加入 composer 的引用是固化文本+锚点，不受影响（chips 固化语义）
        onContentYChanged: {
            if (root.annotationController !== null && !root.annotationController.dragging
                    && root.annotationController.current !== null)
                root.annotationController.clearSelection()
        }

        delegate: DelegateChooser {
            role: "kind"

            // 轮折叠头（P2）：settled 轮显示「已工作 {duration}」，默认展开、
            // 点击折叠，最新轮（latest）不折。开合状态存行模型，复用池安全。
            DelegateChoice {
                roleValue: "turnHeader"

                Rectangle {
                    id: turnHead
                    required property string turnId
                    required property string text
                    required property bool open
                    required property bool latest
                    required property bool folded
                    required property real durationMs
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : 28
                    visible: !folded
                    radius: Theme.radiusRow
                    color: Theme.raised

                    Row {
                        x: 10
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 8

                        Text {
                            text: turnHead.open ? "▾" : "▸"
                            color: Theme.faint
                            font.pixelSize: 11
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            text: turnHead.text
                            color: Theme.foreground
                            font.pixelSize: 12
                            font.bold: true
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            text: turnHead.durationMs >= 0
                                ? qsTr("已工作 %1").arg(root.fmtDuration(turnHead.durationMs))
                                : qsTr("工作中…")
                            color: turnHead.durationMs >= 0 ? Theme.faint : Theme.info
                            font.pixelSize: 11
                            anchors.verticalCenter: parent.verticalCenter
                        }
                    }

                    MouseArea {
                        anchors.fill: parent
                        cursorShape: turnHead.latest ? Qt.ArrowCursor : Qt.PointingHandCursor
                        enabled: !turnHead.latest
                        onClicked: root.toggleTurn(turnHead.turnId)
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: turnHead.latest
                        ? qsTr("当前轮：%1").arg(turnHead.text)
                        : qsTr("切换轮折叠：%1").arg(turnHead.text)
                }
            }

            DelegateChoice {
                roleValue: "user"

                // 折叠门：UserBubble 高度内化，门外置折叠（folded 角色存行模型）
                Item {
                    id: userGate
                    required property string text
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded || !userBubble.visible ? 0 : userBubble.height

                    // 模型角色 text 按 required 属性名自动注入（DelegateChooser 语义）
                    UserBubble {
                        id: userBubble
                        width: userGate.width
                        visible: !userGate.folded
                        text: userGate.text
                    }
                }
            }

            DelegateChoice {
                roleValue: "userQuoted"

                Column {
                    id: quotedUser
                    required property string text
                    required property string metaJson
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : implicitHeight
                    visible: !folded
                    spacing: 6

                    readonly property var quotes: {
                        try {
                            const parsed = JSON.parse(quotedUser.metaJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }

                    UserBubble {
                        width: parent.width
                        text: quotedUser.text
                    }

                    // recap chips（引用摘要槽）：P2 选区→引用链路来源，schema 就绪
                    Flow {
                        width: parent.width
                        layoutDirection: Qt.RightToLeft
                        spacing: 6
                        visible: quotedUser.quotes.length > 0

                        Repeater {
                            model: quotedUser.quotes

                            Rectangle {
                                id: recapChip
                                required property var modelData
                                readonly property string label: {
                                    const snippet = String(modelData.text || "").replace(/\s+/g, " ").trim()
                                    const head = snippet.length > 26 ? snippet.slice(0, 26) + "…" : snippet
                                    const comment = String(modelData.comment || "").trim()
                                    return comment ? "❝ " + head + " · " + comment : "❝ " + head
                                }
                                width: Math.min(recapText.implicitWidth + 20, quotedUser.width * 0.72)
                                height: 26
                                radius: 13
                                color: Theme.brandTint
                                border.width: 1
                                border.color: Theme.primary

                                Text {
                                    id: recapText
                                    anchors.centerIn: parent
                                    width: parent.width - 16
                                    text: recapChip.label
                                    color: Theme.primary
                                    font.pixelSize: 11
                                    elide: Text.ElideRight
                                }
                            }
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "assistant"

                Column {
                    id: assistantDel
                    required property string rowId
                    required property string text
                    required property string thoughts
                    required property bool streaming
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : implicitHeight
                    visible: !folded
                    spacing: 8

                    ThinkingCard {
                        width: parent.width
                        visible: assistantDel.thoughts !== ""
                        thoughts: assistantDel.thoughts
                        streaming: assistantDel.streaming
                    }
                    MarkdownBlocks {
                        id: mdb
                        width: parent.width
                        rowId: assistantDel.rowId
                        text: assistantDel.text
                        streaming: assistantDel.streaming
                        // R2 契约面：selectionController 守卫式注入（属性未落地
                        // no-op，落地即激活只读 TextEdit 注释模式）
                        Component.onCompleted: root.attachSelection(mdb)
                    }

                    // 流式光标：▍呼吸（reduced-motion 下静默常显）
                    Text {
                        visible: assistantDel.streaming
                        text: "▍"
                        color: Theme.primary
                        font.pixelSize: 14
                        OpacityAnimator on opacity {
                            from: 1
                            to: 0.15
                            duration: 500
                            loops: Animation.Infinite
                            running: assistantDel.streaming
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "tool"

                // 全部角色（index/text/toolName/.../streaming）由模型按 required 名注入
                ToolCard {
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : implicitHeight
                    visible: !folded
                }
            }

            DelegateChoice {
                roleValue: "note"

                Rectangle {
                    id: noteDel
                    required property string text
                    required property string severity
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : noteText.implicitHeight + 16
                    visible: !folded
                    radius: Theme.radiusControl
                    color: Theme.inset
                    border.width: 1
                    border.color: noteDel.severity === "warn" ? Theme.warn : Theme.borderColor

                    Text {
                        id: noteText
                        x: 12
                        y: 8
                        width: parent.width - 24
                        text: noteDel.text
                        color: noteDel.severity === "warn" ? Theme.warn : Theme.info
                        font.pixelSize: 12
                        wrapMode: Text.Wrap
                    }
                }
            }

            DelegateChoice {
                roleValue: "subagent"

                Rectangle {
                    id: subDel
                    required property string text
                    required property string toolStatus
                    required property string childrenJson
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : 32
                    visible: !folded
                    radius: Theme.radiusRow
                    color: Theme.card
                    border.width: 1
                    border.color: Theme.borderColor

                    readonly property var subSteps: {
                        try {
                            const parsed = JSON.parse(subDel.childrenJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }

                    Row {
                        x: 12
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 8

                        Text {
                            text: "◇"
                            color: subDel.toolStatus === "completed" ? Theme.up : Theme.info
                            font.pixelSize: 12
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            text: subDel.text
                            color: Theme.foreground
                            font.pixelSize: 13
                            elide: Text.ElideRight
                            width: subDel.width - 120
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            text: qsTr("子代理 · %1 步").arg(subDel.subSteps.length)
                            color: Theme.faint
                            font.pixelSize: 11
                            anchors.verticalCenter: parent.verticalCenter
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "workflow"

                Column {
                    id: wfDel
                    required property string text
                    required property string childrenJson
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : implicitHeight
                    visible: !folded
                    spacing: 4

                    readonly property var nodes: {
                        try {
                            const parsed = JSON.parse(wfDel.childrenJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }

                    Text {
                        text: "⌗ " + wfDel.text
                        color: Theme.foreground
                        font.pixelSize: 13
                    }
                    Row {
                        spacing: 8

                        Repeater {
                            model: wfDel.nodes

                            Row {
                                id: nodeRow
                                required property var modelData
                                spacing: 4

                                Rectangle {
                                    width: 8
                                    height: 8
                                    radius: 4
                                    anchors.verticalCenter: parent.verticalCenter
                                    color: nodeRow.modelData.status === "completed" ? Theme.up
                                        : nodeRow.modelData.status === "running" ? Theme.info
                                        : Theme.track
                                }
                                Text {
                                    text: nodeRow.modelData.label
                                    color: nodeRow.modelData.status === "pending" ? Theme.faint : Theme.foreground
                                    font.pixelSize: 12
                                    anchors.verticalCenter: parent.verticalCenter
                                }
                            }
                        }
                    }
                }
            }

            // 兜底：未知行种类降级为便签行，不吞事件
            DelegateChoice {
                Rectangle {
                    id: fallbackDel
                    required property string kind
                    required property string text
                    required property bool folded
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : fallbackText.implicitHeight + 16
                    visible: !folded
                    radius: Theme.radiusControl
                    color: Theme.inset
                    border.width: 1
                    border.color: Theme.borderColor

                    Text {
                        id: fallbackText
                        x: 12
                        y: 8
                        width: parent.width - 24
                        text: "[" + fallbackDel.kind + "] " + fallbackDel.text
                        color: Theme.faint
                        font.pixelSize: 12
                        wrapMode: Text.Wrap
                    }
                }
            }
        }
    }

    // 回到底部圆钮：离底 > 48px 且跟随权不在手才浮现
    Rectangle {
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 16
        width: 40
        height: 40
        radius: 20
        visible: !root.follow && (list.contentHeight - list.contentY - list.height > 48)
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        Text {
            anchors.centerIn: parent
            text: "↓"
            color: Theme.foreground
            font.pixelSize: 16
        }
        MouseArea {
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            onClicked: {
                root.follow = true
                root.stickBottom()
            }
        }
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("回到底部")
    }

    // 轮导航侧轨：轮刻度 + 点击跳转（虚拟定位直达未实例化行）
    TurnNavigator {
        id: navigator
        anchors.right: parent.right
        anchors.rightMargin: 2
        anchors.verticalCenter: parent.verticalCenter
        height: Math.min(parent.height - 24, root.turnRows.length * 20 + 12)
        turns: root.turnRows
        onJumpRequested: (rowIndex) => root.jumpToRow(rowIndex)
    }

    // 当前命中环：FindBar 虚拟定位跳转后的瞬时高亮（模型侧 hit/hitSeq 角色
    // 同步写入行模型，delegate 侧可自行消费做行内高亮）
    Rectangle {
        id: hitRing
        visible: false
        color: "transparent"
        border.color: Theme.warn
        border.width: 2
        radius: Theme.radiusControl
        z: 5
        Accessible.ignored: true
    }
    Timer {
        id: hitSettle
        interval: 120
        onTriggered: root._placeHitRing()
    }

    // 会话内查找条：Ctrl/Cmd+F 呼出，Esc 关闭
    FindBar {
        id: findBar
        anchors.top: parent.top
        anchors.topMargin: 8
        anchors.right: parent.right
        anchors.rightMargin: 8
        visible: root.findOpen
        z: 20
        onSearchRequested: (q) => root.runFind(q)
        onNextRequested: root.findNext()
        onPreviousRequested: root.findPrevious()
        onClosed: root.closeFind()
    }

    // 选区浮动动作菜单：贴选区包围盒（controller coordinateRoot = 本视图根）
    SelectionMenu {
        id: selectionMenu
        info: root.annotationController !== null ? root.annotationController.current : null
        visible: root.annotationController !== null && !root.annotationController.dragging
            && root.annotationController.current !== null
        x: visible && info !== null
            ? Math.max(8, Math.min(root.width - width - 8, info.rect.x + info.rect.width / 2 - width / 2))
            : 0
        y: {
            if (!visible || info === null)
                return 0
            const r = info.rect
            return r.y - height - 8 >= 8
                ? r.y - height - 8
                : Math.min(root.height - height - 8, r.y + r.height + 8)
        }
        onCommentRequested: {
            if (root.annotationController !== null && root.annotationController.current !== null)
                root.quoteRequested(root.annotationController.current)
        }
    }
}
