pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// sheet 内容物注册表：kind → body 承载方式。
// 三类承载：
//  - "qml"  ：纯 QML/Qt Quick 原生实现（当前所有占位 sheet）
//  - "web"  ：Qt WebEngine 承载的 web 前端页
//  - "wasm" ：WebEngine 承载的 wasm 宿主页（与 web 同通道，url 指向 wasm loader）
// 后续接入真实面板时，只需在 spec 里登记对应 kind 的承载方式与入口。
QtObject {
    function spec(kind) {
        switch (kind) {
        case "browser":
            return { kind: "web", url: "https://www.qt.io" }
        default:
            return { kind: "qml" }
        }
    }
}
