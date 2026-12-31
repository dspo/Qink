pragma ComponentBehavior: Bound
import QtQuick
import QtCore
import QtQuick.Controls.Basic
import Steer

// HistoryPopup —— 历史会话重开弹层内容件（Composer 持 Popover 基座，ModelPicker
// 同构：底板 / 锚定 / 开合归宿主 Popover，本件只管清单与行裁决）：
// 列出 PianoLink.conversations（conversations.list 快照，最新在前），排除当前会话；
// 搜索框过滤（title/cwd 子串，大小写不敏感）；↑/↓ 移选、Enter 激活（焦点留搜索框），
// 点击行同路。行激活即宿主裁决（targetForRow）：
//   conversationKey 非空且页签在场（ShellStore.handleFor(key).sheetId === key——
//   handleFor 未登记 id 回 missingHandle 非 null，不能以 null 判在场）→
//   focusSheet(key)；否则 instantiateWithId("piano", activeNodeNid, key, {workspaceRoot:
//   row.cwd, conversationId: row.conversationId}) 开新页签重开（不变量
//   sheetId == piano.meta.key）；无键老会话 → instantiate 铸新键并绑定。裁决后收弹层。
// 行面：标题（无标题回落「无标题」）· cwd（家目录缩略 ~）· 模型；busy 行加
// 「运行中」徽标。相对时间不显示（ConversationSummary 无时间角色可读）。
// 数据投影：ModelPicker 同款 Instantiator + revision（QAbstractListModel 在 QML
// 无声明式行读取，此件是行投影边界）；过滤后的行数组喂 Repeater + Column
//（≤8 行无虚拟化收益；ScrollView 负责视口帽内滚动与键盘选中跟随）。
// 几何单源：TextMetrics 实测行高推导 searchHeight/rowHeight/emptyHeight；关闭态
// 隐高只由常量/行数算出（不读 parent.height，供 Popover 选边/封顶）；开态视口才
// 按 parent.height - searchHeight - columnSpacing 收缩。
Item {
    id: root

    // 当前会话 id（Composer 注入）：命中行从清单排除（不重开正在查看的会话）
    property string currentConversationId: ""
    // 搜索过滤词（搜索框写入；开弹复位）
    property string filter: ""
    // 键盘选中行（Repeater 自维护；不依赖 ListView.isCurrentItem）
    property int currentIndex: 0

    // 行已激活（裁决已落地），请宿主收弹层
    signal closeRequested()

    // ---- 行投影（ModelPicker 同款：Instantiator 持类型化行对象，revision 是目录
    // 变化的缓存序号——count 不变的变化也触发重投影）----
    property int revision: 0

    readonly property list<var> rows: root.revision >= 0 ? root.collectRows() : []
    readonly property list<var> visibleRows: root.visibleRowsOf(root.filter)

    Instantiator {
        id: rowCache
        model: PianoLink.conversations

        delegate: QtObject {
            required property string conversationKey
            required property string conversationId
            required property string title
            required property string cwd
            required property bool busy
            required property string modelProvider
            required property string modelId
        }
    }

    Connections {
        target: PianoLink.conversations

        function onDataChanged() { root.revision++ }
        function onLayoutChanged() { root.revision++ }
        function onRowsMoved() { root.revision++ }
        function onRowsInserted() { root.revision++ }
        function onRowsRemoved() { root.revision++ }
        function onModelReset() { root.revision++ }
    }

    // ---- 尺寸几何单源（TextMetrics 实测行高 + padding 推导；与 delegate 同字体档）----
    readonly property string rulerSample: "Ag上下文"
    TextMetrics {
        id: titleRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        font.weight: Theme.weightMedium
        text: root.rulerSample
    }
    TextMetrics {
        id: metaRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        font.weight: Theme.weightRegular
        text: root.rulerSample
    }
    TextMetrics {
        id: searchRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        font.weight: Theme.weightRegular
        text: root.rulerSample
    }
    TextMetrics {
        id: emptyRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: root.rulerSample
    }

    readonly property int titleLineHeight: Math.ceil(titleRuler.height)
    readonly property int metaLineHeight: Math.ceil(metaRuler.height)
    readonly property int searchLineHeight: Math.ceil(searchRuler.height)
    readonly property int searchHeight: Math.max(30, searchLineHeight + 12)
    readonly property int rowPaddingV: 5
    readonly property int rowHeight: titleLineHeight + Theme.space1 + metaLineHeight
        + rowPaddingV * 2
    readonly property int busyBadgeHeight: Math.max(20, metaLineHeight + 4)
    readonly property int listMaxRows: 8
    readonly property int emptyHeight: Math.max(64, Math.ceil(emptyRuler.height)
        + Theme.space5 * 2)
    readonly property int columnSpacing: Theme.space3
    readonly property int listNaturalHeight: root.visibleRows.length * root.rowHeight
    readonly property int listMaxHeight: root.listMaxRows * root.rowHeight
    implicitWidth: 380
    // 关闭态可读的隐高：只由常量/行数算出（无 parent.height；Popover 选边/封顶用）
    implicitHeight: root.searchHeight + root.columnSpacing
        + (root.visibleRows.length > 0
            ? Math.min(root.listNaturalHeight, root.listMaxHeight) : root.emptyHeight)

    // 开态实际视口（才读 parent.height）：Popover 被 sideRoom 封顶后列表随可用高度收缩
    readonly property real availableListHeight: parent
        ? Math.max(0, parent.height - root.searchHeight - root.columnSpacing) : 0
    readonly property real listViewportHeight: root.visibleRows.length > 0
        ? root.clampedViewport(root.listNaturalHeight, root.listMaxHeight,
                               root.availableListHeight) : 0
    readonly property real emptyViewportHeight: root.visibleRows.length === 0
        ? root.clampedViewport(root.emptyHeight, root.emptyHeight,
                               root.availableListHeight) : 0

    function clampedViewport(naturalHeight, maxHeight, availableHeight) {
        return Math.max(0, Math.min(naturalHeight, maxHeight, availableHeight))
    }

    // ---- 纯函数面（qmltest 断言）----

    // 行标题回落：无标题行显「无标题」
    function rowTitle(title) {
        const t = String(title)
        return t !== "" ? t : qsTr("无标题")
    }

    // cwd 缩略：家目录前缀（含整段命中）换「~」，仅展示不改数据
    function abbreviateCwd(cwd) {
        const home = String(StandardPaths.writableLocation(StandardPaths.HomeLocation))
            .replace(/\/$/, "")
        const path = String(cwd)
        const inside = home !== "" && path.indexOf(home) === 0
            && (path.length === home.length || path.charAt(home.length) === "/")
        return inside ? "~" + path.slice(home.length) : path
    }

    // 行模型标签：provider · modelId，缺一段只显另一段（双空 = 不占位）
    function rowModelLabel(provider, modelId) {
        const p = String(provider)
        const m = String(modelId)
        if (m === "") return p
        if (p === "") return m
        return p + " \u00b7 " + m
    }

    // 过滤命中（大小写不敏感子串：标题 / cwd 并集；空词全收）
    function matchesFilter(needle, title, cwd) {
        const q = String(needle).trim().toLowerCase()
        if (q === "") return true
        return String(title).toLowerCase().indexOf(q) >= 0
            || String(cwd).toLowerCase().indexOf(q) >= 0
    }

    // 当前会话命中（sheet 注入 id 与行 conversationId 相等且非空）
    function isCurrent(row) {
        return root.currentConversationId !== ""
            && String(row.conversationId) === root.currentConversationId
    }

    // 可见行（保序）：排除当前会话 + 子串过滤；filter / rows 变化经绑定追踪
    function visibleRowsOf(f) {
        const out = []
        for (let i = 0; i < root.rows.length; i++) {
            const r = root.rows[i]
            if (!root.isCurrent(r) && root.matchesFilter(f, r.title, r.cwd))
                out.push(r)
        }
        return out
    }

    // 行激活裁决：宿主键在册 → 聚焦既有页签；否则同工作区 + 会话 id 重开新页签。
    // 已有会话键（非空）直接当作新 sheetId（不变量 sheetId == piano.meta.key）；
    // 无键老会话/fork 保留现状：铸新 sheetId 并在 attach 时绑新键。
    function targetForRow(key, cid, cwd) {
        const keyText = String(key)
        if (keyText !== ""
                && ShellStore.handleFor(keyText).sheetId === keyText)
            return { action: "focus", key: keyText }
        return { action: "open", sheetId: keyText, workspaceRoot: String(cwd),
            conversationId: String(cid) }
    }

    // 行激活：裁决落地（ShellStore 宿主操作）后收弹层；focus 落空也收——行点击
    // 已表达意图，不在此补开（页签可能刚被外部关闭）
    function openRow(row) {
        if (row === null || row === undefined) return
        const t = root.targetForRow(row.conversationKey, row.conversationId, row.cwd)
        if (t.action === "focus") ShellStore.focusSheet(t.key)
        else root.openRowTarget(t)
        root.closeRequested()
    }
    function openRowTarget(t) {
        if (t.sheetId !== "") ShellStore.instantiateWithId("piano", ShellStore.activeNodeNid, t.sheetId,
            { workspaceRoot: t.workspaceRoot, conversationId: t.conversationId })
        else ShellStore.instantiate("piano", ShellStore.activeNodeNid,
            { workspaceRoot: t.workspaceRoot, conversationId: t.conversationId })
    }

    // Instantiator delegate 的 required 角色在 qmllint 6.12.1 不可推断（objectAt
    // 动态类型；运行时语义由 qmltest 钉住）——局部 disable
    // qmllint disable missing-property
    function collectRows() {
        const out = []
        for (let i = 0; i < rowCache.count; i++) {
            const r = rowCache.objectAt(i)
            out.push({ conversationKey: r.conversationKey,
                conversationId: r.conversationId, title: r.title, cwd: r.cwd,
                busy: r.busy, modelProvider: r.modelProvider, modelId: r.modelId })
        }
        return out
    }
    // qmllint enable missing-property

    // 行顶边（断言/键盘滚动共用）
    function rowTop(index) {
        return index * root.rowHeight
    }

    // 给定视口与内容高，返回让第 index 行完整入视口的目标 contentY（纯函数，可测）
    function scrollTargetFor(index, viewTop, viewHeight, contentHeight) {
        if (index < 0 || viewHeight <= 0) return viewTop
        const rowStart = root.rowTop(index)
        const rowEnd = rowStart + root.rowHeight
        if (rowStart < viewTop) return rowStart
        if (rowEnd > viewTop + viewHeight)
            return Math.min(rowEnd - viewHeight, Math.max(0, contentHeight - viewHeight))
        return viewTop
    }

    // 键盘选中行滚入视口：ScrollView.contentItem 是 Flickable（无 positionViewAtIndex）
    // qmllint disable missing-property
    function ensureCurrentVisible() {
        if (root.currentIndex < 0 || root.currentIndex >= root.visibleRows.length)
            return
        const flick = listScroll.contentItem
        if (!flick) return
        const target = root.scrollTargetFor(root.currentIndex, flick.contentY,
            listScroll.height, flick.contentHeight)
        if (flick.contentY !== target) flick.contentY = target
    }

    function resetScroll() {
        const flick = listScroll.contentItem
        if (flick) flick.contentY = 0
    }
    // qmllint enable missing-property

    // 键道（焦点留搜索框）：↑/↓ 移选越界夹取
    function moveSelection(delta) {
        const n = root.visibleRows.length
        if (n === 0) return
        root.currentIndex = Math.max(0, Math.min(n - 1, root.currentIndex + delta))
        root.ensureCurrentVisible()
    }

    // Enter / 点击行同路：激活当前行
    function acceptCurrent() {
        if (root.currentIndex < 0 || root.currentIndex >= root.visibleRows.length)
            return
        root.openRow(root.visibleRows[root.currentIndex])
    }

    // 开弹复位（宿主 Popover.onAboutToShow 调）：过滤词不跨开关持久、拉一次会话清单。
    // 焦点在开弹后落搜索框（宿主 onOpened 调 focusSearch）
    function reset() {
        search.text = ""
        root.currentIndex = 0
        root.resetScroll()
        PianoLink.refreshConversations()
    }

    function focusSearch() {
        search.forceActiveFocus()
    }

    // 过滤 / 清单变化回顶：选中行重置、视口回顶（有意写点——currentIndex 的键道
    // 写点与列表刷新复位不可共存绑定）
    onVisibleRowsChanged: {
        root.currentIndex = 0
        Qt.callLater(function() { root.resetScroll() })
    }

    Item {
        id: panel
        anchors.fill: parent

        Column {
            id: column
            anchors.fill: parent
            spacing: root.columnSpacing

            // 搜索框（ModelPicker 同款内衬/焦点边）
            TextField {
                id: search
                objectName: "historySearch"

                width: parent.width
                height: root.searchHeight
                placeholderText: qsTr("搜索会话或目录")
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("搜索会话或目录")
                onTextChanged: root.filter = text
                Keys.onPressed: (event) => {
                    if (event.key === Qt.Key_Up) {
                        root.moveSelection(-1)
                        event.accepted = true
                    } else if (event.key === Qt.Key_Down) {
                        root.moveSelection(1)
                        event.accepted = true
                    }
                }
                onAccepted: root.acceptCurrent()
                background: Rectangle {
                    color: Theme.inset
                    radius: Theme.radiusControl
                    border.color: search.activeFocus ? Theme.primary : Theme.borderColor
                }
            }

            // 清单/空态共用一个内容区：Column 只有「搜索框 + 内容区」两子件，
            // spacing 恒一处，隐高算术与真实布局一致。
            Item {
                id: contentArea
                width: parent.width
                height: root.visibleRows.length > 0
                    ? root.listViewportHeight : root.emptyViewportHeight

                ScrollView {
                    id: listScroll
                    objectName: "historyList"
                    anchors.fill: parent
                    visible: root.visibleRows.length > 0
                    clip: true
                    contentWidth: availableWidth
                    ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
                    ScrollBar.vertical: ScrollBar { }

                Column {
                    id: listColumn

                    width: listScroll.width

                    Repeater {
                        model: root.visibleRows

                        delegate: Item {
                            id: row

                            required property var modelData
                            required property int index
                            readonly property bool selected: root.currentIndex === row.index
                            property bool hovered: false

                            width: listColumn.width
                            height: root.rowHeight
                            Accessible.role: Accessible.ListItem
                            Accessible.selectable: true
                            Accessible.selected: row.selected
                            Accessible.name: root.rowTitle(row.modelData.title)
                                + " " + root.abbreviateCwd(row.modelData.cwd)

                            HoverHandler {
                                cursorShape: Qt.PointingHandCursor
                                onHoveredChanged: row.hovered = hovered
                            }
                            TapHandler {
                                onTapped: root.openRow(row.modelData)
                            }

                            Rectangle {
                                anchors.fill: parent
                                anchors.margins: Theme.space1
                                radius: Theme.radiusSmall
                                visible: row.selected || row.hovered
                                color: row.selected ? Theme.accent : Theme.hover
                                border.color: Theme.borderColor
                                border.width: row.selected ? 1 : 0
                            }

                            Column {
                                x: Theme.space3
                                width: parent.width - Theme.space3 * 2
                                anchors.verticalCenter: parent.verticalCenter
                                spacing: Theme.space1

                                Item {
                                    width: parent.width
                                    height: Math.max(root.titleLineHeight, busyBadge.height)

                                    Text {
                                        id: titleText
                                        width: parent.width - (busyBadge.visible
                                            ? busyBadge.width + Theme.space2 : 0)
                                        // 标题恒单行：超出宽度的尾部用 … 收尾（隐式高度按
                                        // TextMetrics 行高取整，不随内容换行撑高行）
                                        height: root.titleLineHeight
                                        wrapMode: Text.NoWrap
                                        maximumLineCount: 1
                                        elide: Text.ElideRight
                                        text: root.rowTitle(row.modelData.title)
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        font.weight: Theme.weightMedium
                                        color: Theme.foreground
                                    }

                                    // 运行中徽标（busy 行）：右缘小旗
                                    Rectangle {
                                        id: busyBadge
                                        objectName: "historyRowBusy"
                                        anchors.right: parent.right
                                        anchors.verticalCenter: parent.verticalCenter
                                        width: busyText.implicitWidth + Theme.space3 * 2
                                        height: root.busyBadgeHeight
                                        radius: Theme.radiusFull
                                        visible: row.modelData.busy
                                        color: Theme.brandTint
                                        border.color: Theme.brand

                                        Text {
                                            id: busyText
                                            anchors.centerIn: parent
                                            text: qsTr("运行中")
                                            font.family: PianoTokens.sans
                                            font.pixelSize: Theme.uiLg
                                            color: Theme.primary
                                        }
                                    }
                                }

                                Text {
                                    width: parent.width
                                    text: root.abbreviateCwd(row.modelData.cwd)
                                        + root.modelMetaSuffix(row.modelData)
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    font.weight: Theme.weightRegular
                                    color: Theme.mutedForeground
                                    elide: Text.ElideMiddle
                                }
                            }
                        }
                    }
                }
            }

                // 空态：无历史或过滤无命中（开态按剩余高度收缩；不盖过搜索框）
                Item {
                    id: emptyBlock
                    objectName: "historyEmpty"
                    width: parent.width
                    height: parent.height
                    visible: root.visibleRows.length === 0

                    Text {
                        anchors.centerIn: parent
                        text: root.rows.length === 0 ? qsTr("没有历史会话")
                            : qsTr("没有匹配的会话")
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        color: Theme.faint
                    }
                }
            }
        }
    }

    // 元信息尾段：模型标签非空时随 cwd 展示
    function modelMetaSuffix(row) {
        const label = root.rowModelLabel(row.modelProvider, row.modelId)
        return label !== "" ? " \u00b7 " + label : ""
    }
}
