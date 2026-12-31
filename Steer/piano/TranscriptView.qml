pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import Steer

// The viewport owns geometry. No history scan, footer handoff or scroll timer.
Item {
    id: root

    // ---- 会话端点（sheet 注入）----
    property PianoConversation conversation: null
    // shown && window active；false 冻结流式 markdown 增量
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
    // 宿主窗口（Window.window 绑定可直接被 Connections 监听；失焦收起选区浮条用）
    property QtObject hostWindow: Window.window

    // 批注作用域（PianoSheet 注入 QuoteComposer）：正文标记 / 编辑卡共用
    property QuoteComposer annotationSource: null
    // 正文标记几何重算刻度（布局/挂载变化触发；标记画在内容坐标随滚动走）
    property int marksTick: 0
    // 批注编辑卡状态（新增/编辑共用；锚点坐标在 coordinateRoot = 本视图根）
    property bool editorVisible: false
    property string editorMode: "add"
    property string editorEditId: ""
    property string editorQuoteText: ""
    property list<var> editorAnchors: []
    property string editorInitialComment: ""
    property string editorErrorText: ""
    property string editorSpansJson: ""
    property int editorNumber: 1
    property string editorVariant: "pending"
    property real editorAnchorCenter: 0
    property real editorAnchorTop: 0
    property real editorAnchorBottom: 0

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

    property PianoPresentation presentation: PianoPresentation {}
    readonly property PianoTimeline timeline: conversation ? conversation.timeline : null
    Binding {
        target: root.timeline
        property: "foldWork"
        value: root.presentation.foldWork
        when: root.timeline !== null
        restoreMode: Binding.RestoreNone
    }
    readonly property list<var> railItems: timeline ? timeline.navigation : []
    property int activeIndex: -1
    readonly property real rowGap: 8
    readonly property real turnStartPad: 12
    readonly property real sideInset: Math.max(width < 600 ? 12 : 24, (width - presentation.columnWidth) / 2)
    readonly property real contentLeft: sideInset + (railItems.length ? 12 : 0)
    readonly property real contentRight: sideInset

    // ---- 会话内查找（条目扫描 + 虚拟定位跳转）----
    // BND-1 豁免：命中表 {row, seq} 对象数组（runFind 产物）
    property var _hits: []
    property int _hitCursor: -1
    // 当前命中条目行（行内染色消费：delegate index === hitCursorRow）
    readonly property int hitCursorRow: _hitCursor >= 0 && _hitCursor < _hits.length
        ? _hits[_hitCursor].row : -1
    // 命中行内染色面（warn 同色低透明度铺底，与命中环同语义）
    readonly property color hitTint: Qt.alpha(Theme.warn, 0.12)
    // 选区控制器（本视图自持：listView + coordinateRoot 都在此装配；
    // 批注经 QuoteComposer 作用域与锚定编辑卡落地）
    SelectionController {
        id: selectionCtl
        listView: list
        coordinateRoot: root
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

    PianoViewport {
        id: viewport
        source: root.timeline
        onAlign: top => list.alignTo(top)
        onCountChanged: {
            root._bumpMarks()
            Qt.callLater(root.prefetch)
        }
    }

    function nearBottom(): bool { return list.contentY >= list.maximumY - 1 }
    // 历史只做后台分块懒加载，不设用户可见分页门槛；每页落地后继续取下一页，
    // 视口只挂载当前范围，滚动不再等待页边界。
    function prefetch() {
        if (streamActive && conversation && conversation.canLoadEarlier)
            conversation.loadEarlier()
    }
    function scrollTop() { list.seek(0, false) }
    function scrollToBottom() { list.seek(list.maximumY, true) }
    function jumpToRow(i: int) {
        if (!timeline) return
        root.follow = false
        timeline.reveal(i)
        list.seek(viewport.position(i), false)
    }
    function updateActive() {
        const top = viewport.rowAt(list.contentY + 0.5)
        let lo = 0, hi = railItems.length
        while (lo < hi) {
            const mid = (lo + hi) >> 1
            if (railItems[mid].rowIndex <= top) lo = mid + 1
            else hi = mid
        }
        activeIndex = lo - 1
    }

    onAnnotationSourceChanged: root._bumpMarks()
    onWidthChanged: {
        root._bumpMarks()
        root._followEditorAnchor()
    }
    onHeightChanged: {
        root._bumpMarks()
        root._followEditorAnchor()
    }
    onFollowChanged: {
        if (timeline) timeline.reading = !follow
        list.forceLayout()
    }

    Timer {
        id: marksBump
        interval: 80
        repeat: false
        onTriggered: {
            root.marksTick += 1
            root._followEditorAnchor()
        }
    }
    onStreamActiveChanged: if (streamActive) { list.forceLayout(); root.prefetch() }
    onTimelineChanged: {
        follow = !timeline || !timeline.reading
        Qt.callLater(list.forceLayout)
    }
    onRailItemsChanged: Qt.callLater(root.updateActive)
    Connections {
        target: root.conversation
        function onCanLoadEarlierChanged() { Qt.callLater(root.prefetch) }
    }
    Connections {
        target: root.timeline
        function onMemoryCleared() { root.follow = true; list.forceLayout() }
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
        const seqs = timeline ? timeline.search(String(q)) : []
        _hits = seqs
        findBar.total = seqs.length
        findBar.current = 0
        _hitCursor = seqs.length > 0 ? 0 : -1
        if (seqs.length > 0) _gotoHit(0)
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

    // 选区浮条失焦收起：只隐匿菜单、保留选区（⌘C 与滚动/点击清选语义不变）
    function _dismissSelectionMenu() {
        selectionMenu.info = null
        selectionMenu.visible = false
    }

    function _bumpMarks() {
        if (!marksBump.running) marksBump.start()
    }

    function _resetEditor() {
        root.editorVisible = false
        root.editorMode = "add"
        root.editorEditId = ""
        root.editorQuoteText = ""
        root.editorAnchors = []
        root.editorInitialComment = ""
        root.editorErrorText = ""
        root.editorSpansJson = ""
    }

    function _editorAnchorFallback() {
        root.editorAnchorCenter = root.width / 2
        root.editorAnchorTop = root.height - 24
        root.editorAnchorBottom = root.height - 24
    }

    function _applyEditorAnchor(center, top, bottom) {
        root.editorAnchorCenter = Number(center)
        root.editorAnchorTop = Number(top)
        root.editorAnchorBottom = Number(bottom)
    }

    function _editorAnchorFromRect(rect) {
        if (!rect) { root._editorAnchorFallback(); return }
        root._applyEditorAnchor(Number(rect.x) + Number(rect.width) / 2,
            Number(rect.y), Number(rect.y) + Number(rect.height))
    }

    function _editorAnchorFromMark(spansJson) {
        const point = selectionCtl.markAnchor(spansJson)
        if (!point || point.center === undefined) { root._editorAnchorFallback(); return }
        root._applyEditorAnchor(point.center, point.top, point.bottom)
    }

    function _editorAnchorFromAnchors(anchors, rect) {
        const bounds = selectionCtl.selectionBounds(anchors ? anchors : [])
        if (!bounds || bounds.center === undefined) { root._editorAnchorFromRect(rect); return }
        root._applyEditorAnchor(bounds.center, bounds.top, bounds.bottom)
    }

    function _editorBoundsFromAnchors() {
        if (root.editorAnchors.length === 0) return null
        const b = selectionCtl.selectionBounds(root.editorAnchors)
        return b && b.center !== undefined ? b : null
    }

    function _editorBoundsFromSpans() {
        if (root.editorSpansJson === "") return null
        const p = selectionCtl.markAnchor(root.editorSpansJson)
        return p && p.center !== undefined ? p : null
    }

    function _editorBounds() {
        const a = root._editorBoundsFromAnchors()
        return a !== null ? a : root._editorBoundsFromSpans()
    }

    function _followEditorAnchor() {
        if (!root.editorVisible) return
        const bounds = root._editorBounds()
        if (bounds === null) return
        root._applyEditorAnchor(bounds.center, bounds.top, bounds.bottom)
    }

    function _hostWindowActive() {
        return Window.window !== null && Window.window.active
    }

    function _hostWindowFocusItem() {
        return Window.window !== null ? Window.window.activeFocusItem : null
    }

    function _focusInsideEditor(item) {
        let cursor = item
        while (cursor !== null && cursor !== undefined) {
            if (cursor === annotationEditor) return true
            cursor = cursor.parent
        }
        return false
    }

    function _prepareAdd(info) {
        root._resetEditor()
        root.editorNumber = Number(root.annotationSource.count) + 1 // 重复段已分流到编辑卡
        root.editorVariant = "pending"
        root.editorQuoteText = String(info.text || "")
        root.editorAnchors = info.anchors ? info.anchors : []
        root._editorAnchorFromAnchors(info.anchors, info.rect)
    }

    function _startAddEditor(info) {
        root._prepareAdd(info)
        root.editorVisible = true
    }

    function openAddEditor(info) {
        if (!root._canOpenAdd(info)) return
        root._dismissSelectionMenu()
        selectionCtl.clearSelection()
        const dup = root.annotationSource.findDuplicate(info)
        if (dup && dup.found) root.openEditEditor(String(dup.id))
        else root._startAddEditor(info)
    }

    function _canOpenAdd(info) {
        return root.annotationSource !== null && info !== null && info !== undefined
    }

    function _prepareEdit(row, id) {
        root._resetEditor()
        root.editorMode = "edit"; root.editorEditId = id
        root.editorNumber = root.annotationSource.indexOf(id) + 1
        root.editorQuoteText = String(row.quoteText || "")
        root.editorInitialComment = String(row.comment || "")
        root.editorVariant = String(row.comment || "").trim() !== "" ? "comment" : "quote"
        root.editorSpansJson = String(row.spansJson || "[]")
        root._editorAnchorFromMark(root.editorSpansJson)
    }

    function openEditEditor(id) {
        if (root.annotationSource === null) return
        const row = root.annotationSource.rowById(id)
        if (row === null || row === undefined) return
        root._dismissSelectionMenu()
        selectionCtl.clearSelection()
        root._prepareEdit(row, id)
        root.editorVisible = true
    }

    function _saveEdit(text) {
        root.annotationSource.updateComment(root.editorEditId, text)
        root.closeEditor()
    }

    function _saveAdd(text) {
        const info = { text: root.editorQuoteText, anchors: root.editorAnchors }
        const res = root.annotationSource.addQuoteWithComment(info, text)
        if (!res.ok) { root.editorErrorText = root._limitMessage(String(res.reason || "")); return }
        root.closeEditor()
    }

    function saveEditor(text) {
        if (root.annotationSource === null) { root.closeEditor(); return }
        if (root.editorMode === "edit") { root._saveEdit(text); return }
        root._saveAdd(text)
    }

    function _limitMessage(reason) {
        if (reason === "single") return qsTr("选区过长：单条不超过 8000 字符")
        if (reason === "count") return qsTr("批注已满（最多 8 条），先移除一条再试")
        return qsTr("批注原文总长已满，先移除一条再试")
    }

    function closeEditor() {
        root.editorVisible = false
        root.editorErrorText = ""
    }

    function cancelEditor() {
        root.closeEditor()
    }

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    component TimelineRow: Item {
        required property int sourceRow
        required property real rowY
        required property string stableKey
        y: rowY
        width: list.width
        property bool ready: false
        function report() {
            if (ready) viewport.measure(sourceRow, stableKey, height)
        }
        Component.onCompleted: { ready = true; report() }
        onHeightChanged: report()
        onSourceRowChanged: report()
    }

    Flickable {
        id: list
        anchors.fill: parent
        anchors.leftMargin: root.contentLeft
        anchors.rightMargin: root.contentRight
        anchors.topMargin: 10
        anchors.bottomMargin: 8 + root.bottomInset
        contentHeight: viewport.extent
        contentWidth: width
        readonly property real maximumY: Math.max(0, contentHeight - height)
        readonly property int count: viewport.count
        readonly property int mountedCount: rows.count
        property bool aligning: false
        property bool upward: false
        maximumFlickVelocity: 240000
        boundsBehavior: Flickable.StopAtBounds
        flickableDirection: Flickable.VerticalFlick
        clip: true
        activeFocusOnTab: true
        onActiveFocusChanged: {
            if (!activeFocus && selectionCtl.current !== null)
                root._dismissSelectionMenu()
        }
        Accessible.role: Accessible.List
        Accessible.name: qsTr("会话转录")

        function itemAtIndex(row: int): Item {
            const i = viewport.localRow(row)
            return i < 0 ? null : rows.itemAt(i)
        }
        function forceLayout() {
            if (!aligning) viewport.view(contentY, height, root.follow)
        }
        function alignTo(top: real) {
            if (Math.abs(contentY - top) <= 0.01) return
            aligning = true
            contentY = top
            aligning = false
            root.updateActive()
        }
        function seek(top: real, pinned: bool) {
            wheelTravel = 0
            cancelFlick()
            root.follow = pinned
            alignTo(Math.max(0, Math.min(maximumY, top)))
            forceLayout()
            root.prefetch()
        }
        function scrollKey(key: int): bool {
            if (key === Qt.Key_Home) { root.scrollTop(); return true }
            if (key === Qt.Key_End) { root.scrollToBottom(); return true }
            const delta = key === Qt.Key_Up ? -32 : key === Qt.Key_Down ? 32
                : key === Qt.Key_PageUp ? -height * 0.9 : key === Qt.Key_PageDown ? height * 0.9 : 0
            if (delta === 0) return false
            seek(contentY + delta, delta > 0 && contentY + delta >= maximumY)
            return true
        }
        Keys.onPressed: event => {
            if (root._findKey(event) || root._escapeKey(event)) return
            if (event.key === Qt.Key_Escape && selectionCtl.current !== null) {
                selectionCtl.clearSelection()
                event.accepted = true
            } else event.accepted = list.scrollKey(event.key)
        }
        // Preserve every notch, including high-resolution deltas. A free-spinning
        // wheel can deliver many packets per frame; mount only the final range.
        property real wheelTravel: 0
        FrameAnimation {
            running: list.wheelTravel !== 0
            onTriggered: {
                const target = list.contentY + list.wheelTravel
                list.seek(target, list.wheelTravel > 0 && target >= list.maximumY - 1)
            }
        }
        WheelHandler {
            target: null
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: ev => {
                const dy = ev.pixelDelta.y || ev.angleDelta.y * 0.6
                if (dy === 0) { ev.accepted = false; return }
                list.upward = dy > 0
                if (list.upward && list.maximumY > 0) root.follow = false
                else if (!list.upward && root.nearBottom()) root.follow = true
                list.wheelTravel -= dy
                ev.accepted = true
            }
        }
        onDraggingChanged: if (dragging) root.follow = false
        onMovementStarted: if (maximumY > 0 && (dragging || flicking)) root.follow = false
        onMovementEnded: if (root.nearBottom() && wheelTravel === 0) root.follow = true
        onHeightChanged: {
            forceLayout()
            root._followEditorAnchor()
        }
        onContentHeightChanged: {
            root._bumpMarks()
            root._followEditorAnchor()
        }
        onWidthChanged: {
            root._bumpMarks()
            root._followEditorAnchor()
        }
        onContentYChanged: {
            root._followEditorAnchor()
            if (aligning) return
            if (!root.follow && !upward && moving && root.nearBottom()) root.follow = true
            forceLayout()
            root.updateActive()
            if (!selectionCtl.dragging && selectionCtl.current !== null) selectionCtl.clearSelection()
        }
        Component.onCompleted: {
            forceLayout()
            root.prefetch()
        }

        Repeater {
            id: rows
            model: viewport
            delegate: DelegateChooser {
                role: "kind"
            DelegateChoice {
                roleValue: "pi.user"

                TimelineRow {
                    id: userGate
                    required property string entryId
                    required property string text
                    // BND-1: message 是 pi-ai 线上 JSON（content 块数组为动态契约）
                    required property var message

                    readonly property bool hitActive: root.hitCursorRow === userGate.sourceRow
                    // 查看器开合位在 ImageViewerState（C++，按 entryId）；行回收重挂按 state 恢复，
                    // 依赖 revision（NOTIFY）：indexFor 是方法调用，无 NOTIFY 不会在开合后重算
                    readonly property int viewerIndex: ImageViewerState.revision >= 0
                        ? ImageViewerState.indexFor(userGate.entryId) : -1
                    readonly property bool viewerOpen: viewerIndex >= 0
                    // 只在用户主动点缩略图时 +1：行重挂不抢焦点
                    property int viewerFocusRequest: 0
                    height: root.turnStartPad + userBubble.height
                        + (viewerLoader.active ? viewerLoader.height + Theme.space2 : 0)
                        + root.rowGap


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

                TimelineRow {
                    id: assistantGate
                    required property string entryId
                    required property string text
                    required property string stopReason
                    required property list<var> blocks
                    required property string errorMessage
                    required property bool live
                    required property bool turnEnd
                    required property bool lastAnswer
                    required property bool workHeader
                    required property int workSeconds
                    required property bool folded
                    required property int foldMode
                    required property string turnKey
                    readonly property bool errorStop: stopReason === "error"
                    readonly property bool abortedStop: stopReason === "aborted"
                    readonly property real noteY: body.height
                    readonly property real actionsY: noteText.visible ? noteY + noteText.height + 4 : noteY
                    height: actionsY + (actionsLoader.active ? actionsLoader.height : 0)

                    Rectangle {
                        z: -1
                        anchors.fill: parent
                        color: root.hitTint
                        visible: root.hitCursorRow === assistantGate.sourceRow
                    }
                    Column {
                        id: body
                        width: parent.width
                        Text {
                            objectName: "workHeader"
                            visible: assistantGate.workHeader
                            text: (assistantGate.folded ? "+ " : "− ") + (assistantGate.workSeconds >= 0
                                ? qsTr("已工作 %1 秒").arg(assistantGate.workSeconds) : qsTr("已工作"))
                            font.family: PianoTokens.mono
                            font.pixelSize: Theme.uiLg
                            color: workHover.hovered ? Theme.foreground : Theme.mutedForeground
                            height: 28
                            width: parent.width
                            verticalAlignment: Text.AlignVCenter
                            activeFocusOnTab: true
                            function toggle() {
                                root.follow = false
                                root.timeline.toggle(assistantGate.sourceRow)
                            }
                            Keys.onReturnPressed: toggle()
                            Keys.onSpacePressed: toggle()
                            HoverHandler { id: workHover; cursorShape: Qt.PointingHandCursor }
                            TapHandler { onTapped: parent.toggle() }
                            Accessible.role: Accessible.Button
                            Accessible.name: text
                            Accessible.expanded: !assistantGate.folded
                            Accessible.onPressAction: toggle()
                        }
                        PianoMessageBlocks {
                            width: parent.width
                            viewportTop: list.contentY - assistantGate.y - y
                            viewportHeight: Math.max(1, list.height)
                            onCompensate: delta => {
                                if (!root.follow) viewport.view(list.contentY + delta, list.height, false)
                            }
                            blocks: assistantGate.blocks
                            messageKey: assistantGate.stableKey
                            entryId: assistantGate.entryId
                            turn: assistantGate.turnKey
                            live: assistantGate.live
                            foldMode: assistantGate.foldMode
                            presenting: root.streamActive
                            conversation: root.conversation
                            presentation: root.presentation
                            controller: selectionCtl
                            onOpenAgent: cid => root.subagentOpenRequested(cid)
                            onInspect: root.follow = false
                        }
                    }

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
                        font.pixelSize: Theme.uiLg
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
                        active: !root.readOnly && assistantGate.turnEnd
                        sourceComponent: assistantActionsComp
                    }

                    Component {
                        id: assistantActionsComp

                        RowActions {
                            conversation: root.conversation
                            entryId: assistantGate.entryId
                            text: assistantGate.text
                            isLast: assistantGate.lastAnswer
                            hovered: true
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
                roleValue: "pi.system"

                TimelineRow {
                    id: systemGate
                    // BND-1: message.sections 是 pi.system 线上 JSON（动态契约）
                    required property var message

                    readonly property int sectionCount: message !== undefined
                        && message !== null && message.sections !== undefined
                        ? Object.keys(message.sections).length : 0
                    height: root.rowGap + 20

                    Text {
                        x: 2
                        y: root.rowGap
                        text: qsTr("上下文已更新 · %1 个 section").arg(systemGate.sectionCount)
                        color: Theme.mutedForeground
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiLg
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

                TimelineRow {
                    id: compactionGate
                    required property string text
                    property bool open: false
                    readonly property bool hitActive: root.hitCursorRow === compactionGate.sourceRow
                    height: root.rowGap + headRow.height
                        + (open ? summaryText.height + 8 : 0)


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
                        height: 22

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
                            font.family: PianoTokens.mono
                            font.pixelSize: Theme.uiLg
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
                        font.pixelSize: Theme.uiLg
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

                TimelineRow {
                    id: resetGate
                    required property string text
                    height: root.rowGap + dividerRow.height
                        + (text !== "" ? handoffText.height + 6 : 0)

                    Row {
                        id: dividerRow
                        x: 0
                        y: root.rowGap
                        width: parent.width
                        height: 20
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
                            color: Theme.mutedForeground
                            font.family: PianoTokens.mono
                            font.pixelSize: Theme.uiLg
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
                        font.pixelSize: Theme.uiLg
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                    }
                }
            }

            DelegateChoice { TimelineRow { height: 0 } }
            }
        }

        Item {
            id: annotationMarksLayer
            objectName: "annotationMarksLayer"
            x: 0
            y: 0
            width: list.contentWidth
            height: list.contentHeight
            z: 100

            Repeater {
                model: root.annotationSource !== null ? root.annotationSource.markItems : []

                delegate: AnnotationMark {
                    required property var modelData

                    objectName: modelData.sent
                        ? "annotationMarkSent_" + String(modelData.id)
                        : "annotationMark_" + String(modelData.id)
                    controller: selectionCtl
                    markId: modelData.sent ? "sent:" + String(modelData.id) : String(modelData.id)
                    spansJson: String(modelData.spansJson || "[]")
                    number: Number(modelData.number)
                    variant: String(modelData.variant || "quote")
                    sent: Boolean(modelData.sent)
                    quoteText: String(modelData.quoteText || "")
                    comment: String(modelData.comment || "")
                    revision: root.marksTick
                    highlighted: !modelData.sent && root.annotationSource !== null
                        && root.annotationSource.hoveredId === String(modelData.id)
                    onHoverEntered: if (root.annotationSource !== null)
                        root.annotationSource.setHovered(String(modelData.id))
                    onHoverExited: if (root.annotationSource !== null
                        && root.annotationSource.hoveredId === String(modelData.id))
                        root.annotationSource.setHovered("")
                    onActivated: root.openEditEditor(String(modelData.id))
                }
            }
        }
    }

    // 就地看图器组件：refs / index / focusRequest 由 user delegate 在 Loader.onLoaded
    // 注入（refs = UserBubble.imageRefs 的 data URL 数组）；收起经 Connections 归还焦点
    readonly property Component imageViewerComp: Component {
        ImageViewer {}
    }

    Text {
        id: backToBottom
        objectName: "backToBottom"
        anchors.right: list.right
        anchors.bottom: list.bottom
        text: qsTr("回到最新 ↓")
        font.family: PianoTokens.mono
        font.pixelSize: Theme.uiLg
        color: bottomMouse.containsMouse ? Theme.primary : Theme.mutedForeground
        visible: !root.follow && !root.nearBottom()
        padding: 5
        activeFocusOnTab: true
        Keys.onReturnPressed: root.scrollToBottom()
        Rectangle { z: -1; anchors.fill: parent; color: Theme.background }
        MouseArea {
            id: bottomMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.scrollToBottom()
        }
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("回到底部")
        Accessible.onPressAction: root.scrollToBottom()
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
            && (selectionMenu.info === null
                || (selectionMenu.info.sameOwner !== false
                    && String(selectionMenu.info.text || "").length <= 8000))
        warningText: selectionMenu.info !== null
            && String(selectionMenu.info.text || "").length > 8000
            ? qsTr("选区过长：单条不超过 8000 字符") : ""
        onCommentRequested: {
            const info = selectionCtl.current
            if (info === null || info === undefined || info.sameOwner === false) return
            if (String(info.text || "").length > 8000) return
            root.openAddEditor(info)
        }
        onCopyRequested: {
            selectionCtl.copyCurrent()
            selectionMenu.flashCopied()
        }
    }

    // 批注编辑卡（新增/编辑共用）：转录内点卡外取消；卡面自身吞点击（见卡片
    // AnnotationEditorCard），sheet 级外点由 PianoSheet overlay 收口
    Item {
        id: annotationEditorCatcher
        anchors.fill: parent
        visible: root.editorVisible
        z: 54
        TapHandler { onTapped: root.cancelEditor() }
    }

    AnnotationEditorCard {
        id: annotationEditor
        objectName: "annotationEditorCard"
        visible: root.editorVisible
        z: 55
        mode: root.editorMode
        number: root.editorNumber
        variant: root.editorVariant
        quoteText: root.editorQuoteText
        initialComment: root.editorInitialComment
        errorText: root.editorErrorText
        anchorCenter: root.editorAnchorCenter
        anchorTop: root.editorAnchorTop
        anchorBottom: root.editorAnchorBottom
        onSaveRequested: (comment) => root.saveEditor(comment)
        onCancelRequested: root.cancelEditor()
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
            if (selectionCtl.selectedItems.length > 0) root.follow = false
            selectionMenu.visible = false
        }
        function onBlocksChanged() {
            root._bumpMarks()
        }
        function onRegisteredCountChanged() {
            root._bumpMarks()
        }
        function onGeometryChanged() {
            root._bumpMarks()
        }
        function onSelectionCommitted(info) {
            // 选区提交后转录接管焦点：焦点转到 Composer / 其他面板或窗口失焦
            // 时选区浮条随失焦收起
            if (!list.activeFocus)
                list.forceActiveFocus(Qt.MouseFocusReason)
            selectionMenu.info = info
            root._placeSelectionMenu(info)
        }
        function onSelectionCanceled() {
            selectionMenu.info = null
            selectionMenu.visible = false
        }
    }

    // 窗口失焦 / 焦点移出转录：收起选区浮条（不主动清选，保留键盘拷贝与选区高亮）
    Connections {
        target: root.hostWindow

        function onActiveChanged() {
            if (!root._hostWindowActive()) root._dismissSelectionMenu()
        }
        function onActiveFocusItemChanged() {
            const focused = root._hostWindowFocusItem()
            if (selectionMenu.visible && focused !== list) root._dismissSelectionMenu()
            if (root.editorVisible && focused !== null && !root._focusInsideEditor(focused))
                root.cancelEditor()
        }
    }
}
