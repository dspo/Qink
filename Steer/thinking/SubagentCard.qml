pragma ComponentBehavior: Bound
import QtQuick
import Steer

// subagent 下钻卡（P3-H，UI 篇 §4 agent 泳道）：展开只读迷你转录。数据面 =
// 子会话观察事件流（subagent_start/progress/end 携 childSessionId，业务子 loop
// 上下文纯内存不落盘——快照回放无下钻数据，显示占位说明，不假装有转录）。
// stepsJson 元素：{turn, tools:[names], text}（end 附 final:true 的终态摘要行）。
Rectangle {
    id: root

    required property string stepsJson
    required property string status
    // 配对信息（task 工具行 ⇄ 子会话行；无配对显示空）
    property string pairLabel: ""

    readonly property var steps: {
        try {
            const parsed = JSON.parse(stepsJson || "[]")
            return Array.isArray(parsed) ? parsed : []
        } catch (e) {
            return []
        }
    }

    // 步色：终态随会话状态（失败红 / 成功绿），过程步中性
    //（D-704：原 isError 形参恒传 false，死参删除）
    function _stepColor(isFinal) {
        if (isFinal) return status === "failed" ? Theme.destructive : Theme.up
        return Theme.mutedForeground
    }

    implicitWidth: 400
    implicitHeight: miniTranscript.height + 20
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: Theme.borderColor

    Accessible.role: Accessible.List
    Accessible.name: qsTr("子代理转录（%1 步）").arg(steps.length)

    Column {
        id: miniTranscript
        x: 12
        y: 10
        width: parent.width - 24
        spacing: Theme.space3

        Text {
            width: parent.width
            height: implicitHeight
            text: root.pairLabel !== ""
                ? qsTr("子代理转录 · 配对 task %1 · %2 步").arg(root.pairLabel).arg(root.steps.length)
                : qsTr("子代理转录 · %1 步").arg(root.steps.length)
            color: Theme.mutedForeground
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            font.weight: ThinkTokens.semibold
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.xsLeading
            elide: Text.ElideRight
        }

        Repeater {
            model: root.steps

            Column {
                id: stepRow
                required property var modelData
                width: parent.width
                spacing: Theme.space1

                readonly property bool isFinal: modelData.final === true

                Row {
                    spacing: Theme.space3

                    Text {
                        text: stepRow.isFinal ? "◇" : "T" + (stepRow.modelData.turn || "?")
                        color: root._stepColor(stepRow.isFinal)
                        font {
                            family: ThinkTokens.mono
                            pixelSize: ThinkTokens.xxsSize
                            weight: ThinkTokens.regular
                            bold: stepRow.isFinal
                            // I-207：ASCII 徽标（T3）跳过复杂整形
                            preferShaping: false
                        }
                        lineHeightMode: Text.FixedHeight
                        lineHeight: ThinkTokens.xxsLeading
                    }
                    Text {
                        text: stepRow.isFinal
                            ? qsTr("最终结果")
                            : (stepRow.modelData.tools || []).length > 0
                                ? (stepRow.modelData.tools || []).join(", ")
                                : qsTr("（无工具）")
                        color: Theme.faint
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.xxsSize
                        lineHeightMode: Text.FixedHeight
                        lineHeight: ThinkTokens.xxsLeading
                    }
                }
                Text {
                    width: parent.width
                    height: implicitHeight
                    text: String(stepRow.modelData.text || "")
                    visible: text !== ""
                    color: root._stepColor(stepRow.isFinal)
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.smSize
                    font.weight: ThinkTokens.regular
                    lineHeightMode: Text.FixedHeight
                    lineHeight: ThinkTokens.smLeading
                    textFormat: Text.PlainText
                    wrapMode: Text.WordWrap
                }
            }
        }

        Text {
            width: parent.width
            height: implicitHeight
            text: qsTr("子会话不落盘：实时下钻看进度，回放快照无转录数据")
            visible: root.steps.length === 0
            color: Theme.faint
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.xsLeading
            wrapMode: Text.WordWrap
        }
    }
}
