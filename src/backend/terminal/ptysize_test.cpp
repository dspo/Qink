// ptysize_test：spawn 后子进程立即可读 winsize 回归（macOS slave 首开归零坑）。
// 纯控制台 QCoreApplication，绝不打开 GUI。事件循环 + QTimer 超时驱动，
// 逐条打印 PASS/FAIL，任一失败退出码非 0。测试矩阵（Unix 路径，macOS 可跑）：
//   1. 20 次全新 Pty 以 130x100 起手，子进程第一条指令就是 stty size
//      （/bin/sh -c，无 sleep 无前置命令），必须读到「100 130」。背景：
//      macOS 内核在 slave 全关后的首次 open 把 winsize 归零——spawn 前
//      临时 slave 若先关，子进程 open 时刚设好的尺寸被清掉，快子进程
//      读到 0 0 并落回默认网格（TUI 全屏布局被打乱的本因）
//   2. 汇总：20/20 全部一次到位
//   3. resize 抽查：起手 130x100 后 Pty::resize(101, 31)，子进程 stty
//      size 读回「31 101」（resize 平台分册 ioctl 真正落地的最小证据；
//      pty_test 相位 3 只验 resize 不崩，不重号）
#include "Pty.h"

#include <QCoreApplication>
#include <QProcess>
#include <QDir>
#include <QFile>
#include <QPointer>
#include <QProcessEnvironment>
#include <QTimer>

#include <cstdio>
#include <functional>
#include <vector>

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;
constexpr int kIterationWatchdogMs = 8 * 1000;
constexpr int kSpawnCols = 130;
constexpr int kSpawnRows = 100;
constexpr int kIterations = 20;

} // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect，不声明信号槽）。
// 20 次迭代串行推进：每次结束 →（0ms 定时器）→ 下一次，事件循环全程运转。
class Runner : public QObject {
public:
    explicit Runner(const QVariantMap &env)
        : m_env(env)
    {
        std::fprintf(stdout,
                     "ptysize_test: spawn 后子进程立即可读 winsize 回归开始"
                     "（Unix 路径，QCoreApplication 无 GUI）\n");
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNextIteration(); });
    }

    int failures = 0;

private:
    // ---- 脚手架：一条检查一行 PASS/FAIL，推进由调用方排程 ----
    void report(bool ok, const QString &name, const QString &detail)
    {
        std::fprintf(stdout, "[%s] %s — %s\n", ok ? "PASS" : "FAIL",
                     name.toUtf8().constData(), detail.toUtf8().constData());
        std::fflush(stdout);
        if (!ok)
            ++failures;
    }

    void nextStep()
    {
        QTimer::singleShot(0, this, [this] {
            if (m_index < kIterations)
                runNextIteration();
            else if (!m_summaryDone)
                phaseSummary();
            else if (!m_cttyDone)
                phaseCtty();
            else if (!m_resizeDone)
                phaseResize();
            else
                finish();
        });
    }

    // ---- 矩阵 1：20 次全新 Pty，子进程首指令 stty size ----
    void runNextIteration()
    {
        const int n = m_index + 1;
        ++m_index;
        m_iterDone = false;
        m_acc.clear();

        auto *p = new Pty(this);
        m_cur = p;
        connect(p, &Pty::readyRead, this, [this](const QByteArray &b) { m_acc += b; });
        connect(p, &Pty::failed, this, [this, n](const QString &reason) {
            finishIteration(false, QStringLiteral("启动失败：%1").arg(reason),
                            QStringLiteral("%1/%2 首指令 stty size").arg(n).arg(kIterations));
        });
        connect(p, &Pty::exited, this, [this, n](int code) {
            // stty size 输出「rows cols\r\n」（tty ONLCR）；trim 后必须恰为
            // 「100 130」。0 0 即踩中首开归零，顺带把原始字节带出来便于定位
            const QString out = QString::fromUtf8(m_acc.trimmed());
            const bool ok = code == 0 && out == QStringLiteral("100 130");
            finishIteration(
                ok,
                ok ? QStringLiteral("exited=0 stty→「100 130」")
                   : QStringLiteral("exited=%1 stty→「%2」（bytes=%3）")
                         .arg(code)
                         .arg(out.isEmpty() ? QStringLiteral("<空>") : out)
                         .arg(m_acc.size()),
                QStringLiteral("%1/%2 首指令 stty size").arg(n).arg(kIterations));
        });
        // 看门狗：子进程卡死也算失败，绝不挂事件循环。迭代序号对账：早先
        // 迭代的看门狗若在本迭代进行中才到点（前面的迭代拖过 8s 才会这样），
        // 不能把账算到本迭代头上
        QTimer::singleShot(kIterationWatchdogMs, this, [this, n] {
            if (m_index != n)
                return;
            finishIteration(false, QStringLiteral("超时（单次迭代看门狗）"),
                            QStringLiteral("%1/%2 首指令 stty size").arg(n).arg(kIterations));
        });

        p->start(QStringLiteral("/bin/sh"), QString(), m_env, kSpawnCols,
                 kSpawnRows,
                 {QStringLiteral("-c"), QStringLiteral("stty size")});
    }

    void finishIteration(bool ok, const QString &detail, const QString &name)
    {
        if (m_iterDone)
            return;
        m_iterDone = true;
        if (!ok)
            ++m_iterationFails;
        report(ok, name, detail);
        if (m_cur) {
            m_cur->deleteLater();
            m_cur.clear();
        }
        nextStep();
    }

    // ---- 矩阵 2：汇总 ----
    void phaseSummary()
    {
        m_summaryDone = true;
        const bool ok = m_iterationFails == 0;
        report(ok, QStringLiteral("汇总"),
               ok ? QStringLiteral("%1/%1 次子进程首指令即读到 %2x%3")
                        .arg(kIterations).arg(kSpawnCols).arg(kSpawnRows)
                  : QStringLiteral("%1/%2 次失败（明细见上）")
                        .arg(m_iterationFails).arg(kIterations));
        nextStep();
    }

    // ---- 矩阵 2.5：子进程必须持有控制终端（ctty）----
    // macOS posix_spawn 的 file actions 与 SETSID 顺序不可赌：addopen 打开
    // slave 时子进程尚非会话首进程 → 拿不到 ctty（zsh 一系 ps tty 恒 ??，
    // /bin/sh 却偶得）。无 ctty 则 tty 没有前台进程组，内核随 TIOCSWINSZ 投的
    // SIGWINCH 无处可落，全屏 TUI（claude/pi）永不按新尺寸重绘 =「屏随边缘
    // 平移 / 右缘擦除 / 重开才好」根因。PtyPosix macOS 走 fork：setsid 后子进程
    // 自己 open slave 补获 ctty（对照实验实证）。锚：ps tty 不得为 ??
    void phaseCtty()
    {
        m_cttyDone = true;
        QPointer<Pty> p = new Pty(this);
        connect(p, &Pty::failed, this, [this, p](const QString &reason) {
            report(false, QStringLiteral("ctty：子进程持有控制终端"),
                   QStringLiteral("启动失败：%1").arg(reason));
            if (p)
                p->deleteLater();
            nextStep();
        });
        p->start(QStringLiteral("/bin/zsh"), QString(), m_env, 80, 24,
                 {QStringLiteral("-l"), QStringLiteral("-c"), QStringLiteral("sleep 2")});
        if (!p) // failed 同步发射并已 deleteLater：不再建定时器（防 UAF/双计数）
            return;
        const qint64 pid = p->pid();
        auto *poll = new QTimer(this);
        auto *deadline = new QTimer(this);
        poll->setInterval(50);
        deadline->setSingleShot(true);
        auto finishCtty = [this, p, poll, deadline](bool ok, const QString &detail) {
            poll->stop();
            deadline->stop();
            poll->deleteLater();
            deadline->deleteLater();
            report(ok, QStringLiteral("ctty：子进程持有控制终端"), detail);
            if (p) {
                p->terminate(0);
                p->deleteLater();
            }
            nextStep();
        };
        connect(poll, &QTimer::timeout, this, [pid, finishCtty] {
            QProcess ps;
            ps.start(QStringLiteral("ps"),
                     {QStringLiteral("-o"), QStringLiteral("tty="),
                      QStringLiteral("-p"), QString::number(pid)});
            if (!ps.waitForFinished(500))
                return;
            const QString tty = QString::fromUtf8(ps.readAllStandardOutput()).trimmed();
            if (!tty.isEmpty() && tty != QLatin1String("??"))
                finishCtty(true, QStringLiteral("ps tty=%1").arg(tty));
        });
        connect(deadline, &QTimer::timeout, this, [finishCtty] {
            finishCtty(false, QStringLiteral("超时：ps tty 恒 ??（无控制终端）"));
        });
        deadline->start(3000);
        poll->start();
    }

    // ---- 矩阵 3：resize 后 stty size 跟上 ----
    void phaseResize()
    {
        m_resizeDone = false;
        m_acc.clear();
        auto *p = new Pty(this);
        m_cur = p;
        connect(p, &Pty::readyRead, this, [this](const QByteArray &b) { m_acc += b; });
        connect(p, &Pty::failed, this, [this](const QString &reason) {
            finishResize(false, QStringLiteral("启动失败：%1").arg(reason));
        });
        connect(p, &Pty::started, this, [p] {
            // started 后才算跑起来：先 resize 到 101x31，再喂一行让
            // `read` 放行、执行 stty size（非交互 sh，无提示符噪声）
            p->resize(101, 31);
            p->write(QByteArrayLiteral("stty size\n"));
        });
        connect(p, &Pty::exited, this, [this](int code) {
            // 我们写进 tty 的那行命令可能被线规回显（ECHO 何时生效与子进程
            // stty -echo 有竞态），所以断言「含 31 101」而非全等
            const QString out = QString::fromUtf8(m_acc.trimmed());
            const bool ok = code == 0 && out.contains(QStringLiteral("31 101"));
            finishResize(ok, ok ? QStringLiteral("exited=0 stty→「31 101」")
                                : QStringLiteral("exited=%1 stty→「%2」")
                                      .arg(code)
                                      .arg(out.isEmpty() ? QStringLiteral("<空>") : out));
        });
        QTimer::singleShot(kIterationWatchdogMs, this, [this] {
            finishResize(false, QStringLiteral("超时（resize 相位看门狗）"));
        });

        // `read` 顶住首指令：stty size 只能在 resize 之后跑到，抽的是
        // resize 分册 ioctl 的真实落地
        p->start(QStringLiteral("/bin/sh"), QString(), m_env, kSpawnCols,
                 kSpawnRows,
                 {QStringLiteral("-c"), QStringLiteral("read x; stty size")});
    }

    void finishResize(bool ok, const QString &detail)
    {
        if (m_resizeDone)
            return;
        m_resizeDone = true;
        report(ok, QStringLiteral("resize 后 stty size"), detail);
        if (m_cur) {
            m_cur->deleteLater();
            m_cur.clear();
        }
        nextStep();
    }

    void finish()
    {
        const int total = kIterations + 3; // 20 迭代 + 汇总 + ctty + resize
        std::fprintf(stdout, "RESULT: %d/%d PASS\n", total - failures, total);
        std::fflush(stdout);
        QCoreApplication::exit(failures == 0 ? 0 : 1);
    }

    // ---- 状态 ----
    QVariantMap m_env;
    QPointer<Pty> m_cur;
    QByteArray m_acc;
    int m_index = 0;
    int m_iterationFails = 0;
    bool m_iterDone = false;
    bool m_summaryDone = false;
    bool m_cttyDone = false;
    bool m_resizeDone = false;
};

int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "ptysize_test: 非 Unix 平台跳过（stty / posix_spawn 语义）\n");
    std::fflush(stdout);
    return 0;
#else
    // env 基底：当前进程环境原样传下去（TERM/COLORTERM 由 Pty 注入盖写）
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    const QStringList keys = systemEnv.keys();
    for (const QString &k : keys)
        env.insert(k, systemEnv.value(k));

    Runner runner(env);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n",
                     kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return app.exec();
#endif
}
