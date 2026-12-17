// WebEngineInit 实现（P3 泳道 J）。架构注释主册在头文件，此处只留接线细节。
#include "WebEngineInit.h"

#include <QtWebEngineQuick/qtwebenginequickglobal.h>

#include <QJSEngine>
#include <QQmlEngine>

#include "boundary/qt_ownership.h"

QObject *WebEngineInit::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<WebEngineInit>(nullptr);
}

WebEngineInit::WebEngineInit(QObject *parent) : QObject(parent) {}

WebEngineInit::~WebEngineInit() = default;

bool WebEngineInit::ensureInitialized() {
    // 幂等：QtWebEngineQuick::initialize() 自身也有静态守卫，这里的显式旗标让
    // 「已懒化」可被 initialized() 诊断，并免去重复调用进入 Qt 内部判断。
    if (m_initialized) return false;
    m_initialized = true;
    QtWebEngineQuick::initialize();
    return true;
}
