pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 就地用法弹窗（对标 OpenIDEA UsagesPopup.tsx）：鼠标导航落在定义本身时，按 IDEA ⌘B
// 语义列出该符号的用法——文件图标 + 相对路径:行号 + 行文本预览（匹配段加粗高亮，
// 对应 UsagesPreview 的 cm-lsp-usage-match）。
// 焦点策略：弹窗不抢编辑器焦点（与其它弹层一致）；↑↓/Enter/Esc 由 QuickIdeaController
// 的统一键盘入口转交 NavigationController（moveUsageSelection / activateUsageItem /
// dismissUsagesPopup），本组件只渲染 currentRow 高亮并响应鼠标。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property NavigationController nav: controller.navigation

    visible: nav.usagesPopupVisible && nav.usages.count > 0
    z: 96
    width: 560
    height: Math.min(344, 36 + nav.usages.count * 26)
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor
    clip: true

    // 可见性完全由 C++ usagesPopupVisible 驱动（模型为空时 C++ 不会打开弹窗），
    // 因此无需在此处反向通知关闭。

    // 标题行：用法（N）——与 OpenIDEA「Usages of X · N found」同义。
    Text {
        id: usagesHeader

        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: Theme.space3
        anchors.topMargin: Theme.space2
        height: 24
        text: root.nav.usagesTitle
        font.pixelSize: Theme.uiSm
        font.weight: Theme.weightMedium
        color: Theme.foreground
    }

    ListView {
        id: list

        anchors.top: usagesHeader.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: Theme.space1
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        model: root.nav.usages
        currentIndex: root.nav.usagesCurrentRow
        // 键盘 ↑↓ 移动当前项时保证可见（长列表超过可视行数时自动滚动）；
        // 滚轮/拖动交互保留（interactive 默认 true）。
        onCurrentIndexChanged: {
            if (currentIndex >= 0) positionViewAtIndex(currentIndex, ListView.Contain)
        }

        delegate: Rectangle {
            id: row

            required property string relPath
            required property int line
            required property string previewHtml
            required property int index

            readonly property bool current: root.nav.usagesCurrentRow === row.index

            width: ListView.view ? ListView.view.width : 0
            height: 26
            radius: Theme.radiusSmall
            color: row.current ? Theme.hover : (rowMouse.containsMouse ? Theme.hoverOff : "transparent")

            Row {
                anchors.fill: parent
                anchors.leftMargin: Theme.space2
                anchors.rightMargin: Theme.space2
                spacing: Theme.space3

                QuickIdeaFileIcon {
                    anchors.verticalCenter: parent.verticalCenter
                    iconType: root.controller.iconTypeFor(row.relPath, false)
                    size: 12
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: row.relPath + ":" + (row.line + 1)
                    font.pixelSize: Theme.uiXs
                    color: Theme.mutedForeground
                }
                Text {
                    id: previewText

                    anchors.verticalCenter: parent.verticalCenter
                    width: Math.max(0, parent.width - x - Theme.space2)
                    text: row.previewHtml
                    textFormat: Text.StyledText
                    elide: Text.ElideRight
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.uiXs
                    color: Theme.foreground
                }
            }
            MouseArea {
                id: rowMouse

                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.nav.openUsageItem(row.index)
            }
        }
    }
}
