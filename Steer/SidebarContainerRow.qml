pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects

// 容器行：玻璃选中态（柔影 + 圆角左缘 primary 描边）+ 标题/cwd/面板数 + hover 归档按钮
Item {
    id: rowRoot

    required property string title
    required property string cwd
    required property int sheetCount
    required property string containerId

    readonly property bool selected: ShellStore.activeContainerId === rowRoot.containerId

    width: ListView.view ? ListView.view.width - 16 : 0
    height: 46
    x: 8

    // 复用时重绘左缘描边（Canvas 内容不随委托复用自动刷新）
    ListView.onPooled: accent.requestPaint()
    ListView.onReused: accent.requestPaint()

    // 选中态的玻璃浮起：柔影托在行底之下
    MultiEffect {
        visible: rowRoot.selected
        source: rowBg
        anchors.fill: rowBg
        autoPaddingEnabled: true
        shadowEnabled: true
        shadowColor: Theme.shadow
        shadowBlur: 0.05
        shadowVerticalOffset: 1
    }

    Rectangle {
        id: rowBg
        anchors.fill: parent
        radius: 10
        color: rowRoot.selected ? Theme.card
            : (rowMouse.containsMouse ? Theme.hover : "transparent")
        border.width: rowRoot.selected ? 1 : 0
        border.color: Theme.line
        Behavior on color { ColorAnimation { duration: Theme.motionMedium } }
    }

    // 选中态左缘描边：贴着圆角矩形左侧的内描边（随圆角转折）
    Canvas {
        id: accent
        visible: rowRoot.selected
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 3
        antialiasing: true
        onVisibleChanged: requestPaint()
        onHeightChanged: requestPaint()
        Component.onCompleted: requestPaint()
        onPaint: {
            var ctx = getContext("2d")
            ctx.reset()
            ctx.fillStyle = String(Theme.primary)
            var w = 3, h = height
            ctx.beginPath()
            ctx.moveTo(w, 0)
            ctx.lineTo(2, 0)
            ctx.quadraticCurveTo(0, 0, 0, 2)
            ctx.lineTo(0, h - 2)
            ctx.quadraticCurveTo(0, h, 2, h)
            ctx.lineTo(w, h)
            ctx.closePath()
            ctx.fill()
        }
    }

    MouseArea {
        id: rowMouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        opacity: pressed ? 0.85 : 1
        onClicked: ShellStore.openContainer(rowRoot.containerId)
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
        var parts = String(p).split("/").filter(function(s) { return s !== "" })
        return parts.slice(-2).join("/")
    }

    // 归档按钮（hover 才显形）
    IconButton {
        anchors.right: parent.right
        anchors.rightMargin: 6
        anchors.verticalCenter: parent.verticalCenter
        width: 20
        baseSize: 24
        name: "archive"
        iconSize: 11
        opacity: rowMouse.containsMouse ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
    }
}
