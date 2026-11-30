#include "Pty.h"

#include <QTimer>

#include <utility>

// Pty 公共逻辑（平台分册见 PtyPosix.cpp / PtyConPty.cpp）。
// 本文件刻意只写三平台一致的部分：生命周期编排、背压合并（§5.2）、
// terminate 的宽限升级状态机（§4.4）与退出码约定。

Pty::Pty(QObject *parent) : QObject(parent)
{
#if defined(Q_OS_WIN)
    // ConPTY 特有：自然退出轮询（输出管道不因子进程退出而 EOF，
    // 读线程收不到信号，只能由 GUI 线程低频查进程句柄）
    m_exitPoll = new QTimer(this);
    m_exitPoll->setInterval(50);
    connect(m_exitPoll, &QTimer::timeout, this, [this] { pollProcessExit(); });
#endif
}

Pty::~Pty()
{
#if defined(Q_OS_WIN)
    if (m_exitPoll) {
        m_exitPoll->stop();
        delete m_exitPoll;
        m_exitPoll = nullptr;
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

    // §4.7 环境注入：传入 env 是基底，TERM/COLORTERM 三平台都由本类盖写
    QVariantMap env = envIn;
    env.insert(QStringLiteral("TERM"), QStringLiteral("xterm-256color"));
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

// ---- 背压合并（§5.2）：累积缓冲 + 单飞通知 ----
// 读线程每读一块就 append；仅当「无在途通知」标志 false→true 时投一次
// queued invokeMethod。GUI drain 用 std::exchange 一次取走全部积压再复位
// 标志。数据只会多不会丢：drain 持锁期间读线程进不来，drain 放锁后读到
// 的新字节会重新触发一次通知。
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
}

void Pty::pumpOutput()
{
    QByteArray batch;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        batch = std::exchange(m_pending, QByteArray{});
        m_notifyQueued = false;
    }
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
#endif
    m_running = false;
    m_terminating = false;
    emit runningChanged();
    closeMaster();
    emit exited(code);
}
