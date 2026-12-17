// TermProfile 实现（§4.7 探针与 vendored terminfo 安装；头文件注释是设计
// 事实来源）。全部 GUI 线程执行：QProcess 异步 + 单飞状态机，读线程不碰。
//
// 资源接线：vendored 源经 qrc 进主应用（CMake "terminfo-src" 段，PREFIX
// /terminfo）；tic 只吃文件路径不吃 qrc，安装前先落临时文件。测试目标
// （headless，不带主应用资源）读不到资源 → 安装必败 → 恒回退值——测试断言
// 一律对照 term() 而非写死期望值（env_test 同款约定）。
#include "TermProfile.h"
#include "boundary/qt_ownership.h"

#include <QCoreApplication>
#include <QFile>
#include <QProcess>
#include <QTemporaryDir>
#include <QThread>
#include <QPointer>
#include <QTimer>

#include <functional>
#include <memory>
#include <mutex>
#include <utility>
#include <vector>

namespace TermProfile {

namespace {

// 探针链各步的超时：infocmp/tic 都是毫秒级小工具，5 秒已是十倍冗余；
// 超时即杀并按该步失败处理
constexpr int kProbeTimeoutMs = 5 * 1000;

// vendored terminfo 源的 qrc 路径（主应用资源；测试目标没有——见文件头注）
const QString kTerminfoSourcePath = QStringLiteral(":/terminfo/xterm-ghostty.src");

// 身份名（TERM 与 TERM_PROGRAM 同源；TERM_PROGRAM_VERSION 在 Pty.cpp 注入，
// 版本随构建定义走）
const QString kTermName = QStringLiteral("xterm-ghostty");

enum class Phase {
    Idle,    // 未解析（cold）
    Running, // 探针链在跑（单飞闸）
    Done,    // 已解析（成败都算，成败见 term() 是否升级成 xterm-ghostty）
};

struct State
{
    Phase phase = Phase::Idle;
    QString term;                               // Done 后有效；失败 = fallbackTerm()
    std::vector<std::function<void()>> waiters; // Running 期间的排队回调
};

std::mutex &stateMutex()
{
    static std::mutex m;
    return m;
}

State &state()
{
    static State s;
    return s;
}

// 探针链的驱动器：infocmp →（失败）落源文件 tic -x → infocmp，三步串行。
// QProcess 子对象挂本类，finish 后整体 deleteLater 收干净（含临时目录）
class Probe : public QObject {
    Q_OBJECT
public:
    explicit Probe(QObject *parent = nullptr) : QObject(parent) {}

    void run()
    {
        // 步 1：infocmp -x xterm-ghostty —— 成功即本机已装
        probeOnce([this](bool ok) {
            if (ok)
                return finish(kTermName);
            // 步 2：安装 vendored 源再探。tic 不在（QProcess FailedToStart）
            // 或编译失败/超时都直接回退——不赌宿主工具链
            installAndProbe();
        });
    }

signals:
    void finished(const QString &term);

private:
    // 单步：跑 `infocmp -x xterm-ghostty`，收出口码（false = 启动失败/超时杀）
    void probeOnce(const std::function<void(bool)> &onDone)
    {
        auto *p = steer::boundary::qt::createQt<QProcess>(this);
        connect(p, &QProcess::finished, this,
            [p, onDone](int exitCode, QProcess::ExitStatus st) {
                p->deleteLater();
                onDone(st == QProcess::NormalExit && exitCode == 0);
            });
        // 超时兜底：定时器挂 p 上，p 一销毁定时器自动取消（LoginShellEnv 同款）
        QTimer::singleShot(kProbeTimeoutMs, p, [p] {
            if (p->state() != QProcess::NotRunning)
                p->kill();
        });
        p->start(QStringLiteral("infocmp"), {QStringLiteral("-x"), kTermName});
    }

    void installAndProbe()
    {
        // vendored 源从 qrc 落临时文件（tic 只吃路径）。读不到（测试目标/
        // 资源缺失）直接回退
        QFile source(kTerminfoSourcePath);
        if (!source.open(QIODevice::ReadOnly)) {
            finish(fallbackTerm());
            return;
        }
        const QByteArray content = source.readAll();
        source.close();

        // 临时目录由 Probe 持有：tic 进程跑完前源文件必须一直在
        m_sourceDir = std::make_unique<QTemporaryDir>();
        if (!m_sourceDir->isValid()) {
            finish(fallbackTerm());
            return;
        }
        const QString srcPath = m_sourceDir->filePath(QStringLiteral("xterm-ghostty.src"));
        QFile onDisk(srcPath);
        if (!onDisk.open(QIODevice::WriteOnly | QIODevice::Truncate)
            || onDisk.write(content) != content.size()) {
            finish(fallbackTerm());
            return;
        }
        onDisk.close();

        // tic -x <file>：不传 -o，落点按 ncurses 惯例 TERMINFO 环境变量、
        // 缺省 ~/.terminfo（正是规格要的用户 terminfo 目录）
        auto *p = steer::boundary::qt::createQt<QProcess>(this);
        connect(p, &QProcess::finished, this,
            [this, p](int exitCode, QProcess::ExitStatus st) {
                p->deleteLater();
                if (!(st == QProcess::NormalExit && exitCode == 0))
                    return finish(fallbackTerm());
                // 步 3：装完再探（同一查询语义，成功才升级 TERM）
                probeOnce([this](bool ok) {
                    finish(ok ? kTermName : fallbackTerm());
                });
            });
        QTimer::singleShot(kProbeTimeoutMs, p, [p] {
            if (p->state() != QProcess::NotRunning)
                p->kill();
        });
        p->start(QStringLiteral("tic"), {QStringLiteral("-x"), srcPath});
    }

    void finish(const QString &result)
    {
        emit finished(result);
        deleteLater(); // 收链：QProcess 子对象与临时目录一并回收
    }

    // tic 输入文件的宿主目录（tic 进程存活期间必须有效；本类持有）
    std::unique_ptr<QTemporaryDir> m_sourceDir;
};

// 探针链收尾：落缓存 + 翻相态 + 洗排队回调（可来自任意启动探针的线程）
void onProbeFinished(const QString &result)
{
    std::vector<std::function<void()>> drained;
    {
        std::lock_guard<std::mutex> lock(stateMutex());
        auto &s = state();
        s.term = result;
        s.phase = Phase::Done;
        drained = std::exchange(s.waiters, {});
    }
    for (const auto &w : drained)
        w();
}

// 调用方已持锁把 phase 标为 Running；QProcess 事件在调用线程的事件循环
// （GUI 或 authority actor 线程）处理，完成回调经 QPointer 投递回 receiver。
void startProbe()
{
    QObject *probeParent = (QCoreApplication::instance()
        && QCoreApplication::instance()->thread() == QThread::currentThread())
        ? QCoreApplication::instance() : nullptr;
    auto *probe = steer::boundary::qt::createQt<Probe>(probeParent);
    QObject::connect(probe, &Probe::finished, probe,
        [](const QString &result) { onProbeFinished(result); });
    probe->run();
}

} // namespace

QString fallbackTerm()
{
    return QStringLiteral("xterm-256color");
}

QString term()
{
    std::lock_guard<std::mutex> lock(stateMutex());
    const State &s = state();
    return s.phase == Phase::Done ? s.term : fallbackTerm();
}

void ensureResolved(QObject *receiver, const std::function<void()> &onDone)
{
#ifndef Q_OS_UNIX
    // Windows 恒回退（无 Ghostty 先例，§4.7），下一拍回调保持异步语义
    QTimer::singleShot(0, receiver, onDone);
    return;
#else
    bool alreadyDone = false;
    bool needStart = false;
    {
        std::lock_guard<std::mutex> lock(stateMutex());
        auto &s = state();
        if (s.phase == Phase::Done) {
            alreadyDone = true;
        } else {
            QPointer<QObject> guard(receiver);
            s.waiters.push_back([guard, onDone] {
                // receiver 销毁即不回调（QTimer 带上下文的单拍）
                if (guard)
                    QTimer::singleShot(0, guard, onDone);
            });
            if (s.phase == Phase::Idle) {
                s.phase = Phase::Running;
                needStart = true;
            }
        }
    }
    if (alreadyDone) {
        QTimer::singleShot(0, receiver, onDone);
        return;
    }
    if (needStart)
        startProbe();
#endif
}

void warmUp()
{
#ifdef Q_OS_UNIX
    bool needStart = false;
    {
        std::lock_guard<std::mutex> lock(stateMutex());
        if (state().phase == Phase::Idle) {
            state().phase = Phase::Running;
            needStart = true;
        }
    }
    if (needStart)
        startProbe();
#endif
}

} // namespace TermProfile

#include "TermProfile.moc"
