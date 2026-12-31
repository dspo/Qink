// ime_guards runner（P3 泳道 J）：Qt Quick Test 自定义入口，注册 ImeInject
// 单例（SteerIme 模块）后跑 tests/qml/ime/ 下的用例。qmltestrunner 是 Qt 现成
// 入口、无法注类型，故本目标只承担「注册 + 转发」，断言全在 QML 用例内
//（tst_ImeGuards.qml）；ctest 登记 ime_guards_qmltest 在根 CMakeLists。
#include <QtQml/qqml.h>
#include <QtQuickTest/quicktest.h>

#include "imeinject.h"
#include "piano/PianoInboxModel.h"
#include "steer_qml_runner_types.h"

int main(int argc, char *argv[]) {
    registerSteerQmlRunnerTypes();
    qmlRegisterUncreatableType<steer::piano::PianoInboxModel>(
        "Steer", 1, 0, "PianoInboxModel", "PianoInboxModel 由 PianoConversation 持有");
    qmlRegisterSingletonType<ImeInject>(
        "SteerIme", 1, 0, "ImeInject", [](QQmlEngine *qmlEngine, QJSEngine *jsEngine) -> QObject * {
            // 所有权归 QML 引擎（Qt 单例惯例）。
            Q_UNUSED(jsEngine)
            Q_UNUSED(qmlEngine)
            return new ImeInject;
        });
    return quick_test_main(argc, argv, "ime_guards", IME_TEST_SOURCE_DIR);
}
