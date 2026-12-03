pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "MarkdownSplit.js" as MarkdownSplit

// 助手消息正文：稳定块 ListModel + 增量管线（profiler 根因修正，P1 必修）。
//
// lab 实验的根因是「每 flush 全量重拆分 + Repeater 数组替换 + 尾行 delegate 全重建」；
// 本组件落实四件套之二/三：
//   - blocks 是稳定 ListModel：新块 append、尾块 setProperty——delegate 实例跨 flush 存活；
//   - 流式期间只重解析尾块（未闭合 fence/quote 容忍到末尾），前缀块零接触；
//   - 尾块种类翻转（md 中打开 fence）时原行原地换角色（ListModel.set），blockId 不变。
// 稳定块 ID：bId = rowId + ":" + seq（seq 只增不改），注释锚点跨流式稳定（P2 消费）。
Column {
    id: root

    required property string rowId
    required property string text
    property bool streaming: false

    spacing: 10
    width: 400

    ListModel { id: blocks }

    // 增量游标：_syncedText 是已入模的文本前缀，_tailStart 是模型尾块的全文偏移
    property string _syncedText: ""
    property int _tailStart: 0
    property int _seq: 0

    onTextChanged: _sync()
    Component.onCompleted: _sync()

    function _sync() {
        const t = root.text
        if (t === _syncedText)
            return
        const res = MarkdownSplit.splitIncremental(_syncedText, _tailStart, t)
        _syncedText = t
        if (res.full) {
            blocks.clear()
            _seq = 0
            _tailStart = 0
        }
        // 尾块合入：首块尽量原行 set（delegate 存活），其余 append
        let i = 0
        const lastIdx = blocks.count - 1
        if (!res.full && res.tail.length > 0 && lastIdx >= 0) {
            const first = res.tail[0]
            const old = blocks.get(lastIdx)
            const firstLang = first.lang || "text"
            if (old.bType === first.type && (first.type !== "code" || old.bLang === firstLang)) {
                blocks.setProperty(lastIdx, "bText", first.text)
                blocks.setProperty(lastIdx, "bLang", firstLang)
            } else {
                // 种类翻转（md 尾块打开 fence 等）：原行原地换角色，保住 bId
                blocks.set(lastIdx, { bType: first.type, bText: first.text, bLang: firstLang, bId: old.bId })
            }
            i = 1
        }
        for (; i < res.tail.length; i++) {
            const b = res.tail[i]
            blocks.append({ bType: b.type, bText: b.text, bLang: b.lang || "text", bId: root.rowId + ":" + _seq })
            _seq++
        }
        if (res.tail.length > 0)
            _tailStart = res.tail[res.tail.length - 1].start
    }

    Repeater {
        model: blocks

        Loader {
            required property int index
            required property string bType
            required property string bText
            required property string bLang
            readonly property bool isTail: index === blocks.count - 1
            width: root.width
            // 尾块才可能在流式里变化；首选项按种类分派，仅翻种类时才换源组件
            sourceComponent: bType === "code" ? codeComp
                : bType === "quote" ? quoteComp
                : bType === "hr" ? hrComp : mdComp
        }
    }

    Component {
        id: mdComp

        Text {
            // host 是外层 Loader delegate（bText/bLang 角色在那里）；var 化通路
            // 让 delegate 角色经宿主转发，内嵌组件本身保持无模型依赖
            property var host: parent
            width: parent.width
            text: host.bText
            textFormat: Text.MarkdownText
            color: Theme.foreground
            font.pixelSize: 14
            wrapMode: Text.Wrap
            lineHeight: 1.5
            lineHeightMode: Text.ProportionalHeight
            linkColor: Theme.primary
            onLinkActivated: (link) => Qt.openUrlExternally(link)
        }
    }

    Component {
        id: codeComp

        CodeCard {
            property var host: parent
            width: parent.width
            code: host.bText
            lang: host.bLang
        }
    }

    Component {
        id: quoteComp

        Rectangle {
            id: quoteRoot
            property var host: parent
            width: parent.width
            height: quoteText.implicitHeight + 16
            radius: Theme.radiusControl
            color: Theme.inset

            Rectangle {
                x: 0
                y: 0
                width: 3
                height: parent.height
                color: Theme.primary
            }
            Text {
                id: quoteText
                x: 14
                y: 8
                width: parent.width - 24
                text: quoteRoot.host.bText
                textFormat: Text.MarkdownText
                color: Theme.mutedForeground
                font.pixelSize: 14
                wrapMode: Text.Wrap
                lineHeight: 1.5
                lineHeightMode: Text.ProportionalHeight
            }
        }
    }

    Component {
        id: hrComp

        Rectangle {
            width: parent.width
            height: 1
            color: Theme.line
        }
    }
}
