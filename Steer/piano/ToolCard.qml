pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 工具行（pi-app v2 Trace 形态，durable 数据面）：无外框、无 chevron；摘要条是
// 等宽 13 的图标 + 输入摘要首行（静默次要色，hover 提亮）；工具种类专属 icon
//（lucide），结果状态（对钩/失败/运行中）只在页脚出现。数据经 PianoToolCallRef
// 按 callId 指进 conversation.toolCalls（status/output/结果文本/图片/details 随
// 模型任何变化重读）——审批/会话端点已随 Phase 1（全权限、无审批）退役。
// 展开体沿 1px 竖线缩进进 inset 面：输入参数 CodeCard(json)、运行中输出
// AnsiOutput / 结果文本 CodeCard + 结果图片缩略行；details 带文本 diff 时走
// DiffBlock（edit 结果）。
Rectangle {
    id: root

    objectName: "toolCard"

    required property string callId
    property PianoToolCallModel toolModel: null
    property bool hovered: false
    // 展开态自持（组件内自由态）；跨复用池的复位由宿主经 resetForReuse 兜底
    property bool expanded: false

    // 子代理会话卡（二期 #2）：details.kind === "subagent"（无 details 时按工具名
    // 兜底）走紧凑摘要行泳道——「子代理 · 标题 · 状态」，整行是动作入口（点击 /
    // Enter / Space 直开子会话只读页签，隔离决策 subagent-session-side-tabs：父级
    // 不展开行内详情，prompt 不整段铺开），由 sheet 经宿主机制开新 sheet
    signal subagentOpenRequested(string conversationId)

    readonly property bool subagentLane: ref.name === "subagent"
        || String(ref.details["kind"] || "") === "subagent"
    readonly property string subagentTitle: String(ref.details["title"] || "")
    readonly property string subagentDetailsStatus: String(ref.details["status"] || "")
    readonly property string subagentConversationId: _idString(ref.details["conversationId"])
    // 状态合成：details.status 终态优先，ref.status（槽位/结果行态）补运行中/缺省
    readonly property string subagentStatusLabel:
        subagentDetailsStatus === "running" || status === "running" ? qsTr("运行中")
        : subagentDetailsStatus === "done" ? qsTr("完成")
        : subagentDetailsStatus === "error" || ref.isError ? qsTr("失败")
        : (subagentDetailsStatus === "aborted" || subagentDetailsStatus === "unanswered")
            ? qsTr("中止")
        : status === "done" ? qsTr("完成") : qsTr("等待")
    readonly property string subagentSummary: subagentTitle !== ""
        ? qsTr("子代理 · %1 · %2").arg(subagentTitle).arg(subagentStatusLabel)
        : qsTr("子代理 · %1").arg(subagentStatusLabel)

    // 按主键指进工具调用模型行：随模型插入/删除/dataChanged 重读，字段级 NOTIFY
    readonly property PianoToolCallRef ref: PianoToolCallRef {
        objectName: "toolCallRef"
        model: root.toolModel
        callId: root.callId
    }

    readonly property string status: ref.status
    readonly property color statusColor: ref.isError ? Theme.destructive
        : status === "running" ? Theme.info
        : status === "done" ? Theme.up : Theme.faint
    readonly property string statusLabel: ref.isError ? qsTr("失败")
        : status === "running" ? qsTr("运行中")
        : status === "done" ? qsTr("完成") : qsTr("等待")
    readonly property string statusGlyph: ref.isError ? "alert"
        : (status === "running" || status === "pending") ? "circle-half" : "check"
    // 种类专属 icon（lucide；按工具名归类，不复用结果对钩）
    readonly property string kindIcon: _kindIcon(ref.name)
    readonly property string summaryText: ref.name !== ""
        ? _summary(ref.name, ref.arguments) : qsTr("工具调用")
    // edit 结果带文本 diff 时走 DiffBlock 泳道（Phase 1 契约未携带即不渲染）
    readonly property bool diffLane: String(ref.details["diffText"] || "") !== ""
    readonly property real bodyExtra: expanded && !root.subagentLane
        ? 8 + bodyArea.height : 0
    readonly property bool showStatusText: statusLabel !== qsTr("完成")

    // 复用池复位（评审 D-703 语义）：输出泳道展开态是 AnsiOutput 内的自由可变态，
    // 换行重挂时由宿主（TranscriptView onReused）显式归零
    function resetForReuse() {
        root.expanded = false
        // qmllint disable missing-property
        // Loader.item 未实例化时是 undefined 而非 null，两者都挡
        const item = bodyLoader.item
        if (item !== null && item !== undefined && item.expanded !== undefined)
            item.expanded = false
        // qmllint enable missing-property
    }

    // 摘要行激活（整行动作入口）：子代理泳道直开只读页签，其余展开/收起详情
    function _activate() {
        if (root.subagentLane) {
            if (root.subagentConversationId !== "")
                root.subagentOpenRequested(root.subagentConversationId)
            return
        }
        root.expanded = !root.expanded
    }

    // 数值 id → 十进制串（协议 id 是 2^53 内精确数值；round 兜非整数噪声）
    function _idString(value) {
        if (value === undefined || value === null) return ""
        if (typeof value === "number") return String(Math.round(value))
        return String(value)
    }

    function _kindIcon(name) {
        if (name === "subagent") return "bot"
        if (name === "bash" || name === "execute") return "terminal"
        if (name === "read") return "file-text"
        if (name === "edit" || name === "ast_edit") return "file-diff"
        if (name === "write") return "file-pen"
        if (name === "search" || name === "grep" || name === "glob" || name === "ast_grep") return "search"
        if (name === "wait") return "pulse"
        return "wrench"
    }

    // 摘要首行：bash 取命令首行，读写取路径，其余取工具名。折叠摘要行只排
    // 一行——Text 的 NoWrap 不压显式换行，整段多行命令会以 24px 摘要行为中心
    // 上下各外溢一半、压到相邻行上，故此处截首行（余行以「…」示有），Text 侧
    // maximumLineCount 再兜一层
    function _summary(name, args) {
        if (name === "bash" && String(args.command || "") !== "")
            return _firstLine(String(args.command))
        if (String(args.path || "") !== "")
            return name + " " + _firstLine(String(args.path))
        return name
    }

    function _firstLine(text) {
        const lines = text.split("\n")
        return lines.length > 1 ? lines[0] + " …" : lines[0]
    }

    implicitWidth: 400
    // 子代理泳道只有摘要行（状态在行内，无页脚无展开体）
    implicitHeight: root.subagentLane ? summary.height
        : summary.height + root.bodyExtra + 6 + footer.height
    radius: 0
    color: "transparent"
    border.width: 0
    opacity: summaryMouse.pressed ? 0.85 : 1

    Row {
        id: summary
        x: 4
        y: 0
        height: 24
        width: parent.width - 8
        spacing: 4

        Item {
            width: 16
            height: 20
            anchors.verticalCenter: parent.verticalCenter

            Glyph {
                anchors.centerIn: parent
                name: root.kindIcon
                size: 14
                tint: root.ref.isError ? root.statusColor
                    : root.hovered ? Theme.foreground : Theme.mutedForeground
            }
        }
        Text {
            width: parent.width - 20
            anchors.verticalCenter: parent.verticalCenter
            objectName: "toolCardSummary"
            text: root.subagentLane ? root.subagentSummary : root.summaryText
            color: root.ref.isError ? Theme.destructive
                : root.hovered ? Theme.foreground : Theme.mutedForeground
            font.family: PianoTokens.mono
            font.pixelSize: Theme.uiBase
            font.weight: Theme.weightRegular
            elide: Text.ElideRight
            wrapMode: Text.NoWrap
            maximumLineCount: 1
            textFormat: Text.PlainText
        }
    }

    MouseArea {
        id: summaryMouse
        anchors.fill: summary
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onEntered: root.hovered = true
        onExited: root.hovered = false
        onClicked: root._activate()
        // 子代理泳道整行是动作入口（点击 / Enter / Space 同义，键道与读屏同权）
        activeFocusOnTab: root.subagentLane
        Keys.onPressed: (event) => {
            if (!root.subagentLane) return
            if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter
                    || event.key === Qt.Key_Space) {
                root._activate()
                event.accepted = true
            }
        }
    }

    Item {
        id: bodyArea
        visible: root.expanded && !root.subagentLane
        x: 7
        y: summary.height + 8
        width: parent.width
        height: root.expanded ? bodySurface.height : 0

        Rectangle {
            x: 0
            y: 0
            width: 1
            height: bodyArea.height
            color: Theme.line
        }

        Rectangle {
            id: bodySurface
            x: 10
            width: parent.width - 17
            height: bodyLoader.height + 20
            radius: Theme.radiusControl
            color: Theme.inset

            Loader {
                id: bodyLoader
                objectName: "toolCardBody"
                x: 12
                y: 10
                width: parent.width - 24
                active: root.expanded
                // 高度不写绑定：Loader 未显式设高时自动取 item 的 implicitHeight
                sourceComponent: bodyComp
            }
        }
    }

    Component {
        id: bodyComp

        Column {
            id: bodyCol
            spacing: 8

            // 输入参数 JSON（有参数才渲染）
            readonly property string argsJson: Object.keys(root.ref.arguments).length > 0
                ? JSON.stringify(root.ref.arguments, null, 2) : ""
            // 结果文本语言：details.lang 优先（Phase 1 无则空串走回退词法器）
            readonly property string resultLang: String(root.ref.details["lang"] || "")
            readonly property bool hasResultText: root.ref.hasResult
                && root.ref.resultText !== ""
            // 运行中槽位输出（结果未到才有）
            readonly property bool hasLiveOutput: !root.ref.hasResult
                && (root.ref.output !== "" || root.status === "running")

            CodeCard {
                visible: bodyCol.argsJson !== ""
                width: bodyLoader.width
                code: bodyCol.argsJson
                lang: "json"
            }

            DiffBlock {
                visible: root.diffLane
                width: bodyLoader.width
                diffText: String(root.ref.details["diffText"] || "")
            }

            AnsiOutput {
                visible: bodyCol.hasLiveOutput
                width: bodyLoader.width
                output: root.ref.output
                streaming: root.status === "running"
            }

            CodeCard {
                visible: bodyCol.hasResultText
                width: bodyLoader.width
                code: root.ref.resultText
                lang: bodyCol.resultLang
            }

            // 结果图片缩略行（read 等工具回图；只展示，不接看图器）
            Flow {
                visible: root.ref.resultImages.length > 0
                width: bodyLoader.width
                spacing: Theme.space2

                Repeater {
                    model: root.ref.resultImages

                    Item {
                        id: resultThumb
                        required property var modelData
                        required property int index
                        readonly property string sourceUrl: "data:"
                            + String(modelData.mimeType || "image/png") + ";base64,"
                            + String(modelData.data || "")
                        width: 96
                        height: 96

                        Rectangle {
                            anchors.fill: parent
                            radius: Theme.radiusControl
                            color: Theme.raised
                            border.width: 1
                            border.color: Theme.line
                            clip: true

                            Image {
                                anchors.fill: parent
                                source: resultThumb.sourceUrl
                                sourceSize.width: 96
                                sourceSize.height: 96
                                fillMode: Image.PreserveAspectFit
                                asynchronous: true
                            }
                        }

                        Accessible.role: Accessible.ListItem
                        Accessible.name: qsTr("工具结果图片 %1").arg(resultThumb.index + 1)
                    }
                }
            }
        }
    }

    // 页脚：执行结果状态（对钩/失败/运行中）+ 非完成态的状态文字（子代理泳道
    // 状态已在摘要行内，页脚让位）
    Item {
        id: footer
        visible: !root.subagentLane
        x: 4
        y: summary.height + root.bodyExtra + 6
        width: parent.width - 8
        height: 16

        Row {
            spacing: 4
            anchors.verticalCenter: parent.verticalCenter

            Glyph {
                name: root.statusGlyph
                size: 12
                tint: root.statusColor
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                visible: root.showStatusText
                text: root.statusLabel
                color: root.ref.isError ? root.statusColor : Theme.faint
                font.family: PianoTokens.mono
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightRegular
                anchors.verticalCenter: parent.verticalCenter
            }
        }
    }

    Accessible.role: Accessible.Button
    Accessible.name: root.subagentLane
        ? root.subagentSummary : root.summaryText + " · " + root.statusLabel
    Accessible.onPressAction: root._activate()
}
