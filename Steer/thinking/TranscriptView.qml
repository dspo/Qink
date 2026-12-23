pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 转录视图：C++ TranscriptRowModel + DelegateChooser 分派 + 复用池 +
// 滚动权状态机。行状态（开合、文本）全部存行模型，delegate 无自由可变状态——
// 复用池回收/重挂安全。
//
// 滚动权：48px 吸底 epsilon；仅真实用户输入（滚轮/拖拽/键盘）夺权，
// 程序化贴底与测高补偿不夺权；离底超 48px 浮「回到底部」圆钮，点击归还跟随权。
Item {
    id: root

    // 行模型（C++ TranscriptRowModel，保留 ListModel get/setProperty/count 消费面）
    property TranscriptRowModel rowsModel: TranscriptRowModel {}
    TranscriptViewportModel {
        id: viewport
        rowsModel: root.rowsModel
    }
    readonly property alias viewportModel: viewport
    readonly property int rowCount: rowsModel.count

    // 跟随权在手：内容生长时程序化贴底（不夺权）
    property bool follow: true

    // ---- 注释面（P2，跨泳道契约消费）----
    // SelectionController 实例由 ThinkingSheet 注入（QtObject，sheet 级装配）。
    // 块组件的 selectionController 属性由 R2 泳道交付——这里守卫式
    // 注入（属性未落地时 no-op，落地即激活）， TranscriptView 自身只消费
    // 控制器的 current/dragging 面驱动菜单与清选。
    // BND-1 豁免：注入的 QtObject 控制器（跨泳道契约面，静态类型不可知）
    property var annotationController: null
    // ---- 行级动作槽位（wave3 冻结契约）----
    // I 泳道 RowActions.qml 经 ThinkingSheet 注入（用户行 pencil/retry 等动作面）。
    // null = 本分支无该文件（守卫：delegate 内 Loader 不实例化，零报错）；文件落地
    // 后 ThinkingSheet 注入即激活，行 delegate 不感知具体动作集。
    property Component rowActionsComp: null
    // ---- 会话端点（sheet 注入）----
    // ToolCard 审批决策 / LoginCard 登录动作投回本 sheet 的会话；null（台架独跑）时
    // 这些动作只发信号不落后端。
    property ThinkingSession session: null

    // ---- 左侧 user message rail 快照（C++ 行模型归约：user 行 + 其后首条
    // assistant 文本 + streaming 标志）----
    // BND-1 豁免：railItems 是 C++ 归约出的 JSON 快照数组（对象形状见
    // TranscriptRowModel::railItems），QML 类型化属性无法表达元素形状
    property var railItems: []
    property int activeIndex: -1
    readonly property bool railEnabled: railItems.length > 0

    // ---- 行间呼吸空隙（pi-app v2：行间 8、轮间 16 = rowGap + turnStartPad）----
    // spacing 0、空隙折进各 delegate 根高，turnHeader 行高 0 不产生幽灵空白。
    readonly property real rowGap: 8
    readonly property real turnStartPad: 8
    // 内容列：最宽 944 居中，两侧 padding 16/24/32；rail 启用时左侧多让 12px。
    readonly property real basePad: width >= 672 ? 32 : width >= 512 ? 24 : 16
    readonly property real columnWidth: Math.min(width, 944)
    readonly property real sideInset: Math.max(0, (width - columnWidth) / 2)
    readonly property real contentLeft: sideInset + basePad + (railEnabled ? 12 : 0)
    readonly property real contentRight: sideInset + basePad
    // 底部内容补偿（I-402）：queue 面板浮在转录下缘时宿主抬此值，末行不被
    // 面板盖住（ListView 以 bottomMargin 吃掉）
    property real bottomInset: 0

    // ---- 会话内查找（模型侧索引 + 高亮 role + 虚拟定位跳转）----
    property bool findOpen: false
    // BND-1 豁免：命中表 {row, seq} 对象数组（runFind 产物）
    property var _hits: []
    property int _hitCursor: -1
    // 当前命中游标（delegate 行内染色消费：hit 且 hitSeq===hitCursor）
    readonly property int hitCursor: _hitCursor
    // 命中行内染色面（warn 同色低透明度铺底，与命中环同语义）
    readonly property color hitTint: Qt.alpha(Theme.warn, 0.12)

    // 「引用并批注」意图上抛：sheet 负责把 info 装进 QuoteComposer
    signal quoteRequested(var info)

    readonly property alias listView: list

    // 就地看图器组件（段三）：refs / index / focusRequest 由 host delegate 在 Loader.onLoaded
    // 注入（refs = 同行 UserBubble.imageRefs）；收起经 host 的 Connections 归还焦点
    readonly property Component imageViewerComp: Component {
        ImageViewer {}
    }

    function reduce(ev) {
        TranscriptStore.reduce(rowsModel, ev)
        _refreshRail()
    }

    // 登录卡动作 → 本 sheet 的会话端点（端点缺席 = 台架独跑，不落后端）
    function loginSelect(provider) {
        if (root.session !== null) root.session.loginSelect(provider)
    }
    function loginApiKey(provider, key) {
        if (root.session !== null) root.session.loginApiKey(provider, key)
    }
    function loginCancel() {
        if (root.session !== null) root.session.loginCancel()
    }
    function copyCode(code) {
        if (root.session !== null) root.session.copyToClipboard(code)
    }

    function clearAll() {
        closeFind() // 清场一并关查找/清命中（快照重放不留旧高亮游标）
        rowsModel.clear()
        _refreshRail()
    }

    function setStreamActive(active) {
        rowsModel.setStreamActive(active)
    }

    function _railShapeEqual(a, b) {
        if (a.length !== b.length)
            return false
        for (let i = 0; i < a.length; i++) {
            const p = a[i]
            const q = b[i]
            if (p.rowIndex !== q.rowIndex || p.rowId !== q.rowId
                    || p.running !== q.running || p.assistantReady !== q.assistantReady)
                return false
        }
        return true
    }

    function _refreshRail() {
        const shape = rowsModel.railStructure()
        if (_railShapeEqual(railItems, shape))
            return
        railItems = rowsModel.railItems()
        Qt.callLater(_updateActive)
    }

    // 视口顶覆盖优先：user 行覆盖 contentY 时直接取它；否则按行序取上方最近，
    // 上方没有则取下方最近（由 _railIndexForRow 统一处理）。
    // 判定线 = contentY + 残差松弛：行高取字体自然行高后行位带小数，而
    // positionViewAtIndex 把 contentY 落到整数——跳转落位时目标行可能差零点几 px
    // 没盖住顶缘、上一行以残量盖住；不足 1px 的覆盖视为未覆盖。
    readonly property real _topEdgeSlack: 0.99

    function itemIndexForRow(rowIndex) {
        return viewport.anchorIndexForRow(rowIndex)
    }

    function rowIndexForItem(itemIndex) {
        return viewport.rowIndexForItem(itemIndex)
    }

    function itemIndexForRowEntry(rowIndex, entryKind) {
        return viewport.itemIndexForRowEntry(rowIndex, entryKind)
    }

    function blockIndexForRow(rowIndex, thoughts, block = 0) {
        return viewport.blockIndexForRow(rowIndex, thoughts, block)
    }

    function itemAtIndexForRow(rowIndex) {
        const at = viewport.itemIndexForRow(rowIndex)
        return at >= 0 ? list.itemAtIndex(at) : null
    }

    function _overlappingRailIndex() {
        const top = list.contentY + root._topEdgeSlack
        for (let i = 0; i < railItems.length; i++) {
            const item = list.itemAtIndex(root.itemIndexForRow(railItems[i].rowIndex))
            if (item === null || item.height <= 0) continue
            if (item.y <= top && item.y + item.height > top) return i
        }
        return -1
    }

    function _topVisibleRow() {
        const top = list.contentY + root._topEdgeSlack
        let best = Number.MAX_VALUE
        let idx = -1
        const kids = list.contentItem ? list.contentItem.children : []
        for (let i = 0; i < kids.length; i++) {
            const c = kids[i]
            if (!c || c.index === undefined || c.height <= 0) continue
            if (c.y <= top && c.y + c.height > top) return c.index
            if (c.y > top && c.y < best) { best = c.y; idx = c.index }
        }
        return idx
    }

    function _railIndexForRow(rowIndex) {
        if (rowIndex < 0) return -1
        let above = -1
        for (let i = 0; i < railItems.length; i++) {
            const idx = railItems[i].rowIndex
            if (idx <= rowIndex) above = i
            else return above >= 0 ? above : i
        }
        return above >= 0 ? above : (railItems.length > 0 ? 0 : -1)
    }

    function _updateActive() {
        if (railItems.length === 0) {
            activeIndex = -1
            return
        }
        const overlap = _overlappingRailIndex()
        if (overlap >= 0) { activeIndex = overlap; return }
        const found = _railIndexForRow(root.rowIndexForItem(_topVisibleRow()))
        if (found >= 0) activeIndex = found
    }

    // ---- 导航跳转（虚拟定位：positionViewAtIndex 直达未实例化行）----
    function jumpToRow(i) {
        follow = false
        const row = Math.max(0, Math.min(rowsModel.count - 1, i))
        const at = root.itemIndexForRow(row)
        if (at >= 0) list.positionViewAtIndex(at, ListView.Beginning)
        Qt.callLater(_updateActive)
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
                _markHit(i, true, seqs.length)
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

    // hit/hitSeq 写前比对旧值（I-108）：防抖检索与逐键清扫都不再产生等值
    // setProperty 风暴（每次写都触发 delegate 重估）
    function _markHit(i, hit, seq) {
        const r = rowsModel.get(i)
        if (r.hit !== hit)
            rowsModel.setProperty(i, "hit", hit)
        if (r.hitSeq !== seq)
            rowsModel.setProperty(i, "hitSeq", seq)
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
        for (let i = 0; i < _hits.length; i++)
            _markHit(_hits[i].row, false, -1)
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
        const item = root.itemAtIndexForRow(_hits[_hitCursor].row)
        if (!item) {
            hitRing.visible = false
            return
        }
        const p = item.mapToItem(root, 0, 0)
        hitRing.x = p.x - 4
        hitRing.y = p.y - 2
        hitRing.width = item.width + 8
        // delegate 根高含 rowGap 空隙补偿（D-103）：环只围内容高
        hitRing.height = Math.min(item.height - root.rowGap + 4, root.height)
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

    // ---- 验收驱动面（P3-H shots）：按类开第一张匹配卡（subagent / agent）----
    function openFirstCard(cardKind) {
        for (let i = 0; i < rowsModel.count; i++) {
            const r = rowsModel.get(i)
            const matches = cardKind === "agent"
                ? (r.kind === "tool" && r.toolKind === "agent")
                : r.kind === cardKind
            if (matches) {
                rowsModel.setProperty(i, "open", true)
                jumpToRow(i)
                return true
            }
        }
        return false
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
        model: viewport
        spacing: 0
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
            Qt.callLater(root._updateActive)
        }

        // 复用池/流式重排边界：一旦滚动位移，已提交选区与菜单作废；
        // 已加入 composer 的引用是固化文本+锚点，不受影响（chips 固化语义）
        onContentYChanged: {
            if (root.annotationController !== null && !root.annotationController.dragging
                    && root.annotationController.current !== null)
                root.annotationController.clearSelection()
            root._updateActive()
        }

        delegate: DelegateChooser {
            role: "kind"

            // 轮折叠头已退役：保留 0 高隐藏委托消耗 reducer 产出的 turnHeader 行，
            // 不再渲染任何「轮 N / 已工作 / 重试 回卷」条。
            DelegateChoice {
                roleValue: "turnHeader"
                Item {
                    width: ListView.view ? ListView.view.width : 0
                    height: 0
                    visible: false
                }
            }

            DelegateChoice {
                roleValue: "user"

                Item {
                    id: userGate
                    required property int index
                    required property string rowId
                    required property string text
                    required property string turnId
                    required property bool hit
                    required property int hitSeq
                    // 段三：行快照的图片引用（TranscriptStore 写入；无图空串）
                    required property string imagesJson
                    readonly property var rowSnapshot: ({
                        kind: "user", rowId: userGate.rowId, text: userGate.text,
                        turnId: userGate.turnId, thoughts: "", streaming: false,
                        imagesJson: userGate.imagesJson
                    })
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    // 查看器开合位在 ImageViewerState（C++，按 rowId）；行回收重挂按 state 恢复
                    // 依赖 revision（NOTIFY）：indexFor 是方法调用，无 NOTIFY 不会在开合后重算
                    readonly property int viewerIndex: ImageViewerState.revision >= 0
                        ? ImageViewerState.indexFor(userGate.rowId) : -1
                    readonly property bool viewerOpen: viewerIndex >= 0
                    // 只在用户主动点缩略图时 +1：行重挂不抢焦点
                    property int viewerFocusRequest: 0
                    width: ListView.view ? ListView.view.width : 0
                    height: root.turnStartPad + userBubble.height
                        + (viewerLoader.active ? viewerLoader.height + Theme.space2 : 0)
                        + (rowActionsLoader.active ? rowActionsLoader.height + 4 : 0)
                        + root.rowGap

                    // 复用池换行：行快照重新注入（RowActions.onRowChanged 自复位
                    // 编辑态），不留上一行的动作锚点
                    // qmllint disable missing-property
                    ListView.onReused: {
                        if (rowActionsLoader.item !== null
                                && rowActionsLoader.item.row !== undefined)
                            rowActionsLoader.item.row = userGate.rowSnapshot
                    }
                    // qmllint enable missing-property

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
                        rowId: userGate.rowId
                        text: userGate.text
                        imagesJson: userGate.imagesJson
                        Component.onCompleted: root.attachSelection(userBubble.markdownBlock)
                        onImageClicked: (index) => {
                            ImageViewerState.open(userGate.rowId, index)
                            userGate.viewerFocusRequest++
                            // qmllint disable missing-property
                            if (viewerLoader.item !== null) viewerLoader.item.focusViewer()
                            // qmllint enable missing-property
                        }
                    }

                    // 就地看图器（段三）：缩略图行下方；state 在 C++，Loader 只按 state 激活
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
                            item.rowId = userGate.rowId
                            item.index = userGate.viewerIndex
                            item.focusRequest = userGate.viewerFocusRequest
                        }
                        // 焦点归还：收起后回到正看那张缩略图
                        Connections {
                            target: viewerLoader.item
                            function onCloseRequested(idx) {
                                ImageViewerState.close(userGate.rowId)
                                userBubble.focusThumb(idx)
                            }
                        }
                        // qmllint enable missing-property
                    }

                    Loader {
                        id: rowActionsLoader
                        objectName: "rowActionsHost"
                        y: userBubble.y + userBubble.height + 4
                            + (viewerLoader.active ? viewerLoader.height + Theme.space2 : 0)
                        width: parent.width
                        active: root.rowActionsComp !== null
                        sourceComponent: root.rowActionsComp
                        // qmllint disable missing-property
                        onLoaded: {
                            if (item.row !== undefined)
                                item.row = userGate.rowSnapshot
                        }
                        // qmllint enable missing-property
                    }
                }
            }

            DelegateChoice {
                roleValue: "userQuoted"

                // 染色门：Column 定位器不能挂 anchors 铺底矩形，外置 Item 门承载
                Item {
                    id: quotedGate
                    required property int index
                    required property string rowId
                    required property string text
                    required property string metaJson
                    required property string turnId
                    required property bool hit
                    required property int hitSeq
                    required property string imagesJson
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    readonly property var rowSnapshot: ({
                        kind: "userQuoted", rowId: quotedGate.rowId, text: quotedGate.text,
                        turnId: quotedGate.turnId, thoughts: "", streaming: false,
                        imagesJson: quotedGate.imagesJson
                    })
                    // 依赖 revision（NOTIFY）：indexFor 是方法调用，无 NOTIFY 不会在开合后重算
                    readonly property int viewerIndex: ImageViewerState.revision >= 0
                        ? ImageViewerState.indexFor(quotedGate.rowId) : -1
                    readonly property bool viewerOpen: viewerIndex >= 0
                    property int viewerFocusRequest: 0
                    width: ListView.view ? ListView.view.width : 0
                    height: root.turnStartPad + quotedUser.height
                        + (quotedActionsLoader.active ? quotedActionsLoader.height + 4 : 0)
                        + root.rowGap

                    // 复用池换行：行快照重新注入（同 userGate）
                    // qmllint disable missing-property
                    ListView.onReused: {
                        if (quotedActionsLoader.item !== null
                                && quotedActionsLoader.item.row !== undefined)
                            quotedActionsLoader.item.row = quotedGate.rowSnapshot
                    }
                    // qmllint enable missing-property

                    Rectangle {
                        anchors.fill: parent
                        anchors.topMargin: root.turnStartPad
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: quotedGate.hitActive
                        color: root.hitTint
                    }

                    Column {
                        id: quotedUser
                        y: root.turnStartPad
                        width: parent.width
                        spacing: 6

                        readonly property var quotes: {
                            try {
                                const parsed = JSON.parse(quotedGate.metaJson || "[]")
                                return Array.isArray(parsed) ? parsed : []
                            } catch (e) {
                                return []
                            }
                        }

                        UserBubble {
                            id: quotedBubble
                            width: parent.width
                            rowId: quotedGate.rowId
                            text: quotedGate.text
                            imagesJson: quotedGate.imagesJson
                            Component.onCompleted: root.attachSelection(quotedBubble.markdownBlock)
                            onImageClicked: (index) => {
                                ImageViewerState.open(quotedGate.rowId, index)
                                quotedGate.viewerFocusRequest++
                                // qmllint disable missing-property
                                if (quotedViewerLoader.item !== null) quotedViewerLoader.item.focusViewer()
                                // qmllint enable missing-property
                            }
                        }

                        // 就地看图器（段三）：Column 内自然排在缩略图行下方
                        Loader {
                            id: quotedViewerLoader
                            objectName: "imageViewerHost"
                            active: quotedGate.viewerOpen
                            width: parent.width
                            sourceComponent: root.imageViewerComp
                            // qmllint disable missing-property
                            onLoaded: {
                                item.refs = quotedBubble.imageRefs
                                item.rowId = quotedGate.rowId
                                item.index = quotedGate.viewerIndex
                                item.focusRequest = quotedGate.viewerFocusRequest
                            }
                            Connections {
                                target: quotedViewerLoader.item
                                function onCloseRequested(idx) {
                                    ImageViewerState.close(quotedGate.rowId)
                                    quotedBubble.focusThumb(idx)
                                }
                            }
                            // qmllint enable missing-property
                        }

                        // recap chips（引用摘要槽）：左对齐，随 user 行左缘
                        Flow {
                            width: parent.width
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
                                    width: Math.min(recapText.implicitWidth + 20, quotedGate.width * 0.72)
                                    height: 24
                                    radius: Theme.radiusFull
                                    color: Theme.brandTint
                                    border.width: 1
                                    border.color: Theme.primary

                                    Text {
                                        id: recapText
                                        anchors.centerIn: parent
                                        width: parent.width - 16
                                        text: recapChip.label
                                        color: Theme.primary
                                        font.family: ThinkTokens.sans
                                        font.pixelSize: Theme.uiXs
                                        textFormat: Text.PlainText
                                        elide: Text.ElideRight
                                    }
                                }
                            }
                        }
                    }

                    Loader {
                        id: quotedActionsLoader
                        objectName: "quotedActionsHost"
                        y: quotedUser.y + quotedUser.height + 4
                        width: parent.width
                        active: root.rowActionsComp !== null
                        sourceComponent: root.rowActionsComp
                        // qmllint disable missing-property
                        onLoaded: {
                            if (item.row !== undefined)
                                item.row = quotedGate.rowSnapshot
                        }
                        // qmllint enable missing-property
                    }
                }
            }

            DelegateChoice {
                roleValue: "thinkingHead"

                Item {
                    id: thinkingHeadGate
                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property string headTitle
                    required property bool headVisible
                    required property bool thoughtsOpen
                    required property bool streaming
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    visible: headVisible
                    height: visible ? headRow.height + 8 : 0

                    Rectangle {
                        anchors.fill: parent
                        z: -1
                        visible: thinkingHeadGate.hitActive
                        color: root.hitTint
                    }

                    Row {
                        id: headRow
                        x: 4
                        y: 4
                        width: parent.width - 8
                        spacing: 4
                        opacity: toggleMouse.pressed ? 0.7 : 1

                        Item {
                            width: 16
                            height: 20

                            Glyph {
                                anchors.centerIn: parent
                                name: "sparkles"
                                size: 14
                                tint: toggleMouse.containsMouse ? Theme.foreground
                                    : Theme.mutedForeground
                            }
                        }

                        Text {
                            width: parent.width - 20
                            text: thinkingHeadGate.headTitle !== ""
                                ? thinkingHeadGate.headTitle
                                : (thinkingHeadGate.streaming ? qsTr("思考中…")
                                                              : qsTr("思考过程"))
                            color: toggleMouse.containsMouse ? Theme.foreground
                                : Theme.mutedForeground
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiBase
                            font.weight: Theme.weightRegular
                            lineHeightMode: Text.FixedHeight
                            lineHeight: Theme.uiBase * 1.6
                            wrapMode: thinkingHeadGate.thoughtsOpen ? Text.Wrap : Text.NoWrap
                            elide: thinkingHeadGate.thoughtsOpen ? Text.ElideNone : Text.ElideRight
                            maximumLineCount: thinkingHeadGate.thoughtsOpen ? 1000 : 1
                            textFormat: Text.PlainText
                        }
                    }

                    MouseArea {
                        id: toggleMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: viewport.toggleThinking(thinkingHeadGate.rowIndex)
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("思考：%1").arg(thinkingHeadGate.headTitle)
                    Accessible.expanded: thinkingHeadGate.thoughtsOpen
                    // 键盘/读屏 toggle 入口（原 ThinkingCard 用例迁入；可点击自定义件须有 onPressAction）
                    Accessible.onPressAction: viewport.toggleThinking(thinkingHeadGate.rowIndex)
                }
            }

            DelegateChoice {
                roleValue: "assistantBlock"

                Item {
                    id: blockGate

                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property string blockId
                    required property int blockKind
                    required property string blockHtml
                    required property string blockText
                    required property string blockLanguage
                    required property bool blockHasMath
                    required property int blockStatus
                    required property bool blockStreaming
                    required property bool blockPlainText
                    required property int blockHeadingLevel
                    required property bool blockIsThoughts
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: blockView.implicitHeight + 4

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: 4
                        z: -1
                        visible: blockGate.hitActive
                        color: root.hitTint
                    }

                    // 思考块竖线引导线（issues-1222 #7，参考 pi-app trace）：只包思考正文，
                    // 线高取 gate 全高（含块间 4px 底缝）使相邻思考块线段首尾相接成
                    // 连续竖线；生成正文块无线无缩进——按 blockIsThoughts 条件实例化，
                    // 非思考块零子项（而非 visible:false 的隐形件）。
                    Loader {
                        id: thoughtRuleLoader
                        active: blockGate.blockIsThoughts
                        sourceComponent: thoughtRuleComp
                    }

                    Component {
                        id: thoughtRuleComp

                        Rectangle {
                            objectName: "thoughtRule"
                            x: ThinkTokens.thoughtRuleX
                            y: 0
                            width: 1
                            height: blockGate.height
                            color: Theme.line
                        }
                    }

                    StreamHostBlock {
                        id: blockView
                        x: blockGate.blockIsThoughts ? ThinkTokens.thoughtIndent : 0
                        width: parent.width
                            - (blockGate.blockIsThoughts ? ThinkTokens.thoughtIndent : 0)
                        blockKind: blockGate.blockKind
                        blockHtml: blockGate.blockHtml
                        blockText: blockGate.blockText
                        blockLanguage: blockGate.blockLanguage
                        blockHasMath: blockGate.blockHasMath
                        blockStatus: blockGate.blockStatus
                        blockStreaming: blockGate.blockStreaming
                        blockPlainText: blockGate.blockPlainText
                        blockHeadingLevel: blockGate.blockHeadingLevel
                        rowId: blockGate.rowId
                        blockId: blockGate.blockId
                        selectionController: root.annotationController
                        foregroundColor: blockGate.blockIsThoughts ? Theme.mutedForeground
                            : Theme.foreground
                        pixelSize: blockGate.blockIsThoughts ? Theme.uiBase : Theme.uiLg
                        fontFamily: ThinkTokens.sans
                        lineHeightFactor: 1.6
                    }
                }
            }

            DelegateChoice {
                roleValue: "assistantCaret"

                Item {
                    id: assistantCaretGate
                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property bool streaming
                    required property bool hit
                    required property int hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    visible: streaming
                    height: visible ? 20 : 0

                    Rectangle {
                        id: caretBar
                        readonly property bool pulseEnabled: assistantCaretGate.streaming
                            && !Theme.reduceMotion
                        visible: assistantCaretGate.streaming
                        opacity: 1
                        width: 7
                        height: 16
                        radius: 4
                        color: Theme.brand

                        Timer {
                            interval: 500
                            repeat: true
                            running: caretBar.pulseEnabled
                            onTriggered: caretBar.opacity = caretBar.opacity > 0.5 ? 0.25 : 1
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "assistantTruncated"

                // 截断提示自成一项（issues-1222 #6 解耦）：与控件行拆开，中途行被截断
                // 时提示不随 actions 消失。无自由状态，复用池安全。
                //
                // 次序与间距是**有意设计**，不是拆分前像素等价：提示在上、控件行在下
                //（提示紧贴被截断的内容、作为脚注；控件行收在最底），两项各自以
                // rowGap 收尾——与视口内其它独立项口径一致。相比拆分前（同项内
                // actions 在上、notice 在下）次序对调、合计多一个 rowGap（8px）。
                Item {
                    id: assistantTruncatedGate
                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: truncatedNotice.implicitHeight + 4 + root.rowGap

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: assistantTruncatedGate.hitActive
                        color: root.hitTint
                    }

                    Text {
                        id: truncatedNotice
                        objectName: "assistantTruncatedNotice"
                        width: parent.width
                        text: qsTr("内容过长，已截断")
                        color: Theme.mutedForeground
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiXs
                        wrapMode: Text.Wrap
                        textFormat: Text.PlainText
                    }
                }
            }

            DelegateChoice {
                roleValue: "assistantActions"

                Item {
                    id: assistantActionsGate
                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property bool streaming
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    // 控件行仅轮末行有本项（模型按 turnFinal 产出，issues-1222 #6）；
                    // 这里只管流式门控，不再兼管截断提示显隐。
                    readonly property bool actionsVisible: root.rowActionsComp !== null && !streaming
                    width: ListView.view ? ListView.view.width : 0
                    visible: actionsVisible
                    // qmllint disable missing-property
                    height: visible
                        ? (assistantActionsLoader.item
                            ? assistantActionsLoader.item.implicitHeight + 4 : 0)
                            + root.rowGap : 0
                    // qmllint enable missing-property

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: assistantActionsGate.hitActive
                        color: root.hitTint
                    }

                    Loader {
                        id: assistantActionsLoader
                        objectName: "assistantActionsHost"
                        width: parent.width
                        active: root.rowActionsComp !== null && !assistantActionsGate.streaming
                        sourceComponent: root.rowActionsComp
                        // qmllint disable missing-property
                        onLoaded: {
                            if (item.row !== undefined)
                                item.row = root.rowsModel.get(assistantActionsGate.rowIndex)
                        }
                        // qmllint enable missing-property
                    }

                    // qmllint disable missing-property
                    ListView.onReused: {
                        if (assistantActionsLoader.item !== null
                                && assistantActionsLoader.item.row !== undefined)
                            assistantActionsLoader.item.row = root.rowsModel.get(assistantActionsGate.rowIndex)
                    }
                    // qmllint enable missing-property
                }
            }

            DelegateChoice {
                roleValue: "tool"

                // 门套（P3-H）：ToolCard 本体（展开泳道按其内部分派）+ 下方按种类的
                // 附加泳道——agent→SubagentCard（task 工具行与子会话行配对的只读下钻）。
                // 泳道数据存行模型 metaJson（归约器落），
                // delegate 无自由状态，复用池安全。ToolCard 不改（本泳道无权）。
                Item {
                    id: toolGate
                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property string text
                    required property string toolName
                    required property string toolKind
                    required property string toolStatus
                    required property string output
                    required property string diffText
                    required property string metaJson
                    required property bool open
                    required property bool streaming
                    required property bool pendingApproval
                    required property string approvalId
                    required property string approvalMode
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    // 空工具行（数据缺字段）不渲染空壳卡，避免无信息的齿轮+完成条
                    readonly property bool hasInfo: toolGate.text !== "" || toolGate.toolName !== ""
                    readonly property var metaObj: {
                        try {
                            const parsed = JSON.parse(toolGate.metaJson || "{}")
                            return parsed !== null && typeof parsed === "object" ? parsed : {}
                        } catch (e) {
                            return {}
                        }
                    }
                    readonly property bool agentLane: toolKind === "agent"
                        && metaObj.pairSteps !== undefined && metaObj.pairSteps !== null
                    width: ListView.view ? ListView.view.width : 0
                    height: hasInfo ? toolDel.height
                        + (agentCard.visible ? agentCard.height + 8 : 0)
                        + root.rowGap : 0
                    visible: hasInfo

                    // 复用池复位（评审 D-703）：输出泳道展开态是 delegate 内自由
                    // 可变态，换行不换实例时随新行归零（Loader active 门控只罩
                    // open 翻转，罩不住「上一行展开、新行也展开」的复用路径）
                    ListView.onReused: toolDel.resetForReuse()

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: toolGate.hitActive
                        color: root.hitTint
                    }

                    // 全部角色由门套按名绑定传入（DelegateChooser 注入在门套根）
                    ToolCard {
                        id: toolDel
                        width: parent.width
                        index: toolGate.rowIndex
                        text: toolGate.text
                        toolName: toolGate.toolName
                        toolKind: toolGate.toolKind
                        toolStatus: toolGate.toolStatus
                        output: toolGate.output
                        diffText: toolGate.diffText
                        metaJson: toolGate.metaJson
                        open: toolGate.open
                        streaming: toolGate.streaming
                        pendingApproval: toolGate.pendingApproval
                        approvalId: toolGate.approvalId
                        approvalMode: toolGate.approvalMode
                        session: root.session
                    }

                    // agent 泳道：配对子会话的只读迷你转录（终态快照 pairSteps，随
                    // subagent_end 整表写入；进行中的实时进度看 subagent 汇总行）
                    SubagentCard {
                        id: agentCard
                        x: 24
                        y: toolDel.height + 10
                        width: parent.width - 28
                        visible: toolGate.agentLane
                        stepsJson: JSON.stringify(toolGate.metaObj.pairSteps || [])
                        status: toolGate.toolStatus
                        pairLabel: String(toolGate.metaObj.subagentId || "")
                    }
                }
            }

            DelegateChoice {
                roleValue: "note"

                Item {
                    id: noteGate
                    required property int index
                    required property string text
                    required property string severity
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: noteText.implicitHeight + root.rowGap

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap
                        z: -1
                        visible: noteGate.hitActive
                        color: root.hitTint
                    }

                    Row {
                        x: 2
                        width: parent.width - 2
                        spacing: 6

                        Glyph {
                            name: noteGate.severity === "error" ? "alert" : "stop"
                            size: 10
                            tint: noteGate.severity === "error" ? Theme.destructive : Theme.faint
                            anchors.top: parent.top
                            anchors.topMargin: 4
                        }
                        Text {
                            id: noteText
                            width: parent.width - 16
                            text: noteGate.text
                            color: noteGate.severity === "error" ? Theme.destructive : Theme.faint
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiXs
                            font.weight: Theme.weightRegular
                            wrapMode: Text.Wrap
                            textFormat: Text.PlainText
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "login"

                // 登录卡（OpenCode device flow）：行字段以 typed required 角色直传
                // LoginCard（避免新增 property var 行快照）；动作接会话端点
                // （mock/real 统一表面；端点缺席只发信号）；行高内容驱动 + 行距补偿。
                Item {
                    id: loginGate
                    required property int index
                    required property string rowId
                    required property string loginState
                    required property string loginProvider
                    required property string loginProvidersJson
                    required property string loginUserCode
                    required property string loginUri
                    required property real loginExpiresAt
                    required property string loginEmail
                    required property string loginOrgName
                    required property string loginError
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: loginCard.implicitHeight + root.rowGap

                    ListView.onReused: loginCard.resetForReuse()

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: loginGate.hitActive
                        color: root.hitTint
                        radius: Theme.radiusCard
                    }

                    LoginCard {
                        id: loginCard
                        objectName: "loginCard"
                        width: parent.width
                        loginState: loginGate.loginState
                        loginProvider: loginGate.loginProvider
                        loginProvidersJson: loginGate.loginProvidersJson
                        loginUserCode: loginGate.loginUserCode
                        loginUri: loginGate.loginUri
                        loginExpiresAt: loginGate.loginExpiresAt
                        loginEmail: loginGate.loginEmail
                        loginOrgName: loginGate.loginOrgName
                        loginError: loginGate.loginError
                        onProviderSelect: (provider) => root.loginSelect(provider)
                        onApiKeySubmitted: (provider, key) =>
                            root.loginApiKey(provider, key)
                        onCancelRequested: () => root.loginCancel()
                        onCodeCopyRequested: (code) => root.copyCode(code)
                    }
                }
            }

            DelegateChoice {
                roleValue: "subagent"

                // P3-H 下钻：摘要行（glyph + 任务摘录 + 步数 + 状态）点击展开
                // SubagentCard 只读迷你转录（子会话事件流 progress 聚合在 childrenJson）
                Item {
                    id: subDel
                    required property int index
                    required property int rowIndex
                    required property string rowId
                    required property string text
                    required property string toolName
                    required property string toolStatus
                    required property string childrenJson
                    required property string metaJson
                    required property bool open
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    readonly property var metaObj: {
                        try {
                            const parsed = JSON.parse(metaJson || "{}")
                            return parsed !== null && typeof parsed === "object" ? parsed : {}
                        } catch (e) {
                            return {}
                        }
                    }
                    readonly property var subSteps: {
                        try {
                            const parsed = JSON.parse(childrenJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }
                    width: ListView.view ? ListView.view.width : 0
                    height: 32 + (open ? drill.height + 10 : 0) + root.rowGap

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: subDel.hitActive
                        color: root.hitTint
                        radius: Theme.radiusRow
                    }

                    Rectangle {
                        width: parent.width
                        height: 32
                        radius: Theme.radiusRow
                        color: subMouse.containsMouse ? Theme.hover : Theme.card
                        opacity: subMouse.pressed ? 0.85 : 1
                        border.width: 1
                        border.color: Theme.borderColor

                        Row {
                            x: 12
                            anchors.verticalCenter: parent.verticalCenter
                            spacing: Theme.space4

                            Glyph {
                                name: subDel.open ? "caret-down" : "caret-right"
                                size: 11
                                tint: Theme.faint
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: "◇"
                                color: subDel.toolStatus === "completed" ? Theme.up
                                    : subDel.toolStatus === "failed" ? Theme.destructive : Theme.info
                                font.family: ThinkTokens.sans
                                font.pixelSize: Theme.uiSm
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: subDel.text
                                color: Theme.foreground
                                font.family: ThinkTokens.sans
                                font.pixelSize: Theme.uiLg
                                font.weight: Theme.weightRegular
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                                width: Math.max(0, subDel.width - 170)
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: qsTr("子代理 · %1 步").arg(subDel.subSteps.length)
                                color: subDel.toolStatus === "failed" ? Theme.destructive : Theme.faint
                                font.family: ThinkTokens.sans
                                font.pixelSize: Theme.uiXs
                                textFormat: Text.PlainText
                                anchors.verticalCenter: parent.verticalCenter
                            }
                        }

                        MouseArea {
                            id: subMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: subDel.ListView.view.model.setProperty(subDel.rowIndex, "open", !subDel.open)
                        }
                        Accessible.role: Accessible.Button
                        Accessible.name: qsTr("子代理 %1（%2 步），点击展开下钻转录")
                            .arg(subDel.text).arg(subDel.subSteps.length)
                    }

                    SubagentCard {
                        id: drill
                        x: 12
                        y: 42
                        width: parent.width - 12
                        visible: subDel.open
                        stepsJson: subDel.childrenJson
                        status: subDel.toolStatus
                        pairLabel: String(subDel.metaObj.pairToolCallId || "")
                    }
                }
            }

            DelegateChoice {
                roleValue: "workflow"

                // 染色门：Column 定位器不能挂 anchors 铺底矩形，外置 Item 门承载
                Item {
                    id: wfGate
                    required property int index
                    required property string text
                    required property string childrenJson
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: wfDel.implicitHeight + root.rowGap

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: wfGate.hitActive
                        color: root.hitTint
                    }

                    Column {
                        id: wfDel
                        width: parent.width
                        spacing: Theme.space2

                        readonly property var nodes: {
                            try {
                                const parsed = JSON.parse(wfGate.childrenJson || "[]")
                                return Array.isArray(parsed) ? parsed : []
                            } catch (e) {
                                return []
                            }
                        }

                        Text {
                            text: "⌗ " + wfGate.text
                            color: Theme.foreground
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiLg
                            font.weight: Theme.weightRegular
                        }

                        Row {
                            spacing: Theme.space4

                            Repeater {
                                model: wfDel.nodes

                                Row {
                                    id: nodeRow
                                    required property var modelData
                                    spacing: Theme.space2

                                    Rectangle {
                                        width: 8
                                        height: 8
                                        radius: Theme.radiusSmall
                                        anchors.verticalCenter: parent.verticalCenter
                                        color: nodeRow.modelData.status === "completed" ? Theme.up
                                            : nodeRow.modelData.status === "running" ? Theme.info
                                            : Theme.track
                                    }
                                    Text {
                                        text: nodeRow.modelData.label
                                        color: nodeRow.modelData.status === "pending" ? Theme.faint : Theme.foreground
                                        font.family: ThinkTokens.sans
                                        font.pixelSize: Theme.uiSm
                                        anchors.verticalCenter: parent.verticalCenter
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 兜底：未知行种类降级为便签行，不吞事件
            DelegateChoice {
                // 间距补偿门（D-103）：便签卡本体收进门内，根高含 rowGap
                Item {
                    id: fallbackGate
                    required property int index
                    required property string kind
                    required property string text
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: fallbackFace.height + root.rowGap

                    Rectangle {
                        id: fallbackFace
                        width: parent.width
                        height: fallbackText.implicitHeight + 16
                        radius: Theme.radiusControl
                        color: Theme.inset
                        border.width: 1
                        border.color: Theme.borderColor

                        Rectangle {
                            anchors.fill: parent
                            z: -1
                            visible: fallbackGate.hitActive
                            color: root.hitTint
                            radius: parent.radius
                        }

                        Text {
                            id: fallbackText
                            x: 12
                            y: 8
                            width: parent.width - 24
                            text: "[" + fallbackGate.kind + "] " + fallbackGate.text
                            color: Theme.faint
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.uiSm
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                        }
                    }
                }
            }
        }
    }

    // 回到底部圆钮：pi-app 底缘居中，离底 > 48px 且跟随权不在手才浮现
    Rectangle {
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

    // 当前命中环：FindBar 虚拟定位跳转后的外圈高亮（行内铺底染色由各
    // delegate 消费 hit/hitSeq 完成——环不追踪滚动，行内染色随行原位移动）。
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
    // 显隐与锚点不再绑定轮询控制器属性（I-306：三信号接线，见下）——提交时
    // 落位，拖拽/取消即隐匿。
    SelectionMenu {
        id: selectionMenu
        objectName: "selectionMenu" // qmltest 探针（I-306 三信号接线断言）
        info: null
        visible: false
        onCommentRequested: {
            if (root.annotationController !== null && root.annotationController.current !== null)
                root.quoteRequested(root.annotationController.current)
        }
    }

    // 控制器三信号接线（I-306）：selectionUpdated/selectionCommitted/
    // selectionCanceled 原为三死信号（发行无消费）。菜单生命周期改挂信号：
    // 拖拽续选保持隐匿、提交落位、取消作废——滚动清选仍由 contentY 面直调
    // clearSelection（那是视图移动事件源，不经控制器信号）
    Connections {
        target: root.annotationController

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

    function _placeSelectionMenu(info) {
        if (info === null || info === undefined) {
            selectionMenu.visible = false
            return
        }
        const r = info.rect
        selectionMenu.x = Math.max(8, Math.min(root.width - selectionMenu.width - 8,
            r.x + r.width / 2 - selectionMenu.width / 2))
        selectionMenu.y = r.y - selectionMenu.height - 8 >= 8
            ? r.y - selectionMenu.height - 8
            : Math.min(root.height - selectionMenu.height - 8, r.y + r.height + 8)
        selectionMenu.visible = true
    }
}
