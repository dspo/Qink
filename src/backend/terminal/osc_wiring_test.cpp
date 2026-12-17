// osc_wiring_test：终端应用层能力接线 headless 回归（docs/terminal-architecture.md
// §4.7 parity，PR6）：bell / OSC 52 剪贴板写 / OSC 52 读 fail-closed /
// OSC 9|777 桌面通知 / OSC 9;4 进度。QGuiApplication + offscreen 平台（不弹
// 任何窗口；剪贴板断言需要 QClipboard，纯 QCoreApplication 没有平台剪贴板）。
// 事件循环 + QTimer 看门狗驱动，逐条 PASS/FAIL，任一失败退出码非 0。
// 测试矩阵（Unix 路径，夹具确定性——断言全部落在回调捕获值/剪贴板/pty 回显上）：
//   1. bell：BEL → bellReceived（信号捕获计数）
//   2. OSC 52 写：standard 落系统剪贴板（base64 "hi"）；selection 目的地在
//      有选区概念的平台落 primary selection（offscreen 无 → UNSUPPORTED 且
//      standard 不受扰——目的地映射按 X11 语义）
//   3. OSC 52 读 fail-closed：`52;c;?` → DENIED，pty 回显「空剪贴板」应答
//      （WRITE_PTY → master → tty ECHO，session_test 相位 4 同款活证）
//   4. 桌面通知：OSC 9（仅正文）/ OSC 777（标题+正文）/ 控制符剥离卫生
//   5. OSC 9;4 进度：set(42) → remove → error → indeterminate 态机
//   6. 前台命令结束清进度态（issues-1210 issue_1）：命令发过「进行中」后被 ⌃C
//      打断（未发 REMOVE）→ shell 提示符返回（前台命令有→没有）→ 终端自己复位
//      进度态（progressState=0/percent=-1，progressChanged 同源）
// 验证命令：cmake --build build && ./build/osc_wiring_test
#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QGuiApplication>
#include <QProcessEnvironment>
#include <QTimer>
#include <QVariantMap>
#include <cstdio>
#include <functional>
#include <utility>
#include <vector>

#include "Pty.h"
#include "TerminalSession.h"

#if defined(Q_OS_UNIX)
#include <unistd.h>
#endif

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;

// OSC 52 读被拒后 vt 应答「空剪贴板」（terminal.h：非 SUCCESS 一律答空）的
// 回显核心：ESC 被 ECHOCTL 展成 ^[，断言两种形态共有的 "]52;c;" 核心
const char *kOsc52ReadReplyCore = "]52;c;";

}  // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect），相位串行推进：
// finish →（0ms 定时器）→ runNext，事件循环全程保持运转
class Runner : public QObject {
public:
    explicit Runner(QVariantMap env, QString cwd) : m_env(std::move(env)), m_cwd(std::move(cwd)) {
        m_phases = {
            std::function<void()>([this] { phaseBell(); }),
            [this] { phaseClipboardWrite(); },
            [this] { phaseClipboardRead(); },
            [this] { phaseNotifications(); },
            [this] { phaseProgress(); },
            [this] { phaseProgressResetOnForegroundEnd(); },
        };

        std::fprintf(stdout,
                     "osc_wiring_test: 应用层能力接线 headless 回归开始"
                     "（Unix 路径，QGuiApplication offscreen 无窗口）\n");
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    int failures = 0;

private:
    // ---- 相位脚手架 ----
    void beginPhase(const char *name, int timeoutMs) {
        m_name = name;
        m_phaseDone = false;
        m_acc.clear();
        m_bells = 0;
        m_notifications.clear();
        m_progress.clear();
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone)
                fail(QStringLiteral("超时（单相位看门狗）bytes=%1 bells=%2 notif=%3 progress=%4")
                         .arg(m_acc.size())
                         .arg(m_bells)
                         .arg(m_notifications.size())
                         .arg(m_progress.size()));
        });
    }

    void pass(const QString &detail) {
        if (m_phaseDone) return;
        m_phaseDone = true;
        std::fprintf(stdout, "[PASS] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void fail(const QString &detail) {
        if (m_phaseDone) return;
        m_phaseDone = true;
        ++failures;
        std::fprintf(stdout, "[FAIL] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void runNext() {
        if (m_index >= m_phases.size()) {
            std::fprintf(stdout, "RESULT: %d/%d PASS\n",
                         static_cast<int>(m_phases.size()) - failures,
                         static_cast<int>(m_phases.size()));
            std::fflush(stdout);
            QCoreApplication::exit(failures == 0 ? 0 : 1);
            return;
        }
        m_phases.at(m_index++)();
    }

    TerminalSession *newSession() {
        auto *s = new TerminalSession(this);
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        return s;
    }

    // 测试观测 Pty::readyRead 的旁路（session_test 同款：经 QObject 父子
    // 关系找到内部 Pty 挂 spy，不为此扩公开面）
    TerminalSession *spyPty(TerminalSession *s) { return s; }

    // ---- 测试矩阵 ----

    // 1. bell：独立 BEL（0x07）→ OPT_BELL 回调 → bellReceived
    void phaseBell() {
        beginPhase("1. bell", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::bellReceived, this, [this] { ++m_bells; });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            const bool ok = code == 0 && m_bells == 1;
            if (ok)
                pass(QStringLiteral("exited=0 bellReceived=%1").arg(m_bells));
            else
                fail(QStringLiteral("exited=%1 bells=%2").arg(code).arg(m_bells));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf '\\a'")});
    }

    // 2. OSC 52 写：standard（'c'）→ QClipboard::Clipboard；selection（'s'）
    //    → X11 primary selection（offscreen 不支持选区 → UNSUPPORTED，
    //    standard 不受扰）
    void phaseClipboardWrite() {
        beginPhase("2. OSC 52 写", 10000);
        QClipboard *clipboard = QGuiApplication::clipboard();
        clipboard->setText(QStringLiteral("sentinel"));  // 清残留：断言只认本次产物
        const bool selectionSupported = clipboard->supportsSelection();
        if (selectionSupported) clipboard->setText(QString(), QClipboard::Selection);
        auto *s = newSession();
        connect(
            s, &TerminalSession::exited, this, [this, s, clipboard, selectionSupported](int code) {
                const QString standard = clipboard->text(QClipboard::Clipboard);
                const QString selection =
                    selectionSupported ? clipboard->text(QClipboard::Selection) : QString();
                // aGk= = base64("hi")（standard）；eW8= = base64("yo")
                //（selection 目的地；平台无选区概念时该请求 UNSUPPORTED）
                const bool ok = code == 0 && standard == QStringLiteral("hi") &&
                                (!selectionSupported || selection == QStringLiteral("yo"));
                if (ok)
                    pass(QStringLiteral("exited=0 clipboard=%1 selection=%2（%3）")
                             .arg(standard,
                                  selectionSupported ? selection : QStringLiteral("no-selection"))
                             .arg(selectionSupported ? QStringLiteral("primary 落选区")
                                                     : QStringLiteral("选区目的地 UNSUPPORTED")));
                else
                    fail(QStringLiteral("exited=%1 clipboard=%2 selection=%3")
                             .arg(code)
                             .arg(standard, selectionSupported ? selection
                                                               : QStringLiteral("<unsupported>")));
                s->deleteLater();
            });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"),
                  QStringLiteral("printf '\\033]52;c;aGk=\\007\\033]52;s;eW8=\\007'")});
    }

    // 3. OSC 52 读 fail-closed：'?' 请求 → DENIED → vt 答空剪贴板，
    //    WRITE_PTY → master → tty 回显可断言（不依赖子进程读走）
    void phaseClipboardRead() {
        beginPhase("3. OSC 52 读 fail-closed", 12000);
        auto *s = newSession();
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this, [this, s]() {
            if (m_phaseDone) return;
            QString text;
            if (const auto snap = s->snapshot()) {
                for (const auto &row : snap->screen_rows)
                    if (row) text += QString::fromStdString(row->text) + QLatin1Char('\n');
            }
            m_acc = text.toUtf8();
            if (m_acc.contains(kOsc52ReadReplyCore)) s->terminate(500);
        });
        poll->start(50);
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            const bool ok = m_acc.contains(kOsc52ReadReplyCore);
            if (ok) {
                pass(QStringLiteral("exited=%1 bytes=%2 读请求获答（空剪贴板回显 %3）")
                         .arg(code)
                         .arg(m_acc.size())
                         .arg(kOsc52ReadReplyCore));
            } else {
                QString hex;
                for (char c : m_acc.left(96))
                    hex +=
                        QStringLiteral("%1 ").arg(static_cast<uint8_t>(c), 2, 16, QLatin1Char('0'));
                fail(QStringLiteral("exited=%1 bytes=%2 未见到空剪贴板应答（hex：%3）")
                         .arg(code)
                         .arg(m_acc.size())
                         .arg(hex));
            }
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf '\\033]52;c;?\\007' && sleep 30")});
    }

    // 4. 桌面通知：OSC 9（仅正文）+ OSC 777（标题+正文）+ C0 控制符剥离
    void phaseNotifications() {
        beginPhase("4. 桌面通知", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::notificationReceived, this,
                [this](const QString &title, const QString &body) {
                    m_notifications.append({title, body});
                });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            // 第三条夹带 \001 控制符：卫生剥离后正文应为 line1line2
            const bool ok = code == 0 && m_notifications.size() == 3 &&
                            m_notifications.at(0).first.isEmpty() &&
                            m_notifications.at(0).second == QStringLiteral("body only") &&
                            m_notifications.at(1).first == QStringLiteral("777 title") &&
                            m_notifications.at(1).second == QStringLiteral("777 body") &&
                            m_notifications.at(2).first.isEmpty() &&
                            m_notifications.at(2).second == QStringLiteral("line1line2");
            if (ok) {
                pass(QStringLiteral("exited=0 通知 3 条：OSC 9 正文 / OSC 777 标题正文 / "
                                    "控制符剥离（%1|%2|%3）")
                         .arg(m_notifications.at(0).second, m_notifications.at(1).first,
                              m_notifications.at(2).second));
            } else {
                QString got;
                for (const auto &n : m_notifications)
                    got += QStringLiteral("[%1|%2]").arg(n.first, n.second);
                fail(QStringLiteral("exited=%1 notifications=%2 %3")
                         .arg(code)
                         .arg(m_notifications.size())
                         .arg(got));
            }
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf '\\033]9;body only\\007"
                                                       "\\033]777;notify;777 title;777 body\\007"
                                                       "\\033]9;line1\\001line2\\007'")});
    }

    // 5. OSC 9;4 进度（ConEmu 语义）：set(42) → remove → error → indeterminate
    void phaseProgress() {
        beginPhase("5. OSC 9;4 进度", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::progressChanged, this,
                [this, s] { m_progress.append({s->progressState(), s->progressPercent()}); });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            auto same = [](const QPair<int, int> &p, int state, int percent) {
                return p.first == state && p.second == percent;
            };
            // 态机直通（1 SET 带百分比 / 0 REMOVE / 2 ERROR / 3 INDETERMINATE
            // ——后两者库钳 percent=-1）；末值与 getter 同源
            const bool ok = code == 0 && m_progress.size() == 4 && same(m_progress.at(0), 1, 42) &&
                            same(m_progress.at(1), 0, -1) && same(m_progress.at(2), 2, -1) &&
                            same(m_progress.at(3), 3, -1) && s->progressState() == 3 &&
                            s->progressPercent() == -1;
            if (ok) {
                pass(QStringLiteral("exited=0 态机 set42→remove→error→indeterminate，"
                                    "末值 state=%1 percent=%2")
                         .arg(s->progressState())
                         .arg(s->progressPercent()));
            } else {
                QString got;
                for (const auto &p : m_progress)
                    got += QStringLiteral("(%1,%2)").arg(p.first).arg(p.second);
                fail(QStringLiteral("exited=%1 progress=%2 末值=(%3,%4)")
                         .arg(code)
                         .arg(got, QString::number(s->progressState()),
                              QString::number(s->progressPercent())));
            }
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf '\\033]9;4;1;42\\007\\033]9;4;0\\007"
                                                       "\\033]9;4;2\\007\\033]9;4;3\\007'")});
    }

    // 6. 前台命令结束清进度态（issues-1210 issue_1）：程序发过「进行中」后
    //    被 ⌃C 打断、没发 REMOVE——shell 提示符返回（前台命令有→没有）时，
    //    终端自己把运行状态与进度态清掉（不依赖程序自报完成）
    void phaseProgressResetOnForegroundEnd() {
        beginPhase("6. 前台命令结束清进度态", 20000);
        m_step = 0;
        m_fgRunning = false;
        auto *s = newSession();
        TerminalSession *p = spyPty(s);
        // 前置条件事件驱动：进度 (1;50) 到达 且 前台命令检出非空（sleep 已是
        // 前台进程组）才发 ⌃C——不靠固定延时等 300ms 轮询（title_test 同款）
        const auto maybeSendCtrlC = [this, p] {
            if (m_phaseDone || m_step != 1 || !m_fgRunning) return;
            if (m_progress.isEmpty() || m_progress.last() != qMakePair(1, 50)) return;
            m_step = 2;
            p->write(QByteArrayLiteral("\x03"));
        };
        connect(s, &TerminalSession::foregroundChanged, this,
                [this, maybeSendCtrlC](const QString &command) {
                    m_fgRunning = !command.isEmpty();
                    maybeSendCtrlC();
                });
        connect(s, &TerminalSession::progressChanged, this, [this, s, maybeSendCtrlC] {
            m_progress.append({s->progressState(), s->progressPercent()});
            if (m_phaseDone) return;
            if (m_step == 2 && m_progress.last() == qMakePair(0, -1)) {
                if (s->progressState() == 0 && s->progressPercent() == -1)
                    pass(
                        QStringLiteral("命令被 ⌃C 打断、提示符返回 → progress=(0,-1) "
                                       "清运行态（无需程序发 REMOVE）"));
                else
                    fail(QStringLiteral("progress=(0,-1) 但 getter 末值=(%1,%2)")
                             .arg(s->progressState())
                             .arg(s->progressPercent()));
                s->deleteLater();
                return;
            }
            maybeSendCtrlC();
        });
        connect(s, &TerminalSession::started, this, [this, p, s] {
            // 交互 shell 起好后写入：发 set(1;50) 进度再 sleep 30 挂住前台命令
            QTimer::singleShot(600, s, [this, p] {
                if (m_phaseDone) return;
                m_step = 1;
                p->write(QByteArrayLiteral("printf '\\033]9;4;1;50\\007'; sleep 30\n"));
            });
        });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            if (m_phaseDone) {
                s->deleteLater();
                return;
            }
            fail(QStringLiteral("提前退出 code=%1 progress=%2").arg(code).arg(m_progress.size()));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24, {QStringLiteral("-i")});
    }

    // ---- 状态 ----
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    QElapsedTimer m_elapsed;
    QVariantMap m_env;
    QString m_cwd;

    // 相位捕获（beginPhase 清零）
    int m_step = 0;
    bool m_fgRunning = false;  // 相位 6：前台命令是否在跑（Pty::foregroundChanged）
    QByteArray m_acc;
    int m_bells = 0;
    QVector<QPair<QString, QString>> m_notifications;
    QVector<QPair<int, int>> m_progress;
};

int main(int argc, char *argv[]) {
    // offscreen 平台（不弹窗口、不连窗口服务器）；外部显式指定时尊重外部
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");
    // QGuiApplication（非 QCoreApplication）：OSC 52 剪贴板断言需要平台剪贴板
    QGuiApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "osc_wiring_test: 非 Unix 平台，测试矩阵（Unix 路径）跳过\n");
    std::fflush(stdout);
    return 0;
#else
    // env 基底：当前进程环境原样传下去（TERM/COLORTERM 由 Pty 注入盖写）
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    const QStringList keys = systemEnv.keys();
    for (const QString &k : keys) env.insert(k, systemEnv.value(k));
    // 交互 shell 只读 ENV / BASH_ENV 决定 rc 文件：显式剥离保证夹具确定性
    //（title_test 同款；sh -c 相位下无影响）
    env.remove(QStringLiteral("ENV"));
    env.remove(QStringLiteral("BASH_ENV"));

    // cwd 用规范路径（macOS /var → /private/var 符号链接）
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();

    Runner runner(env, cwd);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return QGuiApplication::exec();
#endif
}
