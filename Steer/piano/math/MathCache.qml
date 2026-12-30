pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 按需渲染队列（机制 B 后端）：MathDoc 在 cache miss 时发 renderRequested，
// 本组件离屏渲染 MathRenderItem 并 grab 回注 registerRendered。
// 每个 tex 常驻一个 MathRenderItem（避免切换 tex 时重建与 grab 竞争），
// 字号变化只改 fontSize 等稳定后抓图；首次建节点多等一拍。
// 接线方（wave 后续 Sheet 集成）在根级放置一个实例即可。
// 可见性（P3 泳道 G 实证修正）：root 必须 visible:false——offscreen 下
// 「窗口内可见但位于窗边界外」的实例 grab 落全黑图（scene graph 裁剪
// 路径），而隐藏子树 grab 走独立渲染通路、内容完整（mathvisual 内部
// 缓存对照实证）；grabToImage 不依赖可见性。
//
// 唯一 renderer（D-601）：每条助手消息的 StreamHostMarkdown 各挂一实例时，
// 只允许首个完成注册者服务全局队列（MathDoc.acquireRenderer 重复注册
// 拒绝），败者不订阅不泵不补发——消 N× 广播重复渲染；胜者注销（随消息
// 行销毁）后 rendererChanged 广播，闲置实例 callLater 竞争接管。
Item {
    id: root

    // 常驻载体上限（I-605 LRU）：超限淘汰最久未用的 MathRenderItem，
    // 长转录区 tex 多样性不再线性堆驻内存
    readonly property int maxItems: 64
    // 门控重试上限（I-603 停 60ms 永动）：字体装载/载体组件就绪等待按
    // 60ms 步进计次，耗尽即放弃队列并 reject（占位保持，后续可重发）
    readonly property int maxGateRetries: 50
    // 单任务失败重试上限（载体创建/空栅格/落盘失败共用；耗尽 reject 回执）
    readonly property int maxJobTries: 3

    property var queue: []
    property var current: null
    // 原型安全容器（I-604）：tex 作键可取 "__proto__"/"constructor" 等
    // 危险键名，普通 {} 会撞 Object.prototype——null-prototype 隔离
    property var items: Object.create(null)
    property var warmed: Object.create(null)
    property var lastUse: Object.create(null)
    property int useClock: 0
    property var component: null
    property int gateRetries: 0

    // 唯一 renderer 归属（D-601）：MathDoc.renderer 与自身同指即在位
    readonly property bool ownsRender: MathDoc.renderer === root

    readonly property var fontLoaders: [fontMain, fontMainBold, fontMainBoldItalic, fontMath,
        fontMathBoldItalic, fontAms, fontSize1, fontSize2, fontSize3, fontSize4]
    readonly property bool fontsReady: fontLoaders.every(loader => loader.status === FontLoader.Ready)
    readonly property bool fontsFailed: fontLoaders.some(loader => loader.status === FontLoader.Error)
    // 字体集合稳定（全部 Ready/Error 落定）：Error 存在时不再等，降级渲染
    readonly property bool fontsSettled: fontLoaders.every(loader => loader.status === FontLoader.Ready
        || loader.status === FontLoader.Error)

    width: 400
    height: 160
    visible: false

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

    Component.onCompleted: MathDoc.acquireRenderer(root)
    Component.onDestruction: MathDoc.releaseRenderer(root)

    onOwnsRenderChanged: {
        if (!ownsRender)
            return
        // 胜者职责：建载体 + 补收错过的首波 renderRequested（页面先
        // setHtml、本 Cache 后建）；败者不 replay（消 N× 补发风暴）
        component = Qt.createComponent(MathDoc.renderItemUrl)
        MathDoc.replayPending()
        pump()
    }

    Connections {
        target: MathDoc

        function onRenderRequested(tex, fontSize, display, dark) {
            if (!root.ownsRender)
                return
            root.queue.push({ "tex": tex, "size": fontSize, "display": display,
                              "dark": dark, "queuedAt": Date.now(), "tries": 0 })
            root.pump()
        }

        // 胜者注销后闲置实例再竞争（同一拍 callLater，先到先得）
        function onRendererChanged() {
            if (root.ownsRender || MathDoc.renderer !== null)
                return
            Qt.callLater(function () {
                if (MathDoc.renderer === null)
                    MathDoc.acquireRenderer(root)
            })
        }
    }

    function itemFor(tex) {
        const existing = items[tex]
        if (existing) {
            lastUse[tex] = ++useClock
            return existing
        }
        if (Object.keys(items).length >= maxItems)
            evictOldest()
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
        lastUse[tex] = ++useClock
        return item
    }

    // LRU 淘汰（I-605）：最久未用载体销毁出驻；warmed 保留（重入走短稳定拍）
    function evictOldest() {
        let oldestTex = null
        let oldestUse = Infinity
        for (const tex of Object.keys(items)) {
            const used = lastUse[tex] !== undefined ? lastUse[tex] : 0
            if (used < oldestUse) {
                oldestUse = used
                oldestTex = tex
            }
        }
        if (oldestTex === null)
            return
        items[oldestTex].destroy()
        delete items[oldestTex]
        delete lastUse[oldestTex]
    }

    function pump() {
        if (!ownsRender || current !== null || queue.length === 0)
            return
        // 字体集合未稳定 / 载体组件晚就绪（创建波次竞争：applyDoc 首波
        // 早于本 Cache onCompleted）：请求留在队列，60ms 步进有限重试
        //（I-603：计次封顶放弃并 reject，停永动）；字体 Error 视为已稳定
        //（降级渲染，Text 回落系统字体）
        if (!fontsSettled || component === null || component.status !== Component.Ready) {
            if (component !== null && component.status === Component.Error) {
                giveUpQueue("component error")
                return
            }
            gateRetries++
            if (gateRetries > maxGateRetries) {
                giveUpQueue("gate retries exhausted")
                return
            }
            retry.start()
            return
        }
        gateRetries = 0
        const job = queue.shift()
        const item = itemFor(job.tex)
        if (item === null) {
            failJob(job, "item create fail")
            return
        }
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
        const job = current
        const item = items[job.tex]
        const rasterW = item ? item.implicitWidth : 0
        const rasterH = item ? item.implicitHeight : 0
        // NaN 守卫（I-604）：!(x > 0) 一并拦下 NaN/undefined/非正数
        if (!(rasterW > 0) || !(rasterH > 0)) {
            console.log("CACHE_RENDER_FAIL " + job.tex + "@" + job.size)
            current = null
            failJob(job, "empty raster")
            return
        }
        // PNG 键级固定文件名（I-605）：同键重渲染覆写同一文件（键相同产物
        // 确定），落盘文件数有界；旧递增计数命名遗留由 MathDoc 过期清理回收
        const name = "ondemand_" + MathDoc.cacheFileKey(job.tex, job.size, job.display, job.dark)
            + ".png"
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
                root.current = null
                root.failJob(job, "save fail")
                return
            }
            MathDoc.registerRendered(job.tex, job.size, job.display, job.dark,
                                     MathDoc.cacheRootUrl + name,
                                     logicalW, logicalH,
                                     item.mathBaseline * ratio,
                                     job.size * 0.25)
            root.current = null
            root.pump()
        }, target)
    }

    // 单任务失败（I-603 三错误路径）：有限回队重试，耗尽 rejectPending 回执
    //（占位保持、pending 集合不堵死），并由 retry 单拍续泵下一任务
    function failJob(job, reason) {
        job.tries++
        if (job.tries > maxJobTries) {
            console.log("CACHE_JOB_GIVEUP " + reason + " " + job.tex + "@" + job.size)
            MathDoc.rejectPending(job.tex, job.size, job.display, job.dark)
            retry.start()
            return
        }
        queue.unshift(job)
        retry.start()
    }

    // 门控放弃（I-603 停 60ms 永动）：整队 reject + 定时器停拍；
    // 占位保持，后续 setHtml 可对该批键重新发起请求
    function giveUpQueue(reason) {
        console.log("CACHE_GATE_GIVEUP " + reason + " dropped=" + queue.length)
        retry.stop()
        settleTimer.stop()
        while (queue.length > 0) {
            const job = queue.shift()
            MathDoc.rejectPending(job.tex, job.size, job.display, job.dark)
        }
        gateRetries = 0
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
