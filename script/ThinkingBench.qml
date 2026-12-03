pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// thinking sheet P1 验收台架（脱离 shell 独跑 body；不进应用模块）。
// 用法（qml 工具直跑；qml 工具把多余 argv 当 QML 文件加载，故配置走 JSON 文件）：
//   script/thinking-shots.sh 先写 <bench-copy-dir>/bench-config.json 再调
//   qml -I <bench-copy-dir> script/ThinkingBench.qml
// config: { "scenario": "tour|stream|stress|long|snapshot-stream",
//           "shot": "落盘路径", "light": true|false, "perf": true|false }
// 完成判定：busy 落 false（时间线走完）后 800ms 落定截图退出；180s 强制兜底。
ApplicationWindow {
    id: win

    width: 880
    height: 1040
    visible: true
    color: Theme.background

    readonly property string configUrl: Qt.resolvedUrl("../build/bench/bench-config.json")
    property var cfg: null
    readonly property string scenario: cfg ? (cfg.scenario || "tour") : ""
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property bool light: cfg ? cfg.light === true : false
    readonly property bool perfMode: cfg ? cfg.perf === true : false
    // top=1：截图前回顶（recap chips 等转录头部内容的目视验收）
    readonly property bool topMode: cfg ? cfg.top === true : false
    // fold=1：截图前折起第一轮（轮折叠头「已工作 {duration}」目视验收）
    readonly property bool foldMode: cfg ? cfg.fold === true : false
    // query 非空：截图前按查询开查找（FindBar + 命中环目视验收）
    readonly property string findQuery: cfg ? (cfg.query || "") : ""
    // P3-H：queue 非空 → 截图前注入 mock 待发队列（queue/steer 面板目视验收）；
    // queueEdit=1 → 再进首条行内编辑态
    readonly property var queueSeed: cfg && cfg.queue ? cfg.queue : []
    readonly property bool queueEditMode: cfg ? cfg.queueEdit === true : false
    // open 数组：截图前展开第一张匹配卡（"todo" / "agent" / "subagent"，P3-H 泳道目视验收）
    readonly property var openCards: cfg && cfg.open ? cfg.open : []

    title: "thinking bench"

    Component.onCompleted: {
        // 兜底计时无条件启动：配置缺失/读取失败也按超时退出，不挂死
        forceGuard.restart()
        // 异步读配置：onreadystatechange 到手才置 cfg → Loader 挂 sheet
        // （sheet 的 Component.onCompleted 会立刻 open，配置必须先到位）。
        // 不用 sync XHR——QML 主线程上它会永久阻塞；读本地文件需
        // QML_XHR_ALLOW_FILE_READ=1（thinking-shots.sh 已带）。
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    win.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("bench config 解析失败", xhr.responseText)
                }
                console.log("BENCH scenario:", win.scenario, "shot:", win.shotPath, "light:", win.light, "perf:", win.perfMode)
                Theme.dark = !win.light
                // 新事件循环轮次再启动 sheet：届时 scenario 派生绑定已落定
                // （同栈内创建 sheet 会读到未重估的 scenario，页面退化成默认场景）
                benchBoot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    Timer {
        id: forceGuard
        interval: 180000
        onTriggered: win.finish()
    }

    // 配置就绪后的显式启动（sheet autoOpen=false，begin 由本计时器调）
    Timer {
        id: benchBoot
        interval: 16
        onTriggered: {
            if (benchLoader.item)
                benchLoader.item.begin()
        }
    }

    // 快照路径没有 busy 落 false 事件，单独记完成
    property bool snapshotDone: false

    function finish() {
        const s = benchLoader.item
        if (!s) {
            Qt.quit()
            return
        }
        if (win.perfMode)
            console.log("PERF", win.scenario, s.perfReport())
        // P3-H 泳道驱动：queue 注入/编辑态 + 按类开卡（同 400ms 落定截图）
        if (win.queueSeed.length > 0 || win.openCards.length > 0) {
            const items = []
            for (let i = 0; i < win.queueSeed.length; i++)
                items.push({ id: "mq" + (i + 1), lane: i === 0 ? "steering" : "follow_up", text: win.queueSeed[i] })
            if (items.length > 0)
                s.queueItems = items
            for (let k = 0; k < win.openCards.length; k++)
                s.transcriptView.openFirstCard(String(win.openCards[k]))
            if (items.length > 0 && win.queueEditMode)
                s.queuePanel.beginEdit(items[0].id)
            topSettle.restart()
            return
        }
        if (win.topMode) {
            s.transcriptView.scrollTop()
            topSettle.restart()
            return
        }
        if (win.foldMode || win.findQuery !== "") {
            // P2 泳道 N 驱动：折叠第一轮（跳顶目视折叠头）/ 按查询开查找后落定截图
            if (win.foldMode) {
                s.transcriptView.toggleTurnAt(0)
                s.transcriptView.jumpToRow(0)
            }
            if (win.findQuery !== "")
                s.transcriptView.openFind(win.findQuery)
            topSettle.restart()
            return
        }
        win.shoot()
    }

    function shoot() {
        const s = benchLoader.item
        if (!s) {
            Qt.quit()
            return
        }
        if (win.shotPath !== "") {
            s.grabToImage(function(result) {
                console.log("SHOT", win.shotPath, "saved:", result.saveToFile(win.shotPath))
                Qt.quit()
            })
        } else {
            Qt.quit()
        }
    }

    Timer {
        id: topSettle
        interval: 400
        onTriggered: win.shoot()
    }

    Timer {
        id: settle
        interval: 800
        onTriggered: win.finish()
    }

    Connections {
        target: ThinkingPort

        function onStateChanged(busy, unread, failed) {
            if (!busy && !win.snapshotDone)
                settle.restart()
        }
        function onSnapshotReady(sessionId, entries) {
            win.snapshotDone = true
            settle.restart()
        }
    }

    Loader {
        id: benchLoader
        anchors.fill: parent
        active: win.cfg !== null
        sourceComponent: sheetComp
    }

    Component {
        id: sheetComp

        ThinkingSheet {
            id: sheet
            anchors.fill: parent
            sheetId: "thinking:bench-" + win.scenario
            handle: benchHandle
            lifecycle: benchLifecycle
            shellReporting: false
            autoOpen: false
            perfSampling: win.perfMode
        }
    }

    SheetHandle {
        id: benchHandle
        sheetId: "bench"
    }

    SheetLifecycle {
        id: benchLifecycle
        sheetId: "bench"
    }
}
