pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown
import QuickMirror.Editor

// Markdown 预览：复用后端块级解析（标题/段落/列表/代码块/表格/图片/引用/分隔线），
// 代码块用只读 EditorView 复用 QuickMirror 语法高亮；编辑同步刷新。块内 inline
// 内容经 StreamRichText（StreamDown AST→RichText，原始 HTML 字面转义）渲染。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property MarkdownDocument doc: controller.markdown

    color: Theme.background

    Rectangle {
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 1
        color: Theme.line
    }

    Flickable {
        id: flick

        anchors.fill: parent
        anchors.margins: 1
        contentWidth: width
        contentHeight: column.implicitHeight + 32
        clip: true
        boundsBehavior: Flickable.StopAtBounds

        Component {
        id: markdownCodeEditor

        EditorView {
            anchors.fill: parent
            readOnly: true
            fontFamily: Theme.monoFont
            fontSize: Theme.uiSm
            lineHeight: 1.4
            gutterVisible: true
            theme: Theme.dark ? "dark" : "light"
        }
    }

    Column {
            id: column

            x: Theme.space7
            y: Theme.space6
            width: flick.width - Theme.space7 * 2
            spacing: Theme.space5

            Text {
                visible: root.doc.blocks.length === 0
                width: column.width
                text: qsTr("打开 Markdown 文件以预览")
                font.pixelSize: Theme.uiSm
                color: Theme.faint
            }

            QuickIdeaSmallButton {
                visible: root.doc.blocks.length > 0
                label: root.doc.allowRemoteImages ? qsTr("远程图片：允许") : qsTr("远程图片：阻止")
                primary: root.doc.allowRemoteImages
                onActivated: root.doc.allowRemoteImages = !root.doc.allowRemoteImages
            }

            Repeater {
                model: root.doc.blocks.length

                delegate: Column {
                    id: blockColumn
                    required property int index
                    // BND-1: C++ MarkdownDocument 解析产出的块级 JSON 快照（动态结构）
                    readonly property var block: blockColumn.index >= 0
                        && blockColumn.index < root.doc.blocks.length
                        ? root.doc.blocks[blockColumn.index] : ({})
                    readonly property bool isCode: blockColumn.block.kind === "code"
                    readonly property string codeText: blockColumn.isCode
                        ? String(blockColumn.block.text) : ""

                    width: column.width
                    spacing: Theme.space3

                    StreamRichText {
                        visible: blockColumn.block.kind === "heading"
                        width: parent.width
                        markdown: blockColumn.block.kind === "heading"
                            ? String(blockColumn.block.text) : ""
                        allowRemoteImages: root.doc.allowRemoteImages
                        wrapMode: Text.Wrap
                        font.pixelSize: blockColumn.block.level === 1 ? Theme.readingLg
                            : blockColumn.block.level === 2 ? Theme.uiLg : Theme.readingBase
                        font.weight: Theme.weightSemibold
                        color: Theme.foreground
                        onLinkActivated: function(link) { root.doc.openLink(link) }
                    }

                    StreamRichText {
                        visible: blockColumn.block.kind === "paragraph"
                        width: parent.width
                        markdown: blockColumn.block.kind === "paragraph"
                            ? String(blockColumn.block.text) : ""
                        allowRemoteImages: root.doc.allowRemoteImages
                        wrapMode: Text.Wrap
                        font.pixelSize: Theme.readingBase
                        color: Theme.foreground
                        onLinkActivated: function(link) { root.doc.openLink(link) }
                    }

                    Row {
                        visible: blockColumn.block.kind === "list"
                        width: parent.width
                        spacing: Theme.space3

                        Text {
                            text: blockColumn.block.kind === "list"
                                ? String(blockColumn.block.marker) : ""
                            font.pixelSize: Theme.readingBase
                            color: Theme.mutedForeground
                        }
                        StreamRichText {
                            width: parent.width - 24
                            markdown: blockColumn.block.kind === "list"
                                ? String(blockColumn.block.text) : ""
                            allowRemoteImages: root.doc.allowRemoteImages
                            wrapMode: Text.Wrap
                            font.pixelSize: Theme.readingBase
                            color: Theme.foreground
                            onLinkActivated: function(link) { root.doc.openLink(link) }
                        }
                    }

                    Rectangle {
                        visible: blockColumn.block.kind === "quote"
                        width: parent.width
                        height: quoteLabel.implicitHeight + Theme.space6
                        color: Theme.muted
                        radius: Theme.radiusSmall

                        Rectangle {
                            anchors.left: parent.left
                            anchors.top: parent.top
                            anchors.bottom: parent.bottom
                            width: 2
                            color: Theme.primary
                        }
                        StreamRichText {
                            id: quoteLabel
                            anchors.left: parent.left
                            anchors.right: parent.right
                            anchors.verticalCenter: parent.verticalCenter
                            anchors.leftMargin: Theme.space4
                            anchors.rightMargin: Theme.space4
                            markdown: blockColumn.block.kind === "quote"
                                ? String(blockColumn.block.text) : ""
                            allowRemoteImages: root.doc.allowRemoteImages
                            wrapMode: Text.Wrap
                            font.pixelSize: Theme.uiBase
                            font.italic: true
                            color: Theme.mutedForeground
                            onLinkActivated: function(link) { root.doc.openLink(link) }
                        }
                    }

                    Rectangle {
                        visible: blockColumn.isCode
                        width: parent.width
                        height: blockColumn.isCode
                            ? Math.min(320, Math.max(32,
                                blockColumn.codeText.split("\n").length * 19 + 8)) + Theme.space4
                            : 0
                        color: Theme.inset
                        radius: Theme.radiusSmall
                        border.width: 1
                        border.color: Theme.line
                        clip: true

                        Loader {
                            id: codeLoader

                            anchors.left: parent.left
                            anchors.right: parent.right
                            anchors.top: parent.top
                            anchors.margins: Theme.space2
                            height: Math.min(320, Math.max(32,
                                blockColumn.codeText.split("\n").length * 19 + 8))
                            active: blockColumn.isCode
                            sourceComponent: markdownCodeEditor

                            onLoaded: {
                                // Loader.item 静态类型为 QObject；此处加载的是 EditorView。
                                // qmllint disable missing-property
                                item.text = Qt.binding(() => blockColumn.codeText)
                                // qmllint enable missing-property
                            }
                        }
                    }

                    Rectangle {
                        visible: blockColumn.block.kind === "table"
                        width: parent.width
                        height: tableColumn.implicitHeight + Theme.space4
                        color: Theme.background
                        border.width: 1
                        border.color: Theme.line
                        radius: Theme.radiusSmall
                        clip: true

                        Column {
                            id: tableColumn
                            x: Theme.space2
                            y: Theme.space2
                            spacing: 1

                            Repeater {
                                model: blockColumn.block.kind === "table"
                                    ? blockColumn.block.rows : []

                                delegate: Row {
                                    id: tableRow
                                    // BND-1: Qt model delegate payload
                                    required property var modelData
                                    required property int index
                                    spacing: 1

                                    Repeater {
                                        model: tableRow.modelData

                                        delegate: Rectangle {
                                            id: cell
                                            // BND-1: Qt model delegate payload
                                            required property var modelData
                                            required property int index
                                            width: 136
                                            height: cellLabel.implicitHeight + Theme.space3
                                            color: tableRow.index === 0 ? Theme.muted : Theme.background

                                            StreamRichText {
                                                id: cellLabel
                                                anchors.fill: parent
                                                anchors.margins: Theme.space2
                                                markdown: String(cell.modelData)
                                                allowRemoteImages: root.doc.allowRemoteImages
                                                wrapMode: Text.Wrap
                                                font.pixelSize: Theme.uiXs
                                                font.weight: tableRow.index === 0
                                                    ? Theme.weightSemibold : Theme.weightRegular
                                                color: Theme.foreground
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Image {
                        visible: blockColumn.block.kind === "image"
                            && String(blockColumn.block.imageSource || "").length > 0
                        width: parent.width
                        fillMode: Image.PreserveAspectFit
                        asynchronous: true
                        sourceSize.width: 900
                        source: blockColumn.block.kind === "image"
                            ? String(blockColumn.block.imageSource || "") : ""
                    }

                    Text {
                        visible: blockColumn.block.kind === "image"
                            && blockColumn.block.remoteBlocked === true
                        width: parent.width
                        text: qsTr("远程图片已阻止（点击上方开关允许加载）")
                        wrapMode: Text.Wrap
                        font.pixelSize: Theme.uiXs
                        color: Theme.mutedForeground
                    }

                    Rectangle {
                        visible: blockColumn.block.kind === "hr"
                        width: parent.width
                        height: 1
                        color: Theme.line
                    }
                }
            }
        }
    }
}
