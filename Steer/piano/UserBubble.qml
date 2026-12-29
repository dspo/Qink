pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// 用户消息横幅（pi-app v2）：整宽 muted 底 + 左侧 3px primary 色条 + 4px 圆角 +
// 8×12 内边距；正文走 Markdown 管线（14/22、breaks 保留换行）；行级动作由
// RowActions 挂载在横幅下方。视觉上与助手的引用块（透明底 + 中性竖线 + 次级墨色）
// 刻意区分。
//
// 图片回显：imageBlocks = pi.user 条目 content 的 image 块原样（{data:<base64>,
// mimeType}，durable 线上形状）。缩略图行 Flow 在正文下方，Image.source 由块内
// base64 合成 data URL，sourceSize 96（解码侧等比缩，不把原图交给 Image）；
// 解码失败 → status 非 Ready → 「图片不可用」占位块。
// 纯图消息（text 空 + 有图）：不渲染正文流，横幅只含缩略图行（无空气泡内衬）。
// 点击缩略图 → imageClicked(index) 上抛（TranscriptView 接 ImageViewerState.open）。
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

    signal imageClicked(int index)
    // 编辑重发（四期）：hover 右上铅笔 → 上抛原文本（宿主开编辑弹层，确认即 editFrom）
    signal editRequested(string text)
    // 编辑入口可用（宿主注入：只读页签不出场）
    property bool editable: false
    readonly property bool hovered: editHover.hovered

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

    // 缩略图边长（provider 源尺寸同值；卡片内衬 6）
    readonly property int thumbSize: 96

    width: 400
    height: bannerCol.height + 16

    radius: Theme.radiusSmall
    color: Theme.muted
    border.width: 0
    clip: true

    Rectangle {
        x: 0
        y: 0
        width: 3
        height: parent.height
        color: Theme.primary
    }

    HoverHandler {
        id: editHover
    }

    // 编辑铅笔（hover 右上角外侧；editable=false 不出场）
    Rectangle {
        objectName: "userBubbleEdit"
        visible: root.editable && root.hovered
        x: parent.width + Theme.space1
        y: -Theme.space1
        width: 20
        height: 20
        radius: 10
        color: editMouse.containsMouse ? Theme.hover : Theme.popover
        border.width: 1
        border.color: Theme.line
        Glyph {
            anchors.centerIn: parent
            name: "pencil"
            size: 11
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

    Item {
        id: bannerCol
        x: 15
        y: 8
        width: parent.width - 15 - 12
        implicitHeight: contentCol.height
        height: implicitHeight

        Column {
            id: contentCol
            width: parent.width
            spacing: Theme.space2

            // 正文：有文本才渲染（纯图消息不出空气泡内衬）
            Item {
                id: textSlot
                width: parent.width
                visible: root.hasText
                height: visible ? markdown.implicitHeight : 0

                StreamDocument {
                    id: userDoc
                    breaks: true
                }

                StreamHostMarkdown {
                    id: markdown
                    width: parent.width
                    rowId: root.rowId
                    document: userDoc
                    selectionController: root.selectionController
                }

                Component.onCompleted: if (root.hasText) userDoc.setMarkdown(root.text)
                Connections {
                    target: root
                    function onTextChanged() { if (root.hasText) userDoc.setMarkdown(root.text) }
                }
            }

            // 缩略图行（段三）：有图才占位
            Flow {
                id: thumbRow
                objectName: "userImageThumbRow"
                width: parent.width
                spacing: Theme.space2
                visible: root.hasImages

                Repeater {
                    model: root.imageRefs

                    Item {
                        id: thumbCell
                        required property var modelData
                        required property int index
                        objectName: "userImageThumb_" + index
                        width: root.thumbSize
                        height: root.thumbSize
                        focus: true
                        Keys.onPressed: (event) => {
                            if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                                root.imageClicked(thumbCell.index)
                                event.accepted = true
                            }
                        }

                        Rectangle {
                            id: frame
                            anchors.fill: parent
                            radius: Theme.radiusControl
                            color: Theme.raised
                            border.width: 1
                            border.color: Theme.line
                            clip: true

                            Image {
                                id: thumb
                                objectName: "userImageThumbImage_" + thumbCell.index
                                anchors.fill: parent
                                source: thumbCell.modelData.source
                                sourceSize.width: root.thumbSize
                                sourceSize.height: root.thumbSize
                                fillMode: Image.PreserveAspectCrop
                                asynchronous: true
                                cache: true
                                visible: status === Image.Ready
                            }

                            // 占位：provider 无副本 / 解码失败（非 Ready）
                            Rectangle {
                                anchors.fill: parent
                                visible: thumb.status !== Image.Ready
                                color: "transparent"
                                Text {
                                    anchors.centerIn: parent
                                    text: qsTr("图片不可用")
                                    color: Theme.faint
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiXs
                                    textFormat: Text.PlainText
                                }
                            }
                        }

                        MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.imageClicked(thumbCell.index)
                        }

                        Accessible.role: Accessible.ListItem
                        Accessible.name: qsTr("图片 %1").arg(thumbCell.index + 1)
                        Accessible.onPressAction: root.imageClicked(thumbCell.index)
                    }
                }
            }
        }
    }
}
