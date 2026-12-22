pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// QuickIdea 底部状态/工具条：左侧 Git 工具入口（变更数徽标），右侧状态
// （问题计数 / LSP / 语言 / 编码 / 行列）；正常保存静默，仅失败显示可重试指示。
Rectangle {
    id: statusBar

    required property QuickIdeaController controller

    color: Theme.background

    Rectangle {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        height: 1
        color: Theme.line
    }

    RowLayout {
        anchors.fill: parent
        anchors.leftMargin: Theme.space2
        anchors.rightMargin: Theme.space5
        spacing: Theme.space4

        Rectangle {
            id: gitTool

            Layout.preferredHeight: 22
            Layout.preferredWidth: gitToolRow.implicitWidth + 16
            radius: Theme.radiusSmall
            color: statusBar.controller.panelMode === "git"
                ? Theme.accent : (gitMouse.containsMouse ? Theme.hover : Theme.hoverOff)

            Accessible.role: Accessible.Button
            Accessible.name: qsTr("Git 变更")
            activeFocusOnTab: true
            Keys.onReturnPressed: statusBar.togglePanel("git")
            Keys.onEnterPressed: statusBar.togglePanel("git")
            Keys.onSpacePressed: statusBar.togglePanel("git")

            Row {
                id: gitToolRow
                anchors.centerIn: parent
                spacing: Theme.space2

                Glyph {
                    anchors.verticalCenter: parent.verticalCenter
                    name: "branch"
                    size: 11
                    tint: statusBar.controller.panelMode === "git"
                        ? Theme.primary : Theme.mutedForeground
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("Git")
                    font.pixelSize: Theme.uiXs
                    font.weight: statusBar.controller.panelMode === "git"
                        ? Theme.weightSemibold : Theme.weightMedium
                    color: statusBar.controller.panelMode === "git"
                        ? Theme.foreground : Theme.mutedForeground
                }
                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 16
                    height: 15
                    radius: Theme.radiusFull
                    color: Theme.muted

                    Text {
                        anchors.centerIn: parent
                        text: String(statusBar.controller.git.changes.count)
                        font.pixelSize: Theme.ui2xs
                        font.weight: Theme.weightMedium
                        color: Theme.mutedForeground
                    }
                }
            }

            MouseArea {
                id: gitMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: statusBar.togglePanel("git")
            }

            Rectangle {
                anchors.fill: parent
                anchors.margins: -2
                radius: Theme.radiusSmall + 2
                color: "transparent"
                border.width: 2
                border.color: Theme.primary
                visible: gitTool.activeFocus
            }
        }

        Item { Layout.fillWidth: true }

        RowLayout {
            spacing: Theme.space5

            // 保存失败指示（可点击重试）
            Rectangle {
                id: saveErrorChip

                visible: statusBar.controller.saveErrorText.length > 0
                Layout.preferredHeight: 20
                Layout.preferredWidth: saveErrorRow.implicitWidth + 10
                radius: Theme.radiusSmall
                color: Theme.accent

                Accessible.role: Accessible.Button
                Accessible.name: qsTr("保存失败，点击重试")
                activeFocusOnTab: visible
                Keys.onReturnPressed: statusBar.controller.retrySave()
                Keys.onEnterPressed: statusBar.controller.retrySave()
                Keys.onSpacePressed: statusBar.controller.retrySave()

                Row {
                    id: saveErrorRow
                    anchors.centerIn: parent
                    spacing: Theme.space2

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "alert"
                        size: 10
                        tint: Theme.destructive
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("保存失败 · 重试")
                        font.pixelSize: Theme.ui2xs
                        color: Theme.destructive
                    }
                }
                MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: statusBar.controller.retrySave()
                }
            }

            Rectangle {
                id: indexChip

                // 无项目 / 从未索引（0 文件 0 符号且不在索引中）时不占位。
                visible: statusBar.width > 900 && statusBar.controller.projectOpen
                         && (statusBar.controller.indexing || statusBar.controller.indexFiles > 0)
                Layout.preferredHeight: 20
                Layout.preferredWidth: indexRow.implicitWidth + 8
                radius: Theme.radiusSmall
                color: indexMouse.containsMouse ? Theme.hover : Theme.hoverOff

                Accessible.role: Accessible.Button
                Accessible.name: statusBar.controller.indexing
                    ? qsTr("正在索引：%1 个文件，%2 个符号").arg(statusBar.controller.indexFiles)
                          .arg(statusBar.controller.indexSymbols)
                    : qsTr("代码索引：%1 个文件，%2 个符号").arg(statusBar.controller.indexFiles)
                          .arg(statusBar.controller.indexSymbols)
                activeFocusOnTab: visible
                Keys.onReturnPressed: statusBar.controller.refreshIndexStatus()
                Keys.onEnterPressed: statusBar.controller.refreshIndexStatus()
                Keys.onSpacePressed: statusBar.controller.refreshIndexStatus()

                Row {
                    id: indexRow
                    anchors.centerIn: parent
                    spacing: Theme.space2

                    // 索引进度条：索引中为不确定进度的往返（ping-pong）滑块，完成后为满格静态条。
                    // 滑块 x 由 indexBar.barX 驱动（独立属性，不与绑定冲突）；动画仅在索引中且可见
                    // 时运行；完成态 binding 把 x 复位为 0 且宽度切到满格，不会停在中间偏移。
                    Item {
                        id: indexBar

                        anchors.verticalCenter: parent.verticalCenter
                        width: 48
                        height: 3

                        readonly property real travel: indexBar.width - indexBarFill.width
                        property real barX: 0

                        Rectangle {
                            anchors.fill: parent
                            radius: height / 2
                            color: Theme.line
                        }
                        Rectangle {
                            id: indexBarFill

                            anchors.verticalCenter: parent.verticalCenter
                            height: parent.height
                            radius: height / 2
                            width: statusBar.controller.indexing ? 16 : parent.width
                            x: statusBar.controller.indexing ? indexBar.barX : 0
                            color: statusBar.controller.indexing ? Theme.warn : Theme.up
                        }
                        SequentialAnimation on barX {
                            running: statusBar.controller.indexing && indexChip.visible
                            loops: Animation.Infinite

                            NumberAnimation {
                                from: 0
                                to: indexBar.travel
                                duration: 900
                                easing.type: Easing.InOutQuad
                            }
                            NumberAnimation {
                                from: indexBar.travel
                                to: 0
                                duration: 900
                                easing.type: Easing.InOutQuad
                            }
                        }
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: statusBar.controller.indexing
                            ? qsTr("索引中 · %1 文件 · %2 符号").arg(statusBar.controller.indexFiles)
                                 .arg(statusBar.controller.indexSymbols)
                            : qsTr("%1 文件 · %2 符号").arg(statusBar.controller.indexFiles)
                                 .arg(statusBar.controller.indexSymbols)
                        font.pixelSize: Theme.uiXs
                        color: statusBar.controller.indexing ? Theme.warn : Theme.mutedForeground
                    }
                }
                MouseArea {
                    id: indexMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: statusBar.controller.refreshIndexStatus()
                }
            }

            Rectangle {
                id: problemsChip

                visible: statusBar.width > 760
                Layout.preferredHeight: 20
                Layout.preferredWidth: problemRow.implicitWidth + 8
                radius: Theme.radiusSmall
                color: problemsMouse.containsMouse ? Theme.hover : Theme.hoverOff

                Accessible.role: Accessible.Button
                Accessible.name: qsTr("问题：%1 个").arg(statusBar.controller.insight.totalCount)
                activeFocusOnTab: visible
                Keys.onReturnPressed: statusBar.togglePanel("problems")
                Keys.onEnterPressed: statusBar.togglePanel("problems")
                Keys.onSpacePressed: statusBar.togglePanel("problems")

                Row {
                    id: problemRow
                    anchors.centerIn: parent
                    spacing: Theme.space2

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "alert"
                        size: 10
                        tint: statusBar.controller.insight.totalCount > 0
                            ? Theme.warn : Theme.faint
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: String(statusBar.controller.insight.totalCount)
                        font.pixelSize: Theme.uiXs
                        color: Theme.mutedForeground
                    }
                }
                MouseArea {
                    id: problemsMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: statusBar.togglePanel("problems")
                }
            }

            Row {
                visible: statusBar.width > 820
                spacing: Theme.space3

                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 6
                    height: 6
                    radius: Theme.radiusFull
                    color: statusBar.controller.lspStatusTone === "ready" ? Theme.up
                        : (statusBar.controller.lspStatusTone === "error" ? Theme.destructive
                                                                          : Theme.warn)
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: statusBar.controller.lspStatusSummary.length > 0
                        ? statusBar.controller.lspStatusSummary : qsTr("LSP 未启动")
                    font.pixelSize: Theme.uiXs
                    color: Theme.mutedForeground
                }
            }

            Rectangle {
                Layout.preferredWidth: 1
                Layout.preferredHeight: 11
                color: Theme.line
            }

            Text {
                text: statusBar.controller.activeLanguage.length > 0
                    ? statusBar.controller.activeLanguage : qsTr("纯文本")
                font.pixelSize: Theme.uiXs
                color: Theme.mutedForeground
            }

            Text {
                visible: statusBar.width > 600
                text: "UTF-8"
                font.pixelSize: Theme.uiXs
                color: Theme.mutedForeground
            }

            Text {
                text: statusBar.controller.cursorText
                font.pixelSize: Theme.uiXs
                color: Theme.mutedForeground
            }
        }
    }

    function togglePanel(mode) {
        statusBar.controller.panelMode = statusBar.controller.panelMode === mode ? "" : mode
    }
}
