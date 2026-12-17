pragma ComponentBehavior: Bound
import QtQuick

// SheetLifecycle：sheet 的终止契约对象（docs/sheet-termination-protocol.md）。
// 与 SheetHandle 同款所有权/注入/销毁惯例（ShellStore 铸、SheetHost 注入、
// 随 openSheetsModel 移除销毁——移除即真关闭，容器切换不销毁），但独立成
// 对象——handle 是表现元数据，终止是控制通道，两个协议各自身份干净。信号双向，编排侧（ContainerDrain）kind-blind：
//   宿主 → sheet：requested(reason) / proceed(graceMs) / aborted()
//   sheet → 宿主：ready() / needsTime() / askUser(reason) / done()
//   sheet 登记：forceHook（宽限到点宿主调用，立即释放）
//
// 实现者义务：持有运行时资源的 kind（AppRegistry.surfaceSpec 的 termination:"graceful"）
// 必须响应 requested 并登记 forceHook；无资源的 kind（"immediate"）可不实现处理器，
// 宿主按 ready 处理。纪律：收到 requested 先表态后动手；要问用户必须在任何不可逆
// 清理之前 askUser；proceed 后才开始后事，办完 done()；aborted 则原样（尚未动手）。
QtObject {
    id: lifecycle

    required property string sheetId

    // ── 宿主 → sheet ──
    // reason: "close" | "archive" | "quit" | "project-removal"
    signal requested(string reason)
    // 裁决通过（或无人要问）：可以开始后事；graceMs 是宽限预算
    signal proceed(int graceMs)
    // 用户取消：一切照旧，尚未开始的后事不要开始
    signal aborted()

    // ── sheet → 宿主：收到 requested 后三选一表态 ──
    signal ready()                 // 立即退出：无资源或已释放
    signal needsTime()             // 给我时间处理后事：proceed 后开始，done() 收尾
    signal askUser(string reason)  // 问用户：reason 是 body 自己的人话，宿主批量渲染

    // ── sheet → 宿主：后事办完，资源已释放 ──
    signal done()

    // ── sheet 登记的强制兜底：() => void，宽限到点宿主调用立即释放 ──
    property var forceHook: null
}
