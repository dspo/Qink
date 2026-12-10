// item_test：TerminalItem 集成面 headless 回归（启动防线 / ⌘V 图片转发 +
// 文本粘贴回归锚 / spawn 失败透传）。
// 环境隔离：进程一启动就置 STEER_PI_NO_LOGIN_ENV=1——组 1/组 3 走
// item.start() 的真实终端路径（env/args 全空），否则每个 item 都会起真登录
// shell 探针、读开发机的 shell 配置，且探针失败不落缓存，「settle 路径 vs
// 兜底路径」的计时断言就随环境漂（env_test / sidecar_runtime_test 同款隔离）。
// ⌘V 图片转发是 macOS 专属行为（产品代码 #if Q_OS_MACOS，非 macOS 的粘贴
// 键是 Ctrl+Shift+V），组 2 整组只在该平台编译——别的平台不编译必红的断言。
// 纯离屏 QGuiApplication（offscreen，绝不打开窗口）：启动防线走 item.start
// 真实路径，键路径走 session 脚手架（同步 spawn，input_test
// 同款夹具——cat -v 回显收到的字节，断言字面形态）。
// 逐条 PASS/FAIL，任一失败退出码非 0。
#include "Pty.h"
#include "TerminalItem.h"
#include "TerminalSession.h"

#include <QClipboard>
#include <QByteArray>
#include <QCoreApplication>
#include <QDeadlineTimer>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QKeyEvent>
#include <QMimeData>
#include <QProcessEnvironment>
#include <QStringList>
#include <QThread>
#include <QTimer>
#include <QVariantMap>

#include <chrono>
#include <cstdio>
#include <memory>
#include <utility>

namespace {

using namespace std::chrono_literals;

constexpr int kGlobalWatchdogMs = 240 * 1000;
// 回显轮询预算（消费走 QDeadlineTimer，不裸吃 int 超时参）
constexpr std::chrono::milliseconds kEchoPollBudget = 8s;
// 夹具 stty 生效的余量（首标记后的静默窗口）
constexpr int kFixtureSettleMs = 300;

int g_failures = 0;
int g_checks = 0;

void check(bool ok, const char *name, const QString &detail = {})
{
    ++g_checks;
    if (ok) {
        std::printf("PASS %s\n", name);
        return;
    }
    ++g_failures;
    const QByteArray bytes = detail.toUtf8();
    if (bytes.isEmpty())
        std::printf("FAIL %s\n", name);
    else
        std::printf("FAIL %s（%s）\n", name, bytes.constData());
}

// 轮询到条件成立（事件循环保活；预算经 QDeadlineTimer）
bool waitUntil(const std::function<bool()> &cond, std::chrono::milliseconds timeout)
{
    QDeadlineTimer deadline(timeout);
    while (!deadline.hasExpired()) {
        if (cond())
            return true;
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    return cond();
}

#if defined(Q_OS_MACOS)
// ---- 夹具 item：session 脚手架路径同步起（不经 item.start 的守卫/环境
// 探针——键路径组不测启动面），echo 旁路挂 Pty readyRead（input_test 同款：
// 同一信号第二连接，session 消费与断言面互不干扰）----
struct ScriptItem
{
    std::unique_ptr<TerminalItem> item;
    QByteArray echoed; // Pty 旁路原始字节（回显断言面）
    Pty *pty = nullptr;
    bool ok = false;
};

ScriptItem startScriptItem(const char *script, const QString &cwd,
    const QVariantMap &env)
{
    ScriptItem f;
    f.item = std::make_unique<TerminalItem>();
    f.item->setSize(QSizeF(900, 500)); // 网格充分大；键路径不依赖网格尺寸
    bool started = false;
    QObject::connect(f.item.get(), &TerminalItem::started,
        [&started] { started = true; });
    f.item->session()->start(QStringLiteral("/bin/sh"), cwd, env, 80, 24,
        { QStringLiteral("-c"), QString::fromUtf8(script) });
    f.pty = f.item->session()->findChild<Pty *>();
    if (f.pty) {
        QObject::connect(f.pty, &Pty::readyRead, f.item.get(),
            [&f](const QByteArray &b) { f.echoed += b; });
    }
    f.ok = started;
    return f;
}

// 等夹具首标记 + stty 生效余量
bool waitForFixtureReady(const ScriptItem &f)
{
    if (!waitUntil([&] { return f.echoed.contains('R'); }, kEchoPollBudget))
        return false;
    QElapsedTimer settle;
    settle.start();
    while (!settle.hasExpired(kFixtureSettleMs))
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    return true;
}

// 图片-only 剪贴板（先清再贴，防平台残留文本混入断言面）
void setClipboardImageOnly(QClipboard *clip)
{
    clip->clear();
    clip->setImage(QImage(16, 16, QImage::Format_ARGB32));
}

// 合成 ⌘V 事件（macOS 事实：物理 ⌘ 报 Qt::ControlModifier——QKeySequence
// 标准键与 Qt 平台修饰位同源，matchClipboardShortcut 靠它命中 Paste）
QKeyEvent cmdV(QEvent::Type type)
{
    return QKeyEvent(type, Qt::Key_V, Qt::ControlModifier);
}
#endif // Q_OS_MACOS

} // namespace

int main(int argc, char *argv[])
{
    // 进程级兜底：未显式指定平台时强制 offscreen（input_test 同款）
    if (qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM"))
        qputenv("QT_QPA_PLATFORM", "offscreen");
    // 登录 shell 环境探针关掉（见头注）：item.start() 立即回落继承环境
    qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    QGuiApplication app(argc, argv);

    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::printf("[FAIL] 全局看门狗超时（%d ms）\n", kGlobalWatchdogMs);
        QCoreApplication::exit(1);
    });

    // cwd 规范路径（input_test 同款）
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();

    // ---- 组 1：启动防线（网格 ≥20×6 即起；小网格稳定即起；无几何 2s 兜底）----
    {
        std::printf("---- 组 1：启动防线（≥20×6 即起 / 小网格稳定即起 / 无几何 2s 兜底）----\n");

        // start() → started 的计时与起跑网格取样（三组共用）
        struct StartProbe {
            bool started = false;
            int colsAtStart = -1;
            int rowsAtStart = -1;
            qint64 startedAtMs = -1;
            QElapsedTimer clock;
            void watch(TerminalItem &item) {
                clock.start();
                QObject::connect(&item, &TerminalItem::started, &item, [this, &item] {
                    started = true;
                    colsAtStart = item.cols();
                    rowsAtStart = item.rows();
                    startedAtMs = clock.elapsed();
                });
            }
        };

        // 兜底表是粗粒度计时（QTimer 缺省 5% 容差，最早约提前到 95%）：
        // 「settle 路径」与「兜底路径」的分界取兜底期下沿再留余量
        constexpr qint64 kFallbackEarliestMs =
            qint64(TerminalItem::kStartupFallbackMs) * 95 / 100 - 50;

        // item.start 的真实终端形态（shell 走 $SHELL、env/args 全空）。登录
        // shell 探针已在 main 关掉（STEER_PI_NO_LOGIN_ENV=1，见头注）：这四条
        // 路径 start() → started 的计时只含启动防线自己的延迟 + spawn
        const auto startRealPath = [&cwd](TerminalItem &item) { item.start({}, cwd); };

        // 1a. 大网格立即起跑：正常路径无防线延迟
        //    （start() → started 之间只剩 spawn 延迟）
        {
            TerminalItem item;
            item.setSize(QSizeF(1200, 800));
            StartProbe probe;
            probe.watch(item);
            startRealPath(item);
            const bool startedFast = waitUntil([&] { return probe.started; }, 8000ms);
            check(startedFast && probe.startedAtMs < kFallbackEarliestMs,
                "大网格 start()：立即起跑（无防线延迟）",
                QStringLiteral("start() → started %1ms").arg(probe.startedAtMs));
            check(probe.colsAtStart >= 20 && probe.rowsAtStart >= 6,
                "大网格：按起跑时的网格 spawn",
                QStringLiteral("start 网格 %1x%2").arg(probe.colsAtStart).arg(probe.rowsAtStart));
        }

        // 1b. 极小分栏（几何已到、网格不足下限）：不立即起（布局可能还在
        //     动），网格稳定后按当前小网格起——不必白等整个兜底期
        {
            TerminalItem item;
            item.setSize(QSizeF(100, 60));
            check(item.cols() < 20 && item.rows() < 6,
                "夹具预置：小网格 < 20×6",
                QStringLiteral("%1x%2").arg(item.cols()).arg(item.rows()));
            StartProbe probe;
            probe.watch(item);
            startRealPath(item);
            // settle 期未到点的观察窗，此刻必然未起跑
            waitUntil([&] { return probe.started; },
                      std::chrono::milliseconds(TerminalItem::kStartupSettleMs / 2));
            check(!probe.started, "小网格 start()：settle 期未到点时未起跑（等布局落定）");
            const bool settledStart = waitUntil([&] { return probe.started; }, 8000ms);
            check(settledStart, "小网格：网格稳定后起跑（不等兜底）",
                QStringLiteral("start() → started %1ms").arg(probe.startedAtMs));
            check(settledStart && probe.startedAtMs < kFallbackEarliestMs,
                "小网格：走 settle 路径（早于兜底期下沿）",
                QStringLiteral("start() → started %1ms（兜底期下沿 %2ms）")
                    .arg(probe.startedAtMs).arg(kFallbackEarliestMs));
            check(probe.colsAtStart >= 1 && probe.colsAtStart < 20 && probe.rowsAtStart < 6,
                "小网格：按当前小网格起跑",
                QStringLiteral("start 网格 %1x%2").arg(probe.colsAtStart).arg(probe.rowsAtStart));
        }

        // 1c. 布局在 settle 期内从小网格长到 ≥20×6：按长成后的网格起，
        //     不在过渡网格上 spawn（全屏 TUI 在极小网格 spawn 会错初始化）
        {
            TerminalItem item;
            item.setSize(QSizeF(100, 60));
            StartProbe probe;
            probe.watch(item);
            startRealPath(item);
            item.setSize(QSizeF(1200, 800)); // 布局随即到位（settle 到点前，无事件循环间隙）
            const bool started = waitUntil([&] { return probe.started; }, 8000ms);
            check(started, "过渡小网格 → 大网格：起跑");
            check(started && probe.colsAtStart >= 20 && probe.rowsAtStart >= 6,
                "过渡小网格 → 大网格：按长成后的网格起跑（不在过渡网格上 spawn）",
                QStringLiteral("start 网格 %1x%2").arg(probe.colsAtStart).arg(probe.rowsAtStart));
        }

        // 1d. 无几何（窗口未就位，折算出的占位网格 1×1）：只等，兜底期到点
        //     按当前网格强起——页签不永远停在「启动中」
        {
            TerminalItem item;
            check(item.cols() == 1 && item.rows() == 1,
                "夹具预置：无几何折算出占位网格 1×1",
                QStringLiteral("%1x%2").arg(item.cols()).arg(item.rows()));
            StartProbe probe;
            probe.watch(item);
            startRealPath(item);
            // 兜底期过半仍在等几何 → 必然未起跑
            waitUntil([&] { return probe.started; },
                      std::chrono::milliseconds(TerminalItem::kStartupFallbackMs / 2));
            check(!probe.started, "无几何 start()：兜底未到点时未起跑");
            const bool fallbackStarted = waitUntil([&] { return probe.started; }, 8000ms);
            check(fallbackStarted, "无几何：兜底到点起跑（不永远停在启动中）",
                QStringLiteral("start() → started %1ms").arg(probe.startedAtMs));
            check(fallbackStarted && probe.startedAtMs >= kFallbackEarliestMs,
                "无几何：走兜底路径（等到兜底期才起）",
                QStringLiteral("start() → started %1ms（兜底期下沿 %2ms）")
                    .arg(probe.startedAtMs).arg(kFallbackEarliestMs));
        }
    }

#if defined(Q_OS_MACOS)
    // ---- 组 2：⌘V 图片转发（kitty / legacy）+ 文本粘贴回归锚 ----
    {
        std::printf("---- 组 2：⌘V 图片转发 + 文本粘贴锚 ----\n");
        // env 基底（input_test 同款）
        QVariantMap env;
        const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
        for (const QString &k : systemEnv.keys())
            env.insert(k, systemEnv.value(k));
        QClipboard *clip = QGuiApplication::clipboard();

        // 2a. 回归锚（文本照旧走 pasteText）：kitty + bracketed paste 开，
        // ⌘V 有文本 → bracketed paste 框架包原文
        {
            ScriptItem f = startScriptItem(
                "printf 'R\\033[>1u\\033[?2004h'; stty -echo -icanon; exec cat -v",
                cwd, env);
            check(f.ok && waitForFixtureReady(f), "kitty 夹具（>1u + 2004）就绪");
            clip->setText(QStringLiteral("hello"));
            QKeyEvent press = cmdV(QEvent::KeyPress);
            QCoreApplication::sendEvent(f.item.get(), &press);
            check(waitUntil([&] { return f.echoed.contains("^[[200~hello^[[201~"); },
                       kEchoPollBudget),
                "⌘V 有文本 → bracketed paste 原文回显（回归锚，pasteText 路径不变）");
        }

        // 2b. 图片-only：⌘V 不吞键，物理 ⌃V 走正常编码——kitty 协议下
        // CSI 118;5u（Claude Code 一类 TUI 的图片粘贴触发键是 control+v）
        {
            ScriptItem f = startScriptItem(
                "printf 'R\\033[>1u'; stty -echo -icanon; exec cat -v", cwd, env);
            check(f.ok && waitForFixtureReady(f), "kitty 夹具（>1u）就绪");
            setClipboardImageOnly(clip);
            const QMimeData *mime = clip->mimeData();
            check(clip->text().isEmpty() && mime && mime->hasImage(),
                "夹具预置：剪贴板只有图片");
            QKeyEvent press = cmdV(QEvent::KeyPress);
            QCoreApplication::sendEvent(f.item.get(), &press);
            QKeyEvent release = cmdV(QEvent::KeyRelease);
            QCoreApplication::sendEvent(f.item.get(), &release);
            check(waitUntil([&] { return f.echoed.contains("^[[118;5u"); },
                       kEchoPollBudget),
                "⌘V 图片-only → 物理 ⌃V 转发（kitty CSI 118;5u 回显）",
                QString::fromLatin1(f.echoed.right(48)));
        }

        // 2c. legacy 编码：同事件落 0x16（cat -v 渲 "^V"）。-iexten：0x16
        // 本身是 termios 的 LNEXT（字面下一字节）字符，IEXTEN 开着会被行
        // 纪律吃掉——真 TUI 是 raw 模式（IEXTEN 关），夹具照此模仿
        {
            ScriptItem f = startScriptItem(
                "printf 'R'; stty -echo -icanon -iexten; exec cat -v", cwd, env);
            check(f.ok && waitForFixtureReady(f), "legacy 夹具就绪");
            setClipboardImageOnly(clip);
            QKeyEvent press = cmdV(QEvent::KeyPress);
            QCoreApplication::sendEvent(f.item.get(), &press);
            QKeyEvent release = cmdV(QEvent::KeyRelease);
            QCoreApplication::sendEvent(f.item.get(), &release);
            check(waitUntil([&] { return f.echoed.contains("^V"); }, kEchoPollBudget),
                "⌘V 图片-only → 物理 ⌃V 转发（legacy 0x16，\"^V\" 回显）",
                QString::fromLatin1(f.echoed.right(48)));
        }
    }
#else
    std::printf("INFO 组 2（⌘V 图片转发）跳过：macOS 专属行为，本平台不编译\n");
#endif // Q_OS_MACOS

    // ---- 组 3：spawn 失败透传（TerminalItem::failed）----
    {
        std::printf("---- 组 3：spawn 失败透传 ----\n");
        // 大网格：启动防线立即放行（本组测失败面，不测防线）
        TerminalItem item;
        item.setSize(QSizeF(1200, 800));
        bool started = false;
        QString failReason;
        QObject::connect(&item, &TerminalItem::started, [&started] { started = true; });
        QObject::connect(&item, &TerminalItem::failed,
            [&failReason](const QString &reason) { failReason = reason; });
        item.start(QStringLiteral("/nonexistent/steer-item-test-shell"), cwd);
        // 环境探针先异步走完才到 spawn，failed 在其后（预算放宽）
        const bool failedSeen = waitUntil([&] { return !failReason.isEmpty(); }, 10000ms);
        check(failedSeen, "不存在的 shell → failed 透传（非空原因）",
            failedSeen ? failReason : QStringLiteral("10s 内未收到 failed"));
        check(!started, "failed 路径无 started");
        check(item.pid() == -1, "失败路径无可探 pid");
    }

    std::printf("RESULT: %d/%d PASS\n", g_checks - g_failures, g_checks);
    return g_failures == 0 ? 0 : 1;
}
