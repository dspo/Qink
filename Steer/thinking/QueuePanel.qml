pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Steer

// 暂存（待发）消息面板（pi-app StagingRows 同款）：堆放在 Composer 上方、逐行恒可见，
// 无折叠/无芯片摘要/无行内编辑。
//   头部：暂存 · N +「已暂停」徽标（!busy && items.length>0，UI 派生；
//         停止后不会自动发送）+ 清空
//   行：抓柄（拖拽同泳道重排）→ 队首圆点（index===0 高亮）→ 单行正文（elide + ToolTip；
//       点击=编辑移回 composer）→ 冻结批注只读摘要（ToolTip 全文）→ 行尾四钮
//       （引导开关 / 编辑 / 立即发送 / 移除）
//   泳道分隔线：两泳道都非空时在 2px 行距内画 1px 线（不占行步长）
//   入列闪光：面板级 fresh id 差分 + 600ms 行底色淡出（Theme.reduceMotion 时不做）
//
// 数据面：items 由宿主（ThinkingSheet）从 queueReady 快照整表替换注入；面板不持业务
// 状态（拖拽视觉态除外：松手保留至快照回流、400ms 超时兜底；不乐观本地重排）。
// 拖拽落点/重排/分隔线/闪光差分逻辑在 C++ QueueReorderLogic（QML 卫生门禁）。
Rectangle {
    id: root

    // 暂存快照：[{id, lane: "steering"|"follow_up", text, mode?, quotes?}]（整表替换）
    // BND-1 豁免：queue 快照 JSON 数组（C2 契约形状），类型化属性无法表达
    property var items: []
    // 已暂停（!busy && items 非空）：仅 UI 派生徽标，queue 载荷不带 paused 字段
    property bool paused: false

    // ---- 拖拽态（视觉）----
    property string dragId: ""
    property int dragIndex: -1
    // "idle" | "drag"（指针按住拖拽）| "commit"（松手等快照回流/400ms 兜底）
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
    readonly property int headerHeight: 24
    readonly property int rowHeight: 32
    readonly property int rowSpacing: Theme.space1
    readonly property int rowStride: root.rowHeight + root.rowSpacing
    readonly property int rowsHeight: root.items.length > 0
        ? root.items.length * root.rowHeight + (root.items.length - 1) * root.rowSpacing : 0
    readonly property int laneBoundary: QueueReorderLogic.laneBoundaryIndex(root.items)

    signal editRequested(string id)
    signal removeRequested(string id)
    signal modeChangeRequested(string id, string mode)
    signal reorderRequested(string id, string beforeId)
    signal sendNowRequested(string id)
    signal clearRequested()

    implicitWidth: 400
    implicitHeight: Theme.space1 * 2 + root.headerHeight + root.rowsHeight
    color: "transparent"

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("暂存消息（%1 条）").arg(root.items.length)

    onItemsChanged: root._handleItemsChanged()
    Component.onCompleted: {
        root._registerSeen()
        root._flashReady = true
    }

    // 快照回流：拖拽中（或 commit 等回流）一律复位拖拽视觉（delegate 重建下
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
        root.indicatorIndex = Number(r.indicatorIndex)
        root.dropBeforeId = String(r.beforeId)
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

    function _effectiveMode(item) {
        const m = item !== null && item !== undefined ? item.mode : null
        if (m === "steer" || m === "queue")
            return String(m)
        return item !== null && item !== undefined && item.lane === "steering" ? "steer" : "queue"
    }

    function _modeLabel(mode) {
        return mode === "steer" ? qsTr("引导") : qsTr("排队")
    }

    Timer {
        id: flashTimer
        interval: 600
        onTriggered: root.flashIdsJson = "[]"
    }

    // 松手后保留拖拽视觉至快照回流；400ms 超时兜底复位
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
                color: Theme.faint
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.ui2xs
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
                    font.family: ThinkTokens.sans
                    font.pixelSize: Theme.ui2xs
                    textFormat: Text.PlainText
                }
                HoverHandler { id: pausedHover }
                ToolTip.visible: pausedHover.hovered
                ToolTip.delay: 400
                ToolTip.text: qsTr("停止后不会自动发送")
                Accessible.role: Accessible.StaticText
                Accessible.name: qsTr("已暂停：停止后不会自动发送")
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
                color: clearMouse.containsMouse ? Theme.foreground : Theme.faint
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.ui2xs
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
        clip: false

        Column {
            id: rowsColumn
            objectName: "queueRowsColumn"
            x: 0
            y: 0
            width: parent.width
            spacing: root.rowSpacing

            Repeater {
                model: root.items

                Rectangle {
                    id: row
                    required property var modelData
                    required property int index
                    readonly property string rowId: String(modelData.id || "")
                    readonly property string rowText: String(modelData.text || "")
                    readonly property string rowMode: root._effectiveMode(modelData)
                    // 图片数（段二）：入队冻结的 images 非空时显示小角标「N 图」
                    readonly property int rowImageCount: modelData.images !== undefined
                        && modelData.images !== null ? modelData.images.length : 0
                    readonly property string rowQuotesSummary: modelData.quotes !== undefined
                        && modelData.quotes !== null
                        ? QueueReorderLogic.quotesSummary(modelData.quotes) : ""
                    readonly property bool flashing: QueueReorderLogic.isFlashing(
                        root.flashIdsJson, row.rowId)
                    readonly property bool activeDrag: root.dragging && root.dragId === row.rowId

                    objectName: "queueRow_" + index
                    width: parent.width
                    height: root.rowHeight
                    radius: Theme.radiusControl
                    color: row.activeDrag ? Theme.raised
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

                        // 抓柄：拖拽重排（同泳道；DragHandler 阈值显式，单击不进入拖拽视觉）
                        Item {
                            id: grip
                            objectName: "queueGrip_" + row.index
                            Layout.preferredWidth: 18
                            Layout.fillHeight: true
                            enabled: root.items.length > 1 && root.dragPhase !== "commit"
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
                        Item {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            opacity: rowTextMouse.pressed ? 0.7 : 1
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("编辑暂存消息：%1").arg(row.rowText)
                            Accessible.onPressAction: root.editRequested(row.rowId)

                            Text {
                                id: rowTextFace
                                anchors.verticalCenter: parent.verticalCenter
                                width: parent.width
                                text: row.rowText
                                color: Theme.foreground
                                font.family: ThinkTokens.sans
                                font.pixelSize: Theme.uiSm
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                            }
                            HoverHandler { id: textHover }
                            ToolTip.visible: textHover.hovered && row.rowText !== ""
                            ToolTip.delay: 400
                            ToolTip.text: row.rowText
                            MouseArea {
                                id: rowTextMouse
                                anchors.fill: parent
                                hoverEnabled: true
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.editRequested(row.rowId)
                            }
                        }

                        // 图数角标（段二）：与批注摘要并列，在它之前；无图不占位
                        Text {
                            id: imageBadge
                            objectName: "queueImageBadge_" + row.index
                            visible: row.rowImageCount > 0
                            text: qsTr("%1 图").arg(row.rowImageCount)
                            Layout.alignment: Qt.AlignVCenter
                            color: Theme.mutedForeground
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.ui2xs
                            textFormat: Text.PlainText
                        }

                        // 冻结批注只读摘要：「text」comment 空格相接；有正文时最宽约 40%
                        Text {
                            id: quotesFace
                            objectName: "queueQuotes_" + row.index
                            visible: row.rowQuotesSummary !== ""
                            text: row.rowQuotesSummary
                            Layout.maximumWidth: row.rowText === "" ? root.width * 0.6
                                                                    : root.width * 0.4
                            Layout.preferredWidth: Math.min(implicitWidth, Layout.maximumWidth)
                            Layout.fillWidth: row.rowText === ""
                            Layout.alignment: Qt.AlignVCenter
                            color: Theme.mutedForeground
                            font.family: ThinkTokens.sans
                            font.pixelSize: Theme.ui2xs
                            textFormat: Text.PlainText
                            elide: Text.ElideRight

                            HoverHandler { id: quotesHover }
                            ToolTip.visible: quotesHover.hovered && row.rowQuotesSummary !== ""
                            ToolTip.delay: 400
                            ToolTip.text: row.rowQuotesSummary
                        }

                        // 行尾四钮（恒可见）：引导开关 / 编辑 / 立即发送 / 移除
                        Row {
                            Layout.alignment: Qt.AlignVCenter
                            spacing: Theme.space1

                            // 引导开关（steer↔queue 两档直达；当前为引导时琥珀高亮）
                            Item {
                                id: steerToggle
                                objectName: "queueSteerToggle_" + row.index
                                width: 22
                                height: 22
                                readonly property bool active: row.rowMode === "steer"
                                function toggle() {
                                    root.modeChangeRequested(row.rowId,
                                        steerToggle.active ? "queue" : "steer")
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
                                    onClicked: root.modeChangeRequested(row.rowId,
                                        steerToggle.active ? "queue" : "steer")
                                }
                            }

                            // 编辑（移回 composer）
                            Item {
                                id: editBtn
                                objectName: "queueEditBtn"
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

                            // 立即发送（Zap/bolt）：运行中打断接管，空闲直发新 turn
                            Item {
                                id: sendNowBtn
                                objectName: "queueSendNowBtn_" + row.index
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

                            // 移除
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

        // 泳道分隔线：两泳道都非空时落在 2px 行距内（1px；不占步长）
        Rectangle {
            objectName: "queueLaneSeparator"
            visible: root.laneBoundary > 0 && root.laneBoundary < root.items.length
            x: 0
            width: parent.width
            height: 1
            y: root.laneBoundary * root.rowStride - 1
            color: Theme.borderColor
        }

        // 拖拽落点指示线：源行半透明，目标槽 2px 主题色；松手后 commit 期保留至快照回流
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