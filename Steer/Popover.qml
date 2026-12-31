pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 非菜单弹层基座（模型清单、用量气泡等「面板型」浮层）：popover 底板、内衬、外点
// 与 Esc 收起、持焦（Esc 收起与面板内搜索框的前提），外加触发钮锚定弹出。
//
// 锚定（popupAttachedTo）：parent 即触发钮，右缘对齐（面板比钮宽，向左展开；越窗
// 侧移由 Popup 边界重定位兜底），下方放得下贴其底缘、否则翻到上方（选边见
// PopupAnchor）；高度随内容、按选定侧净空封顶（封顶后
// 面板内列表自滚）。x/y/height 是绑定而非开弹时一次性赋值——开态内容增减高度
//（切来源、过滤）时，上翻面板底缘仍钉在触发钮顶缘。
Popup {
    id: root

    // 触发钮（popupAttachedTo 写入；即 Popup.parent，x/y 相对它）
    property Item anchor: null
    property real gap: Theme.space2
    // 开态几何快照（popupAttachedTo / anchor 几何变化时刷新）：触发钮场景顶边、
    // 场景左右坐标与窗口高。窗口尺寸取开弹瞬间——开态中窗口缩放致越界的余量由
    // Popup 边界重定位兜底。
    property real anchorTop: 0
    property real anchorSceneX: 0
    property real anchorSceneY: 0
    property real windowHeight: 0
    // 无障碍名：内容宿主承 Dialog 语义壳（Popup 自身不是 Item，Accessible 只能挂
    // 内容侧），读屏开弹即报「对话框 + 名」；内层内容件自持 List / Grouping 等语义
    property string accessibleName: ""
    // 派生内容落进内容宿主。宿主用 Pane（隐尺寸随内容）而非替换 contentItem：
    // Popup 默认内容根是跟踪子项隐尺寸的 QQuickContentItem，换成自定义 Item 后
    // 弹层隐高就不再随内容增减（开态切来源 / 过滤时不伸缩）
    default property alias content: host.contentData

    readonly property bool opensAbove: PopupAnchor.opensAbove(
        implicitHeight, anchorTop, anchor ? anchor.height : 0, gap, windowHeight)
    // 选定侧净空（再扣 margins——Popup 边界重定位按 margins 留白，高度帽与之同口径）
    readonly property real sideRoom: Math.max(0, (opensAbove
        ? PopupAnchor.roomAbove(anchorTop, gap)
        : PopupAnchor.roomBelow(anchorTop, anchor ? anchor.height : 0, gap, windowHeight)) - margins)

    padding: Theme.space3
    // 非负 margins：越窗时由 Popup 边界重定位兜底（选边已由 popupAttachedTo 先行判定）
    margins: Theme.space2
    // 触发钮内按压不自动收起（交给钮的 clicked 做开关切换）；其余外点与 Esc 收起
    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent
    focus: true

    parent: anchor
    // 右缘对齐触发钮（越窗侧移由 Popup 边界重定位兜底）。按最终场景坐标取整：
    // 只 round 相对 x 在 trigger 场景坐标为分数时仍会落在分数像素。
    x: anchor ? Math.round(anchorSceneX + anchor.width - width) - anchorSceneX : 0
    // 上翻时底缘钉在触发钮顶缘：高度变化向上生长，不盖触发钮
    y: anchor ? (opensAbove
        ? Math.round(anchorSceneY - gap - height) - anchorSceneY
        : Math.round(anchorSceneY + anchor.height + gap) - anchorSceneY) : 0
    // 宽度/高度也取整到逻辑像素（内容隐尺寸可能是 TextMetrics 小数）
    width: Math.max(0, Math.round(implicitWidth))
    height: Math.max(0, Math.round(Math.min(implicitHeight, sideRoom)))

    enter: Transition {
        NumberAnimation {
            property: "opacity"
            from: 0.85
            to: 1
            duration: Theme.motionFast
            easing.type: Easing.OutQuad
        }
    }

    background: PopoverPlate {
        open: root.visible
    }

    // 内容宿主：Dialog 语义壳 + 随内容的隐尺寸（底板 / 内衬归 Popup，这里全清零）
    Pane {
        id: host

        anchors.fill: parent
        padding: 0
        background: null
        Accessible.role: Accessible.Dialog
        Accessible.name: root.accessibleName
    }

    function refreshAnchorScene() {
        if (!anchor) return
        const scene = anchor.mapToItem(null, 0, 0)
        root.anchorTop = scene.y
        root.anchorSceneX = scene.x
        root.anchorSceneY = scene.y
        root.windowHeight = anchor.Window.height
    }

    Connections {
        target: root.anchor
        function onXChanged() { root.refreshAnchorScene() }
        function onYChanged() { root.refreshAnchorScene() }
        function onWidthChanged() { root.refreshAnchorScene() }
        function onHeightChanged() { root.refreshAnchorScene() }
    }

    // 触发钮锚定弹出：快照开态几何 → 以触发钮为 parent 打开（x/y/height 由绑定落位）
    function popupAttachedTo(anchorItem: Item, gapPx: real) {
        root.anchor = anchorItem
        root.gap = gapPx
        root.refreshAnchorScene()
        open()
    }
}
