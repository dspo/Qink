// title_test：标题三源合成（终端批 C #5 重做）headless 回归。
// 纯控制台 QCoreApplication，绝不打开 GUI。事件循环 + QTimer 看门狗驱动，
// 逐条 PASS/FAIL，任一失败退出码非 0。
//
// 追踪前提（本机 pty 探针实证）：交互 shell（tty + 作业控制）把前台命令
// 放进独立进程组并 tcsetpgrp 置前台——tcgetpgrp(master) != shell pid 即
// 「有命令在跑」。夹具因此用交互式 /bin/sh（args {"-i"}；ENV/BASH_ENV
// 显式剥离，bash-as-sh/dash 交互路径都不读 rc 文件，输出确定性）。
// 标题优先级（重做定案）：OSC 0/2 显式 > 前台命令行 > cwd 缺省。
// 测试矩阵：
//   Unix：
//     1. Pty 前台追踪：空闲 1s 不误报 → 写 sleep 1 → foregroundChanged 非
//        空（归一化命令行含 sleep）→ 命令退出回空串
//     2. 优先级（运行期 OSC > 前台命令行 > cwd；空闲命令行 > cwd）：复合
//        命令（sleep 0.6 后发 OSC 再 sleep 1）——命令在跑期间发的 OSC 压住
//        前台命令行（标题=OscWin）→ 退出清 OSC 回 cwd 缺省 → 裸 sleep 1
//        标题=归一化命令行（前台>cwd）→ 退出回 cwd
//     3. 32 截断：长参数命令（sleep 3 + 60 个 A）→ 标题=归一化命令行前
//        32 字符 + 「…」；命令退出回落 cwd 缺省
//     4. cwd 缺省（含 OSC 7 更新）：起会话标题=cwd basename → printf
//        OSC 7 file:///tmp → 标题=tmp（cwd 标题源跟随）
//     5. 跳变双向清 OSC（空闲 OSC 不带入运行期，语义修复回归锚）：空闲置
//        OscWin → 起跑 sleep 标题=命令行（起跑跳变清掉空闲 OSC）→ 退出回
//        cwd → 空闲置 IdleShell 生效 → 再起跑 sleep 标题=命令行（非
//        IdleShell）→ 退出回 cwd
//   Windows（ConPTY）：
//     1. 回退 OSC>cwd：foregroundChanged 恒不发（无 tcgetpgrp 对等物，平台
//        不对称显式决策），命令照常退出
#include "TerminalSession.h"

#include "Pty.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QPointer>
#include <QProcessEnvironment>
#include <QStringList>
#include <QTimer>
#include <QVariantMap>

#include <cstdio>
#include <functional>

namespace {

constexpr int kGlobalWatchdogMs = 240 * 1000;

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
            [this] { phasePriority(); },
            [this] { phaseTruncation(); },
            [this] { phaseCwdDefault(); },
            [this] { phaseOscClear(); },
        };
        std::fprintf(stdout, "title_test: 标题三源合成 headless 回归开始（Unix 路径，QCoreApplication 无 GUI）\n");
#endif
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    int failures = 0;

private:
    // ---- 相位脚手架 ----
    // 相位代际（m_phaseGen）：每个异步挂钩（看门狗/轮询/settle）捕获自己
    // 相位的代际，回调先对号——上相位超时/失败后其定时器与轮询仍在队列里，
    // 没有代际守卫会闯进下相位的裁决（本测试首轮实跑就踩过：相位 1 的 20s
    // 看门狗在相位 2 进行中到期，把相位 2 判了超时）
    void beginPhase(const char *name, int timeoutMs)
    {
        m_name = name;
        m_phaseDone = false;
        m_step = 0;
        ++m_phaseGen;
        m_fgLast.clear();
        m_fgHistory.clear();
        m_titleLast.clear();
        m_currentSession = nullptr;
        m_currentPty = nullptr;
        m_elapsed.start();
        const qint64 gen = m_phaseGen;
        QTimer::singleShot(timeoutMs, this, [this, gen] {
            if (gen != m_phaseGen || m_phaseDone)
                return;
            fail(QStringLiteral("超时（单相位看门狗）step=%1 fg=%2 title=%3")
                     .arg(m_step)
                     .arg(m_fgLast, m_titleLast));
        });
    }

    // 当前相位的代际（相位内 lambda 捕获，回调先对号再行动）
    qint64 phaseGen() const { return m_phaseGen; }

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
        m_currentPty = p;
        // 只认当前相位的 Pty（失败相位不回收，迟到的 foregroundChanged
        // 不得污染后续相位的前台观测）
        connect(p, &Pty::foregroundChanged, this, [this, p](const QString &name) {
            if (m_currentPty != p)
                return;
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
        m_currentSession = s;
        // 信号只认当前相位的会话：失败相位不回收会话（already-failing 测试
        // 不做终止编排），旧会话的迟到信号不得污染后续相位的观测
        connect(s, &TerminalSession::titleChanged, this,
            [this, s](const QString &t) {
                if (m_currentSession == s)
                    m_titleLast = t;
            });
        // 前台观测（会话相位无 newPty 的接线，补一份；仅 Unix 发）
        if (Pty *p = s->findChild<Pty *>())
            connect(p, &Pty::foregroundChanged, this,
                [this, s](const QString &name) {
                    if (m_currentSession != s)
                        return;
                    m_fgLast = name;
                    m_fgHistory.append(name);
                });
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        return s;
    }

    // cwd 夹具目录（每相位专用，basename 即 cwd 缺省标题的期望值）。
    // 留在 /tmp 不清理（系统临时目录周期清理覆盖）
    QString makeFixtureDir(const char *purpose)
    {
        const QString dir = m_cwd + QStringLiteral("/steer-title-%1-%2")
            .arg(QLatin1String(purpose))
            .arg(QCoreApplication::applicationPid());
        QDir().mkpath(dir);
        return dir;
    }

    // 1. Pty 前台追踪：起交互 sh → 空闲 1s 无任何非空上报（tcgetpgrp ==
    //    shell pid 判空闲不误报）→ 写 sleep 1 → 前台命令行非空且含 sleep
    //    （归一化命令行 = argv[0] basename + 参数）→ 命令退出回空串
    void phasePtyForeground()
    {
        beginPhase("1. Pty 前台追踪（空闲不误报→sleep→回空闲）", 20000);
        Pty *p = newPty();
        const qint64 gen = phaseGen();
        auto *poll = new QTimer(p);
        connect(poll, &QTimer::timeout, this, [this, p, poll, gen] {
            if (gen != m_phaseGen || m_phaseDone)
                return;
            if (m_step == 0 && !m_fgLast.isEmpty()) {
                if (!m_fgLast.contains(QStringLiteral("sleep"))) {
                    fail(QStringLiteral("前台命令行非 sleep：%1").arg(m_fgLast));
                    poll->stop();
                    return;
                }
                m_step = 1; // 命令在跑，等退出回空闲
            } else if (m_step == 1 && m_fgLast.isEmpty()) {
                poll->stop();
                p->terminate(500);
                pass(QStringLiteral("空闲 1s 零上报 → foregroundChanged 序列 [%1] → 退出回空串")
                         .arg(m_fgHistory.join(QLatin1Char(','))));
            }
        });
        connect(p, &Pty::exited, this, [p] { p->deleteLater(); });
        connect(p, &Pty::started, this, [this, p, poll, gen] {
            // 空闲窗口：shell 起来后 1s 内不该有任何 foregroundChanged
            QTimer::singleShot(1000, p, [this, p, poll, gen] {
                if (gen != m_phaseGen || m_phaseDone)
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

    // 2. 优先级（运行期 OSC > 前台命令行 > cwd；空闲命令行 > cwd）：复合
    //    命令先睡 0.6s 再发 OSC——OSC 必须落在起跑跳变（300ms 前台轮询检
    //    出）之后才能入库外显（跳变双向清的语义：只认命令在跑期间发的
    //    OSC；不加延时的 printf 会在检出到位前发 OSC 被起跑跳变清掉，与
    //    真实终端里 vim 等启动后才改标题的形态一致）。全程断言 title()
    //    与 titleChanged 同源
    void phasePriority()
    {
        const QString cwd = makeFixtureDir("prio");
        const QString cwdBase = QFileInfo(cwd).fileName();
        beginPhase("2. 优先级（运行期 OSC>命令行；空闲命令行>cwd）", 30000);
        auto *s = newSession();
        Pty *p = spyPty(s);
        const qint64 gen = phaseGen();
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this,
            [this, s, p, poll, cwdBase, gen] {
                if (gen != m_phaseGen || m_phaseDone)
                    return;
                if (s->title() != m_titleLast) {
                    fail(QStringLiteral("title()=%1 与上报 %2 不同源")
                             .arg(s->title(), m_titleLast));
                    poll->stop();
                    return;
                }
                if (m_step == 1 && m_titleLast == cwdBase) {
                    m_step = 2;
                    p->write(QByteArrayLiteral(
                        "sh -c 'sleep 0.6; printf \"\\033]2;OscWin\\007\"; sleep 1'\n"));
                } else if (m_step == 2 && m_titleLast == QStringLiteral("OscWin")
                    && !m_fgLast.isEmpty()) {
                    // 命令在跑期间发的 OSC 压住前台命令行（OSC > 命令行）
                    m_step = 3;
                } else if (m_step == 3 && m_fgLast.isEmpty()
                    && m_titleLast == cwdBase) {
                    // 退出跳变清 OSC 回 cwd 缺省；随后裸 sleep 1 验前台>cwd
                    m_step = 4;
                    p->write(QByteArrayLiteral("sleep 1\n"));
                } else if (m_step == 4 && !m_fgLast.isEmpty()
                    && m_titleLast == QStringLiteral("sleep 1")) {
                    m_step = 5;
                } else if (m_step == 5 && m_fgLast.isEmpty()
                    && m_titleLast == cwdBase) {
                    poll->stop();
                    s->terminate(500);
                    pass(QStringLiteral("OscWin（运行期 OSC 压住命令行）→ 退出回 cwd → sleep 1（命令行压过 cwd）→ 退出回 cwd，title() 全程同源"));
                }
            });
        connect(s, &TerminalSession::exited, this, [s] { s->deleteLater(); });
        connect(s, &TerminalSession::started, this,
            [this, s, p, poll, cwdBase, gen] {
                QTimer::singleShot(800, s, [this, s, p, poll, cwdBase, gen] {
                    if (gen != m_phaseGen || m_phaseDone)
                        return;
                    if (s->title() != cwdBase || m_titleLast != cwdBase) {
                        fail(QStringLiteral("起步标题非 cwd 缺省：title()=%1 上报=%2 期望=%3")
                                 .arg(s->title(), m_titleLast, cwdBase));
                        return;
                    }
                    m_step = 1;
                    poll->start(50);
                });
            });
        s->start(QStringLiteral("/bin/sh"), cwd, m_env, 80, 24,
            {QStringLiteral("-i")});
    }

    // 3. 32 截断：长 argv 命令 `sleep 3.000…`（macOS/BSD sleep 不收多余
    //    参数，长参数走「秒数本身」——分数秒合法且单参数、argv 足够长，
    //    Linux GNU sleep 同解）。期望标题 = 归一化结果前 32 字符 + 「…」；
    //    退出回 cwd 缺省
    void phaseTruncation()
    {
        const QString cwd = makeFixtureDir("trunc");
        const QString cwdBase = QFileInfo(cwd).fileName();
        const QString longArg = QStringLiteral("3.") + QString(60, QLatin1Char('0'));
        const QString full = QStringLiteral("sleep ") + longArg;
        const QString expected = full.left(32) + QStringLiteral("…");
        beginPhase("3. 32 截断（长 argv 命令行）", 30000);
        auto *s = newSession();
        Pty *p = spyPty(s);
        const qint64 gen = phaseGen();
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this,
            [this, s, p, poll, cwdBase, expected, gen] {
                if (gen != m_phaseGen || m_phaseDone)
                    return;
                if (s->title() != m_titleLast) {
                    fail(QStringLiteral("title()=%1 与上报 %2 不同源")
                             .arg(s->title(), m_titleLast));
                    poll->stop();
                    return;
                }
                if (m_step == 1 && m_titleLast == expected) {
                    m_step = 2; // 截断命中，等命令退出回 cwd 缺省
                } else if (m_step == 2 && m_fgLast.isEmpty()
                    && m_titleLast == cwdBase) {
                    poll->stop();
                    s->terminate(500);
                    pass(QStringLiteral("标题=%1（32 字符+…）→ 退出回 cwd 缺省")
                             .arg(expected));
                } else if (m_step == 2 && m_titleLast != expected
                    && m_titleLast != cwdBase) {
                    fail(QStringLiteral("命令运行中标题不是截断形：%1（期望 %2）")
                             .arg(m_titleLast, expected));
                    poll->stop();
                }
            });
        connect(s, &TerminalSession::exited, this, [s] { s->deleteLater(); });
        connect(s, &TerminalSession::started, this,
            [this, s, p, poll, cwdBase, longArg, gen] {
                QTimer::singleShot(800, s, [this, s, p, poll, cwdBase, longArg, gen] {
                    if (gen != m_phaseGen || m_phaseDone)
                        return;
                    if (s->title() != cwdBase || m_titleLast != cwdBase) {
                        fail(QStringLiteral("起步标题非 cwd 缺省：title()=%1 上报=%2 期望=%3")
                                 .arg(s->title(), m_titleLast, cwdBase));
                        return;
                    }
                    m_step = 1;
                    p->write(QByteArrayLiteral("sleep ")
                        + longArg.toUtf8() + QByteArrayLiteral("\n"));
                    poll->start(50);
                });
            });
        s->start(QStringLiteral("/bin/sh"), cwd, m_env, 80, 24,
            {QStringLiteral("-i")});
    }

    // 4. cwd 缺省（含 OSC 7 跟随）：起会话标题 = cwd basename（start
    //    时即发布，不等任何事件）→ printf OSC 7 file:///tmp →
    //    cwd 标题源跟随更新，标题变 tmp（无 OSC 0/2、无前台命令）
    void phaseCwdDefault()
    {
        const QString cwd = makeFixtureDir("cwd");
        const QString cwdBase = QFileInfo(cwd).fileName();
        beginPhase("4. cwd 缺省（start basename + OSC 7 跟随）", 30000);
        auto *s = newSession();
        Pty *p = spyPty(s);
        const qint64 gen = phaseGen();
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this,
            [this, s, p, poll, cwdBase, gen] {
                if (gen != m_phaseGen || m_phaseDone)
                    return;
                if (s->title() != m_titleLast) {
                    fail(QStringLiteral("title()=%1 与上报 %2 不同源")
                             .arg(s->title(), m_titleLast));
                    poll->stop();
                    return;
                }
                if (m_step == 1 && m_titleLast == QStringLiteral("tmp")) {
                    poll->stop();
                    s->terminate(500);
                    pass(QStringLiteral("cwd basename 起底→ OSC 7 file:///tmp → 标题=tmp"));
                }
            });
        connect(s, &TerminalSession::exited, this, [s] { s->deleteLater(); });
        connect(s, &TerminalSession::started, this,
            [this, s, p, poll, cwdBase, gen] {
                QTimer::singleShot(800, s, [this, s, p, poll, cwdBase, gen] {
                    if (gen != m_phaseGen || m_phaseDone)
                        return;
                    if (s->title() != cwdBase || m_titleLast != cwdBase) {
                        fail(QStringLiteral("起步标题非 cwd 缺省：title()=%1 上报=%2 期望=%3")
                                 .arg(s->title(), m_titleLast, cwdBase));
                        return;
                    }
                    m_step = 1;
                    p->write(QByteArrayLiteral("printf '\\033]7;file:///tmp\\007'\n"));
                    poll->start(50);
                });
            });
        s->start(QStringLiteral("/bin/sh"), cwd, m_env, 80, 24,
            {QStringLiteral("-i")});
    }

    // 5. 跳变双向清 OSC（空闲 OSC 不带入运行期——语义修复回归锚）：
    //    空闲置 OscWin → 起跑 sleep：起跑跳变清掉空闲期入库的 OSC，标题=
    //    归一化命令行（旧单向规则下此步标题=OscWin，即修复的判据）→
    //    退出回 cwd → 空闲再置 IdleShell（空闲期 OSC 生效）→ 再起跑
    //    sleep：标题=命令行而非 IdleShell → 退出回 cwd
    void phaseOscClear()
    {
        const QString cwd = makeFixtureDir("clear");
        const QString cwdBase = QFileInfo(cwd).fileName();
        beginPhase("5. 跳变双向清 OSC（空闲 OSC 不带入运行期）", 30000);
        auto *s = newSession();
        Pty *p = spyPty(s);
        const qint64 gen = phaseGen();
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this,
            [this, s, p, poll, cwdBase, gen] {
                if (gen != m_phaseGen || m_phaseDone)
                    return;
                if (s->title() != m_titleLast) {
                    fail(QStringLiteral("title()=%1 与上报 %2 不同源")
                             .arg(s->title(), m_titleLast));
                    poll->stop();
                    return;
                }
                if (m_step == 1 && m_titleLast == QStringLiteral("OscWin")) {
                    m_step = 2;
                    p->write(QByteArrayLiteral("sleep 1\n"));
                } else if (m_step == 2 && !m_fgLast.isEmpty()) {
                    // 起跑跳变已清空闲 OSC：标题必须=命令行（前台>cwd），
                    // 不是空闲期入库的 OscWin
                    if (m_titleLast != QStringLiteral("sleep 1")) {
                        fail(QStringLiteral("起跑后标题未回落命令行（空闲 OSC 带入运行期？）：%1")
                                 .arg(m_titleLast));
                        poll->stop();
                        return;
                    }
                    m_step = 3;
                } else if (m_step == 3 && m_fgLast.isEmpty()
                    && m_titleLast == cwdBase) {
                    m_step = 4;
                    p->write(QByteArrayLiteral("printf '\\033]2;IdleShell\\007'\n"));
                } else if (m_step == 4 && m_titleLast == QStringLiteral("IdleShell")) {
                    // 空闲期 shell 发的 OSC 空闲期生效
                    m_step = 5;
                    p->write(QByteArrayLiteral("sleep 1\n"));
                } else if (m_step == 5 && !m_fgLast.isEmpty()) {
                    // 回归锚：空闲 OSC 不得带入运行期——标题=命令行而非 IdleShell
                    if (m_titleLast != QStringLiteral("sleep 1")) {
                        fail(QStringLiteral("空闲 OSC 带入运行期：标题=%1（期望 sleep 1）")
                                 .arg(m_titleLast));
                        poll->stop();
                        return;
                    }
                    m_step = 6;
                } else if (m_step == 6 && m_fgLast.isEmpty()
                    && m_titleLast == cwdBase) {
                    poll->stop();
                    s->terminate(500);
                    pass(QStringLiteral("空闲 OscWin→起跑即清（标题=sleep 1）→退出回 cwd→空闲 IdleShell 生效→再起跑标题=sleep 1（非 IdleShell）→退出回 cwd"));
                }
            });
        connect(s, &TerminalSession::exited, this, [s] { s->deleteLater(); });
        connect(s, &TerminalSession::started, this,
            [this, s, p, poll, cwdBase, gen] {
                QTimer::singleShot(800, s, [this, s, p, poll, cwdBase, gen] {
                    if (gen != m_phaseGen || m_phaseDone)
                        return;
                    if (s->title() != cwdBase || m_titleLast != cwdBase) {
                        fail(QStringLiteral("起步标题非 cwd 缺省：title()=%1 上报=%2 期望=%3")
                                 .arg(s->title(), m_titleLast, cwdBase));
                        return;
                    }
                    m_step = 1;
                    p->write(QByteArrayLiteral("printf '\\033]2;OscWin\\007'\n"));
                    poll->start(50);
                });
            });
        s->start(QStringLiteral("/bin/sh"), cwd, m_env, 80, 24,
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
    qint64 m_phaseGen = 0; // 相位代际（异步挂钩对号用，见 beginPhase 注）
    int m_step = 0; // 相位内步进（相位函数立即返回，轮询 lambda 引用成员）
    QPointer<TerminalSession> m_currentSession; // 信号过滤：只认当前相位会话
    QPointer<Pty> m_currentPty;                 // 同上（Pty 相位）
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
