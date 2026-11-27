pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// sheet 内容物注册表：kind → body 承载方式与恢复策略。
// 四类承载：
//  - "qml"    ：纯 QML/Qt Quick 原生实现（默认）
//  - "web"    ：Qt WebEngine 承载的 web 前端页（浏览器）
//  - "wasm"   ：WebEngine 承载的 wasm 宿主页（与 web 同通道，url 指向 wasm loader）
//  - "web-app"：WebEngine 承载的应用页（独立 profile + 桥），如「对话」session
// restore：跨启动恢复策略（docs/canvas-persistence.md），是 kind 的注册元数据，
// 描述符里的实例字段初值取自这里：
//  - "auto"  ：容器装载即后台重建 body（session——会话 id 是持久身份）
//  - "manual"：恢复为占位（RestoreGateSheet），用户手动重新打开或关闭（web）
//  - "never" ：保存投影时滤除，不恢复（未来的集成终端）
// 未登记 kind 的兜底是 qml + manual：不认识的内容物不做 auto 决定。
// 后续接入真实面板时，只需在 spec 里登记对应 kind 的承载方式与入口。
QtObject {
    function spec(kind) {
        switch (kind) {
        case "web":
        case "wasm":
            return { kind: kind, hosting: "web", restore: "manual" }
        case "session":
            return { kind: kind, hosting: "web-app", restore: "auto" }
        default:
            return { kind: kind, hosting: "qml", restore: "manual" }
        }
    }
}
