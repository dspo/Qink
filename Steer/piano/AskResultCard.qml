pragma ComponentBehavior: Bound
import QtQuick
import Steer

// ask_user_question 已完成结果的回执卡（转录里替换通用工具行）：
// - 折叠：标题 + 状态 + 一行首题摘要；
// - 展开：逐题列出题干与答案 chip / 补充文字 / 自由文本 / 未回答；
// - 非答案终态（跳过 / 让位 / 未完成）走安静的一行式，不展开。
// 数据由 C++ PianoAskResult 解析（畸形详情落回未完成态），本件只读投影。
Rectangle {
    id: root
    objectName: "askResultCard"

    property PianoAskResult result: null
    property bool open: false
    signal toggleRequested()

    width: parent ? parent.width : 0
    implicitHeight: col.implicitHeight + 2
    height: implicitHeight
    radius: Theme.radiusControl
    color: Theme.card
    border.width: 1
    border.color: Theme.line

    Column {
        id: col
        x: 0
        y: 0
        width: parent.width
        spacing: 0

        // ── 非答案终态：安静一行 ───────────────────────────────────────────
        Item {
            visible: root.result !== null && root.result.quiet
            width: parent.width
            height: quietBox.implicitHeight + 16

            Column {
                id: quietBox
                x: 10
                y: 8
                width: parent.width - 20
                spacing: 4

                Row {
                    spacing: 8

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: root.result !== null ? root.result.iconName : "circle-alert"
                        size: 14
                        tint: root.result !== null && root.result.kind === "error"
                            ? Theme.destructive : Theme.mutedForeground
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: root.result !== null ? root.result.title : ""
                        color: root.result !== null && root.result.kind === "error"
                            ? Theme.destructive : Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        font.weight: Theme.weightMedium
                        textFormat: Text.PlainText
                    }
                }
                Text {
                    width: parent.width
                    text: root.result !== null ? root.result.quietText : ""
                    color: Theme.faint
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    wrapMode: Text.Wrap
                }
            }
        }

        // ── 答案回执头（点击开合）──────────────────────────────────────────
        Item {
            id: head
            visible: root.result !== null && !root.result.quiet
            width: parent.width
            height: 36

            HoverHandler { id: headHover }

            Rectangle {
                anchors.fill: parent
                radius: Theme.radiusControl
                color: headHover.hovered ? Theme.hover : "transparent"
            }

            MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.toggleRequested()
            }

            Row {
                x: 10
                anchors.verticalCenter: parent.verticalCenter
                spacing: 8

                Glyph {
                    anchors.verticalCenter: parent.verticalCenter
                    name: root.result !== null ? root.result.iconName : "message-circle-question"
                    size: 14
                    tint: Theme.mutedForeground
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: root.result !== null ? root.result.title : ""
                    color: Theme.foreground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    font.weight: Theme.weightMedium
                    textFormat: Text.PlainText
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    visible: root.result !== null && root.result.statusText !== ""
                    text: root.result !== null ? root.result.statusText : ""
                    color: root.result === null ? Theme.mutedForeground
                        : root.result.statusTone === "ok" ? Theme.up
                        : root.result.statusTone === "warn" ? Theme.warn : Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    font.weight: Theme.weightMedium
                    textFormat: Text.PlainText
                }
            }

            Glyph {
                anchors.right: parent.right
                anchors.rightMargin: 10
                anchors.verticalCenter: parent.verticalCenter
                name: "chevron-right"
                size: 13
                tint: Theme.faint
                rotation: root.open ? 90 : 0
            }

            activeFocusOnTab: true
            Keys.onReturnPressed: root.toggleRequested()
            Keys.onSpacePressed: root.toggleRequested()
            Accessible.role: Accessible.Button
            Accessible.name: root.result !== null ? root.result.title : qsTr("提问回执")
            Accessible.expanded: root.open
            Accessible.onPressAction: root.toggleRequested()
        }

        // ── 折叠态摘要 ────────────────────────────────────────────────────
        Item {
            visible: root.result !== null && !root.result.quiet && !root.open
            width: parent.width
            height: summaryText.implicitHeight + 12

            Text {
                id: summaryText
                x: 34
                y: 0
                width: parent.width - 44
                text: root.result !== null ? root.result.summary : ""
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                textFormat: Text.PlainText
                elide: Text.ElideRight
                maximumLineCount: 1
            }
        }

        // ── 展开态逐题答案 ─────────────────────────────────────────────────
        Column {
            visible: root.result !== null && !root.result.quiet && root.open
            width: parent.width

            Repeater {
                model: root.result !== null ? root.result.items : []

                Item {
                    id: answerRow
                    required property var modelData
                    required property int index

                    width: col.width
                    height: answerCol.implicitHeight + 18

                    Rectangle {
                        visible: answerRow.index > 0
                        x: 12
                        y: 0
                        width: parent.width - 24
                        height: 1
                        color: Theme.line
                    }

                    Column {
                        id: answerCol
                        x: 12
                        y: 9
                        width: parent.width - 24
                        spacing: 5

                        Row {
                            spacing: 8
                            width: parent.width

                            Text {
                                text: answerRow.modelData.indexText
                                color: Theme.faint
                                font.family: PianoTokens.mono
                                font.pixelSize: Theme.uiLg
                                textFormat: Text.PlainText
                            }
                            Text {
                                text: String(answerRow.modelData.header || "")
                                color: Theme.foreground
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiLg
                                font.weight: Theme.weightMedium
                                textFormat: Text.PlainText
                            }
                            Text {
                                width: Math.max(0, parent.width - 60)
                                text: String(answerRow.modelData.question || "")
                                color: Theme.mutedForeground
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiLg
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                                maximumLineCount: 1
                            }
                        }

                        Item {
                            width: parent.width
                            height: rowAnswer.implicitHeight

                            Column {
                                id: rowAnswer
                                x: 26
                                width: parent.width - 26
                                spacing: 4

                                Flow {
                                    visible: answerLabels.count > 0
                                    width: parent.width
                                    spacing: 6

                                    Repeater {
                                        id: answerLabels
                                        model: answerRow.modelData.labels || []

                                        Rectangle {
                                            id: answerChip
                                            required property var modelData

                                            width: chipRow.implicitWidth + 12
                                            height: 24
                                            radius: Theme.radiusSmall
                                            color: Qt.alpha(Theme.primary, 0.12)
                                            border.width: 1
                                            border.color: Qt.alpha(Theme.primary, 0.36)

                                            Row {
                                                id: chipRow
                                                anchors.centerIn: parent
                                                spacing: 4

                                                Glyph {
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    name: "check"
                                                    size: 11
                                                    tint: Theme.up
                                                }
                                                Text {
                                                    anchors.verticalCenter: parent.verticalCenter
                                                    text: String(answerChip.modelData)
                                                    color: Theme.foreground
                                                    font.family: PianoTokens.sans
                                                    font.pixelSize: Theme.uiLg
                                                    textFormat: Text.PlainText
                                                }
                                            }
                                        }
                                    }
                                }
                                Text {
                                    visible: String(answerRow.modelData.kind) === "custom"
                                    width: parent.width
                                    text: String(answerRow.modelData.text || "")
                                    color: Theme.foreground
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                    wrapMode: Text.Wrap
                                }
                                Text {
                                    visible: String(answerRow.modelData.kind) === "option"
                                        && String(answerRow.modelData.text || "") !== ""
                                    width: parent.width
                                    text: qsTr("补充：%1").arg(String(answerRow.modelData.text || ""))
                                    color: Theme.mutedForeground
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                    wrapMode: Text.Wrap
                                }
                                Text {
                                    visible: String(answerRow.modelData.kind) === "discuss"
                                        && String(answerRow.modelData.text || "") !== ""
                                    width: parent.width
                                    text: String(answerRow.modelData.text || "")
                                    color: Theme.mutedForeground
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                    wrapMode: Text.Wrap
                                }
                                Text {
                                    visible: !answerRow.modelData.answered
                                    text: qsTr("未回答")
                                    color: Theme.faint
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
