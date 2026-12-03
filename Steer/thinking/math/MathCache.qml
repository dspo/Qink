pragma ComponentBehavior: Bound
import QtQuick

// 按需渲染队列（机制 B 后端）：MathDoc 在 cache miss 时发 renderRequested，
// 本组件离屏渲染 MathRenderItem 并 grab 回注 registerRendered。
// 每个 tex 常驻一个 MathRenderItem（避免切换 tex 时重建与 grab 竞争），
// 字号变化只改 fontSize 等稳定后抓图；首次建节点多等一拍。
// 接线方（wave 后续 Sheet 集成）在根级放置一个实例即可。
// 可见性（P3 泳道 G 实证修正）：root 必须 visible:false——offscreen 下
// 「窗口内可见但位于窗边界外」的实例 grab 落全黑图（scene graph 裁剪
// 路径），而隐藏子树 grab 走独立渲染通路、内容完整（mathvisual 内部
// 缓存对照实证）；grabToImage 不依赖可见性。
Item {
    id: root

    width: 400
    height: 160
    visible: false

    property var queue: []
    property var current: null
    property var items: ({})
    property var component: null
    property int counter: 0
    property var warmed: ({})

    readonly property var fontLoaders: [fontMain, fontMainBold, fontMainBoldItalic, fontMath,
        fontMathBoldItalic, fontAms, fontSize1, fontSize2, fontSize3, fontSize4]
    readonly property bool fontsReady: fontLoaders.every(loader => loader.status === FontLoader.Ready)
    readonly property bool fontsFailed: fontLoaders.some(loader => loader.status === FontLoader.Error)

    // 字体必须在 MathNode 创建前就绪（Text 度量在 FontLoader 完成前回落，
    // 见 MathBlock 同款注释）
    FontLoader { id: fontMain; source: "fonts/KaTeX_Main-Regular.ttf" }
    FontLoader { id: fontMainBold; source: "fonts/KaTeX_Main-Bold.ttf" }
    FontLoader { id: fontMainBoldItalic; source: "fonts/KaTeX_Main-BoldItalic.ttf" }
    FontLoader { id: fontMath; source: "fonts/KaTeX_Math-Italic.ttf" }
    FontLoader { id: fontMathBoldItalic; source: "fonts/KaTeX_Math-BoldItalic.ttf" }
    FontLoader { id: fontAms; source: "fonts/KaTeX_AMS-Regular.ttf" }
    FontLoader { id: fontSize1; source: "fonts/KaTeX_Size1-Regular.ttf" }
    FontLoader { id: fontSize2; source: "fonts/KaTeX_Size2-Regular.ttf" }
    FontLoader { id: fontSize3; source: "fonts/KaTeX_Size3-Regular.ttf" }
    FontLoader { id: fontSize4; source: "fonts/KaTeX_Size4-Regular.ttf" }

    Component.onCompleted: {
        component = Qt.createComponent(MathDoc.renderItemUrl)
        // 页面先 setHtml、本 Cache 后建：错过首波 renderRequested，补收
        MathDoc.replayPending()
    }

    Connections {
        target: MathDoc

        function onRenderRequested(tex, fontSize, display, dark) {
            root.queue.push({ "tex": tex, "size": fontSize, "display": display,
                              "dark": dark, "queuedAt": Date.now() })
            root.pump()
        }
    }

    function itemFor(tex) {
        if (items[tex])
            return items[tex]
        const index = Object.keys(items).length
        const item = component.createObject(root, {
                                                "x": 8 + (index % 2) * 180,
                                                "y": 24 + Math.floor(index / 2) * 48,
                                                "tex": tex,
                                                "fontSize": 16,
                                                "displayMode": false,
                                                "dark": false
                                            })
        if (!item) {
            console.log("CACHE_ITEM_FAIL " + tex)
            return null
        }
        items[tex] = item
        return item
    }

    function pump() {
        if (current !== null || queue.length === 0)
            return
        // 字体异步加载未就绪 / 载体组件晚就绪（创建波次竞争：applyDoc 首波
        // 早于本 Cache onCompleted）：请求留在队列，单拍重试补泵——不丢
        // 请求、不轮询风暴（60ms 步进至两条件就绪）
        if (!fontsReady || component === null || component.status !== Component.Ready) {
            retry.start()
            return
        }
        const job = queue.shift()
        const item = itemFor(job.tex)
        if (item === null)
            return
        job.freshItem = !warmed[job.tex]
        if (job.freshItem)
            warmed[job.tex] = true
        // 栅格渲染落整数像素档（叶级 Text.pixelSize 整数约束）：量化档 x.5
        // 进位到邻整数档，逻辑尺寸按量化值等比折算回注（见 grabCurrent）；
        // 字形色档随 job（dark 键维度，P3 泳道 G 续）
        item.fontSize = Math.round(job.size)
        item.displayMode = job.display
        item.dark = job.dark
        current = job
        settleTimer.interval = job.freshItem ? 300 : 120
        settleTimer.restart()
    }

    function grabCurrent() {
        if (current === null)
            return
        const item = items[current.tex]
        const rasterW = item.implicitWidth
        const rasterH = item.implicitHeight
        if (rasterW <= 0 || rasterH <= 0) {
            console.log("CACHE_RENDER_FAIL " + current.tex + "@" + current.size)
            current = null
            pump()
            return
        }
        const name = "ondemand_" + (++counter) + ".png"
        const job = current
        // 0.5px 档（P3 泳道 G）：raster 以邻整数档度量，逻辑尺寸按
        // 量化值/整数档 等比折算（整数档 ratio=1 行为不变）；3x 超采样
        // PNG 呈现时按量化逻辑尺寸 Image 缩放（SmoothPixmapTransform
        // 采样，不走 Scale 变换抓图路径——≥20px 变换抓图黑图缺陷见
        // MathDoc.h）。量化档布局与正文行度量一致，raster 仍 3 倍密度。
        const ratio = job.size / item.fontSize
        const logicalW = rasterW * ratio
        const logicalH = rasterH * ratio
        const target = Qt.size(Math.max(1, Math.round(rasterW * 3)),
                               Math.max(1, Math.round(rasterH * 3)))
        item.grabToImage(function(result) {
            const saved = result.saveToFile(MathDoc.cacheRootUrl + name)
            if (!saved) {
                console.log("CACHE_SAVE_FAIL " + name)
            } else {
                MathDoc.registerRendered(job.tex, job.size, job.display, job.dark,
                                         MathDoc.cacheRootUrl + name,
                                         logicalW, logicalH,
                                         item.mathBaseline * ratio,
                                         job.size * 0.25)
            }
            root.current = null
            root.pump()
        }, target)
    }

    Timer {
        id: settleTimer
        interval: 120
        onTriggered: root.grabCurrent()
    }

    // pump 门控（字体/载体组件）就绪重试：单拍步进，就绪后自然放行
    Timer {
        id: retry
        interval: 60
        onTriggered: root.pump()
    }
}
