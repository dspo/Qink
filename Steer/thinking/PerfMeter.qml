pragma ComponentBehavior: Bound
import QtQuick

// 帧间隔采样（验收工具，lab PerfMeter 移植）：FrameAnimation 每帧回调，
// frameTime 为距上帧秒数。report() 给 avg/p95/max 与折算 fps——流式重排
// 抖动的量化证据。默认不跑（offscreen 口径 caveat 见 UI 方案 §6）。
QtObject {
    id: root

    property bool running: false
    property var samples: []
    property string live: ""

    function reset() {
        samples = []
        live = ""
    }

    function report() {
        if (samples.length === 0)
            return "no samples"
        const s = samples.slice().sort(function(a, b) { return a - b })
        let sum = 0
        for (let i = 0; i < s.length; i++)
            sum += s[i]
        const avg = sum / s.length
        const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
        const max = s[s.length - 1]
        return "n=" + s.length + " avg=" + avg.toFixed(2) + "ms p95=" + p95.toFixed(2)
            + "ms max=" + max.toFixed(2) + "ms fps~" + (1000 / avg).toFixed(1)
    }

    property FrameAnimation fa: FrameAnimation {
        running: root.running
        onTriggered: {
            if (!root.running)
                return
            root.samples.push(frameTime * 1000)
            if (root.samples.length > 6000)
                root.samples.shift()
            const n = root.samples.length
            let sum = 0
            const from = Math.max(0, n - 60)
            for (let i = from; i < n; i++)
                sum += root.samples[i]
            root.live = (1000 / (sum / (n - from))).toFixed(0) + " fps"
        }
    }
}
