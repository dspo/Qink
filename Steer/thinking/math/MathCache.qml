pragma ComponentBehavior: Bound
import QtQuick

// 按需渲染队列（机制 B 后端）：MathDoc 在 cache miss 时发 renderRequested，
// 本组件离屏渲染 MathRenderItem 并 grab 回注 registerRendered。
// 每个 tex 常驻一个 MathRenderItem（避免切换 tex 时重建与 grab 竞争），
// 字号变化只改 fontSize 等稳定后抓图；首次建节点多等一拍。
// 接线方（wave 后续 Sheet 集成）在根级放置一个实例即可。
Item {
    id: root

    width: 400
    height: 160
    visible: true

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

        function onRenderRequested(tex, fontSize, display) {
            root.queue.push({ "tex": tex, "size": fontSize, "display": display,
                              "queuedAt": Date.now() })
            root.pump()
        }
    }

    function itemFor(tex) {
        if (items[tex])
            return items[tex]
        if (!component || component.status !== Component.Ready) {
            console.log("CACHE_COMP_NOT_READY " + tex
                        + " status=" + (component ? component.status : -1)
                        + (component && component.status === Component.Error
                           ? " " + component.errorString() : ""))
            return null
        }
        const index = Object.keys(items).length
        const item = component.createObject(root, {
                                                "x": 8 + (index % 2) * 180,
                                                "y": 24 + Math.floor(index / 2) * 48,
                                                "tex": tex,
                                                "fontSize": 16,
                                                "displayMode": false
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
        if (!fontsReady) {
            console.log("CACHE_PUMP_WAIT_FONTS queue=" + queue.length)
            return
        }
        const job = queue.shift()
        const item = itemFor(job.tex)
        if (item === null) {
            pump()
            return
        }
        job.freshItem = !warmed[job.tex]
        if (job.freshItem)
            warmed[job.tex] = true
        // 0.5px 量化档直接落 fontSize（MathRenderItem.fontSize int：量化后
        // 非 x.0 即 x.5 → 取整进位由 grab 尺寸与逻辑尺寸分离消化）
        item.fontSize = Math.round(job.size)
        item.displayMode = job.display
        current = job
        settleTimer.interval = job.freshItem ? 300 : 120
        settleTimer.restart()
    }

    function grabCurrent() {
        if (current === null)
            return
        const item = items[current.tex]
        const width = item.implicitWidth
        const height = item.implicitHeight
        if (width <= 0 || height <= 0) {
            console.log("CACHE_RENDER_FAIL " + current.tex + "@" + current.size)
            current = null
            pump()
            return
        }
        const name = "ondemand_" + (++counter) + ".png"
        // 3x 超采样：行内 PNG 在 hidpi/任意字号下不糊；logical 尺寸单独登记
        const target = Qt.size(Math.max(1, Math.round(width * 3)),
                               Math.max(1, Math.round(height * 3)))
        const job = current
        item.grabToImage(function(result) {
            const saved = result.saveToFile(MathDoc.cacheRootUrl + name)
            if (!saved) {
                console.log("CACHE_SAVE_FAIL " + name)
            } else {
                MathDoc.registerRendered(job.tex, job.size, job.display,
                                         MathDoc.cacheRootUrl + name,
                                         width, height, item.mathBaseline,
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
}
