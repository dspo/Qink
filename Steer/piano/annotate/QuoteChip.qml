pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 一条已提交批注的 Composer chip：编号 + 原文（两行截断）+ 评论（三行截断）+
// 铅笔编辑 + 叉号移除。编号 = 作用域位置（与正文气泡、编辑卡共用）；悬停与正文
// 气泡互相高亮。铅笔/叉号沿用暂存行同款 22px hover 图标按钮语言。
Rectangle {
    id: root

    required property string quoteId
    required property string quoteText
    required property string comment
    required property int number
    required property bool hovered
    property int chipIndex: 0

    readonly property string trimmedComment: String(root.comment || "").trim()
    readonly property bool hasComment: root.trimmedComment !== ""

    signal editRequested()
    signal removeRequested()
    signal hoverEntered()
    signal hoverExited()

    objectName: "quoteChip_" + root.chipIndex
    width: parent ? parent.width : 0
    height: row.implicitHeight + Theme.space6 * 2
    radius: Theme.radiusControl
    color: root.hovered ? Theme.accent : Theme.muted

    HoverHandler {
        id: chipHover
        onHoveredChanged: {
            if (chipHover.hovered) root.hoverEntered()
            else root.hoverExited()
        }
    }

    Row {
        id: row
        x: Theme.space5
        y: Theme.space6
        width: root.width - Theme.space5 * 2
        spacing: Theme.space5

        AnnotationBadge {
            value: root.number
            variant: root.hasComment ? "comment" : "quote"
            anchors.top: parent.top
            anchors.topMargin: 1
        }

        Column {
            id: textColumn
            width: row.width - 16 - actions.width - row.spacing * 2
            spacing: Theme.space1

            Text {
                width: parent.width
                text: root.quoteText
                color: root.hasComment ? Theme.mutedForeground : Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiSm
                lineHeight: 1.33
                lineHeightMode: Text.ProportionalHeight
                wrapMode: Text.Wrap
                maximumLineCount: 2
                elide: Text.ElideRight
                textFormat: Text.PlainText
            }
            Text {
                width: parent.width
                visible: root.hasComment
                text: root.trimmedComment
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightMedium
                lineHeight: 1.33
                lineHeightMode: Text.ProportionalHeight
                wrapMode: Text.Wrap
                maximumLineCount: 3
                elide: Text.ElideRight
                textFormat: Text.PlainText
            }
        }

        Row {
            id: actions
            spacing: 0
            anchors.top: parent.top
            anchors.topMargin: -2

            // 编辑（回编辑卡；暂存消息同款 pencil 图标）
            Item {
                id: editBtn
                objectName: "quoteChipEdit_" + root.chipIndex
                width: 20
                height: 20
                opacity: editMouse.pressed ? 0.6 : 1
                activeFocusOnTab: true
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("编辑")
                Accessible.onPressAction: root.editRequested()
                Keys.onReturnPressed: root.editRequested()
                Keys.onEnterPressed: root.editRequested()
                Keys.onSpacePressed: root.editRequested()

                HoverHandler { id: editHover }
                Rectangle {
                    anchors.fill: parent
                    radius: Theme.radiusSmall
                    color: editHover.hovered ? Theme.hover : Theme.hoverOff
                    border.width: editBtn.activeFocus ? 1 : 0
                    border.color: Theme.primary
                }
                Glyph {
                    anchors.centerIn: parent
                    name: "pencil"
                    size: 12
                    tint: Theme.mutedForeground
                }
                MouseArea {
                    id: editMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.editRequested()
                }
            }

            // 移除（叉号；删除后 Composer 给 6 秒撤销窗）
            Item {
                id: removeBtn
                objectName: "quoteChipRemove_" + root.chipIndex
                width: 20
                height: 20
                opacity: removeMouse.pressed ? 0.6 : 1
                activeFocusOnTab: true
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("移除批注")
                Accessible.onPressAction: root.removeRequested()
                Keys.onReturnPressed: root.removeRequested()
                Keys.onEnterPressed: root.removeRequested()
                Keys.onSpacePressed: root.removeRequested()

                HoverHandler { id: removeHover }
                Rectangle {
                    anchors.fill: parent
                    radius: Theme.radiusSmall
                    color: removeHover.hovered ? Theme.hover : Theme.hoverOff
                    border.width: removeBtn.activeFocus ? 1 : 0
                    border.color: Theme.primary
                }
                Glyph {
                    anchors.centerIn: parent
                    name: "close"
                    size: 12
                    tint: removeHover.hovered ? Theme.destructive : Theme.mutedForeground
                }
                MouseArea {
                    id: removeMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.removeRequested()
                }
            }
        }
    }
}
