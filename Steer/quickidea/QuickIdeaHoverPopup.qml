pragma ComponentBehavior: Bound
import QtQuick
import Steer

// LSP hover 弹层：展示类型/文档 Markdown 文本；定位由宿主按 cursorRectangle 计算。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property HoverController hover: controller.hover

    visible: hover.hoverVisible
    z: 85
    width: Math.min(440, Math.max(160, hoverLabel.implicitWidth + 20))
    height: Math.min(220, hoverLabel.contentHeight + 16)
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor
    clip: true

    Text {
        id: hoverLabel

        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.margins: Theme.space4
        text: MarkdownCompat.escapeHtmlTags(root.hover.hoverText)
        textFormat: Text.MarkdownText
        wrapMode: Text.Wrap
        font.pixelSize: Theme.uiSm
        color: Theme.foreground
    }
}
