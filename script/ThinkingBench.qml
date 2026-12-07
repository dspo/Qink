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
    id: root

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
    // assert=1：截图前跑 fixc 断言组（fold_ghost_gap / find_auto_expand /
    // queue_inset / queue_chips_contained），stdout 报 ASSERT 行
    readonly property bool assertMode: cfg ? cfg.assert === true : false

    // 断言失败计数（评审三轮阻断项 5）：fixc ASSERT 行 FAIL 累计于此，
    // 抓帧完成后 Qt.exit(1) 非零退出——台架是判据不是截图生成器
    property int failCount: 0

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
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("bench config 解析失败", xhr.responseText)
                    Qt.exit(1) // config 解析失败：台架失败而非静默成功
                    return
                }
                console.log("BENCH scenario:", root.scenario, "shot:", root.shotPath, "light:", root.light, "perf:", root.perfMode)
                Theme.dark = !root.light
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
        // 超时兜底 = 台架失败（时间线未走完）：计数后走统一退出判定
        onTriggered: {
            root.failCount++
            root.finish()
        }
    }

    // 配置就绪后的显式启动（sheet autoOpen=false，begin 由本计时器调）
    Timer {
        id: benchBoot
        interval: 16
        onTriggered: {
            if (benchLoader.item)
                // Loader.item 静态类型 QObject，运行期实为 ThinkingSheet
                //（TranscriptView 同款局部豁免约定）
                // qmllint disable missing-property
                benchLoader.item.begin()
        }
    }

    // 快照路径没有 busy 落 false 事件，单独记完成
    property bool snapshotDone: false

    // 抓帧完成后的统一退出判定（grab 回调异步，退出必须晚于全部断言与落盘）
    function finishExit() {
        Qt.exit(root.failCount > 0 ? 1 : 0)
    }

    function finish() {
        const s = benchLoader.item
        if (!s) {
            Qt.exit(1) // sheet 未装配：台架失败而非静默成功
            return
        }
        if (root.perfMode)
            // qmllint disable missing-property
            console.log("PERF", root.scenario, s.perfReport())
        // P3-H 泳道驱动：queue 注入/编辑态 + 按类开卡（同 400ms 落定截图）
        if (root.queueSeed.length > 0 || root.openCards.length > 0) {
            const items = []
            for (let i = 0; i < root.queueSeed.length; i++)
                items.push({ id: "mq" + (i + 1), lane: i === 0 ? "steering" : "follow_up", text: root.queueSeed[i] })
            if (items.length > 0)
                // qmllint disable missing-property
                s.queueItems = items
            for (let k = 0; k < root.openCards.length; k++)
                // qmllint disable missing-property
                s.transcriptView.openFirstCard(String(root.openCards[k]))
            if (items.length > 0 && root.queueEditMode)
                // qmllint disable missing-property
                s.queuePanel.beginEdit(items[0].id)
            topSettle.restart()
            return
        }
        if (root.topMode) {
            // qmllint disable missing-property
            s.transcriptView.scrollTop()
            topSettle.restart()
            return
        }
        if (root.foldMode || root.findQuery !== "") {
            // P2 泳道 N 驱动：折叠第一轮（跳顶目视折叠头）/ 按查询开查找后落定截图
            if (root.foldMode) {
                // 首轮头行号按 kind 定位（行序演进后 row 0 未必是 turnHeader，
                // 硬编码 0 会 no-op 致 fold_ghost_gap checked=0 假失败）
                const tv0 = s.transcriptView
                let headerIdx = 0
                for (let i = 0; i < tv0.rowCount; i++) {
                    if (tv0.rowsModel.get(i).kind === "turnHeader") {
                        headerIdx = i
                        break
                    }
                }
                // 驱动至折叠态：turn_end 后生产 closeTurn 置头 open=false 而
                // 轮内行未 folded（状态面不一致，已报协调归生产泳道），单次
                // toggle 先「开」非折——条件补一次，fold_ghost_gap 判据不变
                // qmllint disable missing-property
                s.transcriptView.toggleTurnAt(headerIdx)
                if (headerIdx + 1 < tv0.rowCount
                        && tv0.rowsModel.get(headerIdx + 1).folded !== true)
                    // qmllint disable missing-property
                    s.transcriptView.toggleTurnAt(headerIdx)
                // qmllint disable missing-property
                s.transcriptView.jumpToRow(headerIdx)
            }
            if (root.findQuery !== "")
                // qmllint disable missing-property
                s.transcriptView.openFind(root.findQuery)
            topSettle.restart()
            return
        }
        root.shoot()
    }

    function shoot() {
        const s = benchLoader.item
        if (!s) {
            Qt.exit(1) // sheet 未装配：台架失败而非静默成功
            return
        }
        if (root.assertMode)
            root.runAssertions(s)
        if (root.shotPath !== "") {
            // qmllint disable missing-property
            s.grabToImage(function(result) {
                const saved = result.saveToFile(root.shotPath)
                console.log("SHOT", root.shotPath, "saved:", saved)
                if (!saved)
                    root.failCount++
                root.finishExit()
            })
        } else {
            root.finishExit()
        }
    }

    // ---- fixc 验收断言（泳道 C 修复闭环；cfg.assert=true 时截图前跑）----
    // PASS/FAIL 行格式不变，FAIL 累计 failCount → 抓帧后非零退出
    function assertResult(name, ok, detail) {
        if (!ok)
            root.failCount++
        return name + "=" + (ok ? "PASS" : "FAIL") + " " + detail
    }

    function runAssertions(s) {
        const tv = s.transcriptView
        const lines = []
        // D-103：折叠行高 0 + 行距 0（长轮折叠后无 N×14 幽灵空白）。
        // 仅纯 fold 模式跑——fold+query 组合下命中轮被自动展开（D-104 预期），
        // 已无可检折叠行
        if (root.foldMode && root.findQuery === "") {
            let checked = 0
            const bad = []
            for (let i = 0; i < tv.rowCount; i++) {
                const r = tv.rowsModel.get(i)
                if (r.folded === true) {
                    const it = tv.listView.itemAtIndex(i)
                    if (it !== null && it !== undefined) {
                        checked++
                        if (it.height !== 0)
                            bad.push(i + ":" + Math.round(it.height))
                    }
                }
            }
            const spacingOk = tv.listView.spacing === 0
            lines.push(root.assertResult("fold_ghost_gap",
                checked > 0 && bad.length === 0 && spacingOk,
                "checked=" + checked + " bad=" + bad.join(",")
                + " spacing=" + tv.listView.spacing))
        }
        if (root.findQuery !== "") {
            // D-104：命中行不得仍在折叠轮内（自动展开后 hit 才可达）
            let hits = 0
            const stillFolded = []
            for (let i = 0; i < tv.rowCount; i++) {
                const r = tv.rowsModel.get(i)
                if (r.hit === true) {
                    hits++
                    if (r.folded === true)
                        stillFolded.push(i)
                }
            }
            lines.push(root.assertResult("find_auto_expand",
                hits > 0 && stillFolded.length === 0,
                "hits=" + hits + " foldedHits=" + stillFolded.join(",")))
            // I-107：FindBar 计数态不溢宿主（根宽帽 = 宿主 - 16）
            const fb = findNamed(tv, "findBar")
            lines.push(root.assertResult("findbar_contained",
                fb !== null && fb.width <= tv.width - 16 + 1,
                "w=" + Math.round(fb !== null ? fb.width : -1)
                + " cap=" + Math.round(tv.width - 16)))
        }
        // I-402：queue 可见时转录 bottomInset 补偿
        if (root.queueSeed.length > 0 && s.queuePanel.visible) {
            const insetOk = tv.bottomInset === s.queuePanel.height + 12
            lines.push(root.assertResult("queue_inset", insetOk,
                "inset=" + tv.bottomInset + " panelH=" + s.queuePanel.height))
            // I-401：收起态芯片行不溢面板内宽（芯片行缺失同样判 FAIL——
            // queue 可见时芯片行必须存在，找不到即回归）
            const chipRow = findChipRow(s.queuePanel)
            lines.push(root.assertResult("queue_chips_contained",
                chipRow !== null && chipRow.width <= s.queuePanel.width - 24 + 1,
                "rowW=" + Math.round(chipRow !== null ? chipRow.width : -1)
                + " innerW=" + (s.queuePanel.width - 24)
                + " kids=" + (chipRow !== null ? chipRow.children.length : -1)
                + " maxChips=" + s.queuePanel.maxChips))
        }
        console.log("ASSERT fixc " + (lines.join(" | ") || "no-op"))
    }

    function findChipRow(item) {
        return findNamed(item, "queueChipRow")
    }

    function findNamed(item, name) {
        if (item.objectName === name)
            return item
        for (let i = 0; i < item.children.length; i++) {
            const r = findNamed(item.children[i], name)
            if (r !== null)
                return r
        }
        return null
    }

    Timer {
        id: topSettle
        interval: 400
        onTriggered: root.shoot()
    }

    Timer {
        id: settle
        interval: 800
        onTriggered: root.finish()
    }

    Connections {
        target: ThinkingPort

        function onStateChanged(busy, unread, failed) {
            if (!busy && !root.snapshotDone)
                settle.restart()
        }
        function onSnapshotReady(sessionId, entries) {
            root.snapshotDone = true
            settle.restart()
        }
    }

    Loader {
        id: benchLoader
        anchors.fill: parent
        active: root.cfg !== null
        sourceComponent: sheetComp
    }

    Component {
        id: sheetComp

        ThinkingSheet {
            id: sheet
            anchors.fill: parent
            sheetId: "thinking:bench-" + root.scenario
            handle: benchHandle
            lifecycle: benchLifecycle
            shellReporting: false
            autoOpen: false
            perfSampling: root.perfMode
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
