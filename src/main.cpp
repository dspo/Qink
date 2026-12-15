#include <QApplication>
#include <QDir>
#include <QIcon>
#include <QQmlApplicationEngine>
#include <QQuickStyle>
#include <QtQml/qqml.h>
#include "LoginShellEnv.h"
#include "selftest.h"
#include "terminal/TermProfile.h"

int main(int argc, char *argv[])
{
    // vendor 压缩 bundle（KaTeX 包装）走运行时 V4 编译（不进 qmlcachegen），
    // 压缩器变量提升模式触发 usedbeforedeclared 静态告警——语义合法、纯噪声。
    // 类别级过滤；自有 QML/JS 仍有 qmllint MaxWarnings=0 门槛兜底。用户已设
    // QT_LOGGING_RULES 时追加而非覆盖。
    {
        const QByteArray rules = qgetenv("QT_LOGGING_RULES");
        const QByteArray filter = "qt.qml.usedbeforedeclared=false";
        qputenv("QT_LOGGING_RULES",
                rules.isEmpty() ? filter : rules + ";" + filter);
    }

    // QtWebEngine 懒初始化（P3 泳道 J，首帧尾刺杠杆）：eager 的
    // QtWebEngineQuick::initialize()（Chromium 早期引导）移到
    // WebEngineInit.ensureInitialized()（首个 web/web-app sheet 实例化时触发）。
    // 这里保留文档契约的廉价半边：initialize() 与 AA_ShareOpenGLContexts 同效
    //（Qt 文档原话），该 attribute 必须先于 QGuiApplication/首个
    // QPlatformOpenGLContext 落定——共享上下文次序不变，只推迟 Chromium 引导。
    // 采纳纪律：firstframe-probe 真机 A/B 采样 + web sheet 功能回归一票否决。
    QCoreApplication::setAttribute(Qt::AA_ShareOpenGLContexts);

    // 跨端一致的控件外观
    QQuickStyle::setStyle("Basic");

    // QApplication（而非 QGuiApplication）：Qt.labs.platform 托盘在无原生实现
    // 的平台走 Widgets 回退，Qt 文档要求使用该模块的应用以 QApplication 起步
    QApplication app(argc, argv);

    // Linux 桌面集成：Wayland 的窗口归属靠 app_id ↔ desktop 文件名（app.steer），
    // 对上桌面入口运行中的窗口才显示品牌图标；macOS/Windows 上无副作用。
    QGuiApplication::setDesktopFileName(QStringLiteral("app.steer"));

    // 窗口/任务栏图标仅服务 Windows/Linux。macOS 上 setWindowIcon 会在运行时
    // 覆盖应用图标（Dock/Cmd+Tab 走 NSApp icon），盖掉 bundle icns——且这里的
    // PNG 是满幅母版（Windows/Linux 惯例），会把 Apple 网格留白版顶掉。
#ifndef Q_OS_MACOS
    QIcon appIcon(QStringLiteral(":/steer/brand/app-icon.png"));
    appIcon.addFile(QStringLiteral(":/steer/brand/app-icon@2x.png"), QSize(256, 256));
    app.setWindowIcon(appIcon);
#endif

    // 子进程环境预热（§4.1/§4.7，异步不阻启动）：登录 shell 环境探针与
    // TERM/terminfo 探针（infocmp/tic）此刻发起、后台完成——首个终端或
    // pi-harness 后端起跑时多半已就绪，不用现场等 shell 配置
    LoginShellEnv::warmUp();
    TermProfile::warmUp();

    QQmlApplicationEngine engine;
    QObject::connect(
        &engine,
        &QQmlApplicationEngine::objectCreationFailed,
        &app,
        []() { QCoreApplication::exit(-1); },
        Qt::QueuedConnection);

    if (qEnvironmentVariableIsSet("STEER_SELFTEST")) {
        // 自检开始写工作区状态（容器/布局持久化），把状态根强制隔离到临时目录
        // ——无视外部导出的 STEER_STATE_ROOT：RESTORE 夹具会覆盖并递归删除
        // 状态根，绝不能落在真实 ~/.steer 或开发者自定的状态根上。
        // PiSessionLink 在后端启动时另行读环境（P 组会在拉起后端前 unset 回
        // 默认路径），与这里的隔离互不干扰。桩后端路径也在装载前定好，
        // 恢复夹具的会话一创建就能按需拉起
        const QString root = QDir::tempPath()
            + QStringLiteral("/steer-selftest-state-%1")
                  .arg(QCoreApplication::applicationPid());
        QDir().mkpath(root + QStringLiteral("/layouts"));
        qputenv("STEER_STATE_ROOT", root.toUtf8());
        qputenv("STEER_PI_HARNESS",
                QByteArrayLiteral(STEER_SOURCE_DIR) + QByteArrayLiteral("/script/stub-pi-harness.mjs"));
        // 持久化重启环（STEER_SELFTEST_RESTORE=1）：在引擎装载前把 v1 布局
        // 夹具播进状态根，Workspaces 随启动读入，断言按 restore 策略还原
        if (qEnvironmentVariableIsSet("STEER_SELFTEST_RESTORE"))
            SteerSelfTest::seedRestoreFixture();
        if (qEnvironmentVariableIsSet("STEER_SELFTEST_PLACEHOLDER"))
            SteerSelfTest::seedPlaceholderFixture();
        // SHELL_PLUGIN 组（算式演示，qink-plugin-shell 端到端）：开发态入口门开。
        // AppRegistry 单例在 Main 装载时构造（ShellStore.kindSpecs 首次读它），
        // devMenu 在构造里读 env——必须赶在 engine.loadFromModule("Steer", "Main")
        // 之前置位，否则菜单不现、自检的开发菜单探针落空
        if (qEnvironmentVariableIsSet("STEER_SELFTEST_SHELL_PLUGIN"))
            qputenv("STEER_DEV_MENU", "1");
    }

    engine.loadFromModule("Steer", "Main");
    if (engine.rootObjects().isEmpty())
        return -1;

    // 退出前把活动容器布局同步落盘（关窗走 Main.qml onClosing；Cmd+Q 与程序性
    // 退出不经 closing，这里经 qmlTypeId 取回 ShellStore 单例直调兜底。连接放在
    // 装载之后：singletonInstance 会按需实例化，过早取会打破装载次序）
    QObject::connect(&app, &QGuiApplication::aboutToQuit, &engine, [&engine]() {
        const int tid = qmlTypeId("Steer", 1, 0, "ShellStore");
        if (tid < 0)
            return;
        QObject *store = engine.singletonInstance<QObject *>(tid);
        if (store)
            QMetaObject::invokeMethod(store, "flushPersist");
    });

    if (qEnvironmentVariableIsSet("STEER_SELFTEST")) {
        // 自检：真实 UI + 注入场景，合成鼠标跑拖拽管线（src/selftest.cpp）
        engine.loadFromModule("Steer", "SelfTest");
        if (engine.rootObjects().size() < 2)
            return -1;
        return SteerSelfTest::run(&engine);
    }

    return app.exec();
}
