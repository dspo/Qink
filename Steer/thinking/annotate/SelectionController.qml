pragma ComponentBehavior: Bound
import QtQuick

// 跨 delegate 选区控制器（P2 注释链路生产版）。
//
// 消费面（跨泳道契约，两种块形状合流）：MarkdownBlocks 在 selectionController
// 非 null 时把 md 块切成只读 TextEdit，创建即调 registerBlock 登记契约三元组
// {rowId, blockId, textEdit}（生产路径）；bench fixture 块以 `selectableBlock:
// true` 标记 + 同款元数据挂在块上（遍历路径）。QML Text 无选区 API——Qt 6.12
// 实测，跨块真选区只能由多个 TextEdit 的 select(start,end) 协调而成。
//
// 契约细节：
//   - 块枚举走 ListView.contentItem 遍历（复用池/delegate 容器不设限），
//     每次拖拽起点重新收集——流式重排/复用回收不残留旧几何；
//   - 菜单锚点 = 各块 positionToRectangle 矩形的并集（单块取首/中/尾三点），
//     坐标系是 coordinateRoot（ThinkingSheet 注入为转录根）；
//   - getText 拼接清洗 Qt 私有区字符（表格块内 \uFDD0 类分隔符、U+FFFC 对象
//     替换符），引用文本不携带引擎内部标记；
//   - 锚点固化 {rowId, blockId, start, end}（跨块引用保留全部锚点，
//     source 取首块兼容单块 schema），文本随选区即时冻结——流式追加不回写。
QtObject {
    id: root

    property var listView: null
    // 菜单/浮层所在坐标根；info.rect 以它的局部坐标给出
    property Item coordinateRoot: null

    property bool dragging: false
    property var blocks: []
    property var dragStart: null
    property var dragCurrent: null
    property var selectedItems: []
    // 最近一次完成（鼠标松开）的选区快照：{ text, anchors, rect, blockCount }
    property var current: null
    // 生产块面登记数（bench/验收轮询：注释模式块注册完成后再驱动选区步骤）
    readonly property int registeredCount: _registered.length

    // 生产块面登记表：MarkdownBlocks 注释模式 TextEdit 创建即注册、销毁即撤销。
    // fixture 块面走 selectableBlock 遍历，两种形状在 refreshBlocks 合流。
    // （ORD-1：声明置于信号段之前）
    property var _registered: []

    signal selectionUpdated()
    signal selectionCommitted(var info)
    signal selectionCanceled()

    // 生产块面注册（契约可选方法——MarkdownBlocks 以 typeof 守卫调用）：
    // 登记契约三元组 {rowId, blockId, textEdit}。var 数组必须重赋值触发
    // 变更信号（原地 push/splice 不通知，registeredCount 绑定不重估）。
    function registerBlock(meta) {
        if (!meta || !meta.textEdit)
            return
        for (let i = 0; i < _registered.length; i++) {
            if (_registered[i].textEdit === meta.textEdit)
                return
        }
        const next = _registered.slice()
        next.push(meta)
        _registered = next
    }

    // te 存活守卫（评审 I-304）：块 delegate 销毁后其 JS 包装不可再触碰
    //（属性访问抛 TypeError）——枚举/染色前先探活
    function teAlive(te) {
        try {
            return te !== null && te !== undefined && te.length >= 0
        } catch (e) {
            return false
        }
    }

    function unregisterBlock(meta) {
        for (let i = _registered.length - 1; i >= 0; i--) {
            if (_registered[i].textEdit === meta.textEdit) {
                const next = _registered.slice()
                next.splice(i, 1)
                _registered = next
                _pruneRefs(meta.textEdit)
                return
            }
        }
    }

    // 同步修剪派生引用（评审 I-304）：blocks 缓存、选中面、拖拽起止里指向
    // 被注销 te 的条目随登记一并摘除——后续枚举/清选不再触碰销毁对象
    function _pruneRefs(te) {
        let kept = []
        for (let i = 0; i < blocks.length; i++) {
            if (blocks[i].te !== te)
                kept.push(blocks[i])
        }
        if (kept.length !== blocks.length)
            blocks = kept
        kept = []
        for (let i = 0; i < selectedItems.length; i++) {
            if (selectedItems[i] !== te)
                kept.push(selectedItems[i])
        }
        if (kept.length !== selectedItems.length)
            selectedItems = kept
        if (dragStart !== null && dragStart !== undefined
                && dragStart.block !== undefined && dragStart.block.te === te)
            dragStart = null
        if (dragCurrent !== null && dragCurrent !== undefined
                && dragCurrent.block !== undefined && dragCurrent.block.te === te)
            dragCurrent = null
    }

    // Qt 私有区清洗：\uFDD0–\uFDEF（块分隔等内部标记）+ 对象替换/非字符
    function cleanText(s) {
        return String(s).replace(/[\uFDD0-\uFDEF\uFFFC\uFFFE\uFFFF]/g, "")
    }

    // ---- 选区块枚举：遍历 ListView.contentItem 下已实例化的 delegate ----

    function collect(node, out) {
        const kids = node.children
        for (let i = 0; i < kids.length; i++) {
            const child = kids[i]
            if (!child)
                continue
            if (child.selectableBlock === true && child.visible)
                out.push(child)
            collect(child, out)
        }
    }

    function refreshBlocks() {
        if (!listView || !listView.contentItem) {
            blocks = []
            return blocks
        }
        const content = listView.contentItem
        const found = []
        collect(content, found)
        // 生产块面：登记表并入（复用池回收的块不可见，过滤掉；先探活再读
        // visible——注销面虽同步修剪，仍守一层，评审 I-304）
        for (let i = 0; i < _registered.length; i++) {
            const reg = _registered[i]
            if (reg.textEdit && teAlive(reg.textEdit) && reg.textEdit.visible)
                found.push(reg)
        }
        const out = []
        for (let i = 0; i < found.length; i++) {
            const entry = found[i]
            // 形状合流：遍历块自身即 TextEdit（fixture）；登记三元组的
            // textEdit 是几何与文本面（生产）
            const item = entry.textEdit !== undefined && entry.textEdit !== null
                ? entry.textEdit : entry
            const te = item
            if (!te || te.length <= 0)
                continue
            const p = item.mapToItem(content, 0, 0)
            out.push({
                item: item,
                te: te,
                rowId: String(entry.rowId === undefined ? "" : entry.rowId),
                blockId: entry.blockId !== undefined ? String(entry.blockId) : "",
                top: p.y,
                left: p.x,
                bottom: p.y + item.height,
                right: p.x + item.width
            })
        }
        out.sort(function(a, b) {
            if (Math.abs(a.top - b.top) > 0.5)
                return a.top - b.top
            return a.left - b.left
        })
        blocks = out
        return out
    }

    function findMeta(rowId, blockId) {
        const wantedRow = String(rowId)
        const wantedBlock = String(blockId)
        for (let i = 0; i < blocks.length; i++) {
            if (blocks[i].rowId === wantedRow && blocks[i].blockId === wantedBlock)
                return blocks[i]
        }
        return null
    }

    // ---- 命中与字符位置 ----

    function clampPos(b, pos) {
        return Math.max(0, Math.min(b.te.length, Math.round(pos)))
    }

    function charAt(b, pt) {
        if (!b)
            return 0
        const te = b.te
        if (pt.y <= b.top)
            return 0
        if (pt.y >= b.bottom)
            return te.length
        const x = Math.max(0, Math.min(Math.max(0, te.width - 1), pt.x - b.left))
        const y = Math.max(0, Math.min(Math.max(0, te.height - 1), pt.y - b.top))
        return clampPos(b, te.positionAt(x, y))
    }

    function blockAt(pt) {
        let best = null
        for (let i = 0; i < blocks.length; i++) {
            const b = blocks[i]
            if (pt.x >= b.left - 2 && pt.x <= b.right + 2 && pt.y >= b.top && pt.y <= b.bottom) {
                if (!best || (b.bottom - b.top) < (best.bottom - best.top))
                    best = b
            }
        }
        return best
    }

    // 拖过不可选块（代码卡/mermaid 卡）时，按纵向距离吸附最近的文本块
    function nearestBlock(pt) {
        let best = null
        let bestDistance = Number.MAX_VALUE
        for (let i = 0; i < blocks.length; i++) {
            const b = blocks[i]
            let d
            if (pt.y < b.top)
                d = b.top - pt.y
            else if (pt.y > b.bottom)
                d = pt.y - b.bottom
            else
                d = 0
            if (pt.x < b.left)
                d += (b.left - pt.x) * 0.05
            else if (pt.x > b.right)
                d += (pt.x - b.right) * 0.05
            if (d < bestDistance) {
                bestDistance = d
                best = b
            }
        }
        return best
    }

    // ---- 选区计算 ----

    function selectionParts() {
        if (!dragStart || !dragCurrent)
            return []
        let i0 = blocks.indexOf(dragStart.block)
        let i1 = blocks.indexOf(dragCurrent.block)
        if (i0 < 0 || i1 < 0)
            return []
        let p0 = dragStart.pos
        let p1 = dragCurrent.pos
        if (i0 > i1 || (i0 === i1 && p0 > p1)) {
            const ti = i0
            i0 = i1
            i1 = ti
            const tp = p0
            p0 = p1
            p1 = tp
        }
        const parts = []
        for (let i = i0; i <= i1; i++) {
            const b = blocks[i]
            let s = i === i0 ? p0 : 0
            let e = i === i1 ? p1 : b.te.length
            s = clampPos(b, s)
            e = clampPos(b, e)
            if (e > s)
                parts.push({ block: b, start: s, end: e })
        }
        return parts
    }

    function applyHighlight(parts) {
        const keep = []
        for (let i = 0; i < parts.length; i++) {
            const te = parts[i].block.te
            if (!teAlive(te))
                continue
            te.select(parts[i].start, parts[i].end)
            keep.push(te)
        }
        for (let i = 0; i < selectedItems.length; i++) {
            if (keep.indexOf(selectedItems[i]) < 0 && teAlive(selectedItems[i]))
                selectedItems[i].deselect()
        }
        selectedItems = keep
    }

    function applyDrag() {
        applyHighlight(selectionParts())
        selectionUpdated()
    }

    function unionRect(target, r) {
        if (r.width <= 0 && r.height <= 0)
            return
        if (target.x0 === undefined)
            target.x0 = r.x
        else
            target.x0 = Math.min(target.x0, r.x)
        target.y0 = target.y0 === undefined ? r.y : Math.min(target.y0, r.y)
        const x1 = r.x + r.width
        const y1 = r.y + r.height
        target.x1 = target.x1 === undefined ? x1 : Math.max(target.x1, x1)
        target.y1 = target.y1 === undefined ? y1 : Math.max(target.y1, y1)
    }

    function buildInfo(parts) {
        const root = coordinateRoot || (listView ? listView.contentItem : null)
        if (!root)
            return null
        const pieces = []
        const anchors = []
        const rect = {}
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i]
            const te = part.block.te
            pieces.push(cleanText(te.getText(part.start, part.end)))
            anchors.push({
                rowId: part.block.rowId,
                blockId: part.block.blockId,
                start: part.start,
                end: part.end
            })
            if (parts.length === 1) {
                // 单块：首/中/尾三点矩形并集，近似覆盖多行选区的包围盒
                const mid = Math.floor((part.start + part.end) / 2)
                const points = [part.start, mid, part.end]
                for (let k = 0; k < points.length; k++) {
                    const lr = te.positionToRectangle(points[k])
                    const p = te.mapToItem(root, lr.x, lr.y)
                    unionRect(rect, Qt.rect(p.x, p.y, lr.width, lr.height))
                }
            } else if (i === 0) {
                const lr = te.positionToRectangle(part.start)
                const p = te.mapToItem(root, lr.x, lr.y)
                unionRect(rect, Qt.rect(p.x, p.y, lr.width, lr.height))
            } else if (i === parts.length - 1) {
                const lr = te.positionToRectangle(part.end)
                const p = te.mapToItem(root, lr.x, lr.y)
                unionRect(rect, Qt.rect(p.x, p.y, lr.width, lr.height))
            } else {
                const p = te.mapToItem(root, 0, 0)
                unionRect(rect, Qt.rect(p.x, p.y, te.width, te.height))
            }
        }
        return {
            text: pieces.join("\n"),
            anchors: anchors,
            rect: {
                x: rect.x0 === undefined ? 0 : rect.x0,
                y: rect.y0 === undefined ? 0 : rect.y0,
                width: rect.x0 === undefined ? 0 : rect.x1 - rect.x0,
                height: rect.y0 === undefined ? 0 : rect.y1 - rect.y0
            },
            blockCount: parts.length
        }
    }

    // ---- 拖拽生命周期 ----

    function clearHighlight() {
        for (let i = 0; i < selectedItems.length; i++) {
            if (teAlive(selectedItems[i]))
                selectedItems[i].deselect()
        }
        selectedItems = []
    }

    function startDrag(b, pos) {
        clearHighlight()
        current = null
        dragStart = { block: b, pos: clampPos(b, pos) }
        dragCurrent = dragStart
        dragging = true
        applyDrag()
    }

    function beginFromItem(item, x, y) {
        if (!listView)
            return
        refreshBlocks()
        const content = listView.contentItem
        const pt = item.mapToItem(content, x, y)
        let b = blockAt(pt)
        if (!b) {
            for (let i = 0; i < blocks.length; i++) {
                if (blocks[i].item === item) {
                    b = blocks[i]
                    break
                }
            }
        }
        if (!b)
            return
        startDrag(b, charAt(b, pt))
    }

    function updateFromItem(item, x, y) {
        if (!dragging)
            return
        const content = listView.contentItem
        const pt = item.mapToItem(content, x, y)
        let b = blockAt(pt)
        if (!b)
            b = nearestBlock(pt)
        if (!b)
            return
        dragCurrent = { block: b, pos: charAt(b, pt) }
        applyDrag()
    }

    // 自动化/测试驱动：按契约元数据起拖/续拖（bench 截图与回归用）
    function beginAtMeta(rowId, blockId, charPos) {
        refreshBlocks()
        const b = findMeta(rowId, blockId)
        if (!b)
            return false
        startDrag(b, charPos)
        return true
    }

    function updateAtMeta(rowId, blockId, charPos) {
        if (!dragging)
            return false
        const b = findMeta(rowId, blockId)
        if (!b)
            return false
        dragCurrent = { block: b, pos: clampPos(b, charPos) }
        applyDrag()
        return true
    }

    function finishDrag() {
        if (!dragging)
            return
        const parts = selectionParts()
        // 空选区/空文本走 clearSelection 收场（I-306：清态前先算 had——
        // dragging 仍为 true 时 clearSelection 才能把「曾有拖拽」计入，
        // selectionCanceled 不再吞空拖拽的取消事件；原先先置 dragging=false
        // 再清，had 恒 false，取消信号丢失）
        if (parts.length === 0) {
            clearSelection()
            return
        }
        const info = buildInfo(parts)
        if (!info || info.text.trim() === "") {
            clearSelection()
            return
        }
        dragging = false
        current = info
        selectionCommitted(info)
    }

    function cancelDrag() {
        if (!dragging)
            return
        clearSelection()
    }

    function clearSelection() {
        clearHighlight()
        const had = dragging || current !== null
        dragging = false
        dragStart = null
        dragCurrent = null
        current = null
        if (had)
            selectionCanceled()
    }

    // 自动化/调试辅助：当前选区的稳定描述（不含 item 引用，可直接 JSON 化）
    function describeCurrent() {
        if (!current)
            return null
        return {
            text: current.text,
            anchors: current.anchors,
            blockCount: current.blockCount
        }
    }
}
