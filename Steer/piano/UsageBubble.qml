pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 用量气泡（Composer 底部「上下文」钮的 Popover 内容件；卡片底板、内衬与触发钮
// 锚定归 Popover，本件只交付内容）。数据面自持：conversation（PianoConversation）
// 的 pi.usage 投影属性即真源（input/output/cacheRead/cacheWrite/reasoning/costUsd），
// 无需刷新信号——用量随视图流即时 NOTIFY。contextWindowTokens 由宿主从当前模型行
// 查找绑入（上下文占用读 conversation.contextTokens：pi.live 优先，否则最近有效
// assistant usage 推导；无数据时上下文行显「—」）。OpenCode Go 用量面
//（四期）：PianoLink.goUsage（usage.go 应答原样），打开气泡时宿主拉取（60 s 内
// 不重复），文案经 ModelPickerLogic.goUsageLines 格式化（含相对重置时间）。
Item {
    id: root

    // 会话端点（Composer 注入；null = 占位空态）
    property PianoConversation conversation: null
    // 当前模型上下文窗口（宿主从 PianoModelModel 按 provider+modelId 查行绑入）
    property int contextWindowTokens: 0

    readonly property bool hasUsage: root.conversation !== null
        && (root.conversation.inputTokens > 0 || root.conversation.outputTokens > 0
            || root.conversation.cacheReadTokens > 0 || root.conversation.cacheWriteTokens > 0)

    // 上下文行：conversation.contextTokens 为 0 显「—」；带值后 used / window（pct%）。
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
    // OpenCode Go 用量行（空 = 不出该节：尚未拉取）
    // qml-var-exempt（BND-1）：C++ 格式化输出的 QStringList 接收边界
    readonly property var goRows: ModelPickerLogic.goUsageLines(PianoLink.goUsage)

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
                objectName: "usageBubbleTitle" // 字号探针（Piano 面统一 uiLg）
                text: qsTr("本会话用量")
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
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
                        font.pixelSize: Theme.uiLg
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                    }
                    Text {
                        id: usageValue
                        objectName: "usageValue_" + usageRow.index
                        text: usageRow.modelData.value
                        color: root.hasUsage ? Theme.foreground : Theme.mutedForeground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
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
                font.pixelSize: Theme.uiLg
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
                font.pixelSize: Theme.uiLg
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
        }

        // OpenCode Go 配额面（三窗：5 小时滚动 / 本周 / 本月；limited 行 destructive 色）
        Column {
            id: goSection
            objectName: "usageGoSection"
            width: parent.width
            spacing: Theme.space2
            visible: root.goRows.length > 0

            Rectangle {
                width: parent.width
                height: 1
                color: Theme.line
            }

            Repeater {
                model: root.goRows

                Text {
                    id: goLine
                    required property string modelData
                    required property int index

                    objectName: "usageGoLine_" + goLine.index
                    width: parent.width
                    text: goLine.modelData
                    color: Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    elide: Text.ElideRight
                }
            }
        }
    }
}
