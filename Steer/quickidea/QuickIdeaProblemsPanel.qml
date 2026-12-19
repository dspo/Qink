pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// 问题面板：Diagnostics 事件聚合列表（按文件/severity 聚合），点击跳转。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property InsightController insightController: controller.insight

    color: Theme.background

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: Theme.space5
        spacing: Theme.space4

        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space4

            Text {
                text: qsTr("问题")
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Text {
                Layout.fillWidth: true
                text: qsTr("%1 错误 · %2 警告 · %3 信息")
                    .arg(root.insightController.errorCount)
                    .arg(root.insightController.warningCount)
                    .arg(root.insightController.infoCount)
                font.pixelSize: Theme.uiXs
                color: Theme.mutedForeground
            }
        }

        Text {
            Layout.fillWidth: true
            visible: root.insightController.totalCount === 0
            text: qsTr("暂无问题")
            font.pixelSize: Theme.uiSm
            color: Theme.faint
        }

        ListView {
            id: list

            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            model: root.insightController.diagnostics
            boundsBehavior: Flickable.StopAtBounds
            activeFocusOnTab: true
            currentIndex: -1
            focus: false

            function moveCurrent(delta) {
                const count = list.count
                if (count <= 0) return
                const current = list.currentIndex
                const next = current < 0
                    ? (delta > 0 ? 0 : count - 1)
                    : Math.max(0, Math.min(count - 1, current + delta))
                list.currentIndex = next
                list.positionViewAtIndex(next, ListView.Contain)
            }

            Keys.onUpPressed: function(event) {
                list.moveCurrent(-1)
                event.accepted = true
            }
            Keys.onDownPressed: function(event) {
                list.moveCurrent(1)
                event.accepted = true
            }
            Keys.onReturnPressed: {
                if (list.currentIndex >= 0)
                    root.insightController.openDiagnostic(list.currentIndex)
            }
            Keys.onEnterPressed: {
                if (list.currentIndex >= 0)
                    root.insightController.openDiagnostic(list.currentIndex)
            }
            Keys.onEscapePressed: root.controller.panelMode = ""

            delegate: Rectangle {
                id: row

                required property string path
                required property string relPath
                required property int line
                required property int col
                required property int endLine
                required property int endCol
                required property string severity
                required property string message
                required property string source
                required property string code
                required property int index

                width: list.width
                height: 28
                radius: Theme.radiusSmall
                color: row.index === list.currentIndex ? Theme.accent
                    : (rowMouse.containsMouse ? Theme.hover : Theme.hoverOff)

                Accessible.role: Accessible.ListItem
                Accessible.name: row.severity + " " + row.relPath + ":"
                    + (row.line + 1) + ":" + (row.col + 1) + " " + row.message

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: Theme.space3
                    anchors.rightMargin: Theme.space3
                    spacing: Theme.space3

                    Glyph {
                        name: row.severity === "error" ? "alert" : "info"
                        size: 11
                        tint: row.severity === "error" ? Theme.destructive
                            : (row.severity === "warning" ? Theme.warn : Theme.info)
                    }
                    Text {
                        Layout.preferredWidth: 120
                        text: row.relPath + ":" + (row.line + 1) + ":" + (row.col + 1)
                        elide: Text.ElideMiddle
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.ui2xs
                        color: Theme.mutedForeground
                    }
                    Text {
                        Layout.fillWidth: true
                        text: row.message
                        elide: Text.ElideRight
                        font.pixelSize: Theme.uiXs
                        color: Theme.foreground
                    }
                }

                MouseArea {
                    id: rowMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    onClicked: {
                        list.currentIndex = row.index
                        root.insightController.openDiagnostic(row.index)
                    }
                }
            }
        }
    }
}
