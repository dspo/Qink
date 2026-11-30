// title_test：运行命令即标题（终端批 C #5）headless 回归。
// 纯控制台 QCoreApplication，绝不打开 GUI。事件循环 + QTimer 看门狗驱动，
// 逐条 PASS/FAIL，任一失败退出码非 0。
//
// 追踪前提（本机 pty 探针实证）：交互 shell（tty + 作业控制）把前台命令
// 放进独立进程组并 tcsetpgrp 置前台——tcgetpgrp(master) != shell pid 即
// 「有命令在跑」。夹具因此用交互式 /bin/sh（args {"-i"}；ENV/BASH_ENV
// 显式剥离，bash-as-sh/dash 交互路径都不读 rc 文件，输出确定性）。
// 测试矩阵：
//   Unix：
//     1. Pty 前台追踪：空闲 1s 不误报 → 写 sleep 1 → foregroundChanged 非
//        空（进程名含 sleep）→ 命令退出回空串
//     2. Session 标题合成（优先级 运行命令 > OSC > 空兜底）：起会话有效
//        标题为空 → printf OSC 2 → 标题=OscWin → sleep 1 跑起来盖过 OSC
//        （标题=sleep）→ 命令退出回退 OscWin；全程 title() 与信号同源
//   Windows（ConPTY）：
//     1. 回退纯 OSC：foregroundChanged 恒不发（无 tcgetpgrp 对等物，平台
//        不对称显式决策），命令照常退出
#include "TerminalSession.h"

#include "Pty.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QProcessEnvironment>
#include <QStringList>
#include <QTimer>
#include <QVariantMap>

#include <cstdio>
#include <functional>

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;

// env 白名单化：交互 shell 只读 ENV/BASH_ENV 决定 rc 文件，显式剥离保证
// 夹具输出确定性（PS1 等提示符变量不影响断言，不逐个清）
QStringList rcAffectingKeys() { return {QStringLiteral("ENV"), QStringLiteral("BASH_ENV")}; }

} // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect，不声明信号槽），相位串行
// 推进：pass/fail →（0ms 定时器）→ runNext，事件循环全程保持运转
class Runner : public QObject {
public:
    explicit Runner(const QVariantMap &env, const QString &cwd)
        : m_env(env), m_cwd(cwd)
    {
#if defined(Q_OS_WIN)
        m_phases = {
            std::function<void()>([this] { phaseConPtyFallback(); }),
        };
        std::fprintf(stdout, "title_test: ConPTY 回退路径回归开始（QCoreApplication 无 GUI）\n");
#else
        m_phases = {
            std::function<void()>([this] { phasePtyForeground(); }),
            [this] { phaseSessionComposition(); },
        };
        std::fprintf(stdout, "title_test: 运行命令即标题 headless 回归开始（Unix 路径，QCoreApplication 无 GUI）\n");
#endif
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    int failures = 0;

private:
    // ---- 相位脚手架 ----
    void beginPhase(const char *name, int timeoutMs)
    {
        m_name = name;
        m_phaseDone = false;
        m_step = 0;
        m_fgLast.clear();
        m_fgHistory.clear();
        m_titleLast.clear();
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone)
                fail(QStringLiteral("超时（单相位看门狗）step=%1 fg=%2 title=%3")
                         .arg(m_step)
                         .arg(m_fgLast, m_titleLast));
        });
    }

    void pass(const QString &detail)
    {
        if (m_phaseDone)
            return;
        m_phaseDone = true;
        std::fprintf(stdout, "[PASS] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void fail(const QString &detail)
    {
        if (m_phaseDone)
            return;
        m_phaseDone = true;
        ++failures;
        std::fprintf(stdout, "[FAIL] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void runNext()
    {
        if (m_index >= m_phases.size()) {
            std::fprintf(stdout, "RESULT: %d/%d PASS\n",
                         int(m_phases.size()) - failures, int(m_phases.size()));
            std::fflush(stdout);
            QCoreApplication::exit(failures == 0 ? 0 : 1);
            return;
        }
        m_phases.at(m_index++)();
    }

    Pty *newPty()
    {
        auto *p = new Pty(this);
        connect(p, &Pty::foregroundChanged, this, [this](const QString &name) {
            m_fgLast = name;
            m_fgHistory.append(name);
        });
        connect(p, &Pty::failed, this, [this, p](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            p->deleteLater();
        });
        return p;
    }

    // 测试观测/驱动 Pty 的旁路（TerminalSession 不扩公开面，session_test
    // 同款 spy 模式）：foregroundChanged 在会话层合成进标题，输入经 Pty.write
    Pty *spyPty(TerminalSession *s)
    {
        Pty *p = s->findChild<Pty *>();
        Q_ASSERT(p);
        return p;
    }

    TerminalSession *newSession()
    {
        auto *s = new TerminalSession(this);
        connect(s, &TerminalSession::titleChanged, this,
            [this](const QString &t) { m_titleLast = t; });
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        return s;
    }

    // ---- Unix 测试矩阵 ----

    // 1. Pty 前台追踪：起交互 sh → 空闲 1s 无任何非空上报（tcgetpgrp ==
    //    shell pid 判空闲不误报）→ 写 sleep 1 → 前台名非空且含 sleep（组首
    //    进程实名）→ 命令退出回空串（上层据此回退 OSC）
    void phasePtyForeground()
    {
        beginPhase("1. Pty 前台追踪（空闲不误报→sleep→回空闲）", 20000);
        Pty *p = newPty();
        auto *poll = new QTimer(p);
        connect(poll, &QTimer::timeout, this, [this, p, poll] {
            if (m_phaseDone)
                return;
            if (m_step == 0 && !m_fgLast.isEmpty()) {
                if (!m_fgLast.contains(QStringLiteral("sleep"))) {
                    fail(QStringLiteral("前台名非 sleep：%1").arg(m_fgLast));
                    poll->stop();
                    return;
                }
                m_step = 1; // 命令在跑，等退出回空闲
            } else if (m_step == 1 && m_fgLast.isEmpty()) {
                poll->stop();
                p->terminate(500);
                pass(QStringLiteral("空闲 1s 零上报 → foregroundChanged 序列 [%1] → 退出回空串（回退 OSC）")
                         .arg(m_fgHistory.join(QLatin1Char(','))));
            }
        });
        connect(p, &Pty::exited, this, [p] { p->deleteLater(); });
        connect(p, &Pty::started, this, [this, p, poll] {
            // 空闲窗口：shell 起来后 1s 内不该有任何 foregroundChanged
            QTimer::singleShot(1000, p, [this, p, poll] {
                if (m_phaseDone)
                    return;
                if (!m_fgHistory.isEmpty()) {
                    fail(QStringLiteral("空闲期误报：%1").arg(m_fgHistory.join(QLatin1Char(','))));
                    return;
                }
                p->write(QByteArrayLiteral("sleep 1\n"));
                poll->start(50);
            });
        });
        p->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-i")});
    }

    // 2. Session 标题合成（优先级 运行命令 > OSC > 空兜底）：起交互会话 →
    //    有效标题空（双源皆空）→ printf OSC 2 → OscWin → 写 sleep 1 →
    //    前台命令盖过 OSC（标题=sleep）→ 命令退出回退 OscWin。全程断言
    //    title()（sheet 初始化兜底读的口）与 titleChanged 上报同源。
    //    注：printf 自身也是前台命令，300ms 轮询可能采到「printf」一闪
    //    （OSC 期间前台非空盖住 OSC 属预期合成行为），等的是最终 OscWin
    void phaseSessionComposition()
    {
        beginPhase("2. Session 标题合成（命令>OSC，退出回退）", 30000);
        auto *s = newSession();
        Pty *p = spyPty(s);
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this, [this, s, p, poll] {
            if (m_phaseDone)
                return;
            if (s->title() != m_titleLast) {
                fail(QStringLiteral("title()=%1 与上报 %2 不同源").arg(s->title(), m_titleLast));
                poll->stop();
                return;
            }
            if (m_step == 1 && m_titleLast == QStringLiteral("OscWin")) {
                m_step = 2;
                p->write(QByteArrayLiteral("sleep 1\n"));
            } else if (m_step == 2 && m_titleLast == QStringLiteral("sleep")) {
                m_step = 3; // 前台命令盖过 OSC
            } else if (m_step == 3 && m_titleLast == QStringLiteral("OscWin")) {
                poll->stop();
                s->terminate(500);
                pass(QStringLiteral("空→OscWin（OSC）→sleep（命令盖 OSC）→OscWin（退出回退 OSC），title() 全程同源"));
            }
        });
        connect(s, &TerminalSession::exited, this, [s] { s->deleteLater(); });
        connect(s, &TerminalSession::started, this, [this, s, p, poll] {
            // 起步断言：无 OSC、无前台命令 → 有效标题必须为空
            QTimer::singleShot(800, s, [this, s, p, poll] {
                if (m_phaseDone)
                    return;
                if (!s->title().isEmpty() || !m_titleLast.isEmpty()) {
                    fail(QStringLiteral("起步标题非空：title()=%1 上报=%2")
                             .arg(s->title(), m_titleLast));
                    return;
                }
                m_step = 1;
                p->write(QByteArrayLiteral("printf '\\033]2;OscWin\\007'\n"));
                poll->start(50);
            });
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-i")});
    }

    // ---- Windows 测试矩阵 ----

    // ConPTY 回退（平台不对称显式决策）：无 tcgetpgrp 对等物，前台追踪不
    // 建表——整个会话期 foregroundChanged 必须零上报（标题合成自动回退
    // 纯 OSC），进程照常退出
    void phaseConPtyFallback()
    {
        beginPhase("1. ConPTY 回退纯 OSC（foregroundChanged 恒不发）", 20000);
        Pty *p = newPty();
        connect(p, &Pty::started, this, [this, p] {
            QTimer::singleShot(2000, p, [this, p] {
                if (m_phaseDone)
                    return;
                if (!m_fgHistory.isEmpty()) {
                    fail(QStringLiteral("ConPTY 误报前台：%1")
                             .arg(m_fgHistory.join(QLatin1Char(','))));
                    return;
                }
                p->write(QByteArrayLiteral("exit\r\n"));
            });
        });
        connect(p, &Pty::exited, this, [this, p](int code) {
            if (!m_fgHistory.isEmpty()) {
                fail(QStringLiteral("ConPTY 误报前台：%1")
                         .arg(m_fgHistory.join(QLatin1Char(','))));
            } else {
                p->deleteLater();
                pass(QStringLiteral("exited=%1 全程 foregroundChanged 零上报（回退 OSC）").arg(code));
            }
        });
        p->start(QStringLiteral("cmd.exe"), m_cwd, m_env, 80, 24);
    }

    // ---- 状态 ----
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    int m_step = 0; // 相位内步进（相位函数立即返回，轮询 lambda 引用成员）
    QString m_fgLast;
    QStringList m_fgHistory;
    QString m_titleLast;
    QElapsedTimer m_elapsed;
    QVariantMap m_env;
    QString m_cwd;
};

int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);

    // env 基底：当前进程环境原样传下去，只剥离影响 rc 文件加载的键
    // （TERM/COLORTERM 由 Pty 注入盖写）
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    const QStringList keys = systemEnv.keys();
    const QStringList strip = rcAffectingKeys();
    for (const QString &k : keys) {
        if (!strip.contains(k))
            env.insert(k, systemEnv.value(k));
    }

    // cwd 用规范路径（macOS /var → /private/var 符号链接）
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();

    Runner runner(env, cwd);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return app.exec();
}
