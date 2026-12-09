pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 工具卡：单行摘要（种类 glyph + 状态色与文本双 cue）默认收起；开合状态存行模型
// （复用池安全）。展开泳道按种类：edit→diff 泳道，其余→ANSI 泳道（P1 过渡实现）。
// P3a 审批卡：pendingApproval 态在摘要下常开审批面（说明 + 允许/拒绝/本会话始终
// 允许三按钮），决策经冻结契约 ThinkingPort.approve(id,decision) 回流业务 gate
// （control_request 事件 payload 带 kind；ThinkingLink.approve → PostCommand）。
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
    // P3a 审批面（行模型角色）：pendingApproval = 待人工决策；approvalId = 待决请求
    // id（决策回传）；approvalMode = "ask"（交互审批）时隐藏「sandbox 自动放行」徽标
    required property bool pendingApproval
    required property string approvalId
    required property string approvalMode

    readonly property color statusColor: pendingApproval ? Theme.warn
        : toolStatus === "failed" ? Theme.destructive
        : toolStatus === "completed" ? Theme.up
        : toolStatus === "in_progress" ? Theme.info : Theme.faint
    readonly property string statusLabel: pendingApproval ? qsTr("待审批")
        : toolStatus === "failed" ? qsTr("失败")
        : toolStatus === "completed" ? qsTr("完成")
        : toolStatus === "in_progress" ? qsTr("运行中") : qsTr("等待")
    // 种类双槽：排版字符（❯≡±，不在图标门禁集）走 kindGlyph 文本槽，
    // 其余种类走 kindIcon 注册字形槽；两槽互斥，Row 按可见性让位
    readonly property string kindGlyph: toolKind === "execute" ? "❯"
        : toolKind === "read" ? "≡"
        : toolKind === "edit" ? "±" : ""
    readonly property string kindIcon: toolKind === "write" ? "pencil"
        : toolKind === "search" ? "search"
        : kindGlyph === "" ? "gear" : ""
    // edit 泳道 = diff（P1 逐行着色过渡）+ 尾随文本输出；其余 = ANSI 输出
    readonly property bool editLane: toolKind === "edit" && diffText !== ""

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
    implicitHeight: summary.height
        + (approvalFace.visible ? approvalFace.height + 10 : 0)
        + (bodyLoader.active ? bodyLoader.height + 12 : 0)
    radius: Theme.radiusRow
    color: summaryHover.hovered ? Theme.hover : Theme.card
    opacity: summaryMouse.pressed ? 0.85 : 1
    border.width: 1
    border.color: pendingApproval ? Theme.warn : Theme.borderColor

    HoverHandler { id: summaryHover }

    Row {
        id: summary
        x: 12
        y: 0
        height: 38
        width: parent.width - 24
        spacing: Theme.space4

        Text {
            text: root.kindGlyph
            visible: root.kindGlyph !== ""
            color: root.statusColor
            font.pixelSize: Theme.uiBase
            anchors.verticalCenter: parent.verticalCenter
        }
        Glyph {
            name: root.kindIcon
            visible: root.kindIcon !== ""
            size: 13
            tint: root.statusColor
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.text
            color: Theme.foreground
            font.pixelSize: Theme.uiBase
            elide: Text.ElideRight
            width: parent.width - 170
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.statusLabel
            color: root.statusColor
            font.pixelSize: Theme.uiXs
            anchors.verticalCenter: parent.verticalCenter
        }
        Glyph {
            name: root.open ? "caret-down" : "caret-right"
            size: 11
            tint: Theme.faint
            anchors.verticalCenter: parent.verticalCenter
        }
    }

    // 摘要命中区：盖在 Row 上（Row 子项不能用 anchors，故作兄弟层）
    MouseArea {
        id: summaryMouse
        anchors.fill: summary
        cursorShape: Qt.PointingHandCursor
        onClicked: root.ListView.view.model.setProperty(root.index, "open", !root.open)
    }

    // P3a 审批面：pendingApproval 时常开（不随 open 折叠——决策是阻塞路径的主操作）
    Column {
        id: approvalFace
        objectName: "approvalFace"
        x: 12
        y: summary.height + 8
        width: parent.width - 24
        visible: root.pendingApproval
        spacing: Theme.space4

        Text {
            width: parent.width
            height: implicitHeight
            text: qsTr("该工具等待审批：允许后执行，拒绝将作为错误返回给模型")
            color: Theme.warn
            font.pixelSize: Theme.uiXs
            wrapMode: Text.WordWrap
        }
        Row {
            objectName: "approvalActions"
            spacing: Theme.space4

            ActionButton {
                objectName: "approvalAllow"
                label: qsTr("允许")
                primary: true
                onActivated: root.decide("allow")
            }
            ActionButton {
                objectName: "approvalDeny"
                label: qsTr("拒绝")
                danger: true
                onActivated: root.decide("deny")
            }
            ActionButton {
                objectName: "approvalSession"
                label: qsTr("本会话始终允许")
                onActivated: root.decide("allow_session")
            }
        }
    }

    Loader {
        id: bodyLoader
        x: 12
        y: summary.height + 6
            + (approvalFace.visible ? approvalFace.height + 10 : 0)
        width: parent.width - 24
        active: root.open
        // 高度不写绑定：Loader 未显式设高时自动取 item 的 implicitHeight
        sourceComponent: root.editLane ? editBody : outputBody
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
            spacing: Theme.space4

            Text {
                width: bodyLoader.width
                height: implicitHeight
                // 默认 sandbox 模式徽标保留（明示自动放行、不假装人工审批）；ask 模式
                // 下审批面已接管，不再展示（接线篇 §3.3：徽标语义 = 模式明示）
                visible: root.approvalMode !== "ask"
                text: qsTr("sandbox 自动放行（默认模式，无人工审批）")
                color: Theme.faint
                font.pixelSize: Theme.uiXs
            }
            // diff 泳道（P2 生产化）：clean-room unified 解析的红绿双行号 renderer
            DiffBlock {
                width: bodyLoader.width
                diffText: root.diffText
            }
        }
    }
}
