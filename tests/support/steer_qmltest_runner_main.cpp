// steer_qmltest_runner：Qt Quick Test 自定义入口（sheet_bridge_base_runner 同款
// 范式）：注册迁入 C++ 的 QML 单例后跑 tests/qml；stock qmltestrunner 无法
// 注册 C++ 类型，run-qml-tests.sh 优先使用本 runner。
#include <QtQuickTest/quicktest.h>

#include "AnsiHighlighter.h"
#include "TsHighlighter.h"
#include "boundary/qt_ownership.h"
#include "clipboard_fixture.h"
#include "piano_qml_runner_types.h"
#include "quickidea_qml_mocks.h"
#include "steer_qml_runner_types.h"

int main(int argc, char *argv[]) {
    registerSteerQmlRunnerTypes();
    registerPianoQmlTestTypes();
    qmlRegisterSingletonType<AnsiHighlighter>(
        "Steer", 1, 0, "AnsiHighlighter", [](QQmlEngine *, QJSEngine *) -> QObject * {
            return steer::boundary::qt::createQt<AnsiHighlighter>();
        });
    qmlRegisterSingletonType<TsHighlighter>(
        "Steer", 1, 0, "TsHighlighter", [](QQmlEngine *, QJSEngine *) -> QObject * {
            return steer::boundary::qt::createQt<TsHighlighter>();
        });
    steer::test::registerQuickIdeaQmlMockTypes();
    // 剪贴板夹具（图文混贴门控回归）：仅 qmltest runner 注册，不进生产/台架 runner
    qmlRegisterSingletonType<steer::test::ClipboardFixture>(
        "SteerTest", 1, 0, "ClipboardFixture",
        [](QQmlEngine *engine, QJSEngine *jsEngine) -> QObject * {
            Q_UNUSED(engine)
            Q_UNUSED(jsEngine)
            return steer::boundary::qt::createQt<steer::test::ClipboardFixture>();
        });
    return quick_test_main(argc, argv, "steer_qmltest", nullptr);
}
