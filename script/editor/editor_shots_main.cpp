// editor_shots 主程序（Composer 输入区 Scintilla 重写验收台架，offscreen 不弹窗）：
// 台架页含真实 C++ 类型（SteerScintillaEdit 需要 QApplication，qml 工具纯
// QGuiApplication 装不了），故独立 main；QML 页在
// qrc:/qt/qml/Steer/editor/EditorShots.qml，配置经上下文属性传文件路径。
// 退出后按 config.compare 做 2x 锐度像素对照（边缘梯度均值，2x 显著高于
// 1x 基帧 = dpr 校准实证），不达即非零退出。
#include <QFile>
#include <QImage>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTimer>
#include <QtWidgets/QApplication>
#include <cstdio>

namespace {

// 边缘梯度均值：全图水平相邻像素灰度差的绝对值平均（放大 1000 计）。
// 原生 2x 光栅的墨缘陡峭（梯度高），1x 纹理 2x 放大的平滑插值梯度低——
// 同文本同版式两次抓图的差值即锐度实证
qint64 edgeGradientMean(const QImage &image, qreal *meanOut) {
    if (image.isNull()) return -1;
    const QImage gray = image.convertToFormat(QImage::Format_Grayscale8);
    qint64 total = 0;
    const int w = gray.width();
    const int h = gray.height();
    for (int y = 0; y < h; ++y) {
        const uchar *line = gray.constScanLine(y);
        for (int x = 1; x < w; ++x)
            total += qAbs(static_cast<int>(line[x]) - static_cast<int>(line[x - 1]));
    }
    const qint64 count = static_cast<qint64>(w) * (h - 1 > 0 ? h : 1);
    const qreal mean = count > 0 ? static_cast<qreal>(total) / static_cast<qreal>(count) : 0.0;
    if (meanOut) *meanOut = mean;
    return total;
}

}  // namespace

int main(int argc, char **argv) {
    // QT_QUICK_BACKEND=software 下 Qt Quick 照常出帧；offscreen 平台保证不弹窗
    qputenv("QT_QPA_PLATFORM", "offscreen");
    qputenv("QT_QUICK_CONTROLS_STYLE", "Basic");
    QApplication app(argc, argv);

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
            const QString sharpPath = cfg.value(QLatin1String("shot")).toString();
            const QString basePath = cfg.value(QLatin1String("compare")).toString();
            if (!sharpPath.isEmpty() && !basePath.isEmpty()) {
                qreal sharpMean = 0.0;
                qreal baseMean = 0.0;
                edgeGradientMean(QImage(sharpPath), &sharpMean);
                edgeGradientMean(QImage(basePath), &baseMean);
                const bool pass = baseMean > 0 && sharpMean > baseMean * 1.10;
                std::printf("BENCH sharp: base=%.4f twox=%.4f ratio=%.3f %s\n", baseMean, sharpMean,
                            baseMean > 0 ? sharpMean / baseMean : 0.0, pass ? "PASS" : "FAIL");
                std::fflush(stdout);
                if (!pass) return 4;
            }
            // 评审 A1 像素真值门：cfg.pixel {x,y,r,g,b}（负坐标=距右/下缘偏移）
            // 抓帧逐通道对照——字节序互换在近灰主题下肉眼难辨，通道差取色必现形
            const QJsonObject px = cfg.value(QLatin1String("pixel")).toObject();
            if (!px.isEmpty()) {
                const QImage img(sharpPath);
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
