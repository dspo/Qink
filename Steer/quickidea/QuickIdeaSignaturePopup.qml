pragma ComponentBehavior: Bound
import QtQuick
import Steer

// LSP 签名帮助弹层：signatureHtml（RichText）+ 可选文档；随光标/参数更新。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property HoverController hover: controller.hover

    visible: hover.signatureVisible
    z: 86
    width: Math.min(460, signatureColumn.implicitWidth + 20)
    height: signatureColumn.implicitHeight + 14
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor

    Column {
        id: signatureColumn

        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.margins: Theme.space4
        spacing: Theme.space2

        Text {
            id: signatureLabel
            width: parent.width
            text: root.hover.signatureHtml
            textFormat: Text.RichText
            wrapMode: Text.Wrap
            font.family: Theme.monoFont
            font.pixelSize: Theme.uiSm
            color: Theme.foreground
        }
        Text {
            width: parent.width
            text: MarkdownCompat.escapeHtmlTags(root.hover.signatureDocumentation)
            visible: text.length > 0
            textFormat: Text.MarkdownText
            wrapMode: Text.Wrap
            font.pixelSize: Theme.uiXs
            color: Theme.mutedForeground
        }
    }
}
