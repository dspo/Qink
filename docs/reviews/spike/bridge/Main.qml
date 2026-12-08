import QtQuick
import QtWebChannel

Item {
    width: 200
    height: 200

    // 子类实例上设 WebChannel 附加属性——文档风险 3 的命题
    SessionBridge {
        id: sess
        objectName: "sess"
        WebChannel.id: "piSession"
        sessionId: "s1"
        dark: true
        title: "T"
    }
    WebChannel {
        id: ch
        objectName: "ch"
        transports: [t]
        registeredObjects: [sess]
    }
    FakeTransport {
        id: t
        objectName: "transport"
    }
}
