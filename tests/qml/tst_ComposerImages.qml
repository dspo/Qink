// composer 粘贴图片回归（qmltestrunner）。
//   1) 注入图片后附件条出现、条目 ready、纯图 hasDraft 为真；
//   2) compose 携协议形 images（ImageInput：{dataBase64, mimeType} 两键，无展示字段）；
//   3) 移除 / 发送后清空；
//   4) 8 张帽：第 9 张拒；
//   5) 缩略图不越卡宽（Flow 在宽帽内排布）；
//   6) 非 ready 附件拦发送：preparing / failed 拦下 + 内联提示；
//   7) 图文混贴：图片入附件、文本照常插入（arbitratePaste 表格文本规则在 C++ 测试）。
// 注入缝：attacher（objectName composerAttacher）.addFromPath(本地 PNG)——QML 侧无法
// 构造 QImage / 不能写剪贴板，文件路径是可造夹具（fixtures/tiny8.png）；图文混贴
// 剪贴板快照经 SteerTest.ClipboardFixture（tests/support，仅 qmltest runner 注册）。
// Phase 1：能力门控恒放行（PianoModelModel 无 input 模态角色），compose 的 images
// 为 piano 协议形（base64 → dataBase64 键）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer
import SteerTest 1.0

Item {
    id: root
    width: 720
    height: 600

    Composer {
        id: comp
        width: 680
        anchors.bottom: parent.bottom
    }

    SignalSpy { id: composeSpy; target: comp; signalName: "compose" }

    readonly property url pngUrl: Qt.resolvedUrl("fixtures/tiny8.png")
    function pngPath() { return String(pngUrl).replace(/^file:\/\//, "") }
    function attacher(tc) { return tc.findChild(comp, "composerAttacher") }
    function strip(tc) { return tc.findChild(comp, "composerImageStrip") }
    function hint(tc) { return tc.findChild(comp, "composerGateHint") }
    function settled(tc, a) {
        for (let i = 0; i < a.images.length; i++) {
            const s = String(a.images[i].state)
            if (s !== "ready" && s !== "failed") return false
        }
        return true
    }
    function waitSettled(tc, a) {
        tc.tryVerify(function() { return settled(tc, a) }, 5000)
    }

    TestCase {
        name: "ComposerImages"
        when: windowShown

        function init() {
            composeSpy.clear()
            ClipboardFixture.clear()
            const a = attacher(this)
            if (a) a.clear()
            comp.clearDraft()
        }

        // 1) 注入后附件条出现、ready、纯图 hasDraft 为真
        function test_attach_showsStrip_andPureImageHasDraft() {
            const a = attacher(this)
            verify(a !== null)
            compare(a.images.length, 0)
            compare(strip(this).visible, false)
            compare(comp.hasDraft, false)
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            compare(a.images.length, 1)
            compare(String(a.images[0].state), "ready")
            compare(String(a.images[0].mimeType), "image/png")
            compare(Number(a.images[0].width), 8)
            verify(String(a.images[0].thumb).length > 0)
            // 附件条出现且占位；纯图无文本 hasDraft 为真（可发）
            compare(strip(this).visible, true)
            compare(strip(this).images.length, 1)
            compare(comp.hasDraft, true) // 纯图无文本：hasDraft 由附件撑起
        }

        // 2) compose 携协议形 images：{dataBase64, mimeType} 两键，无展示字段
        function test_composeCarriesProtocolShapeImages() {
            const a = attacher(this)
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            comp.insertText("看这张")
            comp.fire("followUp")
            compare(composeSpy.count, 1)
            const args = composeSpy.signalArguments[0]
            compare(args[0], "看这张")
            compare(args[2], "followUp", "发送道原词随 compose 上抛")
            compare(args[3].length, 1)
            verify(String(args[3][0].dataBase64).length > 0, "base64 落 dataBase64 键")
            compare(String(args[3][0].mimeType), "image/png")
            verify(!("data" in args[3][0]), "无内部 data 键")
            verify(!("thumb" in args[3][0]), "剥展示字段 thumb")
            verify(!("state" in args[3][0]), "剥状态字段 state")
            compare(String(args[3][0].type), "undefined", "无 wire type 键（协议 ImageInput 两键形）")
            compare(a.images.length, 0, "发送后清附件")
            // 纯图发送：无文本也能发，compose 携图
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            comp.fire("followUp")
            compare(composeSpy.count, 2)
            compare(composeSpy.signalArguments[1][0], "")
            compare(composeSpy.signalArguments[1][3].length, 1)
        }

        // 3) 移除后清空
        function test_removeClearsAttachments() {
            const a = attacher(this)
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            compare(comp.hasDraft, true)
            a.remove(0)
            compare(a.images.length, 0)
            compare(strip(this).visible, false)
            compare(comp.hasDraft, false)
        }

        // 4) 8 张帽：第 9 张拒
        function test_capEight() {
            const a = attacher(this)
            let added = 0
            for (let i = 0; i < 9; i++) if (a.addFromPath(pngPath())) added++
            compare(added, 8)
            compare(a.images.length, 8)
        }

        // 5) 缩略图不越卡宽：8 张时每张卡右缘 ≤ 附件条右缘
        function test_stripStaysWithinCard() {
            const a = attacher(this)
            for (let i = 0; i < 8; i++) verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            const s = strip(this)
            verify(s.visible)
            let within = true
            for (let i = 0; i < s.children.length; i++) {
                const c = s.children[i]
                if (c.objectName === undefined || String(c.objectName).indexOf("imageStripCard_") !== 0)
                    continue
                if (c.x + c.width > s.width + 0.5) within = false
            }
            verify(within)
            verify(s.width <= comp.width)
        }

        // 6) 非 ready 附件拦发送：3 ready + 2 preparing → compose 未发、附件未清、
        //    提示「图片处理中」。addFromPath 返回后同步阶段 worker 结果尚未回
        //    主线程，preparing 态确定。
        function test_fireBlockedWhilePreparing() {
            const a = attacher(this)
            for (let i = 0; i < 3; i++) verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            verify(a.addFromPath(pngPath()))
            verify(a.addFromPath(pngPath()))
            compare(a.images.length, 5)
            compare(String(a.images[3].state), "preparing")
            compare(String(a.images[4].state), "preparing")
            comp.fire("followUp")
            compare(composeSpy.count, 0) // 未发
            compare(a.images.length, 5) // 附件未清
            tryCompare(hint(this), "visible", true)
            verify(String(hint(this).text).indexOf("处理中") !== -1)
            // 等全部就绪后再发：照常发出且携 5 张
            waitSettled(this, a)
            comp.fire("followUp")
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][3].length, 5)
            compare(a.images.length, 0)
        }

        // 6b) 全 failed → 拦发送 + 提示「处理失败」；移除后可发
        function test_fireBlockedWhenFailed() {
            const a = attacher(this)
            verify(a.addFromPath("/nonexistent/nope.png"))
            waitSettled(this, a)
            compare(String(a.images[0].state), "failed")
            comp.insertText("with bad image")
            comp.fire("followUp")
            compare(composeSpy.count, 0)
            compare(a.images.length, 1)
            tryCompare(hint(this), "visible", true)
            verify(String(hint(this).text).indexOf("处理失败") !== -1)
            a.remove(0)
            comp.fire("followUp")
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][0], "with bad image")
        }

        // 7) 图文混贴：剪贴板「text + 图」非表格文本 → 图片入附件、文本照常插入
        //    （粘贴规则①：有图即入附件，文本照常插入；门控 Phase 1 恒放行）
        function test_mixedPasteAddsImageAndKeepsText() {
            const a = attacher(this)
            ClipboardFixture.setTextAndImage("hello from clipboard", pngPath())
            compare(a.arbitratePaste(), "image")
            const handled = comp.handlePasteKey({ key: Qt.Key_V, modifiers: Qt.ControlModifier })
            compare(handled, true) // 截获（不双写）
            compare(comp.inputArea.text, "hello from clipboard") // 文本照常插入
            waitSettled(this, a)
            compare(a.images.length, 1, "图片入附件")
            compare(String(a.images[0].state), "ready")
            ClipboardFixture.clear()
        }

        // ---- 图片拖拽（四期 A2）：本地文件 url 判定 + 落图入附件管线 ----
        function test_hasLocalFileUrls_onlyLocalFiles() {
            const local = Qt.resolvedUrl(pngPath()).toString()
            compare(comp.hasLocalFileUrls(null), false, "null → 不接受")
            compare(comp.hasLocalFileUrls([]), false, "空 → 不接受")
            compare(comp.hasLocalFileUrls([local]), true, "本地文件 url → 接受")
            compare(comp.hasLocalFileUrls(["https://example.com/a.png"]), false, "远端 url → 不接受")
            compare(comp.hasLocalFileUrls(["https://example.com/a.png", local]), true, "含一个本地即可")
        }

        function test_addDroppedImages_feedsAttachmentPipeline() {
            const a = attacher(this)
            a.clear()
            const local = Qt.resolvedUrl(pngPath()).toString()
            comp.addDroppedImages([local, "https://example.com/x.png"])
            waitSettled(this, a)
            compare(a.images.length, 1, "只有本地文件进附件管线（远端忽略）")
            compare(String(a.images[0].state), "ready")
        }
    }
}
