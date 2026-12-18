pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 用量气泡（Composer 底部「上下文」钮）：当前对话上下文（始终显示）+
// OpenCode Go 限额（仅当前模型 provider === "opencode-go" 时显示）。纯展示 +
// refreshRequested 信号；数据由 ThinkingSheet 捕获 context_usage / opencode_usage
// 事件后经 Composer 以标量/JSON 串传入（避免 property var），刷新由 Composer 调
// opLink.requestUsage()。全走 Theme token。
Rectangle {
    id: root

    // 当前对话上下文（标量边界；hasContextUsage 显式区分「无数据」与「used=0」）
    property bool hasContextUsage: false
    property real contextUsed: 0
    property real contextWindowTokens: 0
    property string contextModel: ""
    // OpenCode Go 限额：事件 usage 对象的 JSON 串 + 错误码
    property string goUsageJson: ""
    property string goUsageError: ""
    // 当前模型（provider 开关 + 模型名展示）
    property string modelProvider: ""
    property string modelName: ""

    signal refreshRequested()

    readonly property bool showGoUsage: root.modelProvider === "opencode-go"
    readonly property string contextLine: {
        if (!root.hasContextUsage)
            return qsTr("尚无用量数据")
        const usedText = ModelPickerLogic.formatTokens(root.contextUsed)
        if (root.contextWindowTokens > 0) {
            const pct = Math.round(root.contextUsed * 100 / root.contextWindowTokens)
            return qsTr("%1 / %2 tokens（%3%）")
                .arg(usedText)
                .arg(ModelPickerLogic.formatTokens(root.contextWindowTokens))
                .arg(pct)
        }
        return qsTr("%1 tokens").arg(usedText)
    }
    readonly property string contextModelName: root.hasContextUsage && root.contextModel !== ""
        ? root.contextModel : root.modelName
    readonly property bool hasGoUsage: root.usageHasData(root.goUsageJson)
    readonly property string goMessage: {
        if (root.hasGoUsage)
            return ""
        if (root.goUsageError === "no_credential")
            return qsTr("未登录 OpenCode Go")
        if (root.goUsageError !== "")
            return root.goUsageError
        return qsTr("尚无用量数据")
    }
    readonly property list<var> goRows: {
        const defs = [
            { key: "rolling", label: qsTr("5 小时") },
            { key: "weekly", label: qsTr("本周") },
            { key: "monthly", label: qsTr("本月") }
        ]
        let usage = null
        if (root.goUsageJson !== "") {
            try {
                const parsed = JSON.parse(root.goUsageJson)
                if (parsed !== null && typeof parsed === "object")
                    usage = parsed
            } catch (e) {
                usage = null
            }
        }
        const out = []
        for (let i = 0; i < defs.length; i++) {
            const def = defs[i]
            const raw = usage !== null && usage[def.key] !== undefined ? usage[def.key] : null
            const w = raw !== null && raw !== undefined && typeof raw === "object" ? raw : {}
            const rawPct = w.percent
            const hasPct = typeof rawPct === "number" && Number.isFinite(rawPct)
            const status = w.status !== undefined && w.status !== null ? String(w.status) : ""
            out.push({
                key: def.key,
                label: def.label,
                percent: hasPct ? rawPct : -1,
                barPercent: hasPct ? Math.max(0, Math.min(100, rawPct)) : 0,
                limited: status === "rate-limited",
                statusText: status === "rate-limited" ? qsTr("已限流") : "",
                resetText: root.resetText(w.resetsAt)
            })
        }
        return out
    }

    function usageHasData(text) {
        if (text === "") return false
        try {
            const u = JSON.parse(text)
            return u !== null && typeof u === "object"
                && (u.rolling != null || u.weekly != null || u.monthly != null)
        } catch (e) {
            return false
        }
    }

    function resetText(iso) {
        const t = Date.parse(String(iso || ""))
        if (!Number.isFinite(t) || t <= Date.now()) return ""
        const mins = Math.ceil((t - Date.now()) / 60000)
        if (mins < 60) return qsTr("%1 分钟后重置").arg(mins)
        if (mins < 60 * 24 * 2) return qsTr("%1 小时后重置").arg(Math.round(mins / 60))
        return qsTr("%1 天后重置").arg(Math.round(mins / 1440))
    }

    implicitWidth: 320
    implicitHeight: content.implicitHeight + 24
    radius: Theme.radiusCard
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("上下文用量")

    // 气泡背景吃掉点击：不让外点关闭面在面板空白处误收（子控件在后声明，优先命中）
    MouseArea {
        anchors.fill: parent
        acceptedButtons: Qt.AllButtons
        onClicked: (mouse) => {
            mouse.accepted = true
        }
    }

    Column {
        id: content
        x: 12
        y: 12
        width: parent.width - 24
        spacing: Theme.space4

        // ---- 1. 当前对话上下文（始终显示）----
        Column {
            id: contextSection
            objectName: "usageContextSection"
            width: parent.width
            spacing: Theme.space2

            Text {
                text: qsTr("当前对话上下文")
                color: Theme.foreground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                font.weight: ThinkTokens.semibold
                textFormat: Text.PlainText
            }
            Text {
                objectName: "usageContextLine"
                width: parent.width
                text: root.contextLine
                color: root.hasContextUsage ? Theme.foreground : Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
            Text {
                objectName: "usageContextModel"
                width: parent.width
                visible: root.contextModelName !== ""
                text: qsTr("模型：%1").arg(root.contextModelName)
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.xsSize
                textFormat: Text.PlainText
                elide: Text.ElideRight
            }
        }

        // ---- 2. OpenCode Go 限额（仅 provider === "opencode-go"）----
        Column {
            id: goSection
            objectName: "usageGoSection"
            visible: root.showGoUsage
            width: parent.width
            spacing: Theme.space3

            Rectangle {
                width: parent.width
                height: 1
                color: Theme.borderColor
            }
            Row {
                width: parent.width
                spacing: Theme.space3

                Text {
                    width: parent.width - refreshBtn.width - Theme.space3
                    text: qsTr("OpenCode Go 限额")
                    color: Theme.foreground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.uiSize
                    font.weight: ThinkTokens.semibold
                    textFormat: Text.PlainText
                    anchors.verticalCenter: parent.verticalCenter
                }
                ActionButton {
                    labelFontFamily: ThinkTokens.sans
                    labelFontSize: ThinkTokens.smSize
                    labelFontWeight: ThinkTokens.medium
                    id: refreshBtn
                    objectName: "usageRefreshButton"
                    label: qsTr("刷新")
                    onActivated: root.refreshRequested()
                }
            }

            Column {
                id: goRowsBox
                objectName: "usageGoRows"
                visible: root.hasGoUsage
                width: parent.width
                spacing: Theme.space3

                Repeater {
                    model: root.goRows

                    Column {
                        id: goRow
                        required property var modelData
                        width: parent.width
                        spacing: Theme.space2

                        Row {
                            width: parent.width
                            spacing: Theme.space2

                            Text {
                                width: parent.width - percentText.width - statusText.width
                                    - Theme.space4
                                text: goRow.modelData.label
                                color: Theme.mutedForeground
                                font.family: ThinkTokens.sans
                                font.pixelSize: ThinkTokens.smSize
                                textFormat: Text.PlainText
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                id: statusText
                                objectName: "usageGoStatus_" + String(goRow.modelData.key)
                                visible: goRow.modelData.limited
                                text: goRow.modelData.statusText
                                color: Theme.destructive
                                font.family: ThinkTokens.sans
                                font.pixelSize: ThinkTokens.xsSize
                                font.weight: ThinkTokens.semibold
                                textFormat: Text.PlainText
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                id: percentText
                                objectName: "usageGoPercent_" + String(goRow.modelData.key)
                                text: goRow.modelData.percent < 0
                                    ? "—" : Math.round(goRow.modelData.percent) + "%"
                                color: goRow.modelData.limited ? Theme.destructive : Theme.foreground
                                font.family: ThinkTokens.sans
                                font.pixelSize: ThinkTokens.smSize
                                font.weight: ThinkTokens.semibold
                                textFormat: Text.PlainText
                                anchors.verticalCenter: parent.verticalCenter
                            }
                        }
                        Rectangle {
                            width: parent.width
                            height: 6
                            radius: Theme.radiusFull
                            color: Theme.track

                            Rectangle {
                                width: parent.width * goRow.modelData.barPercent / 100
                                height: parent.height
                                radius: Theme.radiusFull
                                color: goRow.modelData.limited ? Theme.destructive : Theme.primary
                            }
                        }
                        Text {
                            objectName: "usageGoReset_" + String(goRow.modelData.key)
                            visible: goRow.modelData.resetText !== ""
                            width: parent.width
                            text: goRow.modelData.resetText
                            color: Theme.faint
                            font.family: ThinkTokens.sans
                            font.pixelSize: ThinkTokens.xxsSize
                            textFormat: Text.PlainText
                        }
                    }
                }
            }

            Text {
                objectName: "usageGoMessage"
                visible: !root.hasGoUsage
                width: parent.width
                text: root.goMessage
                color: root.goUsageError !== "" && root.goUsageError !== "no_credential"
                    ? Theme.destructive : Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
        }
    }
}
