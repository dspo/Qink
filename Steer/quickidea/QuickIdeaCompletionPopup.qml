pragma ComponentBehavior: Bound
import QtQuick
import Steer

// LSP 补全候选弹层：绑定 CompletionController 的 model/currentIndex，键盘
// 选择由 EditorView keyHandler 接管；点击候选按当前行接受。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property CompletionController completion: controller.completion

    visible: completion.visible && completion.model.count > 0
    z: 90
    width: 380
    readonly property int listHeight: Math.min(220, Math.max(24, completion.model.count * 24))
    height: Math.min(272, 8 + listHeight + footerPanel.height)
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor
    clip: true

    ListView {
        id: list

        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.bottom: footerPanel.top
        anchors.margins: Theme.space2
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        model: root.completion.model
        currentIndex: root.completion.currentIndex

        delegate: Rectangle {
            id: row

            required property string label
            required property string labelDetail
            required property string detail
            required property string kind
            required property bool deprecated
            required property int index

            width: ListView.view ? ListView.view.width : 0
            height: 24
            radius: Theme.radiusSmall
            color: index === root.completion.currentIndex
                ? Theme.accent : (rowMouse.containsMouse ? Theme.hover : Theme.hoverOff)

            Row {
                anchors.fill: parent
                anchors.leftMargin: Theme.space4
                anchors.rightMargin: Theme.space4
                spacing: Theme.space4

                Text {
                    width: 56
                    anchors.verticalCenter: parent.verticalCenter
                    text: row.kind
                    elide: Text.ElideRight
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.ui2xs
                    color: Theme.faint
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: row.label
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.uiSm
                    font.weight: row.index === root.completion.currentIndex
                        ? Theme.weightSemibold : Theme.weightRegular
                    font.strikeout: row.deprecated
                    color: row.deprecated ? Theme.faint : Theme.foreground
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: row.labelDetail
                    visible: text.length > 0
                    font.pixelSize: Theme.uiXs
                    color: Theme.mutedForeground
                }
            }

            MouseArea {
                id: rowMouse
                anchors.fill: parent
                hoverEnabled: true
                onClicked: root.controller.acceptCompletion(row.index)
            }
        }
    }

    Rectangle {
        id: footerPanel

        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        height: visible ? 44 : 0
        visible: root.completion.detail.length > 0
                 || root.completion.documentation.length > 0
        color: Theme.muted

        Column {
            anchors.fill: parent
            anchors.margins: Theme.space3
            spacing: 1

            Text {
                width: parent.width
                text: root.completion.detail
                visible: text.length > 0
                elide: Text.ElideRight
                font.family: Theme.monoFont
                font.pixelSize: Theme.ui2xs
                color: Theme.foreground
            }
            Text {
                width: parent.width
                text: root.completion.documentation
                visible: text.length > 0
                elide: Text.ElideRight
                font.pixelSize: Theme.ui2xs
                color: Theme.mutedForeground
            }
        }
    }
}
