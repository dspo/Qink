pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// Search Everywhere：文件 / 符号 / 最近文件 / 全部（Sheet 内弹层，无顶栏入口）。
Item {
    id: root

    required property QuickIdeaController controller

    visible: controller.searchEverywhereVisible
    z: 240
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
        anchors.horizontalCenter: parent.horizontalCenter
        y: 66
        width: Math.min(parent.width - 80, 760)
        height: Math.min(parent.height - 140, 460)
        radius: Theme.radiusCard
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Theme.space6
            spacing: Theme.space4

            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2

                Repeater {
                    model: [
                        { key: "all", label: qsTr("全部") },
                        { key: "files", label: qsTr("文件") },
                        { key: "symbols", label: qsTr("符号") },
                        { key: "recent", label: qsTr("最近") }
                    ]

                    delegate: QuickIdeaSmallButton {
                        id: tabButton
                        // BND-1: Qt model delegate payload
                        required property var modelData
                        label: tabButton.modelData.label
                        primary: root.controller.searchEverywhereTab === tabButton.modelData.key
                        onActivated: root.controller.openSearchEverywhere(tabButton.modelData.key)
                    }
                }

                Item { Layout.fillWidth: true }
                Text {
                    text: root.controller.searchEverywhereStatus
                    font.pixelSize: Theme.uiXs
                    color: Theme.mutedForeground
                }
                IconButton {
                    Layout.preferredWidth: 22
                    Layout.preferredHeight: 22
                    baseSize: 22
                    name: "close"
                    iconSize: 11
                    onActivated: root.controller.closeSearchEverywhere()
                }
            }

            QuickIdeaTextField {
                id: queryInput
                Layout.fillWidth: true
                placeholderText: root.controller.searchEverywhereTab === "recent"
                    ? qsTr("最近打开的文件") : qsTr("搜索文件 / 符号…")
                text: root.controller.searchEverywhereQuery
                onEdited: function(text) { root.controller.setSearchEverywhereQuery(text) }
                onEscapePressed: root.controller.closeSearchEverywhere()
                onAccepted: {
                    if (root.controller.searchEverywhereResults.length > 0) {
                        root.controller.openSearchEverywhereResult(0)
                    }
                }
            }

            ListView {
                id: resultsList

                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true
                model: root.controller.searchEverywhereResults
                boundsBehavior: Flickable.StopAtBounds

                delegate: Rectangle {
                    id: row
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    required property int index
                    width: resultsList.width
                    height: 28
                    radius: Theme.radiusSmall
                    color: rowMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: Theme.space3
                        anchors.rightMargin: Theme.space3
                        spacing: Theme.space3

                        Text {
                            Layout.preferredWidth: 56
                            text: String(row.modelData.kind || "")
                            elide: Text.ElideRight
                            font.pixelSize: Theme.ui2xs
                            color: Theme.faint
                        }
                        Text {
                            Layout.preferredWidth: 200
                            text: String(row.modelData.name || "")
                            elide: Text.ElideRight
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.uiXs
                            font.weight: Theme.weightMedium
                            color: Theme.foreground
                        }
                        Text {
                            Layout.fillWidth: true
                            text: String(row.modelData.detail || "")
                            elide: Text.ElideMiddle
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            color: Theme.mutedForeground
                        }
                    }

                    MouseArea {
                        id: rowMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.controller.openSearchEverywhereResult(row.index)
                    }
                }
            }
        }
    }

    onVisibleChanged: {
        if (visible) {
            Qt.callLater(() => { queryInput.focusInput() })
        }
    }
}
