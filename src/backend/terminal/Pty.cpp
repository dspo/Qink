#include "Pty.h"
#include "boundary/qt_ownership.h"

#include "TermProfile.h"

#include <QTimer>

#include <utility>

// Pty 公共逻辑（平台分册见 PtyPosix.cpp / PtyConPty.cpp）。
// 本文件刻意只写三平台一致的部分：生命周期编排、背压合并（§5.2）、
// terminate 的宽限升级状态机（§4.4）与退出码约定。

namespace {

// 累积缓冲软上限（背压第二道闸，LCY-5）：GUI 线程被长时间阻塞时，读线程
// append 到这个量就不再读、在条件变量上等 pumpOutput 腾空间——有界缓冲
// 换有界时延，子进程往 PTY 写会在内核缓冲满后自然阻塞（这正是 PTY 流控）
constexpr qint64 kPendingSoftCapBytes = 4 * 1024 * 1024;

// 前台命令追踪（#5）轮询周期：300ms 是「标题更新手感」（敲下命令半秒内
// 页签换名）与常驻开销（一拍一次 tcgetpgrp ioctl + 偶发一次 /proc 或
// proc_pidpath 读）的折中。GUI 线程 QTimer 调度，仅 running 时在跑
constexpr int kForegroundPollMs = 300;

} // namespace

Pty::Pty(QObject *parent) : QObject(parent)
{
#if defined(Q_OS_WIN)
    // ConPTY 特有：自然退出轮询（输出管道不因子进程退出而 EOF，
    // 读线程收不到信号，只能由 GUI 线程低频查进程句柄）
    m_exitPoll = steer::boundary::qt::createQt<QTimer>(this);
    m_exitPoll->setInterval(50);
    connect(m_exitPoll, &QTimer::timeout, this, [this] { pollProcessExit(); });
#else
    // 前台命令追踪（#5，Unix）：一拍一查 tty 前台进程组，变化才上报
    m_foregroundPoll = steer::boundary::qt::createQt<QTimer>(this);
    m_foregroundPoll->setInterval(kForegroundPollMs);
    connect(m_foregroundPoll, &QTimer::timeout, this, &Pty::pollForegroundCommand);
#endif
}

Pty::~Pty()
{
#if defined(Q_OS_WIN)
    if (m_exitPoll) {
        m_exitPoll->stop();
        m_exitPoll = nullptr;
    }
#else
    // 停表先行：shutdownSync 的 join/强杀期间不再有轮询拍进来
    if (m_foregroundPoll) {
        m_foregroundPoll->stop();
        m_foregroundPoll = nullptr;
    }
#endif
    // 平台分册兜底：join 读线程 + 有界强杀 + 关 master/句柄。
    // 析构里不 emit——收不到的信号没有意义，事件随对象销毁一起作废
    // （queued invokeMethod 投给已销毁 receiver 自动失效，生命周期安全）。
    shutdownSync();
}

void Pty::start(const QString &shellPath, const QString &cwd,
                const QVariantMap &envIn, int cols, int rows,
                const QStringList &args)
{
    if (m_running) {
        qWarning("Pty::start: 已在运行（pid=%lld），忽略重复启动", static_cast<long long>(m_pid));
        return;
    }
    if (shellPath.isEmpty()) {
        emit failed(QStringLiteral("shellPath 为空"));
        return;
    }
    // 复用防御：上一世的读线程必须已收尸才能重生
    if (m_reader.joinable())
        m_reader.join();
    m_stop.store(false);
    m_exitPosted.store(false);
    m_terminating = false;

    // §4.7 环境注入：传入 env 是基底，身份变量三平台都由本类盖写——
    //   * TERM：TermProfile 探针结果（Unix 优先 xterm-ghostty + 本地安装的
    //     terminfo，探不到回退 xterm-256color；Windows 恒 xterm-256color，
    //     无 Ghostty 先例）。探针经 TermProfile::warmUp/ensureResolved 预热，
    //     这里只读进程内缓存，不阻塞启动；
    //   * TERM_PROGRAM / TERM_PROGRAM_VERSION：身份即能力契约——下游按
    //     TERM_PROGRAM=ghostty 声明的能力来对标（应用层能力补齐见
    //     docs/terminal-architecture.md §4.7），版本随构建注入的 STEER_APP_VERSION
    //     走（git tag 单一事实源，见根 CMakeLists 版本事实源段；测试目标未注入时落占位值）；
    //   * COLORTERM=truecolor：24 位色的现代约定（Neovim/Starship 等）。
    QVariantMap env = envIn;
    env.insert(QStringLiteral("TERM"), TermProfile::term());
    env.insert(QStringLiteral("TERM_PROGRAM"), QStringLiteral("ghostty"));
#ifdef STEER_APP_VERSION
    env.insert(QStringLiteral("TERM_PROGRAM_VERSION"), QStringLiteral(STEER_APP_VERSION));
#else
    // 测试目标不给 STEER_APP_VERSION：占位值保键在（契约形状与正式构建一致）
    env.insert(QStringLiteral("TERM_PROGRAM_VERSION"), QStringLiteral("0.0.0-test"));
#endif
    env.insert(QStringLiteral("COLORTERM"), QStringLiteral("truecolor"));

    if (cols <= 0)
        cols = 80;
    if (rows <= 0)
        rows = 24;

    const QString reason = spawnProcess(shellPath, args, cwd, env, cols, rows);
    if (!reason.isEmpty()) {
        emit failed(reason);
        return;
    }

    m_cols = cols;
    m_rows = rows;
    m_running = true;
    emit runningChanged();
    emit started();

    m_reader = std::thread([this] { readerLoop(); });

#if defined(Q_OS_WIN)
    m_exitPoll->start();
#else
    // 前台追踪随会话起跑；上一世的残留名先清（正常路径 deliverExit 已清）
    m_foregroundCommand.clear();
    m_foregroundPoll->start();
#endif
}

void Pty::write(const QByteArray &data)
{
    if (!m_running || data.isEmpty())
        return;
    writePlatform(data);
}

void Pty::resize(int cols, int rows)
{
    if (!m_running || cols <= 0 || rows <= 0)
        return;
    // §4.6：只在整数格子变化时触系统调用，相同尺寸 no-op
    if (cols == m_cols && rows == m_rows)
        return;
    resizePlatform(cols, rows);
    m_cols = cols;
    m_rows = rows;
}

void Pty::terminate(int graceMs)
{
    if (!m_running || m_terminating || m_pid <= 0)
        return;
    m_terminating = true;
    if (graceMs < 0)
        graceMs = 0;
#if defined(Q_OS_WIN)
    m_exitPoll->stop();
    // 五步销毁一次走完（①②③④⑤）；宽限在 ④ 里兑现为
    // 「宽限内等退出，到点 TerminateProcess」
    teardownConPty(graceMs);
#else
    // §4.4 Unix：SIGHUP（会话首进程）→ 读线程 drain master 至 EOF/EIO →
    // 宽限内 waitpid（读线程收尸）→ 到点未退组 TERM、再宽限组 KILL。
    // 两级定时器都用 this 做上下文：对象销毁即自动作废。
    escalate(0);
    QTimer::singleShot(graceMs, this, [this] {
        if (m_running && !m_exitPosted.load())
            escalate(1);
    });
    QTimer::singleShot(graceMs * 2, this, [this] {
        if (m_running && !m_exitPosted.load())
            escalate(2);
    });
#endif
}

// ---- 背压合并（§5.2）：累积缓冲 + 单飞通知 + 软上限等待 ----
// 读线程每读一块就 append；仅当「无在途通知」标志 false→true 时投一次
// queued invokeMethod。GUI drain 用 std::exchange 一次取走全部积压再复位
// 标志。数据只会多不会丢：drain 持锁期间读线程进不来，drain 放锁后读到
// 的新字节会重新触发一次通知。
// 软上限（LCY-5）：append 后缓冲超 kPendingSoftCapBytes，读线程在条件变量
// 上等 pumpOutput 腾空间（notify_all 唤醒）再继续读。等待前必须先把通知
// 投出去——顺序反了会出现「标志已翻、invokeMethod 未发」的窗口，读线程
// 睡着而 GUI 永不知情，双双挂死。
void Pty::appendOutput(const char *data, qint64 len)
{
    bool needInvoke = false;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        m_pending.append(data, len);
        if (!m_notifyQueued) {
            m_notifyQueued = true;
            needInvoke = true;
        }
    }
    if (needInvoke)
        QMetaObject::invokeMethod(this, &Pty::pumpOutput, Qt::QueuedConnection);
    {
        // predicate 含 m_stop：shutdownSync/teardown 置位后必须能唤醒收尸，
        // 缓冲超没超上限都得放行（join 不能等一个睡着的读线程）
        std::unique_lock<std::mutex> lock(m_mutex);
        m_spaceCondition.wait(lock, [this] {
            return m_stop.load(std::memory_order_relaxed)
                || m_pending.size() <= kPendingSoftCapBytes;
        });
    }
}

void Pty::pumpOutput()
{
    QByteArray batch;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        batch = std::exchange(m_pending, QByteArray{});
        m_notifyQueued = false;
    }
    // 放锁后再唤醒：等空间的读线程醒来重抢锁不与 drain 互顶
    m_spaceCondition.notify_all();
    if (!batch.isEmpty())
        emit readyRead(batch);
}

// 退出收尾（读线程经 queued invoke 投到 GUI 线程，或 Windows teardown 同步调用）：
// 关 master（§4.4 末步）→ 翻一次性闸 → emit exited。
// Unix 不清 m_pid：exited 之后测试/诊断还要用 pid 验证进程组已清。
void Pty::deliverExit(int code)
{
    if (m_exitPosted.exchange(true))
        return;
#if defined(Q_OS_WIN)
    if (m_exitPoll)
        m_exitPoll->stop();
#else
    // 前台追踪随会话终止：停表 + 补一发空闲（若有命令在跑），上层标题
    // 合成回退 OSC。先于 closeMaster——停表后轮询不再摸 master fd
    if (m_foregroundPoll)
        m_foregroundPoll->stop();
    if (!m_foregroundCommand.isEmpty()) {
        m_foregroundCommand.clear();
        emit foregroundChanged(QString());
    }
#endif
    m_running = false;
    m_terminating = false;
    emit runningChanged();
    closeMaster();
    emit exited(code);
}
