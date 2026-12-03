pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "TranscriptStore.js" as TranscriptStore

// 转录视图：QML ListModel（P1 行模型决策）+ DelegateChooser 分派 + 复用池 +
// 滚动权状态机。行状态（开合、文本）全部存行模型，delegate 无自由可变状态——
// 复用池回收/重挂安全。
//
// 滚动权（ 口径）：48px 吸底 epsilon；仅真实用户输入（滚轮/拖拽/键盘）夺权，
// 程序化贴底与测高补偿不夺权；离底超 48px 浮「回到底部」圆钮，点击归还跟随权。
Item {
    id: root

    // 行模型（QML ListModel，P1 决策；Sidebar 同款 typed property 惯例）
    property ListModel rowsModel: ListModel {}
    readonly property int rowCount: rowsModel.count

    // 跟随权在手：内容生长时程序化贴底（不夺权）
    property bool follow: true

    function reduce(ev) {
        TranscriptStore.reduce(rowsModel, ev)
    }

    function clearAll() {
        rowsModel.clear()
    }

    function nearBottom() {
        return list.contentY + list.height >= list.contentHeight - 48
    }

    function recheckFollow() {
        if (nearBottom())
            follow = true
    }

    // 程序化贴底：唯一合法调用点都伴随跟随权在手或归还
    function stickBottom() {
        list.positionViewAtEnd()
    }

    // 验收用：回顶（夺权语义同真实用户输入）
    function scrollTop() {
        follow = false
        list.positionViewAtBeginning()
    }

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    ListView {
        id: list
        anchors.fill: parent
        anchors.leftMargin: 24
        anchors.rightMargin: 24
        model: root.rowsModel
        spacing: 14
        reuseItems: true
        cacheBuffer: 1200
        boundsBehavior: Flickable.StopAtBounds
        clip: true
        activeFocusOnTab: true
        Accessible.role: Accessible.List
        Accessible.name: qsTr("会话转录")

        // ---- 夺权：仅真实用户输入 ----
        // 滚轮/触摸板（观察者：blocking=false 让事件继续到 ListView，自己只记夺权）
        WheelHandler {
            blocking: false
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: (ev) => {
                root.follow = false
                // 离散滚动落点若仍在吸底 epsilon 内，跟随权即刻归还
                Qt.callLater(root.recheckFollow)
            }
        }
        // 拖拽/甩动（ListView 的 movement 只由用户手势触发；程序化
        // positionViewAtEnd 不发 movement 信号，天然不夺权）
        onMovementStarted: root.follow = false
        onMovementEnded: root.recheckFollow()
        // 键盘滚动（放行给 ListView 默认处理，只夺权）
        Keys.onPressed: (event) => {
            const steal = event.key === Qt.Key_Up || event.key === Qt.Key_Down
                || event.key === Qt.Key_PageUp || event.key === Qt.Key_PageDown
                || event.key === Qt.Key_Home || event.key === Qt.Key_End
            if (steal) {
                root.follow = false
                Qt.callLater(root.recheckFollow)
                event.accepted = false
            }
        }

        // 内容生长 → 跟随权在手才贴底（测高补偿不夺权）
        onContentHeightChanged: {
            if (root.follow)
                Qt.callLater(root.stickBottom)
        }

        delegate: DelegateChooser {
            role: "kind"

            DelegateChoice {
                roleValue: "user"

                // 模型角色 text 按 required 属性名自动注入（DelegateChooser 语义）
                UserBubble {
                    width: ListView.view ? ListView.view.width : 0
                }
            }

            DelegateChoice {
                roleValue: "userQuoted"

                Column {
                    id: quotedUser
                    required property string text
                    required property string metaJson
                    width: ListView.view ? ListView.view.width : 0
                    spacing: 6

                    readonly property var quotes: {
                        try {
                            const parsed = JSON.parse(quotedUser.metaJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }

                    UserBubble {
                        width: parent.width
                        text: quotedUser.text
                    }

                    // recap chips（引用摘要槽）：P2 选区→引用链路来源，schema 就绪
                    Flow {
                        width: parent.width
                        layoutDirection: Qt.RightToLeft
                        spacing: 6
                        visible: quotedUser.quotes.length > 0

                        Repeater {
                            model: quotedUser.quotes

                            Rectangle {
                                id: recapChip
                                required property var modelData
                                readonly property string label: {
                                    const snippet = String(modelData.text || "").replace(/\s+/g, " ").trim()
                                    const head = snippet.length > 26 ? snippet.slice(0, 26) + "…" : snippet
                                    const comment = String(modelData.comment || "").trim()
                                    return comment ? "❝ " + head + " · " + comment : "❝ " + head
                                }
                                width: Math.min(recapText.implicitWidth + 20, quotedUser.width * 0.72)
                                height: 26
                                radius: 13
                                color: Theme.brandTint
                                border.width: 1
                                border.color: Theme.primary

                                Text {
                                    id: recapText
                                    anchors.centerIn: parent
                                    width: parent.width - 16
                                    text: recapChip.label
                                    color: Theme.primary
                                    font.pixelSize: 11
                                    elide: Text.ElideRight
                                }
                            }
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "assistant"

                Column {
                    id: assistantDel
                    required property string rowId
                    required property string text
                    required property string thoughts
                    required property bool streaming
                    width: ListView.view ? ListView.view.width : 0
                    spacing: 8

                    ThinkingCard {
                        width: parent.width
                        visible: assistantDel.thoughts !== ""
                        thoughts: assistantDel.thoughts
                        streaming: assistantDel.streaming
                    }
                    MarkdownBlocks {
                        width: parent.width
                        rowId: assistantDel.rowId
                        text: assistantDel.text
                        streaming: assistantDel.streaming
                    }

                    // 流式光标：▍呼吸（reduced-motion 下静默常显）
                    Text {
                        visible: assistantDel.streaming
                        text: "▍"
                        color: Theme.primary
                        font.pixelSize: 14
                        OpacityAnimator on opacity {
                            from: 1
                            to: 0.15
                            duration: 500
                            loops: Animation.Infinite
                            running: assistantDel.streaming
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "tool"

                // 全部角色（index/text/toolName/.../streaming）由模型按 required 名注入
                ToolCard {
                    width: ListView.view ? ListView.view.width : 0
                }
            }

            DelegateChoice {
                roleValue: "note"

                Rectangle {
                    id: noteDel
                    required property string text
                    required property string severity
                    width: ListView.view ? ListView.view.width : 0
                    height: noteText.implicitHeight + 16
                    radius: Theme.radiusControl
                    color: Theme.inset
                    border.width: 1
                    border.color: noteDel.severity === "warn" ? Theme.warn : Theme.borderColor

                    Text {
                        id: noteText
                        x: 12
                        y: 8
                        width: parent.width - 24
                        text: noteDel.text
                        color: noteDel.severity === "warn" ? Theme.warn : Theme.info
                        font.pixelSize: 12
                        wrapMode: Text.Wrap
                    }
                }
            }

            DelegateChoice {
                roleValue: "subagent"

                Rectangle {
                    id: subDel
                    required property string text
                    required property string toolStatus
                    required property string childrenJson
                    width: ListView.view ? ListView.view.width : 0
                    height: 32
                    radius: Theme.radiusRow
                    color: Theme.card
                    border.width: 1
                    border.color: Theme.borderColor

                    readonly property var subSteps: {
                        try {
                            const parsed = JSON.parse(subDel.childrenJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }

                    Row {
                        x: 12
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 8

                        Text {
                            text: "◇"
                            color: subDel.toolStatus === "completed" ? Theme.up : Theme.info
                            font.pixelSize: 12
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            text: subDel.text
                            color: Theme.foreground
                            font.pixelSize: 13
                            elide: Text.ElideRight
                            width: subDel.width - 120
                            anchors.verticalCenter: parent.verticalCenter
                        }
                        Text {
                            text: qsTr("子代理 · %1 步").arg(subDel.subSteps.length)
                            color: Theme.faint
                            font.pixelSize: 11
                            anchors.verticalCenter: parent.verticalCenter
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "workflow"

                Column {
                    id: wfDel
                    required property string text
                    required property string childrenJson
                    width: ListView.view ? ListView.view.width : 0
                    spacing: 4

                    readonly property var nodes: {
                        try {
                            const parsed = JSON.parse(wfDel.childrenJson || "[]")
                            return Array.isArray(parsed) ? parsed : []
                        } catch (e) {
                            return []
                        }
                    }

                    Text {
                        text: "⌗ " + wfDel.text
                        color: Theme.foreground
                        font.pixelSize: 13
                    }
                    Row {
                        spacing: 8

                        Repeater {
                            model: wfDel.nodes

                            Row {
                                id: nodeRow
                                required property var modelData
                                spacing: 4

                                Rectangle {
                                    width: 8
                                    height: 8
                                    radius: 4
                                    anchors.verticalCenter: parent.verticalCenter
                                    color: nodeRow.modelData.status === "completed" ? Theme.up
                                        : nodeRow.modelData.status === "running" ? Theme.info
                                        : Theme.track
                                }
                                Text {
                                    text: nodeRow.modelData.label
                                    color: nodeRow.modelData.status === "pending" ? Theme.faint : Theme.foreground
                                    font.pixelSize: 12
                                    anchors.verticalCenter: parent.verticalCenter
                                }
                            }
                        }
                    }
                }
            }

            // 兜底：未知行种类降级为便签行，不吞事件
            DelegateChoice {
                Rectangle {
                    id: fallbackDel
                    required property string kind
                    required property string text
                    width: ListView.view ? ListView.view.width : 0
                    height: fallbackText.implicitHeight + 16
                    radius: Theme.radiusControl
                    color: Theme.inset
                    border.width: 1
                    border.color: Theme.borderColor

                    Text {
                        id: fallbackText
                        x: 12
                        y: 8
                        width: parent.width - 24
                        text: "[" + fallbackDel.kind + "] " + fallbackDel.text
                        color: Theme.faint
                        font.pixelSize: 12
                        wrapMode: Text.Wrap
                    }
                }
            }
        }
    }

    // 回到底部圆钮：离底 > 48px 且跟随权不在手才浮现
    Rectangle {
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 16
        width: 40
        height: 40
        radius: 20
        visible: !root.follow && (list.contentHeight - list.contentY - list.height > 48)
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        Text {
            anchors.centerIn: parent
            text: "↓"
            color: Theme.foreground
            font.pixelSize: 16
        }
        MouseArea {
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            onClicked: {
                root.follow = true
                root.stickBottom()
            }
        }
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("回到底部")
    }
}
