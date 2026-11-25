#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQuickStyle>
#include <QtWebEngineQuick/qtwebenginequickglobal.h>

int main(int argc, char *argv[])
{
    // QtWebEngine 必须在 QGuiApplication 构造之前初始化（浏览器面板后续接线时使用）
    QtWebEngineQuick::initialize();

    // 跨端一致的控件外观
    QQuickStyle::setStyle("Basic");

    QGuiApplication app(argc, argv);

    QQmlApplicationEngine engine;
    QObject::connect(
        &engine,
        &QQmlApplicationEngine::objectCreationFailed,
        &app,
        []() { QCoreApplication::exit(-1); },
        Qt::QueuedConnection);

    engine.loadFromModule("Steer", "Main");
    if (engine.rootObjects().isEmpty())
        return -1;

    return app.exec();
}
