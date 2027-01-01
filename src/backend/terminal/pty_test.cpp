// pty_test：PTY 层 headless 回归（docs/terminal-architecture.md §11 PR2、§12）。
// 纯控制台 QCoreApplication，绝不打开 GUI。事件循环 + QTimer 超时驱动，
// 逐条打印 PASS/FAIL，任一失败退出码非 0。测试矩阵（Unix 路径，macOS 可跑）：
//   1. echo loopback：spawn/readyRead/exited 全链 + TERM/COLORTERM 注入 + cwd
//   2. ctty + SIGINT：write \x03 → 前台进程组经控制终端收 SIGINT，exited==2
//   3. resize：同尺寸 no-op + 变尺寸 syscall，不崩、正常退出
//   4. terminate 宽限：terminate(500) 在宽限内 exited
//   5. 进程树清理：terminate 后 leader 与整个进程组消亡（kill(pid,0) 断言）
//   6. 背压洪泛：yes|head 100 万行——批次合并到达、事件循环不饿死、字节收全
//   7. spawn 后立即可读 winsize：子进程首指令 stty size 读到请求的 rows/cols
//      （macOS slave 首开归零坑；20 连发版归 ptysize_test 专测）
#include "Pty.h"

#include <unistd.h>

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QProcessEnvironment>
#include <QTimer>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <functional>
#include <utility>
#include <vector>

namespace {

constexpr int kGlobalWatchdogMs = 180 * 1000;

}  // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect，不声明信号槽）。
// 相位串行推进：finish →（0ms 定时器）→ runNext，事件循环全程保持运转。
class Runner : public QObject {
public:
    explicit Runner(QVariantMap env, QString cwd)
        : m_heart(new QTimer(this)), m_env(std::move(env)), m_cwd(std::move(cwd)) {
        // 全局心跳：洪泛相位用它证明事件循环没被输出洪泛饿死

        connect(m_heart, &QTimer::timeout, this, [this] { ++m_ticks; });
        m_heart->start(50);

        m_phases = {
            std::function<void()>([this] { phaseEcho(); }),
            [this] { phaseSigint(); },
            [this] { phaseResize(); },
            [this] { phaseTerminate(); },
            [this] { phaseTree(); },
            [this] { phaseFlood(); },
            [this] { phaseWinsize(); },
        };

        std::fprintf(stdout,
                     "pty_test: PTY 层 headless 回归开始（Unix 路径，QCoreApplication 无 GUI）\n");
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
        m_batches = 0;
        m_ticksAtStart = m_ticks;
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone) fail(QStringLiteral("超时（单相位看门狗）"));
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

    Pty *newPty() {
        auto *p = new Pty(this);
        connect(p, &Pty::failed, this, [this, p](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            p->deleteLater();
        });
        return p;
    }

    // ---- 测试矩阵 ----
    void phaseEcho() {
        beginPhase("1. echo loopback", 8000);
        Pty *p = newPty();
        connect(p, &Pty::readyRead, this, [this](const QByteArray &b) {
            m_acc += b;
            ++m_batches;
        });
        connect(p, &Pty::exited, this, [this, p](int code) {
            const bool ok = code == 0 && m_acc.contains("hello-pty") &&
                            m_acc.contains("xterm-256color") && m_acc.contains("truecolor") &&
                            m_acc.contains(m_cwd.toUtf8());
            if (ok)
                pass(QStringLiteral("exited=0 bytes=%1（含 hello-pty / TERM / COLORTERM / pwd）")
                         .arg(m_acc.size()));
            else
                fail(QStringLiteral("exited=%1 bytes=%2 out=%3")
                         .arg(code)
                         .arg(m_acc.size())
                         .arg(QString::fromUtf8(m_acc.left(200))));
            p->deleteLater();
        });
        p->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"),
                  QStringLiteral("echo hello-pty; echo \"$TERM\"; echo \"$COLORTERM\"; pwd")});
    }

    void phaseSigint() {
        beginPhase("2. ctty + SIGINT", 8000);
        Pty *p = newPty();
        connect(p, &Pty::started, this,
                [p] { QTimer::singleShot(200, p, [p] { p->write(QByteArray("\x03", 1)); }); });
        connect(p, &Pty::exited, this, [this, p](int code) {
            if (code == SIGINT)
                pass(QStringLiteral("exited=%1（SIGINT 经控制终端送达前台组）").arg(code));
            else
                fail(QStringLiteral("期望 SIGINT(%1)，实际 exited=%2").arg(SIGINT).arg(code));
            p->deleteLater();
        });
        // exec 让 sleep 直接成为会话首进程：\x03 → ISIG → SIGINT 投给前台组，
        // sleep 信号死必报 2；若隔一层非交互 sh，130/2 因 shell 实现而异，断言不稳
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("exec sleep 10")});
    }

    void phaseResize() {
        beginPhase("3. resize", 8000);
        Pty *p = newPty();
        connect(p, &Pty::started, this, [p] {
            p->resize(120, 40);
            p->resize(120, 40);  // 相同尺寸：内部必须 no-op（§4.6）
            p->resize(120, 39);  // 变化：真正触 ioctl+SIGWINCH
        });
        connect(p, &Pty::exited, this, [this, p](int code) {
            if (code == 0)
                pass(QStringLiteral("sleep 1 正常退出（三次 resize 无副作用）"));
            else
                fail(QStringLiteral("exited=%1").arg(code));
            p->deleteLater();
        });
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("sleep 1")});
    }

    void phaseTerminate() {
        beginPhase("4. terminate 宽限", 10000);
        Pty *p = newPty();
        connect(p, &Pty::started, this,
                [p] { QTimer::singleShot(200, p, [p] { p->terminate(500); }); });
        connect(p, &Pty::exited, this, [this, p](int code) {
            const qint64 ms = m_elapsed.elapsed();
            if (code != 0 && ms < 5000)
                pass(QStringLiteral("exited=%1，耗时 %2ms（SIGHUP 宽限内收尾）").arg(code).arg(ms));
            else
                fail(QStringLiteral("exited=%1，耗时 %2ms（超出宽限预期）").arg(code).arg(ms));
            p->deleteLater();
        });
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("exec sleep 30")});
    }

    void phaseTree() {
        beginPhase("5. 进程树清理", 15000);
        Pty *p = newPty();
        connect(p, &Pty::started, this,
                [p] { QTimer::singleShot(200, p, [p] { p->terminate(500); }); });
        connect(p, &Pty::exited, this, [this, p](int code) {
            const qint64 pid = p->pid();
            // 缓一拍再断言：内核向同组孙进程派发 SIGHUP / 升级链兜底需要时间
            QTimer::singleShot(1500, this, [this, p, pid, code] {
                const bool leaderGone = ::kill(static_cast<pid_t>(pid), 0) == -1 && errno == ESRCH;
                const bool groupGone = ::kill(static_cast<pid_t>(-pid), 0) == -1 && errno == ESRCH;
                if (code != 0 && leaderGone && groupGone)
                    pass(QStringLiteral(
                             "exited=%1；leader 与整组均消亡（kill(pid,0)/kill(-pid,0) 均 ESRCH）")
                             .arg(code));
                else
                    fail(QStringLiteral("exited=%1 leaderGone=%2 groupGone=%3")
                             .arg(code)
                             .arg(leaderGone)
                             .arg(groupGone));
                p->deleteLater();
            });
        });
        // 后台 sleep + 前台 sleep + wait：非交互 sh 无作业控制，三者同一进程组；
        // SIGHUP 会话首 → 内核对前台组播 HUP + kill(-pgid) 升级兜底，孙进程必须清干净
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("sleep 60 & sleep 60; wait")});
    }

    void phaseFlood() {
        beginPhase("6. 背压洪泛", 30000);
        Pty *p = newPty();
        connect(p, &Pty::readyRead, this, [this](const QByteArray &b) {
            m_acc += b;
            ++m_batches;
        });
        connect(p, &Pty::exited, this, [this, p](int code) {
            const int ticks = m_ticks - m_ticksAtStart;
            // 100 万行；tty 输出侧 ONLCR 把 "y\n" 翻成 "y\r\n" → 3 字节/行 = 3000000。
            // 批次数不设上限：单飞合并保证的是「队列深度恒 ≤1、数据零丢失」，
            // GUI 消费越快批次越小越多（每批≈两次 drain 之间的增量），这是设计行为；
            // 防饿死由心跳拍数证明（50ms 一拍，≥4 拍即相位 ≥200ms）：洪泛量须让
            // 快机器也跑满这个时长——此前 20 万行在 12 核台机上不到 150ms 就收完，
            // 心跳只跳得出 2 拍，断言把「太快」误判成「饿死」。
            const bool ok = code == 0 && m_acc.size() >= 2950000 && m_acc.size() <= 3250000 &&
                            m_batches >= 2 && ticks >= 4;
            if (ok)
                pass(QStringLiteral(
                         "exited=0 bytes=%1 batches=%2 心跳=%3 拍（单飞合并、循环未饿死）")
                         .arg(m_acc.size())
                         .arg(m_batches)
                         .arg(ticks));
            else
                fail(QStringLiteral("exited=%1 bytes=%2 batches=%3 ticks=%4")
                         .arg(code)
                         .arg(m_acc.size())
                         .arg(m_batches)
                         .arg(ticks));
            p->deleteLater();
        });
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("yes | head -n 1000000")});
    }

    void phaseWinsize() {
        beginPhase("7. spawn 后立即可读 winsize", 8000);
        Pty *p = newPty();
        connect(p, &Pty::readyRead, this, [this](const QByteArray &b) { m_acc += b; });
        connect(p, &Pty::exited, this, [this, p](int code) {
            // stty size 输出「rows cols\r\n」（tty ONLCR）；trim 后应为
            // 「40 100」。读到「0 0」即踩中 macOS slave 首开归零——spawn
            // 前临时 slave 不能先关（详见 ptysize_test 的 20 连发版）
            const QString out = QString::fromUtf8(m_acc.trimmed());
            if (code == 0 && out == QStringLiteral("40 100"))
                pass(QStringLiteral("exited=0 stty→「40 100」（首指令即读到请求尺寸）"));
            else
                fail(QStringLiteral("exited=%1 stty→「%2」（bytes=%3）")
                         .arg(code)
                         .arg(out.isEmpty() ? QStringLiteral("<空>") : out)
                         .arg(m_acc.size()));
            p->deleteLater();
        });
        // 无 sleep 无前置命令：stty size 是子进程第一条指令，测的正是
        // 「spawn 返回前 winsize 是否已被首开归零清掉」这个窗口
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, 100, 40,
                 {QStringLiteral("-c"), QStringLiteral("stty size")});
    }

    // ---- 状态 ----
    QTimer *m_heart = nullptr;
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    QByteArray m_acc;
    int m_batches = 0;
    int m_ticks = 0;
    int m_ticksAtStart = 0;
    QElapsedTimer m_elapsed;
    QVariantMap m_env;
    QString m_cwd;
};

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "pty_test: 非 Unix 平台，PR2 测试矩阵（Unix 路径）跳过\n");
    std::fflush(stdout);
    return 0;
#else
    // env 基底：当前进程环境原样传下去（TERM/COLORTERM 由 Pty 注入盖写）
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    const QStringList keys = systemEnv.keys();
    for (const QString &k : keys) env.insert(k, systemEnv.value(k));

    // cwd 用规范路径（macOS /var → /private/var 符号链接；pwd 输出的是规范路径，
    // 断言两边必须同源）
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();

    Runner runner(env, cwd);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return QCoreApplication::exec();
#endif
}
