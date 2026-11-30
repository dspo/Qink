#include "Pty.h"

#if defined(Q_OS_UNIX) // 平台分册：macOS / Linux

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

// ---------------------------------------------------------------------------
// 启动：docs/terminal-architecture.md §4.2 配方原样。
// 关键点（macOS 本机 spike 已验，PR2 固化为回归）：
//   * 全程不用 fork——posix_spawn 由内核/克隆辅助，不复制调用者地址空间的
//     线程状态，躲开多线程 fork 的锁继承坑（forkpty/fork+posix_openpt 一并否决）；
//   * 子进程自己 addopen slave（不带 O_NOCTTY）：会话首进程 open tty 时自动
//     获得控制终端，不需要 TIOCSCTTY，也不需要 helper binary；
//   * termios/winsize 在 spawn 前经临时打开的 slave（O_NOCTTY）设好再关；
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

    // 2) 临时打开 slave 设 termios / winsize（O_NOCTTY：父进程不抢控制终端），
    //    设完就关——控制终端由子进程 addopen 时获取
    int slave = ::open(slaveName, O_RDWR | O_NOCTTY);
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
    ::close(slave);

    // 3) file actions：fd 0/1/2 全部落到 slave
    posix_spawn_file_actions_t fa;
    ::posix_spawn_file_actions_init(&fa);
    // 关键：不带 O_NOCTTY 的 addopen——子进程（已 SETSID 为会话首进程）
    // open tty 时内核自动分配控制终端
    ::posix_spawn_file_actions_addopen(&fa, 0, slaveName, O_RDWR, 0);
    ::posix_spawn_file_actions_adddup2(&fa, 0, 1);
    ::posix_spawn_file_actions_adddup2(&fa, 0, 2);

    // 4) attr：SIGPIPE/SIGINT 等恢复默认处置；解除 Qt 可能阻塞的信号掩码；
    //    SETSID 让子进程自成会话/进程组（杀树靠 kill(-pid) 覆盖孙进程）
    posix_spawnattr_t attr;
    ::posix_spawnattr_init(&attr);
    sigset_t allSignals;
    sigfillset(&allSignals); // macOS 上是宏，不能带 :: 前缀
    ::posix_spawnattr_setsigdefault(&attr, &allSignals);
    sigset_t noSignals;
    sigemptyset(&noSignals);
    ::posix_spawnattr_setsigmask(&attr, &noSignals);
    ::posix_spawnattr_setflags(&attr,
                               POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK
                                   | POSIX_SPAWN_SETSID);

    // 5) argv/envp 父进程构建完毕（先建 QByteArray 存储，再建指针表）
    std::vector<QByteArray> argvStorage;
    argvStorage.reserve(args.size() + 1);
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

    // cwd：POSIX 的 posix_spawn 没有 cwd 参数，可移植的 addchdir(_np) 是
    // macOS 26+/glibc 扩展，不赌。父进程 chdir → spawn → chdir 回来，窗口
    // 微秒级（其他线程这瞬间用相对路径会受影响；Qt GUI 侧一律绝对路径，
    // 可接受）。失败即启动失败，不静默落在错目录里。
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
        if (::chdir(cwd.toUtf8().constData()) != 0) {
            const int e = errno;
            ::posix_spawn_file_actions_destroy(&fa);
            ::posix_spawnattr_destroy(&attr);
            ::close(master);
            return QStringLiteral("chdir(cwd) 失败：%1")
                .arg(QString::fromLocal8Bit(std::strerror(e)));
        }
    }

    pid_t pid = -1;
    const int rc = ::posix_spawn(&pid, shell.constData(), &fa, &attr,
                                 argv.data(), envp.data());
    if (needChdir && hadPrevCwd)
        ::chdir(prevCwd.constData()); // 尽力恢复；失败不影响本函数结果

    ::posix_spawn_file_actions_destroy(&fa);
    ::posix_spawnattr_destroy(&attr);

    if (rc != 0) {
        ::close(master);
        return QStringLiteral("posix_spawn 失败（exec=\"%1\"）：%2")
            .arg(shellPath, QString::fromLocal8Bit(std::strerror(rc)));
    }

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
    ::kill(static_cast<pid_t>(m_pid), SIGWINCH); // 前台 TUI 收到后自行重绘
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
    // 退出码约定（同 PiSessionLink）：WEXITSTATUS 正常退出码；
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
