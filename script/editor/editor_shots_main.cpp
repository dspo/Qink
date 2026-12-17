// editor_shots 主程序（Composer 输入区 QuickMirror 编辑器验收台架，offscreen
// 不弹窗）：台架页含真实 C++ QML 模块 QuickMirror.Editor（EditorView），故独立
// main；QML 页在 qrc:/qt/qml/Steer/editor/EditorShots.qml，配置经上下文属性
// 传文件路径。退出后按 config.pixel 做主题通道真值对照，不达即非零退出。
#include <QFile>
#include <QGuiApplication>
#include <QImage>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTimer>
#include <cstdio>

int main(int argc, char **argv) {
    // QT_QUICK_BACKEND=software 下 Qt Quick 照常出帧；offscreen 平台保证不弹窗
    qputenv("QT_QPA_PLATFORM", "offscreen");
    qputenv("QT_QUICK_CONTROLS_STYLE", "Basic");
    QGuiApplication app(argc, argv);

    QString configPath;
    QQmlApplicationEngine engine;
    engine.addImportPath(QStringLiteral("qrc:///qt/qml"));
    // QML 侧 Qt.exit(code)（断言失败计数非零退出）→ 事件循环退出码：
    // QQmlApplicationEngine 只自动连接 quit()，exit(int) 须显式连接
    QObject::connect(
        &engine, &QQmlEngine::exit, &app, [](int code) { QCoreApplication::exit(code); },
        Qt::QueuedConnection);
    if (argc > 1) {
        configPath = QString::fromLocal8Bit(argv[1]);
        engine.rootContext()->setContextProperty(QStringLiteral("shotConfigPath"),
                                                 QUrl::fromLocalFile(configPath));
    }

    QObject::connect(
        &engine, &QQmlApplicationEngine::objectCreationFailed, &app,
        []() {
            std::fprintf(stderr, "editor_shots: QML 加载失败\n");
            QCoreApplication::exit(2);
        },
        Qt::QueuedConnection);
    engine.load(QUrl(QStringLiteral("qrc:/qt/qml/Steer/editor/EditorShots.qml")));
    if (engine.rootObjects().isEmpty()) return 2;

    // 产物台架：90s 兜底退出（抓图回调挂死不卡 CI）
    QTimer::singleShot(90000, &app, [] {
        std::fprintf(stderr, "editor_shots: 超时兜底退出\n");
        QCoreApplication::exit(3);
    });
    const int exitCode = QCoreApplication::exec();

    // 退出后锐度对照（config.compare → 1x 基帧路径；本帧为 2x 帧路径）
    if (!configPath.isEmpty() && exitCode == 0) {
        QFile cfgFile(configPath);
        if (cfgFile.open(QIODevice::ReadOnly)) {
            const QJsonObject cfg = QJsonDocument::fromJson(cfgFile.readAll()).object();
            const QString shotPath = cfg.value(QLatin1String("shot")).toString();
            // 评审 A1 像素真值门：cfg.pixel {x,y,r,g,b}（负坐标=距右/下缘偏移）
            // 抓帧逐通道对照——字节序互换在近灰主题下肉眼难辨，通道差取色必现形
            const QJsonObject px = cfg.value(QLatin1String("pixel")).toObject();
            if (!px.isEmpty()) {
                const QImage img(shotPath);
                int x = px.value(QLatin1String("x")).toInt();
                int y = px.value(QLatin1String("y")).toInt();
                if (x < 0) x += img.width();
                if (y < 0) y += img.height();
                const QColor got = img.pixelColor(x, y);
                const bool ok = got.red() == px.value(QLatin1String("r")).toInt() &&
                                got.green() == px.value(QLatin1String("g")).toInt() &&
                                got.blue() == px.value(QLatin1String("b")).toInt();
                std::printf("BENCH pixel: want=(%d,%d,%d) got=(%d,%d,%d) %s\n",
                            px.value(QLatin1String("r")).toInt(),
                            px.value(QLatin1String("g")).toInt(),
                            px.value(QLatin1String("b")).toInt(), got.red(), got.green(),
                            got.blue(), ok ? "PASS" : "FAIL");
                std::fflush(stdout);
                if (!ok) return 5;
            }
        }
    }
    return exitCode;
}
