pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls

// 容器行：选中态（卡片底 + 描边 + 左缘 primary 竖条）+ 两行布局
// （标题 / 常显状态行）+ hover 归档按钮。层级方案 A：项目分组内的行
// 卡片左缩进 16（缩进槽画 1px 导引线，首尾行让位），行高 48 = 46 卡 + 2 间距；
// 搜索 / 最近等无分组面的行保持全宽（grouped = false）。状态行构成：
// [四格 icon] 面板数 [PixelSpinner] 运行数 [waiting 环] 待答数 [蓝圈] 未读数
// [红点] 错误数——面板数恒显，其余分段按计数点亮；行高固定两行，不随计数
// 跳变。展示态优先级（issue_14）：error > waiting > running——计数分桶互斥
//（ShellStore.updateStatusCounts），running spinner 的变体按同一优先级取
Item {
    id: rowRoot

    required property string title
    required property string cwd
    required property int sheetCount
    required property string containerId
    // 容器内 sheet 的活态聚合（ShellStore.updateStatusCounts 写入行角色）
    required property int runningCount
    required property int waitingCount
    required property int unreadCount
    required property int errorCount
    required property real lastActiveAt
    // 已归档行：点击恢复（unarchive）而非打开，按钮是恢复而非归档
    required property bool archived
    // 是否位于项目分组内（缩进 + 导引线）；groupFirst/groupLast 决定导引线首尾让位
    required property bool grouped
    required property bool groupFirst
    required property bool groupLast

    readonly property bool selected: !archived && ShellStore.activeContainerId === rowRoot.containerId
    // 状态行分段可见性（自检探针读取）。不绑分段 .visible——它读的是有效
    // 可见性，探针行在隐藏夹具里恒 false；这里绑分段 visible 的同款条件
    readonly property bool statusRunningShown: runningCount > 0
    readonly property bool statusWaitingShown: waitingCount > 0
    readonly property bool statusUnreadShown: unreadCount > 0
    readonly property bool statusErrorShown: errorCount > 0
    // running 段 spinner 的变体按优先级取（issue_14：error > waiting > working）；
    // waiting 段自己的环永远是 waiting 变体（本家 info 色）
    readonly property string statusSpinnerVariant: errorCount > 0 ? "error"
        : waitingCount > 0 ? "waiting" : "working"

    // 读屏：整行是一个可激活按钮，名字带状态摘要（issue_14 a11y）；
    // 装饰性子项（spinner/点）各自 Accessible.ignored，不重复播报
    Accessible.role: Accessible.Button
    Accessible.name: {
        const parts = [rowRoot.title, qsTr("%1 个面板").arg(rowRoot.sheetCount)]
        if (rowRoot.errorCount > 0)
            parts.push(qsTr("%1 个错误").arg(rowRoot.errorCount))
        if (rowRoot.waitingCount > 0)
            parts.push(qsTr("%1 个会话待你回答").arg(rowRoot.waitingCount))
        if (rowRoot.runningCount > 0)
            parts.push(qsTr("%1 个运行中").arg(rowRoot.runningCount))
        if (rowRoot.unreadCount > 0)
            parts.push(qsTr("%1 个未读").arg(rowRoot.unreadCount))
        return parts.join("，")
    }
    Accessible.onPressAction: rowRoot.archived
        ? ShellStore.unarchiveContainer(rowRoot.containerId)
        : ShellStore.openContainer(rowRoot.containerId)
    // HoverHandler 与子项 MouseArea 不抢 hover：整行悬浮时归档按钮保持可见可点
    HoverHandler { id: rowHover }

    width: ListView.view ? ListView.view.width - 16 : 0
    height: 48
    x: 8
    // 按压反馈落在行根（旧写法把 opacity 绑在 MouseArea 上——透明件不可见，
    // 反馈是死绑定；issue_3 审计修复）
    opacity: rowMouse.pressed ? 0.85 : 1

    // 复用时重绘左缘描边（Canvas 内容不随委托复用自动刷新）；归档二次确认
    // 态不随委托复用残留
    ListView.onPooled: {
        accent.requestPaint()
        archiveBtn.disarm()
    }
    ListView.onReused: {
        accent.requestPaint()
        archiveBtn.disarm()
    }

    // 组内导引线：落在缩进槽中线（行坐标 x=8 → 侧栏绝对 x=16），只覆盖
    // 本组子行；首行从 y=2 起、末行收在卡片底（y=46），相邻行线段连续
    Rectangle {
        visible: rowRoot.grouped
        x: Theme.space4
        y: rowRoot.groupFirst ? 2 : 0
        width: 1
        height: rowRoot.height - (rowRoot.groupFirst ? 2 : 0) - (rowRoot.groupLast ? 2 : 0)
        color: Theme.line
        Accessible.ignored: true
    }

    Rectangle {
        id: rowBg
        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: rowRoot.grouped ? Theme.space7 : 0
        height: 46
        radius: Theme.radiusRow
        color: rowRoot.selected ? Theme.card
            : (rowMouse.containsMouse ? Theme.hover : Theme.hoverOff)
        border.width: rowRoot.selected ? 1 : 0
        border.color: Theme.line
        Behavior on color { ColorAnimation { duration: Theme.motionMedium } }
    }

// 选中态左缘描边：3pt 竖条被圆角轮廓裁剪（与 RN borderLeftWidth + borderRadius 一致）
Canvas {
id: accent
visible: rowRoot.selected
anchors.fill: rowBg
antialiasing: true
onVisibleChanged: requestPaint()
onHeightChanged: requestPaint()
onWidthChanged: requestPaint()
Component.onCompleted: requestPaint()
onPaint: {
const ctx = getContext("2d")
ctx.reset()
// 裁剪到行的圆角轮廓，再填左缘 3pt 竖条
ctx.beginPath()
const r = 10, w = width, h = height
ctx.moveTo(r, 0)
ctx.arcTo(w, 0, w, h, r)
ctx.arcTo(w, h, 0, h, r)
ctx.arcTo(0, h, 0, 0, r)
ctx.arcTo(0, 0, w, 0, r)
ctx.closePath()
ctx.clip()
ctx.fillStyle = String(Theme.primary)
ctx.fillRect(0, 0, 3, h)
}
}

    MouseArea {
        id: rowMouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: rowRoot.archived ? ShellStore.unarchiveContainer(rowRoot.containerId)
                                    : ShellStore.openContainer(rowRoot.containerId)
    }

    Column {
        anchors.verticalCenter: rowBg.verticalCenter
        anchors.left: rowBg.left
        anchors.right: rowBg.right
        anchors.leftMargin: Theme.space6
        anchors.rightMargin: Theme.space8
        spacing: Theme.space1

        Text {
            text: rowRoot.title
            font.pixelSize: Theme.uiBase
            font.weight: rowRoot.selected ? Theme.weightSemibold : Theme.weightMedium
            color: Theme.foreground
            elide: Text.ElideRight
            width: parent.width
        }

        // 状态行（常显）：面板数恒在；运行/未读/错误三类可同时亮
        //（running 与 unread 不互斥）
        Row {
            spacing: Theme.space5
            height: 13

            Row {
                id: panelSeg
                height: 13
                spacing: Theme.space2
                // 四格四色直角 icon（issue_5）：身份色恒亮，不随 hover/选中
                // tint 变单色；数量裸数字不带「+」
                SheetsIcon {
                    objectName: "sheetsIcon"
                    anchors.verticalCenter: parent.verticalCenter
                    size: 11
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: String(rowRoot.sheetCount)
                    font.pixelSize: Theme.uiXs
                    color: Theme.faint
                }
            }

            Row {
                id: runSeg
                visible: rowRoot.runningCount > 0
                height: 13
                spacing: Theme.space2
                PixelSpinner {
                    anchors.verticalCenter: parent.verticalCenter
                    size: 13
                    variant: rowRoot.statusSpinnerVariant
                    running: rowRoot.runningCount > 0
                }
                Text {
                    objectName: "runningCountText"
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("%1").arg(rowRoot.runningCount)
                    font.pixelSize: Theme.uiXs
                    color: Theme.faint
                }
            }

            // 待答段（issue_14）：阻塞会话从 runningCount 摘出，单独的 waiting
            // 环（PixelSpinner 本家 info 色）+ 计数，与 running 并列不混算；
            // hover 提示「n 个会话待你回答」
            Row {
                id: waitSeg
                visible: rowRoot.waitingCount > 0
                height: 13
                spacing: Theme.space2
                PixelSpinner {
                    anchors.verticalCenter: parent.verticalCenter
                    size: 13
                    variant: "waiting"
                    running: rowRoot.waitingCount > 0
                }
                Text {
                    objectName: "waitingCountText"
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("%1").arg(rowRoot.waitingCount)
                    font.pixelSize: Theme.uiXs
                    color: Theme.faint
                }
                HoverHandler { id: waitHover }
                ToolTip.visible: waitHover.hovered
                ToolTip.delay: 400
                ToolTip.text: qsTr("%1 个会话待你回答").arg(rowRoot.waitingCount)
            }

            Row {
                id: unreadSeg
                visible: rowRoot.unreadCount > 0
                height: 13
                spacing: Theme.space2
                // 未读=空心蓝圈（issue_5 不变量）：外径 6 / 描边 1.5 / 透明填充，
                // 与错误实心红点一眼可辨；四格 icon 与点阵不承担此语义
                Rectangle {
                    objectName: "unreadIndicator"
                    anchors.verticalCenter: parent.verticalCenter
                    width: 6
                    height: 6
                    radius: Theme.radiusFull
                    color: "transparent"
                    border.width: 1.5
                    border.color: Theme.info
                    Accessible.ignored: true
                }
                Text {
                    objectName: "unreadCountText"
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("%1").arg(rowRoot.unreadCount)
                    font.pixelSize: Theme.uiXs
                    color: Theme.faint
                }
            }

            Row {
                id: errorSeg
                visible: rowRoot.errorCount > 0
                height: 13
                spacing: Theme.space2
                // 错误=实心红点（issue_5 不变量，保持改前形态）
                Rectangle {
                    objectName: "errorIndicator"
                    anchors.verticalCenter: parent.verticalCenter
                    width: 6
                    height: 6
                    radius: Theme.radiusFull
                    color: Theme.destructive
                    Accessible.ignored: true
                }
                Text {
                    objectName: "errorCountText"
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("%1").arg(rowRoot.errorCount)
                    font.pixelSize: Theme.uiXs
                    color: Theme.faint
                }
            }
        }
    }

    // 归档/恢复按钮（hover 才显形）：活动行归档（registry 置位，进归档数据；
    // 侧栏当前不渲染归档分组）。布局文件始终保留（归档可逆）。
    // 归档是破坏性操作：原地二次确认（首次点上膛变「确认」，再点才归档，
    // confirmed=true 让 drain 不再弹模态——避免双重确认）；恢复非破坏性，
    // 无需确认。drain busy 忽略语义在 ShellStore/drain 侧，此处不重复。
    IconButton {
        visible: rowRoot.archived
        anchors.right: rowBg.right
        anchors.rightMargin: Theme.space3
        anchors.verticalCenter: rowBg.verticalCenter
        width: 20
        baseSize: 24
        name: "reload"
        iconSize: 11
        opacity: rowHover.hovered ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
        onActivated: ShellStore.unarchiveContainer(rowRoot.containerId)
    }
    ArmConfirmButton {
        id: archiveBtn
        objectName: "archiveButton"
        visible: !rowRoot.archived
        anchors.right: rowBg.right
        anchors.rightMargin: Theme.space3
        anchors.verticalCenter: rowBg.verticalCenter
        normalWidth: 20
        baseSize: 24
        name: "archive"
        iconSize: 11
        // 上膛期间护盾遮 hover，按钮仍须常显
        opacity: rowHover.hovered || archiveBtn.armed ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
        onConfirmed: ShellStore.archiveContainer(rowRoot.containerId, true)
    }
}
