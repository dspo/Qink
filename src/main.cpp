#include <QtQml/qqml.h>

#include <QApplication>
#include <QDir>
#include <QIcon>
#include <QLocale>
#include <QLockFile>
#include <QQmlApplicationEngine>
#include <QQuickGraphicsConfiguration>
#include <QQuickStyle>
#include <QQuickWindow>
#include <memory>

#include "LoginShellEnv.h"
#include "selftest.h"
#include "terminal/TermProfile.h"
#include "terminal/authority/TerminalAuthority.h"

int main(int argc, char *argv[]) {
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

    // 自检按中文页面写断言（SC 组对页面文案的大量 includes/contains 断言，装载块
    // 摘要、visualize 提示、派发卡动词……），页面 locale 取 navigator.language，
    // WebEngine 从系统 locale（LANG）派生：runner 是英文环境时整组必红。自检进程
    // 在 QApplication 构造前把 locale 钉成中文，不依赖宿主语言。只在 STEER_SELFTEST
    // 下生效，正常运行跟随系统。
    if (qEnvironmentVariableIsSet("STEER_SELFTEST")) {
        qputenv("LANG", QByteArrayLiteral("zh_CN.UTF-8"));
        qputenv("LC_ALL", QByteArrayLiteral("zh_CN.UTF-8"));
        // Qt 把默认 locale 交给 WebEngine 作 Chromium 的界面语言（navigator.language
        // 从它派生）；只改环境变量不够——QApplication 构造时已经读过了系统 locale
        QLocale::setDefault(QLocale(QLocale::Chinese, QLocale::SimplifiedChineseScript));
    }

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
    QGuiApplication::setWindowIcon(appIcon);  // 静态成员经类名访问
#endif

    // 子进程环境预热（§4.1/§4.7，异步不阻启动）：登录 shell 环境探针与
    // TERM/terminfo 探针（infocmp/tic）此刻发起、后台完成——首个终端或
    // pi-harness 后端起跑时多半已就绪，不用现场等 shell 配置
    LoginShellEnv::warmUp();
    TermProfile::warmUp();

    // selftest 串行锁：必须在装载 Main QML（窗口创建/显示、抢焦点）之前拿到
    //——同机 selftest 各组合/多实例一律串行（剪贴板、输入焦点等 OS 级共享
    // 资源互扰，issues-1209 issue_5）。声明在 engine 之前、持有到进程退出
    //（engine 先析构、锁后释），进程崩了由 QLockFile 按 PID 判陈旧自愈。
    std::unique_ptr<QLockFile> selftestLock;

    QQmlApplicationEngine engine;
    QObject::connect(
        &engine, &QQmlApplicationEngine::objectCreationFailed, &app,
        []() { QCoreApplication::exit(-1); }, Qt::QueuedConnection);

    if (qEnvironmentVariableIsSet("STEER_SELFTEST")) {
        // 用户隔离的锁文件名：按家目录的 base64url 取 key（不依赖可能缺省的
        // USER/USERNAME 环境变量，同一用户的不同 shell/实例必落到同一锁）
        const QByteArray key = QDir::homePath().toUtf8().toBase64(QByteArray::Base64UrlEncoding |
                                                                  QByteArray::OmitTrailingEquals);
        selftestLock =
            std::make_unique<QLockFile>(QDir::tempPath() + QStringLiteral("/steer-selftest-") +
                                        QString::fromLatin1(key) + QStringLiteral(".lock"));
        selftestLock->setStaleLockTime(0);  // 只按 PID 判死锁，长跑不因超时被抢
        if (!selftestLock->tryLock(0)) {
            if (selftestLock->error() == QLockFile::LockFailedError) {
                qWarning().noquote() << "selftest: 另一个 selftest 正在运行——同机 selftest "
                                        "各组合一律串行，等它结束…";
                if (!selftestLock->tryLock(15 * 60 * 1000)) {
                    qWarning() << "selftest: 等待串行锁超时（15 分钟），退出";
                    return 2;
                }
            } else {
                // 锁文件建不了（如 TMPDIR 不可写）：不因此卡死自检，告警后继续
                qWarning() << "selftest: 串行锁不可用（错误码" << selftestLock->error()
                           << "），跳过并发保护继续";
                selftestLock.reset();
            }
        }

        // 自检开始写工作区状态（容器/布局持久化），把状态根强制隔离到临时目录
        // ——无视外部导出的 STEER_STATE_ROOT：RESTORE 夹具会覆盖并递归删除
        // 状态根，绝不能落在真实 ~/.steer 或开发者自定的状态根上。
        // sidecar 在后端启动时另行读环境（P 组会在拉起后端前 unset 回
        // 默认路径），与这里的隔离互不干扰。桩后端路径也在装载前定好，
        // 恢复夹具的会话一创建就能按需拉起
        const QString root =
            QDir::tempPath() +
            QStringLiteral("/steer-selftest-state-%1").arg(QCoreApplication::applicationPid());
        QDir().mkpath(root + QStringLiteral("/layouts"));
        qputenv("STEER_STATE_ROOT", root.toUtf8());
        qputenv("STEER_PI_HARNESS", QByteArrayLiteral(STEER_SOURCE_DIR) +
                                        QByteArrayLiteral("/script/stub-pi-harness.mjs"));
        // 持久化重启环（STEER_SELFTEST_RESTORE=1）：在引擎装载前把 v1 布局
        // 夹具播进状态根，Workspaces 随启动读入，断言按 restore 策略还原。
        // 夹具里的 piano auto 页签一装载就拉起真 sidecar：本组断言不在环境面，
        // 登录 shell 探针必须在装载前关掉（PIANO 组在入口设同名变量，但它
        // 的页签是测试自己建的；这里页签随装载还原，只能更早）
        if (qEnvironmentVariableIsSet("STEER_SELFTEST_RESTORE")) {
            qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
            SteerSelfTest::seedRestoreFixture();
        }
        if (qEnvironmentVariableIsSet("STEER_SELFTEST_PLACEHOLDER"))
            SteerSelfTest::seedPlaceholderFixture();
    }

    engine.loadFromModule("Steer", "Main");
    if (engine.rootObjects().isEmpty()) return -1;
    // 终端自绘 QSG 几何（TerminalFrameNode）在默认 2D 深度缓冲下 z 全为 0，
    // 同节点内先提交的格子背景会盖住后提交的光标/hover 下划线等叠加层。
    // 关闭 2D 深度缓冲，场景图按提交顺序画家算法合成（与 render_test 同口径）；
    // 须在事件循环启动、场景图初始化前设置。
    for (QObject *rootObj : engine.rootObjects()) {
        if (auto *win = qobject_cast<QQuickWindow *>(rootObj)) {
            QQuickGraphicsConfiguration conf = win->graphicsConfiguration();
            conf.setDepthBufferFor2D(false);
            win->setGraphicsConfiguration(conf);
        }
    }

    // 退出前把活动容器布局同步落盘（关窗走 Main.qml onClosing；Cmd+Q 与程序性
    // 退出不经 closing，这里经 qmlTypeId 取回 ShellStore 单例直调兜底。连接放在
    // 装载之后：singletonInstance 会按需实例化，过早取会打破装载次序）
    QObject::connect(&app, &QGuiApplication::aboutToQuit, &engine, [&engine]() {
        // 退出清理：终止并回收所有终端 authority actor/PTY（未走 sheet drain
        // 的异常退出/未来 harness 终端同样清场；静态单例析构晚于事件循环）。
        TerminalService::instance().shutdown();
        const int tid = qmlTypeId("Steer", 1, 0, "ShellStore");
        if (tid < 0) return;
        QObject *store = engine.singletonInstance<QObject *>(tid);
        if (store) QMetaObject::invokeMethod(store, "flushPersist");
    });

    if (qEnvironmentVariableIsSet("STEER_SELFTEST")) {
        // 自检：真实 UI + 注入场景，合成鼠标跑拖拽管线（src/selftest.cpp）
        engine.loadFromModule("Steer", "SelfTest");
        if (engine.rootObjects().size() < 2) return -1;
        return SteerSelfTest::run(&engine);
    }

    return QApplication::exec();
}
