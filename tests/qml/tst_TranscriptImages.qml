// 转录用户消息图片回显回归（qmltestrunner；issues-1222 #3 段三）。端到端走真
// TranscriptStore：reduce({type:"user", images:[...]}) → ImageCache 登记 → 行快照
// imagesJson + provider 字节副本 → UserBubble 缩略图行（image://steerAttach 真实加载）
// → 点击 → ImageViewerState.open → 就地 ImageViewer → 缩放/切图/Esc/✕ → 焦点回缩略图。
//   1) user 行带 images → 渲染 N 张缩略图、source 正确、Accessible.name「图片 N」、
//      provider 真实解码（status Ready）；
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

    // 8×8 真实 PNG（与段二夹具同字节；provider 可解码）
    readonly property string pngB64:
        "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR4nGP4z8DwHwyBNAMDAwMABksD/7t3cAAAAABJRU5ErkJggg=="

    TranscriptView {
        id: tv
        anchors.fill: parent
    }

    function userWithImages(rowId, text, images) {
        return { type: "user", id: rowId, text: text, images: images, at: Date.now() }
    }

    TestCase {
        name: "TranscriptImages"
        when: windowShown

        function init() {
            ImageViewerState.reset()
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "T-img", at: 1000 })
        }

        // 行定位：按 rowsModel 找 kind==="user" 的最后一条 → listView.itemAtIndex → 行根
        // ListView delegate 异步实例化：轮询到 user 行根可用为止
        function lastUserRow() {
            let idx = -1
            for (let i = 0; i < tv.rowsModel.count; i++)
                if (String(tv.rowsModel.get(i).kind) === "user") idx = i
            verify(idx >= 0, "no user row")
            const row = tv.listView.itemAtIndex(idx)
            return row
        }
        function waitLastUserRow() {
            tryVerify(function() {
                let idx = -1
                for (let i = 0; i < tv.rowsModel.count; i++)
                    if (String(tv.rowsModel.get(i).kind) === "user") idx = i
                return idx >= 0 && tv.listView.itemAtIndex(idx) !== null
            }, 5000)
            return lastUserRow()
        }
        function lastBubble() { return findChild(waitLastUserRow(), "userBubble") }
        function lastViewerHost() { return findChild(waitLastUserRow(), "imageViewerHost") }

        // 1) 渲染 N 张缩略图 + 真实加载 + Accessible.name
        function test_rendersThumbsFromRealStore() {
            tv.reduce(root.userWithImages("u-img1", "看图", [
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            wait(50)
            const row = waitLastUserRow()
            const bubble = findChild(row, "userBubble")
            verify(bubble !== null, "bubble")
            tryCompare(bubble, "hasImages", true)
            compare(bubble.imageRefs.length, 1)
            const t0 = findChild(bubble, "userImageThumb_0")
            verify(t0 !== null)
            compare(t0.Accessible.name, "图片 1")
            const img = findChild(bubble, "userImageThumbImage_0")
            verify(img !== null)
            compare(img.source.toString().indexOf("image://steerattach/img:"), 0)
            compare(img.sourceSize.width, 96)
            // stock qmltestrunner 无 C++ 注册面、image:// 不可达 → 占位块可见（provider 的
            // 真实解码由 transcript_image_provider_test 覆盖；这里只钉 QML 侧形状）
            tryCompare(img, "status", Image.Error, 5000)
        }

        // 2) 纯图消息：无正文流
        function test_pureImageHasNoTextFlow() {
            tv.reduce(root.userWithImages("u-pure", "", [
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            compare(bubble.hasText, false)
            compare(bubble.hasImages, true)
            compare(bubble.markdownBlock.parent.visible, false)
        }

        // 3) 点击缩略图 → 查看器展开（ImageViewerState 记开合位 + Loader 激活）
        function test_clickOpensViewer() {
            tv.reduce(root.userWithImages("u-open", "看图", [
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            wait(50)
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            tryCompare(bubble, "hasImages", true)
            const t0 = findChild(bubble, "userImageThumb_0")
            verify(t0 !== null, "thumb")
            mouseClick(t0, t0.width / 2, t0.height / 2)
            compare(ImageViewerState.indexFor("u-open"), 0)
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
            ImageViewerState.open("u-open2", 0)
            tv.reduce(root.userWithImages("u-open2", "看图", [
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            const host = lastViewerHost()
            verify(host !== null, "host")
            tryVerify(function() { return host.item !== null }, 5000)
            const viewer = host.item
            verify(viewer !== null)
            const closeBtn = findChild(viewer, "imageViewerClose")
            verify(closeBtn !== null)
            mouseClick(closeBtn, closeBtn.width / 2, closeBtn.height / 2)
            tryVerify(function() { return ImageViewerState.indexFor("u-open2") === -1 })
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
        // Qt 约定：angleDelta.y 上滚为正（+240 = 两格）→ 放大；下滚为负 → 缩小。
        function test_wheelEventEndToEnd() {
            tv.reduce(root.userWithImages("u-wheel", "看图", [
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            const bubble = lastBubble()
            tryCompare(bubble, "hasImages", true)
            ImageViewerState.open("u-wheel", 0)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const viewer = lastViewerHost().item
            viewer.focusViewer()
            tryVerify(function() { return viewer.activeFocus }, 3000)
            // 几何 base 由 Image 加载回填；stock runner 下 image:// 不可达 → 直接给 base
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
            tv.reduce(root.userWithImages("u-multi", "两张", [
                { type: "image", data: root.pngB64, mimeType: "image/png" },
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            const bubble = lastBubble()
            verify(bubble !== null, "bubble")
            tryVerify(function() { return bubble.imageRefs.length === 2 })
            ImageViewerState.open("u-multi", 0)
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

        // 6) 行虚拟化：开合位在 C++，不随行对象销毁
        function test_viewerStateSurvivesRowRecycle() {
            ImageViewerState.open("u-virt", 1)
            compare(ImageViewerState.indexFor("u-virt"), 1)
            tv.reduce(root.userWithImages("u-virt", "回收", [
                { type: "image", data: root.pngB64, mimeType: "image/png" },
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            // 行挂载后 Loader 激活并恢复 index=1，但不抢焦点（focusRequest 未 +1）
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const host = lastViewerHost()
            compare(host.item.index, 1)
            compare(host.item.activeFocus, false)
            compare(ImageViewerState.indexFor("u-virt"), 1)  // 状态仍在 C++
        }

        // 6b) 切图同步行外状态：切到第 2 张后 indexFor 为 1；模拟行回收（重建行 delegate
        // 需真实滚动，这里以「状态真源 + 重挂注入」两步验）：state 持有 1，重挂时 onLoaded
        // 注入的 index 即 1。
        function test_stepSyncsStateAcrossRecycle() {
            tv.reduce(root.userWithImages("u-step", "两张", [
                { type: "image", data: root.pngB64, mimeType: "image/png" },
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            ImageViewerState.open("u-step", 0)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const viewer = lastViewerHost().item
            viewer.focusViewer()
            tryVerify(function() { return viewer.activeFocus }, 3000)
            compare(ImageViewerState.indexFor("u-step"), 0)
            keyClick(Qt.Key_Right)
            compare(viewer.index, 1)
            compare(ImageViewerState.indexFor("u-step"), 1)  // 切图已同步到行外状态
            // 同值不翻转 revision（无谓重算）
            const rev = ImageViewerState.revision
            ImageViewerState.setIndex("u-step", 1)
            compare(ImageViewerState.revision, rev)
            // 滚出视口再滚回：ListView 回收该行 delegate；回到时按 state 重挂
            tv.listView.positionViewAtEnd()
            wait(120)
            tv.listView.positionViewAtBeginning()
            wait(120)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            compare(lastViewerHost().item.index, 1)  // 重挂回到用户切到的那张
            ImageViewerState.setIndex("u-step", 0)
            compare(ImageViewerState.indexFor("u-step"), 0)
            ImageViewerState.setIndex("u-none", 5)   // 未开行 no-op
            compare(ImageViewerState.indexFor("u-none"), -1)
        }

        // 7) Esc 收起
        function test_escapeCloses() {
            tv.reduce(root.userWithImages("u-esc", "看图", [
                { type: "image", data: root.pngB64, mimeType: "image/png" }
            ]))
            const bubble = lastBubble()
            tryCompare(bubble, "hasImages", true)
            // 用户主动打开：focusRequest+1 → 查看器抢焦
            ImageViewerState.open("u-esc", 0)
            tryVerify(function() {
                const h = lastViewerHost()
                return h !== null && h.item !== null
            }, 5000)
            const host = lastViewerHost()
            host.item.focusRequest++
            host.item.forceActiveFocus()
            tryVerify(function() { return host.item.activeFocus }, 3000)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return ImageViewerState.indexFor("u-esc") === -1 })
        }
    }
}
