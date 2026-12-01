pragma ComponentBehavior: Bound
import QtQuick

// 容器行：选中态（卡片底 + 描边 + 左缘 primary 竖条）+ 标题/cwd/面板数 + hover 归档按钮
Item {
    id: rowRoot

    required property string title
    required property string cwd
    required property int sheetCount
    required property string containerId
    // 容器内 sheet 的活态聚合（ShellStore.updateStatusCounts 写入行角色）
    required property int runningCount
    required property int unreadCount
    required property int errorCount
    required property real lastActiveAt
    // 已归档行：点击恢复（unarchive）而非打开，按钮是恢复而非归档
    required property bool archived

    readonly property bool selected: !archived && ShellStore.activeContainerId === rowRoot.containerId
    // 第三行只在有非零计数时出现：没有状态行时保持 46 的原行高
    readonly property bool hasStatusLine: runningCount > 0 || unreadCount > 0 || errorCount > 0
    // HoverHandler 与子项 MouseArea 不抢 hover：整行悬浮时归档按钮保持可见可点
    HoverHandler { id: rowHover }

    width: ListView.view ? ListView.view.width - 16 : 0
    height: rowRoot.hasStatusLine ? 62 : 46
    x: 8

    // 复用时重绘左缘描边（Canvas 内容不随委托复用自动刷新）
    ListView.onPooled: accent.requestPaint()
    ListView.onReused: accent.requestPaint()

    Rectangle {
        id: rowBg
        anchors.fill: parent
        radius: 10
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
anchors.fill: parent
antialiasing: true
onVisibleChanged: requestPaint()
onHeightChanged: requestPaint()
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
        opacity: pressed ? 0.85 : 1
        onClicked: rowRoot.archived ? ShellStore.unarchiveContainer(rowRoot.containerId)
                                    : ShellStore.openContainer(rowRoot.containerId)
    }

    Column {
        anchors.verticalCenter: parent.verticalCenter
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: 14
        anchors.rightMargin: 28
        spacing: 2

        Text {
            text: rowRoot.title
            font.pixelSize: 13
            font.weight: rowRoot.selected ? Font.DemiBold : Font.Medium
            color: Theme.foreground
            elide: Text.ElideRight
            width: parent.width
        }

        Row {
            spacing: 6
            Text {
                text: rowRoot.shortPath(rowRoot.cwd)
                font.pixelSize: 11
                color: Theme.faint
            }
            Text {
                text: qsTr("%1 个面板").arg(rowRoot.sheetCount)
                font.pixelSize: 11
                color: Theme.faint
            }
        }

        // 状态行：Spinner + N（物理在跑）、蓝点 + N（未读）、红点 + N（失败）。
        // 有非零计数才出现；三类可同时亮（running 与 unread 不互斥）
        Row {
            visible: rowRoot.hasStatusLine
            spacing: 10
            height: visible ? 13 : 0

            Row {
                visible: rowRoot.runningCount > 0
                height: 13
                spacing: 4
                Spinner {
                    anchors.verticalCenter: parent.verticalCenter
                    size: 11
                    running: rowRoot.visible && rowRoot.runningCount > 0
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("+ %1").arg(rowRoot.runningCount)
                    font.pixelSize: 11
                    color: Theme.faint
                }
            }

            Row {
                visible: rowRoot.unreadCount > 0
                height: 13
                spacing: 4
                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 6
                    height: 6
                    radius: 3
                    color: Theme.info
                    Accessible.ignored: true
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("+ %1").arg(rowRoot.unreadCount)
                    font.pixelSize: 11
                    color: Theme.faint
                }
            }

            Row {
                visible: rowRoot.errorCount > 0
                height: 13
                spacing: 4
                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 6
                    height: 6
                    radius: 3
                    color: Theme.destructive
                    Accessible.ignored: true
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("+ %1").arg(rowRoot.errorCount)
                    font.pixelSize: 11
                    color: Theme.faint
                }
            }
        }
    }

    function shortPath(p) {
        const parts = String(p).split("/").filter(function(s) { return s !== "" })
        return parts.slice(-2).join("/")
    }

    // 归档/恢复按钮（hover 才显形）：活动行归档（registry 置位，进归档数据；
    // 侧栏当前不渲染归档分组）。布局文件始终保留（归档可逆）
    IconButton {
        anchors.right: parent.right
        anchors.rightMargin: 6
        anchors.verticalCenter: parent.verticalCenter
        width: 20
        baseSize: 24
        name: rowRoot.archived ? "reload" : "archive"
        iconSize: 11
        opacity: rowHover.hovered ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
        onActivated: rowRoot.archived ? ShellStore.unarchiveContainer(rowRoot.containerId)
                                      : ShellStore.archiveContainer(rowRoot.containerId)
    }
}
