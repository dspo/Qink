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
//           "effort": "off|low|medium|high|max", "effortMenu": true|false,
//           "busy": true|false, "queue": ["待发1", "待发2"], "queueExpanded": true|false,
//           "models": [{provider, id, name, ...}], "quote": {text, anchors, ...},
//           "width": 窗宽（缺省 880）, "height": 窗高（缺省 820） }
// 模型清单/访问模式经 Composer 兜底面注入（bench 无 ThinkingLink 单例，
// setAccessMode/accessMode 走本地镜像，与生产守卫路径同一渲染面）。
ApplicationWindow {
    id: root

    width: winWidth
    height: winHeight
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
    // 推理力度选择器（fix6）：档位注入选 + 菜单开态帧
    readonly property string effortCfg: cfg ? (cfg.effort || "") : ""
    readonly property bool effortMenuMode: cfg ? cfg.effortMenu === true : false
    readonly property string sendModeCfg: cfg ? (cfg.sendMode || "") : ""
    readonly property bool busyMode: cfg ? cfg.busy === true : false
    readonly property var queueSeed: cfg && cfg.queue ? cfg.queue : []
    readonly property bool queueExpandedMode: cfg ? cfg.queueExpanded === true : false
    readonly property var modelsSeed: cfg && cfg.models ? cfg.models : []
    // 批注 chip 注入（走 Composer.addQuote 托管通路，与生产「引用并批注」同路径）
    readonly property var quoteSeed: cfg && cfg.quote ? cfg.quote : null
    // 窗口尺寸可配（像素对齐对照用：卡宽对齐原型 640 逻辑宽，同尺度裁拼）
    readonly property int winWidth: cfg && cfg.width ? cfg.width : 880
    readonly property int winHeight: cfg && cfg.height ? cfg.height : 820

    title: "composer bench"

    Component.onCompleted: {
        forceGuard.restart()
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("bench config 解析失败", xhr.responseText)
                }
                console.log("BENCH shot:", root.shotPath, "light:", root.light)
                Theme.dark = !root.light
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
                // Loader.item 静态类型 QObject，运行期实为 ThinkingSheet
                //（TranscriptView 同款局部豁免约定）
                // qmllint disable missing-property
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
        // qmllint disable missing-property
        const c = s.composerItem
        // Composer 驱动（兜底面直注：bench 无 ThinkingLink，守卫走本地镜像）
        if (c !== null && c !== undefined) {
            if (root.modelsSeed.length > 0) {
                c.piModels = root.modelsSeed
                let cur = ""
                for (let i = 0; i < root.modelsSeed.length; i++) {
                    if (root.modelsSeed[i].current === true) {
                        cur = root.modelsSeed[i].provider + "/" + root.modelsSeed[i].id
                        break
                    }
                }
                c.piCurrent = cur
            }
            if (root.accessModeCfg !== "")
                c.setAccess(root.accessModeCfg)
            if (root.effortCfg !== "")
                c.setEffort(root.effortCfg)
            if (root.seedText !== "")
                c.inputArea.text = root.seedText
            if (root.quoteSeed !== null)
                c.addQuote(root.quoteSeed)
            if (root.sendModeCfg !== "")
                c.sendMode = root.sendModeCfg
            if (root.busyMode)
                // qmllint disable missing-property
                s.busy = true
            if (root.queueSeed.length > 0) {
                const items = []
                const modes = ["interrupt", "steer", "queue"]
                for (let i = 0; i < root.queueSeed.length; i++)
                    items.push({ id: "mq" + (i + 1), lane: i === 0 ? "steering" : "follow_up",
                                 text: root.queueSeed[i], mode: modes[i % 3] })
                // qmllint disable missing-property
                s.queueItems = items
                // qmllint disable missing-property
                s.queuePanel.expanded = root.queueExpandedMode
            }
            if (root.focusMode)
                c.inputArea.forceActiveFocus()
            if (root.modelPopupMode)
                c.openModelPicker()
            if (root.accessMenuMode)
                c.openAccessMenu()
            if (root.effortMenuMode)
                c.openEffortMenu()
        }
        settle2.restart()
    }

    // Popup 宿主 overlay：contentItem 下 Loader 之外的 child（菜单 Popup 的
    // parentItem 即它）
    function overlayItem() {
        for (let i = 0; i < root.contentItem.children.length; i++) {
            const c = root.contentItem.children[i]
            if (c !== benchLoader)
                return c
        }
        return root.contentItem
    }

    function shoot() {
        const s = benchLoader.item
        if (!s) {
            Qt.quit()
            return
        }
        if (root.shotPath !== "") {
            // 抓 sheet：模型面板为 inline Item（SuggestWidget 同构，非 Popup），
            // 与 root 同坐标系，sheet 抓图可达；菜单帧（accessMenu/effortMenu）是
            // Popup——挂在窗口 overlay，不在 sheet 子树，须抓 overlay Item
            //（contentItem 整体抓图在部分平台/后端回调不返回，overlay 是
            // contentItem 下 Loader 之外的宿主 Item，grabToImage 可达）
            const target = (root.accessMenuMode || root.effortMenuMode)
                ? root.overlayItem() : s
            target.grabToImage(function(result) {
                console.log("SHOT", root.shotPath, "saved:", result.saveToFile(root.shotPath))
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
        onTriggered: root.finish()
    }
    Timer {
        id: settle2
        interval: 400
        onTriggered: root.shoot()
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
