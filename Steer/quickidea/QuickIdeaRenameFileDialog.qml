pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// 文件重命名重构对话框（project.rename）：纯文本/无服务器时 Shift+F6 与
// 项目树「重命名…」入口共用；搜索引用与注释/字符串范围可勾选。
Item {
    id: root

    required property QuickIdeaController controller

    readonly property bool isDir: controller.renameFileDialogIsDir
    readonly property string currentName: controller.renameFileDialogCurrentName

    visible: controller.renameFileDialogVisible
    z: 235
    anchors.fill: parent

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
        anchors.centerIn: parent
        width: Math.min(parent.width - 80, 480)
        height: body.implicitHeight + Theme.space7 * 2
        radius: Theme.radiusCard
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        ColumnLayout {
            id: body

            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space5

            Text {
                text: qsTr("重命名重构")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Text {
                Layout.fillWidth: true
                text: root.isDir
                    ? qsTr("重命名目录 %1 并更新引用：").arg(root.currentName)
                    : qsTr("重命名文件 %1 并更新引用：").arg(root.currentName)
                wrapMode: Text.WordWrap
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }
            QuickIdeaTextField {
                id: nameInput
                Layout.fillWidth: true
                enabled: !root.controller.renameFileBusy
                text: root.controller.renameFileDialogName
                onEdited: function(text) { root.controller.renameFileDialogName = text }
                onAccepted: root.controller.submitFileRenameDialog(nameInput.currentText)
                onEscapePressed: root.controller.cancelFileRenameDialog()
            }
            Text {
                visible: root.controller.renameFileDialogError.length > 0
                Layout.fillWidth: true
                text: root.controller.renameFileDialogError
                wrapMode: Text.Wrap
                font.pixelSize: Theme.uiXs
                color: Theme.destructive
            }
            QuickIdeaSmallButton {
                label: qsTr("搜索引用")
                primary: root.controller.renameFileSearchReferences
                enabled: !root.controller.renameFileBusy
                onActivated: root.controller.renameFileSearchReferences =
                    !root.controller.renameFileSearchReferences
            }
            QuickIdeaSmallButton {
                label: qsTr("在注释与字符串中搜索")
                primary: root.controller.renameFileSearchText
                enabled: !root.controller.renameFileBusy
                onActivated: root.controller.renameFileSearchText =
                    !root.controller.renameFileSearchText
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space3

                Text {
                    Layout.fillWidth: true
                    visible: root.controller.renameFileBusy
                    text: qsTr("正在搜索引用…")
                    font.pixelSize: Theme.ui2xs
                    color: Theme.faint
                }
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: root.controller.cancelFileRenameDialog()
                }
                QuickIdeaSmallButton {
                    label: qsTr("重构")
                    primary: true
                    enabled: !root.controller.renameFileBusy
                        && nameInput.currentText.trim().length > 0
                        && root.controller.renameFileDialogError.length === 0
                    onActivated: root.controller.submitFileRenameDialog(nameInput.currentText)
                }
            }
        }
    }

    onVisibleChanged: {
        if (visible) {
            Qt.callLater(() => { nameInput.focusInput() })
        }
    }
}
