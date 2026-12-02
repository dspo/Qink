pragma ComponentBehavior: Bound
import QtQuick

// SheetHandle：sheet 的运行时表现元数据句柄，属性上报协议的汇聚点
// （docs/sheet-handle-protocol.md）。
//   - 所有权：ShellStore 按 ensureSheet 创建、随 openSheetsModel 移除销毁
//     （移除即真关闭，容器切换不销毁）；
//     SheetHost 注入给 body，body 写、读侧只读，依赖单向 body → handle → UI。
//   - 写侧规则：last-writer-wins；来源/兜底/节流是各 body 的语义，留给自己；
//     卫生（控制字符剥离、截断）集中在本对象写入口。
//   - 状态通道：busy / unread / failed / lastActiveAt 由 body（当前是会话页）
//     按运行时事实写入，侧栏容器行聚合读；状态变化只重算读侧，不落盘布局。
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
    // 物理在跑（turn / 后台 bash / 压缩 / 子代理；pending 不算，走 unread）
    property bool busy: false
    // 有用户还没看到的新动静（turn 结束或待答提问时 sheet 不可见/窗口不活跃）
    property bool unread: false
    // 最后一轮以 error 结束，或 transport 级失败（open 失败、后端退出）
    property bool failed: false
    // 最近活动时刻（epoch ms）：事件驱动，后台子代理长跑由后端心跳续期
    property real lastActiveAt: 0

    onTitleChanged: {
        const clean = _sanitize(title)
        if (clean !== title)
            title = clean
        else
            ShellStore.handleTitleChanged(sheetId)
    }

    // 状态变化 → 读侧重算容器行计数（与标题同一派生回调；不触发布局落盘）
    onBusyChanged: ShellStore.handleStatusChanged(sheetId)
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
