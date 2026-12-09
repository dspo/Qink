pragma ComponentBehavior: Bound
import QtQuick

// 终止确认对话框（docs/sheet-termination-protocol.md）：宿主所有、批量渲染。
// 各 sheet 实现者决定要不要问（askUser）并给出自己的人话理由；本对话框只负责
// 把收齐的理由列出来、让用户裁决「取消 / 仍要终止」。内容语义分散在各 body，
// 渲染/批量/模态集中在这里（卫生集中）。Main.qml 以 Loader 绑 drain.phase 挂载。
Rectangle {
    id: dialogRoot

    anchors.fill: parent
    color: Theme.scrim
    z: 500

    // 标题（如「归档“容器名”？」）与各 sheet 上报的理由列表
    property string title: ""
    property var reasons: []

    signal continueRequested()
    signal cancelRequested()

    // 点击遮罩 = 取消
    MouseArea {
        anchors.fill: parent
        onClicked: dialogRoot.cancelRequested()
    }

    Rectangle {
        id: card
        anchors.centerIn: parent
        width: 460
        height: cardColumn.implicitHeight + 40
        radius: Theme.radiusCard
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor

        MouseArea { anchors.fill: parent }   // 阻断透传

        Column {
            id: cardColumn
            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space5

            Text {
                text: dialogRoot.title !== "" ? dialogRoot.title : qsTr("仍有工作在进行")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
                width: parent.width
                wrapMode: Text.WordWrap
            }

            Text {
                text: qsTr("以下工作仍在进行，继续将中止它们：")
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
                width: parent.width
                wrapMode: Text.WordWrap
            }

            Repeater {
                model: dialogRoot.reasons

                delegate: Rectangle {
                    id: reasonRow
                    required property var modelData
                    width: cardColumn.width
                    height: reasonText.implicitHeight + 16
                    radius: Theme.radiusControl
                    color: Theme.background
                    border.width: 1
                    border.color: Theme.line

                    Text {
                        id: reasonText
                        anchors.fill: parent
                        anchors.margins: Theme.space5
                        text: String(reasonRow.modelData)
                        font.pixelSize: Theme.uiSm
                        color: Theme.foreground
                        wrapMode: Text.WordWrap
                    }
                }
            }

            Text {
                text: qsTr("会话记录与布局会保留。")
                font.pixelSize: Theme.uiXs
                color: Theme.faint
                width: parent.width
                wrapMode: Text.WordWrap
            }

            Row {
                anchors.right: parent.right
                spacing: Theme.space4

                Rectangle {
                    width: cancelLabel.implicitWidth + 24
                    height: 32
                    radius: Theme.radiusControl
                    color: cancelMouse.containsMouse ? Theme.hover : Theme.hoverOff
                    border.width: 1
                    border.color: Theme.line
                    opacity: cancelMouse.pressed ? 0.7 : 1
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                    Text {
                        id: cancelLabel
                        anchors.centerIn: parent
                        text: qsTr("取消")
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightMedium
                        color: Theme.foreground
                    }
                    MouseArea {
                        id: cancelMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: dialogRoot.cancelRequested()
                    }
                }

                Rectangle {
                    width: continueLabel.implicitWidth + 24
                    height: 32
                    radius: Theme.radiusControl
                    color: continueMouse.pressed ? Qt.darker(Theme.destructive, 1.1) : Theme.destructive
                    // 实心钮 hover 反馈（issue_3）：未按下时悬浮降透明度
                    opacity: continueMouse.containsMouse && !continueMouse.pressed ? 0.9 : 1
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                    Text {
                        id: continueLabel
                        anchors.centerIn: parent
                        text: qsTr("仍要终止")
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightMedium
                        color: Theme.primaryForeground
                    }
                    MouseArea {
                        id: continueMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: dialogRoot.continueRequested()
                    }
                }
            }
        }
    }
}
