pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// sheet 内容物注册表：kind → body 承载方式。
// 四类承载：
//  - "qml"    ：纯 QML/Qt Quick 原生实现（默认）
//  - "web"    ：Qt WebEngine 承载的 web 前端页（浏览器）
//  - "wasm"   ：WebEngine 承载的 wasm 宿主页（与 web 同通道，url 指向 wasm loader）
//  - "web-app"：WebEngine 承载的应用页（独立 profile + 桥），如「对话」session
// 后续接入真实面板时，只需在 spec 里登记对应 kind 的承载方式与入口。
QtObject {
    function spec(kind) {
        switch (kind) {
        case "web":
        case "wasm":
            return { kind: kind, hosting: "web" }
        case "session":
            return { kind: kind, hosting: "web-app" }
        default:
            return { kind: kind, hosting: "qml" }
        }
    }
}
