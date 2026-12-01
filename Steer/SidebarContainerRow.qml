pragma ComponentBehavior: Bound
import QtQuick

// 容器行：选中态（卡片底 + 描边 + 左缘 primary 竖条）+ 标题/cwd/面板数 + hover 归档按钮
Item {
    id: rowRoot

    required property string title
    required property string cwd
    required property int sheetCount
    required property string containerId
    // 已归档行：点击恢复（unarchive）而非打开，按钮是恢复而非归档
    required property bool archived

    readonly property bool selected: !archived && ShellStore.activeContainerId === rowRoot.containerId
    // HoverHandler 与子项 MouseArea 不抢 hover：整行悬浮时归档按钮保持可见可点
    HoverHandler { id: rowHover }

    width: ListView.view ? ListView.view.width - 16 : 0
    height: 46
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
    }

    function shortPath(p) {
        const parts = String(p).split("/").filter(function(s) { return s !== "" })
        return parts.slice(-2).join("/")
    }

    // 归档/恢复按钮（hover 才显形）：活动行归档（registry 置位，移入已归档分组）；
    // 已归档行恢复（registry 清位，原布局回来）。布局文件始终保留（归档可逆）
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
