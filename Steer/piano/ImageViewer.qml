// 就地看图器（issues-1222 #3 段三，C）。行为照 pi-app image-viewer.tsx 的规格（不移植代码）：
//   - 非模态、就地展开：挂在 user 消息缩略图行下方，不覆盖页面（不是 lightbox）；其余
//     对话与 composer 照常可用。
//   - 滚轮缩放无需修饰键、指针锚定（光标下像素不动）、50%–300% 有界；缩放/平移几何全部
//     经 ImageViewerState 的 C++ 纯函数（QML 不写数学）。
//   - 缩放溢出后拖拽平移，夹在图边界内；cursorShape 仅在溢出时 OpenHand/ClosedHand。
//   - 收起：✕ 钮 / 焦点在查看器内按 Esc；收起后焦点回到正看的那张缩略图（宿主负责——
//     closeRequested(index) 上抛 index，TranscriptView 聚焦对应缩略图）。
//   - 多图：◀ ▶ 钮与 ←/→ 切换；切图重置缩放。
//   - 键道作用域：只认查看器内焦点（focus 守卫），非模态——composer 打字时的方向键不被截走。
//   - 开合位不在此件：由 ImageViewerState（C++ 单例）按 rowId 记，行回收再挂回时按 state
//     恢复但不抢焦点（activeFocus 只在用户主动打开时请求——宿主经 focusRequest 计数驱动）。
//   - 标注（四期）：标注模式覆盖在手势之上——自由笔/矩形/箭头画进图像坐标（随缩放平移走），
//     可撤销/重做/清空、导出标注图（ImageAnnotateCanvas）；Esc 先退标注再收看图器。
//   - 保存（四期）：FileDialog 选位 → PianoLink.saveDataUrl（C++ 契约：原子写，失败
//     返 false 并上抛 commandFailed）；导出标注图复用同一保存流。不做编辑。
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Dialogs
import QtCore
import Steer

Item {
    id: root

    // 本消息的全部图片引用（[{source,...}]，source 为可加载的 data URL），
    // index 为当前正看的那张
    property list<var> refs: []
    property int index: 0
    // 所属 user 行 rowId（宿主 onLoaded 注入）：切图时同步行外状态 ImageViewerState，
    // 行回收重挂才能回到用户切到的那张
    property string rowId: ""
    // 行重挂后不抢焦点：宿主在用户主动打开时把 focusRequest +1，组件据此请求焦点
    property int focusRequest: 0
    readonly property bool multi: refs.length > 1
    readonly property string currentSource: index >= 0 && index < refs.length
        ? String(refs[index].source || "") : ""

    // 缩放/平移状态（typed；几何真源在 C++）
    property real zoom: 1
    property real offsetX: 0
    property real offsetY: 0
    // 原图尺寸（Image 加载后回填；几何 base）
    property real baseW: 0
    property real baseH: 0

    // 标注模式（四期）：开启时禁查看器手势，画布接管指针；笔画在 ImageAnnotateCanvas
    property bool annotateMode: false
    // 保存目录（宿主注入会话 cwd；缺省下载目录）
    property string saveDir: StandardPaths.writableLocation(StandardPaths.DownloadLocation)
    // 导出标注图流程的暂存 data URL（exportReady → 开保存对话框 → saveTo 消费后清空）
    property string exportedUrl: ""
    // 瞬态状态行（保存/导出回执与错误，6s 自清）
    property string statusText: ""
    property bool statusIsError: false

    signal closeRequested(int index)

    function applyState(s) {
        root.zoom = Number(s.zoom)
        root.offsetX = Number(s.offsetX)
        root.offsetY = Number(s.offsetY)
    }

    function resetZoom() {
        root.zoom = 1
        root.offsetX = 0
        root.offsetY = 0
    }

    // 键道（只认查看器内焦点）：决策在 C++（viewerKeyAction），此处只分派；
    // 标注模式下 Esc 先退标注（不收看图器）
    function handleKey(event) {
        if (root.annotateMode && event.key === Qt.Key_Escape) return root.exitAnnotate(event)
        const action = ImageViewerState.viewerKeyAction(event.key, root.index, root.refs.length)
        if (action === "none") return
        if (action === "close") root.closeRequested(root.index)
        else root.step(action === "prev" ? -1 : 1)
        event.accepted = true
    }

    function exitAnnotate(event) {
        root.annotateMode = false
        event.accepted = true
    }

    function step(delta) {
        root.forceActiveFocus()
        root.index += delta
        root.resetZoom()
        if (root.rowId !== "") ImageViewerState.setIndex(root.rowId, root.index)
    }

    readonly property bool pannable: baseW > 0 && baseH > 0 && ImageViewerState.canPan(
        root.zoom, root.baseW, root.baseH, stage.width, stage.height)

    // 高度照 pi-app：min(52vh, 420)、下限 160（vh 取窗口高；无窗口（单测）时按 800）
    readonly property real viewerHeight: Math.max(160, Math.min(
        (Window.window ? Window.window.height : 800) * 0.52, 420))

    implicitHeight: viewerHeight
    implicitWidth: 400
    // 键道挂在根（宿主 forceActiveFocus 直接落到查看器）；只认查看器内焦点（非模态）
    focus: true
    Keys.onPressed: (event) => root.handleKey(event)
    activeFocusOnTab: true

    // 只在用户主动打开时抢焦点；行回收重挂（focusRequest 不变）不抢
    // 用户主动打开（宿主 focusRequest+1）即抢焦；行回收重挂同值不触发，不抢
    onFocusRequestChanged: if (root.focusRequest > 0) root.forceActiveFocus()
    // 宿主 onLoaded 注入 focusRequest 时已为新值（0→N 触发 changed；重挂同值不触发）
    // ——显式入口供宿主在用户主动打开后调用
    function focusViewer() { root.forceActiveFocus() }

    // ---- 保存 / 导出（四期）：FileDialog 选位 → PianoLink.saveDataUrl（C++ 契约）----

    // 缺省扩展名：data URL 的 mime（jpeg → jpg）；非 data URL 回落 png
    function extOf(source) {
        const head = String(source).slice(0, 30)
        if (head.indexOf("data:image/") !== 0) return "png"
        const mime = head.slice(11).split(";")[0]
        return mime === "jpeg" ? "jpg" : mime
    }

    // 缺省名 piano-image-<序号>[-annotated].[ext]；导出恒为 PNG（Canvas.toDataURL 编码面）
    function defaultName(annotated) {
        const ext = annotated ? "png" : root.extOf(root.currentSource)
        const tail = annotated ? "-annotated" : ""
        return "piano-image-" + (root.index + 1) + tail + "." + ext
    }

    function showStatus(text, ok) {
        root.statusText = text
        root.statusIsError = !ok
        statusTimer.restart()
    }

    // 保存落点：exportedUrl 优先（导出标注图流），否则原图 data URL
    function saveTo(fileUrl) {
        const payload = root.exportedUrl !== "" ? root.exportedUrl : root.currentSource
        const path = fileUrl !== null ? String(fileUrl.toLocalFile()) : ""
        if (path === "" || payload === "") return
        const ok = PianoLink.saveDataUrl(path, payload)
        root.exportedUrl = ""
        root.showStatus(ok ? qsTr("已保存 %1").arg(path) : qsTr("保存失败"), ok)
    }

    // 保存原图 / 导出标注图（导出先经画布 1:1 重绘，exportReady 回来再开对话框）
    function requestSave() {
        if (root.currentSource === "") return
        saveDialog.currentFile = root.saveDir + "/" + root.defaultName(false)
        saveDialog.open()
    }

    function requestAnnotatedExport() {
        if (root.currentSource === "") return
        annotateCanvas.exportDataUrl()
    }

    function onExportReady(dataUrl) {
        if (dataUrl === "") {
            root.showStatus(qsTr("导出失败"), false)
            return
        }
        root.exportedUrl = dataUrl
        saveDialog.currentFile = root.saveDir + "/" + root.defaultName(true)
        saveDialog.open()
    }

    FileDialog {
        id: saveDialog
        objectName: "imageViewerSaveDialog"
        title: qsTr("保存图片")
        fileMode: FileDialog.SaveFile
        nameFilters: [qsTr("图片 (*.png *.jpg *.jpeg *.webp)"), qsTr("所有文件 (*)")]
        onAccepted: root.saveTo(selectedFile)
        onRejected: root.exportedUrl = ""
    }

    Rectangle {
        id: stage
        objectName: "imageViewerStage"
        anchors.fill: parent
        radius: Theme.radiusControl
        color: Theme.inset
        border.width: 1
        border.color: root.activeFocus ? Theme.ring : Theme.line
        clip: true
        // 键道在根（root.Keys）；stage 只承视觉与指针
        // 滚轮缩放：无需修饰键，指针锚定（坐标相对舞台中心）；标注模式下让位给画笔
        WheelHandler {
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            enabled: !root.annotateMode
            onWheel: (ev) => {
                root.applyState(ImageViewerState.wheelZoom(
                    { zoom: root.zoom, offsetX: root.offsetX, offsetY: root.offsetY },
                    ev.angleDelta.y, ev.pixelDelta.y, ev.x, ev.y,
                    root.baseW, root.baseH, stage.width, stage.height))
                ev.accepted = true
            }
        }
        // 拖拽平移：只在溢出时；cursor 仅溢出时 OpenHand/ClosedHand；标注模式让位
        // id 不与 MouseArea.drag 属性同名（qmllint id-shadows-member）
        MouseArea {
            id: panArea
            anchors.fill: parent
            enabled: root.pannable && !root.annotateMode
            cursorShape: !root.annotateMode && root.pannable
                ? (pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor) : Qt.ArrowCursor
            property real lastX: 0
            property real lastY: 0
            onPressed: (mouse) => {
                root.forceActiveFocus()
                panArea.lastX = mouse.x
                panArea.lastY = mouse.y
            }
            onPositionChanged: (mouse) => {
                if (!pressed) return
                root.applyState(ImageViewerState.panBy(
                    { zoom: root.zoom, offsetX: root.offsetX, offsetY: root.offsetY },
                    mouse.x - panArea.lastX, mouse.y - panArea.lastY,
                    root.baseW, root.baseH, stage.width, stage.height))
                panArea.lastX = mouse.x
                panArea.lastY = mouse.y
            }
        }

        Image {
            id: image
            objectName: "imageViewerImage"
            anchors.centerIn: parent
            // 显示尺寸 = 原图 × zoom；偏移相对居中位置（坐标系：舞台中心为原点）
            width: root.baseW * root.zoom
            height: root.baseH * root.zoom
            x: (stage.width - width) / 2 + root.offsetX
            y: (stage.height - height) / 2 + root.offsetY
            source: root.currentSource
            // 读原图尺寸：sourceSize 给大值让 provider 返回原图（缩放在 Image 自身渲染时做）
            sourceSize.width: 4096
            sourceSize.height: 4096
            fillMode: Image.Stretch
            asynchronous: true
            cache: true
            smooth: true
            mipmap: true
            onStatusChanged: {
                if (status === Image.Ready) {
                    if (root.baseW !== implicitWidth || root.baseH !== implicitHeight) {
                        root.baseW = implicitWidth
                        root.baseH = implicitHeight
                        root.resetZoom()
                    }
                }
            }
        }

        // 标注画布（四期）：贴 Image 的显示几何，笔画存图像坐标随缩放平移走；
        // 非标注模式只重绘不出手（MouseArea 按 active 禁用，查看器手势照常）
        ImageAnnotateCanvas {
            id: annotateCanvas
            objectName: "imageAnnotateCanvas"
            sourceImage: image
            baseW: root.baseW
            baseH: root.baseH
            imgSrc: root.currentSource
            imgIndex: root.index
            active: root.annotateMode
            onExportReady: (dataUrl) => root.onExportReady(dataUrl)
        }

        // 不可用占位（provider 无副本 / 解码失败）
        Text {
            anchors.centerIn: parent
            visible: image.status === Image.Error || image.status === Image.Null
            text: qsTr("图片不可用")
            color: Theme.faint
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiSm
            textFormat: Text.PlainText
        }

        // 右上：保存 / 标注（✕ 左侧；标注模式中「标注」钮为退出）
        Rectangle {
            id: annotateBtn
            objectName: "imageViewerAnnotate"
            anchors {
                right: saveBtn.left
                top: parent.top
                margins: Theme.space2
            }
            width: 24
            height: 24
            radius: 12
            color: root.annotateMode ? Theme.accent
                : (annotateMouse.containsMouse ? Theme.hover : Theme.popover)
            border.width: 1
            border.color: root.annotateMode ? Theme.primary : Theme.line
            Glyph {
                anchors.centerIn: parent
                name: "pencil"
                size: 12
                tint: root.annotateMode ? Theme.primary : Theme.mutedForeground
            }
            MouseArea {
                id: annotateMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.annotateMode = !root.annotateMode
            }
            Accessible.role: Accessible.Button
            Accessible.name: root.annotateMode ? qsTr("退出标注") : qsTr("标注图片")
            Accessible.onPressAction: root.annotateMode = !root.annotateMode
        }

        Rectangle {
            id: saveBtn
            objectName: "imageViewerSave"
            anchors {
                right: closeBtn.left
                top: parent.top
                margins: Theme.space2
            }
            width: 24
            height: 24
            radius: 12
            color: saveMouse.containsMouse ? Theme.hover : Theme.popover
            border.width: 1
            border.color: Theme.line
            Glyph {
                anchors.centerIn: parent
                name: "download"
                size: 12
                tint: Theme.mutedForeground
            }
            MouseArea {
                id: saveMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.requestSave()
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("保存图片")
            Accessible.onPressAction: root.requestSave()
        }

        // 左上：缩放比例
        Rectangle {
            anchors {
                left: parent.left
                top: parent.top
                margins: Theme.space2
            }
            width: zoomLabel.implicitWidth + 16
            height: 24
            radius: 12
            color: Theme.popover
            border.width: 1
            border.color: Theme.line
            Text {
                id: zoomLabel
                anchors.centerIn: parent
                text: Math.round(root.zoom * 100) + "%"
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.ui2xs
                textFormat: Text.PlainText
            }
        }

        // 右上：✕
        Rectangle {
            id: closeBtn
            objectName: "imageViewerClose"
            anchors {
                right: parent.right
                top: parent.top
                margins: Theme.space2
            }
            width: 24
            height: 24
            radius: 12
            color: closeMouse.containsMouse ? Theme.hover : Theme.popover
            border.width: 1
            border.color: Theme.line
            Text {
                anchors.centerIn: parent
                text: "✕"
                color: Theme.mutedForeground
                font.pixelSize: Theme.uiBase
            }
            MouseArea {
                id: closeMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.closeRequested(root.index)
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("收起看图器")
            Accessible.onPressAction: root.closeRequested(root.index)
        }

        // 多图 ◀ ▶
        Rectangle {
            visible: root.multi && root.index > 0
            anchors {
                left: parent.left
                verticalCenter: parent.verticalCenter
                margins: Theme.space2
            }
            width: 24
            height: 24
            radius: 12
            color: Theme.popover
            border.width: 1
            border.color: Theme.line
            Text {
                anchors.centerIn: parent
                text: "◀"
                color: Theme.mutedForeground
                font.pixelSize: Theme.uiBase
            }
            MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.step(-1)
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("上一张")
        }
        Rectangle {
            visible: root.multi && root.index < root.refs.length - 1
            anchors {
                right: parent.right
                verticalCenter: parent.verticalCenter
                margins: Theme.space2
            }
            width: 24
            height: 24
            radius: 12
            color: Theme.popover
            border.width: 1
            border.color: Theme.line
            Text {
                anchors.centerIn: parent
                text: "▶"
                color: Theme.mutedForeground
                font.pixelSize: Theme.uiBase
            }
            MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.step(1)
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("下一张")
        }

        // 底部：保存 / 导出回执（6s 自清；错误红底）
        Rectangle {
            id: statusBar
            objectName: "imageViewerStatus"
            anchors {
                horizontalCenter: parent.horizontalCenter
                bottom: parent.bottom
                bottomMargin: root.annotateMode
                    ? annotateCanvas.toolbarFootprint + Theme.space2 : Theme.space3
            }
            width: statusText.implicitWidth + Theme.space5
            height: root.statusText !== "" ? 22 : 0
            visible: height > 0
            radius: Theme.radiusControl
            color: root.statusIsError ? Theme.destructive : Theme.popover
            border.width: root.statusIsError ? 0 : 1
            border.color: Theme.line
            Text {
                id: statusText
                anchors.centerIn: parent
                text: root.statusText
                color: root.statusIsError ? Theme.primaryForeground : Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.ui2xs
                textFormat: Text.PlainText
            }
        }
    }

    Timer {
        id: statusTimer
        interval: 6000
        onTriggered: root.statusText = ""
    }
}
