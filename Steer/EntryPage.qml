pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls

// EntryPage：Entry 初始页 —— 项目 picker + 居中的「进入 Hello 页」按钮。
// 每次按下都会创建一个新的 SessionContainer 并在其中创建一个 Hello 页（本轮不持久化）。
Item {
    id: root

    property string sheetId: ""

    readonly property var info: ShellStore.sheetInfo(sheetId)
    // 预选项目：初始页被钉住的项目 > 当前容器的项目 > 聊天
    readonly property string defaultProjectId: {
        var pinned = root.info.pinnedProjectId
        if (pinned !== undefined && pinned !== "")
            return pinned
        var c = ShellStore.containerOf(ShellStore.activeContainerId)
        return c.projectId || ""
    }
    property string selectedProjectId: root.defaultProjectId

    // picker 展示名
    readonly property string selectedName: {
        if (root.selectedProjectId === "")
            return qsTr("聊天")
        for (var i = 0; i < ShellStore.projectsModel.count; i++) {
            var p = ShellStore.projectsModel.get(i)
            if (p.id === root.selectedProjectId)
                return p.name
        }
        return qsTr("聊天")
    }

    Column {
        anchors.centerIn: parent
        spacing: 18
        width: Math.min(parent.width - 64, 560)

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("新建")
            font.pixelSize: 15
            font.weight: Font.Bold
            color: Theme.foreground
        }

        // 项目 picker：chip 触发器 + Menu
        Item {
            width: pickerRow.implicitWidth + 24
            height: 28
            anchors.horizontalCenter: parent.horizontalCenter

            Rectangle {
                id: pickerRow
                anchors.centerIn: parent
                implicitWidth: pickerLabel.implicitWidth + 34
                implicitHeight: 24
                radius: 6
                color: pickerMouse.containsMouse ? Theme.hover : "transparent"
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                Row {
                    anchors.centerIn: parent
                    spacing: 5

                    Text {
                        id: pickerLabel
                        anchors.verticalCenter: parent.verticalCenter
                        text: root.selectedName
                        font.pixelSize: 11
                        font.weight: Font.Medium
                        color: Theme.foreground
                    }
                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "caret-down"
                        size: 8
                        tint: Theme.faint
                    }
                }
            }

            MouseArea {
                id: pickerMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: pickerMenu.popup(pickerRow, 0, pickerRow.height + 4)
            }

            StyledMenu {
                id: pickerMenu
                width: 240   // Repeater 动态添加条目时 Menu 不会自动算宽

                MenuItem {
                    text: qsTr("聊天")
                    onTriggered: root.selectedProjectId = ""
                }
                MenuSeparator { height: 5; contentItem: Item {} }

                Repeater {
                    model: ShellStore.projectsModel

                    delegate: MenuItem {
                        required property var modelData
                        text: modelData.name
                        onTriggered: root.selectedProjectId = modelData.id
                    }
                }
            }
        }

        // 居中主按钮：创建 SessionContainer + Hello 页
        ActionButton {
            anchors.horizontalCenter: parent.horizontalCenter
            primary: true
            label: qsTr("进入 Hello 页")
            onActivated: ShellStore.createHelloContainer(root.selectedProjectId)
        }
    }
}
