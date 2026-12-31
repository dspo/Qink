pragma ComponentBehavior: Bound
import QtQuick
import Steer

Column {
    id: root
    required property list<var> blocks
    required property string messageKey
    required property string entryId
    required property string turn
    required property bool live
    required property int foldMode
    required property bool presenting
    required property PianoConversation conversation
    required property PianoPresentation presentation
    required property SelectionController controller
    required property real viewportTop
    required property real viewportHeight
    signal compensate(real delta)
    signal openAgent(string cid)
    signal inspect()

    // Only grow/shrink the index model. Replacing a JS array would recreate
    // every previous block on every delta, including the current selection.
    ListModel { id: positions }
    function reconcile() {
        while (positions.count < blocks.length) positions.append({slot: positions.count})
        if (positions.count > blocks.length)
            positions.remove(blocks.length, positions.count - blocks.length)
    }
    onBlocksChanged: reconcile()
    Component.onCompleted: reconcile()

    Repeater {
        model: positions
        delegate: Loader {
            id: part
            required property int slot
            readonly property string kind: String(root.blocks[slot]?.type ?? "")
            readonly property string value: String(root.blocks[slot]?.text ?? "")
            readonly property string thought: String(root.blocks[slot]?.thinking ?? "")
            readonly property string call: String(root.blocks[slot]?.id ?? "")
            // 回执卡默认开合（pi-app 规则）：ask_user_question 且是转录最后一行时
            // 默认展开；之后有新行时由 tool 组件的 Connections 自动折回（手点过由
            // timeline 的展开记忆接管）。
            readonly property bool askLast: kind === "toolCall"
                && slot === root.blocks.length - 1
                && String(root.blocks[slot]?.name ?? "") === "ask_user_question"
                && root.conversation !== null
                && root.conversation.latestEntryId === root.entryId
            readonly property string key: root.messageKey + ":c" + slot
            readonly property PianoTimeline timeline: root.conversation ? root.conversation.timeline : null
            property bool restoring: false
            width: root.width
            visible: active
            active: root.foldMode === 0 || (root.foldMode === 1 && kind === "text")
            sourceComponent: {
                if (kind === "toolCall" && call !== "") return tool
                if (kind === "thinking" && thought.trim() !== "")
                    return root.presentation.compactThoughts ? compact : detailed
                if (kind === "text" && /\S/.test(value)) return prose
                return null
            }
            function remember(open: bool) {
                if (restoring) return
                if (timeline) timeline.remember(key, root.turn, open)
                if (open) root.inspect()
            }
            function restore(item: QtObject, propertyName: string, fallback: bool) {
                restoring = true
                item[propertyName] = timeline !== null && timeline.hasOpen(key)
                    ? timeline.isOpen(key) : fallback
                restoring = false
            }
            Component {
                id: prose
                Item {
                    implicitHeight: md.implicitHeight > 0 ? md.implicitHeight + 8 : 0
                    PianoMarkdown {
                        id: md
                        objectName: "answerMarkdown"
                        y: 4
                        viewportHeight: root.viewportHeight
                        viewportTop: root.viewportTop - part.y - y
                        onCompensate: delta => root.compensate(delta)
                        width: parent.width
                        rowId: part.key
                        markdown: part.value
                        live: root.live
                        presenting: root.presenting
                        paced: root.presentation.paced
                        selectionController: root.controller
                    }
                }
            }
            Component {
                id: compact
                PianoThought {
                    width: part.width
                    rowId: part.key
                    text: part.thought
                    live: root.live
                    controller: root.controller
                    presenting: root.presenting
                    Component.onCompleted: part.restore(this, "expanded", false)
                    onExpandedChanged: part.remember(expanded)
                }
            }
            Component {
                id: detailed
                PianoThought {
                    width: part.width
                    rowId: part.key
                    text: part.thought
                    detailed: true
                    live: root.live
                    controller: root.controller
                    presenting: root.presenting
                    Component.onCompleted: part.restore(this, "expanded", false)
                    onExpandedChanged: part.remember(expanded)
                }
            }
            Component {
                id: tool
                ToolCard {
                    id: toolCard
                    width: part.width
                    callId: part.call
                    toolModel: root.conversation ? root.conversation.toolCalls : null
                    compact: root.presentation.compactTools
                    Component.onCompleted: part.restore(this, "expanded", part.askLast)
                    Connections {
                        target: part
                        function onAskLastChanged() {
                            if (!part.askLast && toolCard.expanded)
                                toolCard.expanded = false
                        }
                    }
                    onExpandedChanged: part.remember(expanded)
                    onSubagentOpenRequested: cid => root.openAgent(cid)
                }
            }
        }
    }
}
