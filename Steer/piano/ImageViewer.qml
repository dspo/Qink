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
//   - 不做标注 / 编辑 / 下载。
pragma ComponentBehavior: Bound
import QtQuick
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

    // 键道（只认查看器内焦点）：决策在 C++（viewerKeyAction），此处只分派
    function handleKey(event) {
        const action = ImageViewerState.viewerKeyAction(event.key, root.index, root.refs.length)
        if (action === "none") return
        if (action === "close") root.closeRequested(root.index)
        else root.step(action === "prev" ? -1 : 1)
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
        // 滚轮缩放：无需修饰键，指针锚定（坐标相对舞台中心）
        WheelHandler {
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: (ev) => {
                root.applyState(ImageViewerState.wheelZoom(
                    { zoom: root.zoom, offsetX: root.offsetX, offsetY: root.offsetY },
                    ev.angleDelta.y, ev.pixelDelta.y, ev.x, ev.y,
                    root.baseW, root.baseH, stage.width, stage.height))
                ev.accepted = true
            }
        }
        // 拖拽平移：只在溢出时；cursor 仅溢出时 OpenHand/ClosedHand
        // id 不与 MouseArea.drag 属性同名（qmllint id-shadows-member）
        MouseArea {
            id: panArea
            anchors.fill: parent
            enabled: root.pannable
            cursorShape: root.pannable ? (pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor)
                : Qt.ArrowCursor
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
    }
}
