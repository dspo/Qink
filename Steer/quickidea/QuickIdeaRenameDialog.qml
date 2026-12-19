pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// Rename 对话框（就地重命名中再次 Shift+F6 / fallback）：紧凑非模态浮层，
// 支持注释字符串范围、当前文件/目录/项目范围与名称建议键盘循环。
Item {
    id: root

    required property QuickIdeaController controller

    visible: controller.renameDialogVisible
    z: 215
    anchors.fill: parent
    // 模态遮罩拦截点击，避免穿透到底下编辑器抢焦点
    Rectangle {
        anchors.fill: parent
        color: Theme.scrim
    }

    MouseArea {
        anchors.fill: parent
        acceptedButtons: Qt.AllButtons
        hoverEnabled: true
        onClicked: {}
    }

    Rectangle {
        anchors.horizontalCenter: parent.horizontalCenter
        y: 86
        width: Math.min(parent.width - 32, 360)
        height: body.implicitHeight + Theme.space7 * 2
        radius: Theme.radiusCard
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        ColumnLayout {
            id: body

            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space4

            Text {
                Layout.fillWidth: true
                text: root.controller.renameDialogTitle
                elide: Text.ElideRight
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            QuickIdeaTextField {
                id: nameInput
                Layout.fillWidth: true
                text: root.controller.renameDialogText
                onEdited: function(text) { root.controller.renameDialogText = text }
                onAccepted: root.controller.submitRenameDialog(nameInput.currentText)
                onEscapePressed: root.controller.cancelRenameDialog()
                Keys.onPressed: function(event) {
                    if (event.key !== Qt.Key_Up && event.key !== Qt.Key_Down) return
                    const delta = event.key === Qt.Key_Down ? 1 : -1
                    if (root.controller.cycleRenameSuggestion(delta)) event.accepted = true
                }
            }

            Flow {
                visible: root.controller.renameSuggestions.length > 1
                Layout.fillWidth: true
                spacing: Theme.space2

                Repeater {
                    model: root.controller.renameSuggestions

                    delegate: QuickIdeaSmallButton {
                        id: suggestionButton
                        required property string modelData
                        label: suggestionButton.modelData
                        onActivated: root.controller.submitRenameDialog(suggestionButton.modelData)
                    }
                }
            }

            QuickIdeaSmallButton {
                label: qsTr("在注释和字符串中搜索")
                primary: root.controller.renameSearchComments
                onActivated: root.controller.renameSearchComments =
                    !root.controller.renameSearchComments
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space3

                Text {
                    text: qsTr("范围")
                    font.pixelSize: Theme.uiXs
                    color: Theme.mutedForeground
                }
                QuickIdeaSmallButton {
                    label: qsTr("当前文件")
                    primary: root.controller.renameScope === "file"
                    onActivated: root.controller.renameScope = "file"
                }
                QuickIdeaSmallButton {
                    label: qsTr("当前目录")
                    primary: root.controller.renameScope === "directory"
                    onActivated: root.controller.renameScope = "directory"
                }
                QuickIdeaSmallButton {
                    label: qsTr("项目")
                    primary: root.controller.renameScope === "project"
                    onActivated: root.controller.renameScope = "project"
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space3

                Text {
                    Layout.fillWidth: true
                    text: root.controller.renameDialogNote.length > 0
                        ? root.controller.renameDialogNote : qsTr("Enter 确认 · Esc 取消")
                    elide: Text.ElideRight
                    font.pixelSize: Theme.ui2xs
                    color: Theme.faint
                }
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: root.controller.cancelRenameDialog()
                }
                QuickIdeaSmallButton {
                    label: qsTr("Rename")
                    primary: true
                    enabled: nameInput.currentText.trim().length > 0
                    onActivated: root.controller.submitRenameDialog(nameInput.currentText)
                }
            }
        }
    }

    onVisibleChanged: if (visible) Qt.callLater(nameInput.focusInput)
}
