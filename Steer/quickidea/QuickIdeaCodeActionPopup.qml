pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Code action / quick fix 菜单：Ctrl+. 触发，点击应用。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property EditorAssistController assist: controller.assist

    visible: assist.codeActionsVisible
    z: 95
    width: 360
    height: assist.codeActions.length === 0
        ? 36 : Math.min(248, 8 + assist.codeActions.length * 28)
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor
    clip: true

    Text {
        anchors.centerIn: parent
        visible: root.assist.codeActions.length === 0
        text: root.assist.statusText.length > 0
            ? root.assist.statusText : qsTr("无可用代码操作")
        font.pixelSize: Theme.uiSm
        color: Theme.faint
    }

    ListView {
        id: list

        anchors.fill: parent
        anchors.margins: Theme.space2
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        model: root.assist.codeActions

        delegate: Rectangle {
            id: row

            // BND-1: Qt model delegate payload
            required property var modelData
            required property int index

            width: ListView.view ? ListView.view.width : 0
            height: 28
            radius: Theme.radiusSmall
            color: rowMouse.containsMouse && !row.modelData.disabled
                ? Theme.hover : Theme.hoverOff

            Row {
                anchors.fill: parent
                anchors.leftMargin: Theme.space3
                anchors.rightMargin: Theme.space3
                spacing: Theme.space3

                Text {
                    width: 58
                    anchors.verticalCenter: parent.verticalCenter
                    text: String(row.modelData.kind).length > 0
                        ? String(row.modelData.kind) : qsTr("操作")
                    elide: Text.ElideRight
                    font.pixelSize: Theme.ui2xs
                    color: Theme.faint
                }
                Text {
                    width: parent.width - 72
                    anchors.verticalCenter: parent.verticalCenter
                    text: row.modelData.disabled
                        ? String(row.modelData.title) + " (" + String(row.modelData.disabledReason) + ")"
                        : String(row.modelData.title)
                    elide: Text.ElideRight
                    font.pixelSize: Theme.uiSm
                    color: row.modelData.disabled ? Theme.faint : Theme.foreground
                }
            }

            MouseArea {
                id: rowMouse
                anchors.fill: parent
                hoverEnabled: true
                enabled: !row.modelData.disabled
                onClicked: root.assist.applyCodeAction(row.index)
            }
        }
    }
}
