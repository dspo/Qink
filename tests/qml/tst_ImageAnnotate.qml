// ImageAnnotateCanvas（看图器内图片标注面，四期）qmltest：
//   1) 笔画模型：pen 工具 begin/extend/end 落一条进 annotateStrokes（img / tool /
//      color / width / pts），pts 为图像坐标串；undo 入 annotateRedoStack、redo 回；
//      clearCurrent 清当前图两栈（他图不受影响）；落新笔清本图重做栈；
//   2) rect / arrow 起止重合的笔画丢弃；
//   3) toImgPt 按显示 / 原图比例换算并夹在 [0, baseW] × [0, baseH]；
//   4) canUndo / canRedo / strokeCount 随之变化（canUndo / canRedo 按当前图过滤）；
//   5) 鼠标手势（按下 / 拖动 / 松开）与工具条（工具 / 粗细 / 颜色 / 撤销 重做 清空）
//      走同一套模型操作；无底图时导出上抛空串。
// 几何：底图显示 200×150 对应原图 400×300（比例 2）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 480
    height: 360

    // 底图位（显示几何）：绘制面贴它的 x / y / 宽 / 高
    Item {
        id: anchor

        x: 40
        y: 40
        width: 200
        height: 150
    }

    ImageAnnotateCanvas {
        id: canvas

        anchors.fill: parent
        active: true
        sourceImage: anchor
        baseW: 400
        baseH: 300
    }

    SignalSpy { id: exportSpy; target: canvas; signalName: "exportReady" }

    function strokeModel(tc) {
        return tc.findChild(canvas, "annotateStrokes")
    }

    function redoStack(tc) {
        return tc.findChild(canvas, "annotateRedoStack")
    }

    // 落一条自由笔（显示坐标）
    function drawPen(x1, y1, x2, y2) {
        canvas.beginStroke(x1, y1)
        canvas.extendStroke(x2, y2)
        canvas.endStroke(x2, y2)
    }

    TestCase {
        name: "ImageAnnotate"
        when: windowShown

        function init() {
            canvas.imgIndex = 0
            canvas.currentTool = "pen"
            canvas.currentColor = String(Theme.destructive)
            canvas.currentWidth = 1
            for (let i = 0; i < 2; i++) {
                canvas.imgIndex = i
                canvas.clearCurrent()
            }
            canvas.imgIndex = 0
            exportSpy.clear()
        }

        function test_pen_stroke_commits_to_model() {
            const strokes = strokeModel(this)
            verify(strokes !== null, "Object exists")
            compare(canvas.strokeCount, 0, "初始无笔画")
            drawPen(10, 10, 30, 30)
            compare(strokes.count, 1, "一条笔画入模")
            compare(canvas.strokeCount, 1)
            compare(canvas.draftPts, "", "提交后草稿清空")
            const s = strokes.get(0)
            compare(s.img, 0, "记当前图序")
            compare(s.tool, "pen")
            compare(s.color, String(Theme.destructive), "色板快照入笔画")
            compare(s.width, 4, "粗细中档 = 4")
            compare(s.pts, "20,20;60,60;60,60", "pts 为图像坐标串（比例 2）")
            // 第二条追加
            drawPen(5, 5, 8, 8)
            compare(strokes.count, 2)
        }

        function test_single_point_pen_kept_as_dot() {
            // 自由笔单点（按下即松开）保留成圆点
            canvas.beginStroke(10, 10)
            canvas.endStroke(10, 10)
            compare(strokeModel(this).count, 1, "单点自由笔不丢弃")
            compare(strokeModel(this).get(0).pts, "20,20;20,20")
        }

        function test_canUndo_canRedo_strokeCount_follow_models() {
            const strokes = strokeModel(this)
            const redo = redoStack(this)
            verify(strokes !== null && redo !== null, "Object exists")
            compare(canvas.canUndo, false, "初始不可撤销")
            compare(canvas.canRedo, false, "初始不可重做")
            drawPen(10, 10, 20, 20)
            compare(canvas.canUndo, true, "落笔后可撤销")
            compare(canvas.canRedo, false, "重做栈仍空")
            canvas.undo()
            compare(strokes.count, 0, "撤销移出笔画栈")
            compare(redo.count, 1, "撤销进重做栈")
            compare(canvas.canUndo, false)
            compare(canvas.canRedo, true, "可重做")
            compare(canvas.strokeCount, 0)
            canvas.redo()
            compare(strokes.count, 1, "重做回到笔画栈")
            compare(redo.count, 0, "重做栈清空")
            compare(canvas.canUndo, true)
            compare(canvas.canRedo, false)
            compare(canvas.strokeCount, 1)
            // 栈顺序：后落先撤
            drawPen(5, 5, 6, 6)
            canvas.undo()
            compare(strokes.count, 1, "撤的是后落那条")
            compare(strokes.get(0).pts, "20,20;40,40;40,40")
            compare(redo.get(0).pts, "10,10;12,12;12,12")
        }

        function test_new_stroke_drops_redo_for_current_image() {
            const redo = redoStack(this)
            verify(redo !== null, "Object exists")
            drawPen(10, 10, 20, 20)
            canvas.undo()
            compare(redo.count, 1, "重做栈有一条")
            compare(canvas.canRedo, true)
            drawPen(30, 30, 40, 40)
            compare(redo.count, 0, "落新笔清本图重做栈")
            compare(canvas.canRedo, false)
            compare(canvas.strokeCount, 1)
            canvas.redo()
            compare(canvas.strokeCount, 1, "重做栈已空：redo 无操作")
        }

        function test_clearCurrent_only_clears_current_image() {
            const strokes = strokeModel(this)
            const redo = redoStack(this)
            verify(strokes !== null && redo !== null, "Object exists")
            drawPen(10, 10, 20, 20)
            drawPen(30, 30, 40, 40)
            canvas.undo() // 图 0：一条在笔画栈、一条在重做栈
            canvas.imgIndex = 1
            compare(canvas.canUndo, false, "图 1 尚无笔画")
            drawPen(50, 50, 60, 60)
            compare(canvas.strokeCount, 2, "strokeCount 计全部图的笔画")
            compare(canvas.canUndo, true, "图 1 可撤销")
            canvas.imgIndex = 0
            compare(canvas.canUndo, true)
            compare(canvas.canRedo, true, "图 0 的重做栈独立")
            canvas.clearCurrent()
            compare(strokes.count, 1, "图 0 笔画清空，图 1 保留")
            compare(strokes.get(0).img, 1, "余下的是图 1 的")
            compare(redo.count, 0, "图 0 重做栈同清")
            compare(canvas.canUndo, false)
            compare(canvas.canRedo, false)
            canvas.imgIndex = 1
            compare(canvas.canUndo, true, "图 1 不受图 0 清空影响")
            canvas.clearCurrent()
            compare(canvas.strokeCount, 0, "全清")
        }

        function test_per_image_undo_redo_scoped_to_img_index() {
            const redo = redoStack(this)
            verify(redo !== null, "Object exists")
            drawPen(10, 10, 20, 20) // 图 0
            canvas.imgIndex = 1
            drawPen(10, 10, 20, 20) // 图 1
            canvas.undo() // 只撤图 1 的
            compare(redo.count, 1)
            compare(strokeModel(this).count, 1, "图 0 的笔画不动")
            compare(strokeModel(this).get(0).img, 0)
            canvas.imgIndex = 0
            compare(canvas.canRedo, false, "切回图 0：重做栈无本图条目")
            canvas.imgIndex = 1
            compare(canvas.canRedo, true, "图 1 重做栈在")
            canvas.redo()
            compare(strokeModel(this).count, 2)
        }

        function test_rect_degenerate_stroke_dropped() {
            const strokes = strokeModel(this)
            verify(strokes !== null, "Object exists")
            canvas.currentTool = "rect"
            compare(canvas.currentTool, "rect")
            canvas.beginStroke(10, 10)
            compare(canvas.draftPts, "20,20;20,20", "矩形起笔即两端点")
            canvas.endStroke(10, 10)
            compare(strokes.count, 0, "起止重合的矩形丢弃")
            compare(canvas.draftPts, "", "丢弃后草稿清空")
            compare(canvas.strokeCount, 0)
            // 有效矩形：两端点（拖动只动终点）
            canvas.beginStroke(10, 10)
            canvas.extendStroke(30, 30)
            canvas.extendStroke(40, 20)
            canvas.endStroke(50, 60)
            compare(strokes.count, 1, "有效矩形入模")
            const s = strokes.get(0)
            compare(s.tool, "rect")
            compare(s.pts, "20,20;100,120", "两点：起点 + 最后终点")
        }

        function test_arrow_degenerate_stroke_dropped() {
            const strokes = strokeModel(this)
            verify(strokes !== null, "Object exists")
            canvas.currentTool = "arrow"
            canvas.beginStroke(10, 10)
            canvas.endStroke(10, 10)
            compare(strokes.count, 0, "起止重合的箭头丢弃")
            canvas.beginStroke(10, 10)
            canvas.endStroke(60, 60)
            compare(strokes.count, 1, "有效箭头入模")
            compare(strokes.get(0).tool, "arrow")
            compare(strokes.get(0).pts, "20,20;120,120")
        }

        function test_toImgPt_scales_and_clamps() {
            const p = canvas.toImgPt(10, 10)
            compare(p.x, 20, "x 按显示 / 原图比例放大")
            compare(p.y, 20, "y 按比例放大")
            const lo = canvas.toImgPt(-50, -50)
            compare(lo.x, 0, "x 下限 0")
            compare(lo.y, 0, "y 下限 0")
            const hi = canvas.toImgPt(9999, 9999)
            compare(hi.x, 400, "x 上限 baseW")
            compare(hi.y, 300, "y 上限 baseH")
            // 两位小数定点
            const f = canvas.toImgPt(10.123, 10.126)
            compare(f.x, 20.25, "四舍五入到两位小数")
            compare(f.y, 20.25)
        }

        function test_image_index_change_drops_draft() {
            canvas.beginStroke(10, 10)
            compare(canvas.draftPts, "20,20", "起笔有草稿")
            canvas.imgIndex = 1
            compare(canvas.draftPts, "", "切图作废半截草稿")
            canvas.endStroke(10, 10)
            compare(canvas.strokeCount, 0, "作废后松手不落笔")
        }

        function test_mouse_gesture_commits_pen_stroke() {
            const area = findChild(canvas, "annotateDrawArea")
            verify(area !== null, "Object exists")
            compare(area.enabled, true, "active 态手势面启用")
            verify(area.width > 0 && area.height > 0, "手势面贴底图几何")
            mousePress(area, 10, 10)
            mouseMove(area, 40, 40)
            compare(canvas.draftPts !== "", true, "拖动中有草稿")
            mouseRelease(area, 60, 60)
            compare(strokeModel(this).count, 1, "松手提交")
            compare(strokeModel(this).get(0).pts, "20,20;80,80;120,120")
        }

        function test_toolbar_switches_tool_width_and_color() {
            const rect = findChild(canvas, "annotateToolRect")
            const large = findChild(canvas, "annotateWidthLarge")
            const color0 = findChild(canvas, "annotateColor0")
            verify(rect !== null && large !== null && color0 !== null, "Object exists")
            mouseClick(rect, rect.width / 2, rect.height / 2)
            compare(canvas.currentTool, "rect", "点工具切矩形")
            mouseClick(large, large.width / 2, large.height / 2)
            compare(canvas.currentWidth, 2, "点粗细切大")
            mouseClick(color0, color0.width / 2, color0.height / 2)
            compare(canvas.currentColor, String(Theme.foreground), "点色板切色")
            drawPen(10, 10, 20, 20)
            const s = strokeModel(this).get(0)
            compare(s.tool, "rect")
            compare(s.width, 8, "大档 = 8")
            compare(s.color, String(Theme.foreground))
        }

        function test_toolbar_undo_redo_clear_drive_models() {
            const undo = findChild(canvas, "annotateUndo")
            const redo = findChild(canvas, "annotateRedo")
            const clear = findChild(canvas, "annotateClear")
            verify(undo !== null && redo !== null && clear !== null, "Object exists")
            compare(undo.usable, false, "栈空撤销置灰")
            compare(clear.usable, false, "栈空清空置灰")
            drawPen(10, 10, 20, 20)
            compare(undo.usable, true, "有笔可撤")
            compare(clear.usable, true)
            mouseClick(undo, undo.width / 2, undo.height / 2)
            compare(canvas.strokeCount, 0, "点撤销")
            compare(redo.usable, true, "重做可用")
            mouseClick(redo, redo.width / 2, redo.height / 2)
            compare(canvas.strokeCount, 1, "点重做")
            compare(redo.usable, false)
            drawPen(30, 30, 40, 40)
            mouseClick(clear, clear.width / 2, clear.height / 2)
            compare(canvas.strokeCount, 0, "点清空")
            compare(undo.usable, false)
        }

        function test_export_without_source_emits_empty() {
            compare(canvas.imgSrc, "", "无底图引用")
            canvas.exportDataUrl()
            compare(exportSpy.count, 1, "导出上抛 exportReady")
            compare(exportSpy.signalArguments[0][0], "", "无底图 → 空串")
        }
    }
}
