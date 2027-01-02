// P2 收尾 F：注释交互式拖选 QtQuick.Test 用例（qmltestrunner，QML 事件注入级
// 证据——mousePress/mouseMove/mouseRelease/mouseDrag 走真实事件投递管线，
// 非 OS 级真鼠标，如实披露）。生产组件面：StreamHostMarkdown（StreamSelectableTextEdit 块面
// MouseArea）× SelectionController × SelectionMenu × QuoteComposer 全经
// Steer 模块直用生产版。
//
// 覆盖：
//   1. mouseDrag 跨块拖选 → 菜单出现 → 点击菜单 → 引用入 chips（全链）
//   2. 跨块拖选中途快照（越块吸附高亮）+ 释放菜单落盘截图
//   3. 无拖拽点击链接：链接激活保留、不产生选区、菜单不出现
//   4. 无拖拽点击纯文本：不产生选区（拖拽阈值语义）
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer
import StreamDown
import SteerTest

Item {
    id: root

    width: 720
    height: 640

    readonly property string shotDir: "build/shots/finish/"
    property int pendingShots: 0
    // 链接激活捕获（生产 mdEdit 的 linkOpener 可替换点，避免测试真开浏览器）
    property var openedLinks: []

    ListModel { id: rows }

    Component.onCompleted: {
        rows.append({ rowId: "r1", text: "首段：跨块拖选由 SelectionController 协调多个只读 TextEdit 的 select(start,end) 完成。 这里是特意补充的很长一段中文文本，用来在测试视口宽度内折行成多行，验证逐行下划线几何与锚点文本校验是否正确工作。" })
        rows.append({ rowId: "r2", text: "次段：按下像素命中起选，越块按几何纵向距离吸附最近文本块续选，释放菜单贴并集锚点。" })
        rows.append({ rowId: "r3", text: "链接段：参考 [Qt 官网](https://example.org/qt) 的行为，无拖拽点击保留链接激活语义。" })
    }

    SelectionController {
        id: selector
        listView: prodList
        coordinateRoot: root
    }

    Item {
        id: stage

        anchors.fill: parent

        ListView {
            id: prodList

            anchors.fill: parent
            anchors.leftMargin: 12
            anchors.rightMargin: 12
            anchors.topMargin: 8
            clip: true
            spacing: 14
            model: rows

            // 角色门：StreamHostMarkdown 绑定角色文档，外置 Item 门接角色
            // 注入——外置 Item 门接角色，显式传给它（与生产 assistantGate 同款）
            delegate: Item {
                id: rowGate

                required property string rowId
                required property string text

                width: ListView.view ? ListView.view.width : 0
                height: mdb.implicitHeight

                StreamDocument {
                    id: rowDoc
                    breaks: true
                }

                StreamHostMarkdown {
                    id: mdb
                    width: parent.width
                    rowId: rowGate.rowId
                    selectionController: selector
                    document: rowDoc
                }

                Component.onCompleted: rowDoc.setMarkdown(rowGate.text)
            }
        }
    }

    // 选区浮动动作菜单：贴选区包围盒（coordinateRoot = root，菜单 parent 同根）
    SelectionMenu {
        id: menu

        parent: root
        info: selector.current
        visible: selector.current !== null && !selector.dragging
        x: visible && info !== null
            ? Math.max(8, Math.min(root.width - width - 8, info.rect.x + info.rect.width / 2 - width / 2))
            : 0
        y: {
            if (!visible || info === null)
                return 0
            const r = info.rect
            return r.y - height - 8 >= 8
                ? r.y - height - 8
                : Math.min(root.height - height - 8, r.y + r.height + 8)
        }
        onCommentRequested: {
            if (selector.current !== null)
                composer.addQuote(selector.current)
        }
        // 拷贝与 TranscriptView 同路：直调控制器 copyCurrent 写剪贴板
        onCopyRequested: selector.copyCurrent()
    }

    QuoteComposer {
        id: composer

        x: 12
        y: root.height - height - 12
        width: root.width - 24
    }

    TestCase {
        id: testCase

        when: windowShown
        name: "AnnotateSelection"

        function init() {
            // 每用例复位：清选区与 chips、恢复链接捕获、菜单动作复原
            selector.clearSelection()
            composer.clearQuotes()
            root.openedLinks = []
            menu.commentEnabled = true
        }

        function blockMeta(blockId) {
            selector.refreshBlocks()
            for (let i = 0; i < selector.blocks.length; i++) {
                if (selector.blocks[i].blockId === blockId)
                    return selector.blocks[i]
            }
            return null
        }

        function pointInRoot(blockId, dx, dy) {
            const b = blockMeta(blockId)
            if (b === null)
                return Qt.point(0, 0)
            const p = b.te.mapToItem(root, dx, dy)
            return Qt.point(p.x, p.y)
        }

        function takeShot(name) {
            root.pendingShots++
            root.grabToImage(function(result) {
                root.pendingShots--
                console.log("SHOT", name, "saved:", result.saveToFile(root.shotDir + name))
            })
        }

        function test_multiline_mark_geometry_and_text_validation() {
            tryCompare(selector, "registeredCount", 3)
            const b = blockMeta("r1:0")
            const endPos = b.te.length
            verify(selector.beginAtMeta("r1", "r1:0", 0), "beginAtMeta r1")
            verify(selector.updateAtMeta("r1", "r1:0", endPos), "updateAtMeta to end")
            selector.finishDrag()
            verify(selector.current !== null, "选区提交")
            const spans = JSON.stringify(selector.current.anchors)
            const geom = selector.markGeometry(spans, 0)
            let lines = 0
            for (let i = 0; i < geom.length; i++)
                if (geom[i].kind === "line") lines++
            verify(lines > 1, "折行段落应产生多条 line rect，实际 " + lines)
            compare(selector.markGeometry(spans, 7).length, geom.length, "revision 仅作绑定依赖")
            const bad = []
            for (let i = 0; i < selector.current.anchors.length; i++) {
                const a = selector.current.anchors[i]
                bad.push({ rowId: a.rowId, blockId: a.blockId, start: a.start,
                    end: a.end, text: "被替换的文本" })
            }
            compare(selector.markGeometry(JSON.stringify(bad), 0).length, 0,
                "原文变更后锚点失配应隐藏标记")
            selector.clearSelection()
        }

        function test_menu_warning_text_accessibility() {
            menu.warningText = "选区过长：单条不超过 8000 字符"
            compare(menu.accessibleName, "选区过长 / 拷贝")
            menu.warningText = ""
            compare(menu.accessibleName, "批注 / 拷贝")
        }

        function test_crossBlockDragMenuChips() {
            // 全链：mouseDrag 跨块拖选 → 菜单出现 → 点击菜单 → 引用入 chips
            tryCompare(selector, "registeredCount", 3)
            const p0 = pointInRoot("r1:0", 15, 6)
            const p1 = pointInRoot("r2:0", 15, 6)
            mouseDrag(root, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            tryCompare(menu, "visible", true)
            verify(selector.current !== null, "Object exists")
            compare(selector.current.blockCount, 2)
            // 并集锚点：起拖块 r1:0 → 释放块 r2:0，两段文本非空、\n 拼接
            compare(selector.current.anchors.length, 2)
            compare(selector.current.sameOwner, false, "跨消息行：仅拷贝门禁")
            compare(selector.current.anchors[0].blockId, "r1:0")
            compare(selector.current.anchors[1].blockId, "r2:0")
            verify(String(selector.current.text).indexOf("\n") > 0)

            // 菜单点击 → 「引用并批注」钮（objectName 探针）→ 引用入 chips
            // （文本+锚点固化）
            const commentBtn = findChild(menu, "selectionMenuComment")
            verify(commentBtn !== null, "批注钮在场")
            mouseClick(commentBtn, commentBtn.width / 2, commentBtn.height / 2, Qt.LeftButton)
            tryCompare(composer, "count", 1)
            const q = composer.quotes[0]
            compare(q.text, selector.current.text)
            compare(q.source.rowId, "r1")
            compare(q.source.blockId, "r1:0")
            compare(q.anchors.length, 2)
            compare(q.anchors[1].blockId, "r2:0")
        }

        function test_midDragSnapAndShots() {
            // 跨块拖选中途：拖进两块间缝隙（Flickable 未夺 grab，dragging 存续）
            // → 拖进次块（吸附命中 r2）→ 高亮快照；释放 → 菜单出现 → 菜单快照
            tryCompare(selector, "registeredCount", 3)
            const b1 = blockMeta("r1:0")
            const b2 = blockMeta("r2:0")
            const p0 = pointInRoot("r1:0", 15, 6)
            const p1 = pointInRoot("r2:0", 30, 6)
            // 缝隙点：content 坐标按两块 bottom/top 中点计算，再映射回 root
            const gapPt = prodList.contentItem.mapToItem(root, b1.left + 15, (b1.bottom + b2.top) / 2)

            mousePress(root, p0.x, p0.y, Qt.LeftButton)
            mouseMove(root, gapPt.x, gapPt.y, 20)
            tryVerify(function() { return selector.dragging })
            mouseMove(root, p1.x, p1.y, 20)
            // 越块吸附：拖点已进次块，dragCurrent 吸附命中 r2，并集高亮两块
            tryVerify(function() {
                return selector.dragCurrent !== null
                    && selector.dragCurrent.block.blockId === "r2:0"
            })
            takeShot("annotate-drag-cross-block-highlight.png")
            // 等中途快照落盘（grabToImage 异步），再释放——否则回调落在
            // release 之后，两张截图会同帧
            tryVerify(function() { return root.pendingShots === 0 })

            mouseRelease(root, p1.x, p1.y, Qt.LeftButton)
            tryCompare(menu, "visible", true)
            takeShot("annotate-drag-cross-block-menu.png")
            tryVerify(function() { return root.pendingShots === 0 })
            compare(selector.current.blockCount, 2)
        }

        function test_linkClickWithoutDragKeepsLinkActivation() {
            // 无拖拽点击链接：链接激活保留（linkOpener 捕获），不产生选区、
            // 菜单不出现；TextEdit 内置 linkActivated 通路不受拖选 MouseArea 影响
            tryCompare(selector, "registeredCount", 3)
            const b = blockMeta("r3:0")
            verify(b !== null, "Object exists")
            b.te.handleLinksExternally = false
            b.te.lastActivatedLink = ""
            const display = b.te.getText(0, b.te.length)
            const idx = display.indexOf("Qt 官网")
            verify(idx >= 0)
            const r = b.te.positionToRectangle(idx + 2)
            mouseClick(b.te, r.x, r.y + r.height / 2, Qt.LeftButton)
            tryVerify(function() { return b.te.lastActivatedLink === "https://example.org/qt" })
            verify(selector.current === null)
            verify(!menu.visible)
        }

        function test_plainClickDoesNotSelect() {
            // 无拖拽点击纯文本：不进提交（拖拽阈值语义），菜单不出现
            tryCompare(selector, "registeredCount", 3)
            const p0 = pointInRoot("r1:0", 15, 6)
            mouseClick(root, p0.x, p0.y, Qt.LeftButton)
            verify(selector.current === null)
            verify(!selector.dragging)
            verify(!menu.visible)
            compare(composer.count, 0)
        }

        function test_menu_copy_button_writes_clipboard() {
            // Piano 二期 #7：菜单两动作并排，[拷贝] 点击直写系统剪贴板
            // （text/plain = 选区拼接；纯段落选区无 markdown 面）
            tryCompare(selector, "registeredCount", 3)
            const copyBtn = findChild(menu, "selectionMenuCopy")
            const commentBtn = findChild(menu, "selectionMenuComment")
            verify(copyBtn !== null && commentBtn !== null, "菜单两钮在场")
            const p0 = pointInRoot("r1:0", 15, 6)
            const p1 = pointInRoot("r2:0", 15, 6)
            mouseDrag(root, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            tryCompare(menu, "visible", true)
            ClipboardFixture.clear()
            mouseClick(copyBtn, copyBtn.width / 2, copyBtn.height / 2, Qt.LeftButton)
            compare(ClipboardFixture.text(), selector.current.text, "菜单拷贝写剪贴板")
            compare(ClipboardFixture.markdown(), "", "纯段落选区无 markdown 面")
            verify(menu.visible, "拷贝不清选区（菜单仍在）")
        }

        function test_comment_disabled_leaves_copy_only() {
            // 只读页签形态：commentEnabled=false → 「引用并批注」与其后分隔线整组
            // 不出场，菜单只剩拷贝且拷贝照常；切回 true 复原
            tryCompare(selector, "registeredCount", 3)
            const p0 = pointInRoot("r1:0", 15, 6)
            const p1 = pointInRoot("r2:0", 15, 6)
            mouseDrag(root, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            tryCompare(menu, "visible", true)
            const copyBtn = findChild(menu, "selectionMenuCopy")
            const commentBtn = findChild(menu, "selectionMenuComment")
            verify(copyBtn !== null && commentBtn !== null, "菜单两钮对象都在场（显隐由 commentEnabled 决定）")
            compare(commentBtn.visible, true, "缺省两钮在场")
            menu.commentEnabled = false
            compare(commentBtn.visible, false, "批注钮不出场")
            compare(copyBtn.visible, true, "拷贝在场")
            compare(menu.accessibleName, "拷贝", "无障碍名只剩拷贝")
            ClipboardFixture.clear()
            mouseClick(copyBtn, copyBtn.width / 2, copyBtn.height / 2, Qt.LeftButton)
            compare(ClipboardFixture.text(), selector.current.text, "只剩拷贝也照常写剪贴板")
            compare(composer.count, 0, "没有批注入口，chips 不进")
            menu.commentEnabled = true
            compare(commentBtn.visible, true, "切回即复原")
            compare(menu.accessibleName, "批注 / 拷贝")
        }

        function test_copy_shortcut_contract_parked() {
            // ⌘C 快捷键属 TranscriptView 装配面（transcriptCopyShortcut），
            // 键盘路径回归在 tst_TranscriptView；此处锁定菜单拷贝与控制器
            // 返回值契约（无 markdown 面的纯段落选区）
            tryCompare(selector, "registeredCount", 3)
            const p0 = pointInRoot("r1:0", 15, 6)
            const p1 = pointInRoot("r2:0", 30, 6)
            mouseDrag(root, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            tryCompare(menu, "visible", true)
            const out = selector.copyCurrent()
            compare(out.text, selector.current.text, "copyCurrent 返回拼接面")
            compare(out.hasMarkdown, false, "纯段落无 markdown 面")
        }
    }

    // ---- 批注作用域 chips：铅笔编辑 + 叉号移除 + 撤销 + markItems + 发送转灰 ----
    SignalSpy { id: editSpy; target: composer; signalName: "editRequested" }
    SignalSpy { id: undoSpy; target: composer; signalName: "undoStateChanged" }

    TestCase {
        id: quoteCase

        when: windowShown
        name: "QuoteComposerChip"

        function init() {
            selector.clearSelection()
            composer.clearQuotes()
            composer.sentRows = []
            composer.queued = []
            editSpy.clear()
            undoSpy.clear()
        }

        function addQuote(text, comment, row) {
            const info = {
                text: text,
                anchors: [{ rowId: row || "r1", blockId: (row || "r1") + ":0", start: 0, end: 2 }]
            }
            return composer.addQuoteWithComment(info, comment)
        }

        function test_add_renders_chip_with_pencil_and_remove() {
            const res = addQuote("甲段引用文本", "批注甲")
            verify(res.ok)
            compare(composer.count, 1)
            // chips 区是 clip 的 Flickable，高度绑定 chipsColumn.implicitHeight——chip 首次
            // 实例化后要到一次 polish 才非零。wait(0) 只跑一圈事件循环，赌不上帧请求时
            // 铅笔整个落在裁剪区外，注入点击被投递层裁掉（ubuntu 首跑即红）。等一帧渲染
            // 落定（polish 在同帧渲染之前）；waitForPolish(composer) 对子树不生效，等不到。
            verify(waitForRendering(composer), "chips 布局随帧落定")
            const chip = findChild(composer, "quoteChip_0")
            const edit = findChild(composer, "quoteChipEdit_0")
            const remove = findChild(composer, "quoteChipRemove_0")
            verify(chip !== null && edit !== null && remove !== null, "chip + 铅笔 + 叉号在场")
            const header = findChild(composer, "quoteChipHeader")
            verify(header.visible && header.text.indexOf("1 条批注") >= 0, "头行点名随下一条消息发送")
            compare(composer.markItems.length, 1)
            compare(composer.markItems[0].variant, "comment")
            compare(composer.markItems[0].number, 1)
            mouseClick(edit, edit.width / 2, edit.height / 2)
            tryCompare(editSpy, "count", 1)
            compare(editSpy.signalArguments[0][0], res.id)
            composer.updateComment(res.id, "")
            compare(composer.markItems[0].variant, "quote")
            const updated = findChild(composer, "quoteChip_0")
            compare(updated.hasComment, false, "清空评论回到纯引用")
        }

        function test_remove_undo_restores_position() {
            const a = addQuote("甲段引用文本", "批注甲", "r1")
            const b = addQuote("乙段引用文本", "批注乙", "r2")
            verify(a.ok && b.ok)
            compare(composer.count, 2)
            composer.removeById(a.id)
            compare(composer.count, 1)
            verify(composer.undoAvailable, "移除后进入撤销窗")
            verify(undoSpy.count >= 1)
            composer.undoRemove()
            compare(composer.count, 2)
            compare(composer.quotes[0].text, "甲段引用文本")
            compare(composer.quotes[0].comment, "批注甲")
            compare(composer.quotes[1].text, "乙段引用文本")
            verify(!composer.undoAvailable, "撤销后窗关闭")
        }

        function test_duplicate_same_segment_updates_comment() {
            const a = addQuote("同一段", "旧评", "r1")
            const b = addQuote("同一段", "新评", "r1")
            verify(a.ok && b.ok && b.duplicate)
            compare(composer.count, 1)
            compare(composer.quotes[0].comment, "新评")
        }

        function test_markSent_moves_live_to_gray_sent() {
            const a = addQuote("甲段引用文本", "批注甲", "r1")
            const b = addQuote("乙段引用文本", "", "r2")
            verify(a.ok && b.ok)
            composer.markSent()
            compare(composer.count, 0)
            compare(composer.sentRows.length, 2)
            compare(composer.markItems.length, 2)
            compare(composer.markItems[0].sent, true)
            compare(composer.markItems[0].variant, "sent-comment")
            compare(composer.markItems[1].variant, "sent-quote")
            const c = addQuote("甲段引用文本", "再批", "r1")
            verify(c.ok)
            compare(composer.markItems.length, 2, "现批注覆盖同段已发送标记")
            compare(composer.markItems[1].sent, false)
            compare(composer.markItems[1].variant, "comment")
        }

        function test_freeze_restore_drop_queued() {
            const a = addQuote("甲段引用文本", "批注甲", "r1")
            verify(a.ok)
            composer.freezeQueued("正文", "> 甲段引用文本\n>\n> 批注：批注甲\n\n正文")
            compare(composer.count, 0)
            compare(composer.queued.length, 1)
            const restored = composer.restoreQueued("", "> 甲段引用文本\n>\n> 批注：批注甲\n\n正文")
            verify(restored !== null, "取回编辑恢复冻结批注")
            compare(restored.bodyText, "正文")
            compare(composer.count, 1)
            compare(composer.quotes[0].comment, "批注甲")
            compare(composer.queued.length, 0)
            composer.freezeQueued("再改", "> 甲段引用文本\n\n再改")
            composer.dropQueued("", "> 甲段引用文本\n\n再改")
            compare(composer.queued.length, 0)
            compare(composer.count, 0)
            compare(composer.sentRows.length, 0)
        }

        function test_bind_accepted_submission() {
            const a = addQuote("接受段", "评", "r1")
            verify(a.ok)
            composer.freezeQueued("正文", "> 接受段\n\n正文")
            compare(composer.queued[0].submissionId, "")
            composer.bindQueuedSubmission("> 接受段\n\n正文", "42", "steer")
            compare(composer.queued[0].submissionId, "42")
            compare(composer.queued[0].accepted, true)
            compare(composer.queued[0].seenInInbox, false)
            composer.recoverUnboundQueued()
            compare(composer.count, 0, "已受理的暂存不按未绑定回滚")
            composer.queued = []
        }

        function test_recover_unbound_queued() {
            const a = addQuote("恢复段引用", "恢复评", "r1")
            verify(a.ok)
            composer.freezeQueued("原文", "> 恢复段引用\n>\n> 批注：恢复评\n\n原文")
            compare(composer.count, 0)
            compare(composer.queued.length, 1)
            composer.recoverUnboundQueued()
            compare(composer.queued.length, 0)
            compare(composer.count, 1)
            compare(composer.quotes[0].comment, "恢复评")
        }

        function test_failed_add_does_not_consume_id() {
            const first = addQuote("第一段", "", "r1")
            verify(first.ok)
            const nextNumber = Number(String(first.id).slice(1)) + 1
            composer.clearQuotes()
            const bad = composer.addQuoteWithComment({ text: "长".repeat(8001), anchors: [] }, "")
            verify(!bad.ok)
            const second = addQuote("第二段", "", "r2")
            verify(second.ok)
            compare(second.id, "q" + nextNumber)
        }
    }

    // ---- I-304：块面注销同步修剪派生引用（销毁后枚举不触碰死 te）----
    SelectionController {
        id: dynCtl
        listView: prodList
        coordinateRoot: root
    }

    TestCase {
        id: lifecycleCase

        when: windowShown
        name: "BlockRegistrationLifecycle"

        function test_destroy_unregisters_and_prunes_refs() {
            const m = mdbDyn.createObject(stage, {
                rowId: "dyn-row",
                text: "动态块：注销即修剪登记表与派生引用。",
                selectionController: dynCtl
            })
            verify(m !== null)
            tryVerify(function() { return dynCtl.registeredCount > 0 })
            const before = dynCtl.registeredCount
            m.destroy()
            wait(20)
            compare(dynCtl.registeredCount, before - 1, "销毁即注销")
            // 注销已同步修剪 blocks 缓存：重枚举不残留死 te、不抛错
            const found = dynCtl.refreshBlocks()
            for (let i = 0; i < found.length; i++) {
                verify(found[i].rowId !== "dyn-row", "派生引用已修剪")
            }
        }
    }

    Component {
        id: mdbDyn

        Item {
            id: dynRoot

            property string rowId: ""
            property string text: ""
            property QtObject selectionController: null

            width: 400
            height: mdb.implicitHeight

            StreamDocument {
                id: dynDoc
                breaks: true
            }

            StreamHostMarkdown {
                id: mdb
                width: parent.width
                rowId: dynRoot.rowId
                selectionController: dynRoot.selectionController
                document: dynDoc
            }

            Component.onCompleted: dynDoc.setMarkdown(dynRoot.text)
        }
    }
}
