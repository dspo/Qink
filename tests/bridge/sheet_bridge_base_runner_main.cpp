// sheet_bridge_base runner（sub-app 框架 PR1 任务 2b 起，Pi 迁移 qink-plugin-shell
// 后扩面）：Qt Quick Test 自定义入口。桥类型经本目标的 qt_add_qml_module（URI
// SteerHost）静态注册——与主应用同一条 QML_ELEMENT 真实注册路径（评审 r2 附录 A
// 的继承链命题由此固化）；本入口只承担转发，断言全在 QML 用例内
//（tst_SheetBridge.qml：sheet 桥直接创建与发布面、子类继承；
// tst_SidecarChannelWebChannel.qml：插件句柄的发布面）。ime_guards_runner 同款
// 范式：stock qmltestrunner 注不了 C++ 类型，且 -input 递归子目录，故本组用例
// 独立在 tests/bridge/。
#include <QtQuickTest/quicktest.h>

int main(int argc, char *argv[])
{
    return quick_test_main(argc, argv, "sheet_bridge_base", SHEET_BRIDGE_TEST_SOURCE_DIR);
}
