pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 工具行（pi-app v2 Trace 形态）：无外框、无 chevron；摘要条是等宽 13/20 的
// 图标 + 输入首行（静默次要色，hover 提亮）；每个工具种类有专属 icon（lucide），
// 结果状态（对钩/失败/运行中）只在页脚出现。展开体沿 1px 竖线缩进进 inset 面；
// edit 走 DiffBlock，其余走 AnsiOutput；审批面保持常开。
Rectangle {
    id: root

    required property int index
    required property string text
    required property string toolName
    required property string toolKind
    required property string toolStatus
    required property string output
    required property string diffText
    required property string metaJson
    required property bool open
    required property bool streaming
    required property bool pendingApproval
    required property string approvalId
    required property string approvalMode

    property bool hovered: false

    readonly property color statusColor: pendingApproval ? Theme.warn
        : toolStatus === "failed" ? Theme.destructive
        : toolStatus === "completed" ? Theme.up
        : toolStatus === "in_progress" ? Theme.info : Theme.faint
    readonly property string statusLabel: pendingApproval ? qsTr("待审批")
        : toolStatus === "failed" ? qsTr("失败")
        : toolStatus === "completed" ? qsTr("完成")
        : toolStatus === "in_progress" ? qsTr("运行中") : qsTr("等待")
    readonly property string statusGlyph: pendingApproval || toolStatus === "failed" ? "alert"
        : (toolStatus === "in_progress" || !toolStatus) ? "circle-half" : "check"
    // 种类专属 icon（lucide；不再用 gear 兜底，也不复用结果对钩）
    readonly property string kindIcon: toolKind === "execute" ? "terminal"
        : toolKind === "read" ? "file-text"
        : toolKind === "edit" ? "file-diff"
        : toolKind === "write" ? "file-pen"
        : toolKind === "search" ? "search"
        : toolKind === "todo" ? "list-checks"
        : toolKind === "agent" ? "bot"
        : "wrench"
    readonly property string summaryText: text !== "" ? text
        : (toolName !== "" ? toolName : (toolKind !== "" ? toolKind : qsTr("工具调用")))
    readonly property bool editLane: toolKind === "edit" && diffText !== ""
    readonly property real approvalExtra: approvalFace.visible ? approvalFace.height + 8 : 0
    readonly property real bodyExtra: open ? 8 + bodyArea.height : 0
    readonly property bool showStatusText: statusLabel !== qsTr("完成")

    // 复用池复位（评审 D-703）：输出泳道展开态是 AnsiOutput 内的自由可变态，
    // Loader active 门控只罩 open 翻转，罩不住「上一行展开、新行也展开」的
    // 复用路径——换行重挂时经加载面显式归零（TranscriptView toolGate onReused）
    function resetForReuse() {
        // qmllint disable missing-property
        if (bodyLoader.item !== null && bodyLoader.item.expanded !== undefined)
            bodyLoader.item.expanded = false
        // qmllint enable missing-property
    }

    // 决策回流：冻结契约方法面（mock 期 no-op；real 模式委派 ThinkingLink PostCommand）
    function decide(decision) {
        ThinkingPort.approve(root.approvalId, decision)
    }

    implicitWidth: 400
    implicitHeight: summary.height + approvalExtra + bodyExtra + 6 + footer.height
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
                tint: root.pendingApproval || root.toolStatus === "failed"
                    ? root.statusColor
                    : root.hovered ? Theme.foreground : Theme.mutedForeground
            }
        }
        Text {
            width: parent.width - 20
            anchors.verticalCenter: parent.verticalCenter
            text: root.summaryText
            color: root.toolStatus === "failed" ? Theme.destructive
                : root.hovered ? Theme.foreground : Theme.mutedForeground
            font.family: ThinkTokens.mono
            font.pixelSize: ThinkTokens.monoSize
            font.weight: ThinkTokens.regular
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.monoLeading
            elide: Text.ElideRight
            wrapMode: Text.NoWrap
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
        onClicked: root.ListView.view.model.setProperty(root.index, "open", !root.open)
    }

    // P3a 审批面：pendingApproval 时常开（不随 open 折叠——决策是阻塞路径的主操作）
    Column {
        id: approvalFace
        objectName: "approvalFace"
        x: 24
        y: summary.height + 8
        width: parent.width - 28
        visible: root.pendingApproval
        spacing: 8

        Text {
            width: parent.width
            height: implicitHeight
            text: qsTr("该工具等待审批：允许后执行，拒绝将作为错误返回给模型")
            color: Theme.warn
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.smLeading
            wrapMode: Text.WordWrap
        }
        Row {
            objectName: "approvalActions"
            spacing: 8

            ActionButton {
                objectName: "approvalAllow"
                label: qsTr("允许")
                primary: true
                labelFontFamily: ThinkTokens.sans
                labelFontSize: ThinkTokens.smSize
                labelFontWeight: ThinkTokens.medium
                onActivated: root.decide("allow")
            }
            ActionButton {
                objectName: "approvalDeny"
                label: qsTr("拒绝")
                danger: true
                labelFontFamily: ThinkTokens.sans
                labelFontSize: ThinkTokens.smSize
                labelFontWeight: ThinkTokens.medium
                onActivated: root.decide("deny")
            }
            ActionButton {
                objectName: "approvalSession"
                label: qsTr("本会话始终允许")
                labelFontFamily: ThinkTokens.sans
                labelFontSize: ThinkTokens.smSize
                labelFontWeight: ThinkTokens.medium
                onActivated: root.decide("allow_session")
            }
        }
    }

    Item {
        id: bodyArea
        visible: root.open
        x: 7
        y: summary.height + root.approvalExtra + 8
        width: parent.width
        height: root.open ? bodySurface.height : 0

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
                x: 12
                y: 10
                width: parent.width - 24
                active: root.open
                // 高度不写绑定：Loader 未显式设高时自动取 item 的 implicitHeight
                sourceComponent: root.editLane ? editBody : outputBody
            }
        }
    }

    // 页脚：执行结果状态（对钩/失败/运行中）+ 非完成态的状态文字
    Item {
        id: footer
        x: 4
        y: summary.height + root.approvalExtra + root.bodyExtra + 6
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
                color: root.toolStatus === "failed" || root.pendingApproval
                    ? root.statusColor : Theme.faint
                font.family: ThinkTokens.mono
                font.pixelSize: ThinkTokens.xsSize
                font.weight: ThinkTokens.regular
                lineHeightMode: Text.FixedHeight
                lineHeight: ThinkTokens.xsLeading
                anchors.verticalCenter: parent.verticalCenter
            }
        }
    }

    Component {
        id: outputBody

        AnsiOutput {
            width: bodyLoader.width
            output: root.output !== "" ? root.output : qsTr("（无输出）")
            streaming: root.streaming
        }
    }

    Component {
        id: editBody

        Column {
            spacing: 8

            Text {
                width: bodyLoader.width
                height: implicitHeight
                visible: root.approvalMode !== "ask"
                text: qsTr("sandbox 自动放行（默认模式，无人工审批）")
                color: Theme.faint
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.xsSize
                lineHeightMode: Text.FixedHeight
                lineHeight: ThinkTokens.xsLeading
            }
            DiffBlock {
                width: bodyLoader.width
                diffText: root.diffText
            }
        }
    }
}
