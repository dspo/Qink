pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Shapes
import QtQuick.Controls.Basic
import Steer

// ForkGraphView —— 会话分叉图内容件（四期 B1；Composer 持 Popover 基座，HistoryPopup
// 同构）。数据 = PianoLink.forkGraph（conversations.graph 应答 { nodes, edges }）；
// 节点投影与树布局都在 C++ ForkGraphLayout（projectNodes / layoutWithSize），本件只
// 按几何摆卡片与连线。
//   卡片：标题（空回落「无标题」）· 类型徽标（根 / 分叉 / 重试 / 编辑 / 子代理）·
//   运行中小圆点 · 当前会话高亮。连线：from 卡片底中 → to 卡片顶中的折线。
//   点击：有键且页签在场 → focusSheet；有键未开或无键 → instantiate 同工作区重开
//   （重开历史 = 绑键）；子代理 → subagentOpenRequested(cid)（宿主开只读页签）。
//   裁决后 closeRequested（宿主收弹层）。
Item {
    id: root

    // 当前会话数值 id（十进制串；Composer 注入，高亮用）
    property string currentConversationId: ""
    // 只读页签：图仍可看，点击不重开（宿主裁决）
    property bool readOnly: false

    signal closeRequested()
    signal subagentOpenRequested(string conversationId)

    // 节点投影 + 布局（graph 应答变化即重算；ForkGraphLayout 为纯函数）。
    // qml-var-exempt（BND-1）：C++ 单例返回的 QVariantList / QVariantMap 接收边界，
    // QML 无 QtObject 类型化写法承载 QVariant 容器（Composer.slotItem 同款）
    readonly property var nodes: ForkGraphLayout.projectNodes(PianoLink.forkGraph)
    // qml-var-exempt（BND-1）：同上，布局结果容器（rows / edges / width / height）
    readonly property var layout: ForkGraphLayout.layoutWithSize(root.nodes)
    readonly property real contentWidth: root.layout.width
    readonly property real contentHeight: root.layout.height

    implicitWidth: 560
    implicitHeight: Math.min(420, Math.max(140, root.contentHeight + Theme.space6))

    // 徽标文案
    function badgeLabel(badge) {
        if (badge === "root") return qsTr("根")
        if (badge === "retry") return qsTr("重试")
        if (badge === "edit") return qsTr("编辑")
        if (badge === "subagent") return qsTr("子代理")
        return qsTr("分叉")
    }

    function nodeOf(id) {
        for (let i = 0; i < root.nodes.length; i++)
            if (String(root.nodes[i].id) === String(id)) return root.nodes[i]
        return null
    }

    // 点击裁决（HistoryPopup.targetForRow 同口径：handleFor 未登记回 missingHandle
    // 非 null，须比 sheetId）
    // 裁决：子代理 → subagent；有键且页签在场（handleFor 未登记回 missingHandle
    // 非 null，须比 sheetId）→ focus；其余 → 同工作区重开
    function decision(n) {
        if (n.kind === "subagent") return "subagent"
        if (n.key !== "" && ShellStore.handleFor(n.key).sheetId === n.key) return "focus"
        return "open"
    }

    function activate(id) {
        const n = root.nodeOf(id)
        if (n === null) return
        const d = root.decision(n)
        if (d === "subagent") root.subagentOpenRequested(n.conversationId)
        else if (d === "focus") ShellStore.focusSheet(n.key)
        else root.openNode(n)
        root.closeRequested()
    }
    function openNode(n) {
        if (String(n.key) !== "") ShellStore.instantiateWithId("piano",
            ShellStore.activeNodeNid, String(n.key),
            { workspaceRoot: n.cwd, conversationId: n.conversationId })
        else ShellStore.instantiate("piano", ShellStore.activeNodeNid,
            { workspaceRoot: n.cwd, conversationId: n.conversationId })
    }

    // 空态：graph 尚未到达或家族只有当前会话
    readonly property bool empty: root.nodes.length === 0

    Flickable {
        id: scroll
        objectName: "forkGraphScroll"
        anchors.fill: parent
        contentWidth: Math.max(width, root.contentWidth + Theme.space6)
        contentHeight: Math.max(height, root.contentHeight + Theme.space6)
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        ScrollBar.vertical: ScrollBar { }
        ScrollBar.horizontal: ScrollBar { }

        Item {
            width: scroll.contentWidth
            height: scroll.contentHeight

            // 连线（在卡片之下）：from 底中 → to 顶中，三段折线（几何由 C++ 给出）
            Repeater {
                model: root.layout.edges

                delegate: Shape {
                    id: edge
                    required property var modelData

                    readonly property bool subagent: String(edge.modelData.kind) === "subagent"
                    // qmllint disable missing-property
                    ShapePath {
                        strokeColor: edge.subagent ? Theme.info : Theme.line
                        strokeWidth: 1.5
                        fillColor: "transparent"
                        startX: edge.modelData.x1
                        startY: edge.modelData.y1
                        PathLine { x: edge.modelData.x2; y: edge.modelData.y2 }
                        PathLine { x: edge.modelData.x3; y: edge.modelData.y3 }
                        PathLine { x: edge.modelData.x4; y: edge.modelData.y4 }
                    }
                    // qmllint enable missing-property
                }
            }

            // 节点卡片
            Repeater {
                model: root.layout.rows

                delegate: Rectangle {
                    id: card
                    required property var modelData
                    required property int index

                    // qml-var-exempt（BND-1）：节点投影行（C++ projectNodes 的输出）
                    readonly property var node: root.nodeOf(card.modelData.id)
                    readonly property bool current: root.currentConversationId !== ""
                        && String(card.modelData.id) === root.currentConversationId

                    x: card.modelData.x + Theme.space3
                    y: card.modelData.y + Theme.space3
                    width: ForkGraphLayout.cardWidth
                    height: ForkGraphLayout.cardHeight
                    radius: Theme.radiusControl
                    color: card.current ? Theme.accent : Theme.popover
                    border.width: card.current ? 1 : 1
                    border.color: card.current ? Theme.primary : Theme.line
                    Accessible.role: Accessible.Button
                    Accessible.name: (card.node !== null ? card.node.title : "") + " " + root.badgeLabel(card.modelData.badge)
                    Accessible.onPressAction: root.activate(card.modelData.id)

                    Row {
                        anchors.fill: parent
                        anchors.margins: Theme.space2
                        spacing: Theme.space2

                        // 运行中小圆点
                        Rectangle {
                            id: busyDot
                            anchors.verticalCenter: parent.verticalCenter
                            width: 6
                            height: 6
                            radius: 3
                            visible: card.node !== null && card.node.busy
                            color: Theme.up
                        }

                        Column {
                            anchors.verticalCenter: parent.verticalCenter
                            width: parent.width - busyDot.width - Theme.space2 * 2 - badge.width

                            Text {
                                id: badge
                                text: root.badgeLabel(card.modelData.badge)
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiLg
                                color: card.current ? Theme.primary : Theme.mutedForeground
                            }
                            Text {
                                width: parent.width
                                text: card.node !== null && card.node.title !== "" ? card.node.title : qsTr("无标题")
                                elide: Text.ElideRight
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiLg
                                color: card.current ? Theme.primary : Theme.foreground
                            }
                        }
                    }

                    MouseArea {
                        anchors.fill: parent
                        enabled: !root.readOnly
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.activate(card.modelData.id)
                    }
                }
            }
        }
    }

    Text {
        anchors.centerIn: parent
        visible: root.empty
        text: qsTr("尚无分叉")
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        color: Theme.faint
    }
}
