// quickidea_navigation_test：NavigationController / HoverController 的鼠标语言服务交互
// 回归（对标 OpenIDEA navigation.ts / usages.ts / hover.ts，详设见
// docs/reviews/quickidea-lsp-mouse-index-design.md）：
//   1. goto kind 分流：definition / declaration / implementation / typeDefinition 各发各的
//      lsp_goto kind（曾回归为全部写死 definition）；
//   2. self-target → 用法：仅 definition 且唯一定义就是点击位置时改显示用法（含跨行
//      rangeContains）；declaration 不走此分支；
//   3. 用法弹窗竞态：dismiss 后晚到的 references 响应不得重开弹窗；切文档关闭弹窗；
//   4. 用法数量分流：0 条只提示、1 条直接跳转、多条弹窗；
//   5. 鼠标手势判定：中键无修饰键 / 左键仅主修饰键导航，其它组合不导航；
//   6. hover 链接态失效：切文档 / 编辑后 clearLink。
// 架构同 quickidea_server_test：真 IdeServerHost + tests/quickidea/fake_server.py，fake 经
// 环境变量（FAKE_LSP_GOTO_SELF / FAKE_LSP_GOTO_KINDS / FAKE_LSP_REFERENCES_*）控制应答。
#include <QCoreApplication>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTemporaryDir>
#include <QTimer>
#include <algorithm>
#include <functional>
#include <memory>

#include "boundary/qt_ownership.h"
#include "document_context.h"
#include "hover_controller.h"
#include "ide_server_host.h"
#include "ide_window_session.h"
#include "location_model.h"
#include "lsp_client.h"
#include "navigation_controller.h"

using quickidea::DocumentContext;
using quickidea::DocumentQueries;
using quickidea::HoverController;
using quickidea::IdeServerHost;
using quickidea::IdeWindowSession;
using quickidea::LocationModel;
using quickidea::LspClient;
using quickidea::NavigationController;
using quickidea::RpcResult;

namespace {

int s_failures = 0;

void check(bool ok, const QString &what) {
    if (ok) {
        qInfo().noquote() << "PASS" << what;
    } else {
        qWarning().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

void pump(int ms) {
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
}

bool waitUntil(const std::function<bool()> &cond, int timeoutMs = 5000) {
    QElapsedTimer timer;
    timer.start();
    while (!cond() && timer.elapsed() < timeoutMs) {
        pump(20);
    }
    return cond();
}

// fake server 场景开关（子进程只能经文件读取，见 fake_server.py FAKE_LSP_STATE_FILE）。
void setLspState(const QString &path, bool gotoSelf, int referencesN, int delayMs = 0,
                 bool referencesError = false) {
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly)) {
        return;
    }
    QJsonObject state;
    state.insert(QStringLiteral("goto_self"), gotoSelf);
    state.insert(QStringLiteral("references_n"), referencesN);
    state.insert(QStringLiteral("references_delay_ms"), delayMs);
    state.insert(QStringLiteral("references_error"), referencesError);
    file.write(QJsonDocument(state).toJson(QJsonDocument::Compact));
}

// 主修饰键（与 HoverController::pointerMoved 的 kPrimaryModifier 同口径）。
constexpr int kPrimary =
#ifdef Q_OS_MACOS
    static_cast<int>(Qt::MetaModifier);
#else
    static_cast<int>(Qt::ControlModifier);
#endif

QStringList readKinds(const QString &path) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        return {};
    }
    return QString::fromUtf8(file.readAll()).split(QLatin1Char('\n'), Qt::SkipEmptyParts);
}

// 测试用轻量查询：绑定字符串快照（与生产 EditorView rope 查询同口径）。
std::shared_ptr<const DocumentQueries> stringQueries(const QString &text) {
    auto queries = std::make_shared<DocumentQueries>();
    queries->length = [text]() -> int { return static_cast<int>(text.size()); };
    queries->lineColAt = [text](int offset) -> quickidea::TextPosition {
        return quickidea::textPositionForOffset(text, offset);
    };
    queries->offsetForPosition = [text](int line, int col) -> int {
        return quickidea::offsetForTextPosition(text, line, col);
    };
    queries->lineTextAt = [text](int offset) -> QString {
        const int pos = std::clamp(offset, 0, static_cast<int>(text.size()));
        const qsizetype newline = text.lastIndexOf(QLatin1Char('\n'), pos - 1);
        const int start = static_cast<int>(newline) + 1;
        const qsizetype end = text.indexOf(QLatin1Char('\n'), start);
        return text.mid(start, (end < 0 ? text.size() : end) - start);
    };
    queries->wordPrefixAt = [text](int offset) -> QString {
        const int pos = std::clamp(offset, 0, static_cast<int>(text.size()));
        const int start = quickidea::wordStartOffset(text, pos);
        return text.mid(start, pos - start);
    };
    return queries;
}

DocumentContext makeContext(int docId, const QString &path, const QString &text, int cursor,
                            quint64 version = 1) {
    DocumentContext context;
    context.docId = docId;
    context.path = path;
    context.cursor = cursor;
    context.version = version;
    context.queries = stringQueries(text);
    return context;
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    qputenv("QT_QPA_PLATFORM", "offscreen");

    const QString fakePath = QString::fromUtf8(QUICKIDEA_FAKE_SERVER);
    check(QFileInfo::exists(fakePath), QStringLiteral("夹具：fake_server.py 存在"));

    QTemporaryDir tmp;
    QTemporaryDir project;
    if (!tmp.isValid() || !project.isValid()) {
        check(false, QStringLiteral("夹具：临时目录可用"));
        return 1;
    }
    // 打开的文档：两行，第 0 行第 0..4 列是符号 "load_"（self-target 用）。
    const QString docPath = project.path() + QStringLiteral("/main.rs");
    {
        QFile f(docPath);
        check(f.open(QIODevice::WriteOnly), QStringLiteral("夹具：写入测试文档"));
        f.write("load_session<B>() -> Session\nfn other() {}\n");
    }
    const QString kindsFile = tmp.path() + QStringLiteral("/kinds.txt");
    const QString stateFile = tmp.path() + QStringLiteral("/lsp_state.json");
    qputenv("FAKE_LSP_GOTO_KINDS", kindsFile.toUtf8());
    qputenv("FAKE_LSP_STATE_FILE", stateFile.toUtf8());
    setLspState(stateFile, false, 1);

    IdeServerHost host;
    host.setServerHome(tmp.path() + QStringLiteral("/home"));
    host.setExecutableOverride(fakePath);
    host.ensureStarted();
    check(waitUntil([&host] { return host.state() == IdeServerHost::State::Ready; }, 5000),
          QStringLiteral("握手：fake server 就绪"));
    auto *window = host.createSession(QStringLiteral("qi-nav-test"), &app);
    auto *lsp = steer::boundary::qt::createQt<LspClient>(window, &app);
    auto *nav = steer::boundary::qt::createQt<NavigationController>(lsp, &app);
    auto *hover = steer::boundary::qt::createQt<HoverController>(lsp, &app);

    bool ready = false;
    window->invoke(QStringLiteral("open_project"),
                   QJsonObject{{QStringLiteral("path"), project.path()}},
                   [&ready](const RpcResult &) { ready = true; });
    check(waitUntil([&ready] { return ready; }), QStringLiteral("夹具：open_project 就绪"));

    // 打开文档拿到服务端 doc id，并以同一 id 建立 navigation/hover 上下文。
    int serverDocId = -1;
    window->invoke(QStringLiteral("doc_open"), QJsonObject{{QStringLiteral("path"), docPath}},
                   [&serverDocId](const RpcResult &r) {
                       if (r.ok) {
                           serverDocId = r.result.toObject().value(QStringLiteral("id")).toInt();
                       }
                   });
    check(waitUntil([&serverDocId] { return serverDocId >= 0; }),
          QStringLiteral("夹具：doc_open 取得 doc id"));
    const QString text = QStringLiteral("load_session<B>() -> Session\nfn other() {}\n");
    nav->setProjectRoot(project.path());
    nav->setContext(makeContext(serverDocId, docPath, text, 0));
    hover->setContext(makeContext(serverDocId, QString(), text, 0));

    // 导航结果收集：navigateRequested 的 (line, col)。
    int navLine = -1;
    int navCol = -1;
    int navCount = 0;
    QObject::connect(
        nav, &NavigationController::navigateRequested,
        [&navLine, &navCol, &navCount](const QString &, int line, int colStart, int, int) {
            navLine = line;
            navCol = colStart;
            ++navCount;
        });

    // ---- 1. goto kind 分流（QI 回归：曾全部写死 definition）----
    {
        QFile::remove(kindsFile);
        nav->gotoDefinition();
        check(waitUntil([&navCount] { return navCount == 1; }),
              QStringLiteral("gotoDefinition 跳转"));
        nav->gotoDeclaration();
        check(waitUntil([&navCount] { return navCount == 2; }),
              QStringLiteral("gotoDeclaration 跳转"));
        nav->gotoImplementation();
        check(waitUntil([&navCount] { return navCount == 3; }),
              QStringLiteral("gotoImplementation 跳转"));
        nav->gotoTypeDefinition();
        check(waitUntil([&navCount] { return navCount == 4; }),
              QStringLiteral("gotoTypeDefinition 跳转"));
        pump(50);
        const QStringList kinds = readKinds(kindsFile);
        check(kinds == QStringList{QStringLiteral("definition"), QStringLiteral("declaration"),
                                   QStringLiteral("implementation"),
                                   QStringLiteral("typeDefinition")},
              QStringLiteral("lsp_goto 发出各自的 kind：%1").arg(kinds.join(QStringLiteral(","))));
        check(navLine == 0 && navCol == 0, QStringLiteral("跳转到服务端返回的位置"));
    }

    // ---- 5. 鼠标手势判定（对标 OpenIDEA navigation.ts:517-532）----
    {
        const int left = static_cast<int>(Qt::LeftButton);
        const int middle = static_cast<int>(Qt::MiddleButton);
        const int right = static_cast<int>(Qt::RightButton);
        const int none = static_cast<int>(Qt::NoModifier);
        const int shift = static_cast<int>(Qt::ShiftModifier);
        const int ctrl = static_cast<int>(Qt::ControlModifier);
        const int meta = static_cast<int>(Qt::MetaModifier);
        const int primary = QSysInfo::productType() == QStringLiteral("osx") ||
                                    QSysInfo::productType() == QStringLiteral("macos")
                                ? meta
                                : ctrl;
        const int other = QSysInfo::productType() == QStringLiteral("osx") ||
                                  QSysInfo::productType() == QStringLiteral("macos")
                              ? ctrl
                              : meta;
        check(nav->shouldNavigateOnMousePress(middle, none), QStringLiteral("中键无修饰键 → 导航"));
        check(!nav->shouldNavigateOnMousePress(middle, shift),
              QStringLiteral("中键+Shift → 不导航"));
        check(!nav->shouldNavigateOnMousePress(middle, ctrl), QStringLiteral("中键+Ctrl → 不导航"));
        check(!nav->shouldNavigateOnMousePress(middle, meta), QStringLiteral("中键+Meta → 不导航"));
        check(nav->shouldNavigateOnMousePress(left, primary),
              QStringLiteral("左键+主修饰键 → 导航"));
        check(!nav->shouldNavigateOnMousePress(left, other),
              QStringLiteral("左键+对侧修饰键 → 不导航"));
        check(!nav->shouldNavigateOnMousePress(left, primary | shift),
              QStringLiteral("左键+主修饰键+Shift → 不导航"));
        check(!nav->shouldNavigateOnMousePress(left, none),
              QStringLiteral("左键无修饰键 → 不导航"));
        check(!nav->shouldNavigateOnMousePress(right, primary), QStringLiteral("右键 → 不导航"));
    }

    // ---- 2. self-target → 用法（仅 definition；含跨行 rangeContains）----
    {
        // 让 lsp_goto(definition) 返回请求位置本身；references 返回 3 条 → 弹窗。
        setLspState(stateFile, true, 3);
        navCount = 0;
        // 点击在第 0 行第 2 列（"load_session" 中间）；fake 返回范围 [0:0, 1:3]（跨两行）。
        nav->gotoAt(2);
        check(waitUntil([&nav] { return nav->usagesPopupVisible(); }),
              QStringLiteral("定义处中键 → 弹出用法弹窗"));
        check(nav->usages()->count() == 3, QStringLiteral("用法弹窗列出 3 条"));
        check(navCount == 0, QStringLiteral("self-target 不发生跳转"));
        check(nav->usagesTitle() == QStringLiteral("用法（3）"), QStringLiteral("弹窗标题带计数"));
        // fake server 的用法 range 自 line 1 起（0 基）：第 1 条落在第 1 行「fn other() {}」，
        // 第 2 条落在不存在的第 2 行 → 行文本为空（越界安全）。
        check(nav->usages()->itemAt(0) != nullptr && nav->usages()->itemAt(0)->line == 1 &&
                  nav->usages()->itemAt(0)->lineText == QStringLiteral("fn other() {}"),
              QStringLiteral("同文件用法行文本由当前文档切出"));
        check(nav->usages()->itemAt(1) != nullptr && nav->usages()->itemAt(1)->line == 2 &&
                  nav->usages()->itemAt(1)->lineText.isEmpty(),
              QStringLiteral("越界行的用法行文本为空（安全）"));
        // 键盘：↑↓/Enter（编辑器转交），Esc 关闭。
        check(nav->moveUsageSelection(1) == 1, QStringLiteral("↓ 移到第 2 条"));
        check(nav->moveUsageSelection(1) == 2, QStringLiteral("再 ↓ 移到第 3 条"));
        check(nav->moveUsageSelection(1) == 0, QStringLiteral("末尾再 ↓ 回绕到第 1 条"));
        check(nav->moveUsageSelection(-1) == 2, QStringLiteral("↑ 回绕到末尾"));
        nav->activateUsageItem();
        check(waitUntil([&navCount] { return navCount == 1; }) && !nav->usagesPopupVisible(),
              QStringLiteral("Enter 跳转当前用法并关闭弹窗"));
        // 0 条：只提示，不弹窗。
        setLspState(stateFile, true, 0);
        nav->gotoAt(2);
        check(waitUntil([&nav] {
                  return !nav->usagesPopupVisible() &&
                         nav->statusText() == QStringLiteral("未找到用法");
              }),
              QStringLiteral("0 条用法 → 仅提示不弹窗"));
        // 1 条：直接跳转。
        setLspState(stateFile, true, 1);
        navCount = 0;
        nav->gotoAt(2);
        check(waitUntil([&navCount] { return navCount == 1; }) && !nav->usagesPopupVisible(),
              QStringLiteral("1 条用法 → 直接跳转"));
        // declaration 不走 self-target：即使点在定义上也是普通跳转。
        QFile::remove(kindsFile);
        navCount = 0;
        nav->gotoDeclaration();  // 光标在第 0 行第 0 列
        check(waitUntil([&navCount] { return navCount == 1; }) && !nav->usagesPopupVisible(),
              QStringLiteral("declaration 不走 self-target → 用法分支"));
        // 跨行范围：点击第 1 行第 2 列（fake 返回范围 [1:0, 2:3] 覆盖它）仍判为 self-target。
        setLspState(stateFile, true, 3);
        nav->setContext(makeContext(serverDocId, docPath, text, 2 + 25));  // 第 1 行第 2 列
        nav->gotoAt(2 + 25);
        check(waitUntil([&nav] { return nav->usagesPopupVisible(); }),
              QStringLiteral("跨行声明范围：点击第 2 行仍判 self-target"));
        nav->dismissUsagesPopup();
    }

    // ---- 3. 竞态：dismiss 后晚到响应不重开；切文档关闭 ----
    {
        setLspState(stateFile, true, 3, 400);
        nav->gotoAt(2);
        // 在 references 应答前 Esc。
        pump(150);
        check(!nav->usagesPopupVisible(), QStringLiteral("延迟应答前弹窗尚未打开"));
        nav->dismissUsagesPopup();
        pump(600);
        check(!nav->usagesPopupVisible(),
              QStringLiteral("Esc 后晚到的 references 响应不得重开弹窗"));
        check(nav->usages()->count() == 0, QStringLiteral("关闭后用法模型被清空"));
        // 切文档：弹窗打开时切换上下文应关闭。
        setLspState(stateFile, true, 3, 0);
        nav->gotoAt(2);
        check(waitUntil([&nav] { return nav->usagesPopupVisible(); }),
              QStringLiteral("重新打开用法弹窗"));
        nav->setContext(makeContext(serverDocId + 1, project.path() + QStringLiteral("/other.rs"),
                                    QStringLiteral("fn x() {}\n"), 0));
        check(!nav->usagesPopupVisible(), QStringLiteral("切换文档 → 弹窗关闭"));
        // 恢复上下文。
        nav->setContext(makeContext(serverDocId, docPath, text, 0));
    }

    // ---- 3b. F12 覆盖旧弹窗 / references 错误分流 ----
    {
        setLspState(stateFile, true, 3);
        nav->gotoAt(2);
        check(waitUntil([&nav] { return nav->usagesPopupVisible(); }),
              QStringLiteral("前置：用法弹窗打开"));
        // 键盘 F12（gotoDefinition，光标在定义上）命中 self-target，新结果为 0 条：
        // 旧弹窗必须在发起时就收起，不得残留旧列表。
        setLspState(stateFile, true, 0);
        nav->gotoDefinition();
        check(waitUntil([&nav] {
                  return !nav->usagesPopupVisible() &&
                         nav->statusText() == QStringLiteral("未找到用法");
              }),
              QStringLiteral("F12 命中 self-target 且 0 条 → 旧弹窗收起"));
        check(nav->usages()->count() == 0, QStringLiteral("旧用法列表被清空"));
        // references 返回错误：不得伪装成「未找到用法」，错误经 errorOccurred 上报且弹窗不开。
        QString lastError;
        const QMetaObject::Connection errConn =
            QObject::connect(nav, &NavigationController::errorOccurred,
                             [&lastError](const QString &m) { lastError = m; });
        setLspState(stateFile, true, 3, 0, /*referencesError=*/true);
        nav->gotoAt(2);
        check(waitUntil([&lastError] {
                  return lastError.contains(QStringLiteral("references exploded"));
              }),
              QStringLiteral("references 失败 → errorOccurred 上报真实错误"));
        check(!nav->usagesPopupVisible() && nav->statusText() != QStringLiteral("未找到用法"),
              QStringLiteral("references 失败不伪装成「未找到用法」也不开弹窗"));
        QObject::disconnect(errConn);
        setLspState(stateFile, false, 1);
    }

    // ---- 6. hover 链接态与悬浮状态机（对标 OpenIDEA linkField docChanged → null、hoverYields）----
    {
        // 指针静止停在词上，按下 ⌘（键盘事件推送）：链接态可见，文档弹窗让位。
        hover->pointerMoved(2);
        check(waitUntil([&hover] { return hover->hoverVisible(); }, 2000),
              QStringLiteral("前置：普通悬浮 500ms 后可见"));
        hover->modifiersChanged(kPrimary);
        check(!hover->hoverVisible(), QStringLiteral("按住主修饰键（指针静止）→ 文档弹窗立即让位"));
        check(waitUntil([&hover] { return hover->linkVisible(); }),
              QStringLiteral("按住主修饰键（指针静止）→ 链接态可见"));
        check(hover->linkFrom() == 0 && hover->linkTo() == 12,
              QStringLiteral("链接态范围为词边界 [0, 12)"));
        // 松开主修饰键（指针仍静止）：链接态清除，普通悬浮自动恢复（不移动鼠标）。
        hover->modifiersChanged(0);
        check(!hover->linkVisible(), QStringLiteral("松开主修饰键 → 链接态立即清除"));
        check(waitUntil([&hover] { return hover->hoverVisible(); }, 2000),
              QStringLiteral("松开主修饰键（指针静止）→ 普通悬浮自动恢复"));
        // 非导航手势（主修饰键 + Shift / Alt / 对侧修饰键）不进入链接态。
        const int shift = static_cast<int>(Qt::ShiftModifier);
        const int alt = static_cast<int>(Qt::AltModifier);
        const int other = QSysInfo::productType() == QStringLiteral("osx") ||
                                  QSysInfo::productType() == QStringLiteral("macos")
                              ? static_cast<int>(Qt::ControlModifier)
                              : static_cast<int>(Qt::MetaModifier);
        hover->modifiersChanged(kPrimary | shift);
        pump(250);
        check(!hover->linkVisible(), QStringLiteral("⌘+Shift → 不进入链接态（与导航手势同口径）"));
        hover->modifiersChanged(kPrimary | alt);
        pump(250);
        check(!hover->linkVisible(), QStringLiteral("⌘+Alt → 不进入链接态"));
        hover->modifiersChanged(kPrimary | other);
        pump(250);
        check(!hover->linkVisible(), QStringLiteral("⌘+对侧修饰键 → 不进入链接态"));
        hover->modifiersChanged(0);
        // 再按住：链接态重建；编辑：清除，且编辑前计时器/pending 作废。
        hover->modifiersChanged(kPrimary);
        check(waitUntil([&hover] { return hover->linkVisible(); }),
              QStringLiteral("再次按住 → 链接态"));
        hover->modifiersChanged(0);
        hover->handleEdit(0, 2, QStringLiteral("\n"));
        check(!hover->linkVisible() && !hover->hoverVisible(),
              QStringLiteral("编辑后链接态与悬浮清除"));
        // 切文档：旧文档的计时器不得对新文档发起请求。
        hover->pointerMoved(2);
        hover->modifiersChanged(kPrimary);
        check(waitUntil([&hover] { return hover->linkVisible(); }),
              QStringLiteral("切文档前按住 → 链接态"));
        hover->setContext(
            makeContext(serverDocId + 7, QString(), QStringLiteral("fn x() {}\n"), 0));
        check(!hover->linkVisible(), QStringLiteral("切换文档后链接态清除"));
        pump(700);
        check(!hover->linkVisible() && !hover->hoverVisible(),
              QStringLiteral("切文档后旧计时器到期不对新文档发起请求"));
        // 状态所有权：按住 ⌘ 把指针移出再移回（期间无 KeyRelease）→ 直接恢复链接态，
        // 不走普通悬浮（modifierHeld 由键盘事件拥有，pointerLeft 不得清除）。
        hover->setContext(makeContext(serverDocId, QString(), text, 0));
        hover->pointerMoved(2);
        hover->modifiersChanged(kPrimary);
        check(waitUntil([&hover] { return hover->linkVisible(); }),
              QStringLiteral("恢复上下文后按住 → 链接态"));
        hover->pointerLeft();
        check(!hover->linkVisible() && !hover->hoverVisible(),
              QStringLiteral("指针离开 → 可见态清除"));
        const int reqBefore = hover->hoverRequestCount();
        hover->pointerMoved(2);
        check(waitUntil([&hover] { return hover->linkVisible(); }, 2000),
              QStringLiteral("按住 ⌘ 移出再移回 → 直接恢复链接态"));
        check(hover->hoverRequestCount() == reqBefore,
              QStringLiteral("按住 ⌘ 移回期间不发起普通悬浮请求"));
        // 切文档后 modifierHeld 保留：按住 ⌘ 移动指针仍进入链接态。
        hover->setContext(
            makeContext(serverDocId + 9, QString(), QStringLiteral("fn y() {}\n"), 0));
        check(!hover->linkVisible(), QStringLiteral("切文档 → 链接态清除"));
        hover->pointerMoved(2);
        check(waitUntil([&hover] { return hover->linkVisible(); }, 2000),
              QStringLiteral("切文档后按住 ⌘ 移动 → 仍进入链接态"));
        // 显式复位（窗口失活 / blur）：唯一除键盘事件外改 modifierHeld 的入口。
        hover->modifiersReset();
        check(!hover->linkVisible(), QStringLiteral("modifiersReset → 退出链接态"));
        hover->setContext(makeContext(serverDocId, QString(), text, 0));
        hover->pointerLeft();
        hover->modifiersChanged(0);
    }
    qInfo().noquote() << (s_failures == 0 ? "ALL PASS" : QString::number(s_failures) + " FAILED");
    return s_failures == 0 ? 0 : 1;
}
