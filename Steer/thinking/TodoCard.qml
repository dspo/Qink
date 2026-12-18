pragma ComponentBehavior: Bound
import QtQuick
import Steer

// todo 卡（P3-H，UI 篇 §4 工具卡 todo 泳道）：todo_write 的整表清单渲染——
// 状态图标 + 文本双 cue（pending circle / in_progress circle-half / completed check；色 + 文字标签
// 双通道，a11y 同源）。整表替换 latest-wins：每次 write 全量覆盖 itemsJson，
// 卡内不做增量合并（与业务 writeTodos 整表替换同构）。
Rectangle {
    id: root

    // 清单 JSON：[{"content","status":"pending|in_progress|completed","activeForm"?}]
    required property string itemsJson

    readonly property var items: {
        try {
            const parsed = JSON.parse(itemsJson || "[]")
            return Array.isArray(parsed) ? parsed : []
        } catch (e) {
            return []
        }
    }
    readonly property int doneCount: {
        let n = 0
        for (let i = 0; i < items.length; i++) {
            if (items[i].status === "completed") n++
        }
        return n
    }

    function _statusGlyph(status) {
        return status === "completed" ? "check"
            : status === "in_progress" ? "circle-half" : "circle"
    }
    function _statusColor(status) {
        return status === "completed" ? Theme.up
            : status === "in_progress" ? Theme.info : Theme.faint
    }
    function _statusLabel(status) {
        return status === "completed" ? qsTr("已完成")
            : status === "in_progress" ? qsTr("进行中") : qsTr("待办")
    }

    implicitWidth: 400
    implicitHeight: listContent.height + 20
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 0

    Accessible.role: Accessible.List
    Accessible.name: qsTr("任务清单（%1 项，已完成 %2）").arg(items.length).arg(doneCount)

    Column {
        id: listContent
        x: 12
        y: 10
        width: parent.width - 24
        spacing: Theme.space3

        Text {
            width: parent.width
            height: implicitHeight
            text: root.items.length === 0
                ? qsTr("清单已清空")
                : qsTr("任务清单 · %1 / %2 完成").arg(root.doneCount).arg(root.items.length)
            color: root.items.length === 0 ? Theme.faint : Theme.mutedForeground
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            font.weight: ThinkTokens.medium
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.xsLeading
        }

        // 静态清单（≤50 项量级）用 Repeater + Column，比 ListView 轻（无复用池开销）
        Repeater {
            model: root.items

            Row {
                id: itemRow
                required property var modelData
                width: listContent.width
                spacing: Theme.space4

                readonly property string status: String(modelData.status || "pending")

                Glyph {
                    name: root._statusGlyph(itemRow.status)
                    size: 12
                    tint: root._statusColor(itemRow.status)
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    width: parent.width - 90
                    height: implicitHeight
                    text: itemRow.status === "in_progress"
                        && String(itemRow.modelData.activeForm || "") !== ""
                        ? String(itemRow.modelData.activeForm)
                        : String(itemRow.modelData.content || "")
                    color: itemRow.status === "completed" ? Theme.faint : Theme.foreground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.bodySize
                    lineHeightMode: Text.FixedHeight
                    lineHeight: ThinkTokens.bodyLeading
                    font.strikeout: itemRow.status === "completed"
                    wrapMode: Text.WordWrap
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    text: root._statusLabel(itemRow.status)
                    color: root._statusColor(itemRow.status)
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.xsSize
                    lineHeightMode: Text.FixedHeight
                    lineHeight: ThinkTokens.xsLeading
                    anchors.verticalCenter: parent.verticalCenter
                }
            }
        }
    }
}
