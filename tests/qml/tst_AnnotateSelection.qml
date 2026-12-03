// P2 收尾 F：注释交互式拖选 QtQuick.Test 用例（qmltestrunner，QML 事件注入级
// 证据——mousePress/mouseMove/mouseRelease/mouseDrag 走真实事件投递管线，
// 非 OS 级真鼠标，如实披露）。生产组件面：MarkdownBlocks（mdEditComp 块面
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
        rows.append({ rowId: "r1", text: "首段：跨块拖选由 SelectionController 协调多个只读 TextEdit 的 select(start,end) 完成。" })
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

            // 角色门：MarkdownBlocks 是 Bound 组件，作 delegate 根不参与隐式
            // 注入——外置 Item 门接角色，显式传给它（与生产 assistantGate 同款）
            delegate: Item {
                id: rowGate

                required property string rowId
                required property string text

                width: ListView.view ? ListView.view.width : 0
                height: mdb.implicitHeight

                MarkdownBlocks {
                    id: mdb

                    width: parent.width
                    rowId: rowGate.rowId
                    text: rowGate.text
                    selectionController: selector
                }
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
            // 每用例复位：清选区与 chips、恢复链接捕获
            selector.clearSelection()
            composer.clearQuotes()
            root.openedLinks = []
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
            compare(selector.current.anchors[0].blockId, "r1:0")
            compare(selector.current.anchors[1].blockId, "r2:0")
            verify(String(selector.current.text).indexOf("\n") > 0)

            // 菜单点击 → 「引用并批注」 → 引用入 chips（文本+锚点固化）
            mouseClick(menu, menu.width / 2, menu.height / 2, Qt.LeftButton)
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
            b.te.linkOpener = function(link) {
                const next = root.openedLinks.slice()
                next.push(link)
                root.openedLinks = next
            }
            const display = b.te.getText(0, b.te.length)
            const idx = display.indexOf("Qt 官网")
            verify(idx >= 0)
            const r = b.te.positionToRectangle(idx + 1)
            mouseClick(b.te, r.x + r.width / 2, r.y + r.height / 2, Qt.LeftButton)
            tryVerify(function() { return root.openedLinks.length === 1 })
            compare(root.openedLinks[0], "https://example.org/qt")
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
    }
}
