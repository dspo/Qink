// SidecarChannel / SidecarProcess 的 WebChannel 发布面回归（Pi 迁移到
// qink-plugin-shell 的首次「网页前端 × sidecar」实测面，issues-1208 issue_8）。
// 页面经 @steer/plugin-shell 直接消费 WebAppSheet 注册的频道对象——本用例用
// FakeTransport 捕获宿主回给页面客户端的初始化应答，钉住发布面：属性、方法、
// 信号的名单，以及页面不认的成员（filter 是 QJSValue、process 是 QObject*）
// 在发布面上的形态。跑法：ctest -R sheet_bridge_base_qmltest。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import QtWebChannel
import SteerHost

Item {
    id: root

    width: 400
    height: 300

    // WebAppSheet 同款声明：频道由 sheet 声明并挂 WebChannel.id 注册给页面
    SidecarChannel {
        id: channel
        objectName: "channel"
        address: "11111111-2222-3333-4444-555555555555"
        WebChannel.id: "channel"
    }

    FakeTransport {
        id: transport
    }

    WebChannel {
        id: webChannel
        transports: [transport]
        registeredObjects: [channel]
    }

    TestCase {
        name: "SidecarChannelWebChannel"
        when: windowShown

        // 从初始化应答里按 WebChannel.id 取发布面
        function surfaceFor(id) {
            const msgs = transport.messages()
            for (let i = 0; i < msgs.length; i++) {
                const top = JSON.parse(msgs[i])
                if (!top.data || typeof top.data !== "object")
                    continue
                if (top.data[id] && top.data[id].properties)
                    return top.data[id]
            }
            return null
        }

        function test_publishSurface() {
            transport.poke(JSON.stringify({ id: 1, type: 3, data: [] }))
            tryVerify(function() { return transport.messages().length > 0 })
            const s = surfaceFor("channel")
            verify(!!s)
            const props = s.properties.map(function(t) { return t[1] })
            const methods = s.methods.map(function(t) { return t[0] })
            const signals = s.signals.map(function(t) { return t[0] })
            console.log("SidecarChannel 发布面：props=" + JSON.stringify(s.properties)
                        + " methods=" + JSON.stringify(s.methods)
                        + " signals=" + JSON.stringify(s.signals))
            // 页面要用的属性（@steer/plugin-shell 的 getter 与 on("state") 依赖这些）
            verify(props.indexOf("address") !== -1)
            verify(props.indexOf("established") !== -1)
            verify(props.indexOf("state") !== -1)
            verify(props.indexOf("stateData") !== -1)
            verify(props.indexOf("lastActiveAt") !== -1)
            verify(props.indexOf("stateSummary") !== -1)
            // 页面不认但会随对象发布的形态：filter 是 QJSValue、process 是 QObject*
            //（插件只发布形态，页面是第一方代码——MR 实现层决定 13）
            verify(props.indexOf("filter") !== -1)
            verify(props.indexOf("process") !== -1)
            // 页面要用的方法与信号
            verify(methods.indexOf("send") !== -1)
            verify(methods.indexOf("establish") !== -1)
            verify(methods.indexOf("close") !== -1)
            verify(signals.indexOf("messageReceived") !== -1)
            verify(signals.indexOf("opened") !== -1)
            verify(signals.indexOf("openFailed") !== -1)
            verify(signals.indexOf("closed") !== -1)
            verify(signals.indexOf("exited") !== -1)
            verify(signals.indexOf("startFailed") !== -1)
            verify(signals.indexOf("pendingDropped") !== -1)
            // stateChanged 是 NOTIFY 信号：不出现在 signals 名单里，QWebChannel 客户端按
            // 属性通知信号「属性名+Changed」挂上（qwebchannel.js addSignal(notifySignalData)），
            // 页面经 raw.stateChanged 订阅的就是它
            verify(signals.indexOf("stateReceived") !== -1)
            const stateProp = s.properties.find(function(t) { return t[1] === "state" })
            verify(!!stateProp && !!stateProp[2])
            // 页面实际调用的方法带参形态（QWebChannel 按类型签名分派）
            verify(methods.indexOf("establish(QVariantMap)") !== -1)
            verify(methods.indexOf("close(QVariantMap)") !== -1)
        }
    }
}
