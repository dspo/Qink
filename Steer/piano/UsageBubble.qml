pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 用量气泡（Composer 底部「上下文」钮的 Popover 内容件；卡片底板、内衬与触发钮
// 锚定归 Popover，本件只交付内容）。数据面自持：conversation（PianoConversation）
// 的 pi.usage 投影属性即真源（input/output/cacheRead/cacheWrite/reasoning/costUsd），
// 无需刷新信号——用量随视图流即时 NOTIFY。contextWindowTokens 由宿主从当前模型行
// 查找绑入（pi.live 无 contextTokens 时上下文行显「—」）。OpenCode Go 用量随
// Phase 2 摘除（pi-durable 无此面）。
Item {
    id: root

    // 会话端点（Composer 注入；null = 占位空态）
    property PianoConversation conversation: null
    // 当前模型上下文窗口（宿主从 PianoModelModel 按 provider+modelId 查行绑入）
    property int contextWindowTokens: 0

    readonly property bool hasUsage: root.conversation !== null
        && (root.conversation.inputTokens > 0 || root.conversation.outputTokens > 0
            || root.conversation.cacheReadTokens > 0 || root.conversation.cacheWriteTokens > 0)

    // 上下文行：pi.live.contextTokens（协议现未携带 → 0）显「—」；带值后
    // used / window（pct%）。
    readonly property string windowLine: {
        const c = root.conversation
        if (c === null || c.contextTokens <= 0)
            return "—"
        const pct = root.contextWindowTokens > 0
            ? qsTr("（%1%）").arg(Math.round(c.contextTokens * 100 / root.contextWindowTokens)) : ""
        return ModelPickerLogic.formatTokens(c.contextTokens)
            + (root.contextWindowTokens > 0
               ? " / " + ModelPickerLogic.formatTokens(root.contextWindowTokens) : "")
            + pct
    }

    // 模型行：provider · modelId（当前会话模型原词，无行查找依赖）
    readonly property string modelLine: {
        const c = root.conversation
        if (c === null)
            return "—"
        const provider = c.modelProvider
        const model = c.modelId
        if (provider === "" && model === "")
            return "—"
        if (model === "")
            return provider
        if (provider === "")
            return model
        return provider + " \u00b7 " + model
    }

    function costLine(usd) {
        if (usd <= 0)
            return "$0"
        // 小额保留 4 位（$0.0007），其余 2 位
        return "$" + (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2))
    }

    function tokenRow(label, tokens) {
        return { label: label, value: ModelPickerLogic.formatTokens(tokens) }
    }

    function collectRows() {
        const c = root.conversation
        if (c === null)
            return []
        const t = (label, n) => root.tokenRow(label, n)
        return [t(qsTr("输入"), c.inputTokens), t(qsTr("输出"), c.outputTokens),
            t(qsTr("缓存读"), c.cacheReadTokens), t(qsTr("缓存写"), c.cacheWriteTokens),
            t(qsTr("推理"), c.reasoningTokens), { label: qsTr("花费"), value: root.costLine(c.costUsd) },
            { label: qsTr("上下文窗口"), value: root.windowLine }]
    }

    readonly property list<var> rows: root.collectRows()

    // 内容宽：卡片总宽 320 − Popover 左右内衬 12×2
    implicitWidth: 296
    implicitHeight: content.implicitHeight

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("本会话用量")

    Column {
        id: content
        width: parent.width
        spacing: Theme.space4

        Column {
            id: usageSection
            objectName: "usageContextSection"
            width: parent.width
            spacing: Theme.space2

            Text {
                objectName: "usageBubbleTitle" // 字号探针（uiBase，与设置面标签同档）
                text: qsTr("本会话用量")
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiBase
                font.weight: Theme.weightSemibold
                textFormat: Text.PlainText
            }

            Repeater {
                model: root.rows

                Row {
                    id: usageRow
                    required property var modelData
                    required property int index

                    objectName: "usageRow_" + index
                    width: parent.width
                    spacing: Theme.space3

                    Text {
                        width: parent.width - usageValue.width - parent.spacing
                        text: usageRow.modelData.label
                        color: Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiSm
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                    }
                    Text {
                        id: usageValue
                        objectName: "usageValue_" + usageRow.index
                        text: usageRow.modelData.value
                        color: root.hasUsage ? Theme.foreground : Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightMedium
                        textFormat: Text.PlainText
                    }
                }
            }

            Text {
                objectName: "usageModelLine"
                width: parent.width
                visible: root.modelLine !== "—"
                text: qsTr("模型：%1").arg(root.modelLine)
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiXs
                textFormat: Text.PlainText
                elide: Text.ElideRight
            }

            Text {
                objectName: "usageEmptyHint"
                width: parent.width
                visible: !root.hasUsage
                text: qsTr("尚无用量——首轮请求后即出数。")
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiXs
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
        }
    }
}
