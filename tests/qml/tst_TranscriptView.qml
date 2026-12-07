// TranscriptView 行为面回归（六轮评审测试缺口 3 + M-1）：
//   1. 折叠轮命中自动展开（D-104：runFind 命中折叠行先展开再落 hit）
//   2. selectionMenu 三信号接线（I-306：updated 隐匿/committed 落位/canceled 作废）
//   3. FindBar 关闭路径防抖守卫（M-1：Esc/宿主关闭后 250ms 窗到点不得幽灵检索）
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 720
    height: 600

    TranscriptView {
        id: tv
        anchors.fill: parent
    }

    // I-306 接线证据用 mock 控制器：三信号 + current/dragging/clearSelection
    // 消费面（真 SelectionController 的发射语义已由 tst_AnnotateSelection 覆盖，
    // 此处钉 TranscriptView 侧接线本身）
    QtObject {
        id: mockCtl
        signal selectionUpdated()
        signal selectionCommitted(var info)
        signal selectionCanceled()
        property var current: null
        property bool dragging: false
        function clearSelection() { current = null }
    }

    SignalSpy {
        id: searchSpy
        signalName: "searchRequested"
    }

    TestCase {
        name: "FindBehavior"
        when: windowShown

        function _seedTurn() {
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "1", at: 1000 })
            tv.reduce({ type: "user", text: "第一问", at: 1001 })
            tv.reduce({ type: "message_start", at: 1002 })
            tv.reduce({ type: "message_update", delta: "命中词 alpha", at: 1003 })
            tv.reduce({ type: "message_end", at: 1004 })
            tv.reduce({ type: "turn_end", id: "1", at: 1005 })
            tv.reduce({ type: "turn_start", id: "2", at: 2000 })
            tv.reduce({ type: "user", text: "第二问", at: 2001 })
        }

        function test_folded_hit_auto_expands() {
            _seedTurn()
            // 折叠轮 1（非 latest 可折）：命中行先落 folded
            tv.toggleTurn("1")
            compare(tv.rowsModel.get(0).open, false)
            compare(tv.rowsModel.get(2).folded, true)
            tv.runFind("alpha")
            // D-104：命中在折叠轮内 → 自动展开后才落 hit（否则空跳）
            compare(tv.rowsModel.get(0).open, true)
            let hits = 0
            for (let i = 0; i < tv.rowCount; i++) {
                const r = tv.rowsModel.get(i)
                if (r.hit === true) {
                    hits++
                    compare(r.folded, false, "命中行不得仍在折叠轮内")
                }
            }
            compare(hits, 1)
            const fb = findChild(tv, "findBar")
            verify(fb !== null, "Object exists")
            compare(fb.total, 1)
        }

        function test_open_debounce_fires_once() {
            _seedTurn()
            const fb = findChild(tv, "findBar")
            verify(fb !== null, "Object exists")
            searchSpy.target = fb
            searchSpy.clear()
            fb.inputText = "" // 复位：跨用例同值赋值不发 textChanged，防抖窗不起
            tv.openFind()
            fb.inputText = "alpha" // 赋值即触发防抖窗
            wait(120)
            compare(searchSpy.count, 0, "250ms 窗内不得抢跑")
            tryVerify(function() { return searchSpy.count === 1 })
            compare(fb.total, 1)
            tv.closeFind()
        }

        function test_host_close_cancels_pending_debounce() {
            // M-1：宿主关闭路径（closeFind——Esc/×/clearAll 同收口）后，
            // 窗内到点的防抖不得再发行检索（旧行为幽灵重扫 + 自动跳转）
            _seedTurn()
            const fb = findChild(tv, "findBar")
            verify(fb !== null, "Object exists")
            searchSpy.target = fb
            searchSpy.clear()
            fb.inputText = "" // 复位保证下一笔赋值是真变更（防抖窗真起）
            tv.openFind()
            fb.inputText = "alpha"
            tv.closeFind() // 250ms 窗内关闭
            wait(350)
            compare(searchSpy.count, 0, "关闭后防抖到点不得发行检索")
            compare(tv.findOpen, false)
        }

        function test_escape_close_cancels_pending_debounce() {
            // M-1 Esc 路径：输入框 Esc → closed → 宿主 closeFind，同守卫收口
            _seedTurn()
            const fb = findChild(tv, "findBar")
            verify(fb !== null, "Object exists")
            searchSpy.target = fb
            searchSpy.clear()
            fb.inputText = "" // 复位保证真变更
            tv.openFind()
            fb.focusInput()
            fb.inputText = "alpha"
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !tv.findOpen })
            wait(350)
            compare(searchSpy.count, 0, "Esc 关闭后防抖到点不得发行检索")
        }
    }

    TestCase {
        name: "SelectionMenuWiring"
        when: windowShown

        function test_three_signals_drive_menu_lifecycle() {
            tv.annotationController = mockCtl
            const menu = findChild(tv, "selectionMenu")
            verify(menu !== null, "Object exists")
            compare(menu.visible, false)
            // committed → 落位可见（info 接线）
            const info = { rect: Qt.rect(120, 160, 80, 20), text: "选区文本", anchors: [] }
            mockCtl.current = info
            mockCtl.selectionCommitted(info)
            tryVerify(function() { return menu.visible })
            compare(menu.info, info)
            // updated（拖拽续选）→ 隐匿
            mockCtl.selectionUpdated()
            compare(menu.visible, false)
            // 再提交 → 再落位
            mockCtl.selectionCommitted(info)
            tryVerify(function() { return menu.visible })
            // canceled → 作废隐匿（info 清空）
            mockCtl.selectionCanceled()
            compare(menu.visible, false)
            compare(menu.info, null)
            tv.annotationController = null
        }
    }
}