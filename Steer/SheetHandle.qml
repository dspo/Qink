pragma ComponentBehavior: Bound
import QtQuick

// SheetHandle：sheet 的运行时表现元数据句柄，属性上报协议的汇聚点
// （docs/sheet-handle-protocol.md）。
//   - 所有权：ShellStore 按 ensureSheet 创建、随 openSheetsModel 移除销毁
//     （移除即真关闭，容器切换不销毁）；
//     SheetHost 注入给 body，body 写、读侧只读，依赖单向 body → handle → UI。
//   - 写侧规则：last-writer-wins；来源/兜底/节流是各 body 的语义，留给自己；
//     卫生（控制字符剥离、截断）集中在本对象写入口。
//   - 状态通道：busy / unread / failed / lastActiveAt 由 body（当前是 WebAppSheet）
//     按运行时事实写入，侧栏容器行聚合读；状态变化只重算读侧，不落盘布局。
//   - 通知面：pageAttached / noticeRequested 是宿主 → 页面的投递口（web-app
//     类 sheet），ShellStore 的跨 sheet 提醒与跳转只经它，不认应用。
QtObject {
    id: handle

    required property string sheetId
    property string kind: ""
    property string title: ""
    property string glyph: ""
    // 页签图标：图像 URL 通道（web 为 favicon 的 provider URL；body 可上报任意
    // url 含 qrc 本地资产）。空则读侧回退 glyph。
    property url icon: ""

    // ---- 状态通道（docs/sheet-handle-protocol.md §9）----
    // 物理在跑（turn / 后台 bash / 压缩 / 子代理；pending 不算，走 waiting）。
    // 优先级（issue_14）：failed > waiting > busy——阻塞待答的会话写侧就把
    // busy 压灭（WebAppSheet.applyState），读侧聚合再按同一优先级分桶
    property bool busy: false
    // 阻塞待人（issue_14）：pending 界面请求或待答提问非零（activity 的
    // state==="waiting"，与页面 waitingUser 谓词同语义）。与 unread 不互斥：
    // 前者是「现在等你」的持续态，后者是「你错过了动静」的事件沿
    property bool waiting: false
    // 有用户还没看到的新动静（turn 结束或待答提问时 sheet 不可见/窗口不活跃）
    property bool unread: false
    // 最后一轮以 error 结束，或 transport 级失败（open 失败、后端退出）
    property bool failed: false
    // 最近活动时刻（epoch ms）：事件驱动，后台子代理长跑由后端心跳续期
    property real lastActiveAt: 0
    // ---- 终端 body 的扩展写入口（§9 终端行，PR6 OSC 接线）----
    // 页签注意力脉冲（BEL → 每次刷新为当前时刻）：读侧据变化重放一次短促
    // 闪烁；瞬态提醒，不进侧栏聚合
    property real bellAt: 0
    // OSC 9;4 进度（ConEmu 语义）：确定态百分比（-1 = 无）与错误态；进行中
    // （含无百分比的 indeterminate/pause）以 busy 表达——三字段由终端 body
    // 一处写齐，页签画底缘进度条、侧栏走 busy 聚合
    property int progressPercent: -1
    property bool progressError: false

    // ---- 宿主 → 页面的通知面（web-app 类 sheet）----
    // 这座 sheet 后面有没有活页面：WebAppSheet 绑 sheet 桥的 attached（页面接上
    // 通道后置 true，视图卸载即复位——隐藏即卸载）。宿主 → 页面的通知只投给
    // 活页面；没有活页面时先留在 ShellStore 的待投表里，等它变 true 再补投
    property bool pageAttached: false
    // 宿主 → 页面的通知（如跳转 steer.jumpToPending）：name 是框架级词汇（宿主
    // 定），data 不透明原样投递；WebAppSheet 转给 sheet 桥的 notice()。非 web-app
    // 承载的 sheet 无人接，发了无事
    signal noticeRequested(string name, var data)

    // 事件发布（issues-1208 issue_7，宿主事件/事实面的 sheet 级 facade）：
    // appId 按 kind 反查 manifest、sheetId 由本句柄带上——子应用不自报身份。
    // options: { summary?, data? }（不透明附带数据，宿主不解释）。
    // 事件语义见 @steer/protocol events.ts（封闭框架词汇以 steer. 为保留前缀）。
    function publishEvent(name, options) {
        const spec = AppRegistry.surfaceSpec(kind)
        const appId = spec.appId !== undefined ? String(spec.appId) : ""
        EventBus.publish(appId, String(name), Object.assign({}, options || {}, { sheetId: sheetId }))
    }

    onTitleChanged: {
        const clean = _sanitize(title)
        if (clean !== title)
            title = clean
        else
            ShellStore.handleTitleChanged(sheetId)
    }

    // 状态变化 → 读侧重算容器行计数（与标题同一派生回调；不触发布局落盘）
    onBusyChanged: ShellStore.handleStatusChanged(sheetId)
    onWaitingChanged: ShellStore.handleStatusChanged(sheetId)
    onUnreadChanged: ShellStore.handleStatusChanged(sheetId)
    onFailedChanged: ShellStore.handleStatusChanged(sheetId)
    onLastActiveAtChanged: ShellStore.handleStatusChanged(sheetId)

    // 卫生：控制字符剥离、去首尾空白、超长截断
    function _sanitize(t) {
        let s = String(t).replace(/[\u0000-\u001f\u007f]/g, "").trim()
        if (s.length > 200)
            s = s.substring(0, 200)
        return s
    }
}
