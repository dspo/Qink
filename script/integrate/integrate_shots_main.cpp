// integrate_shots 主程序（Composer × ScintillaInput 集成验收台架，offscreen
// 不弹窗）：Composer 含真 C++ 引擎件（SteerScintillaEdit 需要 QApplication，
// qml 工具纯 QGuiApplication 装不了），故独立 main；QML 页在
// qrc:/qt/qml/Steer/integrate/IntegrateShots.qml，配置经上下文属性传文件路径。
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMouseEvent>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTimer>
#include <QtWidgets/QApplication>
#include <cstdio>

#include "../../src/backend/boundary/qt_ownership.h"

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
    QString menuShotPath;
    // 菜单抓帧轮询余量：声明在 main 主体栈——exec 循环期间该帧活着；若声明在
    // 下面 if 块内并被 lambda 引用捕获，块出栈后读到的是覆写垃圾（1s 误判
    // 超时强退，UB 实证）
    int menuPollsLeft = 150;
    if (argc > 1) {
        configPath = QString::fromLocal8Bit(argv[1]);
        engine.rootContext()->setContextProperty(QStringLiteral("shotConfigPath"),
                                                 QUrl::fromLocalFile(configPath));
        // 菜单帧落盘路径：QML 断言完成置 menuShotArmed 后由本侧抓窗口层
        //（Controls Popup 挂 window overlay，QML contentItem.grabToImage
        // 无 QML engine 抓不了——QQuickRootItem 报错实证）
        QFile cfgFile(configPath);
        if (cfgFile.open(QIODevice::ReadOnly)) {
            menuShotPath = QJsonDocument::fromJson(cfgFile.readAll())
                               .object()
                               .value(QLatin1String("shot"))
                               .toString();
        }
    }

    QObject::connect(
        &engine, &QQmlApplicationEngine::objectCreationFailed, &app,
        []() {
            std::fprintf(stderr, "integrate_shots: QML 加载失败\n");
            QCoreApplication::exit(2);
        },
        Qt::QueuedConnection);
    engine.load(QUrl(QStringLiteral("qrc:/qt/qml/Steer/integrate/IntegrateShots.qml")));
    if (engine.rootObjects().isEmpty()) return 2;

    // 菜单开态抓帧：轮询 QML 侧 menuShotArmed（断言完成后置位的动态属性），
    // 就绪等一拍渲染（Popup 弹层落帧）再抓窗口层存盘
    if (!menuShotPath.isEmpty()) {
        auto *win = qobject_cast<QQuickWindow *>(engine.rootObjects().value(0));
        if (win != nullptr) {
            auto *poll = steer::boundary::qt::createQt<QTimer>(&app);
            poll->setInterval(200);  // 200ms × 150 = 30s 上限（90s 兜底前置哨）
            QObject::connect(
                poll, &QTimer::timeout, &app, [poll, win, menuShotPath, &menuPollsLeft]() {
                    if (!win->property("menuShotArmed").toBool()) {
                        if (--menuPollsLeft <= 0) {
                            std::fprintf(stderr, "integrate_shots: menuShotArmed 轮询超时\n");
                            QCoreApplication::exit(5);
                        }
                        return;
                    }
                    poll->stop();
                    poll->deleteLater();
                    // 等一拍渲染（Popup 弹层落帧）再抓窗口层存盘
                    QTimer::singleShot(150, win, [win, menuShotPath]() {
                        const bool saved = win->grabWindow().save(menuShotPath);
                        std::fprintf(stderr, "BENCH menu shot %s saved: %s\n",
                                     menuShotPath.toUtf8().constData(), saved ? "true" : "false");
                        // QML 侧断言失败计数（failCount）：菜单帧抓图成功但断言
                        // FAIL 仍非零退出（评审三轮阻断项 5，台架是判据）
                        const int fails = win->property("failCount").toInt();
                        QCoreApplication::exit(saved ? (fails > 0 ? 1 : 0) : 4);
                    });
                });
            poll->start();
        }
    }

    // 外点收起帧：config.clickAt = [x,y] 于 900ms 投递面板外真鼠标按压/释放
    //（Qt 合成事件走窗口投递通路，与 QML MouseArea 真命中同路径；时序与
    // QML 侧 closeCheck 1200ms 收起断言对齐）
    if (!configPath.isEmpty()) {
        QFile cfgFile(configPath);
        if (cfgFile.open(QIODevice::ReadOnly)) {
            const QJsonObject cfg = QJsonDocument::fromJson(cfgFile.readAll()).object();
            const QJsonArray clickAt = cfg.value(QLatin1String("clickAt")).toArray();
            if (clickAt.size() == 2) {
                const QPointF pos(clickAt.at(0).toDouble(), clickAt.at(1).toDouble());
                QTimer::singleShot(900, &app, [pos, &engine]() {
                    auto *win = qobject_cast<QQuickWindow *>(engine.rootObjects().value(0));
                    if (!win) return;
                    QMouseEvent press(QEvent::MouseButtonPress, pos, win->mapToGlobal(pos),
                                      Qt::LeftButton, Qt::LeftButton, Qt::NoModifier);
                    QMouseEvent release(QEvent::MouseButtonRelease, pos, win->mapToGlobal(pos),
                                        Qt::LeftButton, Qt::NoButton, Qt::NoModifier);
                    QCoreApplication::sendEvent(win, &press);
                    QCoreApplication::sendEvent(win, &release);
                });
            }
        }
    }

    // 产物台架：90s 兜底退出（抓图回调挂死不卡 CI）
    QTimer::singleShot(90000, &app, [] {
        std::fprintf(stderr, "integrate_shots: 超时兜底退出\n");
        QCoreApplication::exit(3);
    });
    return QCoreApplication::exec();
}
