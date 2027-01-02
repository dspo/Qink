// env_test：登录 shell 环境 + 登录态 headless 回归（docs/terminal-architecture.md
// §4.1/§4.7，终端子进程环境修复）。纯控制台 QCoreApplication，绝不打开 GUI。
// 事件循环 + QTimer 看门狗驱动，逐条 PASS/FAIL，任一失败退出码非 0。
// 测试矩阵（Unix 路径，macOS/Linux 可跑）：
//   1. parseProbedEnv 单元：合成字节断言「标记夹取噪声、NUL 分隔、值含换行/
//      等号不错位、剔 XDG_RUNTIME_DIR、缺标记判解析失败」
//   2. 真实终端路径端到端（TerminalItem 场景：env={} args={}，进程内首次
//      请求 = 真探针）：假 HOME 夹具——探针注入（探针 shell 的 .zprofile
//      金丝雀）+ 登录态（子 shell -l 读 .profile 回显 LOGIN_OK）+ PATH/HOME/
//      TERM/locale 齐全（TERM 对照 TermProfile::term()——探针结果随宿主装没
//      装 xterm-ghostty 而定，测试目标没有 qrc 源、装不了，已装则升级为
//      xterm-ghostty，两种都合法）；并断言 started 异步发出（探针期间不阻塞）
//   3. requestEnvironment 缓存复用：删掉假 HOME 夹具后再请求——回调环境里
//      金丝雀仍在 = 只可能来自进程内缓存（真探针必败），锁定「按 shell 路径
//      缓存、后续复用」语义
//   4. STEER_PI_NO_LOGIN_ENV=1 兜底：不探针（金丝雀不出现），继承环境齐全 +
//      locale 全缺 → 精确断言兜底 LANG=en_US.UTF-8
// 假设：登录 shell 是 POSIX 系（zsh/bash/dash），与 SidecarRuntime 探针的
// 既有约束一致
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QTimer>
#include <cstdio>
#include <functional>
#include <utility>

#include "LoginShellEnv.h"
#include "Pty.h"
#include "TermProfile.h"
#include "TerminalSession.h"

namespace {

constexpr int kGlobalWatchdogMs = 240 * 1000;

// 子进程 env 查询行：先关 tty 回显（/bin/stty 三平台同在），printenv 逐键查。
// 哨兵用引号拼接（echo "STEER""_ENVTEST_DONE"）：输出是 STEER_ENVTEST_DONE，
// 而任何回显（bash/readline 的回显行为随状态变）只会含带引号的原文，永远
// 匹配不上——首次出现即输出已齐，与回显行为完全解耦
const char *kEnvQuery =
    "/bin/stty -echo 2>/dev/null; echo PATH=$PATH; echo HOME=$HOME; echo TERM=$TERM; "
    "echo LANG=$LANG; echo CANARY=$STEER_ENV_TEST_CANARY; "
    "echo \"STEER\"\"_ENVTEST_DONE\"\n";
constexpr const char *kSentinel = "STEER_ENVTEST_DONE";

// 行文本里某键的最后一次 printenv 取值（回显的命令行不含「KEY=」形态，
// 「最后一次」天然取到输出行）
QString lastValueOf(const QString &text, const QString &key) {
    const QString prefix = key + QLatin1Char('=');
    QString value;
    const QStringList lines = text.split(QLatin1Char('\n'));
    for (const QString &line : lines) {
        if (line.startsWith(prefix)) value = line.mid(prefix.size());
    }
    return value;
}

bool writeFile(const QString &path, const QByteArray &content) {
    QFile f(path);
    if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
    return f.write(content) == content.size();
}

}  // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect，不声明信号槽），相位串行推进：
// finish →（0ms 定时器）→ runNext，事件循环全程保持运转
class Runner : public QObject {
public:
    explicit Runner(QString cwd) : m_cwd(std::move(cwd)) {
        m_phases = {
            std::function<void()>([this] { phaseParse(); }),
            [this] { phaseRealTerminal(); },
            [this] { phaseCachedReuse(); },
            [this] { phaseNoLoginEnv(); },
        };

        std::fprintf(
            stdout,
            "env_test: 登录 shell 环境 headless 回归开始（Unix 路径，QCoreApplication 无 GUI）\n");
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
        m_startedSeen = false;
        m_asyncStart = false;
        m_step = 0;
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone) {
                // 尾部转储帮助定位：卡在哪个哨兵/输出阶段一目了然
                const QString tail = QString::fromUtf8(m_acc.right(400))
                                         .replace(QLatin1Char('\r'), QStringLiteral("^r"))
                                         .replace(QLatin1Char('\n'), QStringLiteral("^n"));
                fail(QStringLiteral("超时（单相位看门狗）bytes=%1 started=%2 exit=%3 尾部=%4")
                         .arg(m_acc.size())
                         .arg(m_startedSeen)
                         .arg(m_lastExit)
                         .arg(tail));
            }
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
        connect(s, &TerminalSession::started, this, [this] { m_startedSeen = true; });
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            m_lastExit = code;
            s->deleteLater();
        });
        return s;
    }

    // 起好会话、等 started、写入 env 查询、凑够哨兵两次出现后交给 onReady
    // 解析。onReady 收到规范化（\r\n→\n）的全部输出文本。原始输入经 Pty 旁路
    // 写入（TerminalSession 不转发原始字节，同 session_test 的观测约定）
    void driveQuery(TerminalSession *s, int settleMs,
                    const std::function<void(const QString &)> &onReady) {
        connect(s, &TerminalSession::started, this,
                [s] { QTimer::singleShot(200, s, [s] { s->write(QByteArray(kEnvQuery)); }); });
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this, [this, s, poll, settleMs, onReady] {
            if (m_phaseDone) return;
            QString text;
            if (const auto snap = s->snapshot()) {
                for (const auto &row : snap->screen_rows) {
                    if (!row) continue;
                    text += QString::fromStdString(row->trimmedText()) + QLatin1Char('\n');
                }
            }
            text.replace(QStringLiteral("\r\n"), QStringLiteral("\n"));
            if (m_step == 0 && text.contains(QLatin1String(kSentinel))) {
                m_step = 1;
                // 哨兵输出 = printenv 输出已齐（引号拼接保证回显不误触）；再让
                // 一拍落定后解析
                QTimer::singleShot(settleMs, s, [this, poll, text, onReady] {
                    poll->stop();
                    if (!m_phaseDone) onReady(text);
                });
            }
        });
        poll->start(50);
    }

    // ---- 测试矩阵 ----

    // 1. parseProbedEnv 单元（合成字节，不依赖真实 shell）。NUL 用显式拼接
    //    构造——字符串字面量直接喂 QByteArray 会在首个 \0 处截断
    void phaseParse() {
        beginPhase("1. parseProbedEnv 解析", 5000);
        const QByteArray mark("STEER_ENV_TEST_MARK");
        const QByteArray noise("zsh: some startup noise\ncompinit done\n");
        const QByteArray body = QByteArray("PATH=/usr/bin:/bin") + '\0' +
                                QByteArray("HOME=/Users/t") + '\0' +
                                QByteArray("MULTI=line1\nline2") + '\0' + QByteArray("EQ=a=b=c") +
                                '\0' + QByteArray("XDG_RUNTIME_DIR=/run/user/1000") + '\0';
        const QByteArray out =
            noise + mark + '\0' + body + mark + '\0' + QByteArray("trailing junk");
        const QMap<QString, QString> env = LoginShellEnv::parseProbedEnv(out, mark);
        const bool ok = env.size() == 4 &&
                        env.value(QLatin1String("PATH")) == QLatin1String("/usr/bin:/bin") &&
                        env.value(QLatin1String("HOME")) == QLatin1String("/Users/t") &&
                        env.value(QLatin1String("MULTI")) == QLatin1String("line1\nline2") &&
                        env.value(QLatin1String("EQ")) == QLatin1String("a=b=c") &&
                        !env.contains(QLatin1String("XDG_RUNTIME_DIR"));
        const QMap<QString, QString> missing =
            LoginShellEnv::parseProbedEnv("no marker here", mark);
        if (ok && missing.isEmpty())
            pass(QStringLiteral("标记夹取噪声、NUL 分隔、换行/等号不错位、剔 "
                                "XDG_RUNTIME_DIR、缺标记空表（%1 个变量）")
                     .arg(env.size()));
        else
            fail(QStringLiteral("解析不符：size=%1 missing=%2")
                     .arg(env.size())
                     .arg(missing.isEmpty() ? 0 : missing.size()));
    }

    // 3. 缓存复用：删掉假 HOME 夹具（.zprofile 金丝雀源没了）再请求同一
    //    shell——回调环境金丝雀仍在 = 只可能来自进程内缓存（真探针必败）；
    //    HOME 同为夹具值也是缓存特征（当前进程 HOME 已复原为真值，真探针
    //    不会报出假 HOME）
    void phaseCachedReuse() {
        beginPhase("3. requestEnvironment 缓存复用（夹具已删金丝雀仍在）", 30000);
        QFile::remove(m_fakeHome + QStringLiteral("/.zprofile"));
        QFile::remove(m_fakeHome + QStringLiteral("/.bash_profile"));
        QFile::remove(m_fakeHome + QStringLiteral("/.profile"));
        LoginShellEnv::requestEnvironment(this, [this](const QMap<QString, QString> &env) {
            const bool ok =
                !env.isEmpty() && !env.value(QLatin1String("PATH")).isEmpty() &&
                env.value(QLatin1String("HOME")) == m_fakeHome &&
                env.value(QLatin1String("STEER_ENV_TEST_CANARY")) == QLatin1String("from-probe");
            if (ok)
                pass(QStringLiteral("夹具已删仍回调 %1 个变量且金丝雀/HOME 俱在 = 命中进程内缓存")
                         .arg(env.size()));
            else
                fail(QStringLiteral("未命中缓存（size=%1 HOME=%2 金丝雀=%3）")
                         .arg(env.size())
                         .arg(env.value(QLatin1String("HOME")),
                              env.value(QLatin1String("STEER_ENV_TEST_CANARY"))));
        });
    }

    // 3. 真实终端路径（TerminalItem 场景）：env={} args={} → 异步探针 →
    //    登录 shell。假 HOME 夹具把「探针注入」与「登录态」分别锁死
    void phaseRealTerminal() {
        beginPhase("2. 真实终端路径（异步探针+登录态+locale）", 60000);
        m_fakeHome =
            QDir::tempPath() +
            QStringLiteral("/steer-envtest-home-%1").arg(QCoreApplication::applicationPid());
        QDir().mkpath(m_fakeHome);
        // 夹具按启动文件分工，两条来源各读各的：金丝雀来自探针跑的真实 $SHELL
        // -l（zsh 读 .zprofile；bash 读 .bash_profile——CI runner 与多数 Linux 的
        // $SHELL 是 bash，只写 zsh 分册时金丝雀必空，这就是补 .bash_profile 的原因）；
        // 登录态回显来自会话的 /bin/sh 登录 shell（dash 读 .profile；bash-as-sh 读
        // .bash_profile，且它存在时不再读 .profile，所以 LOGIN_OK 两处都写）。
        // zsh 既不读 .profile 也不读 .bash_profile。
        if (!writeFile(m_fakeHome + QStringLiteral("/.zprofile"),
                       QByteArrayLiteral("export STEER_ENV_TEST_CANARY=from-probe\n")) ||
            !writeFile(m_fakeHome + QStringLiteral("/.bash_profile"),
                       QByteArrayLiteral("export STEER_ENV_TEST_CANARY=from-probe\n"
                                         "echo LOGIN_OK\n")) ||
            !writeFile(m_fakeHome + QStringLiteral("/.profile"),
                       QByteArrayLiteral("echo LOGIN_OK\n"))) {
            fail(QStringLiteral("假 HOME 夹具写不了：%1").arg(m_fakeHome));
            return;
        }
        // LANG/LC_* 全清：locale 兜底（en_US.UTF-8）才有确定性可断言；
        // HOME 换假目录：探针 shell 与子登录 shell 都读夹具配置
        for (const char *k : {"LANG", "LC_ALL", "LC_CTYPE"}) qunsetenv(k);
        m_homeBefore = qEnvironmentVariable("HOME");
        qputenv("HOME", m_fakeHome.toUtf8());

        auto *s = newSession();
        driveQuery(s, 300, [this, s](const QString &text) {
            const QString path = lastValueOf(text, QStringLiteral("PATH"));
            const QString home = lastValueOf(text, QStringLiteral("HOME"));
            const QString term = lastValueOf(text, QStringLiteral("TERM"));
            const QString lang = lastValueOf(text, QStringLiteral("LANG"));
            const QString canary = lastValueOf(text, QStringLiteral("CANARY"));
            const bool ok = m_asyncStart && text.contains(QLatin1String("LOGIN_OK")) &&
                            !path.isEmpty() && home == m_fakeHome && term == TermProfile::term() &&
                            !lang.isEmpty() &&
                            lang.contains(QStringLiteral("UTF-8"), Qt::CaseInsensitive) &&
                            canary == QLatin1String("from-probe");
            if (ok)
                pass(QStringLiteral("started 异步、登录态（LOGIN_OK）、探针注入（金丝雀）、"
                                    "PATH/HOME 非空、TERM 注入（%1）、locale 在位（%2）全数就位")
                         .arg(term, lang));
            else
                fail(QStringLiteral(
                         "async=%1 LOGIN_OK=%2 PATH空=%3 HOME=%4 TERM=%5 LANG=%6 金丝雀=%7 exit=%8")
                         .arg(m_asyncStart)
                         .arg(text.contains(QLatin1String("LOGIN_OK")))
                         .arg(path.isEmpty())
                         .arg(home, term, lang, canary)
                         .arg(m_lastExit));
            s->terminate(500);
        });
        // started 必须异步：start 返回时探针还在跑（事件循环未转，挂钩已就位）
        s->start(QStringLiteral("/bin/sh"), m_cwd, {}, 80, 24);
        m_asyncStart = !m_startedSeen;
        connect(s, &TerminalSession::exited, this, [this, s](int) {
            qputenv("HOME", m_homeBefore.toUtf8());
            s->deleteLater();
        });
    }

    // 4. STEER_PI_NO_LOGIN_ENV=1：不探针（金丝雀不出现），继承环境兜底齐全，
    //    locale 兜底照常（phase 3 起 LANG 仍被清着 → 必落 en_US.UTF-8）
    void phaseNoLoginEnv() {
        beginPhase("4. STEER_PI_NO_LOGIN_ENV=1 兜底", 30000);
        qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
        auto *s = newSession();
        driveQuery(s, 300, [this, s](const QString &text) {
            const QString path = lastValueOf(text, QStringLiteral("PATH"));
            const QString home = lastValueOf(text, QStringLiteral("HOME"));
            const QString term = lastValueOf(text, QStringLiteral("TERM"));
            const QString lang = lastValueOf(text, QStringLiteral("LANG"));
            const QString canary = lastValueOf(text, QStringLiteral("CANARY"));
            const bool ok = !path.isEmpty() && !home.isEmpty() && term == TermProfile::term() &&
                            lang == QLatin1String("en_US.UTF-8") && canary.isEmpty();
            if (ok)
                pass(QStringLiteral("未探针（金丝雀缺席）、继承环境 PATH/HOME 齐全、"
                                    "TERM 注入（%1）、locale 兜底 en_US.UTF-8")
                         .arg(term));
            else
                fail(QStringLiteral("PATH空=%1 HOME空=%2 TERM=%3 LANG=%4 金丝雀=%5 exit=%6")
                         .arg(path.isEmpty())
                         .arg(home.isEmpty())
                         .arg(term, lang, canary)
                         .arg(m_lastExit));
            s->terminate(500);
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, {}, 80, 24);
        connect(s, &TerminalSession::exited, this, [s](int) {
            qunsetenv("STEER_PI_NO_LOGIN_ENV");
            s->deleteLater();
        });
    }

    // ---- 状态 ----
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    QByteArray m_acc;
    bool m_startedSeen = false;
    bool m_asyncStart = false;
    int m_step = 0;  // 查询轮询步进（0=等哨兵两次，1=落定中）
    int m_lastExit = -999;
    QString m_cwd;
    QString m_fakeHome;
    QString m_homeBefore;
    QElapsedTimer m_elapsed;
};

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "env_test: 非 Unix 平台，登录 shell 探针矩阵跳过\n");
    std::fflush(stdout);
    return 0;
#else
    // 探针矩阵要求「应用继承环境」可控且探针开启；外部误设了禁用标记就先清掉
    qunsetenv("STEER_PI_NO_LOGIN_ENV");

    // cwd 用规范路径（macOS /var → /private/var 符号链接）
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();

    Runner runner(cwd);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return QCoreApplication::exec();
#endif
}
