// SheetBridge 继承 + WebChannel 发布面回归（Pi 迁移 qink-plugin-shell：sheet 桥
// 从「两座 archetype 桥的基类」转为 web sheet 可直接创建的宿主集成面）。
// 评审 r2 附录 A spike 已实证「继承链 + WebChannel.id 附加属性」，本用例把结论
// 固化为回归：SheetBridge {} 可直接创建并挂 WebChannel.id "sheet" 注册（WebAppSheet
// 同款），attached/notice/noticed 在发布面上；子类实例继承 dark/title/attached 且
// NOTIFY 生效；codespace 发布面含继承属性与方法、子类自有面，收窄不泄漏。
// 跑法：ctest -R sheet_bridge_base_qmltest（sheet_bridge_base_runner 承跑，
// 类型经 URI SteerHost 静态注册，与主应用同一条 QML_ELEMENT 注册路径）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import QtWebChannel
import SteerHost

Item {
    id: root

    width: 400
    height: 300

    // 通用 sheet 桥直接注册（WebAppSheet 同款：一个 sheet 一座桥，WebChannel.id "sheet"）
    SheetBridge {
        id: sheetBridge
        objectName: "sheetBridge"
        WebChannel.id: "sheet"
    }
    // 子类实例上设 WebChannel.id（QML_ELEMENT 非单例，应用自带的桥继承它）
    CodespaceBridge {
        id: codespaceBridge
        objectName: "codespaceBridge"
        WebChannel.id: "codespace"
    }
    FakeTransport {
        id: transport
    }
    WebChannel {
        id: channel
        transports: [transport]
        registeredObjects: [sheetBridge, codespaceBridge]
    }

    SignalSpy {
        id: sheetAttachedSpy
        target: sheetBridge
        signalName: "attachedChanged"
    }
    SignalSpy {
        id: sheetNoticedSpy
        target: sheetBridge
        signalName: "noticed"
    }
    SignalSpy {
        id: sheetPageStateSpy
        target: sheetBridge
        signalName: "pageStateChanged"
    }
    SignalSpy {
        id: codespaceDarkSpy
        target: codespaceBridge
        signalName: "darkChanged"
    }
    SignalSpy {
        id: codespaceTitleSpy
        target: codespaceBridge
        signalName: "titleChanged"
    }

    TestCase {
        name: "SheetBridge"
        when: windowShown

        function test_creatable() {
            // 不再是 QML_UNCREATABLE 的基类：页面可用的通用面，WebAppSheet 直接
            // 声明它挂 WebChannel.id "sheet"
            let obj = null
            let err = ""
            try {
                obj = Qt.createQmlObject("import SteerHost\nSheetBridge {}", root)
            } catch (e) {
                err = String(e)
            }
            verify(obj !== null)
            compare(err, "")
            compare(obj.dark, false)
            compare(obj.title, "")
            compare(obj.attached, false)
            obj.destroy()
        }

        function test_inheritedDefaults() {
            compare(sheetBridge.dark, false)
            compare(sheetBridge.title, "")
            compare(sheetBridge.attached, false)
            compare(codespaceBridge.dark, false)
            compare(codespaceBridge.title, "")
            compare(codespaceBridge.attached, false)
        }

        function test_darkReadWrite() {
            sheetBridge.dark = true
            codespaceBridge.dark = true
            compare(sheetBridge.dark, true)
            compare(codespaceBridge.dark, true)
            sheetBridge.dark = false
            codespaceBridge.dark = false
            compare(sheetBridge.dark, false)
            compare(codespaceBridge.dark, false)
        }

        function test_titleReadWrite() {
            sheetBridge.title = "通用页"
            codespaceBridge.title = "预览文件"
            compare(sheetBridge.title, "通用页")
            compare(codespaceBridge.title, "预览文件")
            sheetBridge.title = ""
            codespaceBridge.title = ""
            compare(sheetBridge.title, "")
            compare(codespaceBridge.title, "")
        }

        function test_darkNotify() {
            codespaceDarkSpy.clear()
            codespaceBridge.dark = !codespaceBridge.dark
            compare(codespaceDarkSpy.count, 1)
            // 等值不重发（原两桥 setter 的相等守卫，上移后语义保持）
            codespaceBridge.dark = codespaceBridge.dark
            compare(codespaceDarkSpy.count, 1)
        }

        function test_titleNotify() {
            codespaceTitleSpy.clear()
            codespaceBridge.title = "乙"
            compare(codespaceTitleSpy.count, 1)
            codespaceBridge.title = "乙"
            compare(codespaceTitleSpy.count, 1)
        }

        function test_attachedAttach() {
            // 页面接上通道后调一次 attach() → attached；sheet 在视图卸载时写回
            // false。等值不重发（NOTIFY 只在真变化时）
            sheetAttachedSpy.clear()
            sheetBridge.attach()
            compare(sheetBridge.attached, true)
            compare(sheetAttachedSpy.count, 1)
            sheetBridge.attach()
            compare(sheetAttachedSpy.count, 1)
            sheetBridge.attached = false
            compare(sheetBridge.attached, false)
            compare(sheetAttachedSpy.count, 2)
            // 子类继承同款
            codespaceBridge.attach()
            compare(codespaceBridge.attached, true)
            codespaceBridge.attached = false
        }

        function test_noticeEmitsNoticed() {
            // 宿主 → 页面的通知：name 框架级词汇，data 不透明原样投递
            sheetNoticedSpy.clear()
            sheetBridge.notice("steer.jumpToPending", {})
            compare(sheetNoticedSpy.count, 1)
            compare(sheetNoticedSpy.signalArguments[0][0], "steer.jumpToPending")
            const data = { sessionId: "abc", title: "会话甲" }
            sheetBridge.notice("steer.jumpToPending", data)
            compare(sheetNoticedSpy.count, 2)
            compare(sheetNoticedSpy.signalArguments[1][0], "steer.jumpToPending")
            compare(sheetNoticedSpy.signalArguments[1][1].sessionId, "abc")
            compare(sheetNoticedSpy.signalArguments[1][1].title, "会话甲")
        }

        function test_pageStateReadWrite() {
            // 页面状态备忘：不透明文本，等值不重发（NOTIFY 只在真变化时）；
            // 一个 sheet 一座桥，槽住桥里（跨页面重载仍在）
            compare(sheetBridge.pageState, "")
            sheetPageStateSpy.clear()
            sheetBridge.pageState = '{"v":1,"draft":"草稿"}'
            compare(sheetBridge.pageState, '{"v":1,"draft":"草稿"}')
            compare(sheetPageStateSpy.count, 1)
            sheetBridge.pageState = '{"v":1,"draft":"草稿"}'
            compare(sheetPageStateSpy.count, 1)
            sheetBridge.pageState = ""
            compare(sheetBridge.pageState, "")
            compare(sheetPageStateSpy.count, 2)
            // 子类继承同款
            compare(codespaceBridge.pageState, "")
            codespaceBridge.pageState = "cos"
            compare(codespaceBridge.pageState, "cos")
            codespaceBridge.pageState = ""
        }

        function test_perInstanceState() {
            codespaceBridge.dark = true
            codespaceBridge.title = "代码空间"
            codespaceBridge.attach()
            compare(sheetBridge.dark, false)
            compare(sheetBridge.title, "")
            compare(sheetBridge.attached, false)
            codespaceBridge.dark = false
            codespaceBridge.title = ""
            codespaceBridge.attached = false
        }

        function test_clientSetPropertyWritesHost() {
            // 页面客户端写属性（qwebchannel.js 的属性 setter 发 type 9 setProperty）：
            // 对象 id 是 WebChannel.id "sheet"，属性下标从初始化应答里查（不写死）。
            // 这正是 pi-app 的 sheet.pageState = json 走的路径。
            transport.poke(JSON.stringify({ id: 1, type: 3, data: [] }))
            tryVerify(function() { return transport.messages().length > 0 })
            const surface = function(from) {
                const msgs = transport.messages()
                for (let i = msgs.length - 1; i >= from; i--) {
                    const top = JSON.parse(msgs[i])
                    if (top.data && top.data.sheet && top.data.sheet.properties)
                        return top.data.sheet
                }
                return null
            }
            const pageStateOf = function(surface) {
                for (let i = 0; i < surface.properties.length; i++) {
                    if (surface.properties[i][1] === "pageState")
                        return surface.properties[i]
                }
                return null
            }
            const first = surface(0)
            verify(!!first)
            const prop = pageStateOf(first)
            verify(!!prop)
            const propIndex = prop[0]
            compare(prop[3], "")

            // 客户端写 → 宿主属性 setter 收到
            const written = '{"v":1,"draft":"从页面写"}'
            transport.poke(JSON.stringify({ id: 2, type: 9, object: "sheet", property: propIndex, value: written }))
            tryVerify(function() { return sheetBridge.pageState === written })

            // 重连的页面（新客户端的初始化应答）在属性元组第 4 项读到现值——
            // 页面重载后靠它接上
            const beforeInit = transport.messages().length
            transport.poke(JSON.stringify({ id: 3, type: 3, data: [] }))
            tryVerify(function() { return transport.messages().length > beforeInit })
            const reconnected = surface(beforeInit)
            verify(!!reconnected)
            const after = pageStateOf(reconnected)
            verify(!!after)
            compare(after[3], written)

            // 复位：别的用例拿空页状态当起点
            sheetBridge.pageState = ""
        }

        function test_webChannelPublishSurface() {
            // 页面客户端初始化探测（spike 同款：type 3 + 空 data），宿主回
            // 初始化应答，内含各 WebChannel.id 对象的发布面（属性/方法/信号元组）
            transport.poke(JSON.stringify({ id: 1, type: 3, data: [] }))
            tryVerify(function() { return transport.messages().length > 0 })
            const surface = {}
            const msgs = transport.messages()
            for (const m of msgs) {
                const top = JSON.parse(m)
                if (!top.data || typeof top.data !== "object")
                    continue
                for (const id in top.data) {
                    if (top.data[id].properties)
                        surface[id] = top.data[id]
                }
            }
            verify(!!surface.sheet)
            verify(!!surface.codespace)

            // sheet：直接注册的通用面——属性 dark/title/attached/pageState（objectName 是
            // QObject 自带的，发布面原样带；NOTIFY 以信号下标挂在属性上，不单列
            // 进 signals）、方法 attach/notice、信号 noticed。发布面同时列方法/
            // 信号的名与签名两种形态，故按名查
            console.log("SheetBridge 发布面：props=" + JSON.stringify(surface.sheet.properties)
                        + " methods=" + JSON.stringify(surface.sheet.methods)
                        + " signals=" + JSON.stringify(surface.sheet.signals))
            const sheetProps = surface.sheet.properties.map(function(tuple) { return tuple[1] })
            compare(sheetProps.slice().sort(), ["attached", "dark", "objectName", "pageState", "title"])
            const sheetMethods = surface.sheet.methods.map(function(tuple) { return tuple[0] })
            verify(sheetMethods.indexOf("notice") !== -1)
            verify(sheetMethods.indexOf("attach") !== -1)
            const sheetSignals = surface.sheet.signals.map(function(tuple) { return tuple[0] })
            verify(sheetSignals.indexOf("noticed") !== -1)

            // codespace：继承的 dark/title/attached/notice + 自有 root/uiState
            //（收窄命题：基类面不泄漏别的应用特有面，如 sessionId）
            const csProps = surface.codespace.properties.map(function(tuple) { return tuple[1] })
            verify(csProps.indexOf("dark") !== -1)
            verify(csProps.indexOf("title") !== -1)
            verify(csProps.indexOf("attached") !== -1)
            verify(csProps.indexOf("root") !== -1)
            verify(csProps.indexOf("uiState") !== -1)
            verify(csProps.indexOf("sessionId") === -1)
            const csMethods = surface.codespace.methods.map(function(tuple) { return tuple[0] })
            verify(csMethods.indexOf("request") !== -1)
            verify(csMethods.indexOf("watch") !== -1)
            verify(csMethods.indexOf("notice") !== -1)
        }
    }
}
