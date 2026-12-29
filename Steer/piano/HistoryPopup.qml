pragma ComponentBehavior: Bound
import QtQuick
import QtCore
import QtQuick.Controls.Basic
import Steer

// HistoryPopup —— 历史会话重开弹层内容件（Composer 持 Popover 基座，UsageBubble
// 同构：底板 / 锚定 / 开合归宿主 Popover，本件只管清单与行裁决）：
// 列出 PianoLink.conversations（conversations.list 快照，最新在前），排除当前会话；
// 搜索框过滤（title/cwd 子串，大小写不敏感）；↑/↓ 移选、Enter 激活（焦点留搜索框），
// 点击行同路。行激活即宿主裁决（targetForRow）：
//   conversationKey 非空且页签在场（ShellStore.handleFor(key).sheetId === key——
//   handleFor 未登记 id 回 missingHandle 非 null，不能以 null 判在场）→
//   focusSheet(key)；否则 instantiate("piano", activeNodeNid, {workspaceRoot:
//   row.cwd, conversationId: row.conversationId}) 开新页签重开。裁决后收弹层。
// 行面：标题（无标题回落「无标题」）· cwd（家目录缩略 ~）· 模型；busy 行加
// 「运行中」徽标。相对时间不显示（ConversationSummary 无时间角色可读）。
// 数据投影：ModelPicker 同款 Instantiator + revision（QAbstractListModel 在 QML
// 无声明式行读取，此件是行投影边界）；过滤后的行数组喂 ListView（delegate
// required var modelData，BND-1 例外——行对象是本件投影产物非跨边界契约）。
// 隐高按「几何常量 × 行数」算术推出，不读子件布局结果（宿主是关闭态不 polish 的
// Popup，选边与封顶要在开弹前拿到可信隐尺寸，ModelPicker 同纪律）。
Item {
    id: root

    // 当前会话 id（Composer 注入）：命中行从清单排除（不重开正在查看的会话）
    property string currentConversationId: ""
    // 搜索过滤词（搜索框写入；开弹复位）
    property string filter: ""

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

    // ---- 尺寸算术（隐高不读布局）----
    readonly property int searchHeight: 30
    readonly property int rowHeight: 44
    readonly property int listMaxRows: 8
    readonly property int emptyHeight: 64
    readonly property int listNaturalHeight: root.visibleRows.length * root.rowHeight
    readonly property int listMaxHeight: root.listMaxRows * root.rowHeight
    implicitWidth: 380
    implicitHeight: root.searchHeight + Theme.space3
        + (root.visibleRows.length > 0
            ? Math.min(root.listNaturalHeight, root.listMaxHeight) : root.emptyHeight)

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

    // 行激活裁决：宿主键在册 → 聚焦既有页签；否则同工作区 + 会话 id 重开新页签
    function targetForRow(key, cid, cwd) {
        if (String(key) !== ""
                && ShellStore.handleFor(String(key)).sheetId === String(key))
            return { action: "focus", key: String(key) }
        return { action: "open", workspaceRoot: String(cwd),
            conversationId: String(cid) }
    }

    // 行激活：裁决落地（ShellStore 宿主操作）后收弹层；focus 落空也收——行点击
    // 已表达意图，不在此补开（页签可能刚被外部关闭）
    function openRow(row) {
        if (row === null || row === undefined) return
        const t = root.targetForRow(row.conversationKey, row.conversationId, row.cwd)
        if (t.action === "focus")
            ShellStore.focusSheet(t.key)
        else
            ShellStore.instantiate("piano", ShellStore.activeNodeNid,
                { workspaceRoot: t.workspaceRoot, conversationId: t.conversationId })
        root.closeRequested()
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

    // 键道（焦点留搜索框）：↑/↓ 移选越界夹取
    function moveSelection(delta) {
        const n = root.visibleRows.length
        if (n === 0) return
        list.currentIndex = Math.max(0, Math.min(n - 1, list.currentIndex + delta))
        list.positionViewAtIndex(list.currentIndex, ListView.Contain)
    }

    // Enter / 点击行同路：激活当前行
    function acceptCurrent() {
        if (list.currentIndex < 0 || list.currentIndex >= root.visibleRows.length)
            return
        root.openRow(root.visibleRows[list.currentIndex])
    }

    // 开弹复位（宿主 Popover.onAboutToShow 调）：过滤词不跨开关持久、拉一次会话清单。
    // 焦点在开弹后落搜索框（宿主 onOpened 调 focusSearch）
    function reset() {
        search.text = ""
        PianoLink.refreshConversations()
    }

    function focusSearch() {
        search.forceActiveFocus()
    }

    // 过滤 / 清单变化回顶：选中行重置、视口回顶（有意写点，BND-2——currentIndex
    // 的键道写点与列表刷新复位不可共存绑定）
    onVisibleRowsChanged: {
        list.currentIndex = 0
        list.contentY = 0
    }

    Item {
        id: panel
        anchors.fill: parent

        Column {
            anchors.fill: parent

            // 搜索框（ModelPicker 同款内衬/焦点边）
            TextField {
                id: search
                objectName: "historySearch"

                width: parent.width
                height: root.searchHeight
                placeholderText: qsTr("搜索会话或目录")
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiSm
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

            // 会话清单：过滤后行数组（保序）；↑/↓ 移选、Enter / 点击激活
            ListView {
                id: list
                objectName: "historyList"

                width: parent.width
                height: root.visibleRows.length > 0
                    ? Math.min(root.listNaturalHeight, root.listMaxHeight) : 0
                visible: root.visibleRows.length > 0
                clip: true
                interactive: false
                keyNavigationEnabled: false
                model: root.visibleRows
                Accessible.role: Accessible.List
                Accessible.name: qsTr("历史会话")

                ScrollBar.vertical: ScrollBar { }

                delegate: Item {
                    id: row

                    required property var modelData
                    required property int index

                    width: list.width
                    height: root.rowHeight
                    Accessible.role: Accessible.ListItem
                    Accessible.selectable: true
                    Accessible.selected: row.ListView.isCurrentItem
                    Accessible.name: root.rowTitle(row.modelData.title)
                        + " " + root.abbreviateCwd(row.modelData.cwd)

                    HoverHandler {
                        id: rowHover
                        cursorShape: Qt.PointingHandCursor
                    }
                    TapHandler {
                        onTapped: root.openRow(row.modelData)
                    }

                    Rectangle {
                        anchors.fill: parent
                        anchors.margins: Theme.space1
                        radius: Theme.radiusSmall
                        visible: row.ListView.isCurrentItem || rowHover.hovered
                        color: row.ListView.isCurrentItem ? Theme.accent : Theme.hover
                        border.color: Theme.borderColor
                        border.width: row.ListView.isCurrentItem ? 1 : 0
                    }

                    Column {
                        x: Theme.space3
                        width: parent.width - Theme.space3 * 2
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 2

                        Item {
                            width: parent.width
                            height: Math.max(titleText.implicitHeight, busyBadge.height)

                            Text {
                                id: titleText
                                width: parent.width - (busyBadge.visible
                                    ? busyBadge.width + Theme.space2 : 0)
                                text: root.rowTitle(row.modelData.title)
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiSm
                                font.weight: Theme.weightMedium
                                color: Theme.foreground
                                elide: Text.ElideRight
                            }

                            // 运行中徽标（busy 行）：右缘小旗
                            Rectangle {
                                id: busyBadge
                                objectName: "historyRowBusy"
                                anchors.right: parent.right
                                anchors.verticalCenter: parent.verticalCenter
                                width: busyText.implicitWidth + Theme.space3 * 2
                                height: 16
                                radius: Theme.radiusFull
                                visible: row.modelData.busy
                                color: Theme.brandTint
                                border.color: Theme.brand

                                Text {
                                    id: busyText
                                    anchors.centerIn: parent
                                    text: qsTr("运行中")
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.ui2xs
                                    color: Theme.primary
                                }
                            }
                        }

                        Text {
                            width: parent.width
                            text: root.abbreviateCwd(row.modelData.cwd)
                                + root.modelMetaSuffix(row.modelData)
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiXs
                            color: Theme.mutedForeground
                            elide: Text.ElideMiddle
                        }
                    }
                }
            }

            // 空态：无历史或过滤无命中
            Item {
                width: parent.width
                height: root.visibleRows.length > 0 ? 0 : root.emptyHeight
                visible: root.visibleRows.length === 0

                Text {
                    anchors.centerIn: parent
                    text: root.rows.length === 0 ? qsTr("没有历史会话")
                        : qsTr("没有匹配的会话")
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiXs
                    color: Theme.faint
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
