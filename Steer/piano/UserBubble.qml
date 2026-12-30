pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// 用户消息横幅（原型定稿版 / pi-app v2 表面）：整宽 muted 底 + 4px 圆角 +
// 左侧 3px primary 色条 + 8×12 内边距，无外框。正文走 Markdown 管线（breaks
// 保留用户敲的换行，14/24 节奏），默认钳 10 行（超出时底部渐隐 + 居中「展开 /
// 收起」chip）；底部控件行：复制图标靠左（点击写系统剪贴板）、展开 chip 居中、
// hover 时右端出现编辑铅笔（editable 才出，上抛 editRequested）。
//
// 图片回显：imageBlocks = pi.user 条目 content 的 image 块原样（{data, mimeType}）。
// 缩略图行在正文下方；点击 → imageClicked(index) 上抛（宿主接 ImageViewerState.open）。
Rectangle {
    id: root

    required property string text
    property string rowId: "user"
    // image 块数组（durable content 原样；元素 {data, mimeType}）
    property list<var> imageBlocks: []
    // 选区控制器透传（正文可拖选/引用批注；TranscriptView 注入）
    property QtObject selectionController: null
    // 缩略图引用（块数组 → data URL；imageBlocks 变化即重算）
    readonly property list<var> imageRefs: root._buildImageRefs()
    readonly property bool hasImages: imageRefs.length > 0
    readonly property bool hasText: text.trim() !== ""
    readonly property Item markdownBlock: markdown
    // 行级动作由宿主 RowActions 挂在横幅下方（保持既有契约）
    signal imageClicked(int index)
    // 编辑重发：hover 右端铅笔 → 上抛原文本（宿主开编辑弹层，确认即 editFrom）
    signal editRequested(string text)
    property bool editable: false
    property bool expanded: false

    readonly property real padX: 12
    readonly property real padY: 8
    readonly property real lineHeight: 24          // 正文 14/24（pi-app Markdown 节奏）
    readonly property int clampLines: 10
    readonly property real clampHeight: root.lineHeight * root.clampLines
    // 溢出判定：全文高 > 钳制高（宽度变化时自然重估）
    readonly property bool overflows: root.hasText && markdown.implicitHeight > root.clampHeight + 1
    // 缩略图边长（provider 源尺寸同值；卡片内衬 6）
    readonly property int thumbSize: 96
    readonly property bool hovered: hoverHandler.hovered

    function _buildImageRefs() {
        const out = []
        for (let i = 0; i < imageBlocks.length; i++) {
            const block = imageBlocks[i]
            const mime = String(block.mimeType || "image/png")
            out.push({ source: "data:" + mime + ";base64," + String(block.data || ""),
                mimeType: mime })
        }
        return out
    }

    // 焦点归还：查看器收起后聚焦第 index 张缩略图（键盘用户不掉到文档开头）
    function focusThumb(index) {
        for (let i = 0; i < thumbRow.children.length; i++) {
            const c = thumbRow.children[i]
            if (c.index === index) { c.forceActiveFocus(); return }
        }
    }

    width: parent ? parent.width : 0
    height: column.height + root.padY * 2

    radius: Theme.radiusSmall
    color: Theme.muted
    border.width: 0
    clip: true

    // 左缘 3px primary 色条：这是用户的话
    Rectangle {
        x: 0
        y: 0
        width: 3
        height: parent.height
        color: Theme.primary
    }

    HoverHandler {
        id: hoverHandler
    }

    Column {
        id: column
        x: root.padX + 3
        y: root.padY
        width: root.width - (root.padX + 3) - root.padX
        spacing: 6

        // 正文：钳制态限高 + 底部渐隐；展开态或未溢出时全文
        Item {
            id: bodyWrap
            visible: root.hasText
            width: column.width
            height: !root.hasText ? 0
                : (root.expanded || !root.overflows ? markdown.implicitHeight : root.clampHeight)
            clip: true

            StreamDocument {
                id: userDoc
                breaks: true
            }

            StreamHostMarkdown {
                id: markdown
                width: bodyWrap.width
                rowId: root.rowId
                document: userDoc
                selectionController: root.selectionController
                richTextStyle: PianoRichTextStyle.styleSheet
                lineHeightFactor: root.lineHeight / Theme.uiLg
            }

            Component.onCompleted: if (root.hasText) userDoc.setMarkdown(root.text)
            Connections {
                target: root
                function onTextChanged() { if (root.hasText) userDoc.setMarkdown(root.text) }
            }

            // 钳制态的底部渐隐：到横幅底色，不挡交互
            Rectangle {
                visible: !root.expanded && root.overflows
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                height: 44
                gradient: Gradient {
                    GradientStop { position: 0.0; color: Qt.alpha(Theme.muted, 0) }
                    GradientStop { position: 1.0; color: Theme.muted }
                }
            }
        }

        // 图片缩略图行（有图才占位；点击上抛 imageClicked）
        Flow {
            id: thumbRow
            objectName: "userImageThumbRow"
            visible: root.hasImages
            width: column.width
            spacing: Theme.space2

            Repeater {
                model: root.imageRefs

                Rectangle {
                    id: thumb
                    required property var modelData
                    required property int index

                    objectName: "userImageThumb_" + thumb.index
                    width: root.thumbSize
                    height: root.thumbSize
                    radius: Theme.radiusSmall
                    color: Theme.inset
                    clip: true
                    focus: false
                    activeFocusOnTab: true

                    Keys.onReturnPressed: root.imageClicked(thumb.index)
                    Keys.onEnterPressed: root.imageClicked(thumb.index)
                    Image {
                        id: thumbImage
                        objectName: "userImageThumbImage_" + thumb.index
                        anchors.fill: parent
                        source: thumb.modelData.source
                        sourceSize: Qt.size(root.thumbSize, root.thumbSize)
                        fillMode: Image.PreserveAspectCrop
                        asynchronous: true
                        cache: false
                    }

                    Rectangle {
                        anchors.fill: parent
                        visible: thumbImage.status !== Image.Ready
                        radius: Theme.radiusSmall
                        color: Theme.inset
                        Text {
                            anchors.centerIn: parent
                            text: qsTr("图片不可用")
                            color: Theme.faint
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiXs
                        }
                    }

                    Rectangle {
                        anchors.fill: parent
                        color: "transparent"
                        border.width: thumb.activeFocus ? 2 : 0
                        border.color: Theme.primary
                        radius: Theme.radiusSmall
                    }

                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                            thumb.forceActiveFocus()
                            root.imageClicked(thumb.index)
                        }
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("图片 %1").arg(thumb.index + 1)
                    Accessible.onPressAction: {
                        thumb.forceActiveFocus()
                        root.imageClicked(thumb.index)
                    }
                }
            }
        }

        // 底部控件行（横幅内部）：复制图标靠左、展开/收起 chip 居中、编辑铅笔
        // hover 才在右端出现（editable 才出）
        Item {
            id: footer
            width: column.width
            height: 24

            // 展开 / 收起 chip（仅溢出时显示；居中）
            Rectangle {
                id: chip
                visible: root.overflows
                anchors.horizontalCenter: parent.horizontalCenter
                anchors.verticalCenter: parent.verticalCenter
                width: 44
                height: 20
                radius: Theme.radiusFull
                color: chipMouse.containsMouse ? Theme.hover : Theme.card
                border.width: 1
                border.color: Theme.line

                Glyph {
                    anchors.centerIn: parent
                    name: root.expanded ? "chevrons-up" : "chevrons-down"
                    size: 12
                    tint: Theme.mutedForeground
                }

                MouseArea {
                    id: chipMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.expanded = !root.expanded
                    Accessible.role: Accessible.Button
                    Accessible.name: root.expanded ? qsTr("收起") : qsTr("展开全文")
                    Accessible.onPressAction: root.expanded = !root.expanded
                    activeFocusOnTab: true
                    Keys.onReturnPressed: root.expanded = !root.expanded
                }
            }

            // 复制：靠左，图标墨线与正文左缘对齐；点击写入系统剪贴板
            //（QML 无独立剪贴板 API，借用隐藏 TextEdit 的复制通道，与 CodeCard 同法）
            IconButton {
                id: copyButton
                objectName: "userCopyIcon"
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
                name: "copy"
                iconSize: 14
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("复制")
                onActivated: {
                    clipEdit.text = root.text
                    clipEdit.selectAll()
                    clipEdit.copy()
                }
            }

            // 剪贴板桥（隐藏）
            TextEdit {
                id: clipEdit
                visible: false
                width: 0
                height: 0
            }

            // 编辑铅笔（hover 右端；editable 才出）
            Rectangle {
                id: editBtn
                objectName: "userBubbleEdit"
                visible: root.editable && root.hovered
                anchors.right: parent.right
                anchors.verticalCenter: parent.verticalCenter
                width: 22
                height: 22
                radius: Theme.radiusControl
                color: editMouse.containsMouse ? Theme.hover : "transparent"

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
                    onClicked: root.editRequested(root.text)
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("编辑并重新发送")
                Accessible.onPressAction: root.editRequested(root.text)
            }
        }
    }
}
