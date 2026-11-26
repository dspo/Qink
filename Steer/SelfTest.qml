pragma ComponentBehavior: Bound
import QtQuick

// 自检驱动（仅 STEER_SELFTEST=1 时由 main 装载）：向 C++ 自检（src/selftest.cpp）
// 暴露状态注入与数据读取。正常启动不创建，不参与 UI；注入只改内存模型不落盘。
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
}
