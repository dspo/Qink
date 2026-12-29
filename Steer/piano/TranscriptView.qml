pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 转录视图（durable 原生数据面）：一个 ListView 直接吃 conversation.entries，
// 行按 kind 分派（pi.user / pi.assistant / pi.system / pi.compaction / pi.reset；
// pi.tool-result 不自成行——数据经 PianoToolCallRef 并入 ToolCard，孤立结果不渲染）。
// 流式尾巴挂在 ListView.footer，键在 conversation 的派生属性与 toolCalls 行角色
// 上（streaming / compacting / busy + entryId 空的在飞行），assistant 条目提交时
// 尾巴与条目行同帧换位——全绑定驱动，无定时器。
//
// 滚动权：48px 吸底 epsilon；仅真实用户输入（滚轮/拖拽/键盘）夺权，程序化贴底
// 与测高补偿不夺权；离底超 48px 浮「回到底部」圆钮，点击归还跟随权。
Item {
    id: root

    // ---- 会话端点（sheet 注入）----
    property PianoConversation conversation: null
    // shown && window active；false 冻结流式 markdown 增量（旧 setStreamActive 语义）
    property bool streamActive: true
    // 子会话只读页签（PianoSheet 注入）：行级改写动作（fork/继续）隐藏
    property bool readOnly: false
    // 跟随权在手：内容生长时程序化贴底（不夺权）
    property bool follow: true
    // queue 面板浮在转录下缘时宿主抬此值，末行不被面板盖住（I-402）
    property real bottomInset: 0
    // 会话内查找（Ctrl/Cmd+F 呼出，Esc 关闭）
    property bool findOpen: false

    readonly property alias listView: list

    // 「引用并批注」意图上抛：sheet 负责把 info 装进 QuoteComposer（info 形状 =
    // SelectionController.current：{rect, text, anchors, blockCount}）
    signal quoteRequested(var info)
    // 行级分叉意图上抛（assistant 行的 RowActions 透传）
    signal forkRequested(string entryId)
    // 重命名意图上抛（assistant 行 RowActions 的铅笔；rename = 会话标题，行只是入口）
    signal renameRequested()
    // 重试 / 回卷意图上抛（assistant 行 RowActions；sheet 取本轮首条 pi.user 后调会话）
    signal retryRequested(string entryId)
    signal rewindRequested(string entryId)
    // 编辑重发意图（user 行铅笔；text = 原输入，sheet 预填弹层）
    signal editRequested(string entryId, string text)
    // 子代理工具卡直开意图上抛（ToolCard 透传；sheet 以 { workspaceRoot,
    // conversationId, readOnly: true } 为 seed 经宿主机制开只读页签）
    signal subagentOpenRequested(string conversationId)

    // ---- 左侧 user message rail 快照（条目归约：user 行 + 其后首条 assistant
    // 文本 + busy 尾随标志；内部实现件，非装配面）----
    // BND-1 豁免：railItems 是条目模型归约出的 JSON 快照数组（UserMessageRail.items
    // 消费面），QML 类型化属性无法表达元素形状
    property var railItems: []
    property int activeIndex: -1
    readonly property bool railEnabled: railItems.length > 0

    // ---- 行间呼吸空隙（pi-app v2：行间 8、轮起 16 = rowGap + turnStartPad）----
    // spacing 0、空隙折进各 delegate 根高。
    readonly property real rowGap: 8
    readonly property real turnStartPad: 8
    // 内容列：最宽 944 居中，两侧 padding 16/24/32；rail 启用时左侧多让 12px。
    readonly property real basePad: width >= 672 ? 32 : width >= 512 ? 24 : 16
    readonly property real columnWidth: Math.min(width, 944)
    readonly property real sideInset: Math.max(0, (width - columnWidth) / 2)
    readonly property real contentLeft: sideInset + basePad + (railEnabled ? 12 : 0)
    readonly property real contentRight: sideInset + basePad

    // ---- 会话内查找（条目扫描 + 虚拟定位跳转）----
    // BND-1 豁免：命中表 {row, seq} 对象数组（runFind 产物）
    property var _hits: []
    property int _hitCursor: -1
    // 当前命中条目行（行内染色消费：delegate index === hitCursorRow）
    readonly property int hitCursorRow: _hitCursor >= 0 && _hitCursor < _hits.length
        ? _hits[_hitCursor].row : -1
    // 命中行内染色面（warn 同色低透明度铺底，与命中环同语义）
    readonly property color hitTint: Qt.alpha(Theme.warn, 0.12)
    // 视口顶覆盖判定残差（行高小数 vs contentY 取整，见旧版 I-401 注记）
    readonly property real _topEdgeSlack: 0.99

    // 最后一条 assistant 行（RowActions.isLast 消费；rebuildRail 随行刷新）
    property int lastAssistantRow: -1

    // 更早页翻回：点「加载更早的消息」记录旧内容高，前置页落位后补偿 contentY
    property bool _restoreEarlier: false
    property real _preLoadHeight: 0

    // 选区控制器（本视图自持：listView + coordinateRoot 都在此装配；
    // 引用/批注经 quoteRequested 上抛，QuoteComposer 契约不变）
    SelectionController {
        id: selectionCtl
        listView: list
        coordinateRoot: root
    }

    // ---- 条目扫描器（查找索引 + rail 归约 + 末条 assistant 行）----
    // 零尺寸隐形 Repeater：QAbstractListModel 的行角色在 QML 侧只能经 delegate 读，
    // 这里用轻量 delegate 全量承载（一个 Item + required 角色，无渲染面）
    Item {
        id: findScanner
        visible: false
        width: 0
        height: 0

        Repeater {
            id: scanRep

            model: root.conversation !== null ? root.conversation.entries : null

            delegate: Item {
                required property int index
                required property string kind
                required property string entryId
                required property string text
                required property string reasoning
                required property string toolName
                width: 0
                height: 0
            }
        }
    }

    // message.content 的块数组视图（模型侧 QVariant 列表包装不是 JS Array；
    // required 角色注入前 message 未定义——守卫空返回，非空字符串回 null）
    function _msgBlocks(message) {
        if (message === undefined || message === null) return []
        const content = message.content
        if (typeof content === "string") return content === "" ? [] : null
        return content !== undefined && content !== null
            && content.length !== undefined ? content : []
    }

    // ---- 条目归约：rail 快照 + 末条 assistant 行 ----
    function rebuildRail() {
        _recomputeLastAssistant()
        const items = []
        const lastUser = _lastUserRow()
        for (let j = 0; j < scanRep.count; j++) {
            const row = _railRow(j, lastUser)
            if (row !== null) items.push(row)
        }
        railItems = items
    }

    function _recomputeLastAssistant() {
        let found = -1
        for (let i = scanRep.count - 1; i >= 0; i--) {
            // qmllint disable missing-property
            const it = scanRep.itemAt(i)
            if (it !== null && it.kind === "pi.assistant") { found = i; break }
            // qmllint enable missing-property
        }
        lastAssistantRow = found
    }

    function _lastUserRow() {
        let found = -1
        for (let j = scanRep.count - 1; j >= 0; j--) {
            // qmllint disable missing-property
            const it = scanRep.itemAt(j)
            if (it !== null && it.kind === "pi.user") { found = j; break }
            // qmllint enable missing-property
        }
        return found
    }

    // 一枚 rail 快照（无 user 行返回 null；running = busy 且是最后一条提问）
    function _railRow(j, lastUser) {
        // qmllint disable missing-property
        const it = scanRep.itemAt(j)
        if (it === null || it.kind !== "pi.user") return null
        return { rowIndex: j, rowId: it.entryId, userText: it.text,
            assistantText: _assistantTextAfter(j + 1),
            running: root.conversation !== null && root.conversation.busy && j === lastUser }
        // qmllint enable missing-property
    }

    function _assistantTextAfter(start) {
        for (let j = start; j < scanRep.count; j++) {
            // qmllint disable missing-property
            const it = scanRep.itemAt(j)
            if (it === null) continue
            if (it.kind === "pi.user") break
            if (it.kind === "pi.assistant" && it.text !== "") return it.text
        } // qmllint enable missing-property
        return ""
    }

    Connections {
        target: root.conversation !== null ? root.conversation.entries : null

        function onCountChanged() {
            root.rebuildRail()
            if (root._restoreEarlier)
                Qt.callLater(root._restoreEarlierViewport)
        }
        function onDataChanged() {
            root.rebuildRail()
        }
    }

    Connections {
        target: root.conversation

        function onBusyChanged() {
            root.rebuildRail()
        }
    }

    // 迟装配：会话在视图之后就位（生产 attach 异步）/视图先于回放创建时，
    // 归约一次当前态（条目模型行差分另有 Connections 覆盖）
    onConversationChanged: rebuildRail()
    Component.onCompleted: rebuildRail()

    // ---- 滚动权与贴底 ----
    function nearBottom() {
        return list.contentY + list.height >= list.contentHeight - 48
    }

    function recheckFollow() {
        if (nearBottom())
            follow = true
    }

    function _findKey(event) {
        if (!event.matches(StandardKey.Find)) return false
        openFind()
        event.accepted = true
        return true
    }

    function _escapeKey(event) {
        if (event.key !== Qt.Key_Escape || !root.findOpen) return false
        root.closeFind()
        event.accepted = true
        return true
    }

    function _stealScrollKey(event) {
        const steal = event.key === Qt.Key_Up || event.key === Qt.Key_Down
            || event.key === Qt.Key_PageUp || event.key === Qt.Key_PageDown
            || event.key === Qt.Key_Home || event.key === Qt.Key_End
        if (!steal) return false
        root.follow = false
        Qt.callLater(root.recheckFollow)
        event.accepted = false
        return true
    }

    // 程序化贴底：唯一合法调用点都伴随跟随权在手或归还
    function stickBottom() {
        // positionViewAtEnd 在流式增量（markdown 异步排版）下会失位——直接钳到
        // 内容底（nearBottom 的 48px 吸底语义不依赖逐像素精确）
        list.forceLayout()
        const max = Math.max(0, list.contentHeight - list.height + list.bottomMargin)
        if (max > 0)
            list.contentY = max
    }

    // 验收用：回顶（夺权语义同真实用户输入）
    function scrollTop() {
        follow = false
        list.positionViewAtBeginning()
    }

    function scrollToBottom() {
        follow = true
        stickBottom()
    }

    function jumpToRow(i) {
        follow = false
        const row = Math.max(0, Math.min(scanRep.count - 1, i))
        if (row >= 0)
            list.positionViewAtIndex(row, ListView.Beginning)
        Qt.callLater(root._updateActive)
    }

    function _updateActive() {
        if (railItems.length === 0) {
            activeIndex = -1
            return
        }
        const top = list.contentY + root._topEdgeSlack
        const overlap = _overlappingRail(top)
        activeIndex = overlap >= 0 ? overlap : _nearestRailAbove(top)
    }

    function _overlappingRail(top) {
        for (let i = 0; i < railItems.length; i++) {
            const item = list.itemAtIndex(railItems[i].rowIndex)
            if (item !== null && item.height > 0
                    && item.y <= top && item.y + item.height > top) return i
        }
        return -1
    }

    function _nearestRailAbove(top) {
        let best = -1
        for (let i = 0; i < railItems.length; i++) {
            const item = list.itemAtIndex(railItems[i].rowIndex)
            if (item !== null && item.y <= top) best = i
        }
        return best
    }

    // ---- 更早页：前置页落位后保持视口位置 ----
    function loadEarlier() {
        if (root.conversation === null || !root.conversation.canLoadEarlier)
            return
        _preLoadHeight = list.contentHeight
        _restoreEarlier = true
        root.conversation.loadEarlier()
    }

    function _restoreEarlierViewport() {
        if (!_restoreEarlier)
            return
        _restoreEarlier = false
        const delta = list.contentHeight - _preLoadHeight
        if (delta > 0)
            list.contentY += delta
    }

    // ---- 流式正文增量：streamActive 在手才推进（冻结窗口不追帧）----
    function _syncStreamText(doc) {
        if (root.conversation === null || !root.streamActive)
            return
        doc.setMarkdown(root.conversation.streamingText)
    }

    // ---- 查找 ----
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

    function _collectHits(needle) {
        const seqs = []
        if (needle === "") return seqs
        for (let i = 0; i < scanRep.count; i++) {
            if (_rowMatches(scanRep.itemAt(i), needle))
                seqs.push({ row: i, seq: seqs.length })
        }
        return seqs
    }

    function runFind(q) {
        _clearHits()
        const seqs = _collectHits(String(q).toLowerCase())
        _hits = seqs
        findBar.total = seqs.length
        findBar.current = 0
        _hitCursor = seqs.length > 0 ? 0 : -1
        if (seqs.length > 0) _gotoHit(0)
    }

    function _rowMatches(row, needle) {
        // qmllint disable missing-property
        if (row === null) return false
        const fields = [row.text, row.reasoning, row.toolName]
        for (let i = 0; i < fields.length; i++) {
            if (String(fields[i] || "").toLowerCase().indexOf(needle) >= 0) return true
        }
        return false
        // qmllint enable missing-property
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
        _hits = []
        _hitCursor = -1
        findBar.total = 0
        findBar.current = 0
        hitRing.visible = false
    }

    function _hitItem() {
        const row = root.hitCursorRow
        return row >= 0 ? list.itemAtIndex(row) : null
    }

    function _placeHitRing() {
        const item = root._hitItem()
        hitRing.visible = item !== null
        if (item === null) return
        const p = item.mapToItem(root, 0, 0)
        hitRing.x = p.x - 4
        hitRing.y = p.y - 2
        hitRing.width = item.width + 8
        hitRing.height = Math.min(item.height - root.rowGap + 4, root.height)
    }

    // ---- 选区浮动菜单落位 ----
    function _menuX(r) {
        return Math.max(8, Math.min(root.width - selectionMenu.width - 8,
            r.x + r.width / 2 - selectionMenu.width / 2))
    }

    function _menuY(r) {
        return r.y - selectionMenu.height - 8 >= 8
            ? r.y - selectionMenu.height - 8
            : Math.min(root.height - selectionMenu.height - 8, r.y + r.height + 8)
    }

    function _placeSelectionMenu(info) {
        if (info === null || info === undefined) {
            selectionMenu.visible = false
            return
        }
        selectionMenu.x = _menuX(info.rect)
        selectionMenu.y = _menuY(info.rect)
        selectionMenu.visible = true
    }

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    ListView {
        id: list
        anchors {
            fill: parent
            leftMargin: root.contentLeft
            rightMargin: root.contentRight
            topMargin: 16
            // I-402：queue 面板浮在下缘时宿主抬 bottomInset，末行让出面板高度
            bottomMargin: 16 + root.bottomInset
        }
        model: root.conversation !== null ? root.conversation.entries : null
        spacing: 0
        reuseItems: true
        cacheBuffer: 1200
        boundsBehavior: Flickable.StopAtBounds
        clip: true
        activeFocusOnTab: true
        Accessible.role: Accessible.List
        Accessible.name: qsTr("会话转录")

        header: earlierComp
        footer: tailComp

        // ---- 夺权：仅真实用户输入 ----
        WheelHandler {
            blocking: false
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: (ev) => {
                root.follow = false
                // 离散滚动落点若仍在吸底 epsilon 内，跟随权即刻归还
                Qt.callLater(root.recheckFollow)
            }
        }
        onMovementStarted: root.follow = false
        onMovementEnded: root.recheckFollow()
        Keys.onPressed: (event) => {
            if (root._findKey(event) || root._escapeKey(event)) return
            if (event.key === Qt.Key_Escape && selectionCtl.current !== null) {
                selectionCtl.clearSelection()
                event.accepted = true
                return
            }
            root._stealScrollKey(event)
        }

        // 内容生长 → 跟随权在手才贴底（测高补偿不夺权）
        onContentHeightChanged: {
            if (root.follow)
                Qt.callLater(root.stickBottom)
            Qt.callLater(root._updateActive)
        }

        // 滚动位移：已提交选区与菜单作废（chips 固化语义不受影响）
        onContentYChanged: {
            if (!selectionCtl.dragging && selectionCtl.current !== null)
                selectionCtl.clearSelection()
            root._updateActive()
        }

        delegate: DelegateChooser {
            role: "kind"

            // ---- pi.user：UserBubble（streamdown 正文 + image 块缩略行 + 就地看图器）----
            DelegateChoice {
                roleValue: "pi.user"

                Item {
                    id: userGate

                    required property int index
                    required property string entryId
                    required property string text
                    // BND-1: message 是 pi-ai 线上 JSON（content 块数组为动态契约）
                    required property var message

                    readonly property bool hitActive: root.hitCursorRow === userGate.index
                    // 查看器开合位在 ImageViewerState（C++，按 entryId）；行回收重挂按 state 恢复，
                    // 依赖 revision（NOTIFY）：indexFor 是方法调用，无 NOTIFY 不会在开合后重算
                    readonly property int viewerIndex: ImageViewerState.revision >= 0
                        ? ImageViewerState.indexFor(userGate.entryId) : -1
                    readonly property bool viewerOpen: viewerIndex >= 0
                    // 只在用户主动点缩略图时 +1：行重挂不抢焦点
                    property int viewerFocusRequest: 0
                    width: ListView.view ? ListView.view.width : 0
                    height: root.turnStartPad + userBubble.height
                        + (viewerLoader.active ? viewerLoader.height + Theme.space2 : 0)
                        + root.rowGap

                    ListView.onReused: userGate.viewerFocusRequest = 0

                    // image 块 → 缩略图引用（data URL 在 UserBubble 合成）
                    function _imageBlockOf(block) {
                        return { data: String(block.data || ""),
                            mimeType: String(block.mimeType || "") }
                    }

                    function _imageBlocks() {
                        const blocks = root._msgBlocks(userGate.message)
                        const out = []
                        for (let i = 0; blocks !== null && i < blocks.length; i++) {
                            if (String(blocks[i].type || "") === "image")
                                out.push(_imageBlockOf(blocks[i]))
                        }
                        return out
                    }

                    Rectangle {
                        anchors.fill: parent
                        anchors.topMargin: root.turnStartPad
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: userGate.hitActive
                        color: root.hitTint
                    }

                    UserBubble {
                        id: userBubble
                        objectName: "userBubble"
                        y: root.turnStartPad
                        width: userGate.width
                        rowId: userGate.entryId
                        text: userGate.text
                        imageBlocks: userGate._imageBlocks()
                        selectionController: selectionCtl
                        editable: !root.readOnly && root.conversation !== null && !root.conversation.busy
                        onEditRequested: (text) => root.editRequested(userGate.entryId, text)
                        onImageClicked: (index) => {
                            ImageViewerState.open(userGate.entryId, index)
                            userGate.viewerFocusRequest++
                            // qmllint disable missing-property
                            // Loader.item 未实例化时是 undefined 而非 null
                            if (viewerLoader.item !== null && viewerLoader.item !== undefined)
                                viewerLoader.item.focusViewer()
                            // qmllint enable missing-property
                        }
                    }

                    // 就地看图器：缩略图行下方；state 在 C++，Loader 只按 state 激活
                    Loader {
                        id: viewerLoader
                        objectName: "imageViewerHost"
                        active: userGate.viewerOpen
                        y: userBubble.y + userBubble.height + Theme.space2
                        width: userGate.width
                        sourceComponent: root.imageViewerComp
                        // qmllint disable missing-property
                        onLoaded: {
                            item.refs = userBubble.imageRefs
                            item.rowId = userGate.entryId
                            item.index = userGate.viewerIndex
                            item.focusRequest = userGate.viewerFocusRequest
                        }
                        // 焦点归还：收起后回到正看那张缩略图
                        Connections {
                            target: viewerLoader.item
                            function onCloseRequested(idx) {
                                ImageViewerState.close(userGate.entryId)
                                userBubble.focusThumb(idx)
                            }
                        }
                        // qmllint enable missing-property
                    }
                }
            }

            // ---- pi.assistant：content 块按序渲染（thinking 折叠 / text markdown /
            // toolCall ToolCard）+ stopReason 尾注 + 行级动作 ----
            DelegateChoice {
                roleValue: "pi.assistant"

                Item {
                    id: assistantGate

                    required property int index
                    required property string entryId
                    required property string text
                    required property string stopReason
                    // BND-1: message 是 pi-ai 线上 JSON（content 块数组为动态契约）
                    required property var message

                    readonly property bool hitActive: root.hitCursorRow === assistantGate.index
                    readonly property bool errorStop: stopReason === "error"
                    readonly property bool abortedStop: stopReason === "aborted"
                    // required 角色注入前 message 未定义，绑定守卫空串
                    readonly property string errorMessage: message !== undefined
                        && message !== null ? String(message.errorMessage || "") : ""
                    property bool rowHovered: false
                    readonly property real noteY: root.turnStartPad + blocksCol.height + 4
                    readonly property real actionsY: noteText.visible
                        ? noteY + noteText.height + 4 : noteY
                    width: ListView.view ? ListView.view.width : 0
                    height: actionsY + actionsLoader.height + root.rowGap

                    // 行 hover 态（RowActions 显隐注入面；NoButton 不截点击）
                    MouseArea {
                        anchors.fill: parent
                        acceptedButtons: Qt.NoButton
                        hoverEnabled: true
                        onEntered: assistantGate.rowHovered = true
                        onExited: assistantGate.rowHovered = false
                    }

                    // 复用池复位：hover 态 / 思考折叠态 / 输出泳道展开态（评审 D-703 语义）。
                    // Loader.item 未实例化时是 undefined 而非 null，两者都要挡
                    ListView.onReused: {
                        assistantGate.rowHovered = false
                        for (let i = 0; i < blocksCol.children.length; i++) {
                            // qmllint disable missing-property
                            const item = blocksCol.children[i].item
                            if (item !== null && item !== undefined && item.resetForReuse !== undefined)
                                item.resetForReuse()
                            // qmllint enable missing-property
                        }
                    }

                    Rectangle {
                        anchors.fill: parent
                        anchors.topMargin: root.turnStartPad
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: assistantGate.hitActive
                        color: root.hitTint
                    }

                    Column {
                        id: blocksCol
                        x: 0
                        y: root.turnStartPad
                        width: parent.width
                        spacing: 4

                        Repeater {
                            model: assistantGate._contentBlocks()

                            // 块宿主：块面件（含 face 组件）声明在 Loader 体内，
                            // 行/块身份经宿主属性注入（内嵌组件闭包只看得到
                            // 直接外围对象与文件根 id）
                            delegate: Loader {
                                id: blockHost

                                required property var modelData

                                readonly property string blockType: modelData !== undefined
                                    && modelData !== null ? String(modelData.type || "") : ""
                                readonly property string blockText: modelData !== undefined
                                    && modelData !== null ? String(modelData.text || "") : ""
                                readonly property string blockThinking: modelData !== undefined
                                    && modelData !== null ? String(modelData.thinking || "") : ""
                                readonly property string callId: modelData !== undefined
                                    && modelData !== null ? String(modelData.id || "") : ""
                                readonly property string rowId: assistantGate.entryId
                                width: blocksCol.width
                                sourceComponent: blockType === "thinking" ? thoughtComp
                                    : blockType === "toolCall" ? toolComp
                                    : (blockText === "" ? emptyComp : textComp)

                                Component {
                                    id: emptyComp

                                    Item {
                                        width: blockHost.width
                                        height: 0
                                    }
                                }

                                // 思考块：sparkles 头行可折叠；长思考默认收起，
                                // 正文沿竖线缩进（头行 Item 承载 hover/click 面）
                                Component {
                                    id: thoughtComp

                                    Column {
                                        id: thoughtBlock

                                        readonly property bool longThoughts:
                                            blockHost.blockThinking.length > 120
                                        property bool open: !longThoughts
                                        width: blockHost.width
                                        spacing: 4

                                        function resetForReuse() {
                                            thoughtBlock.open = !thoughtBlock.longThoughts
                                        }

                                        Item {
                                            id: thoughtHead
                                            x: 4
                                            width: parent.width - 4
                                            height: 20
                                            opacity: thoughtMouse.pressed ? 0.7 : 1

                                            Item {
                                                width: 16
                                                height: 20

                                                Glyph {
                                                    anchors.centerIn: parent
                                                    name: "sparkles"
                                                    size: 14
                                                    tint: thoughtMouse.containsMouse
                                                        ? Theme.foreground : Theme.mutedForeground
                                                }
                                            }

                                            Text {
                                                x: 20
                                                width: parent.width - 20
                                                anchors.verticalCenter: parent.verticalCenter
                                                text: thoughtBlock.open
                                                    ? qsTr("思考过程") : qsTr("思考")
                                                color: thoughtMouse.containsMouse
                                                    ? Theme.foreground : Theme.mutedForeground
                                                font.family: PianoTokens.sans
                                                font.pixelSize: Theme.uiBase
                                                font.weight: Theme.weightRegular
                                                elide: Text.ElideRight
                                                textFormat: Text.PlainText
                                            }

                                            MouseArea {
                                                id: thoughtMouse
                                                anchors.fill: parent
                                                hoverEnabled: true
                                                cursorShape: Qt.PointingHandCursor
                                                onClicked: thoughtBlock.open = !thoughtBlock.open
                                            }
                                        }

                                        Rectangle {
                                            visible: thoughtBlock.open
                                            x: PianoTokens.thoughtRuleX
                                            width: 1
                                            height: visible ? thoughtBody.height : 0
                                            color: Theme.line
                                        }

                                        Text {
                                            id: thoughtBody
                                            visible: thoughtBlock.open
                                            x: PianoTokens.thoughtIndent
                                            width: parent.width - PianoTokens.thoughtIndent
                                            text: blockHost.blockThinking
                                            color: Theme.mutedForeground
                                            font.family: PianoTokens.sans
                                            font.pixelSize: Theme.uiBase
                                            lineHeightMode: Text.FixedHeight
                                            lineHeight: Theme.uiBase * 1.6
                                            wrapMode: Text.Wrap
                                            textFormat: Text.PlainText
                                        }

                                        Accessible.role: Accessible.Button
                                        Accessible.name: qsTr("思考：%1").arg(blockHost.blockThinking)
                                        Accessible.expanded: thoughtBlock.open
                                        Accessible.onPressAction:
                                            thoughtBlock.open = !thoughtBlock.open
                                    }
                                }

                                // text 块：StreamDocument + StreamHostMarkdown（选区/引用可挂）
                                Component {
                                    id: textComp

                                    Item {
                                        id: textBlock

                                        width: blockHost.width
                                        implicitHeight: mdHost.implicitHeight

                                        StreamDocument {
                                            id: textDoc
                                            breaks: true
                                        }

                                        StreamHostMarkdown {
                                            id: mdHost
                                            width: parent.width
                                            rowId: blockHost.rowId
                                            document: textDoc
                                            selectionController: selectionCtl
                                        }

                                        Component.onCompleted:
                                            textDoc.setMarkdown(blockHost.blockText)
                                    }
                                }

                                // toolCall 块：ToolCard 经 PianoToolCallRef 按 callId 绑模型行
                                Component {
                                    id: toolComp

                                    ToolCard {
                                        width: blockHost.width
                                        callId: blockHost.callId
                                        toolModel: root.conversation !== null
                                            ? root.conversation.toolCalls : null
                                        onSubagentOpenRequested: (cid) =>
                                            root.subagentOpenRequested(cid)
                                    }
                                }
                            }
                        }
                    }

                    // content 块数组（pi-ai 线上 JSON；字符串 content 视为单 text 块；
                    // required 角色注入前 message 未定义，守卫空返回。模型侧
                    // QVariant 列表包装不是 JS Array——slice 拷成真数组交 Repeater）
                    function _contentBlocks() {
                        const msg = assistantGate.message
                        if (msg === undefined || msg === null)
                            return []
                        const content = msg.content
                        if (typeof content === "string")
                            return content === "" ? [] : [{ type: "text", text: content }]
                        return content !== null && content.length !== undefined
                            ? Array.prototype.slice.call(content) : []
                    }

                    // 尾注：error（errorMessage）/ aborted
                    Text {
                        id: noteText
                        objectName: "assistantStopNote"
                        x: 2
                        y: assistantGate.noteY
                        width: parent.width - 2
                        visible: assistantGate.errorStop || assistantGate.abortedStop
                        text: assistantGate.errorStop
                            ? (assistantGate.errorMessage !== ""
                                ? qsTr("生成失败：%1").arg(assistantGate.errorMessage)
                                : qsTr("生成失败"))
                            : qsTr("已停止")
                        color: assistantGate.errorStop ? Theme.destructive : Theme.faint
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiXs
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                    }

                    // 行级动作（RowActions 契约：conversation/entryId/text/isLast +
                    // forkRequested 上抛；isLast = 最后一条 assistant 行）。
                    // 只读子会话整行不激活：fork/继续是改写动作，复制随行让位
                    //（选区/批注仍走正文选层面）
                    Loader {
                        id: actionsLoader
                        objectName: "assistantActionsHost"
                        x: 0
                        y: assistantGate.actionsY
                        width: parent.width
                        active: !root.readOnly
                        sourceComponent: assistantActionsComp
                    }

                    Component {
                        id: assistantActionsComp

                        RowActions {
                            conversation: root.conversation
                            entryId: assistantGate.entryId
                            text: assistantGate.text
                            isLast: assistantGate.index === root.lastAssistantRow
                            hovered: assistantGate.rowHovered
                            onForkRequested: (entryId) => root.forkRequested(entryId)
                            onRenameRequested: root.renameRequested()
                            onRetryRequested: (entryId) => root.retryRequested(entryId)
                            onRewindRequested: (entryId) => root.rewindRequested(entryId)
                        }
                    }
                }
            }

            // ---- pi.tool-result：不自成行（数据并入 ToolCard；孤立结果不渲染）----
            DelegateChoice {
                roleValue: "pi.tool-result"

                Item {
                    width: ListView.view ? ListView.view.width : 0
                    height: 0
                }
            }

            // ---- pi.system：紧凑一行（上下文已更新 · N 个 section）----
            DelegateChoice {
                roleValue: "pi.system"

                Item {
                    id: systemGate

                    required property int index
                    // BND-1: message.sections 是 pi.system 线上 JSON（动态契约）
                    required property var message

                    readonly property int sectionCount: message !== undefined
                        && message !== null && message.sections !== undefined
                        ? Object.keys(message.sections).length : 0
                    width: ListView.view ? ListView.view.width : 0
                    height: root.rowGap + 16

                    Text {
                        x: 2
                        y: root.rowGap
                        text: qsTr("上下文已更新 · %1 个 section").arg(systemGate.sectionCount)
                        color: Theme.faint
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.ui2xs
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                        width: parent.width - 2
                        Accessible.ignored: true
                    }
                }
            }

            // ---- pi.compaction：折叠卡（上下文已压缩 + 摘要）----
            DelegateChoice {
                roleValue: "pi.compaction"

                Item {
                    id: compactionGate

                    required property int index
                    required property string text
                    property bool open: false
                    readonly property bool hitActive: root.hitCursorRow === compactionGate.index
                    width: ListView.view ? ListView.view.width : 0
                    height: root.rowGap + headRow.height
                        + (open ? summaryText.height + 8 : 0)

                    ListView.onReused: compactionGate.open = false

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: compactionGate.hitActive
                        color: root.hitTint
                    }

                    Item {
                        id: headRow
                        x: 4
                        y: root.rowGap
                        width: parent.width - 8
                        height: 20

                        Glyph {
                            name: compactionGate.open ? "caret-down" : "caret-right"
                            size: 11
                            tint: Theme.faint
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            x: 16
                            text: qsTr("上下文已压缩")
                            color: Theme.mutedForeground
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiSm
                            textFormat: Text.PlainText
                            anchors.verticalCenter: parent.verticalCenter
                        }

                        MouseArea {
                            id: compactionMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: compactionGate.open = !compactionGate.open
                        }
                    }

                    Text {
                        id: summaryText
                        x: PianoTokens.thoughtIndent
                        y: root.rowGap + headRow.height + 4
                        width: parent.width - PianoTokens.thoughtIndent
                        visible: compactionGate.open
                        text: compactionGate.text
                        color: Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiBase
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("上下文已压缩")
                    Accessible.expanded: compactionGate.open
                    Accessible.onPressAction: compactionGate.open = !compactionGate.open
                }
            }

            // ---- pi.reset：分隔线「新上下文」（+ handoff 摘要）----
            DelegateChoice {
                roleValue: "pi.reset"

                Item {
                    id: resetGate

                    required property int index
                    required property string text
                    width: ListView.view ? ListView.view.width : 0
                    height: root.rowGap + dividerRow.height
                        + (text !== "" ? handoffText.height + 6 : 0)

                    Row {
                        id: dividerRow
                        x: 0
                        y: root.rowGap
                        width: parent.width
                        height: 14
                        spacing: 8

                        Rectangle {
                            width: parent.width - resetLabel.implicitWidth - parent.spacing
                            height: 1
                            color: Theme.line
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            id: resetLabel
                            text: qsTr("新上下文")
                            color: Theme.faint
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.ui2xs
                            textFormat: Text.PlainText
                            anchors.verticalCenter: parent.verticalCenter
                        }
                    }

                    Text {
                        id: handoffText
                        x: 2
                        y: root.rowGap + dividerRow.height + 4
                        width: parent.width - 2
                        visible: resetGate.text !== ""
                        text: resetGate.text
                        color: Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiXs
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                    }
                }
            }

            // 兜底：未知条目种类不渲染（防御性零高）
            DelegateChoice {
                Item {
                    width: ListView.view ? ListView.view.width : 0
                    height: 0
                }
            }
        }
    }

    // ---- 头部：加载更早的消息（canLoadEarlier 时在场）----
    Component {
        id: earlierComp

        Item {
            id: earlier

            width: list.width
            height: visible ? 36 + root.rowGap : 0
            visible: root.conversation !== null && root.conversation.canLoadEarlier

            Rectangle {
                id: earlierBtn
                objectName: "loadEarlierButton"

                x: (parent.width - width) / 2
                y: 0
                width: earlierLabel.implicitWidth + 32
                height: 30
                radius: Theme.radiusControl
                color: earlierMouse.containsMouse ? Theme.hover : Theme.card
                border.width: 1
                border.color: Theme.line

                Text {
                    id: earlierLabel
                    anchors.centerIn: parent
                    text: qsTr("加载更早的消息")
                    color: earlierMouse.containsMouse ? Theme.foreground : Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiSm
                    textFormat: Text.PlainText
                }

                MouseArea {
                    id: earlierMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.loadEarlier()
                }

                Accessible.role: Accessible.Button
                Accessible.name: qsTr("加载更早的消息")
                Accessible.onPressAction: root.loadEarlier()
            }
        }
    }

    // ---- 尾部：流式尾巴（生成状态 + 流式思考/正文 + 在飞工具卡）----
    Component {
        id: tailComp

        Item {
            id: tail

            width: list.width
            height: visible ? tailCol.height + 12 : 0
            visible: root.conversation !== null
                && (root.conversation.streaming || root.conversation.compacting
                    || root.conversation.busy)

            objectName: "streamTail"

            Column {
                id: tailCol
                x: 0
                y: 0
                width: parent.width
                spacing: 8

                // 状态行：生成中 / 第 N 次尝试 / 正在压缩上下文…
                Text {
                    text: root.conversation !== null && root.conversation.compacting
                        ? qsTr("正在压缩上下文…")
                        : (root.conversation !== null && root.conversation.generationAttempt > 1
                            ? qsTr("生成中 · 第 %1 次尝试").arg(root.conversation.generationAttempt)
                            : qsTr("生成中"))
                    color: Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiXs
                    textFormat: Text.PlainText
                }

                // 流式思考（可折叠；默认收起）
                Column {
                    id: tailThoughts
                    visible: root.conversation !== null && root.conversation.streaming
                        && root.conversation.streamingReasoning !== ""
                    width: parent.width
                    spacing: 4
                    property bool open: false

                    Item {
                        id: tailThoughtHead
                        x: 4
                        width: parent.width - 4
                        height: 20

                        Item {
                            width: 16
                            height: 20

                            Glyph {
                                anchors.centerIn: parent
                                name: "sparkles"
                                size: 14
                                tint: tailThoughtMouse.containsMouse
                                    ? Theme.foreground : Theme.mutedForeground
                            }
                        }

                        Text {
                            x: 20
                            width: parent.width - 20
                            text: root.conversation !== null && root.conversation.streaming
                                ? qsTr("思考中…") : qsTr("思考过程")
                            color: tailThoughtMouse.containsMouse
                                ? Theme.foreground : Theme.mutedForeground
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiBase
                            anchors.verticalCenter: parent.verticalCenter
                            textFormat: Text.PlainText
                        }

                        MouseArea {
                            id: tailThoughtMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: tailThoughts.open = !tailThoughts.open
                        }
                    }

                    Text {
                        visible: tailThoughts.open
                        x: PianoTokens.thoughtIndent
                        width: parent.width - PianoTokens.thoughtIndent
                        text: root.conversation !== null
                            ? root.conversation.streamingReasoning : ""
                        color: Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiBase
                        lineHeightMode: Text.FixedHeight
                        lineHeight: Theme.uiBase * 1.6
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("思考中")
                    Accessible.expanded: tailThoughts.open
                    Accessible.onPressAction: tailThoughts.open = !tailThoughts.open
                }

                // 流式正文（StreamHostMarkdown streaming 模式；streamActive 冻结增量）
                Item {
                    visible: root.conversation !== null && root.conversation.streaming
                        && root.conversation.streamingText !== ""
                    width: parent.width
                    height: visible ? tailMd.implicitHeight : 0

                    StreamDocument {
                        id: tailDoc
                        breaks: true
                    }

                    StreamHostMarkdown {
                        id: tailMd
                        width: parent.width
                        document: tailDoc
                        streaming: true
                    }

                    Component.onCompleted: root._syncStreamText(tailDoc)

                    Connections {
                        target: root.conversation
                        function onStreamingTextChanged() {
                            root._syncStreamText(tailDoc)
                        }
                    }
                    Connections {
                        target: root
                        function onStreamActiveChanged() {
                            root._syncStreamText(tailDoc)
                        }
                    }
                }

                // 本轮在飞工具卡（entryId 空的行 = 流式半成品；提交即同帧换位）
                Repeater {
                    model: root.conversation !== null ? root.conversation.toolCalls : null

                    delegate: Loader {
                        id: liveHost

                        required property string callId
                        required property string entryId
                        readonly property bool live: entryId === ""
                        width: tailCol.width
                        active: live
                        sourceComponent: liveToolComp

                        Component {
                            id: liveToolComp

                            ToolCard {
                                width: liveHost.width
                                callId: liveHost.callId
                                toolModel: root.conversation !== null
                                    ? root.conversation.toolCalls : null
                                onSubagentOpenRequested: (cid) =>
                                    root.subagentOpenRequested(cid)
                            }
                        }
                    }
                }
            }
        }
    }

    // 就地看图器组件：refs / index / focusRequest 由 user delegate 在 Loader.onLoaded
    // 注入（refs = UserBubble.imageRefs 的 data URL 数组）；收起经 Connections 归还焦点
    readonly property Component imageViewerComp: Component {
        ImageViewer {}
    }

    // 回到底部圆钮：pi-app 底缘居中，离底 > 48px 且跟随权不在手才浮现
    Rectangle {
        id: backToBottom
        objectName: "backToBottom"

        anchors {
            horizontalCenter: parent.horizontalCenter
            bottom: parent.bottom
            bottomMargin: 12
        }
        width: 28
        height: 28
        radius: 14
        visible: !root.follow && (list.contentHeight - list.contentY - list.height > 48)
        color: bottomMouse.containsMouse ? Theme.hover : Theme.popover
        opacity: bottomMouse.pressed ? 0.7 : 1
        border.width: 1
        border.color: Theme.line

        Glyph {
            anchors.centerIn: parent
            name: "arrow-down"
            size: 14
            tint: Theme.mutedForeground
        }
        MouseArea {
            id: bottomMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: {
                root.follow = true
                root.stickBottom()
            }
        }
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("回到底部")
    }

    // 左侧 user message rail：一人一枚刻度，悬停两段摘要，点击跳转，scroll-spy 高亮。
    UserMessageRail {
        x: 12
        y: 0
        width: 24
        height: root.height
        items: root.railItems
        activeIndex: root.activeIndex
        onJumpRequested: (rowIndex) => root.jumpToRow(rowIndex)
    }

    // 当前命中环：FindBar 虚拟定位跳转后的外圈高亮（行内铺底染色由各 delegate
    // 消费 hitCursorRow 完成——环不追踪滚动，行内染色随行原位移动）。
    // PRF-1 余量注记：透明底 + 2px 描边的可见圆环，Item 无 border 能力，
    // Rectangle 是承重件（且 hidden 态不建几何节点），不按 PRF-1 改 Item。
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
        anchors {
            top: parent.top
            topMargin: Theme.space4
            right: parent.right
            rightMargin: Theme.space4
        }
        visible: root.findOpen
        z: 20
        // query 以 FindBar 输入框实时值为准（signal 形参在 text 变更通知内
        // 读到滞后旧值——实测 readonly query 绑定此刻尚未重估），计数/跳转
        // 语义不变
        onSearchRequested: (_q) => root.runFind(findBar.inputText)
        onNextRequested: root.findNext()
        onPreviousRequested: root.findPrevious()
        onClosed: root.closeFind()
    }

    // 选区浮动动作菜单：贴选区包围盒（controller coordinateRoot = 本视图根）。
    // 提交时落位，拖拽/取消即隐匿。拷贝与 ⌘C 同路：selectionCtl.copyCurrent()
    // 直写系统剪贴板。只读（子会话只读页签）没有可落的 QuoteComposer：
    // 「引用并批注」不出场，菜单只剩拷贝。
    SelectionMenu {
        id: selectionMenu
        objectName: "selectionMenu" // qmltest 探针
        info: null
        visible: false
        commentEnabled: !root.readOnly
        onCommentRequested: {
            if (selectionCtl.current !== null)
                root.quoteRequested(selectionCtl.current)
        }
        onCopyRequested: selectionCtl.copyCurrent()
    }

    // 选区拷贝快捷键（Piano 二期 #7）：存在已提交选区时响应 ⌘C/X 平台键；
    // 焦点在可编辑文本（Composer 编辑器 / 只读 TextEdit 键盘选区 / CodeCard
    // 等自带选区面）时让位其原生拷贝——不抢自家编辑器的 ⌘C。
    // Composer 的焦点持有者是 QuickMirror EditorView（C++ QQuickItem，既非
    // TextInput 也非 TextEdit），按类型认不出；其包装面 EditorInput 根声明
    // editableTextSurface 标记，这里沿焦点件父链认标记（不 import 编辑器模块，
    // 新的可编辑面只需声明同一标记）。
    readonly property bool focusInEditable: {
        const focused = Window.window !== null ? Window.window.activeFocusItem : null
        if (focused === null) return false
        if (focused instanceof TextInput || focused instanceof TextEdit) return true
        // qmllint disable missing-property
        let item = focused
        while (item !== null) {
            if (item.editableTextSurface === true) return true
            item = item.parent
        }
        // qmllint enable missing-property
        return false
    }

    Shortcut {
        objectName: "transcriptCopyShortcut" // qmltest 探针
        // sequences（复数）：StandardKey.Copy 在平台上有多个绑定（macOS 的 ⌘C 之外
        // 还有 Ctrl+C 等），sequence 只吃第一个并打 QML Shortcut 警告
        sequences: [StandardKey.Copy]
        enabled: !root.focusInEditable && selectionCtl.current !== null
        onActivated: selectionCtl.copyCurrent()
    }

    // 控制器三信号接线：拖拽续选保持隐匿、提交落位、取消作废——滚动清选仍由
    // contentY 面直调 clearSelection（那是视图移动事件源，不经控制器信号）
    Connections {
        target: selectionCtl

        function onSelectionUpdated() {
            selectionMenu.visible = false
        }
        function onSelectionCommitted(info) {
            selectionMenu.info = info
            root._placeSelectionMenu(info)
        }
        function onSelectionCanceled() {
            selectionMenu.info = null
            selectionMenu.visible = false
        }
    }
}
