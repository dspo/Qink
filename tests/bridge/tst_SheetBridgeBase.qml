// SheetBridgeBase 继承 + WebChannel 发布面回归（sub-app 框架 PR1 任务 2b，
// docs/subapp-framework.md §5.3）。评审 r2 附录 A spike 已实证「继承链 +
// WebChannel.id 附加属性 + QML_UNCREATABLE 标准写法」，本用例把结论固化为
// 回归：子类实例继承 dark/title 且 NOTIFY 生效；基类名注册但不可创建（原因串
// 即注册声明）；piSession/codespace 发布面含继承属性与子类自有面，收窄不泄漏。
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

    // 子类实例上设 WebChannel.id（生产同款创建方式：QML_ELEMENT 非单例）
    PiSessionBridge {
        id: sessionBridge
        objectName: "sessionBridge"
        WebChannel.id: "piSession"
    }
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
        registeredObjects: [sessionBridge, codespaceBridge]
    }

    SignalSpy {
        id: sessionDarkSpy
        target: sessionBridge
        signalName: "darkChanged"
    }
    SignalSpy {
        id: sessionTitleSpy
        target: sessionBridge
        signalName: "titleChanged"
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
        name: "SheetBridgeBase"
        when: windowShown

        function test_inheritedDefaults() {
            compare(sessionBridge.dark, false)
            compare(sessionBridge.title, "")
            compare(codespaceBridge.dark, false)
            compare(codespaceBridge.title, "")
        }

        function test_darkReadWrite() {
            sessionBridge.dark = true
            codespaceBridge.dark = true
            compare(sessionBridge.dark, true)
            compare(codespaceBridge.dark, true)
            sessionBridge.dark = false
            codespaceBridge.dark = false
            compare(sessionBridge.dark, false)
            compare(codespaceBridge.dark, false)
        }

        function test_titleReadWrite() {
            sessionBridge.title = "会话标题"
            codespaceBridge.title = "预览文件"
            compare(sessionBridge.title, "会话标题")
            compare(codespaceBridge.title, "预览文件")
            sessionBridge.title = ""
            codespaceBridge.title = ""
            compare(sessionBridge.title, "")
            compare(codespaceBridge.title, "")
        }

        function test_darkNotify() {
            sessionDarkSpy.clear()
            codespaceDarkSpy.clear()
            sessionBridge.dark = !sessionBridge.dark
            codespaceBridge.dark = !codespaceBridge.dark
            compare(sessionDarkSpy.count, 1)
            compare(codespaceDarkSpy.count, 1)
            // 等值不重发（原两桥 setter 的相等守卫，上移基类后语义保持）
            sessionBridge.dark = sessionBridge.dark
            codespaceBridge.dark = codespaceBridge.dark
            compare(sessionDarkSpy.count, 1)
            compare(codespaceDarkSpy.count, 1)
        }

        function test_titleNotify() {
            sessionTitleSpy.clear()
            codespaceTitleSpy.clear()
            sessionBridge.title = "甲"
            codespaceBridge.title = "乙"
            compare(sessionTitleSpy.count, 1)
            compare(codespaceTitleSpy.count, 1)
            sessionBridge.title = "甲"
            codespaceBridge.title = "乙"
            compare(sessionTitleSpy.count, 1)
            compare(codespaceTitleSpy.count, 1)
        }

        function test_perInstanceState() {
            sessionBridge.dark = true
            sessionBridge.title = "会话"
            compare(codespaceBridge.dark, false)
            compare(codespaceBridge.title, "")
            sessionBridge.dark = false
            sessionBridge.title = ""
        }

        function test_baseUncreatable() {
            // QML_ELEMENT + QML_UNCREATABLE(原因串)：基类名已注册（不是
            // "is not a type"），但创建被拒且原因串即注册声明
            let obj = null
            let err = ""
            try {
                obj = Qt.createQmlObject("import SteerHost\nSheetBridgeBase {}", root)
            } catch (e) {
                err = String(e)
            }
            verify(obj === null)
            verify(err.indexOf("sheet bridges are created through their concrete subclasses") !== -1)
        }

        function test_webChannelPublishSurface() {
            // 页面客户端初始化探测（spike 同款：type 3 + 空 data），宿主回
            // 初始化应答，内含各 WebChannel.id 对象的发布面（属性/方法元组）
            transport.poke(JSON.stringify({ id: 1, type: 3, data: [] }))
            tryVerify(function() { return transport.messages().length > 0 })
            let piSurface = null
            let csSurface = null
            const msgs = transport.messages()
            for (const m of msgs) {
                const top = JSON.parse(m)
                if (!top.data || typeof top.data !== "object")
                    continue
                if (top.data.piSession && top.data.piSession.properties)
                    piSurface = top.data.piSession
                if (top.data.codespace && top.data.codespace.properties)
                    csSurface = top.data.codespace
            }
            verify(!!piSurface)
            verify(!!csSurface)

            // piSession：继承的 dark/title + 自有 sessionId；uiState 不在
            //（收窄命题：基类只有 dark/title，不泄漏 codespace 特有面）
            const piProps = piSurface.properties.map(function(tuple) { return tuple[1] })
            verify(piProps.indexOf("dark") !== -1)
            verify(piProps.indexOf("title") !== -1)
            verify(piProps.indexOf("sessionId") !== -1)
            verify(piProps.indexOf("uiState") === -1)
            const piMethods = piSurface.methods.map(function(tuple) { return tuple[0] })
            verify(piMethods.indexOf("send") !== -1)
            verify(piMethods.indexOf("pageLoaded") !== -1)
            verify(piMethods.indexOf("pageUnloaded") !== -1)

            // codespace：继承的 dark/title + 自有 root/uiState；sessionId 不在
            const csProps = csSurface.properties.map(function(tuple) { return tuple[1] })
            verify(csProps.indexOf("dark") !== -1)
            verify(csProps.indexOf("title") !== -1)
            verify(csProps.indexOf("root") !== -1)
            verify(csProps.indexOf("uiState") !== -1)
            verify(csProps.indexOf("sessionId") === -1)
            const csMethods = csSurface.methods.map(function(tuple) { return tuple[0] })
            verify(csMethods.indexOf("request") !== -1)
            verify(csMethods.indexOf("watch") !== -1)
        }
    }
}