pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 轮导航侧轨：turnHeader 行摘要的缩略刻度，点击跳转到对应轮折叠头。
// turns 由 TranscriptView 从行模型归约投喂：[{rowIndex, turnId, label,
// durationMs, open, latest}]——侧轨自身零模型依赖，纯展示+意图信号。
Item {
    id: root

    property var turns: []
    signal jumpRequested(int rowIndex)

    width: 22

    // 刻度点：轮多时可滚（百轮压测），hover 显 label
    Flickable {
        anchors.fill: parent
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        contentWidth: width
        contentHeight: railColumn.implicitHeight

        Column {
            id: railColumn
            width: parent.width
            spacing: 6

            Repeater {
                model: root.turns

                Rectangle {
                    id: tick
                    required property var modelData
                    required property int index
                    width: 14
                    height: 14
                    radius: 7
                    color: tick.modelData.open ? Theme.primary : Theme.track
                    border.width: tick.modelData.latest ? 2 : 1
                    border.color: tick.modelData.latest ? Theme.info : Theme.borderColor

                    // 当前展开轮内实心点，折叠轮空心，最新轮描边提示
                    Rectangle {
                        anchors.centerIn: parent
                        width: 6
                        height: 6
                        radius: 3
                        visible: tick.modelData.open
                        color: Theme.primaryForeground
                    }

                    MouseArea {
                        id: tickMouse
                        anchors.fill: parent
                        anchors.margins: -4
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.jumpRequested(tick.modelData.rowIndex)
                    }

                    // hover 气泡：轮 label（tooltip 语义）
                    Rectangle {
                        id: bubble
                        anchors.right: parent.left
                        anchors.rightMargin: 6
                        anchors.verticalCenter: parent.verticalCenter
                        width: bubbleText.implicitWidth + 14
                        height: 22
                        radius: Theme.radiusRow
                        color: Theme.popover
                        border.width: 1
                        border.color: Theme.borderColor
                        visible: tickMouse.containsMouse
                        z: 1

                        Text {
                            id: bubbleText
                            anchors.centerIn: parent
                            text: tick.modelData.label
                            color: Theme.foreground
                            font.pixelSize: 11
                        }
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("跳转到轮：%1").arg(tick.modelData.label)
                }
            }
        }
    }

    // 空态：不足两轮不渲染刻度（单轮会话无导航价值）
    visible: root.turns.length > 1
}
