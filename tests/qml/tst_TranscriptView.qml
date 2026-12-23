// TranscriptView 行为面回归（六轮评审测试缺口 3 + M-1）：
//   1. 折叠轮命中自动展开（D-104：runFind 命中折叠行先展开再落 hit）
//   2. selectionMenu 三信号接线（I-306：updated 隐匿/committed 落位/canceled 作废）
//   3. FindBar 关闭路径防抖守卫（M-1：Esc/宿主关闭后 250ms 窗到点不得幽灵检索）
//   4. 复用池接线（D-102/D-403/D-703/D-101）：reuseItems 真实池化复用后
//      展开态复位（思考展开态/块表/输出泳道）+ 行快照重注入（四挂载点锚点）
//   5. 思考块生产路径（原 ThinkingCard 退役，回归意图迁此）：thinkingHead 点击 /
//      无障碍 press 开合插入移除思考块视口项、hover/pressed 视觉反馈、正文经
//      StreamHostBlock 渲染且原始 HTML 字面显示
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 720
    height: 600

    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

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

        function test_find_skips_hidden_turn_header() {
            _seedTurn()
            tv.runFind("alpha")
            let hits = 0
            for (let i = 0; i < tv.rowCount; i++) {
                const r = tv.rowsModel.get(i)
                if (r.kind === "turnHeader")
                    compare(r.hit, false, "查找不命中隐藏轮头行")
                if (r.hit === true)
                    hits++
            }
            compare(hits, 1)
            const fb = findChild(tv, "findBar")
            verify(fb !== null, "Object exists")
            compare(fb.total, 1)
            compare(tv.railItems.length, 2)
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

    // ---- 复用池接线探针（wave3 冻结契约注入面最小替身）：生产 RowActions
    // 以同名 row 属性供数（Loader.onLoaded/onReused 写入），探针同形状即接
    Component {
        id: probeActionsComp

        Item {
            property var row: null
        }
    }

    // 复用池用例专享视图：池件跨 clearAll 存活（模型清空不销毁池件），上一
    // 用例布脏的池件会以陈旧高度污染下一用例的布局（实测 contentH 被顶到
    // 3750）——每用例自建实例、用毕销毁，池状态随实例消失
    Component {
        id: reuseViewComp

        TranscriptView {
            width: 720
            height: 600
        }
    }

    TestCase {
        name: "ReusePoolWiring"
        when: windowShown

        property Item view: null

        function init() {
            _teardownView()
        }

        function _makeView() {
            if (view !== null)
                _teardownView()
            const v = reuseViewComp.createObject(root)
            verify(v !== null, "Component exists")
            v.anchors.fill = root
            // 动态视图收权后先空布局一轮再播种：首帧见非空模型的 ListView 会把
            // 首布局钉在内容末尾（实测 contentY 直落 H-600、头部行全池化），
            // 空模型先过首帧则稳在顶部——与静态实例化 tv 的生命周期对齐
            v.follow = false
            v.listView.forceLayout()
            wait(100)
            view = v
            return v
        }

        function _teardownView() {
            if (view === null)
                return
            view.follow = false
            view.clearAll()
            view.destroy()
            view = null
        }

        // ---- 复用池驱动件（qmltestrunner 实测语义）----
        //  - 池化行从 itemAtIndex 返回 null，但 visible 保持 true——池化证据取
        //    itemAtIndex 归 null；捕获引用在池内仍可读写布脏；
        //  - contentHeight 随实例化高度漂移，不可作滚动靶——定位一律用捕获几何；
        //  - 播种总高须 ≤ 缓冲跨距（视口 600 + cacheBuffer 2×1200 = 3600），
        //    存在「全实例化且零池化」的捕获位；行 0..6 出池后池成员全为捕获
        //    布脏件——回挂实例必被 onReused 处理器清洗，断言不因新造实例而空转。
        // 行高量级：20 行文本助手行 ≈ 205px（带思考卡 +32）、轮头 42、user 63、
        // userQuoted 95、tool 收起 52——播种约 2600px，滚动预算留足池化深度。
        function _longText(prefix, lines) {
            const parts = []
            for (let i = 0; i < lines; i++)
                parts.push(prefix + "行内容用来撑起行高（" + prefix + i + "）")
            return parts.join("\n")
        }

        function _seedReuseRows() {
            view.follow = false // 播种不贴底：早行不得先出池（捕获须在池化前）
            view.clearAll()
            view.rowActionsComp = probeActionsComp
            // 轮 1 结算收尾（非 latest 轮头，重试/回卷命令排挂载在位）
            view.reduce({ type: "turn_start", id: "1", at: 1000 })
            view.reduce({ type: "user", entryId: "u1", text: "第一问", at: 1001 })
            view.reduce({ type: "turn_end", turn: "1", at: 1100 })
            // 轮 2：user / userQuoted / assistant / tool + 垫行（垫行与 A0 同文：
            // 旧游标同起点，池件复用到改写行时增量切分残迹才可辨）
            view.reduce({ type: "turn_start", id: "2", at: 2000 })
            view.reduce({ type: "user", entryId: "u2", text: "第二问", at: 2001 })
            view.reduce({ type: "user", entryId: "uq2", text: "引用后的提问",
                quotesJson: JSON.stringify([{ text: "被引段落", comment: "批注" }]), at: 2002 })
            view.reduce({ type: "message_start", entryId: "ra0x", at: 2003 })
            view.reduce({ type: "reasoning_update", delta: "旧行思考摘要", at: 2004 })
            view.reduce({ type: "message_update", delta: _longText("旧正文", 20), at: 2005 })
            view.reduce({ type: "message_end", entryId: "ra0x", at: 2006 })
            view.reduce({ type: "tool_execution_start", toolCallId: "tw", name: "bash", title: "跑脚本", at: 2007 })
            view.reduce({ type: "tool_execution_update", toolCallId: "tw",
                delta: _longText("输出行", 6), at: 2008 })
            view.reduce({ type: "tool_execution_end", toolCallId: "tw", isError: false, at: 2009 })
            for (let i = 0; i < 10; i++) {
                view.reduce({ type: "message_start", entryId: "filler" + i, at: 2100 + i * 10 })
                view.reduce({ type: "message_update", delta: _longText("旧正文", 20), at: 2101 + i * 10 })
                view.reduce({ type: "message_end", at: 2102 + i * 10 })
            }
        }

        function _indexOfRow(kind, rowId) {
            for (let i = 0; i < view.rowCount; i++) {
                const r = view.rowsModel.get(i)
                if (r.kind === kind && r.rowId === rowId)
                    return i
            }
            return -1
        }

        function _deepFind(node, propName) {
            const kids = node.children
            for (let i = 0; i < kids.length; i++) {
                const c = kids[i]
                if (c !== null && c !== undefined && c[propName] !== undefined)
                    return c
                const hit = c !== null && c !== undefined ? _deepFind(c, propName) : null
                if (hit !== null)
                    return hit
            }
            return null
        }

        function _bIds(mdb) {
            const out = []
            for (let i = 0; i < mdb.children.length; i++) {
                const c = mdb.children[i]
                if (c.bId !== undefined)
                    out.push(String(c.bId))
            }
            return out
        }

        function _settle(list) {
            list.forceLayout()
            wait(60)
            list.forceLayout()
        }

        // 迭代到「全行实例化且零池化」位：contentHeight 漂移下以最深已实例行
        // 几何递推滚动落点，直到 itemAtIndex 对全行非空；落点钳在池化线
        //（首行底 + cacheBuffer）之下，防「滚深池化首行→回顶→再滚深」追逐
        function _instantiateAll(list) {
            for (let attempt = 0; attempt < 12; attempt++) {
                let missing = -1
                for (let i = 0; i < list.count; i++) {
                    const it = list.itemAtIndex(i)
                    if (it === null || it === undefined) {
                        missing = i
                        break
                    }
                }
                if (missing < 0)
                    return
                const first = list.itemAtIndex(0)
                if (first === null || first === undefined) {
                    list.contentY = 0 // 越过池化线：回顶重展（超跨距会在轮次上限暴露）
                    _settle(list)
                    continue
                }
                const last = missing > 0 ? list.itemAtIndex(missing - 1) : null
                const target = last !== null && last !== undefined
                    ? last.y + last.height - 1700
                    : 0
                list.contentY = Math.max(0, Math.min(target, first.y + first.height + 1100))
                _settle(list)
            }
            verify(false, "全部行实例化失败（内容总高超过视口 + 2×cacheBuffer 跨距）")
        }

        // 滚到目标行之下两屏：缓冲下缘越过该行底即出池（itemAtIndex 归 null）
        function _poolRow(list, idx, gate) {
            // current item 永不入池（Qt 语义）：idx 挂在 currentIndex 上时先清
            // current，否则该行门套滞留实例化、onReused 永不触发
            list.currentIndex = -1
            for (let attempt = 0; attempt < 12; attempt++) {
                const it = list.itemAtIndex(idx)
                if (it === null || it === undefined)
                    return
                const target = gate.y + gate.height + 1700
                const max = Math.max(0, list.contentHeight - list.height)
                list.contentY = Math.min(max, Math.max(0, target))
                _settle(list)
            }
            verify(list.itemAtIndex(idx) === null,
                "行 " + idx + " 未能出池（复用池未触发，contentY=" + Math.round(list.contentY)
                + " contentH=" + Math.round(list.contentHeight) + "）")
        }

        // 回顶并等目标行重挂（池件复用取回，itemAtIndex 恢复非空）
        function _reacquire(list, indices) {
            list.contentY = 0
            _settle(list)
            tryVerify(function() {
                for (let i = 0; i < indices.length; i++) {
                    const it = list.itemAtIndex(indices[i])
                    if (it === null || it === undefined)
                        return false
                }
                return true
            })
        }

        function test_rail_jump_and_scroll_spy_tracks_visible_turn() {
            _makeView()
            view.follow = false
            for (let i = 0; i < 24; i++) {
                view.reduce({ type: "turn_start", id: String(i + 1), at: 1000 + i * 100 })
                view.reduce({ type: "user", text: "问题 " + (i + 1), at: 1001 + i * 100 })
                view.reduce({ type: "message_start", at: 1002 + i * 100 })
                view.reduce({ type: "message_update", delta: "回答 " + (i + 1), at: 1003 + i * 100 })
                view.reduce({ type: "message_end", at: 1004 + i * 100 })
                view.reduce({ type: "turn_end", id: String(i + 1), at: 1005 + i * 100 })
            }
            tryVerify(function() { return view.railItems.length === 24 })
            // 行序：turn i 的隐藏头=3i、user=3i+1、assistant=3i+2
            view.jumpToRow(3 * 4 + 1)
            tryVerify(function() { return view.activeIndex === 4 }, 1000)
            view.jumpToRow(3 * 7 + 2)
            tryVerify(function() { return view.activeIndex === 7 }, 1000)
            view.jumpToRow(3 * 9 + 2)
            tryVerify(function() { return view.activeIndex === 9 }, 1000)
            _teardownView()
        }

        function test_rail_skips_streaming_token_rebuild() {
            _makeView()
            view.follow = false
            view.reduce({ type: "turn_start", id: "1", at: 1 })
            view.reduce({ type: "user", text: "流式提问", at: 2 })
            view.reduce({ type: "message_start", at: 3 })
            view.reduce({ type: "message_update", delta: "第一段", at: 4 })
            tryVerify(function() {
                return view.railItems.length === 1 && view.railItems[0].assistantReady
            })
            const ref = view.railItems
            view.reduce({ type: "message_update", delta: "第二段", at: 5 })
            verify(view.railItems === ref, "token 不换结构，不重建 rail items")
            view.reduce({ type: "message_end", at: 6 })
            tryVerify(function() { return view.railItems !== ref }, 800)
            compare(view.railItems[0].assistantText, "第一段第二段")
            _teardownView()
        }

        function test_user_row_markdown_attaches_annotation_controller() {
            _makeView()
            view.follow = false
            view.annotationController = mockCtl
            view.reduce({ type: "turn_start", id: "1", at: 1 })
            view.reduce({ type: "user", entryId: "u-attach", text: "**加粗** 用户消息", at: 2 })
            tryVerify(function() {
                const it = view.listView.itemAtIndex(1)
                return it !== null && it !== undefined
                    && root.findAll(it, function(o) {
                        return o.selectionController !== undefined
                    }).length > 0
            })
            const gate = view.listView.itemAtIndex(1)
            const blocks = root.findAll(gate, function(o) {
                return o.selectionController !== undefined
                    && o.selectionController === mockCtl
            })
            verify(blocks.length >= 1, "至少一个块挂载 annotationController")
            compare(blocks[0].selectionController, mockCtl)
            _teardownView()
        }

        function test_assistant_gate_reuse_resets_card_blocks_and_anchor() {
            // §C 扁平 row×block 后的 ListView 级回归：assistant 行拆成
            // thinkingHead / 块 / caret / actions 视口项；块与动作挂载点
            // 池化复用时必须按新行角色重投影（旧文本/旧动作锚点不泄漏），
            // 思考展开态由视口模型按行持有（不再存放在 delegate 局部状态）。
            _makeView()
            _seedReuseRows()
            const list = view.listView
            const idxA0 = _indexOfRow("assistant", "ra0x")
            verify(idxA0 > 0)
            _instantiateAll(list)
            const blockIdxA0 = view.blockIndexForRow(idxA0, false, 0)
            const actionsIdxA0 = view.itemIndexForRowEntry(idxA0, "assistantActions")
            verify(blockIdxA0 >= 0 && actionsIdxA0 >= 0, "A0 块与动作项就位")
            // 全量捕获助手块/动作池件并布脏（块文本同起点，改写行是本文
            // 前缀的延长——复用若未换值会留下可辨旧内容）
            const capturedBlocks = []
            const capturedActions = []
            for (let i = 0; i < view.rowCount; i++) {
                if (String(view.rowsModel.get(i).kind) !== "assistant")
                    continue
                const bidx = view.blockIndexForRow(i, false, 0)
                const aidx = view.itemIndexForRowEntry(i, "assistantActions")
                const b = list.itemAtIndex(bidx)
                const g = list.itemAtIndex(aidx)
                verify(b !== null && b !== undefined, "assistant 块项已实例化")
                verify(g !== null && g !== undefined)
                capturedBlocks.push(b)
                const host = findChild(g, "assistantActionsHost")
                verify(host !== null && host.item !== null, "assistant 挂载点已实例化")
                // 生产 onLoaded 注入面 sanity（D-101）：槽持本行快照
                compare(String(host.item.row.rowId), String(view.rowsModel.get(i).rowId))
                host.item.row = { rowId: "stale-anchor", kind: "assistant" }
                capturedActions.push(g)
            }
            verify(capturedBlocks.length >= 5 && capturedActions.length >= 5,
                "捕获池件须覆盖全助手行: n=" + capturedBlocks.length)
            // A0 块与动作项一起出池（缓冲下缘越过行底 → itemAtIndex 归 null）
            const blockA0 = list.itemAtIndex(blockIdxA0)
            _poolRow(list, blockIdxA0, blockA0)
            // 出池期间行身份原位改写（池件重挂时角色换新值）
            const newText = _longText("旧正文", 20) + "\n复用后追加的全新尾段"
            view.rowsModel.setProperty(idxA0, "rowId", "rb1x")
            view.rowsModel.setProperty(idxA0, "thoughts", "新行思考\n\n新行思考正文")
            view.rowsModel.setProperty(idxA0, "text", newText)
            // 回顶：池件重挂 → onReused（角色先换新值，动作挂载点重新注入）
            _reacquire(list, [blockIdxA0, actionsIdxA0])
            const blockServing = list.itemAtIndex(blockIdxA0)
            verify(capturedBlocks.indexOf(blockServing) >= 0,
                "块回挂实例须来自捕获池件（复用确实发生）")
            // 块角色：按新行文本更新（不再有全文 Markdown 块表游标）
            verify(String(blockServing.blockText).indexOf("复用后追加的全新尾段") >= 0,
                "块文本须换为新行内容")
            verify(String(blockServing.blockHtml).indexOf("复用后追加的全新尾段") >= 0,
                "块 HTML 须换为新行内容")
            compare(String(view.rowsModel.get(idxA0).text), newText)
            // 动作锚点：stale-anchor 残形必被新行快照覆盖（onReused 供数）
            const actionsServing = list.itemAtIndex(actionsIdxA0)
            verify(capturedActions.indexOf(actionsServing) >= 0)
            const host2 = findChild(actionsServing, "assistantActionsHost")
            verify(host2 !== null && host2.item !== null)
            compare(String(host2.item.row.rowId), "rb1x")
            compare(String(host2.item.row.text), newText)
            // 思考展开态改由视口模型按行持有：toggle 驱动块插入/移除且落在
            // 该行 thinkingHead 角色上（D-102 语义在 §C 模型层继续成立）
            view.viewportModel.toggleThinking(idxA0)
            tryVerify(function() {
                const ti = view.blockIndexForRow(idxA0, true, 0)
                if (ti < 0) return false
                const it = list.itemAtIndex(ti)
                return it !== null && it !== undefined
                    && String(it.blockText).indexOf("新行思考正文") >= 0
            })
            const headIdx = view.itemIndexForRowEntry(idxA0, "thinkingHead")
            const headItem = list.itemAtIndex(headIdx)
            compare(headItem.thoughtsOpen, true)
            const tidx = view.blockIndexForRow(idxA0, true, 0)
            compare(tidx > headIdx, true)
            const bodyItem = list.itemAtIndex(tidx)
            verify(bodyItem !== null && bodyItem !== undefined)
            compare(String(headItem.headTitle), "新行思考")
            verify(String(bodyItem.blockText) !== String(headItem.headTitle),
                "思考正文首块不得重复 ThinkingHead 标题")
            verify(String(bodyItem.blockText).indexOf("新行思考正文") >= 0)
            _teardownView()
        }

        function test_tool_gate_reuse_resets_output_expansion() {
            // D-703 ListView 级回归：上一行输出泳道「展开全部」后池化复用，
            // 新行挂载不得继承展开态（ToolCard.resetForReuse 经 onReused 兜底，
            // open 翻转门控罩不住「两行都展开」的复用路径）
            _makeView()
            _seedReuseRows()
            const list = view.listView
            const idxTool = _indexOfRow("tool", "tw")
            verify(idxTool > 0)
            _instantiateAll(list)
            const toolItem = view.itemIndexForRow(idxTool)
            // 行内展开泳道挂载（open 存行模型；Loader active 门挂 AnsiOutput）
            const gate = list.itemAtIndex(toolItem)
            verify(gate !== null)
            view.rowsModel.setProperty(idxTool, "open", true)
            tryVerify(function() { return _deepFind(gate, "lineCache") !== null })
            _instantiateAll(list) // 展开泳道撑高后重收全行
            const ansi = _deepFind(gate, "lineCache")
            verify(ansi !== null)
            compare(ansi.expanded, false)
            ansi.expanded = true // 上一行「展开全部」自由态（泄漏形态）
            // 出池（qmltestrunner 注不了 C++ AnsiHighlighter，输出内容重着色
            // 不可断言——展开态复位与同件存活即本用例断言面）
            _poolRow(list, toolItem, gate)
            // 池化期间原位换行：输出全文替换 + 摘要改写
            view.rowsModel.setProperty(idxTool, "output", _longText("新输出", 6))
            view.rowsModel.setProperty(idxTool, "text", "bash 新命令")
            _reacquire(list, [toolItem])
            verify(list.itemAtIndex(toolItem) === gate, "工具行回挂须为池中同件")
            const ansi2 = _deepFind(gate, "lineCache")
            verify(ansi2 === ansi, "输出泳道件须跨复用存活（open 未翻转，Loader 不重造）")
            compare(ansi2.expanded, false, "展开态须随复用归零（D-703）")
            _teardownView()
        }

        function test_snapshot_hosts_reinject_after_reuse() {
            // D-101 ListView 级回归：user / userQuoted 挂载点的行快照在池化复用后
            // 必须按所服务行重投影（stale-anchor 残形不跨行泄漏）；assistant 池化
            // 复用由 test_assistant_gate_reuse_resets_card_blocks_and_anchor 覆盖。
            _makeView()
            _seedReuseRows()
            const list = view.listView
            const idxU2 = _indexOfRow("user", "u2")
            const idxUq2 = _indexOfRow("userQuoted", "uq2")
            verify(idxU2 === 3 && idxUq2 === 4)
            _instantiateAll(list)
            const users = []
            let uqGate = null
            for (let i = 3; i <= 4; i++) {
                const kind = String(view.rowsModel.get(i).kind)
                const g = list.itemAtIndex(i)
                verify(g !== null && g !== undefined)
                const hostName = kind === "user" ? "rowActionsHost" : "quotedActionsHost"
                const host = findChild(g, hostName)
                verify(host !== null && host.item !== null, kind + " 挂载点已实例化")
                compare(String(host.item.row.rowId), String(view.rowsModel.get(i).rowId),
                    kind + " onLoaded 注入 sanity（row " + i + "）")
                host.item.row = { rowId: "stale-anchor", kind: kind }
                if (kind === "user") users.push(g)
                else uqGate = g
            }
            _poolRow(list, 4, uqGate)
            view.rowsModel.setProperty(idxU2, "rowId", "u2x")
            view.rowsModel.setProperty(idxU2, "text", "第二问改")
            view.rowsModel.setProperty(idxUq2, "rowId", "uq2x")
            view.rowsModel.setProperty(idxUq2, "text", "引用问改")
            _reacquire(list, [idxU2, idxUq2])
            const g3 = list.itemAtIndex(idxU2)
            const g4 = list.itemAtIndex(idxUq2)
            verify(g4 === uqGate, "userQuoted 池件唯一，回挂须同件")
            const u3 = findChild(g3, "rowActionsHost")
            compare(String(u3.item.row.kind), "user")
            compare(String(u3.item.row.rowId), "u2x")
            compare(String(u3.item.row.text), "第二问改")
            const q4 = findChild(g4, "quotedActionsHost")
            compare(String(q4.item.row.kind), "userQuoted")
            compare(String(q4.item.row.rowId), "uq2x")
            compare(String(q4.item.row.text), "引用问改")
            _teardownView()
        }
    }

    // ---- 思考块生产路径：thinkingHead delegate（MouseArea + Accessible）开合，
    // 思考正文以 assistantBlock(blockIsThoughts) 经 StreamHostBlock 渲染。与
    // ReusePoolWiring 同理每用例自建视图：静态 tv 上 clearAll 后立即播种会拿到
    // 池化陈旧委托（visible/高度未随新模型重投影），断言面失真。
    Component {
        id: thinkingViewComp

        TranscriptView {
            width: 720
            height: 600
        }
    }

    TestCase {
        name: "ThinkingBlockWiring"
        when: windowShown

        property Item view: null

        function _assistantRow() {
            for (let i = 0; i < view.rowCount; i++) {
                const r = view.rowsModel.get(i)
                if (String(r.kind) === "assistant")
                    return i
            }
            return -1
        }

        function _seedThinking() {
            if (view !== null)
                view.destroy()
            const v = thinkingViewComp.createObject(root)
            verify(v !== null, "Component exists")
            v.follow = false
            v.listView.forceLayout()
            wait(100)
            view = v
            v.reduce({ type: "turn_start", id: "1", at: 1 })
            v.reduce({ type: "user", text: "问一下 <T> 泛型", at: 2 })
            v.reduce({ type: "message_start", at: 3 })
            v.reduce({ type: "reasoning_update", delta: "思考标题\n\n先看 <path> 的定义，再比较 1 < 2", at: 4 })
            v.reduce({ type: "message_update", delta: "回答正文", at: 5 })
            v.reduce({ type: "message_end", at: 6 })
            v.listView.forceLayout()
            const row = _assistantRow()
            verify(row >= 0)
            return row
        }

        function _teardown() {
            if (view === null)
                return
            view.clearAll()
            view.destroy()
            view = null
        }

        function cleanupTestCase() {
            _teardown()
        }

        function _head(rowIndex) {
            const idx = view.itemIndexForRowEntry(rowIndex, "thinkingHead")
            verify(idx >= 0)
            tryVerify(function() { return view.listView.itemAtIndex(idx) !== null })
            return view.listView.itemAtIndex(idx)
        }

        // 思考块视口项；折叠时（模型同步移除）返回 null。ListView 对 rowsInserted
        // 的重投影是异步的：插入前该索引位仍挂着助手正文块，须等到 blockIsThoughts
        // 命中的委托就位再取证
        function _thoughtsBlock(rowIndex) {
            const idx = view.blockIndexForRow(rowIndex, true, 0)
            if (idx < 0)
                return null
            let found = null
            tryVerify(function() {
                const it = view.listView.itemAtIndex(idx)
                if (it !== null && it !== undefined && it.blockIsThoughts === true) {
                    found = it
                    return true
                }
                return false
            })
            return found
        }

        function test_thinking_head_click_toggles_thoughts_blocks() {
            const row = _seedThinking()
            const head = _head(row)
            verify(head !== null, "Object exists")
            tryCompare(head, "visible", true)
            // 块 0 是标题，由 head 承载（PlainText 字面显示）
            compare(String(head.headTitle), "思考标题")
            compare(head.thoughtsOpen, false)
            compare(_thoughtsBlock(row), null)
            mouseClick(head, head.width / 2, head.height / 2)
            tryCompare(head, "thoughtsOpen", true)
            const body = _thoughtsBlock(row)
            verify(body !== null && body !== undefined)
            compare(body.blockIsThoughts, true)
            compare(view.blockIndexForRow(row, true, 0) > view.itemIndexForRowEntry(row, "thinkingHead"), true)
            // 再点收起：思考块视口项移除，助手正文块不动
            mouseClick(head, head.width / 2, head.height / 2)
            tryCompare(head, "thoughtsOpen", false)
            compare(_thoughtsBlock(row), null)
            verify(view.blockIndexForRow(row, false, 0) >= 0)
            _teardown()
        }

        function test_thinking_head_accessible_press_toggles() {
            const row = _seedThinking()
            const head = _head(row)
            verify(head !== null, "Object exists")
            compare(head.Accessible.role, Accessible.Button)
            verify(String(head.Accessible.name).indexOf("思考：") === 0)
            compare(head.Accessible.expanded, false)
            head.Accessible.pressAction()
            tryCompare(head, "thoughtsOpen", true)
            compare(head.Accessible.expanded, true)
            verify(_thoughtsBlock(row) !== null)
            head.Accessible.pressAction()
            tryCompare(head, "thoughtsOpen", false)
            compare(head.Accessible.expanded, false)
            compare(_thoughtsBlock(row), null)
            _teardown()
        }

        function test_thinking_head_hover_press_feedback() {
            _seedThinking()
            const head = _head(_assistantRow())
            verify(head !== null, "Object exists")
            const headRow = root.findAll(head, function(o) { return o instanceof Row })[0]
            const ma = root.findAll(head, function(o) { return o instanceof MouseArea })[0]
            const title = root.findAll(head, function(o) {
                return o instanceof Text && o.textFormat === Text.PlainText
            })[0]
            verify(headRow !== null && headRow !== undefined)
            verify(ma !== null && ma !== undefined)
            verify(title !== null && title !== undefined)
            compare(headRow.opacity, 1)
            compare(title.color, Theme.mutedForeground)
            mouseMove(ma, ma.width / 2, ma.height / 2)
            tryCompare(title, "color", Theme.foreground)
            mousePress(ma, ma.width / 2, ma.height / 2)
            tryCompare(headRow, "opacity", 0.7)
            mouseRelease(ma, ma.width / 2, ma.height / 2)
            tryCompare(headRow, "opacity", 1)
            mouseMove(ma, -10, -10)
            tryCompare(title, "color", Theme.mutedForeground)
            _teardown()
        }

        function test_thoughts_body_renders_raw_html_literally() {
            const row = _seedThinking()
            const head = _head(row)
            head.Accessible.pressAction()
            tryCompare(head, "thoughtsOpen", true)
            const body = _thoughtsBlock(row)
            verify(body !== null && body !== undefined)
            compare(body.blockIsThoughts, true)
            const rich = root.findAll(body, function(o) {
                return o instanceof Text && o.textFormat === Text.RichText
            })
            verify(rich.length >= 1)
            const html = rich.map(function(o) { return String(o.text) }).join("\n")
            verify(html.indexOf("&lt;path&gt;") >= 0)
            verify(html.indexOf("<path>") < 0)
            verify(html.indexOf("1 &lt; 2") >= 0)
            // 思考正文走次级墨色（与助手正文 foreground 区分）
            compare(rich[0].color, Theme.mutedForeground)
            _teardown()
        }
    }
}
