// P3 泳道 I 截图台架（bench 工具，不进应用模块、不过 qmllint 门槛）：
// RowActions 四动作态（edit 输入态 / assistant 行动作排 / 分叉菜单 / rewind 确认）。
// 用法：script/editfork-shots.sh 写 build/bench/editfork-config.json 后
//   QT_QPA_PLATFORM=offscreen qml -I <bench-copy-dir> script/EditForkShots.qml
// config: { "step": "buttons|editing|retry|forkmenu|rewind",
//           "shot": "落盘路径", "light": true|false }
// bench 无应用 C++ 语境（ThinkingLink 单例不在）→ RowActions 仅发 action()，
// 台架经 Connections 收集打印 CMD 行（命令面观测）。
import QtQuick
import QtQuick.Controls.Basic
import Steer

ApplicationWindow {
    id: root

    width: 560
    height: 420
    visible: true
    color: "#161616"

    readonly property string configUrl: Qt.resolvedUrl("../build/bench/editfork-config.json")
    property var cfg: null
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property string step: cfg ? (cfg.step || "") : ""

    Timer {
        id: forceGuard
        interval: 30000
        onTriggered: Qt.quit()
    }

    function shoot() {
        if (root.shotPath !== "") {
            board.grabToImage(function(result) {
                console.log("SHOT", root.shotPath, "saved:", result.saveToFile(root.shotPath))
                Qt.quit()
            })
        } else {
            Qt.quit()
        }
    }

    Item {
        id: board
        anchors.fill: parent
        Rectangle { anchors.fill: parent; color: "#161616" }
        Column {
        anchors.fill: parent
        anchors.margins: 20
        spacing: 14

        Rectangle {
            width: parent.width
            height: 64
            color: "#262626"
            radius: 8
            Row {
                anchors.verticalCenter: parent.verticalCenter
                anchors.left: parent.left
                anchors.leftMargin: 12
                spacing: 10
                Text { anchors.verticalCenter: parent.verticalCenter; color: "#d8d8d8"; font.pixelSize: 14; text: "为什么这段代码会死循环？" }
                RowActions {
                    id: userActions
                    row: ({ kind: "user", rowId: "u1", text: "为什么这段代码会死循环？", turnId: "1" })
                    onAction: (cmd, payload) => console.log("CMD", cmd, JSON.stringify(payload))
                }
            }
        }
        Rectangle {
            width: parent.width
            height: 40
            color: "#1f1f1f"
            radius: 8
            Row {
                anchors.verticalCenter: parent.verticalCenter
                anchors.left: parent.left
                anchors.leftMargin: 12
                spacing: 10
                Text { anchors.verticalCenter: parent.verticalCenter; color: "#888"; font.pixelSize: 12; text: "助手行 · 复制/分叉/重试/回卷" }
                RowActions {
                    id: turnActions
                    row: ({ kind: "assistant", rowId: "a-turn", text: "助手回答", turnId: "1" })
                    onAction: (cmd, payload) => console.log("CMD", cmd, JSON.stringify(payload))
                }
            }
        }
        Rectangle {
            width: parent.width
            height: 64
            color: "#262626"
            radius: 8
            Row {
                anchors.verticalCenter: parent.verticalCenter
                anchors.left: parent.left
                anchors.leftMargin: 12
                spacing: 10
                Text { anchors.verticalCenter: parent.verticalCenter; color: "#d8d8d8"; font.pixelSize: 14; text: "这段循环缺少终止条件……" }
                RowActions {
                    id: assistantActions
                    row: ({ kind: "assistant", rowId: "a2", text: "这段循环缺少终止条件……", turnId: "1" })
                    onAction: (cmd, payload) => console.log("CMD", cmd, JSON.stringify(payload))
                }
            }
        }
        Text { color: "#777"; font.pixelSize: 12; text: "P3 edit/retry/fork/rewind 命令面台架（RowActions）" }
        }
    }

    Component.onCompleted: {
        forceGuard.restart()
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("editfork config 解析失败", xhr.responseText)
                }
                boot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    // cfg 就绪后下一轮事件循环再驱动（绑定落定）
    Timer {
        id: boot
        interval: 120
        onTriggered: {
            if (root.step === "editing") {
                userActions.editing = true
            } else if (root.step === "forkmenu") {
                userActions.overlayHost = board
                userActions.openForkMenu()

            } else if (root.step === "rewind") {
                turnActions.overlayHost = board
                turnActions.openRewindConfirm()
            }
            // "buttons"（用户行动作排）/ "retry"（assistant 行动作排）为默认静态态
            shootTimer.restart()
        }
    }

    Timer {
        id: shootTimer
        interval: 250
        onTriggered: root.shoot()
    }
}
