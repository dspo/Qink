pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 工具行（原型定稿版 / Piano ToolCard 同形）：无外框、无卡片、无页脚。
// 摘要条 = 行首图标 + 一行摘要（等宽 uiLg，次要色，hover 提亮）。运行中行首换成
// 旋转 spinner（Lucide loader-circle，Theme.info）；完成换回工具图标；失败
// circle-x / 出错 circle-alert（图标形状 + 颜色双通道，不单靠颜色）。
// 子代理泳道：行首 bot + 主题 + 右端「新 sheet 查看」chevron（整行点击直开只读页签）。
// 点击摘要行展开详情：参数原样 mono 文本、文本 diff（DiffBlock）、运行中 ANSI 输出
// （AnsiOutput）、结果代码（CodeCard，带换行/拷贝图标控件）、结果图片缩略行——
// 统一排在 24px 缩进的展开列里（原型「无框 + 细竖线」语言，不套卡片外框）。
// 数据经 PianoToolCallRef 按 callId 指进 conversation.toolCalls（模型任一变化
// 重读并字段级 NOTIFY）。
Rectangle {
    id: root

    objectName: "toolCard"

    required property string callId
    property PianoToolCallModel toolModel: null
    property bool hovered: false
    // 展开态自持（组件内自由态）；跨复用池的复位由宿主经 resetForReuse 兜底
    property bool expanded: false
    property bool compact: false

    // 子代理会话卡：details.kind === "subagent"（无 details 时按工具名兜底）走紧凑
    // 摘要行泳道——整行是动作入口（点击 / Enter / Space 直开子会话只读页签）
    signal subagentOpenRequested(string conversationId)

    // 按主键指进工具调用模型行：随模型插入/删除/dataChanged 重读，字段级 NOTIFY
    readonly property PianoToolCallRef ref: PianoToolCallRef {
        objectName: "toolCallRef"
        model: root.toolModel
        callId: root.callId
    }

    // ask_user_question：待答走紧凑等待行（提问卡在 sheet 底部），已答/失败走
    // 可折叠回执卡（PianoAskResult 解析 details，畸形落回未完成态）。
    readonly property bool askLane: root.ref.name === "ask_user_question"
    readonly property bool askResultLane: root.askLane && root.ref.hasResult
    readonly property bool askPendingLane: root.askLane && !root.ref.hasResult

    PianoAskResult { id: askResult }

    function refreshAskResult() {
        if (root.ref.found && root.askResultLane)
            askResult.setData(root.ref.arguments, root.ref.details)
    }

    Connections {
        target: root.ref

        function onFoundChanged() { root.refreshAskResult() }
        function onArgumentsChanged() { root.refreshAskResult() }
        function onDetailsChanged() { root.refreshAskResult() }
        function onHasResultChanged() { root.refreshAskResult() }
    }

    Component.onCompleted: root.refreshAskResult()

    readonly property bool subagentLane: String(root.ref.details["kind"] || "") === "subagent"
        || root.ref.name === "subagent"
    readonly property string subagentTitle: String(root.ref.details["title"] || "")
    readonly property string subagentDetailsStatus: String(root.ref.details["status"] || "")
    readonly property string subagentStatusLabel:
        root.subagentDetailsStatus === "running" || root.ref.status === "running" ? qsTr("运行中")
        : root.subagentDetailsStatus === "done" ? qsTr("完成")
        : root.subagentDetailsStatus === "error" || root.ref.isError ? qsTr("失败")
        : (root.subagentDetailsStatus === "aborted" || root.subagentDetailsStatus === "unanswered")
            ? qsTr("中止")
        : root.ref.status === "done" ? qsTr("完成") : qsTr("等待")
    readonly property string subagentSummary: root.subagentTitle !== ""
        ? qsTr("子代理 · %1 · %2").arg(root.subagentTitle).arg(root.subagentStatusLabel)
        : qsTr("子代理 · %1").arg(root.subagentStatusLabel)
    readonly property string kindIcon: root._icon(root.ref.name)
    readonly property string subagentConversationId: root._idString(root.ref.details["conversationId"])
    // 终态三分：running（槽位 pending/running，无结果） / done / error（isError 或
    // details.status 为失败）——原型同形
    readonly property bool running: !root.ref.hasResult && !root.askLane
        && (root.ref.status === "running" || root.ref.status === "pending")
    readonly property bool failed: String(root.ref.details["status"] || "") === "failed"
    readonly property bool errored: root.ref.isError || root.failed
    readonly property color statusColor: root.running ? Theme.info
        : root.failed ? Theme.destructive
        : root.errored ? Theme.warn
        : root.askPendingLane ? Theme.warn
        : Theme.up
    // 终态图标：失败 circle-x / 出错 circle-alert / 完成 circle-check-big；
    // 运行中由 spinner 位接管
    readonly property string icon: root.failed ? "circle-x"
        : root.errored ? "circle-alert"
        : root.askLane ? "message-circle-question"
        : root.subagentLane ? "bot" : "circle-check-big"
    readonly property string statusText: root.running ? ""
        : root.failed ? qsTr("失败")
        : root.errored ? qsTr("出错")
        : root.askPendingLane ? qsTr("等待回答") : ""
    readonly property string summary: root.subagentLane
        ? root.subagentSummary
        : root.askPendingLane ? qsTr("向用户提问 · 等待回答")
        : root._summary(root.ref.name, root.ref.arguments)
    // 兼容旧探针/外部断言名（= summary）
    readonly property string summaryText: root.summary

    // 详情区内容（原型展开列里的四种形态）
    readonly property string argsJson: expanded && Object.keys(root.ref.arguments).length > 0
        ? JSON.stringify(root.ref.arguments, null, 2) : ""
    readonly property bool diffLane: String(root.ref.details["diffText"] || "") !== ""
    readonly property bool hasLiveOutput: !root.ref.hasResult
        && (root.ref.output !== "" || root.running)
    readonly property bool hasResultText: root.ref.hasResult && root.ref.resultText !== ""
    readonly property string resultLang: String(root.ref.details["lang"] || "")

    implicitWidth: 400
    implicitHeight: root.askResultLane ? askResultCard.height
        : root.subagentLane ? 24
        : root.askPendingLane ? head.height + 4
        : head.height + (root.expanded ? detail.height + 6 : 0) + 4
    color: "transparent"
    border.width: 0

    // 复用池复位（评审 D-703 语义）：展开态与 AnsiOutput 内部展开态归零
    function resetForReuse() {
        root.expanded = false
        root.hovered = false
    }

    // 摘要行激活（整行动作入口）：子代理泳道直开只读页签，其余展开/收起详情
    function _activate() {
        if (root.askPendingLane) return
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

    function _icon(n) {
        if (n === "subagent") return "bot"
        if (n === "bash" || n === "execute" || n === "codemode") return "terminal"
        if (n === "read") return "file-text"
        if (n === "edit" || n === "ast_edit") return "file-diff"
        if (n === "write") return "file-pen"
        return root._iconSearch(n)
    }
    function _iconSearch(n) {
        if (n === "glob" || n === "grep" || n === "ast_grep" || n === "tool_search") return "search"
        if (n.indexOf("web_search") >= 0 || n.indexOf("web_reader") >= 0) return "search"
        if (n === "wait" || n === "pulse") return "pulse"
        if (n === "todo_write" || n === "todo_read") return "check"
        return "wrench"
    }

    // 摘要首行：bash 取命令首行；读写有 path 显示路径；否则工具名（原型同款）
    function _summary(n, obj) {
        const a = obj !== undefined && obj !== null ? obj : {}
        const hit = root._summaryArg(n, a)
        return hit !== "" ? hit : (n !== "" ? n : qsTr("工具调用"))
    }
    function _summaryArg(n, a) {
        if (a.command !== undefined && n === "bash") return root._firstLine(String(a.command))
        if (a.path !== undefined && String(a.path) !== "") return n + " " + String(a.path)
        if (a.pattern !== undefined && String(a.pattern) !== "") return n + " " + String(a.pattern)
        if (a.query !== undefined && String(a.query) !== "") return n + " " + String(a.query)
        if (a.url !== undefined && String(a.url) !== "") return n + " " + String(a.url)
        return root._summaryMore(n, a)
    }
    function _summaryMore(n, a) {
        if (n.indexOf("web_search") >= 0 && a.search_query !== undefined)
            return n + " " + String(a.search_query)
        if (n === "subagent" && a.title !== undefined)
            return qsTr("子代理 · %1").arg(String(a.title))
        return ""
    }
    function _firstLine(text) {
        const lines = String(text).split("\n")
        if (lines.length > 1) return lines[0] + " …"
        return lines[0].length > 96 ? lines[0].slice(0, 96) + "…" : lines[0]
    }

    Item {
        id: head
        x: 0
        y: 0
        width: parent.width
        height: root.compact ? 22 : 28
        visible: !root.askResultLane

        // 行首：运行中 = 旋转 spinner；否则工具 / 子代理 / 失败图标
        Item {
            id: iconSlot
            x: 2
            width: 16
            height: 16
            anchors.verticalCenter: parent.verticalCenter

            Glyph {
                id: glyph
                anchors.centerIn: parent
                visible: !root.running && !root.askPendingLane
                name: root.icon
                size: 14
                tint: root.errored ? root.statusColor
                    : root.hovered ? Theme.foreground : Theme.mutedForeground
            }

            Glyph {
                anchors.centerIn: parent
                visible: root.askPendingLane
                name: "message-circle-question"
                size: 14
                tint: Theme.warn
            }

            // 运行中 spinner：项目统一加载指示器（pi-app Spinner 同款，Lucide
            // loader-circle），持续旋转只表达「在进行」，不做进度
            Glyph {
                id: spinner
                anchors.centerIn: parent
                visible: root.running
                name: "loader-circle"
                size: 14
                tint: Theme.info
                RotationAnimation on rotation {
                    running: root.running
                    loops: Animation.Infinite
                    from: 0
                    to: 360
                    duration: 1000
                }
            }
        }

        Text {
            objectName: "toolCardSummary"
            x: 24
            anchors.verticalCenter: parent.verticalCenter
            width: parent.width - 24 - statusRow.width - 12
            text: root.summary
            color: root.subagentLane ? Theme.foreground
                : root.hovered ? Theme.foreground : Theme.mutedForeground
            font.family: root.subagentLane ? PianoTokens.sans : PianoTokens.mono
            font.pixelSize: Theme.uiLg
            elide: Text.ElideRight
            maximumLineCount: 1
            textFormat: Text.PlainText
        }

        Row {
            id: statusRow
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            spacing: 6

            // 失败 / 出错：文字 + 图标双通道（颜色只是辅助）
            visible: root.statusText !== "" || root.subagentLane
            Text {
                anchors.verticalCenter: parent.verticalCenter
                visible: root.statusText !== ""
                text: root.statusText
                color: root.statusColor
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                textFormat: Text.PlainText
            }
            Glyph {
                anchors.verticalCenter: parent.verticalCenter
                visible: root.statusText !== "" && !root.askPendingLane
                name: root.icon
                size: 13
                tint: root.statusColor
            }

            // 子代理：「新 sheet 中查看」入口（chevron）
            Item {
                visible: root.subagentLane
                width: 20
                height: 20
                anchors.verticalCenter: parent.verticalCenter

                Glyph {
                    anchors.centerIn: parent
                    name: "chevron-right"
                    size: 12
                    tint: summaryMouse.containsMouse ? Theme.foreground : Theme.mutedForeground
                }
            }
        }

        MouseArea {
            id: summaryMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onEntered: root.hovered = true
            onExited: root.hovered = false
            onClicked: root._activate()
            activeFocusOnTab: true
            Keys.onPressed: (event) => {
                if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter
                        || event.key === Qt.Key_Space) {
                    root._activate()
                    event.accepted = true
                }
            }
            Accessible.role: Accessible.Button
            Accessible.name: root.summary + (root.statusText !== "" ? " · " + root.statusText : "")
            Accessible.onPressAction: root._activate()
        }
    }

    // 展开详情：24px 缩进列（与思考块正文同缩进；无卡片外框，贴合原型设计语言）
    Loader {
        id: detail
        objectName: "toolCardBody"
        active: root.expanded && !root.subagentLane && !root.askResultLane && !root.askPendingLane
        x: 24
        y: head.height + 2
        width: parent.width - 24
        sourceComponent: Column {
        spacing: 8

        // 输入参数：原型同款 mono 小字、最多 3 行
        Text {
            width: parent.width
            visible: root.argsJson !== ""
            text: root.argsJson
            color: Theme.faint
            font.family: PianoTokens.mono
            font.pixelSize: Theme.uiLg
            wrapMode: Text.NoWrap
            elide: Text.ElideRight
            maximumLineCount: 3
            textFormat: Text.PlainText
        }

        // 文本 diff（edit 结果带 diffText 时）
        DiffBlock {
            visible: root.diffLane
            width: parent.width
            diffText: String(root.ref.details["diffText"] || "")
        }

        // 运行中输出（ANSI 着色）
        AnsiOutput {
            visible: root.hasLiveOutput
            width: parent.width
            output: root.ref.output
            streaming: root.running
        }

        // 结果文本（CodeCard：自带高亮 + 换行/拷贝图标控件）
        CodeCard {
            visible: root.hasResultText
            width: parent.width
            code: root.ref.resultText
            lang: root.resultLang
        }

        // 结果图片缩略行（read 等工具回图）
        Flow {
            visible: root.ref.resultImages.length > 0
            width: parent.width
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
    AskResultCard {
        id: askResultCard
        x: 0
        y: 0
        width: parent.width
        visible: root.askResultLane
        result: root.askLane ? askResult : null
        open: root.expanded
        onToggleRequested: root.expanded = !root.expanded
    }
}
