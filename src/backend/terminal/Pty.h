#pragma once

#include <QByteArray>
#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <QtQml/qqml.h>

#include <atomic>
#include <condition_variable>
#include <mutex>
#include <thread>

class QTimer;

// 集成终端的自持 PTY 薄抽象（clean-room，docs/terminal-architecture.md §4）。
// 每终端一个实例，职责只有三件事：
//   1. 铸 PTY 并起子进程——Unix 走 posix_spawn 配方（§4.2，不用 fork），
//      Windows 走 ConPTY + Job Object（§4.3）；
//   2. 双向搬字节——每 PTY 一个阻塞读线程，字节追加进互斥锁保护的累积
//      缓冲，仅当「无在途通知」标志 false→true 时投一次 queued drain 到
//      GUI 线程（源端背压合并，§5.2），防 yes/cat 洪泛把 QMetaCallEvent
//      队列撑爆饿死键鼠与关窗事件；
//   3. 按防死锁顺序销毁（§4.4）——Unix：SIGHUP → drain → kill(-pgid)
//      升级兜底（setsid 后子进程自成进程组，-pid 覆盖孙进程）；Windows
//      五步：关应用写端 → ClosePseudoConsole → 显式关 out_write 应用副本
//      → 收进程 → 关 Job 句柄触发杀树；
//   4. 前台命令追踪（#5，仅 Unix）——GUI 线程低频轮询 tcgetpgrp(master)，
//      交互 shell 把前台命令放进独立进程组，组 != shell pid 即「有命令在
//      跑」，此时取组首进程完整 argv 归一化发 foregroundChanged（macOS 走
//      KERN_PROCARGS2、Linux 走 /proc cmdline）；Windows 无 tcgetpgrp
//      对等物，恒不发（标题合成回退 OSC>cwd）。轮询只读 master fd，与读
//      线程并发安全；读写线程纪律不变（读线程不碰任何 GUI 态）。
// 不做 VT 仿真、不做渲染、不了解 sheet——依赖方向单向
// （TerminalSheet → TerminalItem → TerminalSession → Pty）。
// exitCode 约定与 PiSessionLink 一致：0 正常退出；大于 0 是退出码或终止
// 它的信号号；-1 启动失败或收尸异常。
class Pty : public QObject {
    Q_OBJECT
    QML_ELEMENT

public:
    explicit Pty(QObject *parent = nullptr);
    ~Pty() override;

    // 铸 PTY + 起子进程。env 是子进程环境块的显式基底（调用方传入登录
    // shell 环境解析结果，复用 pi-harness 那套，不另写一套），本类在其上
    // 盖写身份变量（§4.7）：TERM 按 TermProfile 探针结果（Unix 优先
    // xterm-ghostty + 本地安装 terminfo，回退 xterm-256color；Windows 恒
    // xterm-256color）、TERM_PROGRAM=ghostty + TERM_PROGRAM_VERSION（身份即
    // 能力契约）、COLORTERM=truecolor。args 供 `sh -c "…"` 类脚手架与测试
    // 用；终端页签的真实场景是交互式 shell，传默认空表。成功发 started()，
    // 失败发 failed(reason)，只发其一。
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd,
                           const QVariantMap &env, int cols, int rows,
                           const QStringList &args = {});

    // 用户输入 → master / 输入管道。同步写（薄层不做异步写队列）；
    // 未运行时静默丢弃。
    Q_INVOKABLE void write(const QByteArray &data);

    // 仅整数格子变化才触发系统调用，相同尺寸 no-op（§4.6 防抖的第一道闸；
    // trailing debounce 由上层渲染侧做，像素级 resize 到不了这里）。
    Q_INVOKABLE void resize(int cols, int rows);

    // 按 §4.4 顺序销毁。graceMs 是每级宽限：Unix SIGHUP →（graceMs）→
    // kill(-pgid, SIGTERM) →（graceMs）→ kill(-pgid, SIGKILL)；Windows
    // 宽限内等进程退出、到点 TerminateProcess。graceMs=0 立即强释
    // （forceHook 语义）。收尾统一发 exited(code)。
    Q_INVOKABLE void terminate(int graceMs);

    // 子进程 pid（诊断/测试用；未运行时为 -1）。setsid 后它同时是子进程
    // 自己的进程组 id，kill(-pid) 即杀整组
    Q_INVOKABLE qint64 pid() const { return m_pid; }

    bool running() const { return m_running; }

signals:
    void started();
    void failed(const QString &reason);
    // 读线程经背压合并后投到 GUI 线程的输出批次
    void readyRead(const QByteArray &data);
    // 进程退出确认（exitCode 约定见类注释）
    void exited(int code);
    void runningChanged();
    // 前台命令行变化（#5，仅 Unix 发）：命令跑起来发归一化命令行（argv[0]
    // basename + 参数单空格连接，超 32 字符截断加「…」），命令结束/会话终止
    // 发空串。Windows 无 tcgetpgrp 对等物恒不发——上层标题合成自动回退
    void foregroundChanged(const QString &command);

private:
    // 平台实现分册：PtyPosix.cpp（Q_OS_UNIX）/ PtyConPty.cpp（Q_OS_WIN）。
    // spawnProcess 返回空串表示成功，否则是给 failed() 的原因文本。
    QString spawnProcess(const QString &shellPath, const QStringList &args,
                         const QString &cwd, const QVariantMap &env,
                         int cols, int rows);
    bool writePlatform(const QByteArray &data);
    void resizePlatform(int cols, int rows);
    void readerLoop();        // 读线程主体：阻塞读 → appendOutput
    void reapAndPostExit();   // 读线程收尾：等进程退出 → deliverExit
    void escalate(int stage); // Unix 终止升级：0=SIGHUP 1=组TERM 2=组KILL
    void pollForegroundCommand(); // Unix 前台追踪一拍（PtyPosix.cpp；Windows 分册空实现）
    void closeMaster();
    void shutdownSync();              // 析构兜底：join 读线程 + 有界强杀
    void teardownConPty(int graceMs); // Windows 五步销毁（顺序即防死锁）
    void pollProcessExit();           // Windows 自然退出轮询

    // 读线程 → GUI 线程：追加进累积缓冲；「无在途通知」false→true 时投一次
    // drain；缓冲超软上限（kPendingSoftCapBytes，4MB）则读线程在条件变量上
    // 等 pumpOutput 取走积压再继续读——GUI 线程被长时间卡住时内存不再无界涨
    void appendOutput(const char *data, qint64 len);

private Q_SLOTS:
    // GUI 线程 drain：一次取走全部积压（std::exchange），emit readyRead。
    // 单轮无预算上限——64KB 让出预算是 PR3 仿真侧（vt_write 喂食）的事，
    // 这里只负责「合并数据，不合并成事件洪泛」。
    void pumpOutput();

private:
    void deliverExit(int code);

    std::thread m_reader;                 // 每 PTY 一个阻塞读线程（§8）
    std::atomic_bool m_stop{false};       // 析构兜底的停机旗（读线程轮询）
    std::atomic_bool m_exitPosted{false}; // exited 只发一次的闸
    mutable std::mutex m_mutex;           // 保护下面两项（读线程 ↔ GUI drain）
    QByteArray m_pending;                 // 累积缓冲（互斥锁保护；软上限见 appendOutput）
    std::condition_variable m_spaceCondition; // 缓冲超软上限时读线程在此等 pumpOutput 腾空间（背压第二道闸）
    bool m_notifyQueued = false;          // 「无在途通知」标志（§5.2 单飞）

    // 以下仅 GUI 线程触达，无锁
    bool m_running = false;
    bool m_terminating = false;
    int m_cols = 0;
    int m_rows = 0;
    qint64 m_pid = -1;
#if defined(Q_OS_WIN)
    // Windows 句柄以 void* 持有，头文件不引入 windows.h
    void *m_pcon = nullptr;     // HPCON
    void *m_inWrite = nullptr;  // 应用→ConPTY 输入写端（销毁第①步关）
    void *m_outRead = nullptr;  // ConPTY→应用输出读端（读线程持有）
    void *m_outWrite = nullptr; // 输出写端的应用副本（销毁第③步显式关，§4.4）
    void *m_process = nullptr;  // hProcess
    void *m_thread = nullptr;   // hThread
    void *m_job = nullptr;      // Job Object（销毁第⑤步关句柄即杀树）
    void *m_attrList = nullptr; // PROC_THREAD_ATTRIBUTE_LIST（第⑤步释放）
    // ConPTY 的输出管道不因子进程退出而关（conhost 还活着），自然退出靠
    // GUI 线程低频轮询进程句柄发现，随后走五步收尾
    QTimer *m_exitPoll = nullptr;
#else
    int m_masterFd = -1; // pty master（CLOEXEC；读线程 poll，销毁时关）
    // 前台命令追踪（#5，仅 Unix）：GUI 线程低频轮询表 + 最近一次上报的
    // 命令名（变化才发信号，300ms 一拍不刷队列）。仅 running 时跑
    QTimer *m_foregroundPoll = nullptr;
    QString m_foregroundCommand;
#endif
};
