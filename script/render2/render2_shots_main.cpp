// render2 截图台架主程序（P2 wave2 泳道 Q，offscreen 不弹窗）：
// mermaid 混合分派（sequence/class/gantt 服务 SVG）+ 行内数学机制 B
// （基线探针 / copy 重建 / 按需滑杆两档）。QML 页在
// script/render2/Render2Shots.qml（自存截图到 build/shots/render2/）。
#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQuickWindow>
#include <QTimer>
#include <cstdio>

int main(int argc, char **argv)
{
    qputenv("QT_QUICK_CONTROLS_STYLE", "Basic");
    QGuiApplication app(argc, argv);

    QQmlApplicationEngine engine;
    engine.addImportPath(QStringLiteral("qrc:///qt/qml"));
    QObject::connect(
        &engine, &QQmlApplicationEngine::objectCreationFailed, &app,
        []() {
            std::fprintf(stderr, "render2_shots: QML 加载失败\n");
            QCoreApplication::exit(2);
        },
        Qt::QueuedConnection);
    engine.load(QUrl(QStringLiteral("qrc:/qt/qml/Steer/render2/Render2Shots.qml")));
    if (engine.rootObjects().isEmpty())
        return 2;

    // 产物台架：90s 兜底退出（渲染挂死不卡 CI）
    QTimer::singleShot(90000, &app, [] {
        std::fprintf(stderr, "render2_shots: 超时兜底退出\n");
        QCoreApplication::exit(3);
    });
    return QCoreApplication::exec();
}
