pragma ComponentBehavior: Bound
import QtQuick

// 通用确认对话框：标题 + 正文 + 取消/确认。破坏性操作（如移除项目）用
// destructive 传达代价；调用点负责在确认后才开始真正的操作。
Rectangle {
    id: dialogRoot

    anchors.fill: parent
    color: Theme.scrim
    z: 500

    property string title: ""
    property string message: ""
    property string confirmText: qsTr("确定")
    // 破坏性操作：确认按钮用破坏色
    property bool destructive: true
    // 单按钮信息框（如错误报告）隐藏取消
    property bool cancelVisible: true

    signal confirmed()
    signal cancelled()

    // 点击遮罩 = 取消
    MouseArea {
        anchors.fill: parent
        onClicked: dialogRoot.cancelled()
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
                text: dialogRoot.title !== "" ? dialogRoot.title : qsTr("确认操作")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
                width: parent.width
                wrapMode: Text.WordWrap
            }

            Text {
                visible: dialogRoot.message !== ""
                text: dialogRoot.message
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
                width: parent.width
                wrapMode: Text.WordWrap
            }

            Row {
                anchors.right: parent.right
                spacing: Theme.space4

                Rectangle {
                    visible: dialogRoot.cancelVisible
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
                        onClicked: dialogRoot.cancelled()
                    }
                }

                Rectangle {
                    width: confirmLabel.implicitWidth + 24
                    height: 32
                    radius: Theme.radiusControl
                    color: {
                        const base = dialogRoot.destructive ? Theme.destructive : Theme.primary
                        return confirmMouse.pressed ? Qt.darker(base, 1.1) : base
                    }
                    // 实心钮 hover 反馈（issue_3）：未按下时悬浮降透明度
                    opacity: confirmMouse.containsMouse && !confirmMouse.pressed ? 0.9 : 1
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                    Text {
                        id: confirmLabel
                        anchors.centerIn: parent
                        text: dialogRoot.confirmText
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightMedium
                        color: Theme.primaryForeground
                    }
                    MouseArea {
                        id: confirmMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: dialogRoot.confirmed()
                    }
                }
            }
        }
    }
}
