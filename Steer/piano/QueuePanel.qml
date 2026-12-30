pragma ComponentBehavior: Bound
import QtQuick
import QtQml
import QtQuick.Controls
import QtQuick.Layouts
import Steer

// 暂存（待发）消息面板（pi-app StagingRows 同款）：堆放在 Composer 上方、逐行恒可见，
// 无折叠/无芯片摘要/无行内编辑。数据面直绑 PianoInboxModel（pi.inbox.items → 排队
// 提交行，角色 submissionId/mode/text/hasImages 即 durable 原词）：
//   头部：暂存 · N +「已暂停」徽标（paused：空闲但条目在栏——abort 后 onAbort:"keep"
//         的条目，不自动发送）+ 清空
//   行：抓柄（拖拽同泳道重排）→ 队首圆点（index===0 高亮）→ 单行正文（elide +
//       ToolTip；点击=编辑移回 composer）→ 图片角标 → 行尾四钮
//       （引导开关 / 编辑 / 立即发送 / 移除；write 行仅「移除」，正文不可点击编辑）
//   泳道分隔线：泳道交界处在 2px 行距内画 1px 线（不占行步长）
//   入列闪光：面板级 fresh id 差分 + 600ms 行底色淡出（Theme.reduceMotion 时不做）
//
// 泳道映射（durable 原词 → 面板泳道）：mode "steer" → steering；"followUp" →
// follow_up；"write" → write（A4 起入面板：上下文写入——排队的 pi.reset / 压缩摘要
// 等 entry 写入，非文件写入）。协议 InboxEdit 无 write 编辑动词（setMode 跳过
// write，send-now 只重放文本），故 write 行只留「移除」（cancel 对任意提交 id
// 可用）且不可拖拽重排；行文 = 摘要（reset 的 handoff 文本）否则 kind 标签。
// write 行 kind/summary 读模型角色 entryKind/summary，旧模型（无角色）回落
// Q_INVOKABLE entryKindOf/summaryOf，两者皆无则行文回落「写入」标签（面板照常渲染）。
// 面板不持业务状态（拖拽视觉态除外：
// 松手保留至模型回流、400ms 超时兜底；不乐观本地重排）。拖拽落点/重排/分隔线/
// 闪光差分逻辑在 C++ QueueReorderLogic（QML 卫生门禁；泳道尾一律锚到首个更高秩
// 泳道行之前——move 协议的空 beforeId 是追加队尾）；行投影（Instantiator 类型化行
// 对象 → 行 map）是 QAbstractListModel 在 QML 无声明式行读取的唯一边界。
Item {
    id: root

    // 收件箱模型（sheet 注入：conversation.inbox）
    property PianoInboxModel inbox: null
    // 已暂停（sheet 派生：!busy && inbox.count > 0）：仅徽标语义
    property bool paused: false

    // ---- 行投影（泳道含在 map 内：QueueReorderLogic 以 lane 字段判泳道）----
    // revision 是模型行集变化的缓存序号：count 不变的变化（dataChanged / rowsMoved /
    // layoutChanged / reset）与等行数换模型不触发任何行对象 NOTIFY 之外的绑定依赖，
    // 投影靠它重算（Instantiator 先于本 Connections 建连，delegate 已更新再投影）。
    property int revision: 0

    readonly property list<var> items: root.revision >= 0 ? root.collectRows() : []

    onInboxChanged: root.revision++

    Instantiator {
        id: rowCache
        model: root.inbox

        delegate: QtObject {
            required property string submissionId
            required property string mode
            required property string text
            required property bool hasImages
            // write 行 kind/summary 角色：required 直接声明会在旧模型（无此角色）
            // 上建败 delegate，经 model 对象动态读——角色缺席时取值为空串
            required property QtObject model
            // qmllint disable missing-property
            readonly property string entryKind: "entryKind" in model
                ? String(model.entryKind) : ""
            readonly property string summary: "summary" in model
                ? String(model.summary) : ""
            // qmllint enable missing-property
        }
    }

    Connections {
        target: root.inbox

        function onDataChanged() { root.revision++ }
        function onLayoutChanged() { root.revision++ }
        function onRowsMoved() { root.revision++ }
        function onRowsInserted() { root.revision++ }
        function onRowsRemoved() { root.revision++ }
        function onModelReset() { root.revision++ }
    }

    // Instantiator delegate 的 required 角色在 qmllint 6.12.1 不可推断
    //（objectAt 动态类型；运行时语义由 qmltest 钉住）——局部 disable
    // qmllint disable missing-property
    function collectRows() {
        const out = []
        for (let i = 0; i < rowCache.count; i++) {
            const r = rowCache.objectAt(i)
            out.push(root.rowMap(r))
        }
        return out
    }

    function rowMap(r) {
        const write = r.mode === "write"
        return { id: r.submissionId, mode: r.mode, text: r.text, hasImages: r.hasImages,
            entryKind: write ? root._entryKindOf(r) : "",
            summary: write ? root._summaryOf(r) : "",
            lane: write ? "write" : r.mode === "steer" ? "steering" : "follow_up" }
    }

    // write 行 kind/summary 取值：模型角色优先，缺席（旧模型）回落 Q_INVOKABLE，
    // 两者皆无 → 空串（行文回落「写入」标签）
    function _entryKindOf(r) {
        if (r.entryKind !== "") return String(r.entryKind)
        if (root.inbox === null || typeof root.inbox.entryKindOf !== "function") return ""
        return String(root.inbox.entryKindOf(r.submissionId) || "")
    }

    function _summaryOf(r) {
        if (r.summary !== "") return String(r.summary)
        if (root.inbox === null || typeof root.inbox.summaryOf !== "function") return ""
        return String(root.inbox.summaryOf(r.submissionId) || "")
    }
    // qmllint enable missing-property

    // ---- 拖拽态（视觉）----
    property string dragId: ""
    property int dragIndex: -1
    // "idle" | "drag"（指针按住拖拽）| "commit"（松手等模型回流/400ms 兜底）
    property string dragPhase: "idle"
    property int indicatorIndex: -1
    property string dropBeforeId: ""
    property bool dropChanged: false
    readonly property bool dragging: root.dragPhase !== "idle"

    // ---- 入列闪光（显式 JSON 字符串承载，不新增 property var）----
    property string seenIdsJson: "[]"
    property string flashIdsJson: "[]"
    property bool _flashReady: false

    // ---- 尺寸常量 ----
    readonly property real headerHeight: 24
    readonly property real rowHeight: 32
    readonly property int rowSpacing: Theme.space1
    readonly property real rowStride: root.rowHeight + root.rowSpacing
    readonly property real rowsHeight: root.items.length > 0
        ? root.items.length * root.rowHeight + (root.items.length - 1) * root.rowSpacing : 0
    readonly property int laneBoundary: QueueReorderLogic.laneBoundaryIndex(root.items)
    // write 泳道首行平面 index（无 write 行 = -1）：write 分隔线与重排钳制用
    readonly property int writeLaneStart: QueueReorderLogic.laneStartIndex(root.items, "write")

    signal editRequested(string id)
    signal removeRequested(string id)
    signal modeChangeRequested(string id, string mode)
    signal reorderRequested(string id, string beforeId)
    signal sendNowRequested(string id)
    signal returnToInput()
    function focusHead(id: string) {
        const head = queueRows.itemAt(0)
        if (head && root.items.length && String(root.items[0].id) === id)
            head.forceActiveFocus(Qt.OtherFocusReason)
    }
    signal clearRequested()

    implicitWidth: 400
    implicitHeight: Theme.space1 * 2 + root.headerHeight + root.rowsHeight
    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("暂存消息（%1 条）").arg(root.items.length)

    onItemsChanged: root._handleItemsChanged()
    Component.onCompleted: {
        root._registerSeen()
        root._flashReady = true
    }

    // 模型回流：拖拽中（或 commit 等回流）一律复位拖拽视觉（delegate 重建下
    // DragHandler.onActiveChanged(false) 不保证触发，A1）；随后刷新入列闪光差分。
    function _handleItemsChanged() {
        if (root.dragPhase !== "idle")
            root.cancelDrag()
        root._syncFlash()
    }

    function _registerSeen() {
        root.seenIdsJson = QueueReorderLogic.mergeSeenIdsJson("[]", root.items)
    }

    function _syncFlash() {
        if (!root._flashReady)
            return
        const fresh = QueueReorderLogic.freshIdsJson(root.seenIdsJson, root.items)
        root.seenIdsJson = QueueReorderLogic.mergeSeenIdsJson(root.seenIdsJson, root.items)
        if (root.paused || fresh === "[]")
            return
        root.flashIdsJson = fresh
        flashTimer.restart()
    }

    function beginDrag(id, index) {
        root.dragId = String(id)
        root.dragIndex = index
        root.dragPhase = "drag"
        root.dropChanged = false
        root.dropBeforeId = ""
        root.indicatorIndex = index
    }

    function updateDrag(sceneY) {
        const y = rowsColumn.mapFromItem(null, 0, sceneY).y
        const r = QueueReorderLogic.resolveDrop(root.items, root.dragId, y, root.rowStride)
        root.dropBeforeId = String(r.beforeId)
        root.indicatorIndex = Number(r.indicatorIndex)
        root.dropChanged = Boolean(r.changed)
    }

    function endDrag() {
        if (root.dragPhase !== "drag") return
        if (!root.dropChanged || root.dropBeforeId === root.dragId) {
            root.cancelDrag()
            return
        }
        root.reorderRequested(root.dragId, root.dropBeforeId)
        root.dragPhase = "commit"
        commitWatch.restart()
    }

    function cancelDrag() {
        root.dragPhase = "idle"
        root.dragId = ""
        root.dragIndex = -1
        root.indicatorIndex = -1
        root.dropBeforeId = ""
        root.dropChanged = false
        commitWatch.stop()
    }

    function stepMove(id, delta) {
        const before = QueueReorderLogic.stepBeforeId(root.items, String(id), delta)
        if (before !== String(id))
            root.reorderRequested(String(id), before)
    }

    function _modeLabel(mode) {
        return mode === "steer" ? qsTr("引导") : qsTr("排队")
    }

    // write 行 kind 标签：已知 kind 走映射（qsTr 收字面量），未知 kind 原样展示，
    // kind 缺席（旧模型/裸 write 项）回落泳道标签「写入」
    function _kindLabel(kind) {
        if (kind === "pi.reset") return qsTr("重置上下文")
        if (kind === "pi.compaction") return qsTr("压缩摘要")
        if (kind !== "") return kind
        return qsTr("写入")
    }

    Timer {
        id: flashTimer
        interval: 600
        onTriggered: root.flashIdsJson = "[]"
    }

    // 松手后保留拖拽视觉至模型回流；400ms 超时兜底复位
    Timer {
        id: commitWatch
        interval: 400
        onTriggered: root.cancelDrag()
    }

    // ---- 头部：暂存 · N + 已暂停徽标 + 清空 ----
    Item {
        id: header
        x: 4
        y: Theme.space1
        width: parent.width - 8
        height: root.headerHeight

        Row {
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space3

            Text {
                text: qsTr("暂存 · %1").arg(root.items.length)
                color: Theme.mutedForeground
                font.family: PianoTokens.mono
                font.pixelSize: Theme.uiXs
                textFormat: Text.PlainText
                anchors.verticalCenter: parent.verticalCenter
            }

            Rectangle {
                id: pausedBadge
                objectName: "queuePausedBadge"
                visible: root.paused
                width: pausedLabel.implicitWidth + 12
                height: 16
                radius: Theme.radiusFull
                color: "transparent"
                border.width: 1
                border.color: Qt.alpha(Theme.warn, 0.4)
                anchors.verticalCenter: parent.verticalCenter

                Text {
                    id: pausedLabel
                    anchors.centerIn: parent
                    text: qsTr("已暂停")
                    color: Theme.warn
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.ui2xs
                    textFormat: Text.PlainText
                }
                HoverHandler { id: pausedHover }
                ToolTip.visible: pausedHover.hovered
                ToolTip.delay: 400
                ToolTip.text: qsTr("停止后保留的条目不会自动发送")
                Accessible.role: Accessible.StaticText
                Accessible.name: qsTr("已暂停：停止后保留的条目不会自动发送")
            }
        }

        Item {
            id: clearBtn
            objectName: "queueClearButton"
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            width: clearLabel.implicitWidth + 8
            height: 18
            opacity: clearMouse.pressed ? 0.6 : 1
            activeFocusOnTab: true
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("清空")
            Accessible.onPressAction: root.clearRequested()
            Keys.onReturnPressed: root.clearRequested()
            Keys.onEnterPressed: root.clearRequested()
            Keys.onSpacePressed: root.clearRequested()

            Rectangle {
                anchors.fill: parent
                anchors.margins: -2
                radius: Theme.radiusSmall
                color: "transparent"
                border.width: clearBtn.activeFocus ? 2 : 0
                border.color: Theme.primary
            }
            Text {
                id: clearLabel
                anchors.centerIn: parent
                text: qsTr("清空")
                color: clearMouse.containsMouse ? Theme.foreground : Theme.mutedForeground
                font.family: PianoTokens.mono
                font.pixelSize: Theme.uiXs
                textFormat: Text.PlainText
            }
            MouseArea {
                id: clearMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.clearRequested()
            }
        }
    }

    // ---- 行列表（逐行堆放；无滚动、无高度预算）----
    Item {
        id: rowsHost
        x: 4
        y: Theme.space1 * 2 + root.headerHeight
        width: parent.width - 8
        height: root.rowsHeight

        Column {
            id: rowsColumn
            objectName: "queueRowsColumn"
            x: 0
            y: 0
            width: parent.width
            spacing: root.rowSpacing

            Repeater {
                id: queueRows
                model: root.items

                Rectangle {
                    id: row
                    required property var modelData
                    required property int index
                    readonly property string rowId: String(modelData.id || "")
                    readonly property string rowText: String(modelData.text || "")
                    readonly property string rowMode: String(modelData.mode || "followUp")
                    readonly property bool rowHasImages: modelData.hasImages === true
                    readonly property bool rowWrite: row.rowMode === "write"
                    readonly property string rowKind: String(modelData.entryKind || "")
                    readonly property string rowSummary: String(modelData.summary || "")
                    // write 行文案 = 摘要（reset 的 handoff 文本）否则 kind 标签
                    readonly property string rowDisplayText: row.rowWrite
                        ? (row.rowSummary !== "" ? row.rowSummary : root._kindLabel(row.rowKind))
                        : row.rowText
                    readonly property bool flashing: QueueReorderLogic.isFlashing(
                        root.flashIdsJson, row.rowId)
                    readonly property bool activeDrag: root.dragging && root.dragId === row.rowId

                    objectName: "queueRow_" + index
                    width: parent.width
                    height: root.rowHeight
                    radius: 0
                    Keys.onEscapePressed: root.returnToInput()
                    Keys.onReturnPressed: row.confirm()
                    Keys.onEnterPressed: row.confirm()
                    function confirm() {
                        if (!row.rowWrite && !row.rowHasImages)
                            root.sendNowRequested(row.rowId)
                    }
                    Accessible.role: Accessible.ListItem
                    Accessible.name: row.rowWrite ? row.rowDisplayText
                        : qsTr("暂存消息：%1").arg(row.rowText)
                    border.width: activeFocus ? 1 : 0
                    border.color: Theme.primary
                    color: row.activeDrag || activeFocus ? Theme.raised
                        : (rowHover.hovered ? Theme.hover : "transparent")
                    opacity: row.activeDrag ? 0.5 : 1

                    HoverHandler { id: rowHover }

                    // 入列闪光：行底色叠层 600ms 淡出；reduceMotion 时不做
                    Rectangle {
                        id: flashFace
                        anchors.fill: parent
                        radius: Theme.radiusControl
                        color: Qt.alpha(Theme.primary, 0.12)
                        visible: row.flashing && !Theme.reduceMotion
                        opacity: 0
                        NumberAnimation on opacity {
                            running: row.flashing && !Theme.reduceMotion
                            from: 1
                            to: 0
                            duration: 600
                            easing.type: Easing.OutQuad
                        }
                    }

                    RowLayout {
                        anchors.fill: parent
                        spacing: Theme.space2

                        // 抓柄：拖拽重排（同泳道；DragHandler 阈值显式，单击不进入拖拽视觉）；
                        // write 行不可重排（协议无 write 编辑动词）
                        Item {
                            id: grip
                            objectName: "queueGrip_" + row.index
                            Layout.preferredWidth: 18
                            Layout.fillHeight: true
                            enabled: !row.rowWrite && root.items.length > 1
                                && root.dragPhase !== "commit"
                            activeFocusOnTab: enabled
                            opacity: enabled ? 1 : 0.4
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("拖动排序：%1").arg(row.rowText)
                            Accessible.onPressAction: root.stepMove(row.rowId, -1)

                            HoverHandler {
                                id: gripHover
                                cursorShape: gripDrag.active || root.dragPhase === "drag"
                                    ? Qt.ClosedHandCursor : Qt.OpenHandCursor
                            }
                            Glyph {
                                anchors.centerIn: parent
                                name: "grip-vertical"
                                size: 14
                                tint: gripHover.hovered || grip.activeFocus || row.activeDrag
                                    ? Theme.primary : Theme.faint
                            }
                            DragHandler {
                                id: gripDrag
                                target: null
                                enabled: grip.enabled
                                dragThreshold: 6
                                grabPermissions: PointerHandler.CanTakeOverFromAnything
                                onActiveChanged: {
                                    if (active)
                                        root.beginDrag(row.rowId, row.index)
                                    else
                                        root.endDrag()
                                }
                                onCentroidChanged: {
                                    if (active)
                                        root.updateDrag(gripDrag.centroid.scenePosition.y)
                                }
                            }
                            Keys.onUpPressed: root.stepMove(row.rowId, -1)
                            Keys.onDownPressed: root.stepMove(row.rowId, 1)
                        }

                        // 队首圆点：仅 index===0 高亮（下一个投递语义）
                        Rectangle {
                            Layout.preferredWidth: 6
                            Layout.preferredHeight: 6
                            Layout.alignment: Qt.AlignVCenter
                            radius: 3
                            color: row.index === 0 ? Theme.primary : Theme.faint
                            Accessible.role: Accessible.StaticText
                            Accessible.name: row.index === 0 ? qsTr("队首") : qsTr("暂存中")
                        }

                        // 正文：单行省略；hover ToolTip 全文；点击/铅笔=编辑移回 composer
                        //（write 行正文只读：协议无 write 编辑动词）
                        Item {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            opacity: rowTextMouse.pressed ? 0.7 : 1
                            Accessible.role: row.rowWrite
                                ? Accessible.StaticText : Accessible.Button
                            Accessible.name: row.rowWrite
                                ? row.rowDisplayText
                                : qsTr("编辑暂存消息：%1").arg(row.rowText)
                            Accessible.onPressAction: if (!row.rowWrite) root.editRequested(row.rowId)

                            // 多行暂存消息的单行预览（换行折成空格、ElideRight 截尾，
                            // 全文在 ToolTip）：NoWrap 不压显式换行，原样绑定会把
                            // 行高之外的行画到相邻行上；maximumLineCount 再兜一层
                            Text {
                                id: rowTextFace
                                objectName: "queueRowText_" + row.index
                                anchors.verticalCenter: parent.verticalCenter
                                width: parent.width
                                text: row.rowDisplayText.replace(/[\r\n]+/g, " ")
                                color: Theme.foreground
                                font.family: PianoTokens.mono
                                font.pixelSize: Theme.uiSm
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                                maximumLineCount: 1
                            }
                            HoverHandler { id: textHover }
                            ToolTip.visible: textHover.hovered && row.rowDisplayText !== ""
                            ToolTip.delay: 400
                            ToolTip.text: row.rowDisplayText
                            MouseArea {
                                id: rowTextMouse
                                anchors.fill: parent
                                hoverEnabled: true
                                enabled: !row.rowWrite
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.editRequested(row.rowId)
                            }
                        }

                        // 图数角标：入队条目含图片内容块时显示；无图不占位
                        Text {
                            id: imageBadge
                            objectName: "queueImageBadge_" + row.index
                            visible: row.rowHasImages
                            text: qsTr("图")
                            Layout.alignment: Qt.AlignVCenter
                            color: Theme.mutedForeground
                            font.family: PianoTokens.mono
                            font.pixelSize: Theme.uiXs
                            textFormat: Text.PlainText
                        }

                        // 行尾四钮（write 行仅移除）：引导开关 / 编辑 / 立即发送 / 移除
                        Row {
                            Layout.alignment: Qt.AlignVCenter
                            spacing: Theme.space1

                            // 引导开关（steer↔followUp 两档直达；当前为引导时琥珀高亮；
                            // write 行无 steer/followUp 语义——setMode 跳过 write）
                            Item {
                                id: steerToggle
                                objectName: "queueSteerToggle_" + row.index
                                visible: !row.rowWrite
                                width: 22
                                height: 22
                                readonly property bool active: row.rowMode === "steer"
                                function toggle() {
                                    root.modeChangeRequested(row.rowId,
                                        steerToggle.active ? "followUp" : "steer")
                                }
                                opacity: steerMouse.pressed ? 0.6 : 1
                                activeFocusOnTab: true
                                Accessible.role: Accessible.Button
                                Accessible.name: steerToggle.active ? qsTr("引导") : qsTr("排队")
                                Accessible.checked: steerToggle.active
                                Accessible.onPressAction: steerToggle.toggle()
                                Keys.onReturnPressed: steerToggle.toggle()
                                Keys.onEnterPressed: steerToggle.toggle()
                                Keys.onSpacePressed: steerToggle.toggle()

                                HoverHandler { id: steerHover }
                                Rectangle {
                                    anchors.fill: parent
                                    radius: Theme.radiusSmall
                                    color: steerToggle.active ? Qt.alpha(Theme.warn, 0.16)
                                        : (steerHover.hovered ? Theme.hover : Theme.hoverOff)
                                    border.width: steerToggle.activeFocus ? 1 : 0
                                    border.color: Theme.primary
                                }
                                Glyph {
                                    anchors.centerIn: parent
                                    name: "steer"
                                    size: 12
                                    tint: steerToggle.active ? Theme.warn : Theme.mutedForeground
                                }
                                MouseArea {
                                    id: steerMouse
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: steerToggle.toggle()
                                }
                            }

                            // 编辑（移回 composer；write 行不可编辑）
                            Item {
                                id: editBtn
                                objectName: "queueEditBtn"
                                visible: !row.rowWrite
                                width: 22
                                height: 22
                                opacity: editMouse.pressed ? 0.6 : 1
                                activeFocusOnTab: true
                                Accessible.role: Accessible.Button
                                Accessible.name: qsTr("编辑")
                                Accessible.onPressAction: root.editRequested(row.rowId)
                                Keys.onReturnPressed: root.editRequested(row.rowId)
                                Keys.onEnterPressed: root.editRequested(row.rowId)
                                Keys.onSpacePressed: root.editRequested(row.rowId)

                                HoverHandler { id: editHover }
                                Rectangle {
                                    anchors.fill: parent
                                    radius: Theme.radiusSmall
                                    color: editHover.hovered ? Theme.hover : Theme.hoverOff
                                    border.width: editBtn.activeFocus ? 1 : 0
                                    border.color: Theme.primary
                                }
                                Glyph {
                                    anchors.centerIn: parent
                                    name: "pencil"
                                    size: 12
                                    tint: Theme.mutedForeground
                                }
                                MouseArea {
                                    id: editMouse
                                    anchors.fill: parent
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: root.editRequested(row.rowId)
                                }
                            }

                            // 立即发送（Zap/bolt）：运行中打断接管，空闲直发新 turn；
                            // write 行不重放文本
                            Item {
                                id: sendNowBtn
                                objectName: "queueSendNowBtn_" + row.index
                                visible: !row.rowWrite
                                width: 22
                                height: 22
                                opacity: sendNowMouse.pressed ? 0.6 : 1
                                activeFocusOnTab: true
                                Accessible.role: Accessible.Button
                                Accessible.name: qsTr("立即发送")
                                Accessible.onPressAction: root.sendNowRequested(row.rowId)
                                Keys.onReturnPressed: root.sendNowRequested(row.rowId)
                                Keys.onEnterPressed: root.sendNowRequested(row.rowId)
                                Keys.onSpacePressed: root.sendNowRequested(row.rowId)

                                HoverHandler { id: sendNowHover }
                                Rectangle {
                                    anchors.fill: parent
                                    radius: Theme.radiusSmall
                                    color: sendNowHover.hovered ? Theme.hover : Theme.hoverOff
                                    border.width: sendNowBtn.activeFocus ? 1 : 0
                                    border.color: Theme.primary
                                }
                                Glyph {
                                    anchors.centerIn: parent
                                    name: "bolt"
                                    size: 12
                                    tint: Theme.mutedForeground
                                }
                                MouseArea {
                                    id: sendNowMouse
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: root.sendNowRequested(row.rowId)
                                }
                            }

                            // 移除（撤回：unanswered/aborted）
                            Item {
                                id: removeBtn
                                objectName: "queueDeleteBtn"
                                width: 22
                                height: 22
                                opacity: removeMouse.pressed ? 0.6 : 1
                                activeFocusOnTab: true
                                Accessible.role: Accessible.Button
                                Accessible.name: qsTr("移除")
                                Accessible.onPressAction: root.removeRequested(row.rowId)
                                Keys.onReturnPressed: root.removeRequested(row.rowId)
                                Keys.onEnterPressed: root.removeRequested(row.rowId)
                                Keys.onSpacePressed: root.removeRequested(row.rowId)

                                HoverHandler { id: removeHover }
                                Rectangle {
                                    anchors.fill: parent
                                    radius: Theme.radiusSmall
                                    color: removeHover.hovered ? Theme.hover : Theme.hoverOff
                                    border.width: removeBtn.activeFocus ? 1 : 0
                                    border.color: Theme.primary
                                }
                                Glyph {
                                    anchors.centerIn: parent
                                    name: "close"
                                    size: 12
                                    tint: Theme.destructive
                                }
                                MouseArea {
                                    id: removeMouse
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: root.removeRequested(row.rowId)
                                }
                            }
                        }
                    }
                }
            }
        }

        // 泳道分隔线：泳道交界处落在 2px 行距内（1px；不占步长）
        Rectangle {
            objectName: "queueLaneSeparator"
            visible: root.laneBoundary > 0 && root.laneBoundary < root.items.length
            x: 0
            width: parent.width
            height: 1
            y: root.laneBoundary * root.rowStride - 1
            color: Theme.borderColor
        }

        // write 泳道分隔线：write 行不顶队首时画在泳道首行之前（同 1px 惯例）
        Rectangle {
            objectName: "queueWriteLaneSeparator"
            visible: root.writeLaneStart > 0 && root.writeLaneStart < root.items.length
            x: 0
            width: parent.width
            height: 1
            y: root.writeLaneStart * root.rowStride - 1
            color: Theme.borderColor
        }

        // 拖拽落点指示线：源行半透明，目标槽 2px 主题色；松手后 commit 期保留至模型回流
        Rectangle {
            objectName: "queueDropIndicator"
            visible: root.dragging && root.dropChanged
            x: 0
            width: parent.width
            height: 2
            radius: 1
            color: Theme.primary
            y: Math.max(0, Math.min(parent.height - 2,
                root.indicatorIndex * root.rowStride - 1))
        }
    }
}
