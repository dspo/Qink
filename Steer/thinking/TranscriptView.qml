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
    readonly property int rowCount: rowsModel.count

    // 跟随权在手：内容生长时程序化贴底（不夺权）
    property bool follow: true

    // ---- 注释面（P2，跨泳道契约消费）----
    // SelectionController 实例由 ThinkingSheet 注入（QtObject，sheet 级装配）。
    // MarkdownBlocks 的 selectionController 属性由 R2 泳道交付——这里守卫式
    // 注入（属性未落地时 no-op，落地即激活）， TranscriptView 自身只消费
    // 控制器的 current/dragging 面驱动菜单与清选。
    // BND-1 豁免：注入的 QtObject 控制器（跨泳道契约面，静态类型不可知）
    property var annotationController: null
    // ---- 行级动作槽位（wave3 冻结契约）----
    // I 泳道 RowActions.qml 经 ThinkingSheet 注入（用户行 pencil/retry 等动作面）。
    // null = 本分支无该文件（守卫：delegate 内 Loader 不实例化，零报错）；文件落地
    // 后 ThinkingSheet 注入即激活，行 delegate 不感知具体动作集。
    property Component rowActionsComp: null

    // ---- 轮折叠/导航（行上标签非容器：turnId 存行模型，开合状态也存行模型）----
    // BND-1 豁免：轮表 JSON 快照数组（_refreshTurns 归约产物，形状见该函数）
    property var turnRows: []

    // ---- 行间呼吸空隙（D-103）----
    // ListView.spacing 对折叠行（高 0）照样插缝 → 长轮折叠后残留 N×14 幽灵
    // 空白。改 spacing 0、把空隙折进各 delegate 根高（可见行 +rowGap，折叠行
    // 高 0 无空隙）——模型侧 proxy 过滤对 ListModel 代价大，不取。
    readonly property real rowGap: 14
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

    function reduce(ev) {
        TranscriptStore.reduce(rowsModel, ev)
        _refreshTurns()
    }

    function clearAll() {
        closeFind() // 清场一并关查找/清命中（快照重放不留旧高亮游标）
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
        _setTurnOpen(String(header.turnId), !header.open)
    }

    // 开合单一通路（D-104 同走）：轮头 open + 轮内各行 folded 落角色；
    // 写前比对旧值，等值不写（防抖检索回写时零噪声）
    function _setTurnOpen(turnId, open) {
        const headerIdx = _headerIndexOf(turnId)
        if (headerIdx < 0)
            return
        const header = rowsModel.get(headerIdx)
        if (header.open !== open)
            rowsModel.setProperty(headerIdx, "open", open)
        for (let i = 0; i < rowsModel.count; i++) {
            if (i === headerIdx)
                continue
            const r = rowsModel.get(i)
            if (String(r.turnId) === turnId && r.folded !== !open)
                rowsModel.setProperty(i, "folded", !open)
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
        // 浅比较不变不赋值（D-105）：流式期每事件重算的轮表多数帧与上一帧
        // 全等——等值即跳过，TurnNavigator 的 Repeater 不再全量重建
        if (_turnsEqual(turnRows, out))
            return
        turnRows = out
    }

    function _turnsEqual(a, b) {
        if (a.length !== b.length)
            return false
        for (let i = 0; i < a.length; i++) {
            if (a[i].rowIndex !== b[i].rowIndex || a[i].turnId !== b[i].turnId
                    || a[i].label !== b[i].label || a[i].durationMs !== b[i].durationMs
                    || a[i].open !== b[i].open || a[i].latest !== b[i].latest)
                return false
        }
        return true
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
                // 命中在折叠轮内 → 先展开该轮（D-104：折叠行高 0，跳过去即
                // 空跳；自动展开后再落 hit，命中环与行内染色才可达）
                if (r.folded)
                    _setTurnOpen(String(r.turnId), true)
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
        const item = list.itemAtIndex(_hits[_hitCursor].row)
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

    // ---- 验收驱动面（P3-H shots）：按类开第一张匹配卡（todo / subagent / agent）----
    function openFirstCard(cardKind) {
        for (let i = 0; i < rowsModel.count; i++) {
            const r = rowsModel.get(i)
            const matches = cardKind === "todo"
                ? (r.kind === "tool" && r.toolKind === "todo")
                : cardKind === "agent"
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
            leftMargin: Theme.space8
            rightMargin: Theme.space8
            // I-402：queue 面板浮在下缘时宿主抬 bottomInset，末行让出面板高度
            bottomMargin: root.bottomInset
        }
        model: root.rowsModel
        // D-103：spacing 0——空隙折进可见 delegate 根高（+rowGap），折叠行
        // 高 0 无缝，长轮折叠不再残留 N×14 幽灵空白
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

                // 间距补偿门（D-103）：可见行根高含 rowGap，折叠行根高 0
                Item {
                    id: turnHeadGate
                    required property string rowId
                    required property string turnId
                    required property string text
                    required property bool open
                    required property bool latest
                    required property bool folded
                    required property real durationMs
                    // 行快照（RowActions 冻结契约 makeRow 形状子集）：轮头挂载点
                    // 供 retry/rewind（turnId 是动作锚；rowId 为 "turn:<id>" 复合
                    // 形状不作 fork 截断点）
                    readonly property var rowSnapshot: ({
                        kind: "turnHeader", rowId: turnHeadGate.rowId, text: turnHeadGate.text,
                        turnId: turnHeadGate.turnId, thoughts: "", streaming: false
                    })
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : turnHead.height + root.rowGap
                    visible: !folded

                    Rectangle {
                        id: turnHead
                        width: parent.width
                        height: 28
                        radius: Theme.radiusRow
                        color: turnMouse.containsMouse ? Theme.hover : Theme.raised
                        opacity: turnMouse.pressed ? 0.85 : 1

                        Row {
                            x: 10
                            anchors.verticalCenter: parent.verticalCenter
                            spacing: Theme.space4

                            Glyph {
                                name: turnHeadGate.open ? "caret-down" : "caret-right"
                                size: 11
                                tint: Theme.faint
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: turnHeadGate.text
                                color: Theme.foreground
                                font.pixelSize: Theme.uiSm
                                font.weight: Theme.weightSemibold
                                textFormat: Text.PlainText
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: turnHeadGate.durationMs >= 0
                                    ? qsTr("已工作 %1").arg(root.fmtDuration(turnHeadGate.durationMs))
                                    : qsTr("工作中…")
                                color: turnHeadGate.durationMs >= 0 ? Theme.faint : Theme.info
                                font.pixelSize: Theme.uiXs
                                textFormat: Text.PlainText
                                anchors.verticalCenter: parent.verticalCenter
                            }
                        }

                        MouseArea {
                            id: turnMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: turnHeadGate.latest ? Qt.ArrowCursor : Qt.PointingHandCursor
                            enabled: !turnHeadGate.latest
                            onClicked: root.toggleTurn(turnHeadGate.turnId)
                        }

                        // 轮头挂载点（评审 D-101 mitigation）：重试/回卷命令排贴右缘
                        //（声明序在折叠命中区之后 = 其上，按钮点击不触发折叠）
                        // qmllint disable missing-property
                        Loader {
                            id: turnActionsLoader
                            objectName: "turnActionsHost"
                            anchors {
                                right: parent.right
                                rightMargin: Theme.space7
                                verticalCenter: parent.verticalCenter
                            }
                            active: root.rowActionsComp !== null && !turnHeadGate.folded
                            sourceComponent: root.rowActionsComp
                            onLoaded: {
                                if (item.row !== undefined)
                                    item.row = turnHeadGate.rowSnapshot
                            }
                        }
                        // qmllint enable missing-property

                        Accessible.role: Accessible.Button
                        Accessible.name: turnHeadGate.latest
                            ? qsTr("当前轮：%1").arg(turnHeadGate.text)
                            : qsTr("切换轮折叠：%1").arg(turnHeadGate.text)
                    }
                    // 复用池换行：行快照重新注入（同 userGate；门是 delegate 根）
                    // qmllint disable missing-property
                    ListView.onReused: {
                        if (turnActionsLoader.item !== null
                                && turnActionsLoader.item.row !== undefined)
                            turnActionsLoader.item.row = turnHeadGate.rowSnapshot
                    }
                    // qmllint enable missing-property
                }
            }

            DelegateChoice {
                roleValue: "user"

                // 折叠门：UserBubble 高度内化，门外置折叠（folded 角色存行模型）
                Item {
                    id: userGate
                    required property string rowId
                    required property string text
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    // 行快照（RowActions 冻结契约 makeRow 形状子集）：onLoaded/
                    // onReused 注入注入组件的 row 属性——行模型为真源，快照随
                    // required 角色变化重投影
                    readonly property var rowSnapshot: ({
                        kind: "user", rowId: userGate.rowId, text: userGate.text,
                        turnId: "", thoughts: "", streaming: false
                    })

                    // 当前查找命中行内染色（随滚动原位移动，命中环不追踪滚动）
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: folded || !userBubble.visible
                        ? 0 : userBubble.height + rowActionsLoader.height + root.rowGap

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
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: userGate.hitActive
                        color: root.hitTint
                    }

                    // 模型角色 text 按 required 属性名自动注入（DelegateChooser 语义）
                    UserBubble {
                        id: userBubble
                        width: userGate.width
                        visible: !userGate.folded
                        text: userGate.text
                    }

                    // I 泳道行动作注入槽（wave3 冻结契约）：rowActionsComp null（本分支
                    // 无 RowActions.qml）→ Loader 不实例化、高度 0，零视觉零报错。
                    // 高度由 Loader 隐式尺寸承接（注入组件须以 implicitHeight 表达，
                    // 无按钮可见时须为 0 不留空条）。行快照经 onLoaded 绑定（评审
                    // D-101：生产接线面——注入组件持同名 row 属性即供数）
                    Loader {
                        id: rowActionsLoader
                        objectName: "rowActionsHost"
                        y: userBubble.height
                        width: parent.width
                        active: root.rowActionsComp !== null && !userGate.folded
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
                    required property string rowId
                    required property string text
                    required property string metaJson
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    // 行快照（I-1：RowActions 挂载契约明列 userQuoted 门套
                    // edit+fork，比照 userGate 同款注入面）
                    readonly property var rowSnapshot: ({
                        kind: "userQuoted", rowId: quotedGate.rowId, text: quotedGate.text,
                        turnId: "", thoughts: "", streaming: false
                    })
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0
                        : quotedUser.implicitHeight + quotedActionsLoader.height + root.rowGap
                    visible: !folded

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
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: quotedGate.hitActive
                        color: root.hitTint
                    }

                    Column {
                        id: quotedUser
                        width: parent.width
                        spacing: Theme.space3

                        readonly property var quotes: {
                            try {
                                const parsed = JSON.parse(quotedGate.metaJson || "[]")
                                return Array.isArray(parsed) ? parsed : []
                            } catch (e) {
                                return []
                            }
                        }

                        UserBubble {
                            width: parent.width
                            text: quotedGate.text
                        }

                        // recap chips（引用摘要槽）：P2 选区→引用链路来源，schema 就绪
                        Flow {
                            width: parent.width
                            layoutDirection: Qt.RightToLeft
                            spacing: Theme.space3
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
                                    height: 26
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
                                        font.pixelSize: Theme.uiXs
                                        textFormat: Text.PlainText
                                        elide: Text.ElideRight
                                    }
                                }
                            }
                        }
                    }

                    // I 泳道行动作注入槽（I-1：契约头注三挂载点之一，比照
                    // userGate——edit+fork 门套；rowActionsComp null 时零视觉）
                    Loader {
                        id: quotedActionsLoader
                        objectName: "quotedActionsHost"
                        y: quotedUser.implicitHeight
                        width: parent.width
                        active: root.rowActionsComp !== null && !quotedGate.folded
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
                roleValue: "assistant"

                // 染色门：Column 定位器不能挂 anchors 铺底矩形，外置 Item 门承载
                Item {
                    id: assistantGate
                    required property string rowId
                    required property string text
                    required property string thoughts
                    required property bool streaming
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    // 行快照（RowActions 冻结契约 makeRow 形状子集）：assistant
                    // 挂载点供 fork（rowId 可解析为会话 entry）
                    readonly property var rowSnapshot: ({
                        kind: "assistant", rowId: assistantGate.rowId, text: assistantGate.text,
                        thoughts: assistantGate.thoughts, streaming: assistantGate.streaming,
                        turnId: ""
                    })
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : assistantDel.implicitHeight
                        + (assistantActionsLoader.active ? assistantActionsLoader.height + 4 : 0)
                        + root.rowGap
                    visible: !folded

                    // 复用池复位（评审 D-403/D-102）：思考卡手动开合记忆与正文
                    // 增量游标/块表随行身份切换整体归零——onReused 后角色已换新
                    // 值而 delegate 内部自由态还挂着上一行，必须显式重置；
                    // 行快照一并重注入（fork 锚随新行）
                    // qmllint disable missing-property
                    ListView.onReused: {
                        thinkingCard.resetForReuse()
                        mdb.resetForReuse()
                        if (assistantActionsLoader.item !== null
                                && assistantActionsLoader.item.row !== undefined)
                            assistantActionsLoader.item.row = assistantGate.rowSnapshot
                    }
                    // qmllint enable missing-property

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: assistantGate.hitActive
                        color: root.hitTint
                    }

                    Column {
                        id: assistantDel
                        width: parent.width
                        spacing: Theme.space4

                        ThinkingCard {
                            id: thinkingCard
                            width: parent.width
                            visible: assistantGate.thoughts !== ""
                            thoughts: assistantGate.thoughts
                            streaming: assistantGate.streaming
                        }
                        MarkdownBlocks {
                            id: mdb
                            width: parent.width
                            rowId: assistantGate.rowId
                            text: assistantGate.text
                            streaming: assistantGate.streaming
                            // R2 契约面：selectionController 守卫式注入（属性未落地
                            // no-op，落地即激活只读 TextEdit 注释模式）
                            Component.onCompleted: root.attachSelection(mdb)
                        }

                        // 流式光标：▍呼吸（reduced-motion 下静默常显）
                        Text {
                            visible: assistantGate.streaming
                            text: "▍"
                            color: Theme.primary
                            font.pixelSize: Theme.readingBase
                            OpacityAnimator on opacity {
                                from: 1
                                to: 0.15
                                duration: 500
                                loops: Animation.Infinite
                                running: assistantGate.streaming
                            }
                        }
                    }

                    // assistant 挂载点（评审 D-101 mitigation）：分叉命令排挂
                    // 正文之下（行快照经 onLoaded 注入，onReused 重注入）
                    // qmllint disable missing-property
                    Loader {
                        id: assistantActionsLoader
                        objectName: "assistantActionsHost"
                        y: assistantDel.height + 4
                        width: parent.width
                        active: root.rowActionsComp !== null && !assistantGate.folded
                        sourceComponent: root.rowActionsComp
                        onLoaded: {
                            if (item.row !== undefined)
                                item.row = assistantGate.rowSnapshot
                        }
                    }
                    // qmllint enable missing-property
                }
            }

            DelegateChoice {
                roleValue: "tool"

                // 门套（P3-H）：ToolCard 本体（展开泳道按其内部分派）+ 下方按种类的
                // 附加泳道——todo→TodoCard（整表清单）、agent→SubagentCard（task 工具行
                // 与子会话行配对的只读下钻）。泳道数据存行模型 metaJson（归约器落），
                // delegate 无自由状态，复用池安全。ToolCard 不改（本泳道无权）。
                Item {
                    id: toolGate
                    required property int index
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
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    readonly property var metaObj: {
                        try {
                            const parsed = JSON.parse(toolGate.metaJson || "{}")
                            return parsed !== null && typeof parsed === "object" ? parsed : {}
                        } catch (e) {
                            return {}
                        }
                    }
                    readonly property bool todoLane: toolKind === "todo"
                        && metaObj.todos !== undefined && metaObj.todos !== null
                    readonly property bool agentLane: toolKind === "agent"
                        && metaObj.pairSteps !== undefined && metaObj.pairSteps !== null
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : toolDel.height
                        + (todoCard.visible ? todoCard.height + 10 : 0)
                        + (agentCard.visible ? agentCard.height + 10 : 0)
                        + root.rowGap
                    visible: !folded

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
                        index: toolGate.index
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
                    }

                    // todo 泳道：整表清单渲染（latest-wins 全量覆盖由归约器完成）
                    TodoCard {
                        id: todoCard
                        x: 12
                        y: toolDel.height + 10
                        width: parent.width - 12
                        visible: toolGate.todoLane
                        itemsJson: JSON.stringify(toolGate.metaObj.todos || [])
                    }

                    // agent 泳道：配对子会话的只读迷你转录（终态快照 pairSteps，随
                    // subagent_end 整表写入；进行中的实时进度看 subagent 汇总行）
                    SubagentCard {
                        id: agentCard
                        x: 12
                        y: toolDel.height + 10
                            + (todoCard.visible ? todoCard.height + 10 : 0)
                        width: parent.width - 12
                        visible: toolGate.agentLane
                        stepsJson: JSON.stringify(toolGate.metaObj.pairSteps || [])
                        status: toolGate.toolStatus
                        pairLabel: String(toolGate.metaObj.subagentId || "")
                    }
                }
            }

            DelegateChoice {
                roleValue: "note"

                // 间距补偿门（D-103）：便签卡本体收进门内，根高含 rowGap
                Item {
                    id: noteGate
                    required property string text
                    required property string severity
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : noteFace.height + root.rowGap
                    visible: !folded

                    Rectangle {
                        id: noteFace
                        width: parent.width
                        height: noteText.implicitHeight + 16
                        radius: Theme.radiusControl
                        color: Theme.inset
                        border.width: 1
                        border.color: noteGate.severity === "error" ? Theme.destructive
                             : noteGate.severity === "warn" ? Theme.warn : Theme.borderColor

                        Rectangle {
                            anchors.fill: parent
                            z: -1
                            visible: noteGate.hitActive
                            color: root.hitTint
                            radius: parent.radius
                        }

                        Text {
                            id: noteText
                            x: 12
                            y: 8
                            width: parent.width - 24
                            text: noteGate.text
                            color: noteGate.severity === "warn" ? Theme.warn : Theme.info
                            font.pixelSize: Theme.uiSm
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "login"

                // 登录卡（OpenCode device flow）：行字段以 typed required 角色直传
                // LoginCard（避免新增 property var 行快照）；动作接 ThinkingPort
                // （mock/real 统一表面）；行高内容驱动 + 行距补偿。
                Item {
                    id: loginGate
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
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : loginCard.implicitHeight + root.rowGap
                    visible: !folded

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
                        onProviderSelect: (provider) => ThinkingPort.loginSelect(provider)
                        onApiKeySubmitted: (provider, key) =>
                            ThinkingPort.loginApiKey(provider, key)
                        onCancelRequested: () => ThinkingPort.loginCancel()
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
                    required property string rowId
                    required property string text
                    required property string toolName
                    required property string toolStatus
                    required property string childrenJson
                    required property string metaJson
                    required property bool open
                    required property bool folded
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
                    height: folded ? 0 : 32 + (open ? drill.height + 10 : 0) + root.rowGap
                    visible: !folded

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
                                font.pixelSize: Theme.uiSm
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: subDel.text
                                color: Theme.foreground
                                font.pixelSize: Theme.uiBase
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                                width: Math.max(0, subDel.width - 170)
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                text: qsTr("子代理 · %1 步").arg(subDel.subSteps.length)
                                color: subDel.toolStatus === "failed" ? Theme.destructive : Theme.faint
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
                            onClicked: subDel.ListView.view.model.setProperty(subDel.index, "open", !subDel.open)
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

            // P3-H todo 快照行（readTodos 同源恢复）：resume 后由 custom entry 重建的
            // 独立清单行，TodoCard 直渲染（整表 latest-wins，恒单行 upsert）
            DelegateChoice {
                roleValue: "todo"

                Item {
                    id: todoGate
                    required property string childrenJson
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : todoSnap.height + root.rowGap
                    visible: !folded

                    Rectangle {
                        anchors.fill: parent
                        anchors.bottomMargin: root.rowGap // D-103：染色不铺空隙带
                        z: -1
                        visible: todoGate.hitActive
                        color: root.hitTint
                        radius: Theme.radiusControl
                    }

                    TodoCard {
                        id: todoSnap
                        width: parent.width
                        itemsJson: todoGate.childrenJson
                    }
                }
            }

            DelegateChoice {
                roleValue: "workflow"

                // 染色门：Column 定位器不能挂 anchors 铺底矩形，外置 Item 门承载
                Item {
                    id: wfGate
                    required property string text
                    required property string childrenJson
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : wfDel.implicitHeight + root.rowGap
                    visible: !folded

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
                            font.pixelSize: Theme.uiBase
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
                    required property string kind
                    required property string text
                    required property bool folded
                    required property bool hit
                    required property int hitSeq
                    readonly property bool hitActive: hit && root.hitCursor === hitSeq
                    width: ListView.view ? ListView.view.width : 0
                    height: folded ? 0 : fallbackFace.height + root.rowGap
                    visible: !folded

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
                            font.pixelSize: Theme.uiSm
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                        }
                    }
                }
            }
        }
    }

    // 回到底部圆钮：离底 > 48px 且跟随权不在手才浮现
    Rectangle {
        anchors {
            right: parent.right
            bottom: parent.bottom
            margins: Theme.space7
        }
        width: 40
        height: 40
        radius: Theme.radiusFull
        visible: !root.follow && (list.contentHeight - list.contentY - list.height > 48)
        color: bottomMouse.containsMouse ? Theme.hover : Theme.popover
        opacity: bottomMouse.pressed ? 0.7 : 1
        border.width: 1
        border.color: Theme.borderColor

        Glyph {
            anchors.centerIn: parent
            name: "arrow-down"
            size: 16
            tint: bottomMouse.containsMouse ? Theme.primary : Theme.foreground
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

    // 轮导航侧轨：轮刻度 + 点击跳转（虚拟定位直达未实例化行）
    TurnNavigator {
        anchors {
            right: parent.right
            rightMargin: Theme.space1
            verticalCenter: parent.verticalCenter
        }
        height: Math.min(parent.height - 24, root.turnRows.length * 20 + 12)
        turns: root.turnRows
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
