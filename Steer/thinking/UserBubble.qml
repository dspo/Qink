pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// 用户消息横幅（pi-app v2）：整宽 muted 底 + 左侧 3px primary 色条 + 4px 圆角 +
// 8×12 内边距；正文走 Markdown 管线（14/22、breaks 保留换行）；复制与编辑由
// RowActions 挂载在横幅下方（左起 icon 行），复制口径始终取行模型里的原始 Markdown。
// 视觉上与助手的引用块（透明底 + 中性竖线 + 次级墨色）刻意区分。
Rectangle {
    id: root

    required property string text
    property string rowId: "user"
    readonly property Item markdownBlock: markdown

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

    Item {
        id: bannerCol
        x: 15
        y: 8
        width: parent.width - 15 - 12
        implicitHeight: markdown.implicitHeight
        height: implicitHeight

        StreamDocument {
            id: userDoc
            breaks: true
        }

        StreamHostMarkdown {
            id: markdown
            width: parent.width
            rowId: root.rowId
            document: userDoc
        }

        Component.onCompleted: userDoc.setMarkdown(root.text)
        Connections {
            target: root
            function onTextChanged() { userDoc.setMarkdown(root.text) }
        }
    }
}
