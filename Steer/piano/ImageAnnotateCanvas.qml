// 图片标注面（四期，看图器内）：自由笔 / 矩形 / 箭头，画在图片上方，随缩放平移走。
//   - 笔画存 ListModel（annotateStrokes）：img（第几张）/ tool / color / width / pts，
//     pts 为图像坐标串 "x,y;x,y"——绘制按显示/原图比例换算，缩放平移自动跟随；
//     每张图独立（img 角色过滤），重做栈（redoModel）在落新笔时清对应图的条目。
//   - 工具条悬浮舞台底部（Flow 自动换行）：工具 / 颜色 / 粗细 / 撤销 重做 清空 / 导出标注图。
//   - 导出：底图 + 笔画按 1:1 原始像素重绘进隐藏 Canvas（Immediate，一次性静态绘制），
//     toDataURL 出 PNG data URL 经 exportReady 上抛；保存走看图器的 FileDialog 同一条流。
pragma ComponentBehavior: Bound
import QtQuick
import Steer

Item {
    id: annotateRoot
    objectName: "imageAnnotateCanvas"

    property bool active: false
    // 底图引用（几何 + data URL）：几何给绘制面落位与坐标映射，源给导出重绘
    property Item sourceImage: null
    property real baseW: 0
    property real baseH: 0
    property string imgSrc: ""
    // 当前正标注的图序（宿主绑定 viewer 的 index）；笔画按 img 过滤
    property int imgIndex: 0
    // 工具状态（typed；色板快照成字符串存进笔画，不随主题切换漂移）
    property string currentTool: "pen"
    property string currentColor: String(Theme.destructive)
    property int currentWidth: 1
    readonly property list<real> widths: [2, 4, 8]
    readonly property bool canUndo: annotateRoot.lastImgIndex(strokesModel) >= 0
    readonly property bool canRedo: annotateRoot.lastImgIndex(redoModel) >= 0
    readonly property int strokeCount: strokesModel.count
    // 工具条占位高（含底距）：宿主把状态行等放在其上
    readonly property real toolbarFootprint: toolbarPlate.height + Theme.space4
    // 草稿：正在画的笔画（松手提交进 strokesModel）
    property string draftTool: "pen"
    property string draftColor: ""
    property real draftWidth: 4
    property string draftPts: ""

    signal exportReady(string dataUrl)

    ListModel {
        id: strokesModel
        objectName: "annotateStrokes"
    }

    ListModel {
        id: redoModel
        objectName: "annotateRedoStack"
    }

    // 切图作废半截草稿（草稿只在单张图内有意义）
    onImgIndexChanged: {
        annotateRoot.draftPts = ""
        drawCanvas.requestPaint()
    }

    // 重挂回标注页时画布内容可能被清（size 归零再回来），按模型重绘
    onVisibleChanged: if (annotateRoot.visible) drawCanvas.requestPaint()

    // ---- 笔画模型操作：栈顶判定都按 img 过滤（每张图独立撤销/重做）----

    function lastImgIndex(model) {
        for (let i = model.count - 1; i >= 0; i--) {
            if (Number(model.get(i).img) === annotateRoot.imgIndex) return i
        }
        return -1
    }

    function undo() {
        const i = annotateRoot.lastImgIndex(strokesModel)
        if (i < 0) return
        redoModel.append(strokesModel.get(i))
        strokesModel.remove(i)
        drawCanvas.requestPaint()
    }

    function redo() {
        const i = annotateRoot.lastImgIndex(redoModel)
        if (i < 0) return
        strokesModel.append(redoModel.get(i))
        redoModel.remove(i)
        drawCanvas.requestPaint()
    }

    function clearCurrent() {
        for (let i = strokesModel.count - 1; i >= 0; i--) {
            if (Number(strokesModel.get(i).img) === annotateRoot.imgIndex) strokesModel.remove(i)
        }
        for (let i = redoModel.count - 1; i >= 0; i--) {
            if (Number(redoModel.get(i).img) === annotateRoot.imgIndex) redoModel.remove(i)
        }
        drawCanvas.requestPaint()
    }

    function dropRedoFor(img) {
        for (let i = redoModel.count - 1; i >= 0; i--) {
            if (Number(redoModel.get(i).img) === img) redoModel.remove(i)
        }
    }

    // ---- 手势 → 图像坐标（ptStr 定点两位小数，toImgPt 夹在图内）----

    function toImgPt(mx, my) {
        const sx = drawCanvas.width > 0 && annotateRoot.baseW > 0
            ? annotateRoot.baseW / drawCanvas.width : 1
        const sy = drawCanvas.height > 0 && annotateRoot.baseH > 0
            ? annotateRoot.baseH / drawCanvas.height : 1
        return {
            x: Math.max(0, Math.min(annotateRoot.baseW, Math.round(mx * sx * 100) / 100)),
            y: Math.max(0, Math.min(annotateRoot.baseH, Math.round(my * sy * 100) / 100))
        }
    }

    function ptStr(p) {
        return p.x + "," + p.y
    }

    // 矩形/箭头只动终点（pts 第二段）；自由笔逐点追加
    function headPts() {
        return annotateRoot.draftPts.slice(0, annotateRoot.draftPts.indexOf(";"))
    }

    function beginStroke(mx, my) {
        const p = annotateRoot.toImgPt(mx, my)
        annotateRoot.draftTool = annotateRoot.currentTool
        annotateRoot.draftColor = annotateRoot.currentColor
        annotateRoot.draftWidth = annotateRoot.widths[annotateRoot.currentWidth]
        annotateRoot.draftPts = annotateRoot.ptStr(p)
        if (annotateRoot.currentTool !== "pen")
            annotateRoot.draftPts += ";" + annotateRoot.ptStr(p)
        drawCanvas.requestPaint()
    }

    function extendStroke(mx, my) {
        if (annotateRoot.draftPts === "") return
        const p = annotateRoot.ptStr(annotateRoot.toImgPt(mx, my))
        annotateRoot.draftPts = annotateRoot.draftTool === "pen"
            ? annotateRoot.draftPts + ";" + p : annotateRoot.headPts() + ";" + p
        drawCanvas.requestPaint()
    }

    function endStroke(mx, my) {
        if (annotateRoot.draftPts === "") return
        const p = annotateRoot.ptStr(annotateRoot.toImgPt(mx, my))
        annotateRoot.draftPts = annotateRoot.draftTool === "pen"
            ? annotateRoot.draftPts + ";" + p : annotateRoot.headPts() + ";" + p
        annotateRoot.commitDraft()
    }

    // 矩形/箭头起止重合视为无效笔画丢弃；自由笔单点画成圆点
    function commitDraft() {
        const pts = annotateRoot.draftPts.split(";")
        if (annotateRoot.draftTool !== "pen" && pts[0] === pts[pts.length - 1]) {
            annotateRoot.draftPts = ""
            drawCanvas.requestPaint()
            return
        }
        annotateRoot.appendStroke(annotateRoot.draftPts)
    }

    function appendStroke(pts) {
        strokesModel.append({ img: annotateRoot.imgIndex, tool: annotateRoot.draftTool,
            color: annotateRoot.draftColor, width: annotateRoot.draftWidth, pts: pts })
        annotateRoot.dropRedoFor(annotateRoot.imgIndex)
        annotateRoot.draftPts = ""
        drawCanvas.requestPaint()
    }

    // ---- Canvas 重绘：全部笔画按 scale（显示/原图）换算；draft 叠加在顶 ----

    function draftStroke() {
        return { img: annotateRoot.imgIndex, tool: annotateRoot.draftTool,
            color: annotateRoot.draftColor, width: annotateRoot.draftWidth,
            pts: annotateRoot.draftPts }
    }

    function paintAll(ctx, scale, withDraft) {
        ctx.lineCap = "round"
        ctx.lineJoin = "round"
        for (let i = 0; i < strokesModel.count; i++) {
            const s = strokesModel.get(i)
            if (Number(s.img) === annotateRoot.imgIndex) annotateRoot.paintStroke(ctx, s, scale)
        }
        if (withDraft && annotateRoot.draftPts !== "")
            annotateRoot.paintStroke(ctx, annotateRoot.draftStroke(), scale)
    }

    function paintStroke(ctx, s, scale) {
        const pts = String(s.pts).split(";")
        ctx.strokeStyle = String(s.color)
        ctx.fillStyle = String(s.color)
        ctx.lineWidth = Math.max(1, Number(s.width) * scale)
        if (String(s.tool) === "rect") annotateRoot.paintRect(ctx, pts, scale)
        else if (String(s.tool) === "arrow") annotateRoot.paintArrow(ctx, pts, scale)
        else annotateRoot.paintPen(ctx, pts, scale)
    }

    function parsePt(s, scale) {
        const seg = String(s).split(",")
        return { x: Number(seg[0]) * scale, y: Number(seg[1]) * scale }
    }

    function paintPen(ctx, pts, scale) {
        ctx.beginPath()
        for (let i = 0; i < pts.length; i++) {
            const p = annotateRoot.parsePt(pts[i], scale)
            if (i === 0) ctx.moveTo(p.x, p.y)
            else ctx.lineTo(p.x, p.y)
        }
        if (pts.length === 1) annotateRoot.paintDot(ctx, pts[0], scale)
        else ctx.stroke()
    }

    function paintDot(ctx, pt, scale) {
        const p = annotateRoot.parsePt(pt, scale)
        ctx.beginPath()
        ctx.arc(p.x, p.y, Math.max(1, ctx.lineWidth) / 2, 0, Math.PI * 2)
        ctx.fill()
    }

    function paintRect(ctx, pts, scale) {
        const a = annotateRoot.parsePt(pts[0], scale)
        const b = annotateRoot.parsePt(pts[pts.length - 1], scale)
        ctx.beginPath()
        ctx.rect(Math.min(a.x, b.x), Math.min(a.y, b.y),
            Math.abs(b.x - a.x), Math.abs(b.y - a.y))
        ctx.stroke()
    }

    function paintArrow(ctx, pts, scale) {
        const a = annotateRoot.parsePt(pts[0], scale)
        const b = annotateRoot.parsePt(pts[pts.length - 1], scale)
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)
        ctx.stroke()
        annotateRoot.paintHead(ctx, a, b)
    }

    // 箭头头部：终点向两侧张开的短须，长度随线宽走（线越粗头越大）
    function paintHead(ctx, a, b) {
        const ang = Math.atan2(b.y - a.y, b.x - a.x)
        const head = Math.max(8, ctx.lineWidth * 3)
        const spread = Math.PI / 6
        ctx.beginPath()
        ctx.moveTo(b.x - head * Math.cos(ang + spread), b.y - head * Math.sin(ang + spread))
        ctx.lineTo(b.x, b.y)
        ctx.lineTo(b.x - head * Math.cos(ang - spread), b.y - head * Math.sin(ang - spread))
        ctx.stroke()
    }

    // ---- 导出：底图 + 笔画 1:1 重绘 → PNG data URL（异步两段：loadImage → paint）----

    function exportDataUrl() {
        if (annotateRoot.imgSrc === "" || annotateRoot.baseW <= 0 || annotateRoot.baseH <= 0) {
            annotateRoot.exportReady("")
            return
        }
        exportCanvas.loadImage(annotateRoot.imgSrc)
        if (exportCanvas.isImageLoaded(annotateRoot.imgSrc)) exportCanvas.requestPaint()
    }

    function finishExport() {
        if (annotateRoot.imgSrc === "" || !exportCanvas.isImageLoaded(annotateRoot.imgSrc)) return
        exportCanvas.unloadImage(annotateRoot.imgSrc)
        annotateRoot.exportReady(exportCanvas.toDataURL("image/png"))
    }

    // ---- 视觉：绘制面贴底图几何；隐藏导出画布；工具条悬浮底部 ----

    Item {
        id: drawWrap
        x: annotateRoot.sourceImage !== null ? annotateRoot.sourceImage.x : 0
        y: annotateRoot.sourceImage !== null ? annotateRoot.sourceImage.y : 0
        width: annotateRoot.sourceImage !== null ? annotateRoot.sourceImage.width : 0
        height: annotateRoot.sourceImage !== null ? annotateRoot.sourceImage.height : 0

        Canvas {
            id: drawCanvas
            objectName: "annotateDrawCanvas"
            anchors.fill: parent
            // Immediate：绘制在请求点同步落（缩放拖动笔画即时反馈；导出画布同理
            // 不依赖可见性触发的渲染帧）
            renderStrategy: Canvas.Immediate
            onPaint: {
                const ctx = getContext("2d")
                ctx.clearRect(0, 0, width, height)
                annotateRoot.paintAll(ctx,
                    annotateRoot.baseW > 0 ? width / annotateRoot.baseW : 0, true)
            }
            onWidthChanged: requestPaint()
            onHeightChanged: requestPaint()
        }

        MouseArea {
            id: drawArea
            objectName: "annotateDrawArea"
            anchors.fill: parent
            enabled: annotateRoot.active
            acceptedButtons: Qt.LeftButton
            cursorShape: Qt.CrossCursor
            onPressed: (mouse) => annotateRoot.beginStroke(mouse.x, mouse.y)
            onPositionChanged: (mouse) => annotateRoot.extendStroke(mouse.x, mouse.y)
            onReleased: (mouse) => annotateRoot.endStroke(mouse.x, mouse.y)
        }
    }

    // 导出画布：1:1 原始像素，不参与显示
    Canvas {
        id: exportCanvas
        objectName: "annotateExportCanvas"
        width: Math.max(1, Math.round(annotateRoot.baseW))
        height: Math.max(1, Math.round(annotateRoot.baseH))
        visible: false
        renderStrategy: Canvas.Immediate
        onPaint: {
            const ctx = getContext("2d")
            ctx.clearRect(0, 0, width, height)
            if (isImageLoaded(annotateRoot.imgSrc))
                ctx.drawImage(annotateRoot.imgSrc, 0, 0, width, height)
            annotateRoot.paintAll(ctx, 1, false)
        }
        // 导出画布只加载当前底图一张，加载完即重绘（信号无参）
        onImageLoaded: exportCanvas.requestPaint()
        onPainted: annotateRoot.finishExport()
    }

    component ToolPill: Rectangle {
        id: pill

        property string label: ""
        property bool selected: false
        // usable=false 只置灰不响应（撤销/重做栈空时的静态反馈）
        property bool usable: true
        signal picked()

        width: pillLabel.implicitWidth + 12
        height: 20
        radius: 10
        color: pill.selected ? Theme.accent
            : (pillMouse.containsMouse ? Theme.hover : Theme.popover)
        border.width: 1
        border.color: pill.selected ? Theme.primary : Theme.line
        opacity: pill.usable ? 1 : 0.4
        Text {
            id: pillLabel
            anchors.centerIn: parent
            text: pill.label
            color: Theme.mutedForeground
            font.family: PianoTokens.sans
            font.pixelSize: Theme.ui2xs
            textFormat: Text.PlainText
        }
        MouseArea {
            id: pillMouse
            anchors.fill: parent
            hoverEnabled: true
            enabled: pill.usable
            cursorShape: Qt.PointingHandCursor
            onClicked: pill.picked()
        }
        Accessible.role: Accessible.Button
        Accessible.name: pill.label
        Accessible.onPressAction: pill.picked()
    }

    component ColorSwatch: Rectangle {
        id: swatch

        property color swatchColor: "#000000"
        signal picked()

        width: 16
        height: 16
        radius: 8
        color: swatch.swatchColor
        border.width: annotateRoot.currentColor === String(swatch.swatchColor) ? 2 : 1
        border.color: annotateRoot.currentColor === String(swatch.swatchColor)
            ? Theme.primary : Theme.line
        MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: swatch.picked()
        }
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("标注颜色")
        Accessible.onPressAction: swatch.picked()
    }

    component ToolbarSep: Rectangle {
        width: 1
        height: 16
        color: Theme.line
    }

    Rectangle {
        id: toolbarPlate
        objectName: "annotateToolbar"
        anchors {
            bottom: parent.bottom
            horizontalCenter: parent.horizontalCenter
            bottomMargin: Theme.space4
        }
        width: Math.min(toolbarFlow.implicitWidth + Theme.space6,
            annotateRoot.width - Theme.space4)
        height: toolbarFlow.implicitHeight + Theme.space3 * 2
        radius: Theme.radiusControl
        color: Theme.popover
        border.width: 1
        border.color: Theme.line
        MouseArea { anchors.fill: parent }   // 阻断透传（不落笔到下层）

        Flow {
            id: toolbarFlow
            anchors.centerIn: parent
            spacing: Theme.space2

            Row {
                spacing: Theme.space1

                ToolPill {
                    objectName: "annotateToolPen"
                    label: qsTr("自由笔")
                    selected: annotateRoot.currentTool === "pen"
                    onPicked: annotateRoot.currentTool = "pen"
                }
                ToolPill {
                    objectName: "annotateToolRect"
                    label: qsTr("矩形")
                    selected: annotateRoot.currentTool === "rect"
                    onPicked: annotateRoot.currentTool = "rect"
                }
                ToolPill {
                    objectName: "annotateToolArrow"
                    label: qsTr("箭头")
                    selected: annotateRoot.currentTool === "arrow"
                    onPicked: annotateRoot.currentTool = "arrow"
                }
            }

            ToolbarSep { }

            Row {
                spacing: Theme.space1

                ColorSwatch {
                    objectName: "annotateColor0"
                    swatchColor: Theme.foreground
                    onPicked: annotateRoot.currentColor = String(Theme.foreground)
                }
                ColorSwatch {
                    objectName: "annotateColor1"
                    swatchColor: Theme.primary
                    onPicked: annotateRoot.currentColor = String(Theme.primary)
                }
                ColorSwatch {
                    objectName: "annotateColor2"
                    swatchColor: Theme.destructive
                    onPicked: annotateRoot.currentColor = String(Theme.destructive)
                }
                ColorSwatch {
                    objectName: "annotateColor3"
                    swatchColor: Theme.sky
                    onPicked: annotateRoot.currentColor = String(Theme.sky)
                }
            }

            ToolbarSep { }

            Row {
                spacing: Theme.space1

                ToolPill {
                    objectName: "annotateWidthSmall"
                    label: qsTr("小")
                    selected: annotateRoot.currentWidth === 0
                    onPicked: annotateRoot.currentWidth = 0
                }
                ToolPill {
                    objectName: "annotateWidthMedium"
                    label: qsTr("中")
                    selected: annotateRoot.currentWidth === 1
                    onPicked: annotateRoot.currentWidth = 1
                }
                ToolPill {
                    objectName: "annotateWidthLarge"
                    label: qsTr("大")
                    selected: annotateRoot.currentWidth === 2
                    onPicked: annotateRoot.currentWidth = 2
                }
            }

            ToolbarSep { }

            Row {
                spacing: Theme.space1

                ToolPill {
                    objectName: "annotateUndo"
                    label: qsTr("撤销")
                    usable: annotateRoot.canUndo
                    onPicked: annotateRoot.undo()
                }
                ToolPill {
                    objectName: "annotateRedo"
                    label: qsTr("重做")
                    usable: annotateRoot.canRedo
                    onPicked: annotateRoot.redo()
                }
                ToolPill {
                    objectName: "annotateClear"
                    label: qsTr("清空")
                    usable: annotateRoot.canUndo
                    onPicked: annotateRoot.clearCurrent()
                }
                ToolPill {
                    objectName: "annotateExport"
                    label: qsTr("导出标注图")
                    onPicked: annotateRoot.exportDataUrl()
                }
            }
        }
    }
}
