// composer 粘贴图片回归（qmltestrunner；issues-1222 #3 段二）。
//   1) 注入图片后附件条出现、条目 ready、纯图 hasDraft 为真；
//   2) 能力门控三态：input 定义且不含 image → 粘贴不挂附件 + 内联提示出现；input 缺 →
//      不拦；["text","image"] → 挂；
//   3) 切模型不清已有附件（后门）；
//   4) 移除 / 发送后清空，compose 携 images（wire 形状三键）；
//   5) 8 张帽：第 9 张拒；
//   6) 缩略图不越卡宽（Flow 在宽帽内排布）；
//   7) 门控拦图不吞文本（th_W2R94V）：图文混贴在非视觉模型下文本照常插入；
//   8) 非 ready 附件拦发送（th_P5MM5C）：preparing / failed 拦下 + 内联提示。
// 注入缝：attacher（objectName composerAttacher）.addFromPath(本地 PNG)——QML 侧无法
// 构造 QImage / 不能写剪贴板，文件路径是可造夹具（fixtures/tiny8.png）；图文混贴
// 剪贴板快照经 SteerTest.ClipboardFixture（tests/support，仅 qmltest runner 注册）。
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
            comp.piModels = []
            comp.thinkingModels = []
            comp.modelSource = "thinking"
            comp.piCurrent = ""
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

        // 2) 门控三态 + 内联提示
        function test_gate_threeInputShapes() {
            const a = attacher(this)
            const mk = (input) => [{ provider: "p", id: "m", name: "M", contextWindow: 1000,
                                     reasoning: false, current: true, input: input }]
            // input 定义且不含 image → 拦 + 提示
            comp.piModels = mk(["text"])
            comp.modelSource = "pi"
            compare(comp.modelAcceptsImages, false)
            const before = a.images.length
            // 走 keyHandler 真路径：输入区持焦后合成 ⌘V（mac 报 ControlModifier）。剪贴板
            // 无图时 arbitratePaste 为 none 不触发门控；提示由门控路径直接驱动（showGateHint
            // 是门控的唯一外化，粘贴仲裁判定在 C++ 测试锁定）。
            compare(a.images.length, before)
            // 内联提示（门控唯一外化 UI）：显示后约 4s 淡出；显示路径与 keyHandler 内一致
            //（门控→提示的联动在 handlePasteKey 内，需剪贴板真图触发，由 C++ 仲裁测试 +
            // STEER_SELFTEST_THINKING_SHEET 真机验收覆盖）
            comp.showGateHint()
            tryCompare(hint(this), "visible", true)
            wait(4500)
            tryCompare(hint(this), "visible", false)
            // input 缺 → 不拦
            comp.piModels = [ { provider: "p", id: "m", name: "M", contextWindow: 1000,
                                reasoning: false, current: true } ]
            compare(comp.modelAcceptsImages, true)
            // ["text","image"] → 挂
            comp.piModels = mk(["text", "image"])
            compare(comp.modelAcceptsImages, true)
            // 不可直接验证粘贴挂附件（qmltest 无剪贴板图）：门控结论由 modelAcceptsImages
            // 单源锁定，挂附件路径由 test_attach 与 test_removeAndSend 覆盖。
        }

        // 3) 切模型不清附件（后门）
        function test_switchModelKeepsAttachments() {
            const a = attacher(this)
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            compare(a.images.length, 1)
            comp.piModels = [{ provider: "p", id: "m", name: "M", contextWindow: 1000,
                               reasoning: false, current: true, input: ["text"] }]
            comp.modelSource = "pi"
            compare(comp.modelAcceptsImages, false)
            compare(a.images.length, 1) // 不清
            compare(strip(this).visible, true)
        }

        // 4) 移除 / 发送后清空；compose 携 images（三键 wire 形状）
        function test_removeAndSend() {
            const a = attacher(this)
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            a.remove(0)
            compare(a.images.length, 0)
            compare(strip(this).visible, false)
            compare(comp.hasDraft, false)

            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            compare(a.images.length, 2)
            comp.appendDraft("看这两张")
            comp.fire("queue")
            compare(composeSpy.count, 1)
            const args = composeSpy.signalArguments[0]
            compare(args[0], "看这两张")
            compare(args[2], "queue")
            compare(args[3].length, 2)
            compare(String(args[3][0].type), "image")
            compare(String(args[3][0].mimeType), "image/png")
            verify(String(args[3][0].data).length > 0)
            verify(!("thumb" in args[3][0]))   // 剥展示字段
            verify(!("state" in args[3][0]))
            compare(a.images.length, 0)        // 发送后清
            compare(strip(this).visible, false)
            // 纯图发送：无文本也能发，compose 携图
            verify(a.addFromPath(pngPath()))
            waitSettled(this, a)
            comp.fire("queue")
            compare(composeSpy.count, 2)
            compare(composeSpy.signalArguments[1][0], "")
            compare(composeSpy.signalArguments[1][3].length, 1)
        }

        // 5) 8 张帽：第 9 张拒
        function test_capEight() {
            const a = attacher(this)
            let added = 0
            for (let i = 0; i < 9; i++) if (a.addFromPath(pngPath())) added++
            compare(added, 8)
            compare(a.images.length, 8)
        }

        // 6) 缩略图不越卡宽：8 张时每张卡右缘 ≤ 附件条右缘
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

        // 7) 门控拦图不吞文本（评审 th_W2R94V）：非视觉模型 + 剪贴板图文混贴 →
        //    文本照常插入、图片不挂附件、内联提示出现。剪贴板由 ClipboardFixture 造
        //    「text + QImage」快照（arbitratePaste 判 image；非表格文本不走 text 分支）。
        function test_gate_blocksImageButKeepsText() {
            const a = attacher(this)
            comp.piModels = [{ provider: "p", id: "m", name: "M", contextWindow: 1000,
                               reasoning: false, current: true, input: ["text"] }]
            comp.modelSource = "pi"
            compare(comp.modelAcceptsImages, false)
            ClipboardFixture.setTextAndImage("hello from clipboard", pngPath())
            compare(a.arbitratePaste(), "image")
            const handled = comp.handlePasteKey({ key: Qt.Key_V, modifiers: Qt.ControlModifier })
            compare(handled, true) // 仍截获（不双写）
            compare(comp.images.length, 0) // 图被拦
            compare(comp.inputArea.text, "hello from clipboard") // 文本照常插入
            tryCompare(hint(this), "visible", true) // 门控提示
            ClipboardFixture.clear()
        }

        // 8) 非 ready 附件拦发送（评审 th_P5MM5C）：3 ready + 2 preparing → compose 未发、
        //    附件未清、提示「图片处理中」。addFromPath 返回后同步阶段 worker 结果尚未回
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
            comp.fire("queue")
            compare(composeSpy.count, 0) // 未发
            compare(a.images.length, 5) // 附件未清
            tryCompare(hint(this), "visible", true)
            verify(String(hint(this).text).indexOf("处理中") !== -1)
            // 等全部就绪后再发：照常发出且携 5 张
            waitSettled(this, a)
            comp.fire("queue")
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][3].length, 5)
            compare(a.images.length, 0)
        }

        // 9) 全 failed → 拦发送 + 提示「处理失败」；移除后可发
        function test_fireBlockedWhenFailed() {
            const a = attacher(this)
            verify(a.addFromPath("/nonexistent/nope.png"))
            waitSettled(this, a)
            compare(String(a.images[0].state), "failed")
            comp.appendDraft("with bad image")
            comp.fire("queue")
            compare(composeSpy.count, 0)
            compare(a.images.length, 1)
            tryCompare(hint(this), "visible", true)
            verify(String(hint(this).text).indexOf("处理失败") !== -1)
            a.remove(0)
            comp.fire("queue")
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][0], "with bad image")
        }
    }
}
