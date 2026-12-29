// STEER_SELFTEST=1 的自检驱动：合成鼠标事件跑真实 MouseArea 拖拽管线，
// 并直调 CanvasView 的落点/落子函数覆盖纯逻辑分支。只断言内存模型。
// P 组经真实管道驱动 Pi 会话桥（宿主 ↔ 测试桩 stub-pi-harness.mjs），并冒烟
// 真实前端产物的装载（视图地址、#root 挂载、JS 控制台无错误），另含登录
// shell 环境注入（ZDOTDIR 夹具）、握手版本校验与启动失败作废通知的用例。
// R 组（STEER_SELFTEST_REAL_HARNESS=1）改接真实后端做端到端；
// T 组（STEER_SELFTEST_QUIT_OPEN=1）验证开着会话页正常退出，判据含进程退出码。
// X 组（STEER_SELFTEST_RESTORE=1）：持久化重启环——夹具在引擎装载前播入
// 隔离的状态根，断言 v1 布局按 restore 策略还原、关闭/归档立即持久化。
#include "selftest.h"

#include "selftest_util.h"

namespace SteerSelfTest {

// ---- 持久化重启环夹具（STEER_SELFTEST_RESTORE=1，main.cpp 在引擎装载前调用）----
// 向 STEER_STATE_ROOT 播一套 v1 状态：一个容器，分屏两组——
//   左组 session（auto）：装载即后台重建 body；同组另有 piano（auto，Piano 四期
//   重启恢复验证：描述符还原为常驻 body，真 sidecar 在场时同键 attach 就位）；
//   右组 web（manual）：恢复为占位（RestoreGateSheet），titleCache 落页签，
//   描述符带 params.url 供「重新打开」后验证种子。
// id/nid 全部写实。Workspaces 在构造函数里读盘，夹具必须先于引擎装载落盘。
void seedRestoreFixture() {
    const QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        qWarning() << "selftest: RESTORE 夹具需要 STEER_STATE_ROOT";
        return;
    }
    QDir().mkpath(root + QStringLiteral("/layouts"));

    const QString sessionId = QStringLiteral("session:01234567-89ab-cdef-0123-456789abcdef");
    const QString webId = QStringLiteral("web:c-fixture-1-1");
    const QString cid = QStringLiteral("c-fixture-1");
    const QString web2Id = QStringLiteral("web:c-fixture-2-1");
    const QString cid2 = QStringLiteral("c-fixture-2");
    // Piano 夹具页签（id 写实 piano:<容器>-<n>，与 ShellDeriveLogic::nextSheetId 同形）：
    // 它的 attach 按键建会话要真实 cwd，落在状态根下的夹具目录
    const QString pianoId = QStringLiteral("piano:c-fixture-1-1");
    QDir().mkpath(root + QStringLiteral("/fixture-cwd"));

    const QJsonObject registry{
        {"containers",
         QJsonArray{
             QJsonObject{
                 {"id", cid},
                 {"cwd", QStringLiteral("/tmp/steer-fixture")},
                 {"createdAt", 1700000000000.0},
                 {"updatedAt", 1700000000000.0},
                 {"archived", false},
             },
             // 本轮从未打开的容器：归档它时 persistContainer 必须拒绝投影，
             // 磁盘布局原样保留（N1 回归——曾把真实布局抹成空画布）
             QJsonObject{
                 {"id", cid2},
                 {"cwd", QStringLiteral("/tmp/steer-fixture-2")},
                 {"createdAt", 1700000000000.0},
                 {"updatedAt", 1700000000000.0},
                 {"archived", false},
             },
         }},
        {"activeContainerId", cid},
    };
    const QJsonObject projects{
        {"v", 1},
        // 项目读侧投影夹具（PR multi-root）：旧单根形状（只有 path 字段，Zu
        // 同源）兼容投影成单根 primary；多根形状 path 投影主根
        {"projects",
         QJsonArray{
             QJsonObject{
                 {"id", QStringLiteral("p-legacy-1")},
                 {"name", QStringLiteral("旧单根项目")},
                 {"path", QStringLiteral("/tmp/steer-fixture")},
                 {"position", 0},
             },
             QJsonObject{
                 {"id", QStringLiteral("p-roots-1")},
                 {"name", QStringLiteral("多根项目")},
                 {"roots",
                  QJsonArray{
                      QJsonObject{{"path", QStringLiteral("/tmp/steer-fixture")},
                                  {"primary", false}},
                      QJsonObject{{"path", QStringLiteral("/tmp/steer-fixture-2")},
                                  {"primary", true}},
                  }},
                 {"position", 1},
             },
         }},
        {"membership", QJsonObject{}},
    };
    const QJsonObject fixtureLayout{
        {"v", 1},
        {"root",
         QJsonObject{
             {"type", QStringLiteral("split")},
             {"nid", QStringLiteral("n1")},
             {"axis", QStringLiteral("h")},
             {"sizes", QJsonArray{0.5, 0.5}},
             {"children",
              QJsonArray{
                  QJsonObject{{"type", QStringLiteral("tabs")},
                              {"nid", QStringLiteral("n2")},
                              {"sheets", QJsonArray{sessionId, pianoId}}},
                  QJsonObject{{"type", QStringLiteral("tabs")},
                              {"nid", QStringLiteral("n3")},
                              {"sheets", QJsonArray{webId}}},
              }},
         }},
        {"active", QJsonObject{{"n2", 0}, {"n3", 0}}},
        {"zoom", QStringLiteral("")},
        {"sheets",
         QJsonObject{
             {sessionId,
              QJsonObject{
                  {"kind", QStringLiteral("session")},
                  {"restore", QStringLiteral("auto")},
                  {"titleCache", QStringLiteral("夹具会话")},
                  {"params", QJsonObject{}},
              }},
             {pianoId,
              QJsonObject{
                  {"kind", QStringLiteral("piano")},
                  {"restore", QStringLiteral("auto")},
                  {"titleCache", QStringLiteral("夹具 Piano")},
                  {"params", QJsonObject{{"workspaceRoot", root + QStringLiteral("/fixture-cwd")}}},
              }},
             {webId,
              QJsonObject{
                  {"kind", QStringLiteral("web")},
                  {"restore", QStringLiteral("manual")},
                  {"titleCache", QStringLiteral("夹具网页标题")},
                  {"params",
                   QJsonObject{{"url", QStringLiteral("qrc:///steer/selftest-title/index.html")}}},
              }},
         }},
    };

    const auto write = [&root](const QString &name, const QJsonObject &obj) {
        QFile file(root + QLatin1Char('/') + name);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            qWarning() << "selftest: RESTORE 夹具写不进" << name;
            return;
        }
        file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    };
    write(QStringLiteral("registry.json"), registry);
    write(QStringLiteral("projects.json"), projects);
    write(QStringLiteral("layouts/c-fixture-1.json"), fixtureLayout);
    write(QStringLiteral("layouts/c-fixture-2.json"),
          QJsonObject{
              {"v", 1},
              {"root",
               QJsonObject{
                   {"type", QStringLiteral("tabs")},
                   {"nid", QStringLiteral("n1")},
                   {"sheets", QJsonArray{web2Id}},
               }},
              {"active", QJsonObject{{"n1", 0}}},
              {"zoom", QStringLiteral("")},
              {"sheets",
               QJsonObject{
                   {web2Id,
                    QJsonObject{
                        {"kind", QStringLiteral("web")},
                        {"restore", QStringLiteral("manual")},
                        {"titleCache", QStringLiteral("未打开容器的页签")},
                        {"params",
                         QJsonObject{
                             {"url", QStringLiteral("qrc:///steer/selftest-title/index.html")}}},
                    }},
               }},
          });
}

// ---- 占位回归夹具（STEER_SELFTEST_PLACEHOLDER=1）：两容器（A 活动单会话、
// B 双会话分屏）。切容器中途的派生 updateCounts 曾把「已搁置但仍挂 active 名」
// 的容器按活树读，误回收其句柄——本夹具钉死该中间态不再伤句柄
void seedPlaceholderFixture() {
    const QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        qWarning() << "selftest: PH 夹具需要 STEER_STATE_ROOT";
        return;
    }
    QDir().mkpath(root + QStringLiteral("/layouts"));
    const QString cidA = QStringLiteral("c-ph-a");
    const QString cidB = QStringLiteral("c-ph-b");
    const QString sa = QStringLiteral("session:aaaaaaaa-0000-0000-0000-000000000001");
    const QString sb1 = QStringLiteral("session:bbbbbbbb-0000-0000-0000-000000000001");
    const QString sb2 = QStringLiteral("session:bbbbbbbb-0000-0000-0000-000000000002");
    const auto desc = [](const QString &title) {
        return QJsonObject{
            {"kind", QStringLiteral("session")},
            {"restore", QStringLiteral("auto")},
            {"titleCache", title},
            {"params", QJsonObject{}},
        };
    };
    const QJsonObject registry{
        {"containers",
         QJsonArray{
             QJsonObject{{"id", cidA},
                         {"cwd", QStringLiteral("/tmp/steer-ph")},
                         {"createdAt", 1700000000000.0},
                         {"updatedAt", 1700000000000.0},
                         {"archived", false}},
             QJsonObject{{"id", cidB},
                         {"cwd", QStringLiteral("/tmp/steer-ph")},
                         {"createdAt", 1700000000001.0},
                         {"updatedAt", 1700000000001.0},
                         {"archived", false}},
         }},
        {"activeContainerId", cidA},
    };
    const QJsonObject projects{{"v", 1}, {"projects", QJsonArray{}}, {"membership", QJsonObject{}}};
    const QJsonObject layoutA{
        {"v", 1},
        {"root", QJsonObject{{"type", QStringLiteral("tabs")},
                             {"nid", QStringLiteral("n1")},
                             {"sheets", QJsonArray{sa}}}},
        {"active", QJsonObject{{"n1", 0}}},
        {"zoom", QStringLiteral("")},
        {"sheets", QJsonObject{{sa, desc(QStringLiteral("PH 会话 A"))}}},
    };
    const QJsonObject layoutB{
        {"v", 1},
        {"root",
         QJsonObject{
             {"type", QStringLiteral("split")},
             {"nid", QStringLiteral("n3")},
             {"axis", QStringLiteral("h")},
             {"sizes", QJsonArray{0.5, 0.5}},
             {"children",
              QJsonArray{
                  QJsonObject{{"type", QStringLiteral("tabs")},
                              {"nid", QStringLiteral("n1")},
                              {"sheets", QJsonArray{sb1}}},
                  QJsonObject{{"type", QStringLiteral("tabs")},
                              {"nid", QStringLiteral("n2")},
                              {"sheets", QJsonArray{sb2}}},
              }},
         }},
        {"active", QJsonObject{{"n1", 0}, {"n2", 0}}},
        {"zoom", QStringLiteral("")},
        {"sheets", QJsonObject{{sb1, desc(QStringLiteral("PH 会话 B1"))},
                               {sb2, desc(QStringLiteral("PH 会话 B2"))}}},
    };
    const auto write = [&root](const QString &name, const QJsonObject &obj) {
        QFile file(root + QLatin1Char('/') + name);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            qWarning() << "selftest: PH 夹具写不进" << name;
            return;
        }
        file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    };
    write(QStringLiteral("registry.json"), registry);
    write(QStringLiteral("projects.json"), projects);
    write(QStringLiteral("layouts/c-ph-a.json"), layoutA);
    write(QStringLiteral("layouts/c-ph-b.json"), layoutB);
}

// SETTINGS 组合入口（定义见 selftest_settings.cpp；声明放这里而非
// selftest_util.h——本任务文件所有权只含 selftest.cpp 分发面）
int runSettings(QQuickWindow *window, QQuickItem *selfTest);

// CAP 组合入口（定义见 selftest_capabilities.cpp；声明放这里而非
// selftest_util.h——同款所有权纪律）
int runCapabilities(QQuickWindow *window, QQuickItem *selfTest);

// EVENTS 组合入口（定义见 selftest_events.cpp；同款所有权纪律）
int runEvents(QQuickWindow *window, QQuickItem *selfTest);

// NOTIFY 组合入口（定义见 selftest_notify.cpp；同款所有权纪律）
int runNotify(QQuickWindow *window, QQuickItem *selfTest);

// BADGE 组合入口（定义见 selftest_badge.cpp；同款所有权纪律）
int runBadge(QQuickWindow *window, QQuickItem *selfTest);

// QUICKIDEA 组合入口（定义见 selftest_quickidea.cpp）
int runQuickIdea(QQuickWindow *window, QQuickItem *selfTest);

// BROWSER_CONTEXT 组合入口（定义见 selftest_browser_context.cpp）
int runBrowserContext(QQuickWindow *window, QQuickItem *selfTest);

// SHEET_API 组合入口（定义见 selftest_sheet_exposure.cpp）
int runSheetExposure(QQuickWindow *window, QQuickItem *selfTest);

// PIANO 组合入口（定义见 selftest_piano.cpp）：真实 piano-harness sidecar 端到端
int runPiano(QQuickWindow *window, QQuickItem *selfTest);

int run(QQmlApplicationEngine *engine) {
    // 注：自检串行锁在 main.cpp 装载 Main QML（建窗/抢焦点）之前就已取得，
    // 持有到进程退出（issues-1209 issue_5；锁不在此处，免得建窗后才串行化）。
    QQuickWindow *window = nullptr;
    for (QObject *root : engine->rootObjects()) {
        window = qobject_cast<QQuickWindow *>(root);
        if (window) break;
    }
    QQuickItem *selfTest = findRootItem(engine, "selfTest");
    if (!window || !selfTest) {
        qWarning() << "selftest: 找不到窗口或自检驱动";
        return 2;
    }
    window->show();
    pump(300);

    QQuickItem *canvas = findItem(window->contentItem(), "canvasView");
    check(canvas != nullptr, "找到 canvasView");
    if (!canvas) return 2;

    if (qEnvironmentVariableIsSet("STEER_SELFTEST_PLACEHOLDER")) return runPlaceholder(selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_RESTORE")) return runRestore(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_TERMINATE")) return runTerminate(selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_CODESPACE"))
        return runCodespace(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_TERMINAL_SHEET"))
        return runTerminalSheet(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_SUBSESSION"))
        return runSubsession(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_SETTINGS")) return runSettings(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_CAPABILITIES"))
        return runCapabilities(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_EVENTS")) return runEvents(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_NOTIFY")) return runNotify(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_BADGE")) return runBadge(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_QUICKIDEA"))
        return runQuickIdea(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_BROWSER_CONTEXT"))
        return runBrowserContext(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_SHEET_API"))
        return runSheetExposure(window, selfTest);
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_PIANO")) return runPiano(window, selfTest);

    runShellGroups(window, selfTest, canvas);
    return runPiGroups(window, selfTest);
}

}  // namespace SteerSelfTest
