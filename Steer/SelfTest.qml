pragma ComponentBehavior: Bound
import QtQuick

// 自检驱动（仅 STEER_SELFTEST=1 时由 main 装载）：向 C++ 自检（src/selftest.cpp）
// 暴露状态注入与数据读取。正常启动不创建，不参与 UI；注入走产品路径，写盘
// 落在 main.cpp 隔离出来的 STEER_STATE_ROOT 临时目录，不碰真实 ~/.steer。
Item {
    id: selfTestRoot
    objectName: "selfTest"

    // 注入：内存内新建一个 SessionContainer 并实例化两个 Web 页（对标常规手测场景）
    function setup() {
        ShellStore.createContainerWithPage("", "web")
        ShellStore.instantiate("web", ShellStore.activeNodeNid)
    }

    function activeNid() { return ShellStore.activeNodeNid }
    function layoutJson() { return JSON.stringify(ShellStore.layout) }
    function activeMapJson() { return JSON.stringify(ShellStore.activeMap) }

    // 在指定组追加一个 Web 页（搭建多层树的测试夹具用）
    function addSheetTo(nid) {
        ShellStore.instantiate("web", nid)
    }

    // ---- Pi 会话桥用例（src/selftest.cpp 的 P 组）----

    // 新建一个带「对话」sheet 的容器
    function setupSession() {
        ShellStore.createContainerWithPage("", "session")
    }

    function sheetKind(sheetId) { return ShellStore.handleFor(sheetId).kind }
    // 属性上报协议读侧探针：sheet 当前标题与图标（W 组用）
    function sheetTitle(sheetId) { return ShellStore.handleFor(sheetId).title }
    function sheetIcon(sheetId) { return ShellStore.handleFor(sheetId).icon }
    function piLink() { return PiSessionLink }

    // open 失败通知路径的夹具：对 id「fail-xyz」的桥（桩对该 id 的 open 故意回
    // ok:false），不进任何 WebChannel，只为验证宿主把控制应答失败转告页面
    PiSessionBridge {
        id: openFailBridge
        sessionId: "fail-xyz"
        cwd: "/tmp"
    }
    function failBridge() { return openFailBridge }

    // 常驻 body 层当前持有的 sheetId 列表
    function openSheetIdsJson() {
        var ids = []
        for (var i = 0; i < ShellStore.openSheetsModel.count; i++)
            ids.push(ShellStore.openSheetsModel.get(i).sheetId)
        return JSON.stringify(ids)
    }

    // 关闭根组的唯一 sheet（走产品路径 closeTab）
    function closeOnlySheet() {
        ShellStore.closeTab(ShellStore.layout.nid, 0)
    }

    // ---- 持久化用例（src/selftest.cpp 的 X/Y 组）----

    function containerCount() { return ShellStore.containersModel.count }
    function sheetGated(sheetId) { return ShellStore.isGated(sheetId) }
    function liftGate(sheetId) { return ShellStore.liftGate(sheetId) }
    function closeSheet(sheetId) { return ShellStore.closeSheetById(sheetId) }
    function archiveContainer(cid) { return ShellStore.archiveContainer(cid) }
    // 磁盘上的 v1 布局读回（落盘断言走它，不经内存布局）
    function persistedLayoutJson(cid) {
        return JSON.stringify(Workspaces.loadContainerLayout(cid))
    }
    // LRU 逐出 × 回场用例：新起容器、按 id 回场、读活动容器 id
    function setupOneWeb() { ShellStore.createContainerWithPage("", "web") }
    function activeContainerId() { return ShellStore.activeContainerId }
    function openContainerById(cid) { ShellStore.openContainer(cid) }
}
