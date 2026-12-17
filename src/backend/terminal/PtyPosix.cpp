#include "Pty.h"
#include "boundary/ffi.h"

#if defined(Q_OS_UNIX) // 平台分册：macOS / Linux

#include <QFile>
#include <QFileInfo>
#include <QStringList>

#include <cerrno>
#include <cstring>
#include <vector>

#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <sys/sysctl.h> // KERN_PROCARGS2：前台命令完整 argv（#5 升级）
#endif

namespace {

// 标题用前台命令行的显示上限：超长截断加「…」（§7.5 标题合成，页签宽度
// 有限；32 与 Ghostty/主流终端的页签默认宽度手感一致）
constexpr int kForegroundTitleMaxChars = 32;

// argv 归一化：argv[0] 取 basename、参数单空格连接、折叠空白、剥离控制
// 字符（子进程 argv 理论上可含任意字节，标题是显示层，不能照搬）。空 argv
// 或 argv[0] 归不出名字返回空串，调用方按「拿不到」处理
QString normalizeCommandLine(const QStringList &argv)
{
    if (argv.isEmpty())
        return {};
    const QString argv0 = QFileInfo(argv.first()).fileName();
    if (argv0.isEmpty())
        return {};
    QString joined = argv0;
    for (int i = 1; i < argv.size(); ++i)
        joined += QLatin1Char(' ') + argv.at(i);

    QString clean;
    clean.reserve(joined.size());
    bool lastWasSpace = false;
    for (const QChar c : joined) {
        if (c.category() == QChar::Other_Control)
            continue; // 控制字符剥离（\n/\t/\x7f 等一律不进标题）
        if (c.isSpace()) {
            if (!lastWasSpace) {
                clean += QLatin1Char(' '); // 空白折叠成单空格
                lastWasSpace = true;
            }
            continue;
        }
        clean += c;
        lastWasSpace = false;
    }
    while (clean.endsWith(QLatin1Char(' ')))
        clean.chop(1);
    if (clean.isEmpty())
        return {};
    if (clean.size() > kForegroundTitleMaxChars)
        return clean.left(kForegroundTitleMaxChars) + QStringLiteral("…");
    return clean;
}

#if defined(__APPLE__)
// KERN_PROCARGS2 缓冲布局（libproc 惯例，ps 同款解析）：
//   int argc | exec_path（NUL 结尾）| 对齐填充 NUL | argv 共 argc 条
//   （NUL 分隔）| envp 直到缓冲尾
QString procArgsCommandLine(pid_t pid)
{
    int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t size = 0;
    if (::sysctl(mib, 3, nullptr, &size, nullptr, 0) != 0 || size <= sizeof(int))
        return {};
    QByteArray buf(static_cast<qsizetype>(size), Qt::Uninitialized);
    if (::sysctl(mib, 3, buf.data(), &size, nullptr, 0) != 0 || size <= sizeof(int))
        return {};
    int argc = 0;
    std::memcpy(&argc, buf.constData(), sizeof(int));
    if (argc <= 0)
        return {};
    const char *p = buf.constData() + sizeof(int);
    const char *end = buf.constData() + static_cast<qsizetype>(size);
    // 跳 exec_path 与对齐填充（一串 NUL）
    while (p < end && *p != '\0')
        ++p;
    while (p < end && *p == '\0')
        ++p;
    QStringList argv;
    argv.reserve(argc);
    for (int i = 0; i < argc && p < end; ++i) {
        const char *start = p;
        while (p < end && *p != '\0')
            ++p;
        argv.append(QString::fromLocal8Bit(start, p - start));
        ++p; // 越过条目间 NUL
    }
    return normalizeCommandLine(argv);
}
#endif

// 前台命令行（#5 升级）：取进程组首进程（作业控制 shell 建前台作业时以组内
// 首个进程为组长，pid==pgid）的完整 argv，经 normalizeCommandLine 归一化。
//   macOS：sysctl KERN_PROCARGS2（proc_pidpath 只有可执行路径，拿不到参数，
//          旧实现只报 basename 的原因）；
//   Linux：/proc/<pgid>/cmdline 的 NUL 分隔 argv 原样取（comm 被内核截到
//          15 字节且无参数，只作 cmdline 不可读时的兜底）。
// 拿不到（组长刚退出等竞态）返回空串，调用方按空闲上报
QString foregroundCommandLine(pid_t pgid)
{
#if defined(__APPLE__)
    const QString fromArgs = procArgsCommandLine(pgid);
    if (!fromArgs.isEmpty())
        return fromArgs;
    return {};
#else
    QStringList argv;
    QFile cmd(QStringLiteral("/proc/%1/cmdline").arg(qint64(pgid)));
    if (cmd.open(QIODevice::ReadOnly)) {
        const QByteArray all = cmd.readAll();
        const QList<QByteArray> items = all.split('\0');
        for (const QByteArray &item : items) {
            if (!item.isEmpty())
                argv.append(QString::fromLocal8Bit(item));
        }
        if (!argv.isEmpty())
            return normalizeCommandLine(argv);
    }
    // cmdline 不可读兜底：comm 只给可执行名（可能带方括号等内核装饰），
    // 过一遍归一化拿 basename 形态
    QFile comm(QStringLiteral("/proc/%1/comm").arg(qint64(pgid)));
    if (comm.open(QIODevice::ReadOnly))
        return normalizeCommandLine({QString::fromLocal8Bit(comm.readAll().trimmed())});
    return {};
#endif
}

} // namespace

// ---------------------------------------------------------------------------
// 启动：docs/terminal-architecture.md §4.2 配方。
// 关键点（macOS 本机 spike 已验，PR2 / resize 修复固化为回归）：
//   * 非 macOS 用 posix_spawn（不复制调用者地址空间线程状态，躲开多线程 fork
//     的锁继承坑）；**macOS 例外走 fork**：posix_spawn 的 file actions 与
//     SETSID 顺序不可赌，addopen 拿不到控制终端（zsh 一系 ps tty 恒 ??）。无
//     ctty 则 tty 没有前台进程组，内核随 TIOCSWINSZ 投的 SIGWINCH 无处可落，
//     全屏 TUI（claude/pi）永不按新尺寸重绘 =「屏随边缘平移 / 右缘擦除 /
//     重开才好」根因。fork 子进程内只做 async-signal-safe 调用后立即 execve；
//   * 子进程 setsid 后自己 open slave（不带 O_NOCTTY）：会话首进程 open tty
//     时自动获得控制终端，不需要 TIOCSCTTY，也不需要 helper binary；
//   * termios/winsize 在 spawn 前经临时打开的 slave（O_NOCTTY|O_CLOEXEC）
//     设好，并持有到 spawn 返回才关——macOS 内核在 slave 全关后的首次 open
//     把 winsize 归零，spawn 前先关会让子进程的 open 清掉刚设的尺寸
//     （ptysize_test 固化此回归）；
//   * argv/envp 全部在父进程构建完毕再 spawn。
// ---------------------------------------------------------------------------
QString Pty::spawnProcess(const QString &shellPath, const QStringList &args,
                          const QString &cwd, const QVariantMap &env,
                          int cols, int rows)
{
    const QByteArray shell = shellPath.toUtf8();

    // 1) master：O_CLOEXEC，spawn 后父进程只持它
    int master = ::posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (master < 0)
        return QStringLiteral("posix_openpt 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(errno)));
    ::fcntl(master, F_SETFD, FD_CLOEXEC); // 显式补一道，不赌 openpt 对 O_CLOEXEC 的支持
    if (::grantpt(master) != 0 || ::unlockpt(master) != 0) {
        const int e = errno;
        ::close(master);
        return QStringLiteral("grantpt/unlockpt 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(e)));
    }
    char slaveName[256];
    if (::ptsname_r(master, slaveName, sizeof(slaveName)) != 0) {
        const int e = errno;
        ::close(master);
        return QStringLiteral("ptsname 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(e)));
    }

    // 2) 临时打开 slave 设 termios / winsize（O_NOCTTY：父进程不抢控制终端；
    //    控制终端由子进程 addopen 时获取，不受影响）。这个 fd 刻意不在此处关、
    //    持有到 posix_spawn 返回：macOS 内核在「slave 全关后再 open」的瞬间
    //    把 winsize 归零，若 spawn 前就关，子进程 open 时 tty 已全关，刚设好
    //    的尺寸被清掉——快子进程（stty size、TUI init）第一条指令读到 0x0，
    //    落回默认网格。全程持有一个 slave fd 则 tty 永不全关，归零不触发；
    //    O_CLOEXEC 保证它绝不漏进子进程（子进程的 0/1/2 由 addopen 落位）
    int slave = ::open(slaveName, O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (slave < 0) {
        const int e = errno;
        ::close(master);
        return QStringLiteral("open slave 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(e)));
    }
    struct termios tio;
    if (::tcgetattr(slave, &tio) == 0) {
        tio.c_iflag |= IUTF8;    // 退格按 UTF-8 字素边界擦除（中文退格不半个字）
        tio.c_cc[VERASE] = 0x7f; // 现代终端发 DEL，不是 0x08
        ::tcsetattr(slave, TCSANOW, &tio);
    }
    struct winsize ws;
    std::memset(&ws, 0, sizeof(ws));
    ws.ws_col = static_cast<unsigned short>(cols);
    ws.ws_row = static_cast<unsigned short>(rows);
    ::ioctl(slave, TIOCSWINSZ, &ws); // winsize 在 spawn 前设好

    // 3) argv/envp 父进程构建完毕（先建 QByteArray 存储，再建指针表）
    std::vector<QByteArray> argvStorage;
    argvStorage.reserve(static_cast<std::size_t>(args.size() + 1));
    argvStorage.push_back(shell);
    for (const QString &a : args)
        argvStorage.push_back(a.toUtf8());
    std::vector<char *> argv;
    argv.reserve(argvStorage.size() + 1);
    for (const QByteArray &b : argvStorage)
        argv.push_back(const_cast<char *>(b.constData()));
    argv.push_back(nullptr);

    QList<QByteArray> envStorage;
    envStorage.reserve(env.size());
    for (auto it = env.cbegin(); it != env.cend(); ++it)
        envStorage.append(it.key().toUtf8() + '=' + it.value().toString().toUtf8());
    std::vector<char *> envp;
    envp.reserve(size_t(envStorage.size()) + 1);
    for (const QByteArray &b : envStorage)
        envp.push_back(const_cast<char *>(b.constData()));
    envp.push_back(nullptr);

    const QByteArray cwdUtf8 = cwd.toUtf8();

#if defined(Q_OS_MACOS)
    // macOS：posix_spawn 的 file actions 与 SETSID 的执行顺序拿不到控制终端
    // （addopen 先于 setsid 时子进程尚非会话首进程；实测 zsh 一系 ps tty 恒 ??，
    // /bin/sh 却偶得——顺序不可赌）。无 ctty 则 tty 没有前台进程组，内核随
    // TIOCSWINSZ 投的 SIGWINCH 无处可落，全屏 TUI（claude/pi）永不按新尺寸重绘
    // =「屏随边缘平移 / 右缘擦除 / 重开才好」根因。对照实验（setsid 后子进程
    // 自己 open slave）zsh 稳定持有 ctty，故走 fork：子进程内只做
    // async-signal-safe 调用（setsid/open/dup2/chdir/execve），符合多线程进程
    // fork 后立即 exec 的契约
    int ready[2];
    int execOk[2]; // CLOEXEC：exec 成功即 EOF；失败回传 errno（spawn 失败可见）
    if (::pipe(execOk) != 0) {
        const int e = errno;
        ::close(slave);
        ::close(master);
        return QStringLiteral("pipe 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(e)));
    }
    if (::pipe(ready) != 0) {
        ::close(execOk[0]);
        ::close(execOk[1]);
        const int e = errno;
        ::close(slave);
        ::close(master);
        return QStringLiteral("pipe 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(e)));
    }
    pid_t pid = ::fork();
    if (pid == 0) {
        // 子进程：async-signal-safe only
        ::close(ready[0]);
        ::close(execOk[0]);
        ::close(master);
        sigset_t noSignals;
        sigemptyset(&noSignals);
        ::sigprocmask(SIG_SETMASK, &noSignals, nullptr);
        // SIG_IGN 穿越 execve 存活：全量恢复默认处置（对齐 posix_spawn
        // SETSIGDEF 语义），不只 SIGPIPE
        for (int sig = 1; sig < NSIG; ++sig)
            ::signal(sig, SIG_DFL);
        // pipe 回传统一 EINTR 重试：极端竞态下短写会把 exec 失败误判成功
        auto writeFull = [](int fd, const int &value) {
            const char *buf = steer::boundary::ffi::charsOf(&value);
            size_t left = sizeof(value);
            while (left > 0) {
                const ssize_t n = ::write(fd, buf, left);
                if (n < 0 && errno == EINTR)
                    continue;
                if (n <= 0)
                    return;
                buf += n;
                left -= size_t(n);
            }
        };
        // 失败经 pipe 回传 errno：父进程据此发 failed（spawn 失败可见回归），
        // 不能只 _exit 让父进程误收 exited
        int status = 0;
        if (::setsid() < 0) {
            status = errno ? errno : EPERM;
            writeFull(ready[1], status);
            ::_exit(127);
        }
        // 会话首进程 open 不带 O_NOCTTY → 内核分配控制终端（ctty 语义归位）
        const int fd = ::open(slaveName, O_RDWR);
        if (fd < 0) {
            status = errno ? errno : EIO;
            writeFull(ready[1], status);
            ::_exit(127);
        }
        ::dup2(fd, 0);
        ::dup2(fd, 1);
        ::dup2(fd, 2);
        if (fd > 2)
            ::close(fd);
        ::close(slave); // 父进程临时 slave 的副本（O_CLOEXEC 兜底之外的显式关）
        if (!cwdUtf8.isEmpty() && ::chdir(cwdUtf8.constData()) != 0) {
            status = errno ? errno : EIO; // 失败即启动失败（与 Linux 分支一致）
            writeFull(ready[1], status);
            ::_exit(127);
        }
        writeFull(ready[1], status); // 0=slave 已持有，父可放临时 fd
        ::close(ready[1]);
        ::fcntl(execOk[1], F_SETFD, FD_CLOEXEC); // exec 成功自动关 → 父读 EOF
        ::execve(shell.constData(), argv.data(), envp.data());
        status = errno ? errno : ENOENT; // exec 失败（壳路径不存在等）回传
        writeFull(execOk[1], status);
        ::_exit(127);
    }
    ::close(ready[1]);
    ::close(execOk[1]);
    if (pid < 0) {
        const int e = errno;
        ::close(ready[0]);
        ::close(execOk[0]);
        ::close(slave);
        ::close(master);
        return QStringLiteral("fork 失败：%1")
            .arg(QString::fromLocal8Bit(std::strerror(e)));
    }
    // 等子进程 open slave 后再放临时 fd：tty 全程不全关，winsize 不归零。
    // 子进程失败（setsid/open/execve）回传 errno → 走 failed 透传
    int status = 0;
    ssize_t got = 0;
    while (got < ssize_t(sizeof(status))) {
        const ssize_t n = ::read(ready[0], steer::boundary::ffi::mutableCharsOf(&status) + got,
                                 sizeof(status) - size_t(got));
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            break; // 子进程早夭：按 exited 收尸路径处理
        got += n;
    }
    ::close(ready[0]);
    ::close(slave);
    if (got == ssize_t(sizeof(status)) && status != 0) {
        ::close(execOk[0]);
        ::close(master);
        ::waitpid(pid, nullptr, 0); // 子进程已 _exit：收尸，不留僵尸
        return QStringLiteral("spawn 失败（exec=\"%1\"）：%2")
            .arg(shellPath, QString::fromLocal8Bit(std::strerror(status)));
    }
    // exec 结局：EOF=成功；读到 errno=execve 失败（壳路径不存在等）→ failed 透传
    int execErr = 0;
    got = 0;
    while (got < ssize_t(sizeof(execErr))) {
        const ssize_t n = ::read(execOk[0], steer::boundary::ffi::mutableCharsOf(&execErr) + got,
                                 sizeof(execErr) - size_t(got));
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            break;
        got += n;
    }
    ::close(execOk[0]);
    if (got == ssize_t(sizeof(execErr)) && execErr != 0) {
        ::close(master);
        ::waitpid(pid, nullptr, 0); // 子进程已 _exit：收尸，不留僵尸
        return QStringLiteral("spawn 失败（exec=\"%1\"）：%2")
            .arg(shellPath, QString::fromLocal8Bit(std::strerror(execErr)));
    }
#else
    // 非 macOS：posix_spawn（glibc 的 setsid 先于 file actions，ctty 语义正确）
    posix_spawn_file_actions_t fa;
    ::posix_spawn_file_actions_init(&fa);
    ::posix_spawn_file_actions_addopen(&fa, 0, slaveName, O_RDWR, 0);
    ::posix_spawn_file_actions_adddup2(&fa, 0, 1);
    ::posix_spawn_file_actions_adddup2(&fa, 0, 2);

    posix_spawnattr_t attr;
    ::posix_spawnattr_init(&attr);
    sigset_t allSignals;
    sigfillset(&allSignals);
    ::posix_spawnattr_setsigdefault(&attr, &allSignals);
    sigset_t noSignals;
    sigemptyset(&noSignals);
    ::posix_spawnattr_setsigmask(&attr, &noSignals);
    ::posix_spawnattr_setflags(&attr,
                               POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK
                                   | POSIX_SPAWN_SETSID);

    // cwd：posix_spawn 无 cwd 参数，可移植 addchdir(_np) 是扩展不赌；父进程
    // chdir → spawn → chdir 回来（微秒级窗口，Qt GUI 侧一律绝对路径）
    QByteArray prevCwd;
    bool hadPrevCwd = false;
    const bool needChdir = !cwd.isEmpty();
    if (needChdir) {
        std::vector<char> buf(1024, '\0');
        while (::getcwd(buf.data(), buf.size()) == nullptr && errno == ERANGE
               && buf.size() < 1 << 16)
            buf.resize(buf.size() * 2, '\0');
        if (::getcwd(buf.data(), buf.size()) == 0)
            prevCwd = QByteArray();
        else {
            prevCwd = QByteArray(buf.data());
            hadPrevCwd = true;
        }
        if (::chdir(cwdUtf8.constData()) != 0) {
            const int e = errno;
            ::posix_spawn_file_actions_destroy(&fa);
            ::posix_spawnattr_destroy(&attr);
            ::close(slave);
            ::close(master);
            return QStringLiteral("chdir(cwd) 失败：%1")
                .arg(QString::fromLocal8Bit(std::strerror(e)));
        }
    }

    pid_t pid = -1;
    const int rc = ::posix_spawn(&pid, shell.constData(), &fa, &attr,
                                 argv.data(), envp.data());
    ::close(slave);
    if (needChdir && hadPrevCwd)
        ::chdir(prevCwd.constData());
    ::posix_spawn_file_actions_destroy(&fa);
    ::posix_spawnattr_destroy(&attr);
    if (rc != 0) {
        ::close(master);
        return QStringLiteral("posix_spawn 失败（exec=\"%1\"）：%2")
            .arg(shellPath, QString::fromLocal8Bit(std::strerror(rc)));
    }
#endif

    m_masterFd = master;
    m_pid = pid;
    return {};
}

bool Pty::writePlatform(const QByteArray &data)
{
    const char *p = data.constData();
    qint64 left = data.size();
    while (left > 0) {
        const ssize_t n = ::write(m_masterFd, p, size_t(qMin<qint64>(left, 1 << 20)));
        if (n < 0) {
            if (errno == EINTR)
                continue;
            return false; // EIO 等：对端已关，丢就丢了
        }
        p += n;
        left -= n;
    }
    return true;
}

void Pty::resizePlatform(int cols, int rows)
{
    struct winsize ws;
    std::memset(&ws, 0, sizeof(ws));
    ws.ws_col = static_cast<unsigned short>(cols);
    ws.ws_row = static_cast<unsigned short>(rows);
    ::ioctl(m_masterFd, TIOCSWINSZ, &ws);
    // 内核随 TIOCSWINSZ 向 tty 前台进程组投 SIGWINCH。历史缺陷：macOS 旧
    // posix_spawn 配方下子进程不持 ctty（ps tty 恒 ??），tty 无前台进程组，
    // 内核那一发无处可投；只 kill(shell pid) 打不到 shell 的子进程（claude/pi
    // 全屏 TUI）→ TUI 不重绘（§4.2 已修：fork 补 ctty）。组 kill 兜底覆盖
    // 「无 ctty / job control 未把 TUI 移出 shell 组」的残余情形；有 ctty 且
    // job control 生效时 TUI 自成前台组，内核投递已覆盖，组 kill 只及 shell
    // 组（后台 job 收 SIGWINCH 无害，回前台自会重绘）
    ::kill(static_cast<pid_t>(m_pid), SIGWINCH);
    ::kill(-static_cast<pid_t>(m_pid), SIGWINCH);
}

// 读线程主体：poll 以 50ms 为拍看停机旗（析构兜底），可读即读。
// EOF（read==0）/EIO 即对端全关，退出进收尸。64KB 块只影响 memcpy 粒度，
// 洪泛的真实防线是 appendOutput 的单飞通知。
void Pty::readerLoop()
{
    char buf[65536];
    for (;;) {
        if (m_stop.load(std::memory_order_relaxed))
            break;
        struct pollfd pfd;
        pfd.fd = m_masterFd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        const int rc = ::poll(&pfd, 1, 50);
        if (rc < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (rc == 0)
            continue; // 一拍超时：再看停机旗
        if (!(pfd.revents & (POLLIN | POLLHUP | POLLERR)))
            continue;
        const ssize_t n = ::read(m_masterFd, buf, sizeof(buf));
        if (n > 0) {
            appendOutput(buf, qint64(n));
            continue;
        }
        if (n == 0)
            break; // EOF
        if (errno == EINTR || errno == EAGAIN)
            continue;
        break; // EIO 等：slave 全关（macOS 关页签时常见 EIO 而非 EOF）
    }
    reapAndPostExit();
}

// 读线程收尾：宽限内 WNOHANG 收尸（§4.4 第 3 步），收到即投 exited。
// m_stop 置位（析构路径）就停手，收尸交给 shutdownSync 同步做。
void Pty::reapAndPostExit()
{
    int status = 0;
    bool reaped = false;
    for (;;) {
        const pid_t r = ::waitpid(static_cast<pid_t>(m_pid), &status, WNOHANG);
        if (r == static_cast<pid_t>(m_pid)) {
            reaped = true;
            break;
        }
        if (r < 0 && errno == ECHILD)
            break; // 已被收走（防御；正常只有一份收尸者）
        if (m_stop.load(std::memory_order_relaxed))
            break;
        struct timespec ts = {0, 10 * 1000 * 1000}; // 10ms
        ::nanosleep(&ts, nullptr);
    }
    if (!reaped)
        return;
    // 退出码约定（同 SidecarRuntime）：WEXITSTATUS 正常退出码；
    // WIFSIGNALED 报信号号（如 Ctrl+C 报 SIGINT=2）
    int code = -1;
    if (WIFEXITED(status))
        code = WEXITSTATUS(status);
    else if (WIFSIGNALED(status))
        code = WTERMSIG(status);
    QMetaObject::invokeMethod(
        this, [this, code] { deliverExit(code); }, Qt::QueuedConnection);
}

// 终止升级链（§4.4 Unix）：0=SIGHUP 会话首进程；1=组 SIGTERM；
// 2=组 SIGKILL。setsid 后子进程自成进程组，-pid 一并覆盖孙进程；
// 脱离进程组的 daemon 化孙进程杀不到——§4.5 平台不对称显式决策，接受。
void Pty::escalate(int stage)
{
    if (m_pid <= 0)
        return;
    const pid_t pid = static_cast<pid_t>(m_pid);
    if (stage <= 0) {
        ::kill(pid, SIGHUP);
        return;
    }
    if (stage >= 1)
        ::kill(-pid, SIGTERM);
    if (stage >= 2)
        ::kill(-pid, SIGKILL);
}

void Pty::closeMaster()
{
    if (m_masterFd >= 0) {
        ::close(m_masterFd);
        m_masterFd = -1;
    }
}

// ---------------------------------------------------------------------------
// 前台命令追踪一拍（#5，GUI 线程 300ms 一拍）：
//   * tcgetpgrp(m_masterFd) 取 tty 前台进程组。交互 shell（作业控制开启）
//     把前台命令放进独立进程组并 tcsetpgrp 置前台，所以组 id != shell pid
//     （setsid 后 m_pid 即组 id）即「有命令在跑」；== shell pid 即空闲。
//   * tcgetpgrp 失败（EIO：对端全关、macOS 关页签常见）按空闲。
//   * tcgetpgrp 是对 master fd 的只读查询，与读线程的 poll/read 并发安全；
//     本函数只摸 m_masterFd/m_pid/m_running/m_foregroundCommand——全 GUI
//     线程成员，读线程不碰（§8 线程纪律）。
//   * 名字变化才 emit（重复上报会以 300ms 节拍刷事件队列）。
// ---------------------------------------------------------------------------
void Pty::pollForegroundCommand()
{
    if (!m_running || m_masterFd < 0)
        return;
    pid_t fg = ::tcgetpgrp(m_masterFd);
    if (fg < 0)
        fg = 0; // 对端已关等：按空闲
    QString name;
    if (fg > 0 && fg != static_cast<pid_t>(m_pid))
        name = foregroundCommandLine(fg);
    if (name == m_foregroundCommand)
        return;
    m_foregroundCommand = name;
    emit foregroundChanged(name);
}

// 析构兜底（§4.4 同步压缩版，不 emit）：停旗 → join 读线程（poll 最迟
// 一拍退出）→ SIGHUP → 有限收尸 → 未退则组 SIGKILL 再有限收尸 → 关 master。
void Pty::shutdownSync()
{
    {
        // 停旗要在锁内置位再唤醒：读线程可能正睡在「缓冲超软上限」的条件
        // 变量上（appendOutput），锁内握手避免唤醒丢失，join 不能等睡着的人
        std::lock_guard<std::mutex> lock(m_mutex);
        m_stop.store(true);
    }
    m_spaceCondition.notify_all();
    if (m_reader.joinable())
        m_reader.join();
    if (!m_exitPosted.load() && m_pid > 0) {
        const pid_t pid = static_cast<pid_t>(m_pid);
        int status = 0;
        ::kill(pid, SIGHUP);
        bool reaped = false;
        for (int i = 0; i < 30 && !reaped; ++i) { // ≤300ms
            const pid_t r = ::waitpid(pid, &status, WNOHANG);
            reaped = (r == pid) || (r < 0 && errno == ECHILD);
            if (!reaped) {
                struct timespec ts = {0, 10 * 1000 * 1000};
                ::nanosleep(&ts, nullptr);
            }
        }
        if (!reaped) {
            ::kill(-pid, SIGKILL);
            for (int i = 0; i < 100 && !reaped; ++i) { // ≤1s
                const pid_t r = ::waitpid(pid, &status, WNOHANG);
                reaped = (r == pid) || (r < 0 && errno == ECHILD);
                if (!reaped) {
                    struct timespec ts = {0, 10 * 1000 * 1000};
                    ::nanosleep(&ts, nullptr);
                }
            }
        }
        if (reaped)
            m_exitPosted.store(true); // 防 queued deliverExit 二次走一遍
    }
    closeMaster();
}

#endif // Q_OS_UNIX
