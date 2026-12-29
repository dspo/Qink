#pragma once
// 自检共享夹具/工具：从 selftest.cpp 纯移动而来（static -> inline，
// C++17 inline 变量/函数保证跨编译单元单实例，s_failures 计数语义不变）。
// 各组合文件 include 本头；入口 run() 与持久化夹具仍在 selftest.cpp。
// Pi 迁 qink-plugin-shell 后，后端探针面是进程句柄（SidecarProcess：running /
// helloReply / stderrTail / setMaxLineBytes / stop）与频道（SidecarChannel：
// established / state / stateData / lastActiveAt + messageReceived / stateReceived /
// opened / openFailed / closed / exited / startFailed / pendingDropped），本头的
// 「插件探针助手」一节是各 Pi 组（P/Y/WAITFOCUS/SC/SUBSESSION/R）的共用录制器
#include <QClipboard>
#include <QCoreApplication>
#include <QDateTime>
#include <QDebug>
#include <QDesktopServices>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QImage>
#include <QJSValue>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMouseEvent>
#include <QPointer>
#include <QProcess>
#include <QQmlApplicationEngine>
#include <QQuickItem>
#include <QQuickTextDocument>
#include <QQuickWindow>
#include <QSGRendererInterface>
#include <QSet>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QTextBlock>
#include <QTextBlockFormat>
#include <QTimer>
#include <QUrl>
#include <algorithm>
#include <cerrno>
#include <functional>

#if defined(Q_OS_UNIX)
#include <signal.h>
#include <sys/types.h>
#endif

#include "plugins/shell/SidecarChannel.h"
#include "plugins/shell/SidecarProcess.h"

namespace SteerSelfTest {

inline int s_failures = 0;

inline void check(bool ok, const QString &what) {
    qDebug().noquote() << (ok ? "PASS  " : "FAIL  ") << what;
    if (!ok) s_failures++;
}

inline QQuickItem *findItem(QQuickItem *parent, const QString &name) {
    if (parent->objectName() == name) return parent;
    const auto children = parent->childItems();
    for (QQuickItem *child : children) {
        if (QQuickItem *hit = findItem(child, name)) return hit;
    }
    return nullptr;
}

inline QQuickItem *findRootItem(QQmlApplicationEngine *engine, const QString &name) {
    for (QObject *root : engine->rootObjects()) {
        if (QQuickItem *item = qobject_cast<QQuickItem *>(root); item && item->objectName() == name)
            return item;
        if (QQuickItem *item = qobject_cast<QQuickItem *>(root))
            if (QQuickItem *hit = findItem(item, name)) return hit;
    }
    return nullptr;
}

// 调 QML 函数（QVariant 传参，0~2 个参数）
inline QVariant call(QQuickItem *obj, const QString &method, const QVariant &a0 = {},
                     const QVariant &a1 = {}, int argc = 0) {
    QVariant ret;
    if (argc == 0)
        QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret));
    else if (argc == 1)
        QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret),
                                  Q_ARG(QVariant, a0));
    else
        QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret),
                                  Q_ARG(QVariant, a0), Q_ARG(QVariant, a1));
    return ret;
}

// 三个参数的版本（SUBSESSION 组用：openSubsessionSheet(captainId, runId, title)）。
// 不往 call() 上加参数：那里 argc 是第四个位置参，加参会让现有 ~百条调用把实参
// 绑到 argc 上，整批编译错
inline QVariant call3(QQuickItem *obj, const QString &method, const QVariant &a0,
                      const QVariant &a1, const QVariant &a2) {
    QVariant ret;
    QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret),
                              Q_ARG(QVariant, a0), Q_ARG(QVariant, a1), Q_ARG(QVariant, a2));
    return ret;
}

// 四个参数的版本（PIANO 组用：openPianoChildSheet(parentSheetId, conversationId, title, params)）
inline QVariant call4(QQuickItem *obj, const QString &method, const QVariant &a0,
                      const QVariant &a1, const QVariant &a2, const QVariant &a3) {
    QVariant ret;
    QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret),
                              Q_ARG(QVariant, a0), Q_ARG(QVariant, a1), Q_ARG(QVariant, a2),
                              Q_ARG(QVariant, a3));
    return ret;
}

// 调返回 JS 数组的 QML 函数：QML 数组经 Q_RETURN_ARG(QVariant) 回来时是
// QJSValue，需先 toVariant() 才转成 QVariantList（直接 toList() 为空）
inline QVariantList callList(QQuickItem *obj, const QString &method) {
    QVariant ret;
    if (!QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret)))
        return {};
    if (ret.metaType() == QMetaType::fromType<QJSValue>())
        return ret.value<QJSValue>().toVariant().toList();
    return ret.toList();
}

// 连接守卫：出作用域即断开。这里的信号连接都以长寿命的 selfTest 为上下文，
// 会活到对象销毁；lambda 按引用捕获的若是块内局部变量，块结束后再来一次
// 信号就是写已失效的栈（实测：P 组的 controlReply 记录器在 R 组的应答到达
// 时踩到，破坏栈后表现为随机的段错误）。
class ScopedConnection {
public:
    ScopedConnection() = default;
    explicit ScopedConnection(QMetaObject::Connection connection)
        : m_connection(std::move(connection)) {}
    ~ScopedConnection() { QObject::disconnect(m_connection); }

    ScopedConnection(ScopedConnection &&) = default;
    ScopedConnection &operator=(ScopedConnection &&) = default;
    ScopedConnection(const ScopedConnection &) = delete;
    ScopedConnection &operator=(const ScopedConnection &) = delete;

private:
    QMetaObject::Connection m_connection;
};

inline void pump(int ms = 60) {
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
}

// 轮询等待条件成立（子进程拉起/管道往返是异步的）
inline bool waitUntil(const std::function<bool()> &cond, int timeoutMs = 5000) {
    for (int waited = 0; waited < timeoutMs; waited += 20) {
        if (cond()) return true;
        pump(20);
    }
    return cond();
}

// 停后端并等退出，断言参与门槛：qputenv 只影响此后拉起的后端，各组冷启/
// 收尾都依赖「旧进程确实没了」——前序组留活进程时后续组会静默跑在旧进程
// 上（SC 落回 stub、内容断言整片红即此坑）；停不干净整跑挂死，故 waitUntil
// 结果不得丢弃。无条件 stop：SidecarProcess::stop 兼清「握手失败不再自动
// 重启」标记（WAITFOCUS 组靠它真实拉起）
inline void stopBackendAndWait(steer::plugin::SidecarProcess *process, const QString &what) {
    if (!process) return;
    process->stop();
    check(waitUntil([&] { return !process->running(); }, 5000), what);
}

// ---- qink-plugin-shell 探针助手（Pi 组 P/Y/WAITFOCUS/SC/SUBSESSION/R 共用）----

// 按地址找已登记的频道并等它登记：findChannel 是只读查找、不建句柄（getChannel
// 会顺手建一个，与 sheet 声明式持有的频道撞地址 1:1）。sheet 的频道在 body 创建
// 时随地址写入登记（WebAppSheet 的 SidecarChannel），早于 open 应答——旧「桥
// 登记」的语义。返回 QPointer：频道归 sheet 所有，sheet 关闭即销毁，持有期间
// 要防空
inline QPointer<steer::plugin::SidecarChannel> waitChannel(steer::plugin::SidecarProcess *process,
                                                           const QString &address,
                                                           int timeoutMs = 10000) {
    steer::plugin::SidecarChannel *channel = nullptr;
    waitUntil(
        [&] {
            channel = process ? process->findChannel(address) : nullptr;
            return channel != nullptr;
        },
        timeoutMs);
    return channel;
}

// 等频道 establish 落定（sidecar 对 channel.open 应答 ok）；openFailed 不算
inline bool waitChannelEstablished(steer::plugin::SidecarChannel *channel, int timeoutMs = 15000) {
    return waitUntil([&] { return channel && channel->established(); }, timeoutMs);
}

// 频道信号录制器：数据面 messageReceived 的行存原文并解析成 JSON（Pi 一行一个
// JSON，畸形行只存原文）；stateReceived 整条通知按序存，loading 态顺带记
// data.boot.phase（装载阶段序列）；opened / openFailed 记计数，openFailed /
// startFailed 另记最近一份原因，closed / pendingDropped 记是否发过，exited 记最近
// 一次退出码。连接以 context（长寿命的 selfTest）为上下文，析构即全部断开——
// lambda 捕的是本对象的成员，出作用域后再来一次信号就踩栈（ScopedConnection 注释
// 同款坑）。只能放栈上，不可拷贝
class ChannelRecorder {
public:
    ChannelRecorder(steer::plugin::SidecarChannel *channel, QObject *context) {
        using steer::plugin::SidecarChannel;
        if (!channel) return;
        m_connections << QObject::connect(
            channel, &SidecarChannel::messageReceived, context, [this](const QString &text) {
                m_lines.append(text);
                const QJsonObject o = QJsonDocument::fromJson(text.toUtf8()).object();
                if (!o.isEmpty()) m_papers.append(o);
            });
        m_connections << QObject::connect(
            channel, &SidecarChannel::stateReceived, context, [this](const QVariantMap &msg) {
                m_states.append(QJsonObject::fromVariantMap(msg));
                if (msg.value("state").toString() == QLatin1String("loading")) {
                    m_bootPhases.append(
                        msg.value("data").toMap().value("boot").toMap().value("phase").toString());
                }
            });
        m_connections << QObject::connect(channel, &SidecarChannel::opened, context,
                                          [this] { m_opened++; });
        m_connections << QObject::connect(channel, &SidecarChannel::openFailed, context,
                                          [this](const QString &reason) {
                                              m_openFailed++;
                                              m_openFailReason = reason;
                                          });
        m_connections << QObject::connect(channel, &SidecarChannel::closed, context,
                                          [this] { m_closed = true; });
        m_connections << QObject::connect(channel, &SidecarChannel::exited, context,
                                          [this](int code) {
                                              m_exitCode = code;
                                              m_exited++;
                                          });
        m_connections << QObject::connect(
            channel, &SidecarChannel::startFailed, context,
            [this](const QString &reason) { m_startFailedReason = reason; });
        m_connections << QObject::connect(channel, &SidecarChannel::pendingDropped, context,
                                          [this] { m_pendingDropped = true; });
    }
    ~ChannelRecorder() {
        for (const QMetaObject::Connection &c : std::as_const(m_connections))
            QObject::disconnect(c);
    }
    ChannelRecorder(const ChannelRecorder &) = delete;
    ChannelRecorder &operator=(const ChannelRecorder &) = delete;

    const QStringList &lines() const { return m_lines; }
    // 数据面信纸（应答与事件都在里面，按到达序）
    const QList<QJsonObject> &papers() const { return m_papers; }
    // channel.state 的 loading 态里 data.boot.phase 的序列
    const QStringList &bootPhases() const { return m_bootPhases; }
    // 整条 channel.state 通知（诊断用）
    const QList<QJsonObject> &states() const { return m_states; }
    int opened() const { return m_opened; }
    int openFailed() const { return m_openFailed; }
    QString openFailReason() const { return m_openFailReason; }
    bool closed() const { return m_closed; }
    // -1 是启动失败/握手失败的约定值，不能当初值：未发过 exited 为 -999
    int exitCode() const { return m_exitCode; }
    // exited 发过几次（进程反复退出时区分「一次崩溃」与「页面重连后再崩」）
    int exitedCount() const { return m_exited; }
    QString startFailedReason() const { return m_startFailedReason; }
    bool pendingDropped() const { return m_pendingDropped; }

    // 自第 from 份信纸起是否有满足 match 的（from 取调用前的 papers().size()
    // 即「只要新到的」）
    bool hasPaper(const std::function<bool(const QJsonObject &)> &match, int from = 0) const {
        for (int i = (std::max)(from, 0); i < m_papers.size(); i++) {
            if (match(m_papers.at(i))) return true;
        }
        return false;
    }
    bool waitPaper(const std::function<bool(const QJsonObject &)> &match, int from = 0,
                   int timeoutMs = 8000) const {
        return waitUntil([&] { return hasPaper(match, from); }, timeoutMs);
    }

private:
    QList<QMetaObject::Connection> m_connections;
    QStringList m_lines;
    QList<QJsonObject> m_papers;
    QList<QJsonObject> m_states;
    QStringList m_bootPhases;
    int m_opened = 0;
    int m_openFailed = 0;
    QString m_openFailReason;
    bool m_closed = false;
    int m_exitCode = -999;
    int m_exited = 0;
    QString m_startFailedReason;
    bool m_pendingDropped = false;
};

// ---- 合成鼠标（直达 QQuickWindow 投递，走标准 item 交付）----
inline void mousePress(QQuickWindow *win, const QPointF &p) {
    QMouseEvent ev(QEvent::MouseButtonPress, p, p, win->mapToGlobal(p), Qt::LeftButton,
                   Qt::LeftButton, Qt::NoModifier);
    QGuiApplication::sendEvent(win, &ev);
}
inline void mouseMove(QQuickWindow *win, const QPointF &p) {
    QMouseEvent ev(QEvent::MouseMove, p, p, win->mapToGlobal(p), Qt::NoButton, Qt::LeftButton,
                   Qt::NoModifier);
    QGuiApplication::sendEvent(win, &ev);
}
inline void mouseRelease(QQuickWindow *win, const QPointF &p) {
    QMouseEvent ev(QEvent::MouseButtonRelease, p, p, win->mapToGlobal(p), Qt::LeftButton,
                   Qt::NoButton, Qt::NoModifier);
    QGuiApplication::sendEvent(win, &ev);
}

// 页签 i 的中心（画布坐标）：常量取 ui.tsx switcher（Theme sw*）
inline QPointF tabCenter(QQuickItem *canvas, qreal canvasW, int i, int n) {
    const qreal tw = call(canvas, "tabWidthFor", canvasW - 3, n, 2).toReal();
    const qreal x = 7 + i * (tw + 2) + tw / 2;  // 起点 = swMargin 3 + swContentInset 4
    return QPointF(x, 19);                      // 页签条中线（swLift 2 + inset 4 + pill 13）
}

// 枚举窗口里的真实页签委托（objectName "tab"），返回第 index 个的场景坐标中心。
// 走视觉树：Repeater 委托的 QObject 父链不在 contentItem 之下，findChildren 不可靠。
inline void collectItems(QQuickItem *parent, const QString &name, QList<QQuickItem *> &out) {
    const auto children = parent->childItems();
    for (QQuickItem *child : children) {
        if (child->objectName() == name) out.append(child);
        collectItems(child, name, out);
    }
}

inline void collectTabs(QQuickItem *parent, QList<QQuickItem *> &out) {
    collectItems(parent, QLatin1String("tab"), out);
}

inline QPointF realTabCenter(QQuickWindow *window, int index) {
    QList<QQuickItem *> tabs;
    collectTabs(window->contentItem(), tabs);
    QQuickItem *target = nullptr;
    for (QQuickItem *item : tabs) {
        if (item->property("index").toInt() == index) {
            target = item;
            break;
        }
    }
    if (!target) {
        qWarning() << "selftest: 找不到页签委托 index=" << index << " 共" << tabs.size() << "个";
        return QPointF();
    }
    const QRectF r = target->boundingRect();
    return target->mapToScene(r.center());
}

// 等页签委托数量与几何都就位并停稳：Repeater 重建是异步落地的，x 绑定还带
// Behavior on x 补间（Theme.motionFast = 120ms）——画布宽度/槽位晚一拍落地
// 时页签会从旧槽滑向新槽；只看 x>0 会在补间中途返回，realTabCenter 取到半路
// 的中心、合成拖拽落点偏出插入槽（issues-1209 issue_5 的偶发失败）。故要求
// 完整几何（x/y/w/h）按真实耗时连续 settleMs（> motionFast）不再变化才返回。
inline bool waitTabsSettled(QQuickWindow *window, int expectedCount, int timeoutMs = 2000) {
    QList<qreal> lastGeom;
    QElapsedTimer stable;
    QElapsedTimer total;
    total.start();
    constexpr int sampleMs = 10;
    constexpr int settleMs = 150;  // 盖过 Theme.motionFast（120ms）补间
    while (total.elapsed() < timeoutMs) {
        QList<QQuickItem *> tabs;
        collectTabs(window->contentItem(), tabs);
        bool positioned = tabs.size() == expectedCount;
        QList<qreal> geom;
        for (QQuickItem *item : tabs) {
            if (item->property("index").toInt() < 0 || item->x() <= 0 || item->width() <= 0)
                positioned = false;
            geom << item->x() << item->y() << item->width() << item->height();
        }
        if (positioned && geom == lastGeom) {
            if (stable.elapsed() >= settleMs) return true;
        } else {
            stable.restart();
        }
        lastGeom = geom;
        pump(sampleMs);
    }
    qWarning() << "selftest: 页签几何超时未就位";
    return false;
}

// ShellStore.layout 本身就是根节点（{type:"tabs"|"split", ...}），
// {zoom, root} 包裹只存在于 layouts[cid] 快照
inline QJsonObject layout(QQuickItem *selfTest) {
    return QJsonDocument::fromJson(call(selfTest, "layoutJson").toString().toUtf8()).object();
}

// ---- TERMINAL_SHEET 组辅助 ----

// 递归找 objectName：QObject 孩子链（Menu/条目等 Popup 系的归属）与
// childItems 视觉树（Repeater 委托只有视觉父子、QObject 父为空）都走——
// 两棵树都覆盖才不漏。条目内联声明，菜单未打开时也已构造
inline QObject *findNamedObject(QObject *root, const QString &name) {
    if (root->objectName() == name) return root;
    const auto children = root->children();
    for (QObject *child : children) {
        if (QObject *hit = findNamedObject(child, name)) return hit;
    }
    if (QQuickItem *item = qobject_cast<QQuickItem *>(root)) {
        const auto items = item->childItems();
        for (QQuickItem *child : items) {
            if (QObject *hit = findNamedObject(child, name)) return hit;
        }
    }
    return nullptr;
}

// 在常驻 body 层按 objectName + handle.sheetId 精确定位某 sheet 的 body
// （W 组同款：常驻层可能有前序容器的同名 body，找到第一个不算数）
inline QQuickItem *findSheetBody(QQuickWindow *window, const QString &name,
                                 const QString &sheetId) {
    QQuickItem *found = nullptr;
    std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
        if (found) return;
        if (item->objectName() == name) {
            const QObject *h = item->property("handle").value<QObject *>();
            if (h && h->property("sheetId").toString() == sheetId) found = item;
        }
        for (QQuickItem *child : item->childItems()) collect(child);
    };
    collect(window->contentItem());
    return found;
}

// 子进程已退出（收尸完成）：close/archive 的「无残留进程」断言。Windows 不做
// 存活断言（句柄语义不同，pty_test 覆盖），恒真放行
inline bool processGone(qint64 pid) {
#if defined(Q_OS_UNIX)
    if (pid <= 0) return true;
    return ::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH;
#else
    Q_UNUSED(pid)
    return true;
#endif
}

// 子进程仍存活：「不驱逐」的存活断言（processGone 的反向）。只在 Unix 定义——
// Windows 不做存活断言（句柄语义不同，pty_test 覆盖），调用点以 Q_OS_UNIX
// 门控跳过该条 check，不能复用恒真的 processGone 取反
#if defined(Q_OS_UNIX)
inline bool processAlive(qint64 pid) { return pid > 0 && ::kill(static_cast<pid_t>(pid), 0) == 0; }
#endif

// T 组（可选）：模拟「开着对话页退出应用」。自检平时不进 app.exec()，
// aboutToQuit 不会触发；这里进事件循环并立刻退出。随后 run() 带着开着的会话页
// 返回，main 销毁引擎——进程句柄是插件单例（归引擎）的子对象，随单例析构即
// stop，子进程在引擎销毁时收尸（aboutToQuit 不再直调后端关停）。本函数返回时
// 引擎还活着、进程还在跑，断言挂到引擎的 destroyed 上（那时单例已析构）再查
// 子进程是否已收尸；它出现在 run() 返回之后，不计入返回码。引擎销毁阶段若
// 崩溃，进程以信号退出（如 139），所以本用例除 PASS/FAIL 行外还要求进程退出码为 0
inline void quitWithSheetOpen(QQuickItem *selfTest, steer::plugin::SidecarProcess *process) {
    check(process && process->running(), "QUIT 夹具：会话页开着、后端在跑");
    const qint64 pid = process ? process->pid() : 0;
    QObject::connect(qmlEngine(selfTest), &QObject::destroyed, QCoreApplication::instance(), [pid] {
        check(pid > 0 && processGone(pid), "QUIT：引擎销毁关停了后端，没有留下子进程");
    });
    QTimer::singleShot(0, QCoreApplication::instance(), &QCoreApplication::quit);
    QCoreApplication::exec();
    qDebug().noquote() << "      （会话页保持打开；关停断言在引擎销毁时打印，"
                          "引擎销毁阶段的崩溃体现在进程退出码上）";
}

inline QJsonObject layoutBefore(const QString &json) {
    return QJsonDocument::fromJson(json.toUtf8()).object();
}

// 在布局树里找 nid 组的第 idx 个 sheet
inline QString sheetIdIn(const QJsonObject &node, const QString &nid, int idx) {
    if (node["nid"].toString() == nid) {
        const QJsonArray s = node["sheets"].toArray();
        return (idx >= 0 && idx < s.size()) ? s.at(idx).toString() : QString();
    }
    const QJsonArray kids = node["children"].toArray();
    for (const auto &k : kids) {
        const QString r = sheetIdIn(k.toObject(), nid, idx);
        if (!r.isEmpty()) return r;
    }
    return QString();
}

// 指定源组的直调拖拽（跨多层树场景）
inline void dragFromTo(QQuickItem *canvas, QQuickItem *selfTest, const QString &fromNid,
                       int fromIdx, qreal tx, qreal ty) {
    QVariantMap drag{
        {"sheetId", sheetIdIn(layout(selfTest), fromNid, fromIdx)},
        {"fromNid", fromNid},
        {"fromIdx", fromIdx},
    };
    canvas->setProperty("drag", drag);
    canvas->setProperty("dropSpec", call(canvas, "computeDrop", tx, ty, 2));
    call(canvas, "performDrop");
    call(canvas, "clearDrag");
}

// —— 拖拽管线：直调（不经鼠标）——
inline void dragTo(QQuickItem *canvas, QQuickItem *selfTest, int fromIdx, const QPointF &toCanvas) {
    const QString nid = call(selfTest, "activeNid").toString();
    QVariantMap drag{
        {"sheetId", layout(selfTest)["sheets"].toArray().at(fromIdx).toString()},
        {"fromNid", nid},
        {"fromIdx", fromIdx},
    };
    canvas->setProperty("drag", drag);
    canvas->setProperty("dropSpec", call(canvas, "computeDrop", toCanvas.x(), toCanvas.y(), 2));
    call(canvas, "performDrop");
    call(canvas, "clearDrag");  // 复位走产品路径（空 QVariant 会变成 undefined，绕过 null 守卫）
}

// ---- 组合入口（定义见各 selftest_*.cpp，run() 调度）----
int runPlaceholder(QQuickItem *selfTest);
int runRestore(QQuickWindow *window, QQuickItem *selfTest);
int runTerminate(QQuickItem *selfTest);
int runCodespace(QQuickWindow *window, QQuickItem *selfTest);
int runTerminalSheet(QQuickWindow *window, QQuickItem *selfTest);
int runSubsession(QQuickWindow *window, QQuickItem *selfTest);
void runShellGroups(QQuickWindow *window, QQuickItem *selfTest, QQuickItem *canvas);
int runPiGroups(QQuickWindow *window, QQuickItem *selfTest);

}  // namespace SteerSelfTest
