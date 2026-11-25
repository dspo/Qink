pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls

// 40pt 顶栏：左红绿灯 + 侧栏开关，右 VS Code / overflow，中心留窗口拖拽区
Rectangle {
    id: bar

    required property var win

    height: 40
    color: "transparent"

    // ---- 窗口拖拽区（垫底，不遮控件；QQuickWindow 未暴露 startSystemMove，手动拖动）----
    MouseArea {
        id: dragArea
        anchors.fill: parent
        cursorShape: Qt.ArrowCursor

        property point pressPos
        onPressed: function(mouse) {
            pressPos = Qt.point(mouse.x, mouse.y)
        }
        onPositionChanged: function(mouse) {
            if (!pressed)
                return
            // 光标屏幕坐标 = 窗口坐标 + 本地坐标（无边框窗口无框偏移）；
            // pressPos 保持按压时的本地偏移不更新
            bar.win.x = bar.win.x + mouse.x - pressPos.x
            bar.win.y = bar.win.y + mouse.y - pressPos.y
        }
        onDoubleClicked: bar.win.toggleMaximize()
    }

    // ---- macOS 红绿灯：直径 12、间距 8、左 16、垂直居中 ----
    Row {
        id: lights
        x: 16
        anchors.verticalCenter: parent.verticalCenter
        spacing: 8

        component Light: Item {
            id: light
            property color face
            property string symbol
            signal clicked()

            width: 12
            height: 12

            Rectangle {
                id: faceRect
                anchors.fill: parent
                radius: 6
                color: parent.face
                border.color: mouse.containsMouse ? Qt.rgba(0, 0, 0, 0.12) : Qt.rgba(0, 0, 0, 0.06)
                border.width: 0.5
            }

            // hover 符号
            Canvas {
                anchors.centerIn: parent
                width: 8
                height: 8
                visible: mouse.containsMouse
                antialiasing: true
                onPaint: {
                    const ctx = getContext("2d")
                    ctx.reset()
                    ctx.strokeStyle = Qt.rgba(0.28, 0.15, 0.13, 0.75)
                    ctx.lineWidth = 1.2
                    ctx.lineCap = "round"
                    ctx.beginPath()
                    if (light.symbol === "close") {
                        ctx.moveTo(1, 1); ctx.lineTo(7, 7)
                        ctx.moveTo(7, 1); ctx.lineTo(1, 7)
                    } else if (light.symbol === "minus") {
                        ctx.moveTo(1, 4); ctx.lineTo(7, 4)
                    } else {
                        ctx.moveTo(1, 2.5); ctx.lineTo(1, 7); ctx.lineTo(5.5, 7)
                        ctx.moveTo(7, 5.5); ctx.lineTo(7, 1); ctx.lineTo(2.5, 1)
                    }
                    ctx.stroke()
                }
            }

            MouseArea {
                id: mouse
                anchors.fill: parent
                hoverEnabled: true
                onClicked: light.clicked()
            }
        }

        Light { face: "#ff5f57"; symbol: "close"; onClicked: bar.win.close() }
        Light { face: "#febc2e"; symbol: "minus"; onClicked: bar.win.showMinimized() }
        Light { face: "#28c840"; symbol: "expand"; onClicked: bar.win.toggleMaximize() }
    }

    // ---- 左翼：侧栏开关 ----
    IconButton {
        x: 16 + 3 * 12 + 2 * 8 + 14
        anchors.verticalCenter: parent.verticalCenter
        baseSize: 26
        name: "sidebar"
        iconSize: 15
        tint: ShellStore.sidebarVisible ? Theme.foreground : Theme.mutedForeground
        onActivated: ShellStore.sidebarVisible = !ShellStore.sidebarVisible
    }

    // ---- 右翼 ----
    Row {
        anchors.right: parent.right
        anchors.rightMargin: 12
        anchors.verticalCenter: parent.verticalCenter
        spacing: 4

        IconButton {
            baseSize: 26
            name: "code"
            iconSize: 14
            onActivated: { /* 表面复刻：VS Code 打开为空操作 */ }
        }

        IconButton {
            id: moreButton
            baseSize: 26
            name: "more"
            iconSize: 14
            onActivated: overflowMenu.popup(moreButton, -160, moreButton.height + 4)
        }
    }

    StyledMenu {
        id: overflowMenu
        width: 196

        MenuItem {
            text: "文件"
            onTriggered: ShellStore.instantiate("files", ShellStore.groupsModel.count - 1)
        }
        MenuItem {
            text: "更改"
            onTriggered: ShellStore.instantiate("changes", ShellStore.groupsModel.count - 1)
        }
        MenuItem {
            text: "历史"
            onTriggered: ShellStore.instantiate("history", ShellStore.groupsModel.count - 1)
        }
        MenuItem {
            text: "问题"
            onTriggered: ShellStore.instantiate("problems", ShellStore.groupsModel.count - 1)
        }
        MenuSeparator { height: 5; contentItem: Item {} }
        MenuItem {
            text: "终端"
            onTriggered: ShellStore.instantiate("terminal", ShellStore.groupsModel.count - 1)
        }
        MenuItem {
            text: "浏览器"
            onTriggered: ShellStore.instantiate("browser", ShellStore.groupsModel.count - 1)
        }
    }
}
