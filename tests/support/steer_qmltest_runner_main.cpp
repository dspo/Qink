// steer_qmltest_runner：Qt Quick Test 自定义入口（sheet_bridge_base_runner 同款
// 范式）：注册迁入 C++ 的 QML 单例后跑 tests/qml；stock qmltestrunner 无法
// 注册 C++ 类型，run-qml-tests.sh 优先使用本 runner。
#include <QtQuickTest/quicktest.h>

#include "quickidea_qml_mocks.h"
#include "steer_qml_runner_types.h"

int main(int argc, char *argv[]) {
    registerSteerQmlRunnerTypes();
    steer::test::registerQuickIdeaQmlMockTypes();
    return quick_test_main(argc, argv, "steer_qmltest", nullptr);
}
