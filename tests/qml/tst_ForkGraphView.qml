// ForkGraphView（会话分叉图内容件）+ ForkGraphLayout（C++ 单例）qmltest：
//   1) ForkGraphView 空态：无 sidecar 时 PianoLink.forkGraph 为空 → empty、
//      「尚无分叉」可见、nodes 为空；未知节点点击不裁决、不上抛；
//   2) ForkGraphLayout 常量与 projectNodes 投影：线上数值 id → 十进制串、parentId 取边、
//      kind = child → subagent / forkOrigin → fork / 否则 root、reason = forkOrigin.reason；
//      layoutWithSize 返回形状（rows / edges / width / height）——布局纯逻辑由
//      fork_graph_layout ctest 覆盖，此处只验 QML 可达面；
//   3) 徽标文案与点击裁决纯函数（badgeLabel / decision）。
// graph 应答只能由 PianoLink.refreshGraph 写入（需 sidecar），故不测有节点时的卡片渲染。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 640
    height: 480

    ForkGraphView {
        id: graph

        width: 560
        height: 320
    }

    SignalSpy { id: closeSpy; target: graph; signalName: "closeRequested" }
    SignalSpy { id: subagentSpy; target: graph; signalName: "subagentOpenRequested" }

    // 线上契约形状的 graph 应答（数值 id、forkOrigin / child 标记）
    function wireNodes() {
        return [
            { id: 1, title: "根会话", busy: false, key: "k1", cwd: "/w" },
            { id: 2, title: "重试分支", busy: true, cwd: "/w", forkOrigin: { reason: "retry" } },
            { id: 3, title: "子代理", busy: false, child: true, cwd: "/w" },
            { id: 4, title: "编辑分支", busy: false, cwd: "/w", forkOrigin: { reason: "edit" } }
        ]
    }

    function wireEdges() {
        return [{ from: 1, to: 2, kind: "fork" }, { from: 1, to: 3, kind: "subagent" },
                { from: 2, to: 4, kind: "fork" }]
    }

    function wireGraph() {
        return { nodes: wireNodes(), edges: wireEdges() }
    }

    // 内容件里可见的「尚无分叉」空态文案（无 objectName：按文本定位）
    function emptyStateText(item) {
        for (let i = 0; i < item.children.length; i++) {
            const c = item.children[i]
            if (c.text === "尚无分叉")
                return c
        }
        return null
    }

    // 投影行按 id 取（projectNodes 保 nodes 顺序；此处只做查找）
    function nodeById(nodes, id) {
        for (let i = 0; i < nodes.length; i++) {
            if (nodes[i].id === id)
                return nodes[i]
        }
        return null
    }

    TestCase {
        name: "ForkGraphView"
        when: windowShown

        function init() {
            closeSpy.clear()
            subagentSpy.clear()
        }

        function test_empty_state_without_sidecar_graph() {
            compare(String(PianoLink.forkGraph.nodes), "undefined", "无 sidecar：forkGraph 无 nodes")
            compare(graph.nodes.length, 0, "投影节点为空")
            compare(graph.empty, true, "空态")
            const label = emptyStateText(graph)
            verify(label !== null, "Object exists")
            verify(label.visible, "「尚无分叉」可见")
            compare(label.text, "尚无分叉")
            compare(graph.contentWidth, 0, "空图内容宽为 0")
            compare(graph.nodeOf("1"), null, "未知节点查无")
        }

        function test_activate_unknown_id_is_noop() {
            graph.activate("999")
            compare(closeSpy.count, 0, "无节点不裁决、不上抛收弹")
            compare(subagentSpy.count, 0, "无节点不开子代理")
            graph.activate("")
            compare(closeSpy.count, 0)
        }

        function test_layout_constants() {
            compare(ForkGraphLayout.cardWidth, 200, "卡片宽")
            compare(ForkGraphLayout.cardHeight, 52, "卡片高")
            compare(ForkGraphLayout.gapX, 16, "横向间距")
            compare(ForkGraphLayout.gapY, 40, "纵向层距")
            // 卡片几何直接读单例常量（QML 绘制与 C++ 布局同一份）
            const l = ForkGraphLayout.layoutWithSize([{ id: "1", kind: "root" }])
            const rows = l.rows
            compare(rows.length, 1)
            compare(rows[0].x, 0)
            compare(rows[0].y, 0)
            compare(rows[0].depth, 0)
            compare(rows[0].badge, "root")
            compare(l.width, ForkGraphLayout.cardWidth)
            compare(l.height, ForkGraphLayout.cardHeight)
            compare(l.edges.length, 0, "单根无边")
        }

        function test_projectNodes_from_wire_graph() {
            const nodes = ForkGraphLayout.projectNodes(wireGraph())
            compare(nodes.length, 4, "节点数守恒")
            const n1 = nodeById(nodes, "1")
            const n2 = nodeById(nodes, "2")
            const n3 = nodeById(nodes, "3")
            const n4 = nodeById(nodes, "4")
            verify(n1 !== null && n2 !== null && n3 !== null && n4 !== null, "Object exists")
            // id：线上数值 → 十进制串
            compare(typeof n1.id, "string", "id 字符串化")
            compare(n1.id, "1")
            compare(n4.id, "4")
            // 根：无入边 → parentId 空；kind root；reason 空
            compare(n1.parentId, "", "根无 parentId")
            compare(n1.kind, "root")
            compare(n1.reason, "", "根无 reason")
            compare(n1.title, "根会话", "标题透传")
            compare(n1.key, "k1", "键透传")
            compare(n1.cwd, "/w", "cwd 透传")
            compare(n1.busy, false, "busy 透传")
            // fork：parentId 取边 from；reason 取 forkOrigin.reason
            compare(n2.parentId, "1", "fork 的 parentId = 边 from")
            compare(n2.kind, "fork")
            compare(n2.reason, "retry")
            compare(n2.busy, true)
            // subagent：child 标记优先于 forkOrigin 判定
            compare(n3.parentId, "1", "subagent 边同形建父子")
            compare(n3.kind, "subagent")
            compare(n3.reason, "", "子代理无 reason")
            // 多层：fork 的子 fork
            compare(n4.parentId, "2")
            compare(n4.kind, "fork")
            compare(n4.reason, "edit")
        }

        function test_projectNodes_handles_empty_graph() {
            compare(ForkGraphLayout.projectNodes({}).length, 0, "空 map → 空投影")
            compare(ForkGraphLayout.projectNodes({ nodes: [], edges: [] }).length, 0)
            // 断边（to / from 缺失）不建父子，节点仍在
            const orphan = ForkGraphLayout.projectNodes({
                nodes: [{ id: 7, title: "孤儿" }],
                edges: [{ kind: "fork" }]
            })
            compare(orphan.length, 1)
            compare(orphan[0].id, "7")
            compare(orphan[0].parentId, "")
            compare(orphan[0].kind, "root")
        }

        function test_layout_rows_sorted_and_edges_shaped() {
            const l = ForkGraphLayout.layoutWithSize(ForkGraphLayout.projectNodes(wireGraph()))
            const rows = l.rows
            compare(rows.length, 4)
            for (let i = 1; i < rows.length; i++)
                verify(Number(rows[i - 1].id) < Number(rows[i].id), "行按 id 升序")
            compare(l.edges.length, 3, "每条父子边一条折线")
            const edge = l.edges[0]
            compare(edge.x2, edge.x1, "折线第一段竖直")
            compare(edge.y3, edge.y2, "折线第二段水平")
            compare(edge.y1, ForkGraphLayout.cardHeight, "起点 = from 卡片底")
            verify(l.width >= ForkGraphLayout.cardWidth && l.height >= ForkGraphLayout.cardHeight,
                   "总尺寸不小于一张卡")
        }

        function test_badge_labels() {
            compare(graph.badgeLabel("root"), "根")
            compare(graph.badgeLabel("fork"), "分叉")
            compare(graph.badgeLabel("retry"), "重试")
            compare(graph.badgeLabel("edit"), "编辑")
            compare(graph.badgeLabel("subagent"), "子代理")
            compare(graph.badgeLabel(""), "分叉", "未知徽标回落分叉")
        }

        // 点击裁决：子代理 → subagent；有键但页签不在场（未登记键）→ open。
        // 「页签在场 → focus」需向 ShellStore 登记句柄，不入本用例。
        function test_decision_pure_function() {
            compare(graph.decision({ kind: "subagent", key: "k" }), "subagent",
                    "子代理优先（即便有键）")
            compare(graph.decision({ kind: "fork", key: "" }), "open", "无键 → 重开")
            compare(graph.decision({ kind: "fork", key: "unregistered" }), "open",
                    "未登记键 → 重开")
            compare(graph.decision({ kind: "root", key: "unregistered" }), "open")
        }
    }
}
