pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// Rename 确认预览：多文件/文件操作/incomplete 场景展示变更清单后确认。
Item {
    id: root

    required property QuickIdeaController controller

    visible: controller.renamePreviewVisible
    z: 230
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
        width: Math.min(parent.width - 80, 580)
        height: Math.min(parent.height - 120, 440)
        radius: Theme.radiusCard
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space4

            Text {
                Layout.fillWidth: true
                text: root.controller.renamePreviewTitle
                elide: Text.ElideRight
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            Repeater {
                model: root.controller.renamePreviewWarnings

                delegate: Text {
                    id: warningRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    Layout.fillWidth: true
                    text: String(warningRow.modelData)
                    wrapMode: Text.Wrap
                    font.pixelSize: Theme.uiXs
                    color: Theme.warn
                }
            }

            Text {
                Layout.fillWidth: true
                text: root.controller.renamePreviewSummary
                wrapMode: Text.WordWrap
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }

            Flickable {
                Layout.fillWidth: true
                Layout.fillHeight: true
                contentWidth: width
                contentHeight: entriesColumn.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds

                Column {
                    id: entriesColumn
                    width: parent.width
                    spacing: Theme.space2

                    Repeater {
                        model: root.controller.renamePreviewEntries

                        delegate: Rectangle {
                            id: entryRow
                            // BND-1: Qt model delegate payload
                            required property var modelData
                            width: entriesColumn.width
                            height: 28
                            radius: Theme.radiusSmall
                            color: Theme.hoverOff

                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: Theme.space3
                                anchors.rightMargin: Theme.space3
                                spacing: Theme.space3

                                Text {
                                    Layout.fillWidth: true
                                    text: String(entryRow.modelData.relPath || "").length > 0
                                        ? String(entryRow.modelData.relPath)
                                        : String(entryRow.modelData.path || "")
                                    elide: Text.ElideMiddle
                                    font.family: Theme.monoFont
                                    font.pixelSize: Theme.ui2xs
                                    color: Theme.foreground
                                }
                                Text {
                                    text: String(entryRow.modelData.operation || "").length > 0
                                        ? String(entryRow.modelData.operation)
                                        : qsTr("%1 处").arg(entryRow.modelData.edits)
                                    font.pixelSize: Theme.ui2xs
                                    color: Theme.mutedForeground
                                }
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space3

                Item { Layout.fillWidth: true }
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: root.controller.cancelRenamePreview()
                }
                QuickIdeaSmallButton {
                    label: root.controller.renamePreviewConfirmLabel
                    primary: true
                    onActivated: root.controller.confirmRenamePreview()
                }
            }
        }
    }
}
