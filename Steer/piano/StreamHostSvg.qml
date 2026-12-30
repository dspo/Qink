pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// Host svg fence for StreamDown：```svg 围栏经 StreamBlockView 的 svgComponent 槽
// 选中本件。模型写的 SVG 按图片嵌入（pi-app 同款安全模型：图片里的 SVG 是平台级
// 沙箱——不执行脚本、不加载外部资源、不响应交互，所以这里不做任何过滤）。
// 围栏未闭合（Incomplete）或流式中不出图，按代码块显示源码。
Item {
    id: root

    property StreamBlockView host: null
    property string source: host ? host.text : ""
    property bool incomplete: host ? host.incomplete : false
    property bool streaming: host ? host.streaming : false
    property bool dark: host ? host.dark : false
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    // StreamBlockView 对所有宿主统一注入选区控制器。图片本身无文本选区。
    property QtObject selectionController: null
    width: host ? host.width : 0

    // 出图条件：围栏闭合且非流式
    readonly property bool renderable: root.source !== "" && !root.incomplete && !root.streaming
    // 图片加载成功才显示；失败（非法 SVG）回落源码，不留破图
    readonly property bool imageReady: root.renderable && image.status === Image.Ready

    implicitWidth: width
    // 容器高度跟图片的实际显示高度走（图片按宽度等比缩放后不再是固有高度）。
    // 用固有高度会让容器比图片矮，下面的内容叠到图上。
    implicitHeight: root.imageReady ? image.height + 16 : fallback.implicitHeight

    // SVG 源码 → data URL（百分号编码，与 pi-app toSvgImage 同构）
    readonly property url imageUrl: root.renderable
        ? "data:image/svg+xml;charset=utf-8," + encodeURIComponent(root.source)
        : ""

    // SVG 固有宽高比：优先 viewBox，其次 width/height 属性；取不到时按 0 处理
    // （此时不设 sourceSize，退回图片自身固有尺寸）。
    function _svgAspect(src) {
        const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(src)
        if (vb !== null) return Number(vb[2]) / Number(vb[1]) || 0
        const w = /\bwidth\s*=\s*["']([\d.]+)/.exec(src)
        const h = /\bheight\s*=\s*["']([\d.]+)/.exec(src)
        if (w !== null && h !== null) return Number(h[1]) / Number(w[1]) || 0
        return 0
    }
    readonly property real svgAspect: root._svgAspect(root.source)
    // 2× 超采样：按显示宽度的两倍栅格化，避免按固有小尺寸渲染后被放大发虚
    readonly property int targetWidth: Math.max(1, Math.ceil(Math.max(root.width, 1) * 2))

    Image {
        id: image
        visible: root.imageReady
        x: 0
        y: 8
        width: root.width
        // 高度按 SVG 固有宽高比随宽度等比缩放；不设高度时 Image 高度为 0，
        // 图片已加载也画不出来（白屏的根因）
        height: root.svgAspect > 0 ? image.width * root.svgAspect
            : (image.implicitWidth > 0 ? image.width * image.implicitHeight / image.implicitWidth : 0)
        source: root.imageUrl
        sourceSize.width: root.svgAspect > 0 ? root.targetWidth : 0
        sourceSize.height: root.svgAspect > 0
            ? Math.max(1, Math.ceil(root.targetWidth * root.svgAspect)) : 0
        fillMode: Image.PreserveAspectFit
        asynchronous: false
        cache: false
        Accessible.role: Accessible.Graphic
        Accessible.name: qsTr("SVG 图")
    }

    // 未闭合 / 流式 / 加载失败：源码回落（代码卡片同款 StreamHostCode）
    Loader {
        id: fallback
        visible: !root.imageReady
        active: !root.imageReady
        width: root.width
        sourceComponent: fallbackComp
        // Loader.item 静态类型未知（StreamHostCode.host 须显式注入）
        // qmllint disable missing-property
        onLoaded: item.host = root.host
        // qmllint enable missing-property
    }

    Component {
        id: fallbackComp
        StreamHostCode {}
    }
}
