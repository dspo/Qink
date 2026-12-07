// mathvisual 截图台架主程序（P3 wave3 泳道 G，offscreen 不弹窗）：md 块
// 行内数学接线（MarkdownBlocks→MathRichText 真路径 + copy 重建）、mermaid
// 深色四图（sequence alt/class/gantt/state）、display Σ 基线探针、0.5px
// 档栅格对照。QML 页在 script/mathvisual/MathVisualShots.qml（自存截图到
// build/shots/mathvisual/）。argv[1]=mermaid 切 mermaid 六图页
// （Steer/thinking/mermaid/MermaidShots.qml → build/shots/mathmermaid/）；
// argv[1]=fixb 切泳道 B 修复验收页（script/fixb/FixBShots.qml →
// build/shots/fixb/）。
#include <QCoreApplication>
#include <QDir>
#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQuickWindow>
#include <QTimer>
#include <cstdio>

int main(int argc, char **argv)
{
    qputenv("QT_QUICK_CONTROLS_STYLE", "Basic");
    QGuiApplication app(argc, argv);

    // 产物目录先建（saveToFile 不自建父目录，孤儿页 CWD 相对路径从
    // worktree 根跑）
    const QByteArray page = argc > 1 ? QByteArray(argv[1]) : QByteArray();
    QDir().mkpath(QStringLiteral("build/shots/mathvisual"));
    if (page == "mermaid")
        QDir().mkpath(QStringLiteral("build/shots/mathmermaid"));
    if (page == "fixb")
        QDir().mkpath(QStringLiteral("build/shots/fixb"));

    QQmlApplicationEngine engine;
    engine.addImportPath(QStringLiteral("qrc:///qt/qml"));
    QObject::connect(
        &engine, &QQmlApplicationEngine::objectCreationFailed, &app,
        []() {
            std::fprintf(stderr, "mathvisual_shots: QML 加载失败\n");
            QCoreApplication::exit(2);
        },
        Qt::QueuedConnection);
    QUrl pageUrl(QStringLiteral("qrc:/qt/qml/Steer/mathvisual/MathVisualShots.qml"));
    if (page == "mermaid")
        pageUrl = QUrl(QStringLiteral("qrc:/qt/qml/Steer/mermaid/MermaidShots.qml"));
    else if (page == "fixb")
        pageUrl = QUrl(QStringLiteral("qrc:/qt/qml/Steer/fixb/FixBShots.qml"));
    engine.load(pageUrl);
    if (engine.rootObjects().isEmpty())
        return 2;

    // 产物台架：90s 兜底退出（渲染挂死不卡 CI）
    QTimer::singleShot(90000, &app, [] {
        std::fprintf(stderr, "mathvisual_shots: 超时兜底退出\n");
        QCoreApplication::exit(3);
    });
    return QCoreApplication::exec();
}
