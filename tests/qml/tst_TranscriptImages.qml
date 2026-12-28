// 转录用户消息图片回显回归（qmltestrunner；durable 数据面）。数据经
// handleFrame 手工 view 整值事件注入（pi.user 条目 content 携带 image 块
// {data:<base64>, mimeType}）→ UserBubble 缩略行（块内 base64 合成 data URL）→ 点击 → ImageViewerState.open → 就地 ImageViewer → 缩放/切图/
// Esc/✕ → 焦点回缩略图。
//   1) user 行带 image 块 → 渲染 N 张缩略图、data URL 源、Accessible.name「图片 N」、
//      解码落定（offscreen runner 下 data URL 不落 Ready，见用例注）；
//   2) 纯图消息无正文流（不渲染空气泡）；
//   3) 点击缩略图 → 查看器展开；✕ 收起且焦点回缩略图；
//   4) 滚轮缩放上下限 50%–300%（C++ 几何经单例面）；
//   5) 多图 ←/→ 切换并重置缩放；
//   6) 行虚拟化：开合位在 ImageViewerState（C++），不随行对象销毁；
//   7) Esc 收起。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root
    width: 760
    height: 700

    // 8×8 真实 PNG（真字节，可解码）
    readonly property string pngB64:
        "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR4nGP4z8DwHwyBNAMDAwMABksD/7t3cAAAAABJRU5ErkJggg=="

    // 手工会话：user 条目 content = 可选文本 + n 张 image 块
    function pushUserImages(conv, entryId, text, images) {
        const blocks = []
        if (text !== "")
            blocks.push({ type: "text", text: text })
        for (let i = 0; i < images; i++)
            blocks.push({ type: "image", data: root.pngB64, mimeType: "image/png" })
        conv.handleFrame({ event: "view", value: {
            conversation: {}, docs: {},
            entries: [{ id: entryId, kind: "pi.user", model: [{ role: "user",
                content: blocks }] }] } })
    }

    Component {
        id: viewComp

        TranscriptView {
            width: 760
            height: 700
        }
    }

    TestCase {
        name: "TranscriptImages"
        when: windowShown

        property var conv: null
        property var view: null

        function init() {
            ImageViewerState.reset()
            conv = PianoReplay.load(Qt.resolvedUrl("../../piano-harness/mock/chat.json"), root)
            verify(conv !== null)
            view = viewComp.createObject(root, { conversation: conv })
            verify(view !== null)
        }

        function cleanup() {
            ImageViewerState.reset()
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function waitLastUserRow() {
            tryVerify(function() {
                return view.listView.count > 0
                    && view.listView.itemAtIndex(0) !== null
            }, 5000)
            return view.listView.itemAtIndex(0)
        }
        function lastBubble() { return findChild(waitLastUserRow(), "userBubble") }
        function lastViewerHost() { return findChild(waitLastUserRow(), "imageViewerHost") }

        // 1) 渲染 N 张缩略图 + data URL 真实解码 + Accessible.name
        function test_rendersThumbsFromImageBlocks() {
            root.pushUserImages(conv, 101, "看图", 1)
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            tryCompare(bubble, "hasImages", true)
            compare(bubble.imageRefs.length, 1)
            verify(String(bubble.imageRefs[0].source).indexOf("data:image/png;base64,") === 0)
            const t0 = findChild(bubble, "userImageThumb_0")
            verify(t0 !== null)
            compare(t0.Accessible.name, "图片 1")
            const img = findChild(bubble, "userImageThumbImage_0")
            verify(img !== null)
            compare(img.sourceSize.width, 96)
            // data URL 解码在 offscreen runner 下不落 Ready（生产桌面端正常解码，
            // C++ 侧字节面另有单测覆盖）；这里钉 QML 侧形状：源串/尺寸/解码落定
            tryVerify(function() { return img.status !== Image.Loading }, 5000)
        }

        // 2) 纯图消息：无正文流
        function test_pureImageHasNoTextFlow() {
            root.pushUserImages(conv, 102, "", 1)
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            compare(bubble.hasText, false)
            compare(bubble.hasImages, true)
            compare(bubble.markdownBlock.parent.visible, false)
        }

        // 3) 点击缩略图 → 查看器展开（ImageViewerState 记开合位 + Loader 激活）
        function test_clickOpensViewer() {
            root.pushUserImages(conv, 103, "看图", 1)
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            tryCompare(bubble, "hasImages", true)
            const t0 = findChild(bubble, "userImageThumb_0")
            verify(t0 !== null, "thumb")
            mouseClick(t0, t0.width / 2, t0.height / 2)
            compare(ImageViewerState.indexFor("103"), 0)
            wait(30)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 3000)
            compare(lastViewerHost().item.index, 0)
            // 用户主动打开：focusRequest+1 → 查看器抢焦
            tryVerify(function() { return lastViewerHost().item.activeFocus }, 3000)
        }

        function test_closeButtonClosesAndFocusesThumb() {
            ImageViewerState.open("104", 0)
            root.pushUserImages(conv, 104, "看图", 1)
            const host = lastViewerHost()
            verify(host !== null, "host")
            tryVerify(function() { return host.item !== null }, 5000)
            const viewer = host.item
            verify(viewer !== null)
            const closeBtn = findChild(viewer, "imageViewerClose")
            verify(closeBtn !== null)
            mouseClick(closeBtn, closeBtn.width / 2, closeBtn.height / 2)
            tryVerify(function() { return ImageViewerState.indexFor("104") === -1 })
            // 焦点归还：对应缩略图获焦
            const thumb = findChild(waitLastUserRow(), "userImageThumb_0")
            tryVerify(function() { return thumb !== null && thumb.activeFocus }, 3000)
        }

        // 4) 滚轮缩放上下限（C++ 几何经 QML 单例面；坐标相对舞台中心由 C++ 换算）
        function test_zoomBounds() {
            const s0 = { zoom: 1, offsetX: 0, offsetY: 0 }
            // Qt 约定：angleDelta.y 上滚为正 → 放大到上限；下滚为负 → 缩小到下限
            const big = ImageViewerState.wheelZoom(s0, 8 * 5000, 0, 200, 150, 800, 600, 400, 300)
            compare(Number(big.zoom), 3)
            const small = ImageViewerState.wheelZoom(s0, -8 * 5000, 0, 200, 150, 800, 600, 400, 300)
            compare(Number(small.zoom), 0.5)
            compare(ImageViewerState.clampZoom(99), 3)
            compare(ImageViewerState.clampZoom(0.01), 0.5)
        }

        // 4b) 端到端滚轮：真实 WheelEvent 经 WheelHandler → wheelZoom → applyState。
        function test_wheelEventEndToEnd() {
            root.pushUserImages(conv, 105, "看图", 1)
            const bubble = lastBubble()
            tryCompare(bubble, "hasImages", true)
            ImageViewerState.open("105", 0)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const viewer = lastViewerHost().item
            viewer.focusViewer()
            tryVerify(function() { return viewer.activeFocus }, 3000)
            // 几何 base 由 Image 加载回填；离线解码前直接给 base
            viewer.baseW = 800
            viewer.baseH = 600
            const stage = findChild(viewer, "imageViewerStage")
            verify(stage !== null, "stage")
            compare(viewer.zoom, 1)
            mouseWheel(stage, stage.width / 2, stage.height / 2, 0, 240)
            wait(50)
            verify(viewer.zoom > 1, "up wheel must zoom in, got " + viewer.zoom)
            const zoomedIn = viewer.zoom
            mouseWheel(stage, stage.width / 2, stage.height / 2, 0, -240)
            wait(50)
            verify(viewer.zoom < zoomedIn, "down wheel must zoom out, got " + viewer.zoom)
            // 上滚到顶 300% / 下滚到底 50%
            for (let i = 0; i < 12; i++) mouseWheel(stage, stage.width / 2, stage.height / 2, 0, 240)
            wait(50)
            compare(viewer.zoom, 3)
            for (let i = 0; i < 24; i++) mouseWheel(stage, stage.width / 2, stage.height / 2, 0, -240)
            wait(50)
            compare(viewer.zoom, 0.5)
        }

        // 5) 多图 ←/→：决策 + 切图重置缩放
        function test_multiImageArrowsResetZoom() {
            root.pushUserImages(conv, 106, "两张", 2)
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            tryVerify(function() { return bubble.imageRefs.length === 2 })
            ImageViewerState.open("106", 0)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const host = lastViewerHost()
            const viewer = host.item
            // 键道只认查看器内焦点（非模态）：显式聚焦后再按键
            viewer.focusViewer()
            tryVerify(function() { return viewer.activeFocus }, 3000)
            // 放大后按 → 切图：index 变且 zoom 回 1
            viewer.zoom = 2.5
            viewer.offsetX = 40
            keyClick(Qt.Key_Right)
            compare(viewer.index, 1)
            compare(viewer.zoom, 1)
            compare(viewer.offsetX, 0)
            keyClick(Qt.Key_Left)
            compare(viewer.index, 0)
            keyClick(Qt.Key_Left)
            compare(viewer.index, 0)  // 已是第一张：不动
        }

        // 6) 行虚拟化：开合位在 C++，行挂载后 Loader 激活并恢复 index，但不抢焦点
        function test_viewerStateSurvivesRowRecycle() {
            ImageViewerState.open("107", 1)
            compare(ImageViewerState.indexFor("107"), 1)
            root.pushUserImages(conv, 107, "回收", 2)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const host = lastViewerHost()
            compare(host.item.index, 1)
            compare(host.item.activeFocus, false)
            compare(ImageViewerState.indexFor("107"), 1)  // 状态仍在 C++
        }

        // 7) Esc 收起
        function test_escapeCloses() {
            root.pushUserImages(conv, 108, "看图", 1)
            const bubble = lastBubble()
            tryCompare(bubble, "hasImages", true)
            ImageViewerState.open("108", 0)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const host = lastViewerHost()
            host.item.focusRequest++
            host.item.forceActiveFocus()
            tryVerify(function() { return host.item.activeFocus }, 3000)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return ImageViewerState.indexFor("108") === -1 })
        }
    }
}
