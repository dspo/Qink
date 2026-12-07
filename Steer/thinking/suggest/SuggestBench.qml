pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// suggest 三态截图台架（脱离 shell 独跑 Composer；不进应用模块，bench 专用）。
// 用法（qml 工具直跑；qml 工具把多余 argv 当 QML 文件加载，故配置走 JSON 文件）：
//   script/suggest-shots.sh 先写 build/bench/suggest-config.json 再调
//   qml -I build/bench Steer/thinking/suggest/SuggestBench.qml
// config: { "state": "popup|cap|keyboard|files", "shot": "落盘路径",
//           "light": true|false }
// state 语义：
//   popup    命令弹层（"/" 全高列表，窗口 560）
//   cap      高度帽（同查询、窗口 260——光标上方空间不足，列表变矮不翻面）
//   keyboard 键盘选中（items 落地后 move(+2)，第三行高亮）
//   files    @ 文件弹层（"@src/"，200ms debounce 后落地）
// 完成判定：items 落地 + settle 后截图退出；30s 强制兜底。
// HUD 不设（生产组件无仪表；延迟经 stdout LATENCY 行披露）。
ApplicationWindow {
    id: root

    readonly property string configUrl: Qt.resolvedUrl("../../../build/bench/suggest-config.json")
    property var cfg: null
    readonly property string state: cfg ? (cfg.state || "popup") : ""
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property bool light: cfg ? cfg.light === true : false

    // 键入→弹层落地时延（items 首次落地即算；files 态含 200ms debounce）
    property real t0: 0
    property bool latencyDone: false

    visible: true
    color: Theme.background
    title: "suggest bench"

    width: 760
    height: state === "cap" ? 260 : 560
    minimumHeight: 140

    Component.onCompleted: {
        // 兜底计时无条件启动：配置缺失/读取失败也按超时退出，不挂死
        forceGuard.restart()
        // 异步读配置：onreadystatechange 到手才置 cfg → boot 再驱动输入
        // （读本地文件需 QML_XHR_ALLOW_FILE_READ=1，suggest-shots.sh 已带）
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("bench config 解析失败", xhr.responseText)
                }
                console.log("BENCH state:", root.state, "shot:", root.shotPath, "light:", root.light)
                Theme.dark = !root.light
                boot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    Timer {
        id: forceGuard
        interval: 30000
        onTriggered: root.finish()
    }

    Timer {
        id: boot
        interval: 16
        onTriggered: root.drive()
    }

    function drive() {
        const input = composer.inputArea
        input.forceActiveFocus()
        root.t0 = Date.now()
        input.text = root.state === "files" ? "@src/" : "/"
        input.cursorPosition = input.text.length
    }

    // items 首落地记延迟；keyboard 态顺势 move(+2)（第三行高亮）。
    // move 须延后一拍：itemsChanged 与 widget 回调内 currentIndex 复位同处
    // 一个同步 JS 轮，即时 move 会被复位覆盖（Qt.callLater 在轮末执行）
    Connections {
        target: composer.suggestWidget

        function onItemsChanged() {
            if (!root.latencyDone && root.t0 > 0) {
                root.latencyDone = true
                console.log("LATENCY", root.state, (Date.now() - root.t0) + "ms")
            }
            if (root.state === "keyboard")
                Qt.callLater(function() {
                    composer.suggestWidget.move(2)
                    settle.restart()
                })
            else
                settle.restart()
        }
    }

    Timer {
        id: settle
        interval: root.state === "files" ? 500 : 250
        onTriggered: root.finish()
    }

    function finish() {
        if (root.shotPath === "") {
            Qt.quit()
            return
        }
        // ApplicationWindow.contentItem 不可 grab（无 QML engine）；grab 内容包装 Item
        stage.grabToImage(function(result) {
            console.log("SHOT", root.shotPath, "saved:", result.saveToFile(root.shotPath))
            Qt.quit()
        })
    }

    // 内容包装（grab 目标；ApplicationWindow.contentItem 不可 grab）
    Item {
        id: stage
        anchors.fill: parent

        // —— 帧调度心跳：qml 工具在窗口静默时 grabToImage 回调会饿死（lab 复现）
        // ——1px 呼吸点保渲染循环常驻，截图口径与 thinking-shots 一致 ——
        Rectangle {
            x: parent.width - 12
            y: 12
            width: 2
            height: 2
            radius: 1
            color: Theme.borderColor
            SequentialAnimation on opacity {
                loops: Animation.Infinite
                NumberAnimation { from: 1; to: 0.1; duration: 500 }
                NumberAnimation { from: 0.1; to: 1; duration: 500 }
            }
        }

        // 装饰转录区（表达「弹层只出现在光标上方」的空间语义）
        Column {
            anchors {
                left: parent.left
                right: parent.right
                bottom: composer.top
                margins: 16
            }
            spacing: 6

            Text { text: qsTr("· 会话转录区（装饰行，仅为表达 suggest 弹层锚定光标上方）"); color: Theme.faint; font.pixelSize: 12 }
            Text { text: qsTr("· user: /model zhipu/glm-5.3 试试这个"); color: Theme.faint; font.pixelSize: 12 }
            Text { text: qsTr("· assistant: 已切换到 zhipu/glm-5.3。"); color: Theme.faint; font.pixelSize: 12 }
        }

        Composer {
            id: composer
            anchors {
                left: parent.left
                right: parent.right
                bottom: parent.bottom
                margins: 12
            }
        }
    }
}
