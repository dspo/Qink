pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls

// 一组页签：胶囊轨道 + 浮起药丸 + 页签标签 + 关闭 + 加号；内容区为 sheet 投影。
// 页签可拖拽：跨组移动、组内换位、拖到内容区/边缘停靠。
Item {
    id: groupRoot

    property int groupIndex: 0
    property var canvasRoot

    readonly property bool isZoomed: ShellStore.zoomedGroup === groupIndex
    readonly property int active: {
        var g = ShellStore.groupsModel.get(groupIndex)
        return g ? g.active : 0
    }
    readonly property var sheetIds: {
        var g = ShellStore.groupsModel.get(groupIndex)
        return g ? JSON.parse(g.sheets) : []
    }
    readonly property int count: sheetIds.length
    readonly property real tabW: canvasRoot ? canvasRoot.tabWidthFor(groupIndex, count) : Theme.swMinTab
    readonly property real origin: canvasRoot ? canvasRoot.tabOriginFor(groupIndex, count) : Theme.swContentInset

    // ---- 轨道 ----
    Rectangle {
        x: Theme.swMargin
        y: Theme.swLift
        width: parent.width - Theme.swMargin
        height: Theme.swHeight
        radius: 17
        color: Theme.inset
        border.width: 1
        border.color: Theme.borderColor
    }

    // ---- 药丸 ----
    Rectangle {
        id: pill
        y: Theme.swLift + Theme.swContentInset
        x: groupRoot.origin + groupRoot.active * (groupRoot.tabW + Theme.swGap)
        width: groupRoot.tabW
        height: Theme.swPill
        radius: 13
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor
        visible: groupRoot.count > 0

        Behavior on x {
            NumberAnimation {
                duration: Theme.motionSlide
                easing.type: Easing.OutCubic
            }
        }
    }

    // ---- 页签标签层 ----
    Repeater {
        model: groupRoot.sheetIds

        delegate: Item {
            id: tabItem
            required property int index
            required property string modelData
            readonly property bool isActive: tabItem.index === groupRoot.active
            readonly property var info: ShellStore.sheetInfo(modelData)
            // 拖拽中的源页签压暗
            readonly property bool isDragSource: groupRoot.canvasRoot !== null && groupRoot.canvasRoot.drag !== null
                && groupRoot.canvasRoot.drag.sheetId === tabItem.modelData

            // HoverHandler 与子项 MouseArea 不抢 hover：移到关闭钮上时整页签仍视为悬浮
            HoverHandler { id: tabHover }

            x: groupRoot.origin + tabItem.index * (groupRoot.tabW + Theme.swGap)
            y: Theme.swLift + Theme.swContentInset
            width: groupRoot.tabW
            height: Theme.swPill
            opacity: tabItem.isDragSource ? 0.35 : 1 ? 0.35 : 1

            // 未选中 hover wash
            Rectangle {
                anchors.fill: parent
                radius: 13
                color: !tabItem.isActive && tabHover.hovered && !tabItem.isDragSource
                    ? Theme.hover : "transparent"
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }
            }

            MouseArea {
                id: tabMouse
                anchors.fill: parent
                hoverEnabled: true
                acceptedButtons: Qt.LeftButton | Qt.RightButton
                cursorShape: Qt.PointingHandCursor

                property point pressPos
                property bool dragging: false

                onPressed: function(mouse) {
                    pressPos = Qt.point(mouse.x, mouse.y)
                    dragging = false
                }

                onPositionChanged: function(mouse) {
                    if (!pressed)
                        return
                    if (!dragging) {
                        if (mouse.button !== Qt.LeftButton)
                            return
                        if (Math.abs(mouse.x - pressPos.x) < 6 && Math.abs(mouse.y - pressPos.y) < 6)
                            return
                        dragging = true
                        ShellStore.zoomedGroup = -1
                        let p0 = tabMouse.mapToItem(groupRoot.canvasRoot, tabItem.width / 2, tabItem.height / 2)
                        groupRoot.canvasRoot.drag = {
                            sheetId: tabItem.modelData,
                            fromGi: groupRoot.groupIndex,
                            fromSi: tabItem.index,
                            x: p0.x, y: p0.y
                        }
                    }
                    let p = tabMouse.mapToItem(groupRoot.canvasRoot, mouse.x, mouse.y)
                    var d = groupRoot.canvasRoot.drag
                    d.x = p.x
                    d.y = p.y
                    groupRoot.canvasRoot.drag = d
                    groupRoot.canvasRoot.dropSpec = groupRoot.canvasRoot.computeDrop(p.x, p.y)
                }

                onReleased: function(mouse) {
                    if (dragging) {
                        groupRoot.canvasRoot.performDrop()
                    } else if (mouse.button === Qt.RightButton) {
                        tabMenu.popup(tabItem, 0, tabItem.height + 2)
                    } else if (mouse.button === Qt.LeftButton) {
                        if (ShellStore.zoomedGroup >= 0 && ShellStore.zoomedGroup !== groupRoot.groupIndex)
                            ShellStore.zoomedGroup = -1
                        ShellStore.activateSheet(groupRoot.groupIndex, tabItem.index)
                    }
                    dragging = false
                }
                onDoubleClicked: ShellStore.toggleZoom(groupRoot.groupIndex)
            }

            Row {
                anchors.centerIn: parent
                spacing: 5
                leftPadding: 9
                rightPadding: 9

                Glyph {
                    anchors.verticalCenter: parent.verticalCenter
                    name: tabItem.info.glyph
                    size: 12
                    tint: tabItem.isActive ? Theme.foreground : Theme.mutedForeground
                    Behavior on tint { ColorAnimation { duration: Theme.motionFast } }
                }

                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    width: Math.min(implicitWidth, groupRoot.tabW - 44)
                    text: tabItem.info.title
                    font.pixelSize: 13
                    font.weight: Font.Medium
                    color: tabItem.isActive ? Theme.foreground : Theme.mutedForeground
                    elide: Text.ElideRight
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }
                }
            }

            // 关闭按钮：hover 显形
            IconButton {
                anchors.right: parent.right
                anchors.rightMargin: 2
                anchors.verticalCenter: parent.verticalCenter
                width: 20
                baseSize: 20
                iconSize: 10
                name: "close"
                tint: Theme.mutedForeground
                opacity: tabHover.hovered && !tabItem.isDragSource ? 1 : 0
                Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
                onActivated: ShellStore.closeSheet(groupRoot.groupIndex, tabItem.index)
            }
        }
    }

    // ---- 页签右键菜单 ----
    StyledMenu {
        id: tabMenu

        MenuItem {
            text: qsTr("向右拆分")
            onTriggered: ShellStore.splitRight(groupRoot.groupIndex)
        }
        MenuItem {
            text: groupRoot.isZoomed ? qsTr("取消缩放") : qsTr("缩放")
            onTriggered: ShellStore.toggleZoom(groupRoot.groupIndex)
        }
        MenuItem {
            text: qsTr("关闭其他")
            enabled: groupRoot.count > 1
            onTriggered: ShellStore.closeOtherTabs(groupRoot.groupIndex, groupRoot.active)
        }
        MenuSeparator { height: 5; contentItem: Item {} }
        MenuItem {
            text: qsTr("关闭页签")
            onTriggered: ShellStore.closeSheet(groupRoot.groupIndex, groupRoot.active)
        }
    }

    // ---- 轨道右端「+」：可实例化页面菜单 ----
    IconButton {
        id: plusButton
        x: parent.width - 26
        y: Theme.swLift + 7
        width: 20
        baseSize: 20
        iconSize: 11
        name: "plus"
        visible: groupRoot.count > 0
        onActivated: plusMenu.popup(plusButton, -176, plusButton.height + 6)
    }

    StyledMenu {
        id: plusMenu
        width: 240

        MenuItem {
            text: qsTr("Web 浏览器")
            onTriggered: ShellStore.instantiate("web", groupRoot.groupIndex)
        }
    }


    // ---- 内容区：sheet 投影（38pt 页签条以下）----
    Item {
        id: content
        y: 38
        width: parent.width
        height: Math.max(0, parent.height - 38)
        clip: true

        Repeater {
            model: groupRoot.sheetIds

            delegate: Item {
                id: sheetFrame
                required property int index
                required property string modelData

                x: (sheetFrame.index - groupRoot.active) * content.width
                width: content.width
                height: content.height
                visible: Math.abs(sheetFrame.index - groupRoot.active) <= 1

                Behavior on x {
                    enabled: groupRoot.width > 0
                    NumberAnimation {
                        duration: Theme.motionSlide
                        easing.type: Easing.OutCubic
                    }
                }

                SheetHost {
                    anchors.fill: parent
                    sheetId: sheetFrame.modelData
                    sheetIndex: sheetFrame.index
                    groupIndex: groupRoot.groupIndex
                }
            }
        }
    }
}
