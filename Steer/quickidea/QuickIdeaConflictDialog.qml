pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// 冲突解决（QI-018）：展示 BASE/OURS/THEIRS/MERGED，选择任一方/合并/拼接写回。
Item {
    id: root

    required property QuickIdeaController controller
    readonly property GitController git: controller.git

    visible: git.conflictVisible
    z: 225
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
        width: Math.min(parent.width - 60, 920)
        height: Math.min(parent.height - 60, 520)
        radius: Theme.radiusCard
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space5

            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space3

                Text {
                    Layout.fillWidth: true
                    text: qsTr("解决冲突：%1").arg(root.git.conflictPath)
                    elide: Text.ElideMiddle
                    font.pixelSize: Theme.uiSm
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }
                QuickIdeaSmallButton {
                    label: qsTr("采用我方")
                    onActivated: root.git.resolveConflict("ours")
                }
                QuickIdeaSmallButton {
                    label: qsTr("采用对方")
                    onActivated: root.git.resolveConflict("theirs")
                }
                QuickIdeaSmallButton {
                    label: qsTr("采用合并结果")
                    primary: true
                    onActivated: root.git.resolveConflict("merged")
                }
                QuickIdeaSmallButton {
                    label: qsTr("双方拼接")
                    onActivated: root.git.resolveConflict("both")
                }
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: root.git.resolveConflict("")
                }
            }

            RowLayout {
                Layout.fillWidth: true
                Layout.fillHeight: true
                spacing: Theme.space4

                Repeater {
                    model: [
                        { label: "BASE", text: root.git.conflictBase },
                        { label: "OURS", text: root.git.conflictOurs },
                        { label: "THEIRS", text: root.git.conflictTheirs },
                        { label: "MERGED", text: root.git.conflictMerged }
                    ]

                    delegate: ColumnLayout {
                        id: versionColumn
                        // BND-1: Qt model delegate payload
                        required property var modelData
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        spacing: Theme.space2

                        Text {
                            text: versionColumn.modelData.label
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            font.weight: Theme.weightSemibold
                            color: Theme.mutedForeground
                        }
                        Rectangle {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            color: Theme.inset
                            border.width: 1
                            border.color: Theme.line
                            radius: Theme.radiusSmall
                            clip: true

                            Flickable {
                                anchors.fill: parent
                                contentWidth: Math.max(width, versionText.implicitWidth)
                                contentHeight: Math.max(height, versionText.implicitHeight)
                                clip: true

                                TextEdit {
                                    id: versionText
                                    width: Math.max(parent.width, implicitWidth)
                                    padding: Theme.space3
                                    readOnly: true
                                    selectByMouse: true
                                    text: versionColumn.modelData.text
                                    wrapMode: TextEdit.NoWrap
                                    font.family: Theme.monoFont
                                    font.pixelSize: Theme.uiXs
                                    color: Theme.foreground
                                    selectionColor: Theme.accent
                                    selectedTextColor: Theme.foreground
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
