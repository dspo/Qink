pragma ComponentBehavior: Bound
import QtQuick
import StreamDown
import Steer

// The same document and selectable block tree survive the live → history handoff.
StreamHostMarkdown {
    id: root
    required property string markdown
    required property bool live
    property bool presenting: true
    property bool paced: true
    property bool pending: false
    property bool tracking: false
    property bool ready: false
    property string lastStatic
    streaming: live || pending
    richTextStyle: PianoRichTextStyle.styleSheet
    document: StreamDocument {
        id: doc
        breaks: true
        active: root.presenting
    }

    function sync() {
        if (!ready || !presenting) return
        if (live && paced) tracking = true
        if (tracking) {
            pending = true
        } else if (lastStatic !== markdown) {
            lastStatic = markdown
            doc.setMarkdown(markdown)
        }
    }
    function advance(seconds: real) {
        if (!doc.advanceTo(markdown, seconds, !live)) return
        pending = false
        if (!live) { tracking = false; lastStatic = markdown }
    }
    onMarkdownChanged: Qt.callLater(root.sync)
    onLiveChanged: Qt.callLater(root.sync)
    onPresentingChanged: if (presenting) Qt.callLater(root.sync)
    Component.onCompleted: {
        ready = true
        if (!live) root.sync()
        else Qt.callLater(root.sync)
    }
    FrameAnimation {
        running: root.pending && root.presenting
        onTriggered: root.advance(frameTime > 0 ? frameTime : 1 / 60)
    }
}
