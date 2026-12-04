pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// Composer 编辑器级重写验收台架（脱离 shell 独跑；不进应用模块）。
// 用法（qml 工具直跑，配置走 JSON 文件——qml 把多余 argv 当 QML 加载）：
//   script/composer-shots.sh 先写 build/bench/composer-config.json 再调
//   qml -I build/bench script/ComposerShots.qml
// config: { "shot": "落盘路径", "light": true|false,
//           "text": "输入框种子文本", "focus": true|false,
//           "modelPopup": true|false, "accessMenu": true|false,
//           "accessMode": "full"|"sandbox", "sendMode": "interrupt"|"steer"|"queue",
//           "busy": true|false, "queue": ["待发1", "待发2"], "queueExpanded": true|false,
//           "models": [{provider, id, name, ...}] }
// 模型清单/访问模式经 Composer 兜底面注入（bench 无 ThinkingLink 单例，
// setAccessMode/accessMode 走本地镜像，与生产守卫路径同一渲染面）。
ApplicationWindow {
    id: win

    width: 880
    height: 820
    visible: true
    color: Theme.background

    readonly property string configUrl: Qt.resolvedUrl("../build/bench/composer-config.json")
    property var cfg: null
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property bool light: cfg ? cfg.light === true : false
    readonly property string seedText: cfg ? (cfg.text || "") : ""
    readonly property bool focusMode: cfg ? cfg.focus === true : false
    readonly property bool modelPopupMode: cfg ? cfg.modelPopup === true : false
    readonly property bool accessMenuMode: cfg ? cfg.accessMenu === true : false
    readonly property string accessModeCfg: cfg ? (cfg.accessMode || "") : ""
    readonly property string sendModeCfg: cfg ? (cfg.sendMode || "") : ""
    readonly property bool busyMode: cfg ? cfg.busy === true : false
    readonly property var queueSeed: cfg && cfg.queue ? cfg.queue : []
    readonly property bool queueExpandedMode: cfg ? cfg.queueExpanded === true : false
    readonly property var modelsSeed: cfg && cfg.models ? cfg.models : []

    title: "composer bench"

    Component.onCompleted: {
        forceGuard.restart()
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    win.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("bench config 解析失败", xhr.responseText)
                }
                console.log("BENCH shot:", win.shotPath, "light:", win.light)
                Theme.dark = !win.light
                benchBoot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    Timer {
        id: forceGuard
        interval: 120000
        // 兜底直退：finish→shoot 抓图回调若不回（异常态）也不挂死
        onTriggered: Qt.quit()
    }

    // 配置就绪后的显式启动（sheet autoOpen=false）；快照场景（无 busy 事件）
    Timer {
        id: benchBoot
        interval: 16
        onTriggered: {
            if (benchLoader.item)
                benchLoader.item.begin()
            settle.restart()
        }
    }

    function finish() {
        const s = benchLoader.item
        if (!s) {
            Qt.quit()
            return
        }
        const c = s.composerItem
        // Composer 驱动（兜底面直注：bench 无 ThinkingLink，守卫走本地镜像）
        if (c !== null && c !== undefined) {
            if (win.modelsSeed.length > 0) {
                c.piModels = win.modelsSeed
                let cur = ""
                for (let i = 0; i < win.modelsSeed.length; i++) {
                    if (win.modelsSeed[i].current === true) {
                        cur = win.modelsSeed[i].provider + "/" + win.modelsSeed[i].id
                        break
                    }
                }
                c.piCurrent = cur
            }
            if (win.accessModeCfg !== "")
                c.setAccess(win.accessModeCfg)
            if (win.seedText !== "")
                c.inputArea.text = win.seedText
            if (win.sendModeCfg !== "")
                c.sendMode = win.sendModeCfg
            if (win.busyMode)
                s.busy = true
            if (win.queueSeed.length > 0) {
                const items = []
                const modes = ["interrupt", "steer", "queue"]
                for (let i = 0; i < win.queueSeed.length; i++)
                    items.push({ id: "mq" + (i + 1), lane: i === 0 ? "steering" : "follow_up",
                                 text: win.queueSeed[i], mode: modes[i % 3] })
                s.queueItems = items
                s.queuePanel.expanded = win.queueExpandedMode
            }
            if (win.focusMode)
                c.inputArea.forceActiveFocus()
            if (win.modelPopupMode)
                c.openModelPicker()
            if (win.accessMenuMode)
                c.openAccessMenu()
        }
        settle2.restart()
    }

    function shoot() {
        const s = benchLoader.item
        if (!s) {
            Qt.quit()
            return
        }
        if (win.shotPath !== "") {
            // 抓 sheet：模型面板为 inline Item（SuggestWidget 同构，非 Popup），
            // 与 root 同坐标系，sheet 抓图可达
            s.grabToImage(function(result) {
                console.log("SHOT", win.shotPath, "saved:", result.saveToFile(win.shotPath))
                Qt.quit()
            })
        } else {
            Qt.quit()
        }
    }

    // 双段落定：驱动 → 400ms（弹层/焦点布局稳定）→ 截图
    Timer {
        id: settle
        interval: 900
        onTriggered: win.finish()
    }
    Timer {
        id: settle2
        interval: 400
        onTriggered: win.shoot()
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
            anchors.fill: parent
            // snapshot 场景：回放快照无 busy 时间线，画面稳态（Composer 静态验收）
            sheetId: "thinking:bench-composer-snapshot"
            handle: benchHandle
            lifecycle: benchLifecycle
            shellReporting: false
            autoOpen: false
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
