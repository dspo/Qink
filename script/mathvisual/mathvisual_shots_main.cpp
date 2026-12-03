// mathvisual 截图台架主程序（P3 wave3 泳道 G，offscreen 不弹窗）：md 块
// 行内数学接线（MarkdownBlocks→MathRichText 真路径 + copy 重建）、mermaid
// 深色四图（sequence alt/class/gantt/state）、display Σ 基线探针、0.5px
// 档栅格对照。QML 页在 script/mathvisual/MathVisualShots.qml（自存截图到
// build/shots/mathvisual/）。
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
            std::fprintf(stderr, "mathvisual_shots: QML 加载失败\n");
            QCoreApplication::exit(2);
        },
        Qt::QueuedConnection);
    engine.load(QUrl(QStringLiteral("qrc:/qt/qml/Steer/mathvisual/MathVisualShots.qml")));
    if (engine.rootObjects().isEmpty())
        return 2;

    // 产物台架：90s 兜底退出（渲染挂死不卡 CI）
    QTimer::singleShot(90000, &app, [] {
        std::fprintf(stderr, "mathvisual_shots: 超时兜底退出\n");
        QCoreApplication::exit(3);
    });
    return QCoreApplication::exec();
}
