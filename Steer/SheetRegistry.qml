pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// sheet 内容物注册表（薄 facade）：kind → body 承载方式与恢复策略。
// 元数据单源是 subapps manifest（configure 期聚合 manifests.json，C++ 单例
// AppRegistry 启动读取，docs/subapp-framework.md §4.3/§6.3）——本文件只转发，
// 不再硬编码 switch；新增子应用 = manifest + body + SheetHost 分派表条目，
// 不改这里。各 kind 的决策理由注释随 manifest 声明（subapps/*.ts）。
// 返回形状是旧 spec 的超集：kind/hosting/restore/termination/graceMs 之外，
// 声明了 title/glyph 的 surface 多带 title/glyph/appId 键；现有调用方读
// hosting/restore/termination/graceMs 不受影响。
// 四类承载：
//  - "qml"    ：纯 QML/Qt Quick 原生实现（默认）
//  - "web"    ：Qt WebEngine 承载的 web 前端页（浏览器）
//  - "wasm"   ：WebEngine 承载的 wasm 宿主页（与 web 同通道，url 指向 wasm loader）
//  - "web-app"：WebEngine 承载的应用页（独立 profile + 桥），如「对话」session
// restore：跨启动恢复策略（docs/canvas-persistence.md），是 kind 的注册元数据，
// 描述符里的实例字段初值取自这里：
//  - "auto"  ：容器装载即后台重建 body（session——会话 id 是持久身份）
//  - "manual"：恢复为占位（RestoreGateSheet），用户手动重新打开或关闭（web）
//  - "never" ：保存投影时滤除，不恢复（集成终端——PTY 进程状态不可序列化）
// 未登记 kind 的兜底是 qml + manual + immediate + graceMs 0（AppRegistry
// 读侧兜底与旧 default 分支逐字一致）：不认识的内容物不做 auto 决定。
// termination：终止契约（docs/sheet-termination-protocol.md）的 kind 注册元数据：
//  - "immediate"：无运行时资源，可不实现终止处理器，宿主按 ready 立即拆除
//  - "graceful" ：持有运行时资源，必须实现终止处理器并登记 forceHook（自检断言）
// graceMs：graceful kind 的默认宽限预算（drain 按 reason 可覆盖，如 quit 更短）。
QtObject {
    function spec(kind) {
        return AppRegistry.surfaceSpec(kind)
    }
}