pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import Steer

// Automated streaming performance bench for the Thinking path:
// real TranscriptView + TranscriptStore.reduce -> StreamDocument append ->
// ThinkingCard / StreamHostMarkdown -> Text.RichText blocks.
// Run via script/bench-streamdown.py (offscreen, measures process CPU/RSS).
Window {
    id: root

    width: 920
    height: 760
    visible: !root.hiddenRender
    color: Theme.background

    readonly property bool hiddenRender: Qt.application.arguments.indexOf("--hidden") >= 0
    readonly property bool followStream: Qt.application.arguments.indexOf("--no-follow") < 0
    property string corpus: ""
    property int cursor: 0
    property int frames: 0
    property int sections: 140
    property int chunkSize: 256
    property int intervalMs: 40
    property int totalMs: 0
    property int maxMs: 0

    readonly property int doneDelayMs: 120

    TranscriptView {
        id: view

        anchors.fill: parent
        anchors.margins: 8
        follow: root.followStream
    }

    Timer {
        id: feeder

        interval: root.intervalMs
        repeat: true
        running: false
        onTriggered: root.step()
    }

    Timer {
        id: finishTimer

        interval: root.doneDelayMs
        repeat: false
        onTriggered: Qt.quit()
    }

    Component.onCompleted: {
        root.chunkSize = root.argInt("--chunk=", 256)
        root.sections = root.argInt("--sections=", 140)
        root.intervalMs = root.argInt("--interval=", 40)
        root.start()
    }

    function argInt(prefix, fallback) {
        for (let i = 0; i < Qt.application.arguments.length; i++) {
            const a = String(Qt.application.arguments[i])
            if (a.indexOf(prefix) === 0) return parseInt(a.substring(prefix.length))
        }
        return fallback
    }

    function sectionText(i) {
        const base = "这一段用于模拟 Thinking 流式输出中的长段落文本，包含中文标点、数字 123 与英文 words，用于验证块级增量解析不会在每一帧重排整篇文档。"
        return "## 第 " + i + " 节\n\n" + base.repeat(4) + "\n\n- 要点 A" + i + "\n- 要点 B" + i + "\n\n"
    }

    function buildCorpus() {
        let out = ""
        for (let i = 0; i < root.sections; i++) out += root.sectionText(i)
        return out
    }

    function start() {
        view.reduce({ type: "turn_start", id: "1", at: 1 })
        view.reduce({ type: "user", text: "bench", at: 2 })
        view.reduce({ type: "message_start", at: 3 })
        root.corpus = root.buildCorpus()
        console.log("BENCH_START")
        feeder.start()
    }

    function step() {
        const t0 = Date.now()
        const end = Math.min(root.cursor + root.chunkSize, root.corpus.length)
        const delta = root.corpus.slice(root.cursor, end)
        root.cursor = end
        view.reduce({ type: "reasoning_update", delta: delta, at: 4 + root.frames })
        root.record(Date.now() - t0)
        if (root.cursor >= root.corpus.length)
            root.finish()
    }

    function record(ms) {
        root.frames += 1
        root.totalMs += ms
        if (ms > root.maxMs) root.maxMs = ms
    }

    function finish() {
        feeder.stop()
        const row = view.rowsModel.count - 1
        const doc = view.rowsModel.streamDocument(row, "thoughts")
        const blocks = doc ? doc.count : -1
        console.log("BENCH_RESULT frames=" + root.frames + " chars=" + root.corpus.length
                    + " blocks=" + blocks + " avgMs=" + (root.totalMs / Math.max(1, root.frames)).toFixed(2)
                    + " maxMs=" + root.maxMs)
        finishTimer.start()
    }
}
