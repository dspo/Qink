// STEER_SELFTEST=1 的自检驱动：合成鼠标事件跑真实 MouseArea 拖拽管线，
// 并直调 CanvasView 的落点/落子函数覆盖纯逻辑分支。只断言内存模型。
// P 组经真实管道驱动 Pi 会话桥（宿主 ↔ 测试桩 stub-pi-harness.mjs），并冒烟
// 真实前端产物的装载（视图地址、#root 挂载、JS 控制台无错误），另含登录
// shell 环境注入（ZDOTDIR 夹具）、握手版本校验与启动失败作废通知的用例。
// R 组（STEER_SELFTEST_REAL_HARNESS=1）改接真实后端做端到端；
// T 组（STEER_SELFTEST_QUIT_OPEN=1）验证开着会话页正常退出，判据含进程退出码。
// X 组（STEER_SELFTEST_RESTORE=1）：持久化重启环——夹具在引擎装载前播入
// 隔离的状态根，断言 v1 布局按 restore 策略还原、关闭/归档立即持久化。
#include "selftest.h"
#include "CodespaceBridge.h"

#include <QGuiApplication>
#include <QClipboard>
#include <QDesktopServices>
#include <QCoreApplication>
#include <QDir>
#include <QTemporaryDir>
#include <QProcess>
#include <QImage>
#include <QFile>
#include <QFileInfo>
#include <QQmlApplicationEngine>
#include <QQuickItem>
#include <QQuickWindow>
#include <QSGRendererInterface>
#include <QStandardPaths>
#include <QMouseEvent>
#include <QPointer>
#include <QSet>
#include <QEventLoop>
#include <QTimer>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonArray>
#include <QJSValue>
#include <QDebug>
#include <QDateTime>

#include <algorithm>
#include <cerrno>
#include <functional>

#if defined(Q_OS_UNIX)
#include <signal.h>
#include <sys/types.h>
#endif

#include "PiSessionBridge.h"
#include "PiSessionLink.h"
#include "ShellBridge.h"

namespace SteerSelfTest {

// session-input 双轨注入/读值（CM6 迁移后是 contenteditable div，textarea 原型
// setter 对其 call 会 Illegal invocation）：textarea 走旧 setter + input 事件；
// contenteditable 走 Selection 全选/落尾 + execCommand insertText（CM6 的
// beforeinput 道接收）。读值 contenteditable 取 .cm-line 文本拼接（placeholder
// 装饰节点不算草稿）。定义幂等，随每次注入自带。
static const char *kComposerHelpersJs = R"JS(
window.__steerType = (el, text, append) => {
  if (!el) return 'missing';
  if (el.isContentEditable) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    if (append) range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
    document.execCommand('insertText', false, text);
    return 'ok';
  }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true })); el.focus(); return 'ok';
};
window.__steerVal = (el) => {
  if (!el) return '';
  if (el.isContentEditable) {
    const tile = el.cmTile;
    if (tile && tile.root && tile.root.view) return tile.root.view.state.doc.toString();
    return Array.from(el.querySelectorAll('.cm-line')).map((n) => {
      const c = n.cloneNode(true);
      c.querySelectorAll('.cm-placeholder').forEach((p) => p.remove());
      return c.textContent;
    }).join('\n');
  }
  return el.value;
};
)JS";

static int s_failures = 0;

static void check(bool ok, const QString &what)
{
    qDebug().noquote() << (ok ? "PASS  " : "FAIL  ") << what;
    if (!ok)
        s_failures++;
}

// V6 组夹具：拦截 QDesktopServices 的系统拉起（setUrlHandler 要求收 QUrl
// 参数的槽，lambda 不可），白名单断言只看 openExternal 返回值与 handler 是否
// 收到 URL，不弹外部应用。类内 Q_OBJECT 由 AUTOMOC 经文末 selftest.moc 处理
class UrlHandlerProbe : public QObject {
    Q_OBJECT
public:
    QStringList received;
public slots:
    void handle(const QUrl &url) { received.append(url.toString()); }
};

static QQuickItem *findItem(QQuickItem *parent, const QString &name)
{
    if (parent->objectName() == name)
        return parent;
    const auto children = parent->childItems();
    for (QQuickItem *child : children) {
        if (QQuickItem *hit = findItem(child, name))
            return hit;
    }
    return nullptr;
}

static QQuickItem *findRootItem(QQmlApplicationEngine *engine, const QString &name)
{
    for (QObject *root : engine->rootObjects()) {
        if (QQuickItem *item = qobject_cast<QQuickItem *>(root); item && item->objectName() == name)
            return item;
        if (QQuickItem *item = qobject_cast<QQuickItem *>(root))
            if (QQuickItem *hit = findItem(item, name))
                return hit;
    }
    return nullptr;
}

// 调 QML 函数（QVariant 传参，0~2 个参数）
static QVariant call(QQuickItem *obj, const QString &method,
                     const QVariant &a0 = {},
                     const QVariant &a1 = {},
                     int argc = 0)
{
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
static QVariant call3(QQuickItem *obj, const QString &method,
                      const QVariant &a0, const QVariant &a1, const QVariant &a2)
{
    QVariant ret;
    QMetaObject::invokeMethod(obj, method.toUtf8().constData(), Q_RETURN_ARG(QVariant, ret),
                              Q_ARG(QVariant, a0), Q_ARG(QVariant, a1), Q_ARG(QVariant, a2));
    return ret;
}

// 调返回 JS 数组的 QML 函数：QML 数组经 Q_RETURN_ARG(QVariant) 回来时是
// QJSValue，需先 toVariant() 才转成 QVariantList（直接 toList() 为空）
static QVariantList callList(QQuickItem *obj, const QString &method)
{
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
class ScopedConnection
{
public:
    ScopedConnection() = default;
    explicit ScopedConnection(QMetaObject::Connection connection)
        : m_connection(std::move(connection))
    {
    }
    ~ScopedConnection() { QObject::disconnect(m_connection); }

    ScopedConnection(ScopedConnection &&) = default;
    ScopedConnection &operator=(ScopedConnection &&) = default;
    ScopedConnection(const ScopedConnection &) = delete;
    ScopedConnection &operator=(const ScopedConnection &) = delete;

private:
    QMetaObject::Connection m_connection;
};

// T 组（可选）：模拟「开着对话页退出应用」。自检平时不进 app.exec()，
// aboutToQuit 不会触发；这里进事件循环并立刻退出，让 aboutToQuit →
// PiSessionLink::shutdown 真正跑一遍。随后 run() 带着开着的会话页返回，main
// 销毁引擎——这一段若崩溃，进程以信号退出（如 139），所以本用例除下面的
// PASS/FAIL 外还要求进程退出码为 0。
static void quitWithSheetOpen(PiSessionLink *link)
{
    QTimer::singleShot(0, QCoreApplication::instance(), &QCoreApplication::quit);
    QCoreApplication::exec();
    check(!link->running(), "QUIT：aboutToQuit 关停了后端，没有留下子进程");
    qDebug().noquote() << "      （会话页保持打开，引擎销毁阶段的崩溃体现在进程退出码上）";
}

static void pump(int ms = 60)
{
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
}

// 轮询等待条件成立（子进程拉起/管道往返是异步的）
static bool waitUntil(const std::function<bool()> &cond, int timeoutMs = 5000)
{
    for (int waited = 0; waited < timeoutMs; waited += 20) {
        if (cond())
            return true;
        pump(20);
    }
    return cond();
}

// 停后端并等退出，断言参与门槛：qputenv 只影响此后拉起的后端，各组冷启/
// 收尾都依赖「旧进程确实没了」——前序组留活 link 时后续组会静默跑在旧进程
// 上（SC 落回 stub、内容断言整片红即此坑）；停不干净整跑挂死，故 waitUntil
// 结果不得丢弃。无条件 stop：stopBackend 兼清「握手失败不再自动重启」标记
// （WAITFOCUS 组靠它真实拉起）
static void stopBackendAndWait(PiSessionLink *link, const QString &what)
{
    if (!link)
        return;
    link->stopBackend();
    check(waitUntil([&] { return !link->running(); }, 5000), what);
}

// ---- 合成鼠标（直达 QQuickWindow 投递，走标准 item 交付）----
static void mousePress(QQuickWindow *win, const QPointF &p)
{
    QMouseEvent ev(QEvent::MouseButtonPress, p, p, win->mapToGlobal(p),
                   Qt::LeftButton, Qt::LeftButton, Qt::NoModifier);
    QGuiApplication::sendEvent(win, &ev);
}
static void mouseMove(QQuickWindow *win, const QPointF &p)
{
    QMouseEvent ev(QEvent::MouseMove, p, p, win->mapToGlobal(p),
                   Qt::NoButton, Qt::LeftButton, Qt::NoModifier);
    QGuiApplication::sendEvent(win, &ev);
}
static void mouseRelease(QQuickWindow *win, const QPointF &p)
{
    QMouseEvent ev(QEvent::MouseButtonRelease, p, p, win->mapToGlobal(p),
                   Qt::LeftButton, Qt::NoButton, Qt::NoModifier);
    QGuiApplication::sendEvent(win, &ev);
}

// 页签 i 的中心（画布坐标）：常量取 ui.tsx switcher（Theme sw*）
static QPointF tabCenter(QQuickItem *canvas, qreal canvasW, int i, int n)
{
    const qreal tw = call(canvas, "tabWidthFor", canvasW - 3, n, 2).toReal();
    const qreal x = 7 + i * (tw + 2) + tw / 2;   // 起点 = swMargin 3 + swContentInset 4
    return QPointF(x, 19);                        // 页签条中线（swLift 2 + inset 4 + pill 13）
}

// 枚举窗口里的真实页签委托（objectName "tab"），返回第 index 个的场景坐标中心。
// 走视觉树：Repeater 委托的 QObject 父链不在 contentItem 之下，findChildren 不可靠。
static void collectItems(QQuickItem *parent, const QString &name, QList<QQuickItem *> &out)
{
    const auto children = parent->childItems();
    for (QQuickItem *child : children) {
        if (child->objectName() == name)
            out.append(child);
        collectItems(child, name, out);
    }
}

static void collectTabs(QQuickItem *parent, QList<QQuickItem *> &out)
{
    collectItems(parent, QLatin1String("tab"), out);
}

static QPointF realTabCenter(QQuickWindow *window, int index)
{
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
        qWarning() << "selftest: 找不到页签委托 index=" << index
                   << " 共" << tabs.size() << "个";
        return QPointF();
    }
    const QRectF r = target->boundingRect();
    return target->mapToScene(r.center());
}

// 等页签委托数量与几何都就位（Repeater 重建 + 绑定 polish 是异步落地的）
static bool waitTabsSettled(QQuickWindow *window, int expectedCount, int timeoutMs = 2000)
{
    for (int waited = 0; waited < timeoutMs; waited += 10) {
        QList<QQuickItem *> tabs;
        collectTabs(window->contentItem(), tabs);
        bool positioned = tabs.size() == expectedCount;
        for (QQuickItem *item : tabs) {
            if (item->property("index").toInt() < 0 || item->x() <= 0)
                positioned = false;
        }
        if (positioned)
            return true;
        pump(10);
    }
    qWarning() << "selftest: 页签几何超时未就位";
    return false;
}

// ShellStore.layout 本身就是根节点（{type:"tabs"|"split", ...}），
// {zoom, root} 包裹只存在于 layouts[cid] 快照
static QJsonObject layout(QQuickItem *selfTest)
{
    return QJsonDocument::fromJson(call(selfTest, "layoutJson").toString().toUtf8()).object();
}

// ---- TERMINAL_SHEET 组辅助 ----

// 递归找 objectName：QObject 孩子链（Menu/条目等 Popup 系的归属）与
// childItems 视觉树（Repeater 委托只有视觉父子、QObject 父为空）都走——
// 两棵树都覆盖才不漏。条目内联声明，菜单未打开时也已构造
static QObject *findNamedObject(QObject *root, const QString &name)
{
    if (root->objectName() == name)
        return root;
    const auto children = root->children();
    for (QObject *child : children) {
        if (QObject *hit = findNamedObject(child, name))
            return hit;
    }
    if (QQuickItem *item = qobject_cast<QQuickItem *>(root)) {
        const auto items = item->childItems();
        for (QQuickItem *child : items) {
            if (QObject *hit = findNamedObject(child, name))
                return hit;
        }
    }
    return nullptr;
}

// 在常驻 body 层按 objectName + handle.sheetId 精确定位某 sheet 的 body
// （W 组同款：常驻层可能有前序容器的同名 body，找到第一个不算数）
static QQuickItem *findSheetBody(QQuickWindow *window, const QString &name,
                                 const QString &sheetId)
{
    QQuickItem *found = nullptr;
    std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
        if (found)
            return;
        if (item->objectName() == name) {
            const QObject *h = item->property("handle").value<QObject *>();
            if (h && h->property("sheetId").toString() == sheetId)
                found = item;
        }
        for (QQuickItem *child : item->childItems())
            collect(child);
    };
    collect(window->contentItem());
    return found;
}

// 子进程已退出（收尸完成）：close/archive 的「无残留进程」断言。Windows 不做
// 存活断言（句柄语义不同，pty_test 覆盖），恒真放行
static bool processGone(qint64 pid)
{
#if defined(Q_OS_UNIX)
    if (pid <= 0)
        return true;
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
static bool processAlive(qint64 pid)
{
    return pid > 0 && ::kill(static_cast<pid_t>(pid), 0) == 0;
}
#endif

static QJsonObject layoutBefore(const QString &json)
{
    return QJsonDocument::fromJson(json.toUtf8()).object();
}

// 在布局树里找 nid 组的第 idx 个 sheet
static QString sheetIdIn(const QJsonObject &node, const QString &nid, int idx)
{
    if (node["nid"].toString() == nid) {
        const QJsonArray s = node["sheets"].toArray();
        return (idx >= 0 && idx < s.size()) ? s.at(idx).toString() : QString();
    }
    const QJsonArray kids = node["children"].toArray();
    for (const auto &k : kids) {
        const QString r = sheetIdIn(k.toObject(), nid, idx);
        if (!r.isEmpty())
            return r;
    }
    return QString();
}

// 指定源组的直调拖拽（跨多层树场景）
static void dragFromTo(QQuickItem *canvas, QQuickItem *selfTest,
                       const QString &fromNid, int fromIdx, qreal tx, qreal ty)
{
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
static void dragTo(QQuickItem *canvas, QQuickItem *selfTest,
                   int fromIdx, const QPointF &toCanvas)
{
    const QString nid = call(selfTest, "activeNid").toString();
    QVariantMap drag{
        {"sheetId", layout(selfTest)["sheets"].toArray().at(fromIdx).toString()},
        {"fromNid", nid},
        {"fromIdx", fromIdx},
    };
    canvas->setProperty("drag", drag);
    canvas->setProperty("dropSpec", call(canvas, "computeDrop", toCanvas.x(), toCanvas.y(), 2));
    call(canvas, "performDrop");
    call(canvas, "clearDrag");   // 复位走产品路径（空 QVariant 会变成 undefined，绕过 null 守卫）
}

// ---- 持久化重启环夹具（STEER_SELFTEST_RESTORE=1，main.cpp 在引擎装载前调用）----
// 向 STEER_STATE_ROOT 播一套 v1 状态：一个容器，分屏两组，每组一个页签——
//   左组 session（auto）：装载即后台重建 body；
//   右组 web（manual）：恢复为占位（RestoreGateSheet），titleCache 落页签，
//   描述符带 params.url 供「重新打开」后验证种子。
// id/nid 全部写实。Workspaces 在构造函数里读盘，夹具必须先于引擎装载落盘。
void seedRestoreFixture()
{
    const QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        qWarning() << "selftest: RESTORE 夹具需要 STEER_STATE_ROOT";
        return;
    }
    QDir().mkpath(root + QStringLiteral("/layouts"));

    const QString sessionId = QStringLiteral("session:01234567-89ab-cdef-0123-456789abcdef");
    const QString webId = QStringLiteral("web:c-fixture-1-1");
    const QString cid = QStringLiteral("c-fixture-1");
    const QString web2Id = QStringLiteral("web:c-fixture-2-1");
    const QString cid2 = QStringLiteral("c-fixture-2");

    const QJsonObject registry{
        {"containers", QJsonArray{
            QJsonObject{
                {"id", cid},
                {"cwd", QStringLiteral("/tmp/steer-fixture")},
                {"createdAt", 1700000000000.0},
                {"updatedAt", 1700000000000.0},
                {"archived", false},
            },
            // 本轮从未打开的容器：归档它时 persistContainer 必须拒绝投影，
            // 磁盘布局原样保留（N1 回归——曾把真实布局抹成空画布）
            QJsonObject{
                {"id", cid2},
                {"cwd", QStringLiteral("/tmp/steer-fixture-2")},
                {"createdAt", 1700000000000.0},
                {"updatedAt", 1700000000000.0},
                {"archived", false},
            },
        }},
        {"activeContainerId", cid},
    };
    const QJsonObject projects{
        {"v", 1},
        // 项目读侧投影夹具（PR multi-root）：旧单根形状（只有 path 字段，Zu
        // 同源）兼容投影成单根 primary；多根形状 path 投影主根
        {"projects", QJsonArray{
            QJsonObject{
                {"id", QStringLiteral("p-legacy-1")},
                {"name", QStringLiteral("旧单根项目")},
                {"path", QStringLiteral("/tmp/steer-fixture")},
                {"position", 0},
            },
            QJsonObject{
                {"id", QStringLiteral("p-roots-1")},
                {"name", QStringLiteral("多根项目")},
                {"roots", QJsonArray{
                    QJsonObject{{"path", QStringLiteral("/tmp/steer-fixture")},
                                {"primary", false}},
                    QJsonObject{{"path", QStringLiteral("/tmp/steer-fixture-2")},
                                {"primary", true}},
                }},
                {"position", 1},
            },
        }},
        {"membership", QJsonObject{}},
    };
    const QJsonObject fixtureLayout{
        {"v", 1},
        {"root", QJsonObject{
            {"type", QStringLiteral("split")},
            {"nid", QStringLiteral("n1")},
            {"axis", QStringLiteral("h")},
            {"sizes", QJsonArray{0.5, 0.5}},
            {"children", QJsonArray{
                QJsonObject{{"type", QStringLiteral("tabs")},
                            {"nid", QStringLiteral("n2")},
                            {"sheets", QJsonArray{sessionId}}},
                QJsonObject{{"type", QStringLiteral("tabs")},
                            {"nid", QStringLiteral("n3")},
                            {"sheets", QJsonArray{webId}}},
            }},
        }},
        {"active", QJsonObject{{"n2", 0}, {"n3", 0}}},
        {"zoom", QStringLiteral("")},
        {"sheets", QJsonObject{
            {sessionId, QJsonObject{
                {"kind", QStringLiteral("session")},
                {"restore", QStringLiteral("auto")},
                {"titleCache", QStringLiteral("夹具会话")},
                {"params", QJsonObject{}},
            }},
            {webId, QJsonObject{
                {"kind", QStringLiteral("web")},
                {"restore", QStringLiteral("manual")},
                {"titleCache", QStringLiteral("夹具网页标题")},
                {"params", QJsonObject{
                    {"url", QStringLiteral("qrc:///steer/selftest-title/index.html")}}},
            }},
        }},
    };

    const auto write = [&root](const QString &name, const QJsonObject &obj) {
        QFile file(root + QLatin1Char('/') + name);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            qWarning() << "selftest: RESTORE 夹具写不进" << name;
            return;
        }
        file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    };
    write(QStringLiteral("registry.json"), registry);
    write(QStringLiteral("projects.json"), projects);
    write(QStringLiteral("layouts/c-fixture-1.json"), fixtureLayout);
    write(QStringLiteral("layouts/c-fixture-2.json"), QJsonObject{
        {"v", 1},
        {"root", QJsonObject{
            {"type", QStringLiteral("tabs")},
            {"nid", QStringLiteral("n1")},
            {"sheets", QJsonArray{web2Id}},
        }},
        {"active", QJsonObject{{"n1", 0}}},
        {"zoom", QStringLiteral("")},
        {"sheets", QJsonObject{
            {web2Id, QJsonObject{
                {"kind", QStringLiteral("web")},
                {"restore", QStringLiteral("manual")},
                {"titleCache", QStringLiteral("未打开容器的页签")},
                {"params", QJsonObject{
                    {"url", QStringLiteral("qrc:///steer/selftest-title/index.html")}}},
            }},
        }},
    });
}

// ---- 占位回归夹具（STEER_SELFTEST_PLACEHOLDER=1）：两容器（A 活动单会话、
// B 双会话分屏）。切容器中途的派生 updateCounts 曾把「已搁置但仍挂 active 名」
// 的容器按活树读，误回收其句柄——本夹具钉死该中间态不再伤句柄
void seedPlaceholderFixture()
{
    const QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        qWarning() << "selftest: PH 夹具需要 STEER_STATE_ROOT";
        return;
    }
    QDir().mkpath(root + QStringLiteral("/layouts"));
    const QString cidA = QStringLiteral("c-ph-a");
    const QString cidB = QStringLiteral("c-ph-b");
    const QString sa = QStringLiteral("session:aaaaaaaa-0000-0000-0000-000000000001");
    const QString sb1 = QStringLiteral("session:bbbbbbbb-0000-0000-0000-000000000001");
    const QString sb2 = QStringLiteral("session:bbbbbbbb-0000-0000-0000-000000000002");
    const auto desc = [](const QString &title) {
        return QJsonObject{
            {"kind", QStringLiteral("session")},
            {"restore", QStringLiteral("auto")},
            {"titleCache", title},
            {"params", QJsonObject{}},
        };
    };
    const QJsonObject registry{
        {"containers", QJsonArray{
            QJsonObject{{"id", cidA}, {"cwd", QStringLiteral("/tmp/steer-ph")},
                        {"createdAt", 1700000000000.0}, {"updatedAt", 1700000000000.0},
                        {"archived", false}},
            QJsonObject{{"id", cidB}, {"cwd", QStringLiteral("/tmp/steer-ph")},
                        {"createdAt", 1700000000001.0}, {"updatedAt", 1700000000001.0},
                        {"archived", false}},
        }},
        {"activeContainerId", cidA},
    };
    const QJsonObject projects{{"v", 1}, {"projects", QJsonArray{}}, {"membership", QJsonObject{}}};
    const QJsonObject layoutA{
        {"v", 1},
        {"root", QJsonObject{{"type", QStringLiteral("tabs")}, {"nid", QStringLiteral("n1")},
                             {"sheets", QJsonArray{sa}}}},
        {"active", QJsonObject{{"n1", 0}}}, {"zoom", QStringLiteral("")},
        {"sheets", QJsonObject{{sa, desc(QStringLiteral("PH 会话 A"))}}},
    };
    const QJsonObject layoutB{
        {"v", 1},
        {"root", QJsonObject{
            {"type", QStringLiteral("split")}, {"nid", QStringLiteral("n3")},
            {"axis", QStringLiteral("h")}, {"sizes", QJsonArray{0.5, 0.5}},
            {"children", QJsonArray{
                QJsonObject{{"type", QStringLiteral("tabs")}, {"nid", QStringLiteral("n1")},
                            {"sheets", QJsonArray{sb1}}},
                QJsonObject{{"type", QStringLiteral("tabs")}, {"nid", QStringLiteral("n2")},
                            {"sheets", QJsonArray{sb2}}},
            }},
        }},
        {"active", QJsonObject{{"n1", 0}, {"n2", 0}}}, {"zoom", QStringLiteral("")},
        {"sheets", QJsonObject{{sb1, desc(QStringLiteral("PH 会话 B1"))},
                               {sb2, desc(QStringLiteral("PH 会话 B2"))}}},
    };
    const auto write = [&root](const QString &name, const QJsonObject &obj) {
        QFile file(root + QLatin1Char('/') + name);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            qWarning() << "selftest: PH 夹具写不进" << name;
            return;
        }
        file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    };
    write(QStringLiteral("registry.json"), registry);
    write(QStringLiteral("projects.json"), projects);
    write(QStringLiteral("layouts/c-ph-a.json"), layoutA);
    write(QStringLiteral("layouts/c-ph-b.json"), layoutB);
}

int run(QQmlApplicationEngine *engine)
{
    QQuickWindow *window = nullptr;
    for (QObject *root : engine->rootObjects()) {
        if ((window = qobject_cast<QQuickWindow *>(root)))
            break;
    }
    QQuickItem *selfTest = findRootItem(engine, "selfTest");
    if (!window || !selfTest) {
        qWarning() << "selftest: 找不到窗口或自检驱动";
        return 2;
    }
    window->show();
    pump(300);

    QQuickItem *canvas = findItem(window->contentItem(), "canvasView");
    check(canvas != nullptr, "找到 canvasView");
    if (!canvas)
        return 2;

    // ---- PH. 占位回归（STEER_SELFTEST_PLACEHOLDER=1）：切容器中途的派生
    // updateCounts 不得回收「已搁置但仍挂 active 名」容器的句柄（占位回归）
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_PLACEHOLDER")) {
        const QString cidA = QStringLiteral("c-ph-a");
        const QString cidB = QStringLiteral("c-ph-b");
        const QString sa = QStringLiteral("session:aaaaaaaa-0000-0000-0000-000000000001");
        const QString sb1 = QStringLiteral("session:bbbbbbbb-0000-0000-0000-000000000001");
        const QString sb2 = QStringLiteral("session:bbbbbbbb-0000-0000-0000-000000000002");
        auto kindOf = [&](const QString &id) {
            return call(selfTest, "sheetKind", id, {}, 1).toString();
        };
        auto bOk = [&] {
            return kindOf(sb1) == QLatin1String("session") && kindOf(sb2) == QLatin1String("session");
        };
        auto diag = [&] {
            qDebug().noquote() << "    [PH 诊断] sa =" << kindOf(sa) << "sb1 =" << kindOf(sb1)
                               << "sb2 =" << kindOf(sb2)
                               << "open =" << call(selfTest, "openSheetIdsJson").toString()
                               << "parked =" << call(selfTest, "parkedOrderJson").toString()
                               << "active =" << call(selfTest, "activeContainerId").toString();
        };
        pump(500);
        // 首访 B：中途派生 updateCounts 发生时 A 已搁置但仍挂 active 名
        call(selfTest, "openContainerById", cidB, {}, 1);
        const bool firstVisit = waitUntil(bOk, 5000);
        if (!firstVisit)
            diag();
        check(firstVisit, "PH：首访分屏容器会话句柄为 session（不落占位）");
        // 回场 A：A 的句柄不得在切走时被误回收
        call(selfTest, "openContainerById", cidA, {}, 1);
        const bool aKept = waitUntil([&] { return kindOf(sa) == QLatin1String("session"); }, 5000);
        if (!aKept)
            diag();
        check(aKept, "PH：切走后回场，原活动容器会话句柄仍为 session");
        // A 加页签再切 B 再回 A：实例化路径的派生回调同款中间态
        call(selfTest, "instantiateSession");
        pump(200);
        call(selfTest, "openContainerById", cidB, {}, 1);
        pump(200);
        call(selfTest, "openContainerById", cidA, {}, 1);
        const bool afterInstantiate = waitUntil([&] {
            return kindOf(sa) == QLatin1String("session") && bOk();
        }, 5000);
        if (!afterInstantiate)
            diag();
        check(afterInstantiate, "PH：实例化 + 往返后两侧会话句柄仍为 session");
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- X. 持久化重启环（STEER_SELFTEST_RESTORE=1）：夹具已在引擎装载前播入
    // 隔离的状态根（seedRestoreFixture），这里断言 v1 布局按 restore 策略还原、
    // 门控解除后真 body 起航、关闭/归档立即持久化——单容器单进程覆盖完整闭环。
    // 其余自检组不适用本模式，断言完即返回
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_RESTORE")) {
        const QString sessionId = QStringLiteral("session:01234567-89ab-cdef-0123-456789abcdef");
        const QString webId = QStringLiteral("web:c-fixture-1-1");
        const QString cid = QStringLiteral("c-fixture-1");
        const QString web2Id = QStringLiteral("web:c-fixture-2-1");
        const QString cid2 = QStringLiteral("c-fixture-2");
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");

        // 容器流入（stateReady 异步）：两个夹具容器（fixture-1 活动打开，
        // fixture-2 从不打开，留给归档用例）
        const bool containerIn = waitUntil([&] {
            return call(selfTest, "containerCount").toInt() == 2;
        });
        check(containerIn, "RESTORE：registry 夹具容器流入侧栏");

        // 项目多根读侧投影（PR multi-root，与容器同批 stateReady 流入）：
        // 旧单根（只有 path 字段）投影成单根 primary；多根投影 path=主根、
        // roots 原样携带——restore 全链路（loadProjects → applyState → 行）
        const bool projectsIn = waitUntil([&] {
            const QJsonArray rows = QJsonDocument::fromJson(
                call(selfTest, "projectsRowsJson").toString().toUtf8()).array();
            return rows.size() == 2;
        });
        check(projectsIn, "RESTORE：projects 夹具项目流入侧栏");
        {
            const QJsonArray rows = QJsonDocument::fromJson(
                call(selfTest, "projectsRowsJson").toString().toUtf8()).array();
            bool legacyOk = false;
            bool rootsOk = false;
            for (const QJsonValue &rv : rows) {
                const QJsonObject r = rv.toObject();
                const QJsonArray roots = r["roots"].toArray();
                if (r["id"].toString() == QLatin1String("p-legacy-1")) {
                    legacyOk = r["path"].toString() == QStringLiteral("/tmp/steer-fixture")
                        && roots.size() == 1
                        && roots.at(0).toObject()["path"].toString()
                            == QStringLiteral("/tmp/steer-fixture")
                        && roots.at(0).toObject()["primary"].toBool();
                }
                if (r["id"].toString() == QLatin1String("p-roots-1")) {
                    rootsOk = r["path"].toString() == QStringLiteral("/tmp/steer-fixture-2")
                        && roots.size() == 2
                        && !roots.at(0).toObject()["primary"].toBool()
                        && roots.at(1).toObject()["primary"].toBool();
                }
            }
            check(legacyOk && rootsOk,
                  "RESTORE：项目多根读侧投影（旧单根兼容投影、多根主根正确）");
        }

        // 树还原：nid 已重铸，断言结构与页签位次，不断言具体 nid
        const bool treeOk = waitUntil([&] {
            const QJsonObject root = layout(selfTest);
            const QJsonArray kids = root["children"].toArray();
            return root["type"].toString() == QLatin1String("split")
                && kids.size() == 2
                && kids.at(0).toObject()["type"].toString() == QLatin1String("tabs")
                && kids.at(1).toObject()["type"].toString() == QLatin1String("tabs")
                && kids.at(0).toObject()["sheets"].toArray().at(0).toString() == sessionId
                && kids.at(1).toObject()["sheets"].toArray().at(0).toString() == webId;
        });
        check(treeOk, "RESTORE：v1 dock 树还原（分屏两组、页签各就各位）");

        // 激活态还原（nid 重铸后按旧→新映射跟过来）
        bool activeOk = false;
        {
            const QJsonObject am = QJsonDocument::fromJson(
                call(selfTest, "activeMapJson").toString().toUtf8()).object();
            const QJsonArray kids = layout(selfTest)["children"].toArray();
            activeOk = kids.size() == 2
                && am[kids.at(0).toObject()["nid"].toString()].toInt() == 0
                && am[kids.at(1).toObject()["nid"].toString()].toInt() == 0;
        }
        check(activeOk, "RESTORE：激活态随树还原");

        // auto：会话 body 常驻、桥登记（后台真实装载——桥常驻，视图随后才加载）
        PiSessionLink *link = qobject_cast<PiSessionLink *>(
            call(selfTest, "piLink").value<QObject *>());
        check(link != nullptr, "RESTORE 夹具：拿得到 PiSessionLink");
        const bool sessLive = link && waitUntil([&] {
            const QJsonArray openArr = QJsonDocument::fromJson(
                call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
            return openArr.contains(sessionId)
                && link->bridgeFor(sessionId.mid(qstrlen("session:"))) != nullptr;
        }, 10000);
        check(sessLive, "RESTORE：auto 策略——会话 body 常驻、桥登记（后台真实装载）");

        // manual：挂门、不真装载；titleCache 作为 handle 初值落到页签
        check(call(selfTest, "sheetGated", webId, {}, 1).toBool(),
              "RESTORE：manual 策略——web 挂恢复门");
        check(!call(selfTest, "sheetGated", sessionId, {}, 1).toBool(),
              "RESTORE：auto 策略不挂门");
        const bool titleOk = waitUntil([&] {
            return call(selfTest, "sheetTitle", webId, {}, 1).toString()
                == QStringLiteral("夹具网页标题");
        });
        check(titleOk, "RESTORE：titleCache 作为 handle 初值落到页签");

        // 恢复占位页就位
        const bool gateVisible = waitUntil([&] {
            return findItem(window->contentItem(), "restoreGateSheet") != nullptr;
        });
        check(gateVisible, "RESTORE：恢复占位页（RestoreGateSheet）就位");

        // 门解除：Loader 换真 body，描述符 url 作种子起航
        call(selfTest, "liftGate", webId, {}, 1);
        QQuickItem *webBody = nullptr;
        const bool webReady = waitUntil([&] {
            std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
                if (item->objectName() == QLatin1String("webSheet")) {
                    const QObject *h = item->property("handle").value<QObject *>();
                    if (h && h->property("sheetId").toString() == webId)
                        webBody = item;
                }
                for (QQuickItem *child : item->childItems())
                    collect(child);
            };
            collect(window->contentItem());
            return webBody != nullptr;
        });
        check(webReady && webBody
                  && webBody->property("currentUrl").toString()
                      == QStringLiteral("qrc:///steer/selftest-title/index.html"),
              "RESTORE：门解除——body 换为 WebSheet，描述符 url 作种子起航");
        check(!call(selfTest, "sheetGated", webId, {}, 1).toBool(),
              "RESTORE：门解除后不再挂门");

        // 关闭持久化：恢复占位上的「关闭」走产品路径 closeTab 立即落盘——
        // v1 文件里 web 已摘除、分屏折叠为单组
        call(selfTest, "closeSheet", webId, {}, 1);
        pump(100);
        const QJsonObject persisted = QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8()).object();
        check(persisted["v"].toInt() == 1
                  && persisted["root"].toObject()["type"].toString() == QLatin1String("tabs")
                  && persisted["root"].toObject()["sheets"].toArray().size() == 1
                  && persisted["root"].toObject()["sheets"].toArray().at(0).toString() == sessionId
                  && !persisted["sheets"].toObject().contains(webId),
              "RESTORE：关闭 sheet 立即持久化（web 摘除、分屏折叠为单组）");

        // auto 会话照常关闭（释放运行时，桥注销）
        call(selfTest, "closeSheet", sessionId, {}, 1);
        const bool sessClosed = !link || waitUntil([&] {
            return link->bridgeFor(sessionId.mid(qstrlen("session:"))) == nullptr;
        }, 5000);
        check(sessClosed, "RESTORE：auto 会话关闭释放运行时");

        // 归档一个本轮从未打开的容器：persistContainer 必须拒绝投影（无内存态），
        // 磁盘布局原样保留——N1 回归（曾把真实布局抹成空画布）
        call(selfTest, "archiveContainer", cid2, {}, 1);
        pump(100);
        const QJsonObject persisted2 = QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", cid2, {}, 1).toString().toUtf8()).object();
        // 会话是 cid 的末页签，关闭即自动归档 cid（可逆），故此刻活动容器只剩 0 个
        check(persisted2["v"].toInt() == 1
                  && persisted2["root"].toObject()["sheets"].toArray().size() == 1
                  && persisted2["sheets"].toObject().contains(web2Id)
                  && call(selfTest, "containerCount").toInt() == 0,
              "RESTORE：归档从未打开的容器——磁盘布局原样保留（不被抹成空画布）");

        // 归档活动容器：registry 置 archived 位、activeContainerId 清空，侧栏清空、
        // 画布回空态；布局文件保留（归档可逆）
        call(selfTest, "archiveContainer", cid, {}, 1);
        pump(200);
        QJsonObject registry;
        {
            QFile regFile(QDir(stateRoot).filePath(QStringLiteral("registry.json")));
            if (regFile.open(QIODevice::ReadOnly))
                registry = QJsonDocument::fromJson(regFile.readAll()).object();
        }
        const QJsonArray regContainers = registry["containers"].toArray();
        check(registry["activeContainerId"].toString().isEmpty()
                  && regContainers.size() == 2
                  && regContainers.at(0).toObject()["archived"].toBool()
                  && regContainers.at(1).toObject()["archived"].toBool()
                  && call(selfTest, "containerCount").toInt() == 0,
              "RESTORE：归档持久化（registry 置位、侧栏清空）");
        check(QFileInfo::exists(QDir(stateRoot).filePath(QStringLiteral("layouts/") + cid
                                                              + QStringLiteral(".json"))),
              "RESTORE：归档保留布局文件（归档可逆）");

        // 收尾：停后端、清夹具目录，不留进程不留目录
        stopBackendAndWait(link, "QUIT 收尾：后端已退出");
        QDir(stateRoot).removeRecursively();

        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- TERMINATE. 终止契约（STEER_SELFTEST_TERMINATE=1）：drain 两相、询问继续/
    // 取消、failure-safe、强制拆除、自动归档与 unarchive。桩探针由 sheet id 前缀驱动
    // （busy- 在跑 / nostatus- status 不应答 / neverclose- close 不应答）
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_TERMINATE")) {
        PiSessionLink *link = qobject_cast<PiSessionLink *>(
            call(selfTest, "piLink").value<QObject *>());
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        // 等会话 body 就绪（桥登记）：lifecycle 的终止 Connections 随 body 实例化
        // 才接上，早于此时 archive 会让 requested 无人应答、被声明窗口强释
        auto waitSession = [&](const QString &id) {
            return link && waitUntil([&] {
                return link->bridgeFor(id) != nullptr && link->running();
            }, 10000);
        };
        auto phase = [&] { return call(selfTest, "drainPhase").toString(); };
        auto archived = [&](const QString &cid) {
            return call(selfTest, "isArchived", cid, {}, 1).toBool();
        };

        // T1. 空闲会话归档：无询问，drain 直接完成，registry 置位、运行时释放
        call(selfTest, "setupSessionId", QStringLiteral("session:idle-1"), {}, 1);
        waitSession(QStringLiteral("idle-1"));
        const QString t1cid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "archiveContainer", t1cid, {}, 1);
        const bool t1done = waitUntil([&] { return phase() == QLatin1String("idle") && archived(t1cid); }, 8000);
        check(t1done, "TERMINATE：空闲会话归档——无询问、drain 完成、registry 置位");
        check(!link || waitUntil([&] { return link->bridgeFor(QStringLiteral("idle-1")) == nullptr; }, 5000),
              "TERMINATE：空闲会话归档释放运行时（桥注销）");

        // T2. 在跑会话归档：进入询问相，继续后优雅关闭并归档
        call(selfTest, "setupSessionId", QStringLiteral("session:busy-1"), {}, 1);
        waitSession(QStringLiteral("busy-1"));
        // activity 端到端（协议 §4.2）：桩对 busy- 前缀发 running=true，
        // 桥转发 → PiSessionSheet 写 handle.busy（容器行 spinner 的数据源）
        const bool t2busy = waitUntil([&] {
            const QJsonObject st = QJsonDocument::fromJson(
                call(selfTest, "sheetStatusJson", QStringLiteral("session:busy-1"), {}, 1)
                    .toString().toUtf8()).object();
            return st["busy"].toBool() && st["failed"].toBool() == false;
        }, 5000);
        check(t2busy, "TERMINATE/activity：后端 running=true 经桥写到 handle.busy");
        const QString t2cid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "archiveContainer", t2cid, {}, 1);
        const bool t2ask = waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
        check(t2ask, "TERMINATE：在跑会话归档——进入询问相（adjudicate）");
        call(selfTest, "drainContinue");
        const bool t2done = waitUntil([&] { return phase() == QLatin1String("idle") && archived(t2cid); }, 8000);
        check(t2done, "TERMINATE：询问继续——优雅关闭后归档");

        // T3. 在跑会话归档取消：容器原样（不归档、仍是活动容器）
        call(selfTest, "setupSessionId", QStringLiteral("session:busy-2"), {}, 1);
        waitSession(QStringLiteral("busy-2"));
        const QString t3cid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "archiveContainer", t3cid, {}, 1);
        waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
        call(selfTest, "drainCancel");
        pump(200);
        check(phase() == QLatin1String("idle") && !archived(t3cid)
                  && call(selfTest, "activeContainerId").toString() == t3cid,
              "TERMINATE：询问取消——容器原样不归档");

        // T4. unarchive：恢复 T1 容器，重新成为活动容器、摘已归档行
        call(selfTest, "unarchive", t1cid, {}, 1);
        pump(200);
        check(call(selfTest, "activeContainerId").toString() == t1cid && !archived(t1cid),
              "TERMINATE：unarchive 恢复容器（原布局回来）");

        // T5. status 超时 failure-safe：nostatus- 桩不应答 → 宿主按 busy 兜底 → 询问相
        call(selfTest, "setupSessionId", QStringLiteral("session:nostatus-1"), {}, 1);
        waitSession(QStringLiteral("nostatus-1"));
        const QString t5cid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "archiveContainer", t5cid, {}, 1);
        const bool t5ask = waitUntil([&] { return phase() == QLatin1String("adjudicate"); }, 8000);
        check(t5ask, "TERMINATE：status 超时 failure-safe——按 busy 询问而非静默归档");
        call(selfTest, "drainCancel");
        pump(200);

        // T6. 强制拆除：neverclose- 桩 close 不应答 → 宽限到点 forceHook → 仍归档
        call(selfTest, "setupSessionId", QStringLiteral("session:neverclose-1"), {}, 1);
        waitSession(QStringLiteral("neverclose-1"));
        const QString t6cid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "archiveContainer", t6cid, {}, 1);
        const bool t6done = waitUntil([&] { return phase() == QLatin1String("idle") && archived(t6cid); }, 15000);
        check(t6done, "TERMINATE：close 无应答——宽限到点强制拆除后归档");

        stopBackendAndWait(link, "TERMINATE 收尾：后端已退出");
        QDir(stateRoot).removeRecursively();
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- THINKING_SHEET. thinking sheet 总装端到端（STEER_SELFTEST_THINKING_SHEET=1）：
    // mock→real 互换（ShellStore 在场 → mockMode=false）后经冻结契约单例
    // ThinkingPort 真发 user_message，echo fixture（确定性回声，零网络零 LLM）
    // 两轮驱动转录 ≥2 行 + busy 真→假；截图；恢复演练：关 sheet（graceful drain：
    // abort+close → stateChanged busy 落定 → done）→ 同 sheetId 重开 → 快照行数/
    // 内容与 JSONL 落盘一致。Makefile 恒以 offscreen 跑本组（截图走 grabWindow 读
    // 渲染帧，D0.5 同款）
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_THINKING_SHEET")) {
        qputenv("STEER_THINKING_ENTRY", QByteArrayLiteral(STEER_SOURCE_DIR)
                                            + QByteArrayLiteral(
                                                "/src/backend/thinking_tests/fixtures/echo.js"));
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        const QString wsRoot = stateRoot + QStringLiteral("/thinking-ws");
        QDir().mkpath(wsRoot);

        // 事件/状态探针经自检驱动的 QML 计数器（SelfTest.qml 的 Connections 记录
        // ThinkingPort 转发信号流；C++ 轮询读值——wrapper 是 QML 单例、无编译期
        // 类型，Qt6 又没有「QMetaMethod 信号 + functor」重载，QML 侧记录最省）
        QObject *port = call(selfTest, "thinkingPort").value<QObject *>();
        check(port != nullptr, "探针：拿到 ThinkingPort 单例");
        auto busyJson = [&]() {
            return QJsonDocument::fromJson(
                call(selfTest, "thinkingBusyJson").toString().toUtf8()).object();
        };
        auto eventTypes = [&]() {
            return QJsonDocument::fromJson(
                call(selfTest, "thinkingEventTypesJson").toString().toUtf8()).array();
        };
        auto snapshotEntries = [&]() {
            return QJsonDocument::fromJson(
                call(selfTest, "thinkingSnapshotJson").toString().toUtf8()).array();
        };

        // TH1. 夹具：真目录项目（workspaceRoot 落 JSONL）+ thinking 页（产品入口）
        const QString projRec = call(selfTest, "createProject",
                                     QStringLiteral("thinking-ws"), wsRoot, 2).toString();
        const QString pid = QJsonDocument::fromJson(projRec.toUtf8())
                                .object().value(QStringLiteral("id")).toString();
        check(!pid.isEmpty(), "夹具：项目落盘（thinking workspaceRoot 用真目录）");
        const QString sheetId = call(selfTest, "setupThinkingSheetIn", pid, QString(), 2)
                                    .toString();
        check(call(selfTest, "sheetKind", sheetId, QVariant(), 1).toString()
                      == QLatin1String("thinking"),
              "夹具：kind thinking 登记（handle）");
        check(call(selfTest, "hasOpenSheet", sheetId, QVariant(), 1).toBool(),
              "夹具：thinking 页入常驻 body 层");

        // TH2. 总装互换：app 里（ShellStore onCompleted 已跑）必须已是 real 委派
        check(port->property("mockMode").toBool() == false,
              "总装互换：ThinkingPort.mockMode=false（real 委派 ThinkingLink）");
        // body 指针用 QPointer：关闭→重开演练中旧 body 随 openSheetsModel 销毁，
        // 探针必须跟上新实例（悬垂 Item 指针是 UB）
        QPointer<QQuickItem> body;
        check(waitUntil([&] {
                  body = findSheetBody(window, QStringLiteral("thinkingBody"), sheetId);
                  return body != nullptr;
              }, 5000),
              "夹具：ThinkingSheet body 就位（SheetHost 注入面）");

        auto sendUser = [&](const QString &text) {
            // QML 函数形参在 metaobject 里一律 QVariant，Q_ARG 须同型
            QMetaObject::invokeMethod(port, "sendUser", Q_ARG(QVariant, QVariant(text)),
                                      Q_ARG(QVariant, QVariantList{}));
        };
        auto rowCount = [&]() -> int {
            if (!body)
                return -1;
            const QObject *view = body->property("transcriptView").value<QObject *>();
            return view ? view->property("rowCount").toInt() : -1;
        };

        // TH3. 两轮 echo turn：busy 真→假、转录 ≥2 行（每轮一条 assistant 行；
        // echo 无 user 事件，user 行归快照面）。旗标逐轮重置：每轮都要看到一次
        // 完整的 true→false 迁移，不借上一轮的旧迁移充数
        for (int turn = 1; turn <= 2; turn++) {
            const int eventsBefore = eventTypes().size();
            call(selfTest, "thinkingResetBusyProbe");
            sendUser(turn == 1 ? QStringLiteral("第一轮") : QStringLiteral("第二轮"));
            check(waitUntil([&] { return busyJson().value(QStringLiteral("seen")).toBool(); },
                            5000),
                  QStringLiteral("turn%1：sendUser → agent_start（busy=true）").arg(turn));
            check(waitUntil([&] { return busyJson().value(QStringLiteral("gone")).toBool(); },
                            10000),
                  QStringLiteral("turn%1：echo 回声完成（busy=false，agent_end）").arg(turn));
            check(waitUntil([&] {
                      const QJsonArray types = eventTypes();
                      return types.size() > eventsBefore
                             && std::any_of(types.cbegin(), types.cend(),
                                  [](const QJsonValue &v) {
                                      return v.toString() == QLatin1String("message_end");
                                  });
                  },
                  5000),
                  QStringLiteral("turn%1：message_end 经 40ms 合帧到 UI").arg(turn));
        }
        check(waitUntil([&] { return rowCount() >= 2; }, 5000),
              "转录：两轮后 rowCount ≥ 2（实时事件归约）");
        const QJsonObject status = QJsonDocument::fromJson(
            call(selfTest, "sheetStatusJson", sheetId, QVariant(), 1).toString().toUtf8())
                                       .object();
        check(!status.value(QStringLiteral("busy")).toBool()
                  && !status.value(QStringLiteral("failed")).toBool(),
              "活态：handle busy/failed 双假（turn 落定后的表现面）");

        // TH4. 权威对账：JSONL 落盘 4 行（2 user + 2 assistant），全文 echo 回声
        const QString sessionFile = wsRoot + QStringLiteral(
            "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9));
        QStringList jsonlLines;
        {
            QFile f(sessionFile);
            if (f.open(QIODevice::ReadOnly | QIODevice::Text)) {
                const QStringList raw = QString::fromUtf8(f.readAll()).split(QLatin1Char('\n'));
                for (const QString &line : raw)
                    if (line.trimmed() != QLatin1String(""))
                        jsonlLines << line.trimmed();
            }
        }
        check(jsonlLines.size() == 4,
              QStringLiteral("落盘：JSONL 4 行（实际 %1，%2）")
                  .arg(jsonlLines.size()).arg(sessionFile));
        // 解析比对（不比原始串：业务侧 JSON 序列化器可能转义非 ASCII，键序也不
        // 属契约）：行序 user→assistant 交替、全文 echo 回声与发送文本一致
        const QStringList expectRole = {QStringLiteral("user"), QStringLiteral("assistant"),
                                        QStringLiteral("user"), QStringLiteral("assistant")};
        const QStringList expectText = {QStringLiteral("第一轮"), QStringLiteral("echo:第一轮"),
                                        QStringLiteral("第二轮"), QStringLiteral("echo:第二轮")};
        bool jsonlEcho = jsonlLines.size() == 4;
        for (int i = 0; jsonlEcho && i < 4; i++) {
            const QJsonObject line = QJsonDocument::fromJson(jsonlLines.at(i).toUtf8()).object();
            jsonlEcho = line.value(QStringLiteral("type")).toString() == QLatin1String("message")
                        && line.value(QStringLiteral("role")).toString() == expectRole.at(i)
                        && line.value(QStringLiteral("text")).toString() == expectText.at(i);
        }
        check(jsonlEcho, "落盘：行序/角色/全文 echo 回声与发送文本一致（解析比对）");

        // TH5. 截图（STEER_SELFTEST_SHOT_DIR 存在时；offscreen grabWindow 读渲染帧）
        {
            const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
            if (!shotDir.isEmpty()) {
                QDir().mkpath(shotDir);
                check(window->grabWindow()
                          .save(shotDir + QLatin1Char('/') + QStringLiteral("thinking_sheet_live.png")),
                      "截图：thinking_sheet_live.png 落盘");
            }
        }

        // TH6. 恢复演练（接线篇 §5/§6）：关 sheet → graceful drain 走完 → 同
        // sheetId 重开 → 快照恢复与 JSONL 一致
        call(selfTest, "closeSheet", sheetId, QVariant(), 1);
        const bool drained = waitUntil([&] {
            return call(selfTest, "drainPhase").toString() == QLatin1String("idle")
                   && !call(selfTest, "hasOpenSheet", sheetId, QVariant(), 1).toBool();
        }, 15000);
        check(drained, "关闭：graceful drain 完成（needsTime → proceed → done → 摘除）");
        check(waitUntil([&] {
                  return call(selfTest, "thinkingActiveSessions").toInt() == 0;
              }, 10000),
              "关闭：ThinkingLink 会话槽位扫除（entry 落定）");

        // 重开前探针里是首开时的空快照（size 0 ≠ 4），下方条件只会在重开的
        // snapshotReady 到手后才成立，无需显式清旗
        const QString reopenedId = call(selfTest, "setupThinkingSheetIn", pid, sheetId, 2)
                                       .toString();
        check(reopenedId == sheetId, "恢复：同 sheetId 重开（会话身份不变）");
        check(waitUntil([&] {
                  body = findSheetBody(window, QStringLiteral("thinkingBody"), sheetId);
                  return body != nullptr;
              }, 5000),
              "恢复：ThinkingSheet body 重新就位");
        check(waitUntil([&] {
                  return snapshotEntries().size() == jsonlLines.size() && rowCount() >= 0;
              }, 10000),
              "恢复：快照到手（open → snapshotReady，行数与 JSONL 一致）");
        const QJsonArray entries = snapshotEntries();
        bool snapshotMatch = entries.size() == jsonlLines.size();
        if (snapshotMatch) {
            for (int i = 0; i < entries.size(); i++) {
                const QJsonObject e = entries.at(i).toObject();
                const QJsonObject line = QJsonDocument::fromJson(
                    jsonlLines.at(i).toUtf8()).object();
                if (e.value(QStringLiteral("type")).toString()
                        != line.value(QStringLiteral("type")).toString()
                    || e.value(QStringLiteral("role")).toString()
                        != line.value(QStringLiteral("role")).toString()
                    || e.value(QStringLiteral("text")).toString()
                        != line.value(QStringLiteral("text")).toString()) {
                    snapshotMatch = false;
                    break;
                }
            }
        }
        check(snapshotMatch, "恢复：快照行序/角色/全文与 JSONL 落盘逐行一致");
        check(waitUntil([&] { return rowCount() == jsonlLines.size(); }, 5000),
              "恢复：转录按快照重建（rowCount == JSONL 行数）");
        const QJsonObject statusAfter = QJsonDocument::fromJson(
            call(selfTest, "sheetStatusJson", sheetId, QVariant(), 1).toString().toUtf8())
                                           .object();
        check(!statusAfter.value(QStringLiteral("busy")).toBool()
                  && !statusAfter.value(QStringLiteral("failed")).toBool(),
              "恢复：重开即空闲续跑（busy/failed 双假，无重启风暴）");
        {
            const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
            if (!shotDir.isEmpty()) {
                check(window->grabWindow()
                          .save(shotDir + QLatin1Char('/')
                                + QStringLiteral("thinking_sheet_restored.png")),
                      "截图：thinking_sheet_restored.png 落盘");
            }
        }

        // 收尾：close 让 echo 入口落定（不靠引擎析构硬停）；工作区临时目录即用即删
        QMetaObject::invokeMethod(port, "close");
        waitUntil([&] { return call(selfTest, "thinkingActiveSessions").toInt() == 0; }, 10000);
        QDir(wsRoot).removeRecursively();
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- THINKING_APPROVAL. 审批 control 通道端到端（P3a，接线方案 §3.3；
    // STEER_SELFTEST_THINKING_APPROVAL=1）：approval fixture（确定性 mock provider，
    // 零网络零 LLM）+ STEER_THINKING_APPROVAL=ask。control_request 经 sink/event →
    // ToolCard 审批卡（允许/拒绝/本会话始终允许三按钮）→ 点击 → ThinkingLink.approve
    // → PostCommand → 业务 gate 结算 await。四态：allow 执行完成 / deny error 行 /
    // allow_session 会话记忆 / 二次调用免问无卡。截图三态（pending/allowed/denied）。
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_THINKING_APPROVAL")) {
        qputenv("STEER_THINKING_ENTRY",
                QByteArrayLiteral(STEER_SOURCE_DIR)
                    + QByteArrayLiteral("/src/backend/thinking_tests/fixtures/approval.js"));
        qputenv("STEER_THINKING_APPROVAL", QByteArrayLiteral("ask"));
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        const QString wsRoot = stateRoot + QStringLiteral("/approval-ws");
        QDir().mkpath(wsRoot);

        QObject *port = call(selfTest, "thinkingPort").value<QObject *>();
        check(port != nullptr, "探针：拿到 ThinkingPort 单例");
        check(port->property("mockMode").toBool() == false,
              "总装互换：ThinkingPort.mockMode=false（real 委派 ThinkingLink）");

        // 夹具：真目录项目 + thinking 页（与 THINKING_SHEET 组同构）
        const QString projRec = call(selfTest, "createProject",
                                     QStringLiteral("approval-ws"), wsRoot, 2).toString();
        const QString pid = QJsonDocument::fromJson(projRec.toUtf8())
                                .object().value(QStringLiteral("id")).toString();
        check(!pid.isEmpty(), "夹具：项目落盘（approval workspaceRoot 用真目录）");
        const QString sheetId = call(selfTest, "setupThinkingSheetIn", pid, QString(), 2)
                                    .toString();
        check(call(selfTest, "sheetKind", sheetId, QVariant(), 1).toString()
                  == QLatin1String("thinking"),
              "夹具：kind thinking 登记（handle）");
        QPointer<QQuickItem> body;
        check(waitUntil([&] {
                  body = findSheetBody(window, QStringLiteral("thinkingBody"), sheetId);
                  return body != nullptr;
              }, 5000),
              "夹具：ThinkingSheet body 就位（SheetHost 注入面）");

        auto sendUser = [&](const QString &text) {
            QMetaObject::invokeMethod(port, "sendUser", Q_ARG(QVariant, QVariant(text)),
                                      Q_ARG(QVariant, QVariantList{}));
        };
        // 待决审批面定位：转录里可能并存多张工具卡（已收起的历史审批面仍在委托树
        // 中），findItem 首个命中会拿旧卡——必须扫描全部 approvalFace 取当前可见者。
        auto visibleFace = [&]() -> QQuickItem * {
            if (!body)
                return nullptr;
            QList<QQuickItem *> faces;
            collectItems(body.data(), QStringLiteral("approvalFace"), faces);
            for (QQuickItem *face : faces)
                if (face->isVisible())
                    return face;
            return nullptr;
        };
        auto faceVisible = [&]() -> bool { return visibleFace() != nullptr; };
        auto clickButton = [&](const QString &name) -> bool {
            // 当前可见审批面所属卡内的按钮；ActionButton.activated 信号直发
            //（MouseArea.onClicked 的等价通路，offscreen 无须合成鼠标事件，确定性）
            QQuickItem *face = visibleFace();
            if (face == nullptr || face->parentItem() == nullptr)
                return false;
            QQuickItem *btn = findItem(face->parentItem(), name);
            return btn != nullptr && QMetaObject::invokeMethod(btn, "activated");
        };
        auto jsonlLines = [&](const QString &file) {
            QStringList lines;
            QFile f(file);
            if (f.open(QIODevice::ReadOnly | QIODevice::Text)) {
                const QStringList raw = QString::fromUtf8(f.readAll()).split(QLatin1Char('\n'));
                for (const QString &line : raw)
                    if (!line.trimmed().isEmpty())
                        lines << line.trimmed();
            }
            return lines;
        };
        auto lastAssistantText = [&]() -> QString {
            const QStringList lines = jsonlLines(wsRoot + QStringLiteral(
                "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9)));
            for (int i = lines.size() - 1; i >= 0; i--) {
                const QJsonObject line = QJsonDocument::fromJson(lines.at(i).toUtf8()).object();
                if (line.value(QStringLiteral("role")).toString() == QLatin1String("assistant"))
                    return line.value(QStringLiteral("text")).toString();
            }
            return QString();
        };
        auto shot = [&](const QString &name) {
            const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
            if (shotDir.isEmpty())
                return true;
            QDir().mkpath(shotDir);
            return window->grabWindow().save(shotDir + QLatin1Char('/') + name);
        };

        // PA1. allow：卡出现（control_request → ToolCard 审批面）→ 点允许 → 工具执行完成
        sendUser(QStringLiteral("approval-allow"));
        check(waitUntil(faceVisible, 8000),
              "allow：审批卡出现（control_request 经 sink/event 到卡，三按钮在座）");
        {
            QQuickItem *face = visibleFace();
            const bool threeButtons = face != nullptr && face->parentItem() != nullptr
                                      && findItem(face->parentItem(), QStringLiteral("approvalAllow")) != nullptr
                                      && findItem(face->parentItem(), QStringLiteral("approvalDeny")) != nullptr
                                      && findItem(face->parentItem(), QStringLiteral("approvalSession")) != nullptr;
            check(threeButtons, "allow：允许/拒绝/本会话始终允许三按钮齐备");
        }
        check(shot(QStringLiteral("approval_pending.png")), "截图：approval_pending.png 落盘");
        check(clickButton(QStringLiteral("approvalAllow")),
              "allow：点击「允许」（activated → ThinkingPort.approve）");
        check(waitUntil([&] { return !faceVisible(); }, 8000),
              "allow：决策回流（approve → PostCommand → gate 结算），审批面收起");
        check(waitUntil([&] { return lastAssistantText().contains(QLatin1String("write_file")); },
                        8000),
              "allow：工具执行完成（JSONL assistant 行落「完成:write_file」）");
        check(shot(QStringLiteral("approval_allowed.png")), "截图：approval_allowed.png 落盘");

        // PA2. deny：卡出现 → 点拒绝 → 工具行 error 分类（status failed + isError）
        sendUser(QStringLiteral("approval-deny"));
        check(waitUntil(faceVisible, 8000), "deny：审批卡出现");
        check(clickButton(QStringLiteral("approvalDeny")), "deny：点击「拒绝」");
        check(waitUntil([&] { return !faceVisible(); }, 8000), "deny：审批面收起（error 结算）");
        check(waitUntil([&] {
                  return lastAssistantText().contains(QLatin1String("bash"));
              }, 8000),
              "deny：错误分类落盘（assistant 行回执，工具结果 isError）");
        check(shot(QStringLiteral("approval_denied.png")), "截图：approval_denied.png 落盘");

        // PA3. allow_session：记忆放行 + 同工具二次调用免问（无卡）
        sendUser(QStringLiteral("approval-session-1"));
        check(waitUntil(faceVisible, 8000), "session：审批卡出现（edit_file 首次询问）");
        check(clickButton(QStringLiteral("approvalSession")),
              "session：点击「本会话始终允许」");
        check(waitUntil([&] { return !faceVisible(); }, 8000),
              "session：决策回流（allow_session → 会话记忆 + 执行）");
        check(waitUntil([&] {
                  return lastAssistantText().contains(QLatin1String("edit_file"));
              }, 8000),
              "session：工具执行完成（JSONL assistant 行落回执）");

        const int rowsBeforeFree = jsonlLines(wsRoot + QStringLiteral(
            "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9))).size();
        sendUser(QStringLiteral("approval-session-2"));
        check(waitUntil([&] {
                  // 二次免问判据：turn 完成（JSONL +2 行）且全程无审批卡
                  const QStringList lines = jsonlLines(wsRoot + QStringLiteral(
                      "/.steer/thinking/sessions/%1.jsonl").arg(sheetId.mid(9)));
                  return lines.size() == rowsBeforeFree + 2 && !faceVisible();
              }, 8000),
              "session：二次调用免问（无 control_request，不弹卡，直接执行完成）");

        // 收尾：close 让 fixture 入口落定；工作区临时目录即用即删
        QMetaObject::invokeMethod(port, "close");
        waitUntil([&] { return call(selfTest, "thinkingActiveSessions").toInt() == 0; }, 10000);
        QDir(wsRoot).removeRecursively();
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- CODESPACE. 代码空间 sheet 集成（STEER_SELFTEST_CODESPACE=1）：
    // 注册语义（web-app/auto/immediate）、body 就位、WebChannel 登记 codespace、
    // 真实临时目录驱动 C++ 桥（readDir/readText 真读盘 + 越界拒绝）。直接驱动桥
    //（不依赖 WebEngine 页面时序），确定性；offscreen 跑。
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_CODESPACE")) {
        QTemporaryDir tmp;
        check(tmp.isValid(), "CODESPACE 夹具：临时目录铸好");
        const QString csRoot = tmp.path();
        QDir(csRoot).mkpath("sub");
        QFile hf(csRoot + "/hello.txt");
        if (hf.open(QIODevice::WriteOnly)) { hf.write("hello codespace\n"); hf.close(); }

        const QString csId = call(selfTest, "setupCodespace", csRoot, {}, 1).toString();
        check(!csId.isEmpty()
                  && call(selfTest, "sheetKind", csId, {}, 1).toString() == QLatin1String("codespace"),
              "注册：kind codespace 登记");
        // 测试代码容忍：fromJson 解析失败退化为空对象，下游 check 响亮失败（ERR-2）
        const QJsonObject csSpec = QJsonDocument::fromJson(
            call(selfTest, "sheetSpecJson", QStringLiteral("codespace"), {}, 1).toString().toUtf8()).object();
        check(csSpec["hosting"].toString() == QLatin1String("web-app")
                  && csSpec["restore"].toString() == QLatin1String("auto")
                  && csSpec["termination"].toString() == QLatin1String("immediate"),
              "注册：web-app 承载 / restore auto / immediate");

        QQuickItem *csBody = nullptr;
        const bool csBodyReady = waitUntil([&] {
            csBody = findSheetBody(window, QStringLiteral("codespaceSheet"), csId);
            return csBody != nullptr;
        });
        check(csBodyReady && csBody, "body 就位（codespaceSheet）");

        QStringList csChannelIds;
        if (csBody) {
            const QJsonArray arr = QJsonDocument::fromJson(
                call(csBody, "registeredChannelIds").toString().toUtf8()).array();
            for (const QJsonValue &v : arr) csChannelIds << v.toString();
        }
        check(csChannelIds.contains(QLatin1String("codespace")), "WebChannel 登记 codespace");

        CodespaceBridge *csBridge = nullptr;
        if (csBody) {
            for (QObject *o : csBody->findChildren<QObject *>()) {
                if (qstrcmp(o->metaObject()->className(), "CodespaceBridge") == 0)
                    csBridge = qobject_cast<CodespaceBridge *>(o);
            }
        }
        check(csBridge != nullptr, "桥就位（CodespaceBridge）");

        auto csRpc = [&](int id, const QString &method, const QString &params) -> QVariantMap {
            QVariantMap got;
            bool done = false;
            QMetaObject::Connection conn = QObject::connect(
                csBridge, &CodespaceBridge::response,
                [&](int rid, const QString &json) {
                    if (rid == id) {
                        got = QJsonDocument::fromJson(json.toUtf8()).object().toVariantMap();
                        done = true;
                    }
                });
            csBridge->request(id, method, params);
            waitUntil([&] { return done; }, 3000);
            QObject::disconnect(conn);
            return got;
        };

        if (csBridge) {
            const QVariantMap dir = csRpc(1, "readDir", QString("{\"path\":\"%1\"}").arg(csRoot));
            bool hasFile = false, hasDir = false;
            for (const QVariant &e : dir["entries"].toList()) {
                const QVariantMap m = e.toMap();
                if (m["name"].toString() == "hello.txt" && m["kind"].toString() == "file") hasFile = true;
                if (m["name"].toString() == "sub" && m["kind"].toString() == "dir") hasDir = true;
            }
            check(dir["ok"].toBool() && hasFile && hasDir, "readDir 真读盘：文件与子目录就位");

            const QVariantMap txt = csRpc(2, "readText", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
            check(txt["ok"].toBool() && txt["text"].toString() == QLatin1String("hello codespace\n"),
                  "readText 真读盘：内容逐字一致");

            const QVariantMap esc = csRpc(3, "readDir", "{\"path\":\"/etc\"}");
            check(!esc["ok"].toBool(), "沙箱：root 越界路径拒绝");

            // 写侧：以 readText 回传的 mtime 为基线原子写，真读盘验证
            const qint64 baseMtime = txt["mtime"].toLongLong();
            const QString helloPath = csRoot + "/hello.txt";
            const QVariantMap wr = csRpc(4, "writeText",
                QString("{\"path\":\"%1\",\"text\":\"edited\\n\",\"baseMtime\":%2}").arg(helloPath).arg(baseMtime));
            QFile rf(helloPath);
            const QString diskAfter = rf.open(QIODevice::ReadOnly) ? QString::fromUtf8(rf.readAll()) : QString();
            check(wr["ok"].toBool() && diskAfter == QLatin1String("edited\n"),
                  "writeText 原子写：磁盘内容更新");

            // 冲突门：陈旧 baseMtime（0）与磁盘不符 → 拒绝，不损原文件
            const QVariantMap cf = csRpc(5, "writeText",
                QString("{\"path\":\"%1\",\"text\":\"x\",\"baseMtime\":0}").arg(helloPath));
            QFile rf2(helloPath);
            const QString diskConflict = rf2.open(QIODevice::ReadOnly) ? QString::fromUtf8(rf2.readAll()) : QString();
            check(!cf["ok"].toBool() && cf["error"].toString() == QLatin1String("conflict")
                      && diskConflict == QLatin1String("edited\n"),
                  "writeText 冲突门：陈旧基线拒绝且原文件不损");

            // force 覆盖：跳过冲突门
            const QVariantMap fw = csRpc(6, "writeText",
                QString("{\"path\":\"%1\",\"text\":\"forced\\n\",\"baseMtime\":0,\"force\":true}").arg(helloPath));
            QFile rf3(helloPath);
            const QString diskForced = rf3.open(QIODevice::ReadOnly) ? QString::fromUtf8(rf3.readAll()) : QString();
            check(fw["ok"].toBool() && diskForced == QLatin1String("forced\n"),
                  "writeText force：跳过冲突门覆盖写");

            // 非 UTF-8（GBK 字节）→ 严格校验归 binary 不可编辑，杜绝静默转码（问题 1）
            QFile gf(csRoot + "/gbk.txt");
            if (gf.open(QIODevice::WriteOnly)) { gf.write(QByteArray("\xD6\xD0\xCE\xC4")); gf.close(); }
            const QVariantMap gbk = csRpc(7, "readText", QString("{\"path\":\"%1/gbk.txt\"}").arg(csRoot));
            check(gbk["ok"].toBool() && gbk["binary"].toBool(),
                  "readText 非 UTF-8：归 binary 不可编辑（防静默转码）");

            // BOM 文件：读剥 BOM 显示，写保留 BOM（问题 1）
            QFile bf(csRoot + "/bom.txt");
            if (bf.open(QIODevice::WriteOnly)) { bf.write(QByteArray("\xEF\xBB\xBF" "bom content\n")); bf.close(); }
            const QVariantMap bom = csRpc(8, "readText", QString("{\"path\":\"%1/bom.txt\"}").arg(csRoot));
            check(bom["ok"].toBool() && bom["text"].toString() == QLatin1String("bom content\n"),
                  "readText BOM：剥除供显示");
            const QVariantMap bomWr = csRpc(9, "writeText",
                QString("{\"path\":\"%1/bom.txt\",\"text\":\"changed\\n\",\"baseMtime\":%2}").arg(csRoot).arg(bom["mtime"].toLongLong()));
            QFile brf(csRoot + "/bom.txt");
            const QByteArray bomDisk = brf.open(QIODevice::ReadOnly) ? brf.readAll() : QByteArray();
            check(bomWr["ok"].toBool() && bomDisk == QByteArray("\xEF\xBB\xBF" "changed\n"),
                  "writeText BOM：保存保留 BOM 不丢");

            // Git 视图：真临时仓库（init/commit/改/未跟踪），status/diff/log 真跑 git
            auto git = [&](const QStringList &args) {
                QProcess p;
                p.setWorkingDirectory(csRoot);
                p.start(QStringLiteral("git"), args);
                p.waitForFinished(8000);
                return p.exitCode();
            };
            git({"init", "-q"});
            git({"config", "user.email", "t@t"});
            git({"config", "user.name", "t"});
            git({"add", "hello.txt"});
            git({"commit", "-q", "-m", "init"});
            QFile mf(csRoot + "/hello.txt");
            if (mf.open(QIODevice::WriteOnly)) { mf.write("modified\n"); mf.close(); }
            QFile uf(csRoot + "/untracked.txt");
            if (uf.open(QIODevice::WriteOnly)) { uf.write("new\n"); uf.close(); }

            const QVariantMap st = csRpc(10, "gitStatus", "{}");
            check(st["ok"].toBool() && st["isRepo"].toBool() && !st["branch"].toString().isEmpty(),
                  "gitStatus：仓库识别 + 分支名");
            bool hasModified = false, hasUntracked = false;
            for (const QVariant &e : st["files"].toList()) {
                const QVariantMap m = e.toMap();
                const QString p = m["path"].toString();
                if (p.endsWith("/hello.txt") && m["status"].toString() == "modified") hasModified = true;
                if (p.endsWith("/untracked.txt") && m["status"].toString() == "untracked") hasUntracked = true;
            }
            check(hasModified && hasUntracked, "gitStatus：修改 + 未跟踪徽标");

            const QVariantMap df = csRpc(11, "gitDiff", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
            check(df["ok"].toBool() && df["diff"].toString().contains("modified"),
                  "gitDiff：工作树 diff 真跑");

            const QVariantMap lg = csRpc(12, "gitLog", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
            check(lg["ok"].toBool() && lg["commits"].toList().size() >= 1,
                  "gitLog：文件历史真跑");

            const QVariantMap bl = csRpc(13, "gitBlame", QString("{\"path\":\"%1/hello.txt\"}").arg(csRoot));
            check(bl["ok"].toBool() && bl["lines"].toList().size() >= 1,
                  "gitBlame：逐行提交信息真跑");

            const QString initHash = lg["commits"].toList().first().toMap()["hash"].toString();
            const QVariantMap sh = csRpc(14, "gitShow",
                QString("{\"path\":\"%1/hello.txt\",\"hash\":\"%2\"}").arg(csRoot, initHash));
            check(sh["ok"].toBool() && sh["diff"].toString().contains("forced"),
                  "gitShow：提交对文件的 diff 真跑");

            const QVariantMap badHash = csRpc(15, "gitShow",
                QString("{\"path\":\"%1/hello.txt\",\"hash\":\"--help\"}").arg(csRoot));
            check(!badHash["ok"].toBool(), "gitShow：非法 hash 拒绝（防选项注入）");

            // log 图：建分支造 fork，--all 拓扑序返回多提交，parents/refs 字段就位
            git({"checkout", "-q", "-b", "feature"});
            QFile ff(csRoot + "/feature.txt");
            if (ff.open(QIODevice::WriteOnly)) { ff.write("feature\n"); ff.close(); }
            git({"add", "feature.txt"});
            git({"commit", "-q", "-m", "feature commit"});
            const QVariantMap graph = csRpc(16, "gitLog", "{\"limit\":50}");
            const QVariantList gc = graph["commits"].toList();
            check(graph["ok"].toBool() && gc.size() >= 2, "gitLog 图：--all 返回多分支提交");
            bool hasParentLink = false, hasRefs = false;
            for (const QVariant &c : gc) {
                const QVariantMap m = c.toMap();
                if (m["parents"].toList().size() >= 1) hasParentLink = true;
                if (!m["refs"].toString().isEmpty()) hasRefs = true;
            }
            check(hasParentLink && hasRefs, "gitLog 图：parents 边 + refs 标签就位");

            // 提交工作流：暂存→提交→空 message 拒绝→取消暂存→越界拒绝（真仓库）
            const QVariantMap stg = csRpc(17, "gitStage", QString("{\"paths\":[\"%1/hello.txt\"]}").arg(csRoot));
            check(stg["ok"].toBool(), "gitStage：暂存文件");
            const QVariantMap stAfter = csRpc(18, "gitStatus", "{}");
            bool helloStaged = false;
            for (const QVariant &e : stAfter["files"].toList()) {
                const QVariantMap m = e.toMap();
                if (m["path"].toString().endsWith("/hello.txt") && m["staged"].toBool()) helloStaged = true;
            }
            check(helloStaged, "gitStage：status 标记 staged");
            const QVariantMap cmt = csRpc(19, "gitCommit", "{\"message\":\"selftest commit\"}");
            check(cmt["ok"].toBool() && !cmt["hash"].toString().isEmpty(), "gitCommit：提交已暂存返回新 hash");
            const QVariantMap emptyMsg = csRpc(20, "gitCommit", "{\"message\":\"   \"}");
            check(!emptyMsg["ok"].toBool(), "gitCommit：空 message 拒绝");
            csRpc(21, "gitStage", QString("{\"paths\":[\"%1/untracked.txt\"]}").arg(csRoot));
            const QVariantMap unstg = csRpc(22, "gitUnstage", QString("{\"paths\":[\"%1/untracked.txt\"]}").arg(csRoot));
            check(unstg["ok"].toBool(), "gitUnstage：取消暂存");
            const QVariantMap escStage = csRpc(23, "gitStage", "{\"paths\":[\"/etc/passwd\"]}");
            check(!escStage["ok"].toBool(), "gitStage：越界路径拒绝");

            // hunk 级部分暂存：两 hunk 文件暂存其一（真仓库，git apply --cached）
            // 30 行远隔两处改动（>6 行间隔）强制 git 拆成两个 hunk
            QFile hf2(csRoot + "/hunks.txt");
            if (hf2.open(QIODevice::WriteOnly)) {
                QByteArray base;
                for (int i = 1; i <= 30; ++i) base += "l" + QByteArray::number(i) + "\n";
                hf2.write(base);
                hf2.close();
            }
            git({"add", "hunks.txt"});
            git({"commit", "-q", "-m", "hunks base"});
            if (hf2.open(QIODevice::WriteOnly)) {
                QByteArray mod;
                for (int i = 1; i <= 30; ++i) {
                    if (i == 2) mod += "ALPHA\n";
                    else if (i == 25) mod += "OMEGA\n";
                    else mod += "l" + QByteArray::number(i) + "\n";
                }
                hf2.write(mod);
                hf2.close();
            }
            const QVariantMap hd = csRpc(24, "gitDiff", QString("{\"path\":\"%1/hunks.txt\"}").arg(csRoot));
            const QString diffText = hd["diff"].toString();
            const int firstHunk = diffText.indexOf(QStringLiteral("@@"));
            const int secondHunk = diffText.indexOf(QStringLiteral("\n@@"), firstHunk + 2);
            check(secondHunk > firstHunk, "gitStageHunk 夹具：diff 确有两个 hunk");
            const QString hunk1 = diffText.mid(firstHunk, secondHunk - firstHunk);
            QJsonObject shParams;
            shParams[QStringLiteral("path")] = csRoot + "/hunks.txt";
            shParams[QStringLiteral("hunk")] = hunk1;
            const QVariantMap hunkStage = csRpc(25, "gitStageHunk",
                QString::fromUtf8(QJsonDocument(shParams).toJson(QJsonDocument::Compact)));
            check(hunkStage["ok"].toBool(), "gitStageHunk：暂存单个 hunk");
            const QVariantMap cached = csRpc(26, "gitDiff", QString("{\"path\":\"%1/hunks.txt\",\"staged\":true}").arg(csRoot));
            const QVariantMap work = csRpc(27, "gitDiff", QString("{\"path\":\"%1/hunks.txt\"}").arg(csRoot));
            check(cached["diff"].toString().contains("ALPHA") && !cached["diff"].toString().contains("OMEGA"),
                  "gitStageHunk：暂存区仅含第一 hunk");
            check(work["diff"].toString().contains("OMEGA"), "gitStageHunk：工作树仍含第二 hunk");

            // uiState：页面 UI 态读写往返（会内保留基座，桥常驻于视图 Loader 外）
            csBridge->setUiState(QStringLiteral("{\"selected\":\"/x.ts\",\"sideTab\":\"files\"}"));
            check(csBridge->uiState() == QStringLiteral("{\"selected\":\"/x.ts\",\"sideTab\":\"files\"}"),
                  "uiState：页面态读写往返");

            // changelists：CRUD + 归类 + 持久化往返（应用层元数据，非 git）
            const QString csCanon = QFileInfo(csRoot).canonicalFilePath();
            const QString helloAbs = csCanon + "/hello.txt";
            const QVariantMap cl0 = csRpc(28, "changelists", "{}");
            bool hasDefault = false;
            for (const QVariant &c : cl0["changelists"].toList())
                if (c.toMap()["id"].toString() == "default") hasDefault = true;
            check(cl0["ok"].toBool() && hasDefault, "changelists：default 恒在");
            const QVariantMap clCreate = csRpc(29, "changelistCreate", "{\"name\":\"Feature A\"}");
            const QString clId = clCreate["id"].toString();
            check(clCreate["ok"].toBool() && !clId.isEmpty(), "changelistCreate：新建返回 id");
            csRpc(30, "changelistAssign", QString("{\"path\":\"%1\",\"changelistId\":\"%2\"}").arg(helloAbs, clId));
            const QVariantMap cl1 = csRpc(31, "changelists", "{}");
            check(cl1["assignments"].toMap().value(helloAbs).toString() == clId, "changelistAssign：归类持久化");
            csRpc(32, "changelistRename", QString("{\"id\":\"%1\",\"name\":\"Renamed\"}").arg(clId));
            const QVariantMap cl2 = csRpc(33, "changelists", "{}");
            bool renamed = false;
            for (const QVariant &c : cl2["changelists"].toList()) {
                const QVariantMap m = c.toMap();
                if (m["id"].toString() == clId && m["name"].toString() == "Renamed") renamed = true;
            }
            check(renamed, "changelistRename：重命名持久化");
            csRpc(34, "changelistDelete", QString("{\"id\":\"%1\"}").arg(clId));
            const QVariantMap cl3 = csRpc(35, "changelists", "{}");
            check(!cl3["assignments"].toMap().contains(helloAbs), "changelistDelete：文件归 default");
            const QVariantMap clDelDef = csRpc(36, "changelistDelete", "{\"id\":\"default\"}");
            check(!clDelDef["ok"].toBool(), "changelistDelete：default 不可删");

            // 跨文件搜索：git grep 真跑（命中行号 / 无匹配 / 空查询）
            const QVariantMap sr = csRpc(37, "search", "{\"query\":\"OMEGA\"}");
            bool foundOmega = false;
            for (const QVariant &m : sr["matches"].toList()) {
                const QVariantMap mm = m.toMap();
                if (mm["path"].toString().endsWith("/hunks.txt") && mm["line"].toInt() == 25
                    && mm["text"].toString().contains("OMEGA"))
                    foundOmega = true;
            }
            check(sr["ok"].toBool() && foundOmega, "search：跨文件命中行号");
            const QVariantMap srNone = csRpc(38, "search", "{\"query\":\"zzz_no_match_zzz\"}");
            check(srNone["ok"].toBool() && srNone["matches"].toList().isEmpty(), "search：无匹配空列表（exit 1 非错误）");
            const QVariantMap srEmpty = csRpc(39, "search", "{\"query\":\"   \"}");
            check(srEmpty["ok"].toBool() && srEmpty["matches"].toList().isEmpty(), "search：空查询空列表");

            // 严格隔离提交：git commit -- paths 仅提交指定路径，其余暂存保留
            QFile ia(csRoot + "/iso-a.txt");
            if (ia.open(QIODevice::WriteOnly)) { ia.write("a\n"); ia.close(); }
            QFile ib(csRoot + "/iso-b.txt");
            if (ib.open(QIODevice::WriteOnly)) { ib.write("b\n"); ib.close(); }
            git({"add", "iso-a.txt", "iso-b.txt"});
            git({"commit", "-q", "-m", "iso base"});
            if (ia.open(QIODevice::WriteOnly)) { ia.write("a2\n"); ia.close(); }
            if (ib.open(QIODevice::WriteOnly)) { ib.write("b2\n"); ib.close(); }
            git({"add", "iso-b.txt"});
            const QVariantMap isoCommit = csRpc(50, "gitCommitPaths",
                QString("{\"message\":\"only a\",\"paths\":[\"%1/iso-a.txt\"]}").arg(csRoot));
            check(isoCommit["ok"].toBool() && !isoCommit["hash"].toString().isEmpty(), "gitCommitPaths：部分提交返回 hash");
            const QVariantMap isoSt = csRpc(51, "gitStatus", "{}");
            bool aStillChanged = false, bStaged = false;
            for (const QVariant &e : isoSt["files"].toList()) {
                const QVariantMap m = e.toMap();
                if (m["path"].toString().endsWith("/iso-a.txt")) aStillChanged = true;
                if (m["path"].toString().endsWith("/iso-b.txt") && m["staged"].toBool()) bStaged = true;
            }
            check(!aStillChanged && bStaged, "gitCommitPaths：仅提交 a，b 暂存保留（严格隔离）");
            // 未跟踪文件亦可部分提交（先 add 入索引）
            QFile ic(csRoot + "/iso-c.txt");
            if (ic.open(QIODevice::WriteOnly)) { ic.write("c\n"); ic.close(); }
            const QVariantMap isoUntracked = csRpc(52, "gitCommitPaths",
                QString("{\"message\":\"add c\",\"paths\":[\"%1/iso-c.txt\"]}").arg(csRoot));
            const QVariantMap isoSt2 = csRpc(53, "gitStatus", "{}");
            bool cStillThere = false;
            for (const QVariant &e : isoSt2["files"].toList())
                if (e.toMap()["path"].toString().endsWith("/iso-c.txt")) cStillThere = true;
            check(isoUntracked["ok"].toBool() && !cStillThere, "gitCommitPaths：未跟踪文件部分提交");

            // amend：stage 改动 + 修改最近提交消息
            QFile af(csRoot + "/amend.txt");
            if (af.open(QIODevice::WriteOnly)) { af.write("amend me\n"); af.close(); }
            git({"add", "amend.txt"});
            const QVariantMap am = csRpc(60, "gitAmend", "{\"message\":\"amended subject\"}");
            check(am["ok"].toBool() && !am["hash"].toString().isEmpty(), "gitAmend：返回新 hash");

            // 跨文件替换：foo→baz
            QFile replf(csRoot + "/replace.txt");
            if (replf.open(QIODevice::WriteOnly)) { replf.write("foo bar foo\n"); replf.close(); }
            git({"add", "replace.txt"});
            git({"commit", "-q", "-m", "replace base"});
            const QVariantMap rp = csRpc(61, "gitReplace", "{\"query\":\"foo\",\"replacement\":\"baz\"}");
            check(rp["ok"].toBool() && rp["filesChanged"].toInt() >= 1 && rp["occurrences"].toInt() >= 2,
                  "gitReplace：替换计数");
            const QVariantMap rpRead = csRpc(62, "readText", QString("{\"path\":\"%1/replace.txt\"}").arg(csRoot));
            check(rpRead["text"].toString() == QLatin1String("baz bar baz\n"), "gitReplace：内容已替换");

            // 交互式 rebase：独立分支三提交 drop 中间
            auto gitOut = [&](const QStringList &args) {
                QProcess p;
                p.setWorkingDirectory(csRoot);
                p.start(QStringLiteral("git"), args);
                p.waitForFinished(8000);
                return QString::fromUtf8(p.readAllStandardOutput()).trimmed();
            };
            git({"checkout", "-q", "-b", "rebase-test"});
            git({"add", "-A"});
            git({"commit", "-q", "-m", "pre-rebase wip"});
            for (int i = 1; i <= 3; ++i) {
                QFile ri(csRoot + QString("/r%1.txt").arg(i));
                if (ri.open(QIODevice::WriteOnly)) { ri.write(QByteArray("r") + QByteArray::number(i) + "\n"); ri.close(); }
                git({"add", QString("r%1.txt").arg(i)});
                git({"commit", "-q", "-m", QString("r%1").arg(i)});
            }
            const QString r3 = gitOut({"rev-parse", "HEAD"});
            const QVariantMap rb = csRpc(63, "gitRebase",
                QString("{\"base\":\"HEAD~2\",\"todo\":[\"pick %1 r3\"]}").arg(r3));
            check(rb["ok"].toBool(), "gitRebase：drop 中间提交成功");
            const QString logAfter = gitOut({"log", "--format=%s"});
            check(logAfter.contains("r3") && !logAfter.contains("r2"), "gitRebase：r2 被 drop");
            git({"checkout", "-q", "feature"});

            // 合并冲突解决流：造真冲突 → readText 含标记 → writeText 解决 + stage → 不再 conflicted
            QFile cfile(csRoot + "/conflict.txt");
            if (cfile.open(QIODevice::WriteOnly)) { cfile.write("base\n"); cfile.close(); }
            git({"add", "conflict.txt"});
            git({"commit", "-q", "-m", "conflict base"});
            git({"checkout", "-q", "-b", "conflict-other"});
            if (cfile.open(QIODevice::WriteOnly)) { cfile.write("THEIRS\n"); cfile.close(); }
            git({"commit", "-qam", "theirs"});
            git({"checkout", "-q", "feature"});
            if (cfile.open(QIODevice::WriteOnly)) { cfile.write("OURS\n"); cfile.close(); }
            git({"commit", "-qam", "ours"});
            git({"merge", "conflict-other"});
            const QVariantMap cr = csRpc(40, "readText", QString("{\"path\":\"%1/conflict.txt\"}").arg(csRoot));
            const QString crText = cr["text"].toString();
            check(cr["ok"].toBool() && crText.contains("<<<<<<<") && crText.contains("=======")
                      && crText.contains(">>>>>>>"),
                  "冲突：readText 含冲突标记");
            csRpc(41, "writeText", QString("{\"path\":\"%1/conflict.txt\",\"text\":\"RESOLVED\\n\",\"force\":true}").arg(csRoot));
            csRpc(42, "gitStage", QString("{\"paths\":[\"%1/conflict.txt\"]}").arg(csRoot));
            const QVariantMap cst = csRpc(43, "gitStatus", "{}");
            bool stillConflicted = false;
            for (const QVariant &e : cst["files"].toList()) {
                const QVariantMap m = e.toMap();
                if (m["path"].toString().endsWith("/conflict.txt") && m["status"].toString() == "conflicted")
                    stillConflicted = true;
            }
            check(!stillConflicted, "冲突解决：writeText + stage 后不再 conflicted");
        }

        QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- TERMINAL_SHEET. 终端 sheet 集成（STEER_SELFTEST_TERMINAL_SHEET=1）：
    // 入口三处探针、注册语义（qml 承载 / restore never / graceful(5000)）、
    // graceful 终止闭环（drain → needsTime → proceed → terminate → exited →
    // done → 摘页签）、forceHook 强释兜底（trap 脚本吞 SIGHUP/TERM 模拟
    // terminate 不应答）、不驱逐（切换容器终端进程存活）、restore never 投影滤除。
    // 像素不在自检（render_test 已覆盖）；Makefile 另以 QT_QUICK_BACKEND=
    // software 重跑本组，验证 software 后备下 session 照常跑、占位随标记叠显。
    // 本组不触 Pi 后端（夹具容器不带 WebEngine 页），早于基础场景返回
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_TERMINAL_SHEET")) {
        const bool softwareExpected = window->rendererInterface()->graphicsApi()
            == QSGRendererInterface::GraphicsApi::Software;
        auto bodyOf = [&](const QString &id) {
            return findSheetBody(window, QStringLiteral("terminalSheet"), id);
        };

        // TS0. 夹具：无初始页容器（终端组不落 WebEngine）
        const QString cid = call(selfTest, "setupTerminalContainer").toString();
        check(!cid.isEmpty(), "TERMINAL 夹具：无初始页容器铸好");

        // TS1. 入口探针（objectName 以 newSheetMenu 开头，逐个查）
        check(findNamedObject(window, QStringLiteral("newSheetMenu.sidebar.terminal")) != nullptr,
              "入口：侧栏项目「+」菜单有「终端」项");
        check(findNamedObject(window, QStringLiteral("newSheetMenu.emptyState.terminal")) != nullptr,
              "入口：空容器页有「新建终端」按钮");

        // TS2. 经入口同款路径实例化：注册语义
        const QString termId = call(selfTest, "setupTerminal", QVariant(), {}, 1).toString();
        check(call(selfTest, "sheetKind", termId, {}, 1).toString() == QLatin1String("terminal"),
              "注册：kind terminal 登记（handle）");
        const QJsonObject spec = QJsonDocument::fromJson(
            call(selfTest, "sheetSpecJson", QStringLiteral("terminal"), {}, 1)
                .toString().toUtf8()).object();
        check(spec["hosting"].toString() == QLatin1String("qml")
                  && spec["restore"].toString() == QLatin1String("never")
                  && spec["termination"].toString() == QLatin1String("graceful")
                  && spec["graceMs"].toInt() == 5000,
              "注册：qml 承载 / restore never / graceful(5000)");
        check(call(selfTest, "hasOpenSheet", termId, {}, 1).toBool(),
              "注册：常驻层登记（openSheetsModel）");
        check(call(selfTest, "terminalForceHooked", termId, {}, 1).toBool(),
              "契约：forceHook 已登记（graceful 义务）");
        check(findNamedObject(window, QStringLiteral("newSheetMenu.tabGroup.terminal")) != nullptr,
              "入口：页签组「+」菜单有「终端」项（tabs 节点就位后可达）");

        // TS3. body 就位 + session 起跑（software 后备下照常跑——lifecycle
        // 不依赖渲染）
        QPointer<QQuickItem> body = bodyOf(termId);
        const bool bodyReady = body
            || waitUntil([&] { body = bodyOf(termId); return body != nullptr; });
        check(bodyReady && body, "body 就位（terminalSheet）");
        const bool startedOk = body && waitUntil([&] {
            return body->property("sessionStarted").toBool();
        }, 10000);
        check(startedOk, "session 起跑（software 后备下照常）");
        const qint64 pid = body ? body->property("sessionPid").toLongLong() : -1;
        check(pid > 0, "子进程可探（pid 锚定）");

        // software 后备：占位层随 softwareFallback 翻转。GPU 后端（offscreen
        // 默认 RHI）恒隐；QT_QUICK_BACKEND=software 组合下真叠显
        QQuickItem *overlay = body ? findItem(body.data(), QStringLiteral("terminalSoftwareFallback"))
                                   : nullptr;
        check(overlay != nullptr, "software 后备：占位层就位");
        if (softwareExpected) {
            const bool shown = overlay && waitUntil([&] { return overlay->isVisible(); }, 5000);
            check(shown, "software 后备：占位叠显（「终端需要 GPU 渲染」，session 仍跑）");
        } else {
            check(overlay && !overlay->isVisible(), "GPU 后端：占位不显示");
        }

        // TS4. restore never：保存投影滤除——落盘文件树折叠、描述符表无 terminal
        pump(120);   // instantiate 已 flushPersist 立即落盘，让写盘事件落定
        const QJsonObject persisted = QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8()).object();
        check(persisted["v"].toInt() == 1
                  && !persisted["sheets"].toObject().contains(termId)
                  && persisted["root"].isNull(),
              "restore never：落盘投影滤除 terminal（树折叠为空、无描述符）");

        // TS5. graceful close：closeTab 走 drain → needsTime → proceed(5000) →
        // terminate → exited → done → 摘页签；末页签关闭随后自动归档
        call(selfTest, "closeOnlySheet");
        const bool exitedSeen = waitUntil([&] {
            return !body || body->property("sessionExited").toBool();
        }, 10000);
        check(exitedSeen, "close：terminate 后 exited 上报（done 的前置）");
        const bool tabGone = waitUntil([&] {
            return !call(selfTest, "hasOpenSheet", termId, {}, 1).toBool();
        }, 8000);
        check(tabGone, "close：drain 完成、常驻层摘除");
        check(processGone(pid), "close：子进程退出（SIGHUP 优雅路径，无残留）");
        check(call(selfTest, "isArchived", cid, {}, 1).toBool(),
              "close：末页签关闭触发自动归档（容器可逆归档）");

        // TS6. forceHook 兜底：trap 脚本吞 SIGHUP/TERM（terminate 不应答），
        // 宽限到点宿主调 forceHook → terminate(0) 两级 0ms 升级 = 组 SIGKILL
        const QString trapPath = QDir::tempPath()
            + QStringLiteral("/steer-selftest-stubborn-shell-%1.sh")
                  .arg(QCoreApplication::applicationPid());
        {
            QFile trap(trapPath);
            if (trap.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
                trap.write("#!/bin/sh\n"
                           "trap '' HUP TERM INT QUIT\n"
                           "while :; do sleep 3600; done\n");
                trap.setPermissions(QFile::ReadOwner | QFile::WriteOwner
                                    | QFile::ExeOwner | QFile::ExeGroup
                                    | QFile::ExeOther);
            }
        }
        const QString cid2 = call(selfTest, "setupTerminalContainer").toString();
        const QString stubId = call(selfTest, "setupTerminal", trapPath, {}, 1).toString();
        QPointer<QQuickItem> stubBody;
        const bool stubReady = waitUntil([&] {
            stubBody = bodyOf(stubId);
            return stubBody != nullptr;
        })
            && waitUntil([&] { return stubBody && stubBody->property("sessionStarted").toBool(); },
                         10000);
        check(stubReady, "forceHook 夹具：trap shell 起跑（吞 SIGHUP/TERM）");
        const qint64 stubPid = stubBody ? stubBody->property("sessionPid").toLongLong() : -1;
        call(selfTest, "archiveContainer", cid2, {}, 1);
        // 终端无 askUser：declare 同步 needsTime → cleanup proceed(5000)，
        // 5s 宽限到点 forceHook 强释 → settled → 归档
        const bool forced = waitUntil([&] {
            return call(selfTest, "drainPhase").toString() == QLatin1String("idle")
                && call(selfTest, "isArchived", cid2, {}, 1).toBool()
                && !call(selfTest, "hasOpenSheet", stubId, {}, 1).toBool();
        }, 15000);
        check(forced, "forceHook：terminate 不应答宽限到点强释、归档完成");
        check(waitUntil([&] { return processGone(stubPid); }, 8000),
              "forceHook：强释后子进程清场（SIGKILL，无残留）");
        QFile::remove(trapPath);

        // TS7. 不驱逐：容器切换永不终止终端进程——再开 5 个容器，原终端
        // body 常驻、子进程存活；显式归档仍走 drain 优雅释放（无残留）
        const QString cid3 = call(selfTest, "setupTerminalContainer").toString();
        const QString keepId = call(selfTest, "setupTerminal", QVariant(), {}, 1).toString();
        QPointer<QQuickItem> keepBody;
        const bool keepReady = waitUntil([&] {
            keepBody = bodyOf(keepId);
            return keepBody != nullptr;
        })
            && waitUntil([&] { return keepBody && keepBody->property("sessionStarted").toBool(); },
                         10000);
        check(keepReady, "不驱逐夹具：终端起跑");
        const qint64 keepPid = keepBody ? keepBody->property("sessionPid").toLongLong() : -1;
        for (int i = 0; i < 5; i++)
            call(selfTest, "setupTerminalContainer");
        // 给旧逐出路径一个暴露窗口：切换后 body 仍常驻、进程仍存活
        pump(500);
        check(call(selfTest, "hasOpenSheet", keepId, {}, 1).toBool(),
              "不驱逐：切换容器后终端 body 仍常驻");
        check(!keepBody.isNull(),
              "不驱逐：body 不销毁（句柄/契约同终点）");
#if defined(Q_OS_UNIX)
        check(processAlive(keepPid),
              "不驱逐：容器切换不终止终端子进程");
#endif
        // 显式归档仍走 drain 优雅释放：子进程无残留
        call(selfTest, "archiveContainer", cid3, {}, 1);
        check(waitUntil([&] { return call(selfTest, "isArchived", cid3, {}, 1).toBool(); },
                        8000),
              "显式归档：drain 优雅释放完成");
        check(waitUntil([&] { return processGone(keepPid); }, 8000),
              "显式归档：子进程清场（无残留）");

        // TS8. 自然退出关页签（TerminalSheet onExited，#4）：脚本自行 exit 7
        //（非零退出码——任何退出码都关），不经 terminate、drain 不在场（相态
        // idle）→ body 自动走 closeSheetById 产品路径 → drain 闭环（此刻
        // sessionExited 已 true，proceed 一到即 done）→ 摘页签 + 末页签自动
        // 归档 + 子进程消亡。drain 在场的退出（TS5 close、TS6 forceHook）不
        // 重复 close：相态非 idle 时 onExited 只走 finishRelease
        const QString exitShellPath = QDir::tempPath()
            + QStringLiteral("/steer-selftest-exit-shell-%1.sh")
                  .arg(QCoreApplication::applicationPid());
        {
            QFile exitShell(exitShellPath);
            if (exitShell.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
                exitShell.write("#!/bin/sh\n"
                                "printf 'bye\\n'\n"
                                "exit 7\n");
                exitShell.setPermissions(QFile::ReadOwner | QFile::WriteOwner
                                         | QFile::ExeOwner | QFile::ExeGroup
                                         | QFile::ExeOther);
            }
        }
        const QString cid4 = call(selfTest, "setupTerminalContainer").toString();
        const QString exitId = call(selfTest, "setupTerminal", exitShellPath, {}, 1).toString();
        QPointer<QQuickItem> exitBody;
        const bool exitFixtureReady = waitUntil([&] {
            exitBody = bodyOf(exitId);
            return exitBody != nullptr;
        })
            && waitUntil([&] { return exitBody && exitBody->property("sessionStarted").toBool(); },
                         10000);
        check(exitFixtureReady, "自然退出夹具：终端起跑");
        const qint64 exitPid = exitBody ? exitBody->property("sessionPid").toLongLong() : -1;
        check(waitUntil([&] {
                  // body 先亡也算过：页签摘除只能由 onExited → closeSheetById
                  // 触达，sessionExited 必先于摘除置位（closeSheetById 走 drain，
                  // 摘除发生在 done 之后）
                  return !exitBody || exitBody->property("sessionExited").toBool();
              }, 10000),
              "自然退出：脚本自行 exit（不经 terminate，onExited 上报）");
        check(waitUntil([&] { return !call(selfTest, "hasOpenSheet", exitId, {}, 1).toBool(); },
                        10000),
              "自然退出：页签自动摘除（非零退出码 7 同样关，closeSheetById 路径）");
        check(!exitBody || exitBody->property("exitCode").toInt() == 7,
              "自然退出：退出码 7 原样上报（body 存续窗口内可见）");
        check(waitUntil([&] { return call(selfTest, "isArchived", cid4, {}, 1).toBool(); },
                        8000),
              "自然退出：末页签关闭触发自动归档");
        check(waitUntil([&] { return processGone(exitPid); }, 8000),
              "自然退出：子进程消亡（资源回收，无残留）");
        QFile::remove(exitShellPath);

        QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- SUBSESSION. 子代理只读页签（STEER_SELFTEST_SUBSESSION=1）：kind 注册、
    // 开页签路径（镜像地址 / focus-or-create 幂等 / 非法入参 / 落点容器）、只读桥面
    // 与只读活态（unread 永不置位）、终止只释放镜像表项而不 drain captain、
    // restore never 的落盘滤除。后端走脚本化假后端（含最小镜像面），断言的是真
    // 线协议往返；文案与 pi-harness/src/subagent-mirror.ts 逐字对齐。
    // Makefile 恒以 offscreen 跑本组（不弹用户窗口：断言全在模型/桥层）
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_SUBSESSION")) {
        qputenv("STEER_PI_HARNESS",
                QByteArrayLiteral(STEER_SOURCE_DIR) + QByteArrayLiteral("/script/scripted-pi-harness.mjs"));
        qputenv("STEER_SCRIPT_DELAY_MS", QByteArrayLiteral("10"));

        PiSessionLink *link = qobject_cast<PiSessionLink *>(
            call(selfTest, "piLink").value<QObject *>());
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        const QString captainId = QStringLiteral("cap-sub");
        const QString captainSheet = QStringLiteral("session:cap-sub");
        const QString subId = QStringLiteral("subsession:cap-sub/run-x");

        // 在布局树里按 sheetId 找它所在的 tabs 组
        auto groupOf = [&](const QString &sid) {
            QJsonObject found;
            std::function<void(const QJsonObject &)> walk = [&](const QJsonObject &node) {
                if (!found.isEmpty())
                    return;
                if (node.value(QLatin1String("type")).toString() == QLatin1String("tabs")) {
                    const QJsonArray sheets = node.value(QLatin1String("sheets")).toArray();
                    for (const QJsonValue &v : sheets)
                        if (v.toString() == sid) {
                            found = node;
                            return;
                        }
                }
                for (const QJsonValue &k : node.value(QLatin1String("children")).toArray())
                    walk(k.toObject());
            };
            walk(layout(selfTest));
            return found;
        };
        auto activeIndexIn = [&](const QString &nid) {
            return QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8())
                .object().value(nid).toInt(-1);
        };
        auto openSheetCount = [&] {
            return QJsonDocument::fromJson(
                       call(selfTest, "openSheetIdsJson").toString().toUtf8()).array().size();
        };
        auto statusOf = [&](const QString &sid) {
            return QJsonDocument::fromJson(
                       call(selfTest, "sheetStatusJson", sid, {}, 1).toString().toUtf8()).object();
        };

        // SUB0. 夹具：captain 会话页（id 写实，镜像地址据此拼）
        call(selfTest, "setupSessionId", captainSheet, {}, 1);
        const bool captainReady = link
            && waitUntil([&] {
                   return link->bridgeFor(captainId) != nullptr && link->running();
               }, 25000);
        check(captainReady, "SUBSESSION 夹具：captain 会话页就位（桥登记、后端在跑）");
        const QString cid = call(selfTest, "activeContainerId").toString();
        PiSessionBridge *captainBridge = link ? link->bridgeFor(captainId) : nullptr;
        check(!cid.isEmpty() && captainBridge && !captainBridge->readOnly(),
              "SUBSESSION 夹具：容器已开；回归——session kind 的桥 readOnly=false");

        // SUB1. kind 注册逐字段
        const QJsonObject spec = QJsonDocument::fromJson(
            call(selfTest, "sheetSpecJson", QStringLiteral("subsession"), {}, 1)
                .toString().toUtf8()).object();
        check(spec.value(QLatin1String("hosting")).toString() == QLatin1String("web-app")
                  && spec.value(QLatin1String("restore")).toString() == QLatin1String("never")
                  && spec.value(QLatin1String("termination")).toString() == QLatin1String("graceful")
                  && spec.value(QLatin1String("graceMs")).toInt() == 2000,
              "注册：web-app 承载 / restore never / graceful(2000)");

        // SUB2. 开页签：id 即镜像地址、kind、落点容器、桥按地址登记
        const QString openedId = call3(selfTest, "openSubsessionSheet", captainId,
                                       QStringLiteral("run-x"), QStringLiteral("探勘")).toString();
        check(openedId == subId,
              "开页签：sheetId 就是镜像地址 subsession:<captainId>/<runId>");
        check(call(selfTest, "sheetKind", subId, {}, 1).toString() == QLatin1String("subsession"),
              "开页签：kind subsession 登记（handle）");
        check(call(selfTest, "sheetContainerId", subId, {}, 1).toString() == cid,
              "开页签：落在 captain 所属容器（不猜活动容器）");
        check(call(selfTest, "sheetTitle", subId, {}, 1).toString() == QStringLiteral("探勘"),
              "开页签：非空 title 直接作页签标题");
        // 桥登记：同 id 重复附着会被 attachBridge 告警拒（路由表 1:1），
        // 故同一条 run 必须 focus-or-create
        PiSessionBridge *subBridge = nullptr;
        const bool subBridgeReady = waitUntil([&] {
            subBridge = link ? link->bridgeFor(subId) : nullptr;
            return subBridge != nullptr;
        }, 10000);
        check(subBridgeReady && subBridge && subBridge->readOnly(),
              "开页签：桥按镜像地址登记且 readOnly=true");
        check(call(selfTest, "bridgeReadOnly", subId, {}, 1).toBool(),
              "只读桥面：QML 侧读到同一属性（页面经 QWebChannel 消费的就是它）");
        // 落点：captain 那个 tabs 组的尾位并被激活
        const QJsonObject captainGroup = groupOf(captainSheet);
        const QJsonArray groupSheets = captainGroup.value(QLatin1String("sheets")).toArray();
        const QString groupNid = captainGroup.value(QLatin1String("nid")).toString();
        int subIdx = -1;
        for (int i = 0; i < groupSheets.size(); i++)
            if (groupSheets.at(i).toString() == subId)
                subIdx = i;
        check(subIdx == groupSheets.size() - 1 && subIdx >= 1 && !groupNid.isEmpty()
                  && activeIndexIn(groupNid) == subIdx,
              "开页签：追加在 captain 那一组并激活它");
        check(call(selfTest, "hasOpenSheet", subId, {}, 1).toBool(),
              "开页签：常驻 body 层登记（openSheetsModel）");

        // SUB3. focus-or-create 幂等
        const int countBefore = openSheetCount();
        // 先切回 captain 页签，再请同一条 run：应聚焦回已有页签而不新建
        call(selfTest, "activateTab", groupNid, 0, 2);
        const QString again = call3(selfTest, "openSubsessionSheet", captainId,
                                    QStringLiteral("run-x"), QStringLiteral("改名")).toString();
        const bool refocused = again == subId && openSheetCount() == countBefore
            && activeIndexIn(groupNid) == subIdx;
        check(refocused, "幂等：重复开同一条 run 不新建页签，激活回它");
        check(call(selfTest, "sheetTitle", subId, {}, 1).toString() == QStringLiteral("改名"),
              "幂等：最新非空 title 覆盖（写侧语义）");
        call3(selfTest, "openSubsessionSheet", captainId, QStringLiteral("run-x"), QString());
        check(call(selfTest, "sheetTitle", subId, {}, 1).toString() == QStringLiteral("改名"),
              "幂等：空 title 维持上一值");
        check(link && link->bridgeFor(subId) == subBridge,
              "幂等：桥未被重复附着（路由表仍 1:1）");

        // SUB4. 非法入参：零登记、不切容器
        const int countBeforeBad = openSheetCount();
        struct BadCase { const char *captain; const char *run; };
        const QList<BadCase> badCases{
            {"", "run-bad"},
            {"cap-sub", ""},
            {"cap:sub", "run-bad"},
            {"cap-sub", "run/bad"},
            {"cap sub", "run-bad"},
            {".", "run-bad"},
        };
        bool allRejected = true;
        for (const BadCase &badCase : badCases) {
            const QString got = call3(selfTest, "openSubsessionSheet",
                                      QString::fromUtf8(badCase.captain),
                                      QString::fromUtf8(badCase.run),
                                      QStringLiteral("非法")).toString();
            if (!got.isEmpty()) {
                allRejected = false;
                qDebug().noquote() << "    [SUB4 诊断] 未拒的入参对：" << badCase.captain
                                   << badCase.run << "→" << got;
            }
        }
        // 段合法但查不到 captain 归属容器：同样拒（不回退活动容器、不新建）
        const QString orphan = call3(selfTest, "openSubsessionSheet", QStringLiteral("ghost-captain"),
                                     QStringLiteral("run-y"), QStringLiteral("无主")).toString();
        pump(60);
        check(allRejected && orphan.isEmpty()
                  && openSheetCount() == countBeforeBad
                  && call(selfTest, "activeContainerId").toString() == cid
                  && (!link || link->bridgeFor(QStringLiteral("subsession:cap:sub/run-bad")) == nullptr),
              "非法入参（空 / 含 : / 含 / / 含空白 / . 段 / 无主 captain）：返回 \"\" 且零登记");

        // SUB5. body 就位与只读桥面：WebChannel 登记、路由形状
        QPointer<QQuickItem> subBody;
        const bool subBodyReady = waitUntil([&] {
            subBody = findSheetBody(window, QStringLiteral("piSessionSheet"), subId);
            return subBody != nullptr;
        }, 10000);
        QStringList subChannels;
        if (subBodyReady) {
            const QJsonArray ids = QJsonDocument::fromJson(
                call(subBody, "registeredChannelIds").toString().toUtf8()).array();
            for (const QJsonValue &v : ids)
                subChannels << v.toString();
        }
        const QString expectedRoute = QStringLiteral("/containers/%1/subsessions/cap-sub/run-x").arg(cid);
        const QString pageUrl = subBody ? subBody->property("pageUrl").toUrl().toString() : QString();
        check(subBodyReady && subChannels == QStringList{QLatin1String("piSession"), QLatin1String("shell")},
              "只读桥面：subsession 页的 WebChannel 照常登记 piSession 与 shell");
        check(pageUrl.contains(expectedRoute) && !pageUrl.contains(QStringLiteral("pi-sessions")),
              QStringLiteral("只读桥面：pageUrl 走 /containers/<cid>/subsessions/<captainId>/<runId>（实际 %1）").arg(pageUrl));

        // SUB6. restore never 的落盘滤除（照 TS4：读磁盘文件，不信内存布局）
        pump(150);   // 开页签已 flushPersist，让写盘事件落定
        const QByteArray persistedRaw =
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8();
        const QJsonObject persisted = QJsonDocument::fromJson(persistedRaw).object();
        check(persisted.value(QLatin1String("v")).toInt() == 1
                  && !persisted.value(QLatin1String("sheets")).toObject().contains(subId)
                  && persisted.value(QLatin1String("sheets")).toObject().contains(captainSheet)
                  && !persistedRaw.contains(subId.toUtf8()),
              "restore never：落盘投影不含 subsession 描述符（captain 描述符照在）");

        // SUB7. 名册事实与只读活态：经 captain 桥跑 subagents: 剧本
        QList<QVariantMap> captainLines;
        const ScopedConnection captainRecorder(captainBridge ? QObject::connect(
            captainBridge, &PiSessionBridge::lineReceived, selfTest,
            [&captainLines](const QString &line) {
                const QVariantMap o = QJsonDocument::fromJson(line.toUtf8()).toVariant().toMap();
                if (!o.isEmpty())
                    captainLines.append(o);
            }) : QMetaObject::Connection());
        const QString runningRun = QStringLiteral("run-selftest-running");
        const QString busyId = QStringLiteral("subsession:cap-sub/%1").arg(runningRun);
        QMetaObject::invokeMethod(captainBridge, "send", Q_ARG(QString, QStringLiteral(
            "{\"id\":\"7001\",\"type\":\"prompt\",\"message\":\"subagents:派个活\"}")));
        const bool rosterSeeded = waitUntil([&] {
            for (const QVariantMap &o : std::as_const(captainLines))
                if (o.value(QLatin1String("type")).toString() == QLatin1String("agent_settled"))
                    return true;
            return false;
        }, 15000);
        const QString busyOpened = call3(selfTest, "openSubsessionSheet", captainId, runningRun,
                                         QStringLiteral("在飞")).toString();
        PiSessionBridge *busyBridge = nullptr;
        const bool busyAttached = rosterSeeded && busyOpened == busyId
            && waitUntil([&] {
                   busyBridge = link ? link->bridgeFor(busyId) : nullptr;
                   return busyBridge != nullptr;
               }, 10000);
        // 镜像不发 progress（attachMirror 不经 onProgress）：bootState 保持空
        const bool runningSeen = busyAttached && waitUntil([&] {
            return busyBridge->activity().value(QLatin1String("running")).toBool();
        }, 10000);
        const QJsonObject busyStatus = statusOf(busyId);
        check(busyAttached && runningSeen && busyStatus.value(QLatin1String("busy")).toBool()
                  && !busyStatus.value(QLatin1String("unread")).toBool()
                  && !busyStatus.value(QLatin1String("failed")).toBool(),
              "活态只读：镜像 running=true 亮 busy，未读与红点都不亮");
        const QVariantMap busyActivity = busyBridge ? busyBridge->activity() : QVariantMap();
        check(runningSeen && busyActivity.value(QLatin1String("pendingAskCount")).toInt() == 0
                  && busyActivity.value(QLatin1String("subagentRunning")).toBool() == false
                  && busyBridge->bootState().isEmpty(),
              "活态只读：pendingAskCount 恒 0、subagentRunning 恒 false、不发 progress");

        // 镜像面只读：get_entries 回原样 Pi 条目，写命令统一拒（文案逐字同真后端）
        QList<QVariantMap> mirrorPapers;
        const ScopedConnection mirrorPaperGuard(busyBridge ? QObject::connect(
            busyBridge, &PiSessionBridge::lineReceived, selfTest,
            [&mirrorPapers](const QString &line) {
                const QVariantMap o = QJsonDocument::fromJson(line.toUtf8()).toVariant().toMap();
                if (!o.isEmpty())
                    mirrorPapers.append(o);
            }) : QMetaObject::Connection());
        auto waitPaper = [&](const std::function<bool(const QVariantMap &)> &match) {
            return waitUntil([&] {
                for (const QVariantMap &o : std::as_const(mirrorPapers))
                    if (match(o))
                        return true;
                return false;
            }, 8000);
        };
        QMetaObject::invokeMethod(busyBridge, "send", Q_ARG(QString, QStringLiteral(
            "{\"id\":\"7002\",\"type\":\"get_entries\"}")));
        const bool entriesOk = waitPaper([](const QVariantMap &o) {
            return o.value(QLatin1String("id")).toString() == QLatin1String("7002")
                && o.value(QLatin1String("command")).toString() == QLatin1String("get_entries")
                && o.value(QLatin1String("success")).toBool();
        });
        QVariantMap entriesData;
        for (const QVariantMap &o : std::as_const(mirrorPapers))
            if (o.value(QLatin1String("id")).toString() == QLatin1String("7002"))
                entriesData = o.value(QLatin1String("data")).toMap();
        const QVariantList entryRows = entriesData.value(QLatin1String("entries")).toList();
        check(entriesOk && !entryRows.isEmpty()
                  && entriesData.contains(QLatin1String("leafId")),
              "只读桥面：镜像的 get_entries 回原样 Pi 会话条目（转录可读）");
        QMetaObject::invokeMethod(busyBridge, "send", Q_ARG(QString, QStringLiteral(
            "{\"id\":\"7003\",\"type\":\"prompt\",\"message\":\"改一下\"}")));
        const bool writeRejected = waitPaper([](const QVariantMap &o) {
            return o.value(QLatin1String("id")).toString() == QLatin1String("7003")
                && o.value(QLatin1String("success")).toBool() == false;
        });
        QString writeError;
        for (const QVariantMap &o : std::as_const(mirrorPapers))
            if (o.value(QLatin1String("id")).toString() == QLatin1String("7003"))
                writeError = o.value(QLatin1String("error")).toString();
        check(writeRejected && writeError == QLatin1String("read-only subagent session"),
              QStringLiteral("只读桥面：写命令回「read-only subagent session」（与真后端逐字同）"));

        // 只读页的 turn 沿：把镜像页签藏起来（切回 captain 页签）再让那条 run 落定。
        // 普通会话页在这一步会留下未读；只读页不置 unread（User 定案「纯只读」的连带面）
        QPointer<QQuickItem> busyBody;
        const bool busyBodyReady = waitUntil([&] {
            busyBody = findSheetBody(window, QStringLiteral("piSessionSheet"), busyId);
            return busyBody != nullptr;
        }, 10000);
        call(selfTest, "activateTab", groupNid, 0, 2);
        const bool hidden = busyBodyReady && waitUntil([&] {
            return busyBody && !busyBody->property("visibleActive").toBool();
        }, 5000);
        QMetaObject::invokeMethod(captainBridge, "send", Q_ARG(QString, QStringLiteral(
            "{\"id\":\"7004\",\"type\":\"_zu/subagents/abort\",\"runId\":\"%1\"}").arg(runningRun)));
        // 假后端的「读取即结算」（Q45）：名册重读把在旗标里的中止落定（真后端由
        // runner 返回时 settle），镜像心跳随之转到空闲——这就是 turn 收尾沿
        QMetaObject::invokeMethod(captainBridge, "send", Q_ARG(QString, QStringLiteral(
            "{\"id\":\"7005\",\"type\":\"_zu/subagents/list\"}")));
        const bool settledSeen = waitUntil([&] {
            return busyBridge && busyBridge->activity().value(QLatin1String("running")).toBool() == false
                && busyBridge->activity().value(QLatin1String("turnRunning")).toBool() == false;
        }, 10000);
        const QJsonObject settledStatus = statusOf(busyId);
        check(hidden && settledSeen && !settledStatus.value(QLatin1String("busy")).toBool()
                  && !settledStatus.value(QLatin1String("unread")).toBool()
                  && !settledStatus.value(QLatin1String("failed")).toBool(),
              "活态只读：隐藏态的 turn 收尾沿不置未读（普通会话页在此会留 unread）");

        // SUB7+. 失败行的红点（补 B2 §4 的断言缺口）：subagent-fail: 剧本往同一份名册
        // 再种一条 status "failed" 的终态运行（假后端与真后端同构：镜像的
        // lastTurnFailed 只从运行记录现算，不读会话文件），它的只读页签因此必须
        // 「红点亮、busy 不亮」。这条之前没有任何地方钉住——failed 是六态里唯一
        // 既不在飞又不算成功的形状，红点与终止谓词都靠它证伪。
        const QString failedRun = QStringLiteral("run-selftest-failed");
        const QString failedId = QStringLiteral("subsession:cap-sub/%1").arg(failedRun);
        auto countSettled = [&] {
            int n = 0;
            for (const QVariantMap &o : std::as_const(captainLines))
                if (o.value(QLatin1String("type")).toString() == QLatin1String("agent_settled"))
                    n++;
            return n;
        };
        const int settledBeforeFail = countSettled();
        QMetaObject::invokeMethod(captainBridge, "send", Q_ARG(QString, QStringLiteral(
            "{\"id\":\"7006\",\"type\":\"prompt\",\"message\":\"subagent-fail:看看失败行\"}")));
        const bool failSeeded = waitUntil([&] { return countSettled() > settledBeforeFail; }, 15000);
        const QString failOpened = call3(selfTest, "openSubsessionSheet", captainId, failedRun,
                                         QStringLiteral("失败")).toString();
        PiSessionBridge *failBridge = nullptr;
        const bool failAttached = failSeeded && failOpened == failedId
            && waitUntil([&] {
                   failBridge = link ? link->bridgeFor(failedId) : nullptr;
                   return failBridge != nullptr;
               }, 10000);
        const bool failSeen = failAttached && waitUntil([&] {
            return failBridge->activity().value(QLatin1String("lastTurnFailed")).toBool()
                && failBridge->activity().value(QLatin1String("running")).toBool() == false;
        }, 10000);
        const QJsonObject failStatus = statusOf(failedId);
        check(failSeen && failStatus.value(QLatin1String("failed")).toBool()
                  && !failStatus.value(QLatin1String("busy")).toBool()
                  && !failStatus.value(QLatin1String("unread")).toBool(),
              "活态只读：失败行的页签亮红点（lastTurnFailed），busy 与未读都不亮");
        // 收掉这条页签：SUB8 的断言只该看着 subId 那一条的终止链
        call(selfTest, "closeSheet", failedId, {}, 1);
        const bool failClosed = waitUntil([&] {
            return !call(selfTest, "hasOpenSheet", failedId, {}, 1).toBool()
                && (!link || link->bridgeFor(failedId) == nullptr);
        }, 12000);
        pump(200);
        check(failClosed, "关闭失败行页签：终态行不在飞，同样只释镜像表项（不打扰用户）");

        // SUB8. 关闭只读页签：完整终止链，且绝不 drain captain
        QList<QVariantMap> controlReplies;
        const ScopedConnection controlGuard(QObject::connect(
            link, &PiSessionLink::controlReply, selfTest,
            [&controlReplies](const QVariantMap &reply) { controlReplies.append(reply); }));
        bool askedUser = false;
        call(selfTest, "closeSheet", subId, {}, 1);   // closeSheetById → 产品路径 closeTab → drain
        const bool subClosed = waitUntil([&] {
            if (call(selfTest, "drainPhase").toString() == QLatin1String("adjudicate"))
                askedUser = true;
            return !call(selfTest, "hasOpenSheet", subId, {}, 1).toBool();
        }, 12000);
        pump(300);   // 收口 activity 与后续应答落定，缺席断言才有意义
        bool closeReplyOk = false;
        bool captainClosed = false;
        bool subStatusQueried = false;
        for (const QVariantMap &reply : std::as_const(controlReplies)) {
            const QString op = reply.value(QLatin1String("op")).toString();
            const QString rid = reply.value(QLatin1String("id")).toString();
            if (op == QLatin1String("close") && rid == subId && reply.value(QLatin1String("ok")).toBool())
                closeReplyOk = true;
            if (op == QLatin1String("close") && rid == captainId)
                captainClosed = true;
            if (op == QLatin1String("status") && rid == subId)
                subStatusQueried = true;
        }
        check(subClosed && closeReplyOk && !askedUser && !subStatusQueried,
              "终止：只读页签 needsTime→proceed→close 应答→done（不问用户、不查 status）");
        check(!captainClosed && link && link->bridgeFor(captainId) == captainBridge
                  && !captainBridge->readOnly(),
              "终止：只释放镜像表项——后端从未收到 captain 的 close，captain 的桥仍在");
        check(waitUntil([&] { return link && link->bridgeFor(subId) == nullptr; }, 5000)
                  && !call(selfTest, "hasOpenSheet", subId, {}, 1).toBool(),
              "终止：页签摘除、镜像桥从路由表注销（订阅不挂到进程退出）");

        stopBackendAndWait(link, "SUBSESSION 收尾：后端已退出");
        QDir(stateRoot).removeRecursively();
        qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
        return s_failures == 0 ? 0 : 1;
    }

    // ---- 场景注入：1 组 2 页签（对标手测截图）----
    call(selfTest, "setup");
    {
        const QJsonObject root = layout(selfTest);
        check(root["type"].toString() == "tabs"
                  && root["sheets"].toArray().size() == 2,
              "注入后：单组双页签");
    }

    // ---- Z. 热区 25%（方案 A）：组跨度 20% 处即触发分屏，中央仍是并入 ----
    const qreal canvasW = canvas->property("width").toReal();
    const qreal canvasH = canvas->property("height").toReal();
    {
        const QVariantMap specL = call(canvas, "computeDrop", canvasW * 0.2, canvasH * 0.5, 2).toMap();
        const QVariantMap specC = call(canvas, "computeDrop", canvasW * 0.5, canvasH * 0.5, 2).toMap();
        check(specL["mode"].toString() == "split" && specL["side"].toString() == "left"
                  && specC["mode"].toString() == "center",
              "热区 25%：组跨度 20% 处分屏、中央并入");
    }

    // ---- A. 组内重排（直调）：第 0 页签拖到条尾 ----
    QString before = call(selfTest, "layoutJson").toString();
    dragTo(canvas, selfTest, 0, tabCenter(canvas, canvasW, 1, 2));
    {
        const QJsonArray sheets = layout(selfTest)["sheets"].toArray();
        const bool reordered = sheets.size() == 2
            && sheets.at(1).toString() == layoutBefore(before)["sheets"].toArray().at(0).toString();
        check(reordered, "直调组内重排：页签换位");
    }

    // ---- B. 四向分屏（直调）：拖到左缘 → 根升级为横向 split ----
    call(selfTest, "setup");
    before = call(selfTest, "layoutJson").toString();
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));
    {
        const QJsonObject root = layout(selfTest);
        const QJsonArray kids = root["children"].toArray();
        const QString droppedId = layoutBefore(before)["sheets"].toArray().at(1).toString();
        const bool split = root["type"].toString() == "split"
            && root["axis"].toString() == "h"
            && kids.size() == 2
            && kids.at(0).toObject()["sheets"].toArray().at(0).toString() == droppedId
            && kids.at(1).toObject()["sheets"].toArray().at(0).toString() != droppedId;
        check(split, "直调四向分屏：左缘 split h");
    }

    // ---- C. center 落回源组：原位还原（不跳组尾）----
    call(selfTest, "setup");
    before = call(selfTest, "layoutJson").toString();
    dragTo(canvas, selfTest, 0, QPointF(canvasW * 0.5, canvasH * 0.5));
    check(call(selfTest, "layoutJson").toString() == before,
          "直调 center 落回源组：原位还原");

    // ---- D0. 真实鼠标输入：点击激活（验证事件投递基线；实例化默认 active=1）----
    call(selfTest, "setup");
    waitTabsSettled(window, 2);
    {
        const QPointF at = realTabCenter(window, 0);
        mousePress(window, at);
        mouseRelease(window, at);
        pump();
        const QString am = call(selfTest, "activeMapJson").toString();
        const QString nid = call(selfTest, "activeNid").toString();
        check(QJsonDocument::fromJson(am.toUtf8()).object()[nid].toInt() == 0,
              "鼠标点击激活页签（事件投递基线）");
    }

    // ---- D0.5. 视觉探针（可选）：STEER_SELFTEST_SHOT_DIR 存在时抓切页签帧序。
    // offscreen 平台没有屏幕可截，grabWindow 直接读回渲染帧——不弹窗、不占屏，
    // 用来目检 sheet 滑动的中间态与页签条几何（药丸左起、右侧 + 预留）
    {
        const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
        if (!shotDir.isEmpty()) {
            QDir().mkpath(shotDir);
            call(selfTest, "setup");
            waitTabsSettled(window, 2);
            pump(400);
            const auto saveShot = [&](const char *name) {
                window->grabWindow().save(shotDir + QLatin1Char('/') + QLatin1String(name));
            };
            saveShot("slide_a_before.png");
            const QPointF at = realTabCenter(window, 0);
            mousePress(window, at);
            mouseRelease(window, at);
            pump(70);
            saveShot("slide_b_70ms.png");
            pump(70);
            saveShot("slide_c_140ms.png");
            pump(70);
            saveShot("slide_d_210ms.png");
            pump(400);
            saveShot("slide_e_after.png");
        }
    }

    // ---- D. 真实鼠标输入：组内重排端到端 ----
    call(selfTest, "setup");
    waitTabsSettled(window, 2);
    before = call(selfTest, "layoutJson").toString();
    {
        const QPointF from = realTabCenter(window, 0);
        const QPointF to = realTabCenter(window, 1);
        mousePress(window, from);
        mouseMove(window, from + QPointF(8, 0));   // 越过 6pt 阈值
        mouseMove(window, to);
        pump();
        qDebug().noquote() << "  [D] drag=" << canvas->property("drag").toMap()
                           << "dropSpec=" << canvas->property("dropSpec").toMap();
        mouseRelease(window, to);
        pump();
        qDebug().noquote() << "  [D] after:" << call(selfTest, "layoutJson").toString();
        check(call(selfTest, "layoutJson").toString() != before
                  && layout(selfTest)["sheets"].toArray().size() == 2,
              "鼠标端到端组内重排：页签换位");
    }

    // ---- E. 真实鼠标输入：拖到左缘四向分屏端到端 ----
    call(selfTest, "setup");
    waitTabsSettled(window, 2);
    before = call(selfTest, "layoutJson").toString();
    {
        const QPointF from = realTabCenter(window, 0);
        const QPointF to = canvas->mapToScene(QPointF(10, canvasH * 0.6));
        mousePress(window, from);
        mouseMove(window, from + QPointF(0, 8));
        mouseMove(window, to);
        pump();
        mouseRelease(window, to);
        pump();
        const QJsonObject root = layout(selfTest);
        check(root["type"].toString() == "split" && root["axis"].toString() == "h",
              "鼠标端到端左缘分屏：根升级 split h");
    }

    // ---- F/G/H. 诊断：分屏几何 / 跨组合并 / 缩放重排（取证，供停靠交互讨论）----
    call(selfTest, "setup");
    waitTabsSettled(window, 2);
    {
        // F1: 左缘分屏 → 树与几何都应 50/50 铺满画布
        dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));
        const QJsonObject root = layout(selfTest);
        const QJsonArray kids = root["children"].toArray();
        const QString nid0 = kids.at(0).toObject()["nid"].toString();
        const QString nid1 = kids.at(1).toObject()["nid"].toString();
        const QVariantMap g0 = call(canvas, "nodeGeom", nid0, 0, 1).toMap();
        const QVariantMap g1 = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        qDebug().noquote() << "  [F] canvasW=" << canvasW
                           << "sizes=" << root["sizes"].toArray()
                           << "g0=" << g0["x"].toReal() << "x" << g0["w"].toReal()
                           << "g1=" << g1["x"].toReal() << "x" << g1["w"].toReal()
                           << "sum=" << g0["w"].toReal() + g1["w"].toReal() + 1;
        // 吸附网格上精确铺满：末组末端 == 吸附后的画布宽；缝隙有界（0…单元，
        // 相位决定——原始边界差 1 逻辑像素，不足一个单元时可能被吸附归零）
        const qreal unitF = canvas->property("snapUnit").toReal();
        const qreal gapF = g1["x"].toReal() - (g0["x"].toReal() + g0["w"].toReal());
        check(gapF > -1e-6 && gapF < unitF + 1e-6
                  && qAbs(g1["x"].toReal() + g1["w"].toReal()
                          - qRound(canvasW / unitF) * unitF) < 1e-6,
              "诊断F：分屏两组铺满画布宽");

        // F2: 缩放窗口 → 几何应跟随重排
        const QSize oldSize = window->size();
        window->resize(1000, 800);
        pump(120);
        const qreal canvasW2 = canvas->property("width").toReal();
        const QVariantMap g0b = call(canvas, "nodeGeom", nid0, 0, 1).toMap();
        const QVariantMap g1b = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        qDebug().noquote() << "  [F2] canvasW=" << canvasW2
                           << "g0.w=" << g0b["w"].toReal() << "g1.w=" << g1b["w"].toReal();
        const qreal gapF2 = g1b["x"].toReal() - (g0b["x"].toReal() + g0b["w"].toReal());
        check(gapF2 > -1e-6 && gapF2 < unitF + 1e-6
                  && qAbs(g1b["x"].toReal() + g1b["w"].toReal()
                          - qRound(canvasW2 / unitF) * unitF) < 1e-6,
              "诊断F2：缩放后两组仍铺满画布宽");
        window->resize(oldSize);
        pump(120);

        // G: 把组0的页签拖到组1 body 中央 → 应并入组1 同一条 bar（根回到单组双页签）
        const QVariantMap g1c = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nid0, 0,
                   g1c["x"].toReal() + g1c["w"].toReal() * 0.5,
                   g1c["y"].toReal() + g1c["h"].toReal() * 0.6);
        const QJsonObject merged = layout(selfTest);
        check(merged["type"].toString() == "tabs"
                  && merged["sheets"].toArray().size() == 2,
              "诊断G：跨组 center 拖放并入同一条 bar");
    }

    // ---- F3. 回归（文本发糊治本）：小数权重分屏几何必须落在设备像素网格 ----
    // WebEngine 合成纹理是整数物理像素（整数 DIP 视口 × dpr），委托按
    // sourceRect = item 尺寸 × dpr 采样：sheet 矩形落在小数物理像素上时整页
    // 被双线性重采样，文本随宽高小数部分周期性发糊。几何消费端（CanvasView
    // 的 snap）吸附到 1/dpr 网格；这里注入小数权重，h/v 双轴断言对齐、缝隙
    // 恒定、末端贴齐与投影对齐。权重本身保持小数——吸附只改输出矩形不回写布局
    call(selfTest, "setup");
    waitTabsSettled(window, 2);
    {
        const qreal dpr = canvas->property("dpr").toReal();
        const qreal unit = canvas->property("snapUnit").toReal();
        check(dpr >= 1.0 && unit >= 1.0, "F3：dpr/snapUnit 探针可读（CanvasView）");
        // 1:1 采样充要条件：整数逻辑（视口 DIP == item 尺寸）且 ×dpr 整数
        //（纹理 == sourceRect）——落定吸附单元 = dpr 最简分数分母
        const auto aligned = [dpr, unit](qreal v) {
            return qAbs(v / unit - qRound(v / unit)) < 1e-6
                && qAbs(v * dpr - qRound(v * dpr)) < 1e-6;
        };
        const auto snapv = [unit](qreal v) { return qRound(v / unit) * unit; };
        const qreal cw = canvas->property("width").toReal();

        // h 轴：左缘分屏 → 根升级 split h，注入小数权重
        dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));
        QJsonObject root = layout(selfTest);
        const QString nid0 = root["children"].toArray().at(0).toObject()["nid"].toString();
        const QString nid1 = root["children"].toArray().at(1).toObject()["nid"].toString();
        call3(selfTest, "commitSplitSizes", root["nid"].toString(), 0.3713, 0.6287);
        pump();
        root = layout(selfTest);
        check(qAbs(root["sizes"].toArray().at(0).toDouble() - 0.3713) < 1e-9,
              "F3：权重保持小数（吸附只改输出矩形，不回写布局）");
        const QVariantMap g0 = call(canvas, "nodeGeom", nid0, 0, 1).toMap();
        const QVariantMap g1 = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        check(aligned(g0["x"].toReal()) && aligned(g0["y"].toReal())
                  && aligned(g0["w"].toReal()) && aligned(g0["h"].toReal())
                  && aligned(g1["x"].toReal()) && aligned(g1["y"].toReal())
                  && aligned(g1["w"].toReal()) && aligned(g1["h"].toReal()),
              "F3h：小数权重节点矩形落在设备像素网格");
        const qreal gap = g1["x"].toReal() - (g0["x"].toReal() + g0["w"].toReal());
        check(gap > -1e-6 && gap < unit + 1e-6
                  && qAbs(g1["x"].toReal() + g1["w"].toReal() - snapv(cw)) < 1e-6,
              "F3h：缝隙有界（0…单元），末组贴齐画布末端");
        const QString sid0 = root["children"].toArray().at(0).toObject()["sheets"]
                                 .toArray().at(0).toString();
        const QVariantMap p0 = call(canvas, "projectionFor", sid0, {}, 1).toMap();
        check(aligned(p0["x"].toReal()) && aligned(p0["y"].toReal())
                  && aligned(p0["w"].toReal()) && aligned(p0["h"].toReal())
                  && qAbs(p0["y"].toReal() - snapv(g0["y"].toReal() + 38)) < 1e-6
                  && qAbs(p0["y"].toReal() + p0["h"].toReal()
                          - snapv(g0["y"].toReal() + g0["h"].toReal())) < 1e-6,
              "F3h：sheet 投影（含 38pt 页签条带）设备对齐且贴齐节点底");

        // v 轴：右组补一页后拖到下缘 → 嵌套 split v，同法注入小数权重
        call(selfTest, "addSheetTo", nid1, QVariant(), 1);
        pump();
        const QVariantMap g1v = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nid1, 0,
                   g1v["x"].toReal() + g1v["w"].toReal() * 0.5,
                   g1v["y"].toReal() + g1v["h"].toReal() - 10);
        pump();
        root = layout(selfTest);
        const QJsonObject vs = root["children"].toArray().at(1).toObject();
        const QString vn0 = vs["children"].toArray().at(0).toObject()["nid"].toString();
        const QString vn1 = vs["children"].toArray().at(1).toObject()["nid"].toString();
        call3(selfTest, "commitSplitSizes", vs["nid"].toString(), 0.4137, 0.5863);
        pump();
        const QVariantMap v0 = call(canvas, "nodeGeom", vn0, 0, 1).toMap();
        const QVariantMap v1 = call(canvas, "nodeGeom", vn1, 0, 1).toMap();
        check(aligned(v0["x"].toReal()) && aligned(v0["y"].toReal())
                  && aligned(v0["w"].toReal()) && aligned(v0["h"].toReal())
                  && aligned(v1["x"].toReal()) && aligned(v1["y"].toReal())
                  && aligned(v1["w"].toReal()) && aligned(v1["h"].toReal()),
              "F3v：小数权重节点矩形落在设备像素网格");
        const qreal vgap = v1["y"].toReal() - (v0["y"].toReal() + v0["h"].toReal());
        check(vgap > -1e-6 && vgap < unit + 1e-6
                  && qAbs(v1["y"].toReal() + v1["h"].toReal()
                          - snapv(g1v["y"].toReal() + g1v["h"].toReal())) < 1e-6,
              "F3v：缝隙有界（0…单元），底组贴齐父级末端");

        // F3w：浏览器页内嵌 chrome 偏移同样过网格——webView 全局（scene）
        // 矩形 ×dpr 整数（Column 36+2 堆叠在分数 dpr 下把页面顶到半像素）
        QQuickItem *webView = nullptr;
        waitUntil([&] {
            webView = qobject_cast<QQuickItem *>(
                findNamedObject(window, QStringLiteral("browserWebView")));
            return webView != nullptr;
        }, 5000);
        check(webView != nullptr, "F3w：浏览器视图就位");
        if (webView) {
            const QPointF tl = webView->mapToScene(QPointF(0, 0));
            const auto devAligned = [dpr](qreal v) {
                return qAbs(v * dpr - qRound(v * dpr)) < 1e-6;
            };
            const bool wok = devAligned(tl.x()) && devAligned(tl.y())
                && devAligned(webView->property("width").toReal())
                && devAligned(webView->property("height").toReal());
            if (!wok)
                qDebug().noquote() << "    [F3w 诊断] tl=" << tl
                                   << "size=" << webView->property("width").toReal()
                                   << "x" << webView->property("height").toReal()
                                   << "dpr=" << dpr;
            check(wok, "F3w：浏览器视图全局矩形落在设备像素网格");
        }

        // F3s：侧栏宽落点归整（画布原点祖先链闭环）——写入任意整数，
        // 消费端绑定吸附到单元倍数（拖拽中 pressed 才保持原始值跟手）
        call(selfTest, "setSidebarWidth", 233, {}, 1);
        pump();
        QQuickItem *sb = qobject_cast<QQuickItem *>(
            findNamedObject(window, QStringLiteral("sidebar")));
        const qreal sbw = sb ? sb->property("width").toReal() : -1;
        check(sb && qAbs(sbw / unit - qRound(sbw / unit)) < 1e-6,
              "F3s：侧栏宽落点归整到吸附单元");
        call(selfTest, "setSidebarWidth", 232, {}, 1);
        pump();
    }

    // ---- N1. 回归（用户报障）：多面板时唯一页签拖回自身 sheet → 无操作，其余面板不受扰 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));   // 先分屏成两组
    {
        const QString beforeTree = call(selfTest, "layoutJson").toString();
        const QJsonObject root = layout(selfTest);
        const QString nidR = root["children"].toArray().at(1).toObject()["nid"].toString();
        const QVariantMap gR = call(canvas, "nodeGeom", nidR, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidR, 0,
                   gR["x"].toReal() + gR["w"].toReal() * 0.5,
                   gR["y"].toReal() + gR["h"].toReal() * 0.6);
        check(call(selfTest, "layoutJson").toString() == beforeTree,
              "回归N1：唯一页签落回自身组无操作（不清空其余面板）");
    }

    // ---- N2. 回归：三层树（异轴包裹）清空内层组 → 退化 split 被替身，无残留 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));   // S[G_a, G_b]
    {
        const QString nidL = layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        call(selfTest, "addSheetTo", nidL, QVariant(), 1);     // 左组补一个页签 → 2 个
        const QVariantMap gL = call(canvas, "nodeGeom", nidL, 0, 1).toMap();
        // 垂直轴（下缘）→ 包二元 split，形成三层树
        dragFromTo(canvas, selfTest, nidL, 0,
                   gL["x"].toReal() + gL["w"].toReal() * 0.5,
                   gL["y"].toReal() + gL["h"].toReal() - 10);
        const QJsonObject t3 = layout(selfTest);
        const QJsonArray k3 = t3["children"].toArray();
        check(t3["type"].toString() == "split" && k3.size() == 2
                  && k3.at(0).toObject()["type"].toString() == "split",
              "N2 夹具：三层树就绪");
        // 清空内层组（下缘包裹时原左组在嵌套 split 的孩子 0）→ 拖到 G_b 中央并入
        const QString nidInner = k3.at(0).toObject()["children"].toArray().at(0).toObject()["nid"].toString();
        const QString nidB = k3.at(1).toObject()["nid"].toString();
        const QVariantMap gB = call(canvas, "nodeGeom", nidB, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidInner, 0,
                   gB["x"].toReal() + gB["w"].toReal() * 0.5,
                   gB["y"].toReal() + gB["h"].toReal() * 0.6);
        const QJsonObject t4 = layout(selfTest);
        const QJsonArray k4 = t4["children"].toArray();
        const bool clean = t4["type"].toString() == "split"
            && k4.size() == 2
            && k4.at(0).toObject()["type"].toString() == "tabs"
            && k4.at(1).toObject()["type"].toString() == "tabs"
            && t4["sizes"].toArray().size() == 2;
        check(clean, "回归N2：深层空组折叠后无退化 split 残留");
    }

    // ---- N3. 回归（对齐 Zed）：同轴停靠插兄弟均分；源组消散后剩余成员摊平空间 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));   // S[R1, X1]
    {
        const QString nidR = layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        call(selfTest, "addSheetTo", nidR, QVariant(), 1);     // R1 → 2 页签，拖后不消散
        const QVariantMap gR = call(canvas, "nodeGeom", nidR, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidR, 1,
                   gR["x"].toReal() + 10, gR["y"].toReal() + gR["h"].toReal() * 0.6);
        const QJsonObject t3 = layout(selfTest);
        const QJsonArray k3 = t3["children"].toArray();
        check(t3["type"].toString() == "split" && k3.size() == 3
                  && qAbs(t3["sizes"].toArray().at(0).toDouble() - 1.0 / 3) < 0.01,
              "N3 夹具：同轴停靠插兄弟、整轴均分");
        // 用户场景：拖中间组页签到右侧组左缘 → 源组消散 → 仍三等分铺满
        const QString nidMid = k3.at(0).toObject()["nid"].toString();
        const QVariantMap gX = call(canvas, "nodeGeom", k3.at(2).toObject()["nid"].toString(), 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidMid, 0,
                   gX["x"].toReal() + gX["w"].toReal() * 0.12,
                   gX["y"].toReal() + gX["h"].toReal() * 0.5);
        const QJsonObject t4 = layout(selfTest);
        const QJsonArray k4 = t4["children"].toArray();
        const QVariantMap g0 = call(canvas, "nodeGeom", k4.at(0).toObject()["nid"].toString(), 0, 1).toMap();
        const QVariantMap g1 = call(canvas, "nodeGeom", k4.at(1).toObject()["nid"].toString(), 0, 1).toMap();
        const QVariantMap g2 = call(canvas, "nodeGeom", k4.at(2).toObject()["nid"].toString(), 0, 1).toMap();
        const qreal unitN = canvas->property("snapUnit").toReal();
        const qreal gapN1 = g1["x"].toReal() - (g0["x"].toReal() + g0["w"].toReal());
        const qreal gapN2 = g2["x"].toReal() - (g1["x"].toReal() + g1["w"].toReal());
        check(t4["type"].toString() == "split" && k4.size() == 3
                  && qAbs(g0["w"].toReal() - canvasW / 3) < 2 + unitN
                  && gapN1 > -1e-6 && gapN1 < unitN + 1e-6
                  && gapN2 > -1e-6 && gapN2 < unitN + 1e-6
                  && qAbs(g2["x"].toReal() + g2["w"].toReal()
                          - qRound(canvasW / unitN) * unitN) < 1e-6,
              "回归N3：源组消散仍三等分铺满（Zed 同结果）");
    }

    // ---- S1. 回归：上下分的中缝真实鼠标拖拽（分隔柄必须压在 body 之上可按）----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(canvasW * 0.5, canvasH * 0.85));   // 下缘 → 上下分
    {
        const QString nidA = layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        const QVariantMap gA = call(canvas, "nodeGeom", nidA, 0, 1).toMap();
        const qreal seamY = gA["y"].toReal() + gA["h"].toReal();
        // 按柄的可见细线（8px 柄中心）而非数学边界：分数 dpr 下场景坐标
        // 浮点往返误差会把贴边按压挤出柄外（被 body 吞掉）
        const QPointF seam = canvas->mapToScene(QPointF(canvasW * 0.5, seamY + 4));
        mousePress(window, seam);
        pump();
        qDebug().noquote() << "  [S1] sepDragging after press:"
                           << canvas->property("sepDragging").toBool();
        mouseMove(window, seam + QPointF(0, 30));
        mouseMove(window, seam + QPointF(0, 60));
        pump();
        mouseRelease(window, seam + QPointF(0, 60));
        pump();
        const double s0 = layout(selfTest)["sizes"].toArray().at(0).toDouble();
        check(s0 > 0.53, "回归S1：上下分中缝可拖拽（上组高度增大）");
    }

    // ---- S2. 回归：左右分的中缝真实鼠标拖拽 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));   // 左缘 → 左右分
    {
        const QString nidA = layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        const QVariantMap gA = call(canvas, "nodeGeom", nidA, 0, 1).toMap();
        const qreal seamX = gA["x"].toReal() + gA["w"].toReal();
        // 同 S1：按柄中心（可见细线），避开分数 dpr 的浮点边界
        const QPointF seam = canvas->mapToScene(QPointF(seamX + 4, canvasH * 0.6));
        mousePress(window, seam);
        pump();
        qDebug().noquote() << "  [S2] sepDragging after press:"
                           << canvas->property("sepDragging").toBool();
        mouseMove(window, seam + QPointF(30, 0));
        mouseMove(window, seam + QPointF(60, 0));
        pump();
        mouseRelease(window, seam + QPointF(60, 0));
        pump();
        const double s0 = layout(selfTest)["sizes"].toArray().at(0).toDouble();
        check(s0 > 0.53, "回归S2：左右分中缝可拖拽（左组宽度增大）");
    }

    // ---- S3. 回归：嵌套 split 的上下中缝真实鼠标拖拽 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));   // S[G_a, G_b]
    {
        const QString nidB = layout(selfTest)["children"].toArray().at(1).toObject()["nid"].toString();
        call(selfTest, "addSheetTo", nidB, QVariant(), 1);     // G_b → 2 页签，拖后不消散
        const QVariantMap gB = call(canvas, "nodeGeom", nidB, 0, 1).toMap();
        // G_b 下缘（垂直轴）→ 包裹出嵌套 split v
        dragFromTo(canvas, selfTest, nidB, 0,
                   gB["x"].toReal() + gB["w"].toReal() * 0.5,
                   gB["y"].toReal() + gB["h"].toReal() - 10);
        const QJsonObject t3 = layout(selfTest);
        const QJsonArray k3 = t3["children"].toArray();
        check(k3.at(1).toObject()["type"].toString() == "split"
                  && k3.at(1).toObject()["axis"].toString() == "v",
              "S3 夹具：右列嵌套 split v");
        // 拖嵌套 split 的水平中缝（右列区域内）→ 上组高度增大
        const QJsonArray inner = k3.at(1).toObject()["children"].toArray();
        const QVariantMap gTop = call(canvas, "nodeGeom", inner.at(0).toObject()["nid"].toString(), 0, 1).toMap();
        const qreal seamY = gTop["y"].toReal() + gTop["h"].toReal();
        // 同 S1：按柄中心（可见细线），避开分数 dpr 的浮点边界
        const QPointF seam = canvas->mapToScene(QPointF(gTop["x"].toReal() + gTop["w"].toReal() * 0.5, seamY + 4));
        mousePress(window, seam);
        pump();
        mouseMove(window, seam + QPointF(0, 30));
        mouseMove(window, seam + QPointF(0, 60));
        pump();
        mouseRelease(window, seam + QPointF(0, 60));
        pump();
        const double s0 = layout(selfTest)["children"].toArray().at(1).toObject()
                              ["sizes"].toArray().at(0).toDouble();
        check(s0 > 0.55, "回归S3：嵌套上下分中缝可拖拽（上组高度增大）");
    }

    // ---- W. web 标题上报（属性上报协议首个示范）：页面 <title> → handle → 页签 ----
    {
        call(selfTest, "setup");   // 单组双 web 页签
        const QJsonArray wSheets = layout(selfTest)["sheets"].toArray();
        const QString wId = wSheets.last().toString();
        // body 是 heavy 异步 Loader；常驻层还可能有前序组被搁置画布的 web body，
        // 所以必须按 handle.sheetId 精确定位本 sheet 的 body，找到第一个不算数
        QQuickItem *web = nullptr;
        const bool webReady = waitUntil([&] {
            std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
                if (item->objectName() == QLatin1String("webSheet")) {
                    const QObject *h = item->property("handle").value<QObject *>();
                    if (h && h->property("sheetId").toString() == wId)
                        web = item;
                }
                for (QQuickItem *child : item->childItems())
                    collect(child);
            };
            collect(window->contentItem());
            return web != nullptr;
        });
        if (!webReady) {
            check(false, "W 组夹具：找不到 webSheet（body 未就位）");
        } else {
            // 导航到仓库自带的 qrc 自检夹具页：<title> 与 favicon 确定且离线可达
            call(web, "navigate", QStringLiteral("qrc:///steer/selftest-title/index.html"), QVariant(), 1);
            const QString expected = QStringLiteral("Steer · 自检标题夹具");
            const bool reported = waitUntil([&] {
                return call(selfTest, "sheetTitle", wId, {}, 1).toString() == expected;
            });
            qDebug().noquote() << "  [W] title=" << call(selfTest, "sheetTitle", wId, {}, 1).toString();
            check(reported, "web 标题上报：页面 <title> 经协议写入 handle");
            // 读侧跟随：页签标签文本即上报后的标题
            bool labelFound = false;
            std::function<void(QQuickItem *)> findTabText = [&](QQuickItem *item) {
                if (labelFound)
                    return;
                if (item->objectName() == QLatin1String("tab")) {
                    for (QObject *child : item->findChildren<QObject *>())
                        if (child->property("text").toString() == expected)
                            labelFound = true;
                }
                for (QQuickItem *child : item->childItems())
                    findTabText(child);
            };
            findTabText(window->contentItem());
            check(labelFound, "读侧跟随：页签标签文本即上报后的标题");

            // 图标上报：诊断页 <head> 内联了 data: favicon，同一次导航即可断言
            const bool iconReported = waitUntil([&] {
                return !call(selfTest, "sheetIcon", wId, {}, 1).toString().isEmpty();
            });
            const QString iconUrl = call(selfTest, "sheetIcon", wId, {}, 1).toString();
            check(iconReported && !iconUrl.isEmpty(), "web 图标上报：favicon 经协议写入 handle");
            // 读侧跟随：页签图标 Image 的 source 即上报的 icon
            bool iconFound = false;
            std::function<void(QQuickItem *)> findTabImage = [&](QQuickItem *item) {
                if (iconFound)
                    return;
                if (item->objectName() == QLatin1String("tab")) {
                    for (QObject *child : item->findChildren<QObject *>()) {
                        if (child->property("source").toString() == iconUrl) {
                            iconFound = true;
                            break;
                        }
                    }
                }
                for (QQuickItem *child : item->childItems())
                    findTabImage(child);
            };
            findTabImage(window->contentItem());
            check(iconFound, "读侧跟随：页签图标 Image 即上报的 icon");
        }
    }

    // ---- V. 外壳通道（Q37）：openBrowserWithUrl 复用现有的创建与持久化路径 ----
    {
        // V1/V2. 活动组：新 web sheet 入树、成为活动页签，描述符 params.url 落盘可回读
        call(selfTest, "setupOneWeb");
        const QString vCid = call(selfTest, "activeContainerId").toString();
        const QString vRootNid = layout(selfTest)["nid"].toString();
        const QString vUrl = QStringLiteral("https://example.com/shell-channel?a=1");
        const QString vSheet = call(selfTest, "openBrowserWithUrl", vUrl, {}, 1).toString();
        const QJsonObject vLayout = layout(selfTest);
        const QJsonArray vSheets = vLayout["sheets"].toArray();
        bool vInTree = false;
        for (const QJsonValue &value : vSheets)
            if (value.toString() == vSheet)
                vInTree = true;
        const QJsonObject vActive = QJsonDocument::fromJson(
            call(selfTest, "activeMapJson").toString().toUtf8()).object();
        const bool vActiveOk = vActive[vRootNid].toInt() == vSheets.size() - 1;
        const QJsonObject vPersisted = QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", vCid, {}, 1).toString().toUtf8()).object();
        const QJsonObject vDescriptor = vPersisted["sheets"].toObject().value(vSheet).toObject();
        const QString vPersistedUrl = vDescriptor["params"].toObject().value("url").toString();
        check(!vSheet.isEmpty() && vInTree && vActiveOk,
              "V1 外壳通道：新浏览器 sheet 入树并成为活动页签");
        check(vDescriptor["kind"].toString() == QLatin1String("web") && vPersistedUrl == vUrl,
              "V2 外壳通道：描述符 kind=web 且 params.url 落盘可回读");

        // V3. 关末页签 → 容器自动归档（可逆）：registry 置 archived 位、不再是活动
        // 容器（空画布成为瞬态，自动归档取代了旧的「空画布上 openBrowserWithUrl」场景）
        call(selfTest, "setupOneWeb");
        const QString vAutoCid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "closeOnlySheet");
        pump(200);
        QJsonObject vRegistry;
        {
            QFile regFile(QDir(qEnvironmentVariable("STEER_STATE_ROOT"))
                              .filePath(QStringLiteral("registry.json")));
            if (regFile.open(QIODevice::ReadOnly))
                vRegistry = QJsonDocument::fromJson(regFile.readAll()).object();
        }
        bool vAutoArchived = false;
        for (const QJsonValue &cv : vRegistry["containers"].toArray())
            if (cv.toObject()["id"].toString() == vAutoCid)
                vAutoArchived = cv.toObject()["archived"].toBool();
        check(vAutoArchived && call(selfTest, "activeContainerId").toString() != vAutoCid,
              "V3 关末页签：容器自动归档（registry 置位、不再是活动容器）");

        // V4. 无活动容器：无操作（不铸 sheet、不动布局）
        call(selfTest, "setupOneWeb");
        const QString vBefore = call(selfTest, "layoutJson").toString();
        const QString vNoContainer = call(selfTest, "openBrowserWithoutContainer",
                                          QStringLiteral("https://example.com/none"), {}, 1)
                                         .toString();
        const QString vAfter = call(selfTest, "layoutJson").toString();
        check(vNoContainer.isEmpty() && vBefore == vAfter,
              "V4 外壳通道：无活动容器时 openBrowserWithUrl 无操作");

        // V5. 每链接新页签（issue_3）：关过中间页签后计数回退，铸 id 不得撞
        // 现存页签（撞号会被 ensureSheet 幂等吞掉，旧页签被新 URL 导航走）
        call(selfTest, "setupOneWeb");
        const QString v5Cid = call(selfTest, "activeContainerId").toString();
        const QString v5First = call(selfTest, "firstSheetOfContainer", v5Cid, {}, 1).toString();
        const QString v5KeepUrl = QStringLiteral("https://example.com/keep");
        const QString v5Keep = call(selfTest, "openBrowserWithUrl", v5KeepUrl, {}, 1).toString();
        call(selfTest, "closeSheet", v5First, {}, 1);
        pump(200);
        const bool v5Closed = !call(selfTest, "hasSheet", v5First, {}, 1).toBool();
        const QString v5Fresh = call(selfTest, "openBrowserWithUrl",
                                     QStringLiteral("https://example.com/fresh"), {}, 1)
                                    .toString();
        const QJsonObject v5Persisted = QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", v5Cid, {}, 1).toString().toUtf8()).object();
        const QString v5KeepUrlAfter = v5Persisted["sheets"].toObject().value(v5Keep)
                                           .toObject()["params"].toObject().value("url").toString();
        check(v5Closed && !v5Fresh.isEmpty() && v5Fresh != v5Keep && v5Fresh != v5First
                  && v5KeepUrlAfter == v5KeepUrl,
              "V5 外壳通道：关中间页签后铸新页签不撞现存 id，旧页签 URL 不被劫持");
    }

    // ---- V6. openExternal scheme 白名单（issue_3 边界拍板）：tel/sms 与 mailto
    // 同类通信 scheme 放行（2026-12-04 用户拍板），危险与自定义 scheme 维持拒绝。
    // setUrlHandler 拦截系统拉起：危险 scheme 也挂 handler——白名单若失守能探到
    // 且不拉起外部应用；用完即卸，不泄漏给后续组
    {
        ShellBridge bridge;
        UrlHandlerProbe probe;
        const QStringList schemes = {
            QStringLiteral("http"), QStringLiteral("https"), QStringLiteral("mailto"),
            QStringLiteral("tel"), QStringLiteral("sms"), QStringLiteral("javascript"),
            QStringLiteral("data"), QStringLiteral("file"), QStringLiteral("steer-custom"),
        };
        for (const QString &scheme : schemes)
            QDesktopServices::setUrlHandler(scheme, &probe, "handle");

        const QStringList allowed = {
            QStringLiteral("https://example.com/a?b=1"),
            QStringLiteral("mailto:a@example.invalid"),
            QStringLiteral("tel:+1234567890"),
            QStringLiteral("sms:+1234567890"),
        };
        bool allowOk = true;
        for (const QString &url : allowed)
            allowOk = allowOk && bridge.openExternal(url);
        check(allowOk && probe.received == allowed,
              "V6 白名单：http/https/mailto/tel/sms 放行且交给系统处理");

        const QStringList denied = {
            QStringLiteral("javascript:alert(1)"),
            QStringLiteral("data:text/html,x"),
            QStringLiteral("file:///etc/passwd"),
            QStringLiteral("steer-custom:payload"),
            QStringLiteral("tel:"), QStringLiteral("sms:"), QStringLiteral("mailto:"),
            QStringLiteral("java\tscript:alert(1)"),
            QStringLiteral("example.com/a"),
        };
        const qsizetype before = probe.received.size();
        bool denyOk = true;
        for (const QString &url : denied)
            denyOk = denyOk && !bridge.openExternal(url);
        check(denyOk && probe.received.size() == before,
              "V6 白名单：危险/自定义 scheme、空 path 与混淆引用维持拒绝");

        for (const QString &scheme : schemes)
            QDesktopServices::unsetUrlHandler(scheme);
    }

    // ---- STATUS. 容器行活态（issue #2）：SheetHandle 状态通道 → 侧栏容器行
    // 四列聚合 → 第三行展开。纯 QML 探针：直接写 handle 状态，不依赖后端事件
    // （activity 协议与后端推送的语义由 pi-harness 的 bun test 覆盖）
    {
        call(selfTest, "setupOneWeb");
        const QString cid = call(selfTest, "activeContainerId").toString();
        const QString sid = call(selfTest, "firstSheetOfContainer", cid, {}, 1).toString();
        check(!cid.isEmpty() && !sid.isEmpty(), "STATUS：夹具容器与 sheet 就位");

        const QString persistedBefore =
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString();
        const qint64 stamp = QDateTime::currentMSecsSinceEpoch();
        const QJsonObject active{{"busy", true}, {"unread", true},
                                 {"lastActiveAt", double(stamp)}};
        call(selfTest, "setSheetStatus", sid,
             QString::fromUtf8(QJsonDocument(active).toJson(QJsonDocument::Compact)), 2);
        pump(50);
        const QJsonObject counts = QJsonDocument::fromJson(
            call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8()).object();
        check(counts["runningCount"].toInt() == 1 && counts["unreadCount"].toInt() == 1
                  && counts["errorCount"].toInt() == 0
                  && qint64(counts["lastActiveAt"].toDouble()) == stamp,
              "STATUS：容器行聚合 busy/unread/lastActiveAt");
        const QString persistedAfter =
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString();
        check(persistedBefore == persistedAfter,
              "STATUS：状态聚合不触发 layouts 落盘");

        // 展示态优先级（issue_14）：error > waiting > running——同一 sheet 只进
        // 一个桶；unread 是独立事件沿，不参与互斥
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":true,\"waiting\":true,\"unread\":true}"), 2);
        pump(20);
        const QJsonObject waitingCounts = QJsonDocument::fromJson(
            call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8()).object();
        check(waitingCounts["waitingCount"].toInt() == 1 && waitingCounts["runningCount"].toInt() == 0
                  && waitingCounts["unreadCount"].toInt() == 1,
              "STATUS：waiting 压过 running（阻塞待答不算在跑），unread 并列");
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":true,\"waiting\":true,\"failed\":true}"), 2);
        pump(20);
        const QJsonObject errorCounts = QJsonDocument::fromJson(
            call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8()).object();
        check(errorCounts["errorCount"].toInt() == 1 && errorCounts["waitingCount"].toInt() == 0
                  && errorCounts["runningCount"].toInt() == 0,
              "STATUS：error 压过 waiting/running（红点语义不变）");
        // clearing：应答退休后回 running（busy 仍真、waiting/failed 已灭）
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":true}"), 2);
        pump(20);
        const QJsonObject clearedCounts = QJsonDocument::fromJson(
            call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8()).object();
        check(clearedCounts["runningCount"].toInt() == 1 && clearedCounts["waitingCount"].toInt() == 0
                  && clearedCounts["errorCount"].toInt() == 0,
              "STATUS：clearing 后回 running（waiting/error 同帧回落）");

        // 行高固定两行、状态行常显：有计数时分段点亮且行高不变，
        // 清零后分段熄灭、行高依旧（SidebarContainerRow 独立探针）
        call(selfTest, "setStatusProbe",
             QStringLiteral("{\"running\":1,\"waiting\":1,\"unread\":1,\"error\":1}"), {}, 1);
        pump(20);
        const QJsonObject expanded = QJsonDocument::fromJson(
            call(selfTest, "statusProbeJson").toString().toUtf8()).object();
        check(expanded["height"].toInt() == 46 && expanded["runningShown"].toBool()
                  && expanded["waitingShown"].toBool()
                  && expanded["unreadShown"].toBool() && expanded["errorShown"].toBool()
                  && expanded["spinnerVariant"].toString() == QLatin1String("error"),
              "STATUS：行高恒两行（46）且计数分段点亮；spinner 变体 error 优先");
        // issue_5：数量裸数字无「+」前缀（running/waiting/unread/error 四处）
        check(expanded["runningText"].toString() == QLatin1String("1")
                  && expanded["waitingText"].toString() == QLatin1String("1")
                  && expanded["unreadText"].toString() == QLatin1String("1")
                  && expanded["errorText"].toString() == QLatin1String("1"),
              "STATUS：计数 label 裸数字无「+」前缀（issue_5）");
        // issue_5 不变量：未读=空心蓝圈（info 描边）/ 错误=实心红点；
        // 四格四色直角 icon 为身份色，不承担状态语义
        check(expanded["unreadHollow"].toBool() && expanded["unreadRingInfo"].toBool()
                  && expanded["errorSolid"].toBool(),
              "STATUS：未读空心蓝圈 / 错误实心红点不变量（issue_5）");
        check(expanded["iconQuadsOk"].toBool(),
              "STATUS：sheets icon 四格四色直角身份色（issue_5）");
        call(selfTest, "setStatusProbe",
             QStringLiteral("{\"running\":1,\"waiting\":1}"), {}, 1);
        pump(20);
        const QJsonObject waitPriority = QJsonDocument::fromJson(
            call(selfTest, "statusProbeJson").toString().toUtf8()).object();
        check(waitPriority["spinnerVariant"].toString() == QLatin1String("waiting"),
              "STATUS：spinner 变体 waiting 压过 working");
        call(selfTest, "setStatusProbe",
             QStringLiteral("{\"running\":0,\"waiting\":0,\"unread\":0,\"error\":0}"), {}, 1);
        pump(20);
        const QJsonObject collapsed = QJsonDocument::fromJson(
            call(selfTest, "statusProbeJson").toString().toUtf8()).object();
        check(collapsed["height"].toInt() == 46 && !collapsed["runningShown"].toBool()
                  && !collapsed["waitingShown"].toBool()
                  && !collapsed["unreadShown"].toBool() && !collapsed["errorShown"].toBool()
                  && collapsed["spinnerVariant"].toString() == QLatin1String("working"),
              "STATUS：计数清零后分段熄灭、行高不变，spinner 回 working");

        // 页签琥珀点（issue_14）：handle.waiting 驱动 tabWaitingDot 显形，
        // 清零即灭（真实 TabGroup 委托，非独立探针）
        call(selfTest, "setSheetStatus", sid, QStringLiteral("{\"waiting\":true}"), 2);
        pump(50);
        QQuickItem *waitingDot = findItem(window->contentItem(), QStringLiteral("tabWaitingDot"));
        check(waitingDot && waitingDot->isVisible(),
              "STATUS：待答页签琥珀点显形（tabWaitingDot）");
        call(selfTest, "setSheetStatus", sid, QStringLiteral("{}"), 2);
        pump(50);
        waitingDot = findItem(window->contentItem(), QStringLiteral("tabWaitingDot"));
        check(!waitingDot || !waitingDot->isVisible(),
              "STATUS：应答退休后琥珀点熄灭");

        // 复位 handle，避免复活后的容器带着红点/未读进入后续用例
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":false,\"waiting\":false,\"unread\":false,\"failed\":false,\"lastActiveAt\":0}"),
             2);
        pump(20);
    }

    // ---- PJ. 项目软删除（issue #1）：确认前不动资源，确认后对项目内全部 sheet
    // 走一次 kind-blind 终止 drain → registry 归档容器 + projects 标记 deleted；
    // membership/布局保留，侧栏不再渲染（issue #9），同名同目录可再建
    {
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        const QString projDir = QDir(stateRoot).filePath(QStringLiteral("pj-fixture"));
        QDir().mkpath(projDir);

        const auto readObj = [](const QString &path) {
            QFile file(path);
            if (!file.open(QIODevice::ReadOnly))
                return QJsonObject{};
            return QJsonDocument::fromJson(file.readAll()).object();
        };
        const auto liveIds = [&](const QString &projectId) {
            QStringList ids;
            const QJsonArray arr = QJsonDocument::fromJson(
                call(selfTest, "projectLiveContainerIdsJson", projectId, {}, 1)
                    .toString().toUtf8()).array();
            for (const QJsonValue &v : arr)
                ids << v.toString();
            return ids;
        };
        const auto sidebarRows = [&]() {
            QQuickItem *sidebar = findItem(window->contentItem(), QStringLiteral("sidebar"));
            return sidebar ? callList(sidebar, QStringLiteral("buildRows")) : QVariantList{};
        };
        const auto hasProjectRow = [&](const QString &projectId) {
            for (const QVariant &row : sidebarRows()) {
                const QVariantMap m = row.toMap();
                if (m.value("type").toString() == QLatin1String("project")
                    && m.value("path").toString() == projectId)
                    return true;
            }
            return false;
        };

        const QJsonObject created = QJsonDocument::fromJson(
            call(selfTest, "createProject", QStringLiteral("PJ 夹具项目"), projDir, 2)
                .toString().toUtf8()).object();
        const QString pid = created["id"].toString();
        check(!pid.isEmpty() && created["error"].toString().isEmpty(),
              "PJ1：创建项目");

        call(selfTest, "createContainerWithPage", pid, QStringLiteral("web"), 2);
        call(selfTest, "createContainerWithPage", pid, QStringLiteral("web"), 2);
        const QStringList cids = liveIds(pid);
        check(cids.size() == 2, "PJ2：项目下两个容器（侧栏活动列表）");

        // 先走一遍取消：确认框只是待决请求，不发起 drain、不动容器
        call(selfTest, "removeProject", pid, {}, 1);
        const QJsonObject pending = QJsonDocument::fromJson(
            call(selfTest, "pendingProjectRemovalJson").toString().toUtf8()).object();
        check(pending["id"].toString() == pid
                  && pending["containerIds"].toArray().size() == 2
                  && pending["sheetIds"].toArray().size() == 2,
              "PJ3：移除先弹项目级确认（项目名 + 容器数 + sheet 集合）");
        call(selfTest, "cancelProjectRemoval");
        const QJsonObject beforeRow = QJsonDocument::fromJson(
            call(selfTest, "projectRowJson", pid, {}, 1).toString().toUtf8()).object();
        check(liveIds(pid).size() == 2 && !beforeRow["deleted"].toBool(),
              "PJ3b：取消确认后容器与项目原样");

        call(selfTest, "removeProject", pid, {}, 1);
        call(selfTest, "confirmProjectRemoval");
        pump(100);

        const QJsonObject afterRow = QJsonDocument::fromJson(
            call(selfTest, "projectRowJson", pid, {}, 1).toString().toUtf8()).object();
        check(liveIds(pid).isEmpty()
                  && call(selfTest, "isArchived", cids.value(0), {}, 1).toBool()
                  && call(selfTest, "isArchived", cids.value(1), {}, 1).toBool(),
              "PJ4：确认后容器级联归档（活动列表摘行、归档数据补行）");
        check(afterRow["deleted"].toBool()
                  && afterRow["deletedAt"].toVariant().toLongLong() > 0,
              "PJ5：项目行带 deleted/deletedAt 角色");

        const QJsonObject registry = readObj(QDir(stateRoot).filePath(QStringLiteral("registry.json")));
        bool registryArchived = true;
        for (const QString &cid : cids) {
            bool found = false;
            for (const QJsonValue &cv : registry["containers"].toArray()) {
                const QJsonObject c = cv.toObject();
                if (c["id"].toString() == cid) {
                    found = true;
                    registryArchived = registryArchived && c["archived"].toBool();
                }
            }
            registryArchived = registryArchived && found;
        }
        check(registryArchived, "PJ6：registry 归档该项目全部容器");

        const QJsonObject projectsFile = readObj(
            QDir(stateRoot).filePath(QStringLiteral("projects.json")));
        const QJsonObject membership = projectsFile["membership"].toObject();
        bool membershipKept = true;
        for (const QString &cid : cids)
            membershipKept = membershipKept && membership.value(cid).toString() == pid;
        bool projectDeleted = false;
        for (const QJsonValue &pv : projectsFile["projects"].toArray()) {
            const QJsonObject p = pv.toObject();
            if (p["id"].toString() == pid)
                projectDeleted = p["deleted"].toBool();
        }
        bool layoutsKept = true;
        for (const QString &cid : cids) {
            layoutsKept = layoutsKept
                && QFileInfo::exists(QDir(stateRoot).filePath(
                    QStringLiteral("layouts/") + cid + QStringLiteral(".json")));
        }
        check(projectDeleted && membershipKept && layoutsKept,
              "PJ7：projects.json 标记 deleted，membership 与布局文件保留");

        bool projectRowVisible = false;
        bool archivedRowVisible = false;
        for (const QVariant &row : sidebarRows()) {
            const QVariantMap m = row.toMap();
            if (m.value("type").toString() == QLatin1String("project")
                && m.value("path").toString() == pid)
                projectRowVisible = true;
            if (m.value("type").toString() == QLatin1String("container")
                && cids.contains(m.value("containerId").toString()))
                archivedRowVisible = true;
        }
        check(!projectRowVisible && !archivedRowVisible,
              "PJ8：Sidebar 不渲染已删除项目与已归档容器（issue #9）");

        // 同名同目录再建：id 追加、不冲突；新项目照常渲染并可挂容器
        const QJsonObject recreated = QJsonDocument::fromJson(
            call(selfTest, "createProject", QStringLiteral("PJ 夹具项目"), projDir, 2)
                .toString().toUtf8()).object();
        const QString pid2 = recreated["id"].toString();
        if (!pid2.isEmpty())
            call(selfTest, "createContainerWithPage", pid2, QStringLiteral("web"), 2);
        check(!pid2.isEmpty() && pid2 != pid && recreated["error"].toString().isEmpty()
                  && hasProjectRow(pid2) && !hasProjectRow(pid)
                  && liveIds(pid2).size() == 1,
              "PJ9：同名同目录可再建（新 id、侧栏渲染新项目）");
        check(call(selfTest, "isArchived", cids.value(0), {}, 1).toBool(),
              "PJ10：旧项目容器保持归档（可回溯，不因再建而复活）");
    }

    // ---- PJ-ROOTS. 多根项目（PR multi-root）：createProject 多根签名落盘
    // roots 数组（恰一 primary、先到先得去重、零声明首根顶上），行投影
    // path=主根，新容器 cwd 快照取主根。旧单根文件的读侧兼容投影在 X 组
    {
        const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        const QString rootA = QDir(stateRoot).filePath(QStringLiteral("roots-fixture-a"));
        const QString rootB = QDir(stateRoot).filePath(QStringLiteral("roots-fixture-b"));
        QDir().mkpath(rootA);
        QDir().mkpath(rootB);

        const auto readObj = [](const QString &path) {
            QFile file(path);
            if (!file.open(QIODevice::ReadOnly))
                return QJsonObject{};
            return QJsonDocument::fromJson(file.readAll()).object();
        };
        // rootsDraft JSON 序列化器（与 ProjectDialog 传给 createProject 的形状一致）
        const auto rootsJson = [](std::initializer_list<QJsonObject> roots) {
            QJsonArray arr;
            for (const QJsonObject &r : roots)
                arr.append(r);
            return QString::fromUtf8(QJsonDocument(arr).toJson(QJsonDocument::Compact));
        };

        // 1) 双根、主根在次位：落盘恰一 primary=次位；返回记录 path=主根
        const QJsonObject created = QJsonDocument::fromJson(
            call(selfTest, "createProjectRoots", QStringLiteral("多根夹具"),
                  rootsJson({
                      QJsonObject{{"path", rootA}, {"primary", false}},
                      QJsonObject{{"path", rootB}, {"primary", true}},
                  }),
                  2)
                .toString()
                .toUtf8())
                               .object();
        const QString pid = created["id"].toString();
        check(!pid.isEmpty() && created["error"].toString().isEmpty(),
              "PJROOTS1：多根创建落盘");
        const QJsonArray recRoots = created["roots"].toArray();
        check(created["path"].toString() == rootB && recRoots.size() == 2
                  && recRoots.at(0).toObject()["path"].toString() == rootA
                  && !recRoots.at(0).toObject()["primary"].toBool()
                  && recRoots.at(1).toObject()["path"].toString() == rootB
                  && recRoots.at(1).toObject()["primary"].toBool(),
              "PJROOTS2：记录投影 path=主根（primary 是属性不是列表位置）");

        bool diskOk = false;
        {
            const QJsonArray diskProjects = readObj(QDir(stateRoot).filePath(
                                                        QStringLiteral("projects.json")))
                                                 ["projects"].toArray();
            int primaryCount = 0;
            QString diskPrimaryPath;
            for (const QJsonValue &pv : diskProjects) {
                const QJsonObject p = pv.toObject();
                if (p["id"].toString() != pid)
                    continue;
                const QJsonArray roots = p["roots"].toArray();
                for (const QJsonValue &rv : roots) {
                    const QJsonObject r = rv.toObject();
                    if (r["primary"].toBool()) {
                        primaryCount++;
                        diskPrimaryPath = r["path"].toString();
                    }
                }
                diskOk = roots.size() == 2 && primaryCount == 1
                    && diskPrimaryPath == rootB;
            }
        }
        check(diskOk, "PJROOTS3：projects.json roots 数组恰一 primary（次位）");

        const QJsonObject row = QJsonDocument::fromJson(
            call(selfTest, "projectRowJson", pid, {}, 1).toString().toUtf8()).object();
        check(row["path"].toString() == rootB
                  && row["roots"].toArray().size() == 2,
              "PJROOTS4：侧栏行携带 roots 且 path=主根（restore 链路同款投影）");

        // 2) 容器 cwd 快照取主根
        call(selfTest, "createContainerWithPage", pid, QStringLiteral("web"), 2);
        const QJsonArray cidsArr = QJsonDocument::fromJson(
            call(selfTest, "projectLiveContainerIdsJson", pid, {}, 1)
                .toString().toUtf8()).array();
        const QString cid = cidsArr.at(0).toString();
        check(!cid.isEmpty()
                  && call(selfTest, "containerCwd", cid, {}, 1).toString() == rootB,
              "PJROOTS5：新容器 cwd 快照取主根");

        // 3) 去重 + 恰一 primary 收口：重复路径先到先得、多声明取先
        const QJsonObject deduped = QJsonDocument::fromJson(
            call(selfTest, "createProjectRoots", QStringLiteral("去重夹具"),
                  rootsJson({
                      QJsonObject{{"path", rootA}, {"primary", true}},
                      QJsonObject{{"path", rootA}, {"primary", false}},
                      QJsonObject{{"path", rootB}, {"primary", true}},
                  }),
                  2)
                .toString()
                .toUtf8())
                                        .object();
        const QString pid2 = deduped["id"].toString();
        const QJsonArray dedupRoots = deduped["roots"].toArray();
        check(!pid2.isEmpty() && deduped["error"].toString().isEmpty()
                  && dedupRoots.size() == 2
                  && dedupRoots.at(0).toObject()["path"].toString() == rootA
                  && dedupRoots.at(0).toObject()["primary"].toBool()
                  && dedupRoots.at(1).toObject()["primary"].toBool() == false
                  && deduped["path"].toString() == rootA,
              "PJROOTS6：重复路径先到先得去重、primary 多声明取先");

        // 4) 全部零声明：首根顶上
        const QJsonObject noFlags = QJsonDocument::fromJson(
            call(selfTest, "createProjectRoots", QStringLiteral("零声明夹具"),
                  rootsJson({
                      QJsonObject{{"path", rootA}},
                      QJsonObject{{"path", rootB}},
                  }),
                  2)
                .toString()
                .toUtf8())
                                        .object();
        const QJsonArray noFlagRoots = noFlags["roots"].toArray();
        check(noFlags["path"].toString() == rootA && noFlagRoots.size() == 2
                  && noFlagRoots.at(0).toObject()["primary"].toBool()
                  && !noFlagRoots.at(1).toObject()["primary"].toBool(),
              "PJROOTS7：primary 零声明首根顶上");

        // 清夹具目录（roots-fixture-* 是空目录，直接删）
        QDir(stateRoot).rmdir(QStringLiteral("roots-fixture-a"));
        QDir(stateRoot).rmdir(QStringLiteral("roots-fixture-b"));
    }

    // ---- P. Pi 会话桥：经真实管道（宿主 ↔ 测试桩）验证路由与控制面 ----
    // 可选的 T 组（退出路径）：STEER_SELFTEST_QUIT_OPEN=1 时，最后一组的末尾不关
    // 会话页，带着它走正常退出，见 quitWithSheetOpen()。同设真实后端时留给 R 组
    const bool runReal = qEnvironmentVariableIsSet("STEER_SELFTEST_REAL_HARNESS");
    const bool quitOpen = qEnvironmentVariableIsSet("STEER_SELFTEST_QUIT_OPEN");

    // 单例以 QML 引擎创建的那份为准（带默认构造的 QML_SINGLETON 不走 create()）
    PiSessionLink *link = qobject_cast<PiSessionLink *>(
        call(selfTest, "piLink").value<QObject *>());
    if (!link) {
        check(false, "P 组夹具：拿不到 PiSessionLink 单例");
        return 1;
    }

    // P 组把登录 shell 换成 zsh 做夹具，R 组之前还原
    const QByteArray shellBefore = qgetenv("SHELL");

    {
        // 桩进程懒启动，此刻指定未晚；路径用 CMake 注入的源码树路径拼出
        qputenv("STEER_PI_HARNESS",
                QByteArrayLiteral(STEER_SOURCE_DIR) + QByteArrayLiteral("/script/stub-pi-harness.mjs"));

        // B1 夹具。登录 shell 固定用 zsh，ZDOTDIR 指向临时目录：登录 shell（-l）
        // 改读 $ZDOTDIR/.zprofile，交互探测（-i）找 $ZDOTDIR/.zshrc 不存在即跳过，
        // 用户真实配置不掺和（里面有真凭据）。登录环境每个进程只解析一次，
        // 必须在第一次拉起后端之前设好。两个目录键取缺省值，断言才写得死
        qunsetenv("STEER_PI_NO_LOGIN_ENV");
        qunsetenv("STEER_STATE_ROOT");
        qunsetenv("STEER_PI_AGENT_DIR");
        qputenv("SHELL", QByteArrayLiteral("/bin/zsh"));
        const QString zdir = QDir::tempPath()
            + QStringLiteral("/steer-selftest-zdotdir-%1").arg(QCoreApplication::applicationPid());
        QDir().mkpath(zdir);
        QDir().mkpath(zdir + QStringLiteral("/fixture-bin"));
        {
            QFile zprofile(zdir + QStringLiteral("/.zprofile"));
            if (zprofile.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
                zprofile.write(QStringLiteral(
                                   "export PATH=\"%1:$PATH\"\n"
                                   "export http_proxy=\"http://fixture-proxy:3128\"\n"
                                   "export ALL_PROXY=\"socks5://fixture-all-proxy:1080\"\n"
                                   // 代理名单之外的变量也要带过去：凭据就是这一类
                                   "export STEER_FIXTURE_TOKEN=\"fixture-token-7f3a\"\n"
                                   // 值里有等号、空格、换行，都不能解析错位
                                   "export STEER_FIXTURE_EQ=\"left=right\"\n"
                                   "export STEER_FIXTURE_SPACE=\"a b c\"\n"
                                   "export STEER_FIXTURE_LINES=$'line1\\nline2'\n"
                                   // 应用环境里也有这个变量：以登录 shell 为准
                                   "export STEER_FIXTURE_BOTH=\"from-login-shell\"\n"
                                   // 这些不该被登录环境改写
                                   "export PI_CODING_AGENT_DIR=\"/fixture/agent-must-not-apply\"\n"
                                   "export STEER_STATE_DIR=\"/fixture/state-must-not-apply\"\n"
                                   "export XDG_RUNTIME_DIR=\"/fixture/xdg-must-not-apply\"\n")
                                   .arg(zdir + QStringLiteral("/fixture-bin"))
                                   .toUtf8());
            }
        }
        qputenv("ZDOTDIR", zdir.toUtf8());
        // 应用环境里的预置值：登录 shell 没有另外设置的变量保持应用的值
        //（https_proxy），两边都有的以登录 shell 为准（STEER_FIXTURE_BOTH）。
        // 代理名先清空，免得启动自检的终端里带着真代理混进来
        for (const char *name : {"http_proxy", "https_proxy", "all_proxy", "no_proxy",
                                 "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"})
            qputenv(name, "");
        qputenv("https_proxy", "http://app-preset:8888");
        qputenv("STEER_FIXTURE_BOTH", "from-app");

    // ---- Y. 不驱逐 × 快照回场：容器切换永不终止工作、永不卸载 body——
    // 7 个容器（1 auto 会话 + 6 web）全部常驻；往返回场 web 页签 kind 不落
    // 占位、会话桥持续登记（body 从未销毁，无需重新 open），未挂门的页签
    // 不因回场误挂门
    {
        QString sessCid, sessSheet, webCid, webSheet;
        for (int i = 0; i < 7; i++) {
            if (i == 0)
                call(selfTest, "setupSession");   // 容器 1：auto 会话
            else
                call(selfTest, "setupOneWeb");    // 容器 2~7：web
            if (i == 0) {
                sessCid = call(selfTest, "activeContainerId").toString();
                sessSheet = layout(selfTest)["sheets"].toArray().at(0).toString();
            } else if (i == 1) {
                webCid = call(selfTest, "activeContainerId").toString();
                webSheet = layout(selfTest)["sheets"].toArray().at(0).toString();
            }
        }
        // 第 7 个容器入列后，前两个容器的 body 仍常驻（无逐出）
        const bool kept = waitUntil([&] {
            const QJsonArray openArr = QJsonDocument::fromJson(
                call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
            return openArr.contains(sessSheet) && openArr.contains(webSheet);
        });
        check(kept, "Y 组夹具：7 容器，前两个容器 body 仍常驻（不驱逐）");
        // 会话桥基线：记下实例指针，回场后断言同一实例（body 从未销毁的强证据）
        PiSessionLink *linkY = qobject_cast<PiSessionLink *>(
            call(selfTest, "piLink").value<QObject *>());
        const QString sessSid = sessSheet.mid(qstrlen("session:"));
        PiSessionBridge *bridgeBefore = nullptr;
        const bool bridgeUp = linkY && waitUntil([&] {
            bridgeBefore = linkY->bridgeFor(sessSid);
            return bridgeBefore != nullptr;
        });
        check(bridgeUp, "Y 组夹具：会话桥已登记");
        // 回场 1：web 页签句柄持续登记——kind 不落兜底占位、未挂门的不误挂
        call(selfTest, "openContainerById", webCid, {}, 1);
        const bool webBack = waitUntil([&] {
            return call(selfTest, "sheetKind", webSheet, {}, 1).toString()
                == QLatin1String("web");
        });
        check(webBack && call(selfTest, "sheetGated", webSheet, {}, 1) == QVariant(false),
              "不驱逐回场：web 句柄持续登记（kind 不落占位），未挂门的页签不误挂门");
        // 回场 2：会话桥同一实例持续登记——body 从未销毁，桥无需重新登记
        call(selfTest, "openContainerById", sessCid, {}, 1);
        const bool sessKept = linkY && linkY->bridgeFor(sessSid) == bridgeBefore;
        check(sessKept, "不驱逐回场：会话桥同一实例持续登记（body 从未销毁）");
        // 再往返一次：body 仍全部常驻
        call(selfTest, "openContainerById", webCid, {}, 1);
        call(selfTest, "openContainerById", sessCid, {}, 1);
        const bool stillKept = waitUntil([&] {
            const QJsonArray openArr = QJsonDocument::fromJson(
                call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
            return openArr.contains(sessSheet) && openArr.contains(webSheet);
        });
        check(stillKept, "不驱逐：往返切换，body 仍全部常驻");
    }

        // P0. auto 装载即建立会话：PiSessionSheet 在 body 创建时直调 open（幂等），
        // 不等视图加载。同组补一个 web 页签——新实例化页签自动激活，会话页随即
        // 退居后台（place=1、shown=false、视图卸载），但会话已在后端建立：
        // 「不在第一屏也真实 reload」（docs/canvas-persistence.md）。判据取控制
        // 应答里对 open 的 ok（桩只应答真实收到的 open）
        QList<QVariantMap> p0Replies;
        const ScopedConnection p0Guard(QObject::connect(
            link, &PiSessionLink::controlReply, selfTest,
            [&p0Replies](const QVariantMap &reply) { p0Replies.append(reply); }));
        call(selfTest, "setupSession");
        const QString sid0 = layout(selfTest)["sheets"].toArray().at(0).toString();
        const QString piSid0 = sid0.startsWith(QLatin1String("session:"))
                                   ? sid0.mid(qstrlen("session:")) : QString();
        call(selfTest, "addSheetTo", call(selfTest, "activeNid").toString(), QVariant(), 1);
        const bool bgEstablished = waitUntil([&] {
            for (const QVariantMap &m : std::as_const(p0Replies))
                if (m.value("op").toString() == QLatin1String("open") && m.value("ok").toBool()
                    && m.value("id").toString() == piSid0)
                    return true;
            return false;
        }, 15000);
        check(bgEstablished && call(selfTest, "sheetGated", sid0, {}, 1) == QVariant(false),
              "auto 装载：会话页退居后台仍建立会话（open 应答 ok，且不挂恢复门）");

        // P1 夹具：再来一个会话 sheet（上一个已关），等桥登记
        call(selfTest, "setupSession");
        // 页面冒烟探针要在页面 JS 开始执行前挂上：web-app 的 body Loader 是
        // 异步的，视图一出现就挂——此刻渲染进程刚拿到导航，页面脚本还没跑
        const bool viewReady = waitUntil([&] {
            return findItem(window->contentItem(), "piSessionWebView") != nullptr;
        });
        QQuickItem *webView = findItem(window->contentItem(), "piSessionWebView");
        if (viewReady && webView)
            call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(webView), {}, 1);
        const QJsonObject sessRoot = layout(selfTest);
        const QString sheetId = sessRoot["sheets"].toArray().at(0).toString();
        const QString piSid = sheetId.startsWith(QLatin1String("session:"))
                                  ? sheetId.mid(qstrlen("session:")) : QString();
        check(sheetId.startsWith(QLatin1String("session:")) && piSid.size() == 36
                  && call(selfTest, "sheetKind", sheetId, {}, 1).toString() == QLatin1String("session"),
              "实例化 session：id 形如 session:<uuid> 且 kind 为 session");

        // SheetHost 常驻层持有该 sheet，桥已向 PiSessionLink 登记（路由表非空）。
        // web-app 是重载，Loader 异步创建，等桥登记完
        const bool frameReady = waitUntil([&] {
            return link->bridgeFor(piSid) != nullptr;
        });
        PiSessionBridge *bridge = link->bridgeFor(piSid);
        QStringList openIds;
        const QJsonArray openArr = QJsonDocument::fromJson(
            call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
        for (const QJsonValue &v : openArr)
            openIds << v.toString();
        check(frameReady && bridge != nullptr && openIds.contains(sheetId),
              "SheetHost 常驻层出现会话 sheet，桥已登记路由表");

        // 外壳通道：同一个 WebChannel 里除 piSession 外还要登记 shell（Q37）。
        // 探针在 PiSessionSheet.qml 里读 registeredObjects 的 WebChannel.id
        //（附件属性只在 QML 侧合法）；页面侧没有把 channel 实例暴露给脚本，
        // 所以这里不做 channel.objects.shell 的页面断言——缺口见交付报告
        QQuickItem *sheetBody = nullptr;
        const bool shellChannelReady = waitUntil([&] {
            std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
                if (item->objectName() == QLatin1String("piSessionSheet")
                    && item->property("sheetId").toString() == sheetId)
                    sheetBody = item;
                for (QQuickItem *child : item->childItems())
                    collect(child);
            };
            collect(window->contentItem());
            return sheetBody != nullptr;
        });
        QStringList channelIds;
        if (shellChannelReady) {
            const QJsonArray ids = QJsonDocument::fromJson(
                call(sheetBody, "registeredChannelIds").toString().toUtf8()).array();
            for (const QJsonValue &id : ids)
                channelIds << id.toString();
        }
        qDebug().noquote() << "  [V] channelReady=" << shellChannelReady
                           << "ids=" << channelIds;
        check(shellChannelReady && channelIds.contains(QLatin1String("piSession"))
                  && channelIds.contains(QLatin1String("shell")),
              "外壳通道：WebChannel 同时登记 piSession 与 shell（WebChannel.id 探针）");

        // 入口：能新建页面的地方共三处——侧栏项目行的「+」、页签条的「+」、空容器页
        // ——每一处都要有「对话」。页签条的「+」要已有页签才显示，只靠它等于没有
        // 入口，第一版就漏在这里。菜单项声明在 QML 里，按名字查对象即可，不用模拟鼠标
        {
            const QString dialog = QStringLiteral("对话");
            QSet<QObject *> menus;
            // 常规位置：从窗口的 QObject 树找
            for (QObject *object : window->findChildren<QObject *>()) {
                if (object->objectName().startsWith(QLatin1String("newSheetMenu.")))
                    menus.insert(object);
            }
            // 页签组是 Repeater 的委托，QObject 父链不在窗口之下，要沿视觉树找
            std::function<void(QQuickItem *)> walkVisualTree = [&](QQuickItem *item) {
                for (QObject *object : item->findChildren<QObject *>()) {
                    if (object->objectName().startsWith(QLatin1String("newSheetMenu.")))
                        menus.insert(object);
                }
                for (QQuickItem *child : item->childItems())
                    walkVisualTree(child);
            };
            walkVisualTree(window->contentItem());

            auto menusNamed = [&](const QString &suffix) -> QList<QObject *> {
                QList<QObject *> out;
                for (QObject *menu : std::as_const(menus)) {
                    if (menu->objectName().endsWith(suffix))
                        out.append(menu);
                }
                return out;
            };
            // 菜单里能按 label 找到一项（text 是 MenuItem、label 是 ActionButton）
            auto offersLabel = [&](QObject *menu, const QString &label) {
                for (QObject *item : menu->children()) {
                    if (item->property("text").toString() == label
                            || item->property("label").toString() == label)
                        return true;
                }
                return false;
            };
            // 每处至少要有一个实例；页签条那处每个页签组各有一份，都要有。
            // 逐 kind 覆盖：对话与 thinking 一样三处缺一不可
            bool missing = false;
            for (const QString label : {QStringLiteral("对话"), QStringLiteral("Thinking")}) {
                for (const char *suffix : {".sidebar", ".tabGroup"}) {
                    const QList<QObject *> found = menusNamed(QLatin1String(suffix));
                    if (found.isEmpty()) {
                        missing = true;
                        qDebug().noquote() << "    [入口诊断] 界面上没有 newSheetMenu" << suffix;
                    }
                    for (QObject *menu : found) {
                        if (offersLabel(menu, label))
                            continue;
                        missing = true;
                        qDebug().noquote() << "    [入口诊断]" << menu->objectName()
                                           << "里没有「" << label << "」";
                    }
                }
            }
            const QList<QObject *> emptyState =
                window->findChildren<QObject *>(QLatin1String("newSheetMenu.emptyState.chat"));
            const bool emptyStateHasDialog =
                emptyState.size() == 1
                && emptyState.first()->property("label").toString() == QStringLiteral("新建对话");
            const QList<QObject *> emptyStateThinking =
                window->findChildren<QObject *>(QLatin1String("newSheetMenu.emptyState.thinking"));
            const bool emptyStateHasThinking =
                emptyStateThinking.size() == 1
                && emptyStateThinking.first()->property("label").toString()
                    == QStringLiteral("新建 Thinking");
            check(!missing && emptyStateHasDialog,
                  "入口：侧栏「+」、页签条「+」、空容器页都能新建「对话」");
            check(!missing && emptyStateHasThinking,
                  "入口：侧栏「+」、页签条「+」、空容器页都能新建 Thinking");
        }

        QVariantList gotLines;
        QList<QVariantMap> replies;
        ScopedConnection gotLinesGuard;
        if (bridge) {
            gotLinesGuard = ScopedConnection(QObject::connect(
                bridge, &PiSessionBridge::lineReceived, selfTest,
                [&gotLines](const QString &line) { gotLines.append(line); }));
        }
        // 连接挂在进程级单例上：R 组的 hello/open/close 应答会一路发过来，
        // 记录器必须随本块结束而断开
        const ScopedConnection repliesGuard(QObject::connect(
            link, &PiSessionLink::controlReply, selfTest,
            [&replies](const QVariantMap &reply) { replies.append(reply); }));

        // 控制应答归宿主自己处理：hello 有结果（首次命令触发登录环境异步解析
        // + 拉起，解析最多等 10 秒，这里留足余量）。拉起时宿主已自动先发过一行
        // hello（B3），这条显式 hello 是第二次握手
        link->hello();
        const bool helloOk = waitUntil([&] {
            for (const QVariantMap &m : std::as_const(replies))
                if (m.value("op").toString() == "hello" && m.value("ok").toBool()
                    && !m.value("piVersion").toString().isEmpty())
                    return true;
            return false;
        }, 15000);
        check(helloOk && link->piVersion() == "stub-0.0.1" && link->protocolVersion() == 2,
              "控制应答由 PiSessionLink 处理：hello ok 且 piVersion 已暴露");

        // B1. 登录 shell 的环境整份盖到后端的环境上（对标 VS Code）。桩把它看到
        // 的环境按 [stub-env] 键=值 打到 stderr，这里逐条对规则
        const QStringList stubEnvLines = link->stderrTail().split(u'\n');
        const auto envLine = [&stubEnvLines](const QString &keyValue) {
            const QString want = QStringLiteral("[stub-env] ") + keyValue;
            return stubEnvLines.contains(want);
        };
        const bool loginEnvApplied =
            [&stubEnvLines, &zdir] {
                const QString prefix = QStringLiteral("[stub-env] PATH=%1/fixture-bin:").arg(zdir);
                for (const QString &line : stubEnvLines)
                    if (line.startsWith(prefix))
                        return true;
                return false;
            }()
            && envLine(QStringLiteral("http_proxy=http://fixture-proxy:3128"))
            && envLine(QStringLiteral("ALL_PROXY=socks5://fixture-all-proxy:1080"))
            && envLine(QStringLiteral("https_proxy=http://app-preset:8888"))
            && envLine(QStringLiteral("STEER_FIXTURE_TOKEN=fixture-token-7f3a"))
            && envLine(QStringLiteral("STEER_FIXTURE_EQ=left=right"))
            && envLine(QStringLiteral("STEER_FIXTURE_SPACE=a b c"))
            && link->stderrTail().contains(
                QStringLiteral("[stub-env] STEER_FIXTURE_LINES=line1\nline2\n"))
            && envLine(QStringLiteral("STEER_FIXTURE_BOTH=from-login-shell"))
            && !envLine(QStringLiteral("STEER_FIXTURE_BOTH=from-app"));
        check(loginEnvApplied,
              "登录 shell 环境整份盖到后端：PATH、代理、名单外的变量都到达桩，"
              "值里的等号与换行不错位；两边都有的以登录 shell 为准，登录 shell 没有的保持应用的值");
        const QString home = QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
        const bool hostKeysWin =
            envLine(QStringLiteral("PI_CODING_AGENT_DIR=%1/.pi/agent").arg(home))
            && envLine(QStringLiteral("STEER_STATE_DIR=%1/.steer").arg(home))
            && !link->stderrTail().contains(QLatin1String("-must-not-apply"));
        check(hostKeysWin,
              "宿主自定的两个目录键不被登录环境改写；XDG_RUNTIME_DIR 不从登录 shell 采信");

        // 桩经真实管道回信：桥发出的行到达桩，回程剥掉前缀投回同一座桥
        if (bridge) {
            const int sentBefore = gotLines.size();
            QMetaObject::invokeMethod(bridge, "send",
                                      Q_ARG(QString, QStringLiteral(
                                          "{\"id\":\"7\",\"type\":\"get_state\"}")));
            const bool roundTrip = waitUntil([&] {
                for (int i = sentBefore; i < gotLines.size(); i++) {
                    const QString line = gotLines.at(i).toString();
                    const QJsonObject o = QJsonDocument::fromJson(line.toUtf8()).object();
                    if (o.value("id").toString() == "7"
                        && o.value("type").toString() == "response"
                        && o.value("success").toBool()
                        && !line.contains("/sessions/"))
                        return true;
                }
                return false;
            });
            check(roundTrip, "桩回信：桥收到纯 Pi JSON 应答（无 /sessions/ 前缀，id 原样带回）");

            // 附着进度经桥转发（协议 §4.2）：用新鲜 id 的探针桥（boot-xyz），与
            // 上面 P 组页面会话的信号互不串扰（桩对每次 open 都回 progress，
            // 独立探针让记录器只看本桥）。bootState 应依次经历 models 与
            // resources；open ok 后**保留现值**，页面晚连（warm 进程里 attach
            // 早于连接）也读得到，下一次 attach 才覆盖
            if (auto *bootBridge = qobject_cast<PiSessionBridge *>(
                    call(selfTest, "bootBridge").value<QObject *>())) {
                QStringList bootPhases;
                const ScopedConnection bootGuard(QObject::connect(
                    bootBridge, &PiSessionBridge::bootStateChanged, selfTest,
                    [&bootPhases, bootBridge] {
                        bootPhases.append(bootBridge->bootState().value("phase").toString());
                    }));
                QMetaObject::invokeMethod(bootBridge, "send",
                                          Q_ARG(QString, QStringLiteral(
                                              "{\"id\":\"77\",\"type\":\"get_state\"}")));
                const bool bootOk = waitUntil([&] {
                    return bootPhases.contains(QStringLiteral("models"))
                        && bootPhases.contains(QStringLiteral("resources"))
                        && bootBridge->bootState().value("phase").toString() == QStringLiteral("resources");
                }, 8000);
                check(bootOk,
                      "附着进度经桥转发：models 与 resources 依次到达 bootState，open ok 后保留现值");

                // 容器行活态经桥转发（协议 §4.2）：activity 是通知，桥只留现值
                // （等值不重发）。桩对 boot- 前缀回 running=true，判据取字段齐全
                const bool activityOk = waitUntil([&] {
                    const QVariantMap a = bootBridge->activity();
                    return a.value("op").toString() == QStringLiteral("activity")
                        && a.value("id").toString() == QStringLiteral("boot-xyz")
                        && a.value("running").toBool()
                        && a.value("turnRunning").toBool()
                        && a.value("pendingAskCount").toInt() == 0
                        && a.value("lastActiveAt").toLongLong() > 0;
                }, 3000);
                check(activityOk,
                      "容器行活态经桥转发：op:activity 到达 activity 属性（running/turnRunning/lastActiveAt）");
            }

            // 桩发来未知 id 的行（/sessions/nope）：不崩溃、被丢弃、管道不失步
            const int leakedBefore = gotLines.size();
            QMetaObject::invokeMethod(bridge, "send",
                                      Q_ARG(QString, QStringLiteral(
                                          "{\"id\":\"9\",\"type\":\"_stub_unknown_route\"}")));
            pump(500);
            bool leaked = false;
            for (const QVariant &v : std::as_const(gotLines))
                if (v.toString().contains("_stub_probe"))
                    leaked = true;
            QMetaObject::invokeMethod(bridge, "send",
                                      Q_ARG(QString, QStringLiteral(
                                          "{\"id\":\"11\",\"type\":\"get_state\"}")));
            const bool stillAlive = waitUntil([&] {
                for (int i = leakedBefore; i < gotLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(
                        gotLines.at(i).toString().toUtf8()).object();
                    if (o.value("id").toString() == "11" && o.value("type").toString() == "response")
                        return true;
                }
                return false;
            });
            check(!leaked && stillAlive, "未知 id 的行：不投给桥、管道不失步");

            // B1. 超长完整行：上限临时调小（512B——须大于「路由前缀 + 正常小行」，
            // 只让桩故意回的大行越限），宿主只应丢大行，正常行必须照常到达桥
            link->setMaxLineBytes(512);
            const int beforeHuge = gotLines.size();
            QMetaObject::invokeMethod(bridge, "send",
                                      Q_ARG(QString, QStringLiteral(
                                          "{\"id\":\"31\",\"type\":\"_stub_huge_line\"}")));
            const bool hugeOk = waitUntil([&] {
                for (int i = beforeHuge; i < gotLines.size(); i++) {
                    const QString line = gotLines.at(i).toString();
                    if (line.contains("_stub_huge_payload"))
                        return false; // 超长行漏进了桥
                    if (line.contains("_stub_after_huge"))
                        return true;
                }
                return false;
            }, 5000);
            if (!hugeOk) {
                for (int i = beforeHuge; i < gotLines.size(); i++)
                    qDebug().noquote() << "    [B1 诊断]" << gotLines.at(i).toString().left(120);
                qDebug().noquote() << "    [B1 诊断] stubTail:" << link->stderrTail().section(u'\n', -4);
            }
            check(hugeOk, "超长完整行被丢弃，紧随的正常行照常到达桥");
            link->setMaxLineBytes(32 * 1024 * 1024);

            // B8. open 失败经桥通知页面：桩对 id 以 fail- 开头的 open 故意回 ok:false
            auto *failBridge = qobject_cast<PiSessionBridge *>(
                call(selfTest, "failBridge").value<QObject *>());
            QString openFailReason;
            // failBridge 定义在 SelfTest.qml 里，比这个块活得久
            ScopedConnection openFailGuard;
            if (failBridge) {
                openFailGuard = ScopedConnection(QObject::connect(
                    failBridge, &PiSessionBridge::openFailed, selfTest,
                    [&openFailReason](const QString &reason) {
                        openFailReason = reason;
                    }));
            }
            link->open(QStringLiteral("fail-xyz"), QStringLiteral("/tmp"));
            const bool failNotified = waitUntil([&] { return !openFailReason.isEmpty(); });
            check(failNotified && openFailReason.contains("stub"),
                  "open 失败（ok:false）经桥的 openFailed 通知页面");

            // 重试路径：open 失败后页面重发命令，桥要重新 open。桩对这个 id 的 open
            // 恒回失败，所以重发的每条命令都应再换来一次 openFailed；不重新 open 的
            // 话命令会直接落到未打开的会话上，换回的是一条成功应答而不是失败通知
            if (failBridge) {
                openFailReason.clear();
                QMetaObject::invokeMethod(failBridge, "send",
                                          Q_ARG(QString, QStringLiteral(
                                              "{\"id\":\"31\",\"type\":\"get_state\"}")));
            }
            const bool reopened = waitUntil([&] { return !openFailReason.isEmpty(); });
            check(reopened, "open 失败后重发命令：桥重新 open，而不是发到未打开的会话");
        } else {
            check(false, "P 组夹具：桥未登记，后续用例跳过");
        }

        // 页面上线后自己会发 get_state 与 get_entries（bindBridge 的快照两连发，
        // 命令全走桥，桩的 stderr 尾部可见）——覆盖「页面 → 桥」的入口
        const bool pageConnected = waitUntil([&] {
            return link->stderrTail().contains(QLatin1String("get_entries"));
        }, 10000);
        check(pageConnected, "页面经 QWebChannel 连接，快照两连发经桥到达桩");

        // ---- 页面冒烟：真实前端产物（pi-app/dist）装载。界面任务未完成，
        // 只断言稳定的东西——data-testid 之类的界面钩子由界面任务就位后再加
        if (webView) {
            // (c) 视图地址：新 qrc 路径 + hash 路由定位到所属容器下的会话
            const QString cid = call(selfTest, "sheetContainerId", sheetId, {}, 1).toString();
            const QUrl wantUrl = cid.isEmpty()
                ? QUrl(QStringLiteral("qrc:///steer/pi-app/index.html#/") + piSid)
                : QUrl(QStringLiteral("qrc:///steer/pi-app/index.html#/containers/%1/pi-sessions/%2")
                           .arg(cid, piSid));
            const bool urlOk = waitUntil([&] {
                return webView->property("url").toUrl() == wantUrl;
            });
            if (!urlOk)
                qDebug().noquote() << "    [页面冒烟诊断] 实际地址："
                                   << webView->property("url").toUrl().toString()
                                   << "期望：" << wantUrl.toString();
            check(urlOk, "页面冒烟：视图地址是新 qrc 路径，hash 路由定位到所属容器下的会话");

            // (a) 页面根节点挂载：#root 有子元素（React 挂载完成后才成立）
            call(selfTest, "runJs", QVariant::fromValue<QObject *>(webView),
                 QVariant(QStringLiteral(
                     "document.getElementById('root') !== null"
                     " && document.getElementById('root').children.length > 0")), 2);
            const bool rootMounted = waitUntil([&] {
                return selfTest->property("jsDone").toBool()
                    && selfTest->property("jsResult").toString() == QLatin1String("true");
            }, 10000);
            if (!rootMounted)
                qDebug().noquote() << "    [页面冒烟诊断] jsDone ="
                                   << selfTest->property("jsDone").toBool()
                                   << "jsResult =" << selfTest->property("jsResult").toString();
            check(rootMounted, "页面冒烟：#root 已挂载（有子元素）");

            // (b) JS 控制台无错误（探针从视图创建起收集，装载期的错误不漏）
            const int jsErrors = selfTest->property("jsErrorCount").toInt();
            if (jsErrors > 0)
                qDebug().noquote() << "    [页面冒烟诊断] 控制台错误" << jsErrors
                                   << "条，最近一条：" << selfTest->property("jsLastError").toString();
            check(jsErrors == 0, "页面冒烟：JS 控制台无错误");

            // 会话名上报链：页面 store → 桥 title 属性 → sheet 转写 handle
            //（桩的 get_state 带 sessionName「桩会话名称」）
            const bool titleReported = waitUntil([&] {
                return call(selfTest, "sheetTitle", sheetId, {}, 1).toString()
                    == QStringLiteral("桩会话名称");
            });
            if (!titleReported)
                qDebug().noquote() << "    [标题上报诊断] handle.title ="
                                   << call(selfTest, "sheetTitle", sheetId, {}, 1).toString();
            check(titleReported, "会话名上报：页面经桥 title 写入 sheet 句柄");
        } else {
            check(false, "页面冒烟夹具：视图未创建，冒烟用例跳过");
        }

        if (quitOpen && !runReal) {
            // T 组：会话页留着，走退出路径（桩不会自己退，正合适）
            quitWithSheetOpen(link);
        } else {
            // 关闭 sheet：宿主向后端发 close（此时进程在跑），桩应答 ok
            const QString sidBeforeClose = sheetId;
            call(selfTest, "closeOnlySheet");
            const bool closedOk = waitUntil([&] {
                for (const QVariantMap &m : std::as_const(replies))
                    if (m.value("op").toString() == "close" && m.value("ok").toBool()
                        && m.value("id").toString() == sidBeforeClose.mid(qstrlen("session:")))
                        return true;
                return false;
            });
            check(closedOk && link->bridgeFor(sidBeforeClose.mid(qstrlen("session:"))) == nullptr,
                  "关闭 sheet：桩收到 close 并应答 ok，桥已注销");

            // 桩不会自己退：主动停掉，给真实后端的 R 组让出「进程未运行」的起点
            stopBackendAndWait(link, "P 组让出冷启：桩已退出");

            // B3. 握手版本校验：STUB_PROTOCOL_VERSION 改写应答版本 → 不匹配时
            // 告警、关停、backendExited(-1) 通知桥，且本次运行不再自动重启
            qputenv("STUB_PROTOCOL_VERSION", QByteArrayLiteral("3"));
            auto *failBridge3 = qobject_cast<PiSessionBridge *>(
                call(selfTest, "failBridge").value<QObject *>());
            int bridgeExitCode = -999;
            bool queueDropped = false;
            ScopedConnection exitGuard(QObject::connect(
                failBridge3, &PiSessionBridge::backendExited, selfTest,
                [&bridgeExitCode](int code) { bridgeExitCode = code; }));
            ScopedConnection dropGuard(QObject::connect(
                failBridge3, &PiSessionBridge::pendingDropped, selfTest,
                [&queueDropped] { queueDropped = true; }));
            link->open(QStringLiteral("fail-xyz"), QStringLiteral("/tmp")); // 触发重拉 + 自动 hello
            const bool mismatch = waitUntil(
                [&] { return bridgeExitCode == -1 && !link->running(); }, 8000);
            check(mismatch, "握手协议版本不匹配：backendExited(-1) 通知桥，进程被关停");
            link->open(QStringLiteral("fail-xyz"), QStringLiteral("/tmp"));
            link->hello();
            pump(600);
            check(!link->running() && bridgeExitCode == -1,
                  "握手失败后不再自动重启（再发两条命令仍不拉起）");
            qunsetenv("STUB_PROTOCOL_VERSION");

            // B5. 找不到后端程序：排队的命令作废（pendingDropped 逐会话通知桥）
            // + backendExited(-1)，进程保持未运行
            qputenv("STEER_PI_HARNESS", QByteArrayLiteral("/nonexistent/steer-selftest/pi-harness"));
            link->send(QStringLiteral("fail-xyz"),
                       QStringLiteral("{\"id\":\"61\",\"type\":\"get_state\"}"));
            link->open(QStringLiteral("fail-xyz"), QStringLiteral("/tmp"));
            const bool startupFail = waitUntil([&] { return queueDropped && !link->running(); });
            check(startupFail && bridgeExitCode == -1,
                  "找不到后端程序：排队命令作废（pendingDropped）且 backendExited(-1)");
            // 复原桩路径（R 组会另行覆盖；无 R 组时保持一致起点）
            qputenv("STEER_PI_HARNESS",
                    QByteArrayLiteral(STEER_SOURCE_DIR) + QByteArrayLiteral("/script/stub-pi-harness.mjs"));
        }

        // 夹具用完即删：每跑一次留一个目录，临时目录里会越积越多
        QDir(zdir).removeRecursively();
    }

    // ---- WAITFOCUS. 待答会话的聚焦与 ask 跳转投递（issue_14）：toast 点击的
    // 宿主半边——focusSessionSheet 开容器/活页签，跳转标记一次性消费；
    // 另盖真实 pageOpen 生命周期分支（review F1）：曾加载页签隐藏后视图卸载、
    // 桥常驻而 pageOpen 必须复位，聚焦时跳转走补投路而非被即时路吞掉；
    // 页面半边（滚动 + flash）由 pi-app 的 bun test 覆盖
    {
        // B5 夹具给桩路径留下了「握手失败不再自动重启」标记：主动停一次
        // （stopBackend 清标记，RESTORE 组收尾同款纪律），让本组会话能真实拉起
        stopBackendAndWait(link, "WAITFOCUS 冷启：标记已清且后端已退出");
        // 两个会话容器：先开 A 再开 B，聚焦回 A 验证跨容器路径
        call(selfTest, "setupSessionId", QStringLiteral("session:focus-a"), {}, 1);
        const QString faCid = call(selfTest, "activeContainerId").toString();
        call(selfTest, "setupSessionId", QStringLiteral("session:focus-b"), {}, 1);
        const QString fbCid = call(selfTest, "activeContainerId").toString();
        check(!faCid.isEmpty() && !fbCid.isEmpty() && faCid != fbCid,
              "WAITFOCUS：两个会话容器就位");
        // 曾加载夹具：B 的真实页面接上通道并发出首条命令（send 是置位
        // pageOpen 的唯一产品路径），等它自然发生——不伪造状态。body 的
        // Loader 是异步的，桥要轮询取（创建瞬间 bridgeFor 还查不到）
        PiSessionBridge *bBridge = nullptr;
        const bool bLoaded = waitUntil([&] {
            bBridge = link->bridgeFor(QStringLiteral("focus-b"));
            return bBridge && bBridge->pageOpen();
        }, 15000);
        check(bLoaded, "WAITFOCUS：活动页签的页面接上通道后 pageOpen 置位（曾加载夹具）");
        const QString focused = call(selfTest, "focusSessionSheet", QStringLiteral("focus-a"), {}, 1).toString();
        pump(100);
        check(focused == QLatin1String("session:focus-a")
                  && call(selfTest, "activeContainerId").toString() == faCid,
              "WAITFOCUS：聚焦待答会话——开其所属容器并活页签");
        // review F1：曾加载页签隐藏后视图卸载，桥常驻而 pageOpen 必须随视图
        // 复位（stale true 会让即时路吞掉补投标记、注意力 toast 投给空桥）
        check(bBridge && !bBridge->pageOpen(),
              "WAITFOCUS：曾加载页签隐藏后 pageOpen 随视图卸载复位");
        check(call(selfTest, "pendingAskJump", QStringLiteral("session:focus-a"), {}, 1).toBool(),
              "WAITFOCUS：聚焦后留下 ask 跳转待投递标记");
        check(call(selfTest, "consumeAskJump", QStringLiteral("session:focus-a"), {}, 1).toBool()
                  && !call(selfTest, "consumeAskJump", QStringLiteral("session:focus-a"), {}, 1).toBool(),
              "WAITFOCUS：跳转标记一次性消费（不粘住后续无关重载）");
        check(call(selfTest, "focusSessionSheet", QStringLiteral("no-such"), {}, 1).toString().isEmpty(),
              "WAITFOCUS：未知会话不猜不新建（返回空）");
        // review F1 回归：聚焦回曾加载、现隐藏的 B——requestAskJump 同步发射时
        // 页面正在重载（pageOpen false），标记必须存活（走补投路）而非被
        // 即时路当场消费；随后页面重载接上通道，open ok 补投消费标记并递增
        // askJumpSeq（页面以绑定现值为基准，即时路抢先递增会让重载后的页面不起跳）
        const int bSeqBefore = bBridge ? bBridge->askJumpSeq() : 0;
        const QString refocused = call(selfTest, "focusSessionSheet", QStringLiteral("focus-b"), {}, 1).toString();
        check(refocused == QLatin1String("session:focus-b")
                  && call(selfTest, "pendingAskJump", QStringLiteral("session:focus-b"), {}, 1).toBool(),
              "WAITFOCUS：重载窗口聚焦——跳转标记存活（即时路不吞补投）");
        const bool bDelivered = bBridge && waitUntil([&] {
            return !call(selfTest, "pendingAskJump", QStringLiteral("session:focus-b"), {}, 1).toBool()
                && bBridge->askJumpSeq() > bSeqBefore;
        }, 15000);
        check(bDelivered, "WAITFOCUS：open ok 后补投送达（标记消费 + askJumpSeq 递增）");
        pump(100);
        // 收尾：逐个归档夹具容器（drain 一次只跑一个），不带状态进入后续用例
        call(selfTest, "archiveContainer", faCid, {}, 1);
        waitUntil([&] { return call(selfTest, "isArchived", faCid, {}, 1).toBool(); }, 8000);
        call(selfTest, "archiveContainer", fbCid, {}, 1);
        waitUntil([&] { return call(selfTest, "isArchived", fbCid, {}, 1).toBool(); }, 8000);
    }

    // ---- SC. 脚本化后端端到端（可选）：STEER_SELFTEST_SCRIPTED_HARNESS=1 ----
    // 真实页面（pi-app 产物）↔ 桥 ↔ 脚本化后端（script/scripted-pi-harness.mjs，
    // 按真实线协议时序说话）。桥层断言事件序列与应答；DOM 层断言打字、点击、
    // 剪贴板与隐藏再切回的重放。合成鼠标走标准 item 交付（剪贴板权限要真实
    // 用户操作）；打字经原生 value setter + input 事件（React 受控输入认这个）。
    if (qEnvironmentVariableIsSet("STEER_SELFTEST_SCRIPTED_HARNESS")) {
        // 冷启前置：前序组留活 link 时本组会静默跑在旧进程上——SC 落回
        // stub，scripted 内容断言整片失败（issue_14 的新前序组把这条隐含
        // 假设暴露了）。先停再设环境，保证本组后端按本组程序冷启
        stopBackendAndWait(link, "SC 冷启：旧后端已退出");
        const QString scriptedPath =
            QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/script/scripted-pi-harness.mjs");
        qputenv("STEER_PI_HARNESS", scriptedPath.toUtf8());
        qputenv("STEER_SCRIPT_DELAY_MS", QByteArrayLiteral("10"));
        call(selfTest, "setupSession");
        const QJsonArray sSheets = layout(selfTest)["sheets"].toArray();
        const QString sId = sSheets.last().toString();
        const QString sSid = sId.startsWith(QLatin1String("session:")) ? sId.mid(8) : QString();
        PiSessionBridge *sBridge = nullptr;
        const bool sReady = waitUntil([&] {
            sBridge = link->bridgeFor(sSid);
            return sBridge != nullptr;
        });
        QQuickItem *sView = nullptr;
        const bool sViewReady = waitUntil([&] {
            sView = findItem(window->contentItem(), "piSessionWebView");
            return sView != nullptr;
        });
        if (!sReady || !sViewReady) {
            check(false, "SC 组夹具：会话 sheet / 视图未就位");
        } else {
            call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            QStringList sLines;
            // 守卫：lambda 捕获块内局部变量，出作用域必须断开（见 ScopedConnection 注释）
            const ScopedConnection sRecorder(QObject::connect(
                sBridge, &PiSessionBridge::lineReceived, selfTest,
                [&sLines](const QString &line) { sLines.append(line); }));
            // 页面里求值（runJs 异步落 jsResult）；表达式须返回字符串
            auto pageEval = [&](const QString &js) -> QString {
                // 视图可能已卸载（隐藏即卸载）：空守卫，不让轮询空转
                sView = findItem(window->contentItem(), "piSessionWebView");
                if (!sView)
                    return QString();
                // 清陈旧结果 + 超时返回空串：offscreen 负载下 runJavaScript 回调
                // 偶发超默认宽限，旧写法会把上一次求值结果当本次返回（假阳/假阴）
                selfTest->setProperty("jsResult", QVariant(QString()));
                call(selfTest, "runJs", QVariant::fromValue<QObject *>(sView), QVariant(js), 2);
                if (!waitUntil([&] { return selfTest->property("jsDone").toBool(); }, 15000))
                    return QString();
                return selfTest->property("jsResult").toString();
            };
            auto sSend = [&](const QString &json) {
                QMetaObject::invokeMethod(sBridge, "send", Q_ARG(QString, json));
            };
            // 信纸解析成对象列表（应答与事件都在里面）
            auto papers = [&]() {
                QList<QJsonObject> out;
                for (const QString &line : std::as_const(sLines)) {
                    const QJsonObject o = QJsonDocument::fromJson(line.toUtf8()).object();
                    if (!o.isEmpty())
                        out.append(o);
                }
                return out;
            };
            auto waitPaper = [&](const std::function<bool(const QJsonObject &)> &match, int timeoutMs = 8000) {
                return waitUntil([&] {
                    for (const QJsonObject &o : papers())
                        if (match(o))
                            return true;
                    return false;
                }, timeoutMs);
            };
            // 元素中心 → 窗口坐标 → 真实鼠标点击
            QString lastRect;
            QString lastHit;
            // SC0. 附着进度走桥（协议 §4.2）：脚本化后端在 open ok 前发两阶段
            // progress，宿主转发进 bootState；会话就绪后宿主**保留现值**（warm
            // 进程里页面晚连也读得到，下一次 attach 才覆盖）。播报的 DOM 呈现是
            // 加载屏里的瞬态，组件测试（session.test.tsx）已覆盖，这里断言确定性
            // 的一半：桥确实依次收到两阶段、终态停在 resources
            QStringList sBootPhases;
            const ScopedConnection sBootRecorder(QObject::connect(
                sBridge, &PiSessionBridge::bootStateChanged, selfTest,
                [&sBootPhases, sBridge] {
                    sBootPhases.append(sBridge->bootState().value("phase").toString());
                }));
            auto clickTestID = [&](const QString &testID) -> bool {
                QString rect = pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=%1]');"
                    " if (!el) return ''; const r = el.getBoundingClientRect();"
                    " return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()")
                    .arg(testID));
                lastRect = rect;
                if (rect.isEmpty())
                    return false;
                // 虚拟化列表的行高测量会沉降、行位置漂移：等两次查询一致再点
                for (int attempt = 0; attempt < 4; attempt++) {
                    pump(80);
                    const QString again = pageEval(QStringLiteral(
                        "(() => { const el = document.querySelector('[data-testid=%1]');"
                        " if (!el) return ''; const r = el.getBoundingClientRect();"
                        " return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()")
                        .arg(testID));
                    if (again == rect)
                        break;
                    lastRect = rect = again;
                    if (rect.isEmpty())
                        return false;
                }
                // 命中校验：坐标处的元素必须在目标内（行漂移/遮罩会落空）
                for (int attempt = 0; attempt < 5; attempt++) {
                    const QString hit = pageEval(QStringLiteral(
                        "(() => { const el = document.querySelector('[data-testid=%1]');"
                        " if (!el) return 'no-el'; const r = el.getBoundingClientRect();"
                        " const h = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);"
                        " return h && (el === h || el.contains(h)) ? 'hit' : 'miss:' + (h ? (h.getAttribute('data-testid') || h.tagName) : 'null'); })()")
                        .arg(testID));
                    if (hit == QLatin1String("hit"))
                        break;
                    lastHit = hit;
                    pump(100);
                }
                const QJsonObject r = QJsonDocument::fromJson(rect.toUtf8()).object();
                const QPointF scene = sView->mapToScene(QPointF(r.value("x").toDouble(), r.value("y").toDouble()));
                mousePress(window, scene);
                mouseRelease(window, scene);
                return true;
            };

            // SC1. 页面走到对话态（快照落地，加载面撤下）
            const bool sConversation = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(!!document.querySelector('[data-testid=transcript]')"
                    " && !document.querySelector('[data-testid=session-loading]')) ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 10000);
            check(sConversation, "SCRIPTED：页面经桥与脚本化后端走到对话态");
            check(sBootPhases.contains(QStringLiteral("models")) && sBootPhases.contains(QStringLiteral("resources"))
                      && sBridge->bootState().value("phase").toString() == QStringLiteral("resources"),
                  "SCRIPTED：附着进度经桥转发（models 与 resources 依次到达，会话就绪后保留现值）");

            // SC2. 完整一轮：桥发 prompt，事件序列照真实时序，增量拼出全文
            const int beforeText = sLines.size();
            sSend(QStringLiteral("{\"id\":\"s1\",\"type\":\"prompt\",\"message\":\"text:你好\"}"));
            const bool textSettled = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_settled");
            });
            QList<QJsonObject> run;
            for (int i = beforeText; i < sLines.size(); i++) {
                const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                if (!o.isEmpty())
                    run.append(o);
            }
            QStringList types;
            QString deltas;
            // Pi 1.5.0 的常规消息落盘不发 entry_appended（只对特殊条目发出）：
            // 一轮里不得出现任何 entry_appended
            bool noEntryAppended = true;
            for (int i = 0; i < run.size(); i++) {
                const QString t = run.at(i).value("type").toString();
                if (t == QLatin1String("response"))
                    continue;
                types.append(t);
                if (t == QLatin1String("entry_appended"))
                    noEntryAppended = false;
                if (t == QLatin1String("message_update")) {
                    const QJsonObject ev = run.at(i).value("assistantMessageEvent").toObject();
                    if (ev.value("type").toString() == QLatin1String("text_delta"))
                        deltas += ev.value("delta").toString();
                }
            }
            // 常规消息没有 entry_appended（Pi 1.5.0）：序列里只有 agent 事件
            const QStringList wantTypes = {
                QStringLiteral("agent_start"), QStringLiteral("turn_start"),
                QStringLiteral("message_start"), QStringLiteral("message_end"),
                QStringLiteral("message_start"), QStringLiteral("message_end"),
                QStringLiteral("turn_end"), QStringLiteral("agent_end"), QStringLiteral("agent_settled"),
            };
            // message_update 若干夹在助手 message_start/end 之间：滤掉再比骨架
            QStringList skeleton;
            for (const QString &t : std::as_const(types))
                if (t != QLatin1String("message_update"))
                    skeleton.append(t);
            if (!textSettled || skeleton != wantTypes || !noEntryAppended)
                qDebug().noquote() << "    [SC2 诊断] settled =" << textSettled << "noEntry =" << noEntryAppended
                                   << "types =" << skeleton.join(",");
            check(textSettled && skeleton == wantTypes && noEntryAppended,
                  "SCRIPTED：一轮的事件序列照真实时序（常规消息没有 entry_appended）");
            check(deltas.contains(QStringLiteral("# 脚本化回复")) && deltas.contains(QStringLiteral("完毕。")),
                  "SCRIPTED：text_delta 拼出脚本化全文");
            const bool textDom = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(document.querySelector('[data-testid=assistant-markdown]') || {}).textContent"
                    " ? (document.querySelector('[data-testid=assistant-markdown]').textContent.includes('脚本化回复') ? 'true' : 'false') : 'false'"))
                    == QLatin1String("true");
            });
            check(textDom, "SCRIPTED：回复落进转录的 Markdown 行");

            // SC2b. 转录顺序：用户的消息在助手回复之前（文档序）。回归：乐观行等不到
            // entry_appended 认领时会被 appendAt 规则排到助手行之后——用户实测过
            const QString orderJs = QStringLiteral(
                "(() => { const u = document.querySelector('[data-testid=user-message]');"
                " const a = document.querySelector('[data-testid=assistant-markdown]');"
                " if (!u || !a) return 'missing';"
                " return (u.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) ? 'user-first' : 'assistant-first'; })()");
            const QString order = pageEval(orderJs);
            if (order != QLatin1String("user-first"))
                qDebug().noquote() << "    [SC2b 诊断] order =" << order;
            check(order == QLatin1String("user-first"), "SCRIPTED：用户消息排在助手回复之前（转录顺序）");

            // SC3. 中止：long 剧本流式中发 abort，aborted 收场
            sSend(QStringLiteral("{\"id\":\"s2\",\"type\":\"prompt\",\"message\":\"long:停\"}"));
            const bool longStarted = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("message_update")
                    && o.value("assistantMessageEvent").toObject().value("type").toString() == QLatin1String("text_delta");
            });
            sSend(QStringLiteral("{\"id\":\"s3\",\"type\":\"abort\"}"));
            const bool aborted = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_settled")
                    && o.value("aborted").toBool();
            });
            check(longStarted && aborted, "SCRIPTED：流式中 abort 以 aborted 收场");

            // SC3b. 忙时存活：容器切换永不终止在途 turn——long 剧本（20 秒确定性
            // 窗口）流式中切去新容器再切回，增量持续到达（runtime 活着：重放与
            // 实时增量都只能来自活 runtime），全程没有 close 控制帧；随后用户
            // abort 干净收场。回归：旧 LRU 逐出会在切走时 close(graceMs) 杀掉
            // 在途 turn。两点设计约束：不改 STEER_SCRIPT_DELAY_MS（后端是先启动
            // 的长寿子进程，环境在启动时快照，宿主 qputenv 到不了它）；不等长轮
            // 自然收场（delay 10ms 下 long 是 2000 段流，跑满会加载页面、拖垮
            // 下游检查），存活由「切回后增量仍到达」直接断言，收场路径由 abort 钉
            const QString busyCid = call(selfTest, "activeContainerId").toString();
            QStringList busyCloses;
            const ScopedConnection busyCloseRecorder(QObject::connect(
                link, &PiSessionLink::controlReply, selfTest,
                [&busyCloses](const QVariantMap &reply) {
                    if (reply.value("op").toString() == QLatin1String("close"))
                        busyCloses << reply.value("id").toString();
                }));
            const int busyBefore = sLines.size();
            auto busyPaper = [&](const std::function<bool(const QJsonObject &)> &match) {
                for (int i = busyBefore; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (!o.isEmpty() && match(o))
                        return true;
                }
                return false;
            };
            auto busyDeltas = [&]() {
                int n = 0;
                for (int i = busyBefore; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("message_update")
                        && o.value("assistantMessageEvent").toObject().value("type").toString()
                            == QLatin1String("text_delta"))
                        n++;
                }
                return n;
            };
            sSend(QStringLiteral(
                "{\"id\":\"s3b\",\"type\":\"prompt\",\"message\":\"long:忙时切走再切回\"}"));
            const bool busyStarted = waitUntil([&] { return busyDeltas() > 0; });
            // 切去终端容器（native body，不新增渲染进程）：语义同款容器切换，
            // 避免 offscreen 下中途多 spawn 一个 WebEngine 渲染进程加剧争用
            const QString awayCid = call(selfTest, "setupTerminalContainer").toString();
            call(selfTest, "openContainerById", busyCid, {}, 1);
            // 切回后增量仍到达：被逐出杀掉的 runtime 既不能重放也不能续流，
            // 计数会冻结——这条断言不空转
            const int deltasAtBack = busyDeltas();
            const bool busySurvived = waitUntil([&] { return busyDeltas() > deltasAtBack; }, 10000);
            check(busyStarted && busySurvived,
                  "SCRIPTED：turn 中途切换容器不终止工作（切回后增量持续到达）");
            check(busyCloses.isEmpty(),
                  "SCRIPTED：容器切换不发 close 控制帧（视图管理永不终止工作）");
            // 用户 abort 仍干净收场（停止路径不被切换破坏），也收掉长轮负载
            sSend(QStringLiteral("{\"id\":\"s3c\",\"type\":\"abort\"}"));
            const bool busyAborted = waitUntil([&] {
                return busyPaper([](const QJsonObject &o) {
                    return o.value("type").toString() == QLatin1String("agent_settled")
                        && o.value("aborted").toBool();
                });
            }, 10000);
            check(busyAborted, "SCRIPTED：忙时存活后用户 abort 仍以 aborted 干净收场");

            // SC4（审批卡）已随审批门整体移除：脚本化后端不再有 tools 的 select 门，
            // 扩展界面请求的对话框面由 pi-app 的组件测试覆盖。工具卡折叠柄的点击面
            // （原先由 SC4 的 tools 一轮顺手留在转录里）改由这里自己起一轮。
            const int beforeTools = sLines.size();
            sSend(QStringLiteral("{\"id\":\"s4\",\"type\":\"prompt\",\"message\":\"tools:演示\"}"));
            const bool toolsSettled = waitUntil([&] {
                for (int i = beforeTools; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled") && !o.value("aborted").toBool())
                        return true;
                }
                return false;
            });
            // 工具卡真的进转录（SC7a 的 tool-toggle 点击依赖它，这里把依赖变显式）
            const bool toolCardInTranscript = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=tool-toggle]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            });
            check(toolsSettled && toolCardInTranscript, "SCRIPTED：tools 剧本一轮收场，工具卡进转录");

            // SC5. 隐藏再切回：流式中切走（视图卸载）再切回，open 重放在途一轮
            const QString sNid = call(selfTest, "activeNid").toString();
            call(selfTest, "addSheetTo", sNid, QVariant(), 1);
            sSend(QStringLiteral("{\"id\":\"s5\",\"type\":\"prompt\",\"message\":\"long:重放\"}"));
            const bool replayStream = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("message_update")
                    && o.value("assistantMessageEvent").toObject().value("type").toString() == QLatin1String("text_delta");
            });
            call(selfTest, "activateTab", sNid, 1, 2);
            const bool unloaded = waitUntil([&] {
                return findItem(window->contentItem(), "piSessionWebView") == nullptr;
            });
            call(selfTest, "activateTab", sNid, 0, 2);
            const bool reloaded = waitUntil([&] {
                return findItem(window->contentItem(), "piSessionWebView") != nullptr;
            });
            // 重放从重载后算：隐藏期间桥仍收直播行，那些不算重放
            const int beforeReplay = sLines.size();
            sView = findItem(window->contentItem(), "piSessionWebView");
            if (sView)
                call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            // 重放：重载后出现 agent_start（在途一轮从头重放；直播的中途行
            // 不会发 agent_start，通道就绪与首命令之间的缝隙可能先漏几条直播行）
            const bool replayed = waitUntil([&] {
                for (int i = beforeReplay; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_start"))
                        return true;
                }
                return false;
            }, 10000);
            const bool replaySettled = waitUntil([&] {
                for (int i = beforeReplay; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled"))
                        return true;
                }
                return false;
            }, 30000);
            if (!replayed)
                qDebug().noquote() << "    [SC5 诊断] 重载后行数 =" << (sLines.size() - beforeReplay);
            if (!(replayStream && unloaded && reloaded && replayed && replaySettled))
                qDebug().noquote() << "    [SC5 诊断] stream =" << replayStream << "unloaded =" << unloaded
                                   << "reloaded =" << reloaded << "replayed =" << replayed
                                   << "settled =" << replaySettled;
            check(replayStream && unloaded && reloaded && replayed && replaySettled,
                  "SCRIPTED：隐藏卸载视图，切回重载并重放在途一轮到收场");

            // SC6. DOM 打字 + 真实鼠标点发送：prompt 经桥发出，用户行落转录
            // 长轮还在跑时发送位是停止：等它收场（页面态回空闲）再测发送
            const bool idleAgain = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=session-send]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 30000);
            // 重载后的页面要等 composer 挂载（桥的收场不等页面装载）
            const bool composerBack = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=session-input]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 10000);
            // 视图先拿焦点（offscreen 下剪贴板与点击都要求文档聚焦）
            sView->forceActiveFocus();
            const QString typedResult = pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return window.__steerType(el, 'text:打字', false); })()"));
            const bool typed = typedResult == QLatin1String("ok");
            const int beforeTyped = sLines.size();
            const bool clickedSend = clickTestID(QStringLiteral("session-send"));
            // prompt 是上行命令，不在下行记录里：断言它的下行应答
            const bool typedPrompt = waitUntil([&] {
                for (int i = beforeTyped; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("response")
                        && o.value("command").toString() == QLatin1String("prompt")
                        && o.value("success").toBool())
                        return true;
                }
                return false;
            });
            const bool userRow = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const els = document.querySelectorAll('[data-testid=user-message]');"
                    " for (const el of els) if (el.textContent.includes('打字')) return 'true'; return 'false'; })()"))
                    == QLatin1String("true");
            });
            if (!(typed && clickedSend && typedPrompt && userRow))
                qDebug().noquote() << "    [SC6 诊断] idle =" << idleAgain << "composerBack =" << composerBack << "typedResult =" << typedResult
                                   << "rect =" << lastRect << "clicked =" << clickedSend
                                   << "inputValue =" << pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral("window.__steerVal(document.querySelector('[data-testid=session-input]'))"))
                                   << "sendExists =" << pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-send]') ? 'true' : 'false'"))
                                   << "stopExists =" << pageEval(QStringLiteral("!!document.querySelector('[data-testid=session-stop]') ? 'true' : 'false'"))
                                   << "footerHtml =" << pageEval(QStringLiteral("(() => { const c = document.querySelector('[data-testid=session-composer]'); return c ? c.innerHTML.slice(-400) : 'none'; })()"))
                                   << "prompt =" << typedPrompt << "userRow =" << userRow;
            check(typed && clickedSend && typedPrompt && userRow,
                  "SCRIPTED：composer 打字 + 真实点击发送，用户行落转录");

            // SC7. 剪贴板写入（产品实际用的路）：真实鼠标点复制按钮（用户操作），
            // 宿主侧读系统 clipboard 验证 writeText 落地。页面自己不用 readText。
            // 把元素滚进视口中央：rect 差值法（offsetTop 相对 absolute 行包装，不可用；
            // scrollIntoView 在虚拟化列表里实测不生效）
            auto scrollToCenter = [&](const QString &testID) {
                // 窗口外的行不挂载：找不到就逐屏向上找，找到再迭代收敛到中央
                for (int pass = 0; pass < 16; pass++) {
                    const QString state = pageEval(QStringLiteral(
                        "(() => { const sc = document.querySelector('[data-testid=session-transcript]');"
                        " if (!sc) return 'missing';"
                        " const el = document.querySelector('[data-testid=%1]');"
                        " if (!el) { sc.scrollTop = Math.max(0, sc.scrollTop - sc.clientHeight); return 'search'; }"
                        " const r = el.getBoundingClientRect();"
                        " const want = sc.clientHeight / 2;"
                        " if (Math.abs(r.y + r.height / 2 - want) < sc.clientHeight / 4) return 'centered';"
                        " sc.scrollTop += r.y + r.height / 2 - want; return 'moved'; })()").arg(testID));
                    if (state == QLatin1String("centered") || state == QLatin1String("missing"))
                        break;
                    pump(100);
                }
                pump(120);
            };
            // 真实点击能命中虚拟化列表里的控件（工具卡折叠柄）
            scrollToCenter(QStringLiteral("tool-toggle"));
            const bool clickedToggle = clickTestID(QStringLiteral("tool-toggle"));
            const bool toggleWorked = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=tool-body]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 1500);
            if (!(clickedToggle && toggleWorked))
                qDebug().noquote() << "    [SC7a 诊断] " << pageEval(QStringLiteral(
                    "(() => { const sc = document.querySelector('[data-testid=session-transcript]');"
                    " const el = document.querySelector('[data-testid=tool-toggle]');"
                    " if (!sc || !el) return 'missing el'; const r = el.getBoundingClientRect();"
                    " const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);"
                    " return JSON.stringify({ st: sc.scrollTop, ry: Math.round(r.y), rh: Math.round(r.height),"
                    " hit: hit ? (hit.getAttribute('data-testid') || hit.tagName) : 'null',"
                    " bodies: document.querySelectorAll('[data-testid=tool-body]').length }); })()"));
            check(clickedToggle && toggleWorked, "SCRIPTED：真实点击能展开 List 内的工具卡");
            sView->forceActiveFocus();
            scrollToCenter(QStringLiteral("user-copy"));
            // 复制按钮用 DOM click 触发：虚拟化行高沉降期的瞬态重叠会让真实鼠标
            // 落到邻行文本上（List 命中已由上面的工具卡折叠柄真实点击断言）。
            // 权限放行 + writeText 落地仍是真实路径：granted 权限下无需用户激活
            const bool clickedCopy = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=user-copy]');"
                " if (!el) return 'missing'; el.click(); return 'ok'; })()"))
                == QLatin1String("ok");
            // 闪反馈（900ms 窗口）证明点击真的落在按钮上
            const bool flashed = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(document.querySelector('[data-testid=user-copy]') || {}).title || ''"))
                    != QStringLiteral("复制");
            }, 900);
            const bool clipOk = waitUntil([&] {
                return QGuiApplication::clipboard()->text() == QStringLiteral("text:你好");
            }, 5000);
            if (!clipOk)
                qDebug().noquote() << "    [SC7 诊断] flashed =" << flashed << "clicked =" << clickedCopy
                                   << "hit =" << lastHit << "rect =" << lastRect
                                   << "clip =" << QGuiApplication::clipboard()->text();
            check(clickedCopy && flashed && clipOk, "SCRIPTED：真实点击复制经放行的剪贴板权限写进系统剪贴板");

            // SC8. fail 剧本：错误落转录行的 error 泳道
            sSend(QStringLiteral("{\"id\":\"s8\",\"type\":\"prompt\",\"message\":\"fail:错\"}"));
            // 桥层先断言错误收场；DOM 行可能落在虚拟化窗口外（SC7 关掉了贴底跟随），
            // 滚到底再查
            const bool errSettled = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("message_end")
                    && o.value("message").toObject().value("stopReason").toString() == QLatin1String("error");
            });
            pageEval(QStringLiteral(
                "(() => { const sc = document.querySelector('[data-testid=session-transcript]');"
                " if (sc) sc.scrollTop = sc.scrollHeight; return 'ok'; })()"));
            const bool errRow = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=entry-error]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 8000);
            if (!errRow)
                qDebug().noquote() << "    [SC8 诊断] body =" << pageEval(QStringLiteral("document.body.innerText.slice(0, 200)"));
            check(errSettled && errRow, "SCRIPTED：失败一轮的错误进转录行");

            // SC9. 弹出层不越界、文档不被撑出滚动条：模型菜单在页脚（贴底），
            // 打开后应翻到 trigger 上方且整体在视口内；文档滚动区恒等于视口
            // Radix 的 trigger 在 pointerdown 开菜单：走真实鼠标
            const bool clickedPicker = clickTestID(QStringLiteral("model-picker"));
            const bool menuOpen = waitUntil([&] {
                return pageEval(QStringLiteral("!!document.querySelector('[role=menu]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 5000);
            const QString menuMetrics = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[role=menu]');"
                " if (!el) return 'missing'; const r = el.getBoundingClientRect();"
                " const d = document.documentElement;"
                " return JSON.stringify({ t: r.top, b: r.bottom, l: r.left, r: r.right,"
                " vw: innerWidth, vh: innerHeight,"
                " sw: d.scrollWidth, sh: d.scrollHeight, cw: d.clientWidth, ch: d.clientHeight }); })()"));
            const QJsonObject mm = QJsonDocument::fromJson(menuMetrics.toUtf8()).object();
            const bool menuInside = clickedPicker && menuOpen
                && mm.value("t").toDouble() >= 0 && mm.value("b").toDouble() <= mm.value("vh").toDouble()
                && mm.value("l").toDouble() >= 0 && mm.value("r").toDouble() <= mm.value("vw").toDouble();
            const bool noDocScroll = mm.value("sw").toDouble() == mm.value("cw").toDouble()
                && mm.value("sh").toDouble() == mm.value("ch").toDouble();
            if (!(menuInside && noDocScroll))
                qDebug().noquote() << "    [SC9 诊断] menu =" << menuMetrics;
            check(menuInside && noDocScroll, "SCRIPTED：菜单视口内避让，文档无滚动条（页面恒等于 sheet 尺寸）");
            pageEval(QStringLiteral(
                "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 'ok'"));

            // SC11. 长转录滚动回归：bulk 剧本一轮落 45 对消息，窗口外的行被
            // 虚拟化卸载；滚到底再滚回顶，端点行仍可达（首条用户行是 SC2 的
            // 「text:你好」——转录跨用例累积）。回归：卸载行的 0 高度
            // 回调污染偏移表会让 totalHeight 塌陷、scrollTop 被夹紧，往上翻
            // 历史翻不动（评审①）
            sSend(QStringLiteral("{\"id\":\"s11\",\"type\":\"prompt\",\"message\":\"bulk:填充转录\"}"));
            const bool bulkSettled = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_settled");
            }, 15000);
            const int transcriptTall = pageEval(QStringLiteral(
                "(document.querySelector('[data-testid=session-transcript]') || {}).scrollHeight || 0")).toInt();
            auto scrollTo = [&](const QString &expr) {
                pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                    " if (el) el.scrollTop = %1; return 'ok'; })()").arg(expr));
            };
            auto firstVisible = [&] {
                return waitUntil([&] {
                    return pageEval(QStringLiteral(
                        "(() => { const u = document.querySelector('[data-testid=user-message]');"
                        " return u && u.textContent.includes('text:你好') ? 'true' : 'false'; })()"))
                        == QLatin1String("true");
                }, 5000);
            };
            auto lastVisible = [&] {
                return waitUntil([&] {
                    return pageEval(QStringLiteral(
                        "(() => { const us = document.querySelectorAll('[data-testid=user-message]');"
                        " const u = us[us.length - 1];"
                        " return u && u.textContent.includes('bulk 用户消息 45') ? 'true' : 'false'; })()"))
                        == QLatin1String("true");
                }, 5000);
            };
            scrollTo(QStringLiteral("el.scrollHeight"));
            const bool bottom1 = lastVisible();
            scrollTo(QStringLiteral("0"));
            const bool top1 = firstVisible();
            scrollTo(QStringLiteral("el.scrollHeight"));
            const bool bottom2 = lastVisible();
            scrollTo(QStringLiteral("0"));
            const bool top2 = firstVisible();
            if (!(bulkSettled && transcriptTall > 2000 && bottom1 && top1 && bottom2 && top2))
                qDebug().noquote() << "    [SC11 诊断] settled =" << bulkSettled << "tall =" << transcriptTall
                                   << "bottom1 =" << bottom1 << "top1 =" << top1 << "bottom2 =" << bottom2 << "top2 =" << top2;
            check(bulkSettled && transcriptTall > 2000 && bottom1 && top1 && bottom2 && top2,
                  "SCRIPTED：长转录滚到底再滚回顶，端点行可达（卸载行不污染偏移表）");

            // SC12. mermaid 图真的画出来（节点标签在）。图源夹带的 themeCSS
            // 信标指令的出网风险是已披露的残余风险（坑清单 §1.11，CSP 待决策），
            // 这里钉的是渲染正确性；「不出网」的断言要等 CSP 落地才成立
            sSend(QStringLiteral("{\"id\":\"s12\",\"type\":\"prompt\",\"message\":\"mermaid:图\"}"));
            const bool mermaidSettled = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_settled");
            }, 8000);
            pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                " if (el) el.scrollTop = el.scrollHeight; return 'ok'; })()"));
            const bool mermaidRendered = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const s = document.querySelector('.md-fence-mermaid');"
                    " if (!s || s.dataset.rendered !== '1' || !s.querySelector('svg')) return 'false';"
                    " const labels = Array.from(s.querySelectorAll('svg text, svg .nodeLabel')).map((n) => n.textContent).join(' ');"
                    " return labels.includes('开始') && labels.includes('判断') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 20000);
            if (!(mermaidSettled && mermaidRendered))
                qDebug().noquote() << "    [SC12 诊断] settled =" << mermaidSettled << "rendered =" << mermaidRendered;
            check(mermaidSettled && mermaidRendered, "SCRIPTED：mermaid 图渲染出来且节点标签可见");

            // SC13. 图片粘贴（Q40）：真引擎里合成 ClipboardEvent（DataTransfer +
            // 由 canvas 现场生成的 3000×1500 PNG），走页面自己的粘贴捕获 → 客户端
            // 降采样（长边 2048，WebP/JPEG）→ 附件条 → 真实点击发送 → 脚本后端
            // 回显 image 块 → 用户横幅渲染 → 切走再切回，快照里仍有图片。
            // 这条同时是 Q28 的真引擎验证：canvas/createImageBitmap/ClipboardEvent
            // 全在 Qt WebEngine 里跑一遍，而不是只在单测的 happy-dom 里。
            scrollTo(QStringLiteral("el.scrollHeight"));
            sView->forceActiveFocus();
            const int beforeImage = sLines.size();
            const QString imagePasteStart = pageEval(QStringLiteral(
                "(() => {"
                " const canvas = document.createElement('canvas');"
                " canvas.width = 3000; canvas.height = 1500;"
                " const ctx = canvas.getContext('2d');"
                " ctx.fillStyle = '#3366ff'; ctx.fillRect(0, 0, 3000, 1500);"
                " ctx.fillStyle = '#ffffff'; ctx.font = '160px sans-serif';"
                " ctx.fillText('SELFTEST IMAGE', 120, 820);"
                " canvas.toBlob((blob) => {"
                "   if (!blob) return;"
                "   const file = new File([blob], 'selftest.png', { type: 'image/png' });"
                "   const dt = new DataTransfer(); dt.items.add(file);"
                "   const input = document.querySelector('[data-testid=session-input]');"
                "   if (!input) return; input.focus();"
                "   let ev;"
                "   try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }); }"
                "   catch (e) { ev = new Event('paste', { bubbles: true, cancelable: true }); }"
                "   if (!ev.clipboardData)"
                "     Object.defineProperty(ev, 'clipboardData', { value: dt });"
                "   input.dispatchEvent(ev);"
                " }, 'image/png');"
                " return 'ok'; })()"));
            const bool imageChips = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const strip = document.querySelector('[data-testid=session-attachments]');"
                    " return strip && strip.querySelectorAll('img').length === 1 ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 20000);
            // 原始是 PNG；缩略图必须是降采样后的 WebP/JPEG（还是 PNG 说明管线没走）
            const QString imageChipSrc = pageEval(QStringLiteral(
                "(() => { const img = document.querySelector('[data-testid=session-attachments] img');"
                " return img ? img.src.slice(0, 24) : 'none'; })()"));
            // 解码缩略图量尺寸：3000×1500 等比缩到长边 2048 → 2048×1024
            pageEval(QStringLiteral(
                "window.__steerImageDims = 'pending'; (() => {"
                " const img = document.querySelector('[data-testid=session-attachments] img');"
                " if (!img) { window.__steerImageDims = 'missing'; return 'missing'; }"
                " const probe = new Image();"
                " probe.onload = () => { window.__steerImageDims = probe.naturalWidth + 'x' + probe.naturalHeight; };"
                " probe.onerror = () => { window.__steerImageDims = 'error'; };"
                " probe.src = img.src; return 'ok'; })()"));
            waitUntil([&] {
                return pageEval(QStringLiteral("window.__steerImageDims || ''")).contains(QLatin1Char('x'));
            }, 5000);
            const QString imageDims = pageEval(QStringLiteral("window.__steerImageDims || ''"));
            const bool imageReencoded = imageChipSrc.startsWith(QStringLiteral("data:image/webp"))
                || imageChipSrc.startsWith(QStringLiteral("data:image/jpeg"));
            const QString typedImageResult = pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return window.__steerType(el, 'text:图片粘贴', false); })()"));
            const int beforeImagePrompt = sLines.size();
            const bool clickedImageSend = clickTestID(QStringLiteral("session-send"));
            const bool imagePromptAnswered = waitUntil([&] {
                for (int i = beforeImagePrompt; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("response")
                        && o.value("command").toString() == QLatin1String("prompt")
                        && o.value("success").toBool())
                        return true;
                }
                return false;
            }, 10000);
            // 脚本后端收到的图片数（用户消息 message_end 的 content 里回显的 image 块）
            int echoedImages = 0;
            QString echoedMime;
            const bool imageEchoed = waitUntil([&] {
                echoedImages = 0;
                echoedMime.clear();
                for (int i = beforeImagePrompt; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() != QLatin1String("message_end"))
                        continue;
                    const QJsonObject message = o.value("message").toObject();
                    if (message.value("role").toString() != QLatin1String("user"))
                        continue;
                    const QJsonArray blocks = message.value("content").toArray();
                    for (const QJsonValue &block : blocks) {
                        const QJsonObject b = block.toObject();
                        if (b.value("type").toString() != QLatin1String("image"))
                            continue;
                        echoedImages += 1;
                        echoedMime = b.value("mimeType").toString();
                    }
                }
                return echoedImages == 1;
            }, 10000);
            // 一轮收场（发送位回到空闲）再把转录滚到底看用户横幅
            const bool imageSettled = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=session-send]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 15000);
            scrollTo(QStringLiteral("el.scrollHeight"));
            const bool imageBanner = waitUntil([&] {
                scrollTo(QStringLiteral("el.scrollHeight"));
                return pageEval(QStringLiteral(
                    "(() => { const img = document.querySelector('[data-testid=user-images] img');"
                    " return img && img.src.indexOf('data:image/') === 0 ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 15000);
            const bool attachmentsCleared = pageEval(QStringLiteral(
                "!document.querySelector('[data-testid=session-attachments]') ? 'true' : 'false'"))
                == QLatin1String("true");
            // 快照路径：切走（视图卸载）再切回（重建），get_entries 里仍有图片
            const QString imageNid = call(selfTest, "activeNid").toString();
            call(selfTest, "addSheetTo", imageNid, QVariant(), 1);
            call(selfTest, "activateTab", imageNid, 1, 2);
            const bool imageUnloaded = waitUntil([&] {
                return findItem(window->contentItem(), "piSessionWebView") == nullptr;
            });
            call(selfTest, "activateTab", imageNid, 0, 2);
            const bool imageReloaded = waitUntil([&] {
                return findItem(window->contentItem(), "piSessionWebView") != nullptr;
            });
            sView = findItem(window->contentItem(), "piSessionWebView");
            if (sView)
                call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            const bool snapshotImage = waitUntil([&] {
                scrollTo(QStringLiteral("el.scrollHeight"));
                return pageEval(QStringLiteral(
                    "(() => { const img = document.querySelector('[data-testid=user-images] img');"
                    " return img && img.src.indexOf('data:image/') === 0 ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 15000);
            const bool imageOk = imagePasteStart == QLatin1String("ok") && imageChips && imageReencoded
                && imageDims == QLatin1String("2048x1024") && typedImageResult == QLatin1String("ok")
                && clickedImageSend && imagePromptAnswered && imageEchoed && echoedImages == 1
                && echoedMime.startsWith(QStringLiteral("image/")) && echoedMime != QLatin1String("image/png")
                && imageSettled && imageBanner && attachmentsCleared && imageUnloaded && imageReloaded
                && snapshotImage;
            if (!imageOk)
                qDebug().noquote() << "    [SC13 诊断] start =" << imagePasteStart << "chips =" << imageChips
                                   << "src =" << imageChipSrc << "dims =" << imageDims
                                   << "typed =" << typedImageResult << "clicked =" << clickedImageSend
                                   << "answered =" << imagePromptAnswered << "echoed =" << imageEchoed
                                   << "count =" << echoedImages << "mime =" << echoedMime
                                   << "settled =" << imageSettled << "banner =" << imageBanner
                                   << "cleared =" << attachmentsCleared << "unloaded =" << imageUnloaded
                                   << "reloaded =" << imageReloaded << "snapshot =" << snapshotImage;
            check(imageOk, "SCRIPTED：真引擎粘贴图片 → 降采样附件 → 发送带 images → 后端回显 → 横幅与快照都渲染");

            // SC14. 图片交互打磨（Q40 后续）：
            // (a) 剪贴板多表示仲裁——Excel/Numbers 复制单元格时同时有制表符文本、
            //     表格 HTML 与合成 PNG。应用必须放行文本（不拦默认、不挂 chip），
            //     否则表格会被粘贴成图片。合成 paste 不执行浏览器默认插入，确认
            //     没被拦后用输入命令模拟默认落字。
            // (b) pane 级 drop——文件落在转录区（不是 composer）也进附件条；
            //     dropEffect 是 copy，悬停提示在 drop 后消失。真引擎里合成拖拽
            //     不进入 drag 事件的数据集市（Chromium 对 new DataTransfer() 的
            //     dropEffect 赋值是 no-op），所以用可观察的垫片记应用写入的值；
            //     应用读的是 files/types，形状与真 DataTransfer 一致。
            // (c) 看图面——真鼠标点缩略图打开、合成滚轮缩放改变 transform、
            //     点空白关闭、焦点回到缩略图。
            sView->forceActiveFocus();
            pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "window.__steerTable = 'pending'; (() => {"
                " const canvas = document.createElement('canvas');"
                " canvas.width = 40; canvas.height = 40;"
                " canvas.getContext('2d').fillRect(0, 0, 40, 40);"
                " canvas.toBlob((blob) => {"
                "   if (!blob) { window.__steerTable = 'no-blob'; return; }"
                "   const file = new File([blob], 'table.png', { type: 'image/png' });"
                "   const dt = new DataTransfer(); dt.items.add(file);"
                "   dt.setData('text/plain', '姓名\\t年龄\\n张三\\t30');"
                "   dt.setData('text/html', '<table><tr><td>姓名</td><td>年龄</td></tr></table>');"
                "   const input = document.querySelector('[data-testid=session-input]');"
                "   if (!input) { window.__steerTable = 'no-input'; return; }"
                "   input.focus();"
                "   let ev;"
                "   try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }); }"
                "   catch (e) { ev = new Event('paste', { bubbles: true, cancelable: true }); }"
                "   if (!ev.clipboardData) Object.defineProperty(ev, 'clipboardData', { value: dt });"
                "   input.dispatchEvent(ev);"
                "   const prevented = ev.defaultPrevented;"
                "   if (!prevented) document.execCommand('insertText', false, '姓名\\t年龄');"
                "   setTimeout(() => {"
                "     const chips = document.querySelectorAll("
                "       '[data-testid=session-attachments] > [data-testid^=session-attachment-]').length;"
                "     window.__steerTable = JSON.stringify({ prevented: prevented, chips: chips, value: window.__steerVal(input) });"
                "   }, 400);"
                " }, 'image/png');"
                " return 'ok'; })()"));
            waitUntil([&] {
                const QString state = pageEval(QStringLiteral("window.__steerTable || ''"));
                return !state.isEmpty() && state != QLatin1String("pending");
            }, 5000);
            const QJsonObject tableResult =
                QJsonDocument::fromJson(pageEval(QStringLiteral("window.__steerTable || ''")).toUtf8()).object();
            // 「不拦成图片」的语义判据 = 无附件 chip 且表格文本落草稿。CM6 的
            // 内建粘贴道插入文本时自己 preventDefault，prevented 不再等于
            // 「被仲裁拦下」（textarea 时代无人 preventDefault 的旧判据退役）
            const bool tableOk = tableResult.value("chips").toInt() == 0
                && tableResult.value("value").toString().contains(QLatin1Char('\t'));
            // 清掉模拟落字的草稿，别把表格文字带进后面的 drop 场景
            pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return window.__steerType(el, '', false); })()"));

            pageEval(QStringLiteral(
                "window.__steerDrop = 'pending'; (() => {"
                " const canvas = document.createElement('canvas');"
                " canvas.width = 64; canvas.height = 64;"
                " canvas.getContext('2d').fillRect(0, 0, 64, 64);"
                " canvas.toBlob((blob) => {"
                "   if (!blob) { window.__steerDrop = 'no-blob'; return; }"
                "   const file = new File([blob], 'pane-drop.png', { type: 'image/png' });"
                "   const dt = { files: [file], types: ['Files'], _dropEffect: 'none',"
                "     get dropEffect() { return this._dropEffect; },"
                "     set dropEffect(v) { this._dropEffect = v; } };"
                "   const target = document.querySelector('[data-testid=transcript]');"
                "   if (!target) { window.__steerDrop = 'no-target'; return; }"
                "   const over = new Event('dragover', { bubbles: true, cancelable: true });"
                "   Object.defineProperty(over, 'dataTransfer', { value: dt });"
                "   target.dispatchEvent(over);"
                "   const drop = new Event('drop', { bubbles: true, cancelable: true });"
                "   Object.defineProperty(drop, 'dataTransfer', { value: dt });"
                "   target.dispatchEvent(drop);"
                "   setTimeout(() => {"
                "     const chips = document.querySelectorAll("
                "       '[data-testid=session-attachments] > [data-testid^=session-attachment-]').length;"
                "     const hint = !!document.querySelector('[data-testid=session-image-drop]');"
                "     window.__steerDrop = JSON.stringify({ chips: chips, effect: dt.dropEffect,"
                "       prevented: drop.defaultPrevented, hint: hint });"
                "   }, 800);"
                " }, 'image/png');"
                " return 'ok'; })()"));
            waitUntil([&] {
                const QString state = pageEval(QStringLiteral("window.__steerDrop || ''"));
                return !state.isEmpty() && state != QLatin1String("pending");
            }, 5000);
            const QJsonObject dropResult =
                QJsonDocument::fromJson(pageEval(QStringLiteral("window.__steerDrop || ''")).toUtf8()).object();
            const bool dropOk = dropResult.value("chips").toInt() == 1
                && dropResult.value("effect").toString() == QLatin1String("copy")
                && dropResult.value("prevented").toBool()
                && !dropResult.value("hint").toBool();
            // 收起拖进来的那张，看图场景从干净状态开始
            pageEval(QStringLiteral(
                "(() => { const chip = document.querySelector('[data-testid^=session-attachment-remove-]');"
                " if (chip) chip.click(); return 'ok'; })()"));
            waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!document.querySelector('[data-testid=session-attachments]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 3000);

            scrollToCenter(QStringLiteral("user-image-0"));
            const bool clickedThumb = clickTestID(QStringLiteral("user-image-0"));
            const bool lightboxOpen = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=image-lightbox]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 5000);
            const QString wheelStart = pageEval(QStringLiteral(
                "(() => { const stage = document.querySelector('[data-testid=image-lightbox-stage]');"
                " const img = document.querySelector('[data-testid=image-lightbox-image]');"
                " if (!stage || !img) return 'missing';"
                " const r = stage.getBoundingClientRect();"
                " stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,"
                "   deltaY: -240, clientX: r.x + r.width * 0.7, clientY: r.y + r.height * 0.4 }));"
                " return img.getAttribute('data-zoom') || ''; })()"));
            const bool zoomed = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const img = document.querySelector('[data-testid=image-lightbox-image]');"
                    " return img && img.getAttribute('data-zoom') !== '1' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 3000);
            const QString zoomTransform = pageEval(QStringLiteral(
                "(() => { const img = document.querySelector('[data-testid=image-lightbox-image]');"
                " return img ? img.style.transform : 'missing'; })()"));
            const QString blankClose = pageEval(QStringLiteral(
                "(() => { const stage = document.querySelector('[data-testid=image-lightbox-stage]');"
                " if (!stage) return 'missing';"
                " stage.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return 'ok'; })()"));
            const bool lightboxClosed = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!document.querySelector('[data-testid=image-lightbox]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 3000);
            const bool focusReturned = pageEval(QStringLiteral(
                "(() => { const thumb = document.querySelector('[data-testid=user-image-0]');"
                " return thumb && document.activeElement === thumb ? 'true' : 'false'; })()"))
                == QLatin1String("true");
            const bool imageUxOk = tableOk && dropOk && clickedThumb && lightboxOpen
                && wheelStart != QLatin1String("missing") && zoomed
                && zoomTransform.contains(QLatin1String("scale(")) && blankClose == QLatin1String("ok")
                && lightboxClosed && focusReturned;
            if (!imageUxOk)
                qDebug().noquote() << "    [SC14 诊断] table =" << tableResult << "drop =" << dropResult
                                   << "clicked =" << clickedThumb << "open =" << lightboxOpen
                                   << "wheel =" << wheelStart << "zoomed =" << zoomed
                                   << "transform =" << zoomTransform << "close =" << blankClose
                                   << "closed =" << lightboxClosed << "focus =" << focusReturned;
            check(imageUxOk, "SCRIPTED：表格多表示不拦成图片；转录区 drop 进附件条；看图面滚轮缩放与点空白关闭、焦点归还");

            // SC15. 结构化提问（ask_user_question）：脚本后端发 zu.ask 公告
            // 条目（entry_appended）→ 页面挂卡 → 真实点击选项、翻页、Submit →
            // 脚本后端收到 accept 与逐题答案并写收据 → 收据条目退休卡片。
            const int beforeAsk = sLines.size();
            sSend(QStringLiteral("{\"id\":\"s15\",\"type\":\"prompt\",\"message\":\"ask:提问\"}"));
            const bool askCardShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=ask-card]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 15000);
            const QString askProgress = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=ask-progress]');"
                " return el ? el.textContent : 'missing'; })()"));
            const bool askProgressOk = askProgress.contains(QLatin1Char('1')) && askProgress.contains(QLatin1Char('2'));
            const bool clickedAskDb = clickTestID(QStringLiteral("ask-option-0"));
            const bool clickedAskNext = clickTestID(QStringLiteral("ask-next"));
            const bool clickedAskCache = clickTestID(QStringLiteral("ask-option-1"));
            const bool clickedAskSubmit = clickTestID(QStringLiteral("ask-submit"));
            // 脚本后端对 _zu/ask/answer 的应答：delivered "live" 证明命令真的到了
            const bool askAnswered = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("response")
                    && o.value("command").toString() == QLatin1String("_zu/ask/answer")
                    && o.value("success").toBool()
                    && o.value("data").toObject().value("delivered").toString() == QLatin1String("live");
            }, 10000);
            // 收据条目里保留着 accept 与逐题答案（后端收到的就是这些）
            QString askReceiptDiag;
            const bool askReceiptOk = waitPaper([&](const QJsonObject &o) {
                if (o.value("type").toString() != QLatin1String("entry_appended"))
                    return false;
                const QJsonObject entry = o.value("entry").toObject();
                if (entry.value("customType").toString() != QLatin1String("zu.ask.answer"))
                    return false;
                const QJsonObject data = entry.value("data").toObject();
                askReceiptDiag = QString::fromUtf8(QJsonDocument(data).toJson(QJsonDocument::Compact));
                if (data.value("toolCallId").toString() != QLatin1String("toolcall-scripted-ask-1"))
                    return false;
                const QJsonObject response = data.value("response").toObject();
                if (response.value("action").toString() != QLatin1String("accept"))
                    return false;
                const QJsonArray answers = response.value("answers").toArray();
                if (answers.size() != 2)
                    return false;
                const QJsonArray first = answers.at(0).toObject().value("labels").toArray();
                const QJsonArray second = answers.at(1).toObject().value("labels").toArray();
                askReceiptDiag += QStringLiteral(" [n=%1 f=%2/%3 s=%4/%5]")
                                      .arg(answers.size())
                                      .arg(first.size())
                                      .arg(first.at(0).toString())
                                      .arg(second.size())
                                      .arg(second.at(0).toString());
                return first.size() == 1 && first.at(0).toString() == QLatin1String("SQLite")
                    && second.size() == 1 && second.at(0).toString() == QString::fromUtf8("不加");
            }, 10000);
            const bool askRetired = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!document.querySelector('[data-testid=ask-card]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 8000);
            const bool askSettled = waitUntil([&] {
                for (int i = beforeAsk; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled"))
                        return true;
                }
                return false;
            }, 15000);
            const bool askOk = askCardShown && askProgressOk && clickedAskDb && clickedAskNext
                && clickedAskCache && clickedAskSubmit && askAnswered && askReceiptOk && askRetired && askSettled;
            if (!askOk)
                qDebug().noquote() << "    [SC15 诊断] card =" << askCardShown << "progress =" << askProgress
                                   << "clicks =" << clickedAskDb << clickedAskNext << clickedAskCache << clickedAskSubmit
                                   << "answered =" << askAnswered << "receipt =" << askReceiptOk
                                   << "receiptData =" << askReceiptDiag
                                   << "retired =" << askRetired << "settled =" << askSettled
                                   << "body =" << pageEval(QStringLiteral("document.body.innerText.slice(0, 300)"));
            check(askOk, "SCRIPTED：ask 卡片出现、真实选题并提交，后端收到 accept 与答案，收据退休卡片");

            // SC16. 计划面板：todos 剧本经 todo_* 工具回 details.plan → 计划
            // 横幅显示当前项 → 真实点击开面板 → 非模态（无遮罩、composer 可
            // 聚焦）与几何约束（面板底不压停靠栈）→ 添加与勾选发
            // _zu/todos/write → 脚本后端按 op 改计划回显，面板与横幅据应答
            // 更新（事件驱动，无轮询）。
            const int beforeTodos = sLines.size();
            // 诊断缝：页面级 error 监听（SC10 的宿主探针只有 message，这里补
            // file/line/stack），失败诊断时随 [SC16 诊断] 打印
            pageEval(QStringLiteral(
                "(() => { window.__sc16errs = [];"
                " window.addEventListener('error', (e) => window.__sc16errs.push({ msg: e.message, file: e.filename, line: e.lineno, col: e.colno, stack: e.error && e.error.stack }));"
                " window.addEventListener('unhandledrejection', (e) => window.__sc16errs.push({ msg: 'rejection: ' + String(e.reason), stack: e.reason && e.reason.stack }));"
                " return 'ok'; })()"));
            sSend(QStringLiteral("{\"id\":\"s16\",\"type\":\"prompt\",\"message\":\"todos:做计划\"}"));
            const bool todosSettled = waitUntil([&] {
                for (int i = beforeTodos; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled"))
                        return true;
                }
                return false;
            }, 20000);
            // 横幅：todo_update 把 t-1 置为进行中，当前项标题进横幅
            const bool bannerShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=plan-banner]');"
                    " return el && el.textContent.includes('写计划面板') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 10000);
            const bool clickedBanner = clickTestID(QStringLiteral("plan-banner"));
            const bool panelOpen = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const b = document.querySelector('[data-testid=plan-banner]');"
                    " return b && b.getAttribute('aria-expanded') === 'true' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            const bool panelHasItem = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=plan-item-t-1]');"
                    " return el && el.textContent.includes('写计划面板') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            // 非模态：没有遮罩/背板元素；composer 输入框仍可聚焦（真实点击）——
            // 面板开着不影响对话的任何交互
            const bool noScrim = pageEval(QStringLiteral(
                "!document.querySelector('[data-testid=plan-backdrop]') ? 'true' : 'false'"))
                == QLatin1String("true");
            const bool clickedComposerInput = clickTestID(QStringLiteral("session-input"));
            const bool composerFocusable = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return el && document.activeElement === el ? 'true' : 'false'; })()"))
                == QLatin1String("true");
            // 几何约束（composer dock 架构）：计划节是停靠栈内的折叠节，摘要行
            // 在 composer dock 内、输入道上方（bar 堆在发丝线上方，docs/composer-dock.md §2）
            const QString panelGeometry = pageEval(QStringLiteral(
                "(() => { const p = document.querySelector('[data-testid=plan-banner]');"
                " const c = document.querySelector('[data-testid=composer]');"
                " const i = document.querySelector('[data-testid=session-input]');"
                " if (!p || !c || !i) return 'missing';"
                " if (!c.contains(p)) return 'false:not-in-dock';"
                " const pr = p.getBoundingClientRect(); const ir = i.getBoundingClientRect();"
                " return pr.bottom <= ir.top + 0.5 && pr.top >= 0 ? 'true' : 'false:' + JSON.stringify({ pb: pr.bottom, it: ir.top, pt: pr.top }); })()"));
            const bool geometryOk = panelGeometry == QLatin1String("true");
            // 添加：React 受控输入走原生 setter + input 事件（照 SC6 的手法），
            // 再真实点击添加钮。分步 try/catch：抛错时带回栈，诊断不再猜
            const QString typedAddJson = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=plan-add-input]');"
                " if (!el) return JSON.stringify({ step: 'missing' });"
                " const out = { step: 'start', tag: el.tagName };"
                " try {"
                "  const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');"
                "  out.desc = d ? (d.get ? 'accessor' : 'data') : 'null';"
                "  if (!d || !d.set) { out.step = 'no-setter'; return JSON.stringify(out); }"
                "  d.set.call(el, '面板加的一步');"
                "  out.step = 'set-ok';"
                "  el.dispatchEvent(new Event('input', { bubbles: true }));"
                "  out.step = 'dispatch-ok';"
                "  out.value = el.value;"
                "  return JSON.stringify(out);"
                " } catch (e) { out.err = e.message; out.stack = e.stack; return JSON.stringify(out); } })()"));
            const bool typedAdd = typedAddJson.contains(QLatin1String("dispatch-ok"));
            const bool clickedAdd = clickTestID(QStringLiteral("plan-add"));
            // 后端收到 add op（origin user）且回显的计划里有它
            const bool addApplied = waitPaper([](const QJsonObject &o) {
                if (o.value("type").toString() != QLatin1String("response")
                    || o.value("command").toString() != QLatin1String("_zu/todos/write")
                    || !o.value("success").toBool())
                    return false;
                const QJsonArray todos = o.value("data").toObject().value("plan").toObject().value("todos").toArray();
                for (const QJsonValue &item : todos) {
                    if (item.toObject().value("title").toString() == QString::fromUtf8("面板加的一步")
                        && item.toObject().value("origin").toString() == QLatin1String("user"))
                        return true;
                }
                return false;
            }, 10000);
            const bool addItemShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=plan-item-t-2]');"
                    " return el && el.textContent.includes('面板加的一步') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            // 勾选：真实点击 t-2 的勾选圆 → update op → 回显 done → 勾选态回画
            const bool clickedPlanToggle = clickTestID(QStringLiteral("plan-toggle-t-2"));
            const bool updateApplied = waitPaper([](const QJsonObject &o) {
                if (o.value("type").toString() != QLatin1String("response")
                    || o.value("command").toString() != QLatin1String("_zu/todos/write")
                    || !o.value("success").toBool())
                    return false;
                const QJsonArray todos = o.value("data").toObject().value("plan").toObject().value("todos").toArray();
                for (const QJsonValue &item : todos) {
                    if (item.toObject().value("id").toString() == QLatin1String("t-2")
                        && item.toObject().value("status").toString() == QLatin1String("done"))
                        return true;
                }
                return false;
            }, 10000);
            const bool toggleRepainted = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=plan-toggle-t-2]');"
                    " return el && el.getAttribute('aria-checked') === 'true' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            const bool todosOk = todosSettled && bannerShown && clickedBanner && panelOpen && panelHasItem
                && noScrim && clickedComposerInput && composerFocusable && geometryOk
                && typedAdd && clickedAdd && addApplied && addItemShown && clickedPlanToggle && updateApplied && toggleRepainted;
            if (!todosOk)
                qDebug().noquote() << "    [SC16 诊断] settled =" << todosSettled << "banner =" << bannerShown
                                   << "openClick =" << clickedBanner << "panel =" << panelOpen << "item =" << panelHasItem
                                   << "noScrim =" << noScrim << "composerClick =" << clickedComposerInput
                                   << "composerFocus =" << composerFocusable << "geometry =" << panelGeometry
                                   << "typed =" << typedAdd << "addClick =" << clickedAdd << "addApplied =" << addApplied
                                   << "addShown =" << addItemShown << "toggleClick =" << clickedPlanToggle
                                   << "updateApplied =" << updateApplied << "repaint =" << toggleRepainted
                                   << "errs =" << pageEval(QStringLiteral("JSON.stringify(window.__sc16errs || [])"))
                                   << "typed =" << typedAdd << "typedJson =" << typedAddJson
                                   << "body =" << pageEval(QStringLiteral("document.body.innerText.slice(0, 400)"));
            check(todosOk, "SCRIPTED：计划横幅显示当前项，真实点击开合折叠节（无遮罩、composer 可聚焦、节在停靠栈内输入上方），添加与勾选经 _zu/todos/write 落到脚本后端并按应答回画");

            // SC16b. 会话标题（权威状态条目 + 派生投影）：title 剧本的
            // first_input 截断立即上屏 → generated sidecar 桩异步收敛 →
            // composer 打字 /rename 走 set_session_name（custom 永远赢）→
            // 隐藏卸载再切回，快照从权威条目恢复标题。页签标题读壳侧 handle
            // （页面 reportTitle → 桥 title 属性 → sheet 转写），全链路与
            // SC-W 的 web 标题上报同缝。编号照 SC2b 先例：须在 SC17（/quit
            // 退休本 sheet）之前跑。
            const int beforeTitle = sLines.size();
            sSend(QStringLiteral("{\"id\":\"s18\",\"type\":\"prompt\",\"message\":\"title:会话标题自检\"}"));
            auto titleEntry = [](const QJsonObject &o, const QString &source) {
                if (o.value("type").toString() != QLatin1String("entry_appended"))
                    return false;
                const QJsonObject entry = o.value("entry").toObject();
                return entry.value("customType").toString() == QLatin1String("zu.session_title")
                    && entry.value("data").toObject().value("source").toString() == source;
            };
            const bool firstInputEntry = waitPaper([&](const QJsonObject &o) { return titleEntry(o, QLatin1String("first_input")); });
            const bool firstInputTab = waitUntil([&] {
                return call(selfTest, "sheetTitle", sId, {}, 1).toString() == QString::fromUtf8("title:会话标题自检");
            }, 10000);
            const bool generatedEntry = waitPaper([&](const QJsonObject &o) { return titleEntry(o, QLatin1String("generated")); }, 10000);
            const bool generatedTab = waitUntil([&] {
                return call(selfTest, "sheetTitle", sId, {}, 1).toString() == QString::fromUtf8("会话速写：title:会话标题自检");
            }, 10000);
            // 本轮收场再打字（发送位回 send）
            const bool titleSettled = waitUntil([&] {
                for (int i = beforeTitle; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled"))
                        return true;
                }
                return false;
            }, 20000);
            sView->forceActiveFocus();
            const QString typedRename = pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return window.__steerType(el, '/rename 自检改名', false); })()"));
            const bool clickedRenameSend = clickTestID(QStringLiteral("session-send"));
            const bool renameApplied = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("response")
                    && o.value("command").toString() == QLatin1String("set_session_name")
                    && o.value("success").toBool();
            }, 10000);
            const bool customEntry = waitPaper([&](const QJsonObject &o) { return titleEntry(o, QLatin1String("custom")); });
            const bool customTab = waitUntil([&] {
                return call(selfTest, "sheetTitle", sId, {}, 1).toString() == QString::fromUtf8("自检改名");
            }, 10000);
            // 隐藏卸载再切回：标题从快照的权威条目恢复（页面重投影再上报）
            const QString tNid = call(selfTest, "activeNid").toString();
            call(selfTest, "addSheetTo", tNid, QVariant(), 1);
            call(selfTest, "activateTab", tNid, 1, 2);
            const bool titleUnloaded = waitUntil([&] {
                return findItem(window->contentItem(), "piSessionWebView") == nullptr;
            });
            call(selfTest, "activateTab", tNid, 0, 2);
            const bool titleReloaded = waitUntil([&] {
                return findItem(window->contentItem(), "piSessionWebView") != nullptr;
            });
            sView = findItem(window->contentItem(), "piSessionWebView");
            if (sView)
                call(selfTest, "attachJsProbe", QVariant::fromValue<QObject *>(sView), {}, 1);
            const bool snapshotRestored = waitPaper([](const QJsonObject &o) {
                if (o.value("type").toString() != QLatin1String("response")
                    || o.value("command").toString() != QLatin1String("get_entries")
                    || !o.value("success").toBool())
                    return false;
                const QJsonArray entries = o.value("data").toObject().value("entries").toArray();
                for (const QJsonValue &v : entries) {
                    const QJsonObject e = v.toObject();
                    if (e.value("customType").toString() == QLatin1String("zu.session_title")
                        && e.value("data").toObject().value("source").toString() == QLatin1String("custom"))
                        return true;
                }
                return false;
            }, 15000);
            const bool titleSurvived = waitUntil([&] {
                return call(selfTest, "sheetTitle", sId, {}, 1).toString() == QString::fromUtf8("自检改名");
            }, 10000);
            const bool titleOk = firstInputEntry && firstInputTab && generatedEntry && generatedTab
                && titleSettled && typedRename == QLatin1String("ok") && clickedRenameSend
                && renameApplied && customEntry && customTab
                && titleUnloaded && titleReloaded && snapshotRestored && titleSurvived;
            if (!titleOk)
                qDebug().noquote() << "    [SC16b 诊断] firstEntry =" << firstInputEntry << "firstTab =" << firstInputTab
                                   << "genEntry =" << generatedEntry << "genTab =" << generatedTab
                                   << "settled =" << titleSettled << "typed =" << typedRename
                                   << "sendClick =" << clickedRenameSend << "renameApplied =" << renameApplied
                                   << "customEntry =" << customEntry << "customTab =" << customTab
                                   << "unloaded =" << titleUnloaded << "reloaded =" << titleReloaded
                                   << "snapshot =" << snapshotRestored << "survived =" << titleSurvived
                                   << "handleTitle =" << call(selfTest, "sheetTitle", sId, {}, 1).toString();
            check(titleOk, "SCRIPTED：会话标题 first_input/generated 依次收敛上页签，/rename 的 custom 永远赢，隐藏切回快照恢复标题");
            // SC18. 用户消息导航 rail：bulk 长转录一条提问一个刻度（左缘
            // 12/宽 24），滚回顶 active 落第一刻度，真实 hover 出两段预览
            // 气泡，真实点击刻度 align-start 跳转且 scroll-spy 加深，focus
            // 也开气泡，窄容器整体隐藏。几何与交互全走真实鼠标/布局。
            const QSize railOldSize = window->size();
            window->resize(1400, 900);
            pump(120);
            const bool railShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=message-rail]');"
                    " return el && getComputedStyle(el).visibility === 'visible' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            const QString railMetrics = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=message-rail]');"
                " const host = el && el.parentElement;"
                " if (!el || !host) return 'missing';"
                " const r = el.getBoundingClientRect(); const h = host.getBoundingClientRect();"
                " return JSON.stringify({ left: r.left - h.left, width: r.width, setsize: Number(el.getAttribute('data-setsize')) }); })()"));
            const QJsonObject railM = QJsonDocument::fromJson(railMetrics.toUtf8()).object();
            // 刻度总数与剧本解耦：比对线上真实收到的 user message_end（到此刻
            // 各 SC 发过的全部 prompt），不写死场景常量。按 timestamp 去重——
            // 隐藏再切回会重放在途一轮的事件，同一条 message_end 会到两次
            QSet<double> userTs;
            for (const QJsonObject &o : papers())
                if (o.value("type").toString() == QLatin1String("message_end")
                    && o.value("message").toObject().value("role").toString() == QLatin1String("user"))
                    userTs.insert(o.value("message").toObject().value("timestamp").toDouble());
            const int userEnds = userTs.size();
            const bool railGeometry = railM.value("left").toDouble() >= 11.5 && railM.value("left").toDouble() <= 12.5
                && railM.value("width").toDouble() == 24 && userEnds >= 2 && railM.value("setsize").toInt() == userEnds;
            // 滚回顶：active 落第一刻度，rail 自滚到顶保证 tick-0 挂载
            pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                " if (el) el.scrollTop = 0; return 'ok'; })()"));
            const bool activeFirst = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const t = document.querySelector('[data-testid=message-rail-tick-0]');"
                    " return t && t.getAttribute('data-active') === 'true' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            // 真实 hover：移到 tick-0 中心，120ms 后气泡带首问预览
            auto hoverTestID = [&](const QString &testID) {
                const QString rect = pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=%1]');"
                    " if (!el) return ''; const r = el.getBoundingClientRect();"
                    " return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()")
                    .arg(testID));
                if (rect.isEmpty() || !sView)
                    return;
                const QJsonObject r = QJsonDocument::fromJson(rect.toUtf8()).object();
                mouseMove(window, sView->mapToScene(QPointF(r.value("x").toDouble(), r.value("y").toDouble())));
            };
            hoverTestID(QStringLiteral("message-rail-tick-0"));
            const bool hoverPopover = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const p = document.querySelector('[data-testid=message-rail-popover]');"
                    " return p && p.textContent.includes('text:你好') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 3000);
            // 移开收起气泡，再真实点击 tick-2：align-start 落顶 + spy 加深
            mouseMove(window, sView ? sView->mapToScene(QPointF(700, 450)) : QPointF(700, 450));
            pump(150);
            const bool clickedTick = clickTestID(QStringLiteral("message-rail-tick-2"));
            const bool jumpAligned = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const sc = document.querySelector('[data-testid=session-transcript]');"
                    " if (!sc) return 'false'; const sr = sc.getBoundingClientRect();"
                    " const us = Array.from(sc.querySelectorAll('[data-testid=user-message]'));"
                    " return us.some((u) => Math.abs(u.getBoundingClientRect().top - sr.top) <= 2) ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            const bool activeFollows = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const t = document.querySelector('[data-testid=message-rail-tick-2]');"
                    " return t && t.getAttribute('data-active') === 'true' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 5000);
            // 键盘可达：focus 当前 active 刻度也开气泡。真实点击已把焦点落在
            // 它上面，再 focus 是 no-op 不发事件——先 blur 再 focus 走完整路径
            pageEval(QStringLiteral(
                "(() => { const t = document.querySelector('[data-testid=message-rail-tick-2]');"
                " if (t) { t.blur(); t.focus(); } return 'ok'; })()"));
            const bool focusPopover = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=message-rail-popover]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 5000);
            // 窄容器门：760 宽 sheet 必 <864 → 隐藏；恢复再现
            window->resize(760, 800);
            pump(120);
            const bool narrowHidden = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=message-rail]');"
                    " return el && getComputedStyle(el).visibility === 'hidden' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 3000);
            window->resize(1400, 900);
            pump(120);
            const bool wideBack = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=message-rail]');"
                    " return el && getComputedStyle(el).visibility === 'visible' ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 3000);
            window->resize(railOldSize);
            const bool railOk = railShown && railGeometry && activeFirst && hoverPopover
                && clickedTick && jumpAligned && activeFollows && focusPopover && narrowHidden && wideBack;
            if (!railOk)
                qDebug().noquote() << "    [SC18 诊断] shown =" << railShown << "geometry =" << railMetrics << "userEnds =" << userEnds
                                   << "activeFirst =" << activeFirst << "hover =" << hoverPopover
                                   << "tickClick =" << clickedTick << "aligned =" << jumpAligned
                                   << "activeFollows =" << activeFollows << "focus =" << focusPopover
                                   << "narrow =" << narrowHidden << "wideBack =" << wideBack
                                   << "rect =" << lastRect << "hit =" << lastHit;
            check(railOk, "SCRIPTED：导航 rail 一条提问一个刻度（左 12/宽 24），hover/focus 出预览气泡，点击 align-start 跳转且 spy 加深，窄容器隐藏");

            // SC16c. 运行中发送三态（打断/引导/排队）：长剧本在跑时，真实键入
            // 草稿并按 Enter（排队，纯客户端暂存）/ ⌘Enter（引导，steer RPC）/
            // ⇧⌘Enter（打断，_zu/interrupt）；停靠区出现、空草稿主位变停止且
            // 停止后队列暂停。须在 SC17（/quit 退休本 sheet）之前跑。
            const int beforeLanes = sLines.size();
            sSend(QStringLiteral("{\"id\":\"s16c\",\"type\":\"prompt\",\"message\":\"long:发送三态\"}"));
            const bool lanesRunning = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("agent_start");
            }, 10000);
            // 键入草稿并按回车（原生 setter + input 事件让受控 textarea 认领，
            // 再发 keydown；meta+ctrl 同置使 mod 在任一平台判定下成立）
            auto typeEnter = [&](const QString &text, bool mod, bool shift) {
                // 先原生 setter + input 事件让受控 textarea 认领草稿（同 SC6），
                // 泵一下让 React 落定，再单独发 keydown——同一同步块里 input 与
                // keydown 连发时草稿还没认领，回车会按空草稿处理。
                const QString setJs = QLatin1String(kComposerHelpersJs) + QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " return window.__steerType(el, %1, false); })()")
                    .arg(QLatin1String("\"%1\"").arg(text));
                if (pageEval(setJs) != QLatin1String("ok"))
                    return false;
                pump(60);
                // CM6 keymap 按精确修饰键组合匹配（Mod 在 mac 展开 Meta、其余
                // Ctrl）：meta+ctrl 同置会拼出 Ctrl-Meta-Enter 落空——按页面
                // 平台只置其一（旧 Input 是平台 OR 判定，才允许同置）
                const QString keyJs = QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-input]');"
                    " if (!el) return 'no-input';"
                    " const mac = /Mac/.test(navigator.platform);"
                    " el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true,"
                    " metaKey: mac ? %1 : false, ctrlKey: mac ? false : %1, shiftKey: %2 })); return 'ok'; })()")
                    .arg(mod ? QLatin1String("true") : QLatin1String("false"))
                    .arg(shift ? QLatin1String("true") : QLatin1String("false"));
                return pageEval(keyJs) == QLatin1String("ok");
            };
            auto hasTestID = [&](const QString &testID) {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=%1]') ? 'true' : 'false'").arg(testID))
                    == QLatin1String("true");
            };
            // 排队：Enter → 客户端暂存（停靠区出现），不立即发 prompt
            const bool typedQueue = typeEnter(QStringLiteral("排队一句"), false, false);
            const QString queueInputVal = pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]'); return el ? window.__steerVal(el) : 'no-el'; })()"));
            const bool dockShown = waitUntil([&] { return hasTestID(QStringLiteral("session-staging")); }, 8000);
            const bool queueEntryShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid^=session-staging-entry-]');"
                    " return el && el.textContent.includes('排队一句') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 8000);
            // 引导：⌘Enter → steer RPC（后端收到）
            const bool typedSteer = typeEnter(QStringLiteral("引导一句"), true, false);
            const bool steerSent = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("response")
                    && o.value("command").toString() == QLatin1String("steer")
                    && o.value("success").toBool();
            }, 8000);
            // 打断：⇧⌘Enter → _zu/interrupt（后端收到），队列保留
            const bool typedInterrupt = typeEnter(QStringLiteral("打断一句"), true, true);
            const bool interruptSent = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("response")
                    && o.value("command").toString() == QLatin1String("_zu/interrupt")
                    && o.value("success").toBool();
            }, 10000);
            // 打断后队列里仍有「排队一句」（保留），清空草稿后主位变停止
            const bool queueSurvives = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid^=session-staging-entry-]');"
                    " return el && el.textContent.includes('排队一句') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 8000);
            const bool stopShown = waitUntil([&] { return hasTestID(QStringLiteral("session-stop")); }, 8000);
            const bool clickedStop = clickTestID(QStringLiteral("session-stop"));
            const bool pausedShown = waitUntil([&] { return hasTestID(QStringLiteral("session-staging-paused")); }, 8000);
            const bool lanesOk = lanesRunning && typedQueue && dockShown && queueEntryShown && typedSteer
                && steerSent && typedInterrupt && interruptSent && queueSurvives && stopShown && clickedStop && pausedShown;
            if (!lanesOk)
                qDebug().noquote() << "    [SC16c 诊断] running =" << lanesRunning << "typedQueue =" << typedQueue
                                   << "inputVal =" << queueInputVal
                                   << "dock =" << dockShown << "queueEntry =" << queueEntryShown << "typedSteer =" << typedSteer
                                   << "steer =" << steerSent << "typedInterrupt =" << typedInterrupt << "interrupt =" << interruptSent
                                   << "survives =" << queueSurvives << "stop =" << stopShown << clickedStop << "paused =" << pausedShown
                                   << "body =" << pageEval(QStringLiteral("document.body.innerText.slice(0, 300)"));
            check(lanesOk, "SCRIPTED：运行中三态发送（排队暂存/引导 steer/打断 interrupt），停靠区与暂停徽标就位");

            // visualize 点「打开」会切到浏览器页签、卸载会话视图；先记下会话
            // 页签的节点与下标，visualize 之后恢复，/quit（SC17）需要会话视图活着
            const QString vizNid = call(selfTest, "activeNid").toString();
            const QJsonObject vizActiveMap = QJsonDocument::fromJson(
                call(selfTest, "activeMapJson").toString().toUtf8()).object();
            const int vizSessionIdx = vizActiveMap.value(vizNid).toInt();
            // SC16d. visualize 卡（工具卡注册表的第一个消费者）：visualize 剧本回
            // details 引用 → 页面渲染注册卡（tool-card 包裹只在注册表命中时渲染，
            // 「其他」紧凑块没有这个包裹），caption/路径/Diff 行/两个打开动作与
            // HTML 提示就位；真实点击「打开」不崩。宿主侧的打开效果（应用内
            // 浏览器 sheet）由外壳通道 V 组与 ShellBridge 的白名单背书，这里不追。
            // details 指向的小文件在会话 cwd 下现建现删（.pi/artifacts/ 是
            // ARTIFACTS_RULE 的交付物去处；cwd 可能带 ~，先展开）
            const int beforeViz = sLines.size();
            QString vizCwd = sBridge ? sBridge->property("cwd").toString() : QString();
            if (vizCwd.startsWith(QLatin1String("~/")))
                vizCwd = QDir::homePath() + vizCwd.mid(1);
            const QString vizDir = vizCwd + QStringLiteral("/.pi/artifacts");
            QDir().mkpath(vizDir);
            const QString vizFiles[2] = { vizDir + QStringLiteral("/preview.html"),
                                          vizDir + QStringLiteral("/preview.before.html") };
            const QByteArray vizBody = QByteArrayLiteral(
                "<!doctype html><html><body><h1>steer selftest preview</h1></body></html>\n");
            for (const QString &name : vizFiles) {
                QFile fixture(name);
                if (fixture.open(QIODevice::WriteOnly | QIODevice::Truncate))
                    fixture.write(vizBody);
            }
            sSend(QStringLiteral("{\"id\":\"s19\",\"type\":\"prompt\",\"message\":\"visualize:看交付物\"}"));
            const bool vizSettled = waitUntil([&] {
                for (int i = beforeViz; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled"))
                        return true;
                }
                return false;
            }, 20000);
            // SC11 把列表留在了转录中部；visualize 卡是最后一行，虚拟化窗口外
            // 不挂载——先滚到底再等卡挂载（照 SC11 的滚底手法）
            pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                " if (el) el.scrollTop = el.scrollHeight; return 'ok'; })()"));
            const bool cardShown = waitUntil([&] {
                pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=session-transcript]');"
                    " if (el) el.scrollTop = el.scrollHeight; return 'ok'; })()"));
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=tool-card] [data-testid=visualize-card]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 10000);
            auto vizText = [&](const QString &testID) {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=%1]');"
                    " return el ? el.textContent : ''; })()").arg(testID));
            };
            const bool captionOk = vizText(QStringLiteral("visualize-filename"))
                                       .contains(QString::fromUtf8("自检交付物"));
            const bool pathOk = vizText(QStringLiteral("visualize-path")) == QLatin1String(".pi/artifacts/preview.html");
            const bool diffOk = vizText(QStringLiteral("visualize-diff-note")).contains(QString::fromUtf8(
                "Diff: .pi/artifacts/preview.before.html → .pi/artifacts/preview.html"));
            const bool buttonsOk = pageEval(QStringLiteral(
                "!!document.querySelector('[data-testid=visualize-open]')"
                " && !!document.querySelector('[data-testid=visualize-open-before]') ? 'true' : 'false'"))
                == QLatin1String("true");
            const bool hintOk = vizText(QStringLiteral("visualize-scripts-note"))
                                    .contains(QString::fromUtf8("本地文件；脚本会运行"));
            // 真实点击「打开」：web 可渲染类型走应用内浏览器 sheet（宿主按 cwd
            // 解析夹具文件成 file://）。点击后新 web 页签接管，会话视图可能随之
            // 卸载——「不崩」由自检进程活着走到后续断言背书，页面求值不再可信
            scrollToCenter(QStringLiteral("visualize-open"));
            const bool clickedOpen = clickTestID(QStringLiteral("visualize-open"));
            pump(400);
            for (const QString &name : vizFiles)
                QFile::remove(name);
            const bool vizOk = vizSettled && cardShown && captionOk && pathOk && diffOk && buttonsOk && hintOk
                && clickedOpen;
            if (!vizOk)
                qDebug().noquote() << "    [SC16d 诊断] settled =" << vizSettled << "card =" << cardShown
                                   << "caption =" << captionOk << "path =" << pathOk << "diff =" << diffOk
                                   << "buttons =" << buttonsOk << "hint =" << hintOk << "click =" << clickedOpen
                                   << "lastRect =" << lastRect << "lastHit =" << lastHit
                                   << "list =" << pageEval(QStringLiteral(
                                       "(() => { const sc = document.querySelector('[data-testid=session-transcript]');"
                                       " return JSON.stringify({ cards: document.querySelectorAll('[data-testid=tool-card]').length,"
                                       " compacts: document.querySelectorAll('[data-testid=tool-call]').length,"
                                       " viz: document.querySelectorAll('[data-testid=visualize-card]').length,"
                                       " st: sc ? Math.round(sc.scrollTop) : -1, sh: sc ? sc.scrollHeight : -1 }); })()"))
                                   << "body =" << pageEval(QStringLiteral("document.body.innerText.slice(0, 400)"));
            check(vizOk, "SCRIPTED：visualize 卡渲染注册卡（caption/路径/Diff 行/双打开动作/HTML 提示），真实点击「打开」不崩");
            // 恢复会话页签（visualize 的浏览器页签接管后），供 /quit 使用
            call(selfTest, "activateTab", vizNid, vizSessionIdx, 2);
            pump(300);
            // SC16e. 子代理名册：subagents 剧本种入 running+settled 两份运行
            //（zu.dispatch / zu.delivery 条目经 entry_appended 触发名册刷新——
            // 不轮询），完成消息（zu.subagent.completion 自定义消息）进转录的
            // 通知泳道；横幅点击开非模态面板（无遮罩、composer 可聚焦、面板底
            // 不压停靠栈，同 SC16 的三条断言），运行行的 status chip 文字与
            // aria-label 一致（不只靠颜色；文案随 locale，断言只锁结构）。
            // 行头是「开只读页签」的整行动作入口（压扁转录通道已退役，转录属于
            // 页签）：点行 → 子页签激活（captain 视图随之卸载）→ 子页签自己的
            // 视图上断言无 composer、转录含运行任务 → 关子页签不 drain captain
            // → captain 视图重载、重开面板 → 真实点击中止 → 后端收到
            // _zu/subagents/abort，名册按交付条目回画（chip 变化）。编号照
            // SC2b 先例：须在 SC17（/quit 退休本 sheet）之前跑；中途会切到子页签
            // 再切回（故 captain 页的断言分两段），提示 id 取 s20（main 已用
            // s16/s16c/s18/s19）。
            const int beforeSubagents = sLines.size();
            sSend(QStringLiteral("{\"id\":\"s20\",\"type\":\"prompt\",\"message\":\"subagents:派个活\"}"));
            const bool subagentsSettled = waitUntil([&] {
                for (int i = beforeSubagents; i < sLines.size(); i++) {
                    const QJsonObject o = QJsonDocument::fromJson(sLines.at(i).toUtf8()).object();
                    if (o.value("type").toString() == QLatin1String("agent_settled"))
                        return true;
                }
                return false;
            }, 20000);
            // 名册刷新（zu.delivery 条目到达）→ 停靠区横幅出现并计数
            const bool rosterBannerShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=subagent-banner]');"
                    " return el && el.textContent.includes('2') ? 'true' : 'false'; })()"))
                    == QLatin1String("true");
            }, 10000);
            const bool rosterClickedBanner = clickTestID(QStringLiteral("subagent-banner"));
            const bool rosterPanelOpen = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=subagent-list]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 5000);
            // 完成消息进转录的通知泳道（zu.subagent.completion 的 message_end）
            const bool completionShown = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const rows = document.querySelectorAll('[data-testid=session-note]');"
                    " for (const row of rows) if (row.textContent.includes('Subagent results')) return 'true';"
                    " return 'false'; })()"))
                    == QLatin1String("true");
            }, 8000);
            // 运行行与 chip：aria-label 非空且与行内文字一致（不只靠颜色），两行状态不同
            const QString chipRunningLabel = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=subagent-chip-run-selftest-running]');"
                " if (!el) return 'no-el'; const label = el.getAttribute('aria-label') || '';"
                " return JSON.stringify({ label, matches: label !== '' && el.textContent.includes(label) }); })()"));
            const QString chipSettledLabel = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=subagent-chip-run-selftest-settled]');"
                " if (!el) return 'no-el'; const label = el.getAttribute('aria-label') || '';"
                " return JSON.stringify({ label, matches: label !== '' && el.textContent.includes(label) }); })()"));
            const bool chipsOk = chipRunningLabel.contains(QLatin1String("\"matches\":true"))
                && chipSettledLabel.contains(QLatin1String("\"matches\":true"))
                && chipRunningLabel != chipSettledLabel;
            const QString runningStatusLabel = QJsonDocument::fromJson(chipRunningLabel.toUtf8())
                                                   .object()
                                                   .value("label")
                                                   .toString();
            // 非模态：没有遮罩/背板元素；composer 输入框仍可聚焦（真实点击）
            const bool rosterNoScrim = pageEval(QStringLiteral(
                "!document.querySelector('[data-testid=subagent-backdrop]') ? 'true' : 'false'"))
                == QLatin1String("true");
            const bool rosterClickedComposer = clickTestID(QStringLiteral("session-input"));
            const bool rosterComposerFocusable = pageEval(QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return el && document.activeElement === el ? 'true' : 'false'; })()"))
                == QLatin1String("true");
            // 几何约束（composer dock 架构）：名册节是停靠栈内的折叠节，摘要行
            // 在 composer dock 内、输入道上方（docs/composer-dock.md §2）
            const QString rosterGeometry = pageEval(QStringLiteral(
                "(() => { const p = document.querySelector('[data-testid=subagent-banner]');"
                " const c = document.querySelector('[data-testid=composer]');"
                " const i = document.querySelector('[data-testid=session-input]');"
                " if (!p || !c || !i) return 'missing';"
                " if (!c.contains(p)) return 'false:not-in-dock';"
                " const pr = p.getBoundingClientRect(); const ir = i.getBoundingClientRect();"
                " return pr.bottom <= ir.top + 0.5 && pr.top >= 0 ? 'true' : 'false:' + JSON.stringify({ pb: pr.bottom, it: ir.top, pt: pr.top }); })()"));
            const bool rosterGeometryOk = rosterGeometry == QLatin1String("true");
            // 直达流：行头整行就是「开只读页签」的动作入口（压扁转录通道已退役，
            // 转录属于页签不属于面板）。点行会激活子页签、卸载 captain 视图（隐藏
            // 即卸载），所以子页签的 DOM 断言打在**它自己的视图**上——findSheetBody
            // 按 handle.sheetId 精确定位，不用全局 findItem（那命中谁取决于谁可见）；
            // captain 页的后续断言一律排在子页签关掉、视图重载之后。
            const QString scSubId = QStringLiteral("subsession:%1/run-selftest-running").arg(sSid);
            const QString scCid = call(selfTest, "sheetContainerId", sId, {}, 1).toString();
            // 关子页签后要显式切回 captain：本组不止两个页签（SC16d 的 visualize
            // 浏览器页也在），spliceTab 只把活动下标夹到末位——那未必是 captain。
            // 先记下 captain 此刻的组与下标（子页签追加在末位，不影响它）。
            const QString scNid = call(selfTest, "activeNid").toString();
            const int scCaptainIdx = QJsonDocument::fromJson(
                                         call(selfTest, "activeMapJson").toString().toUtf8())
                                         .object().value(scNid).toInt(-1);
            const bool scRowClicked = clickTestID(QStringLiteral("subagent-head-run-selftest-running"));
            // 开页签生效：id 即镜像地址、kind subsession、落 captain 容器、桥按整串
            // 登记且只读（路由表 1:1，故同一条 run 只能 focus-or-create）
            PiSessionBridge *scSubBridge = nullptr;
            const bool scSubOpened = scRowClicked && waitUntil([&] {
                scSubBridge = link ? link->bridgeFor(scSubId) : nullptr;
                return scSubBridge != nullptr
                    && call(selfTest, "hasOpenSheet", scSubId, {}, 1).toBool();
            }, 12000);
            const bool scSubPlacement = scSubOpened
                && call(selfTest, "sheetKind", scSubId, {}, 1).toString() == QLatin1String("subsession")
                && call(selfTest, "sheetContainerId", scSubId, {}, 1).toString() == scCid
                && call(selfTest, "bridgeReadOnly", scSubId, {}, 1).toBool()
                && scSubBridge && scSubBridge->readOnly();
            // 在指定视图上跑 JS（pageEval 绑的是全局首个 webview，子页签面不能用它）
            auto scEvalOn = [&](QQuickItem *view, const QString &js) -> QString {
                if (!view)
                    return QString();
                call(selfTest, "runJs", QVariant::fromValue<QObject *>(view), QVariant(js), 2);
                waitUntil([&] { return selfTest->property("jsDone").toBool(); });
                return selfTest->property("jsResult").toString();
            };
            // 子页签 DOM：composer 整块不渲染（只读形态 = 无法输入本身），转录在且
            // 含镜像 get_entries 给的运行任务文本（假后端 mirrorEntries 的 user 消息
            // 就是 run.task）。页面装载 + 快照是异步的，等到事实出现为止。
            QPointer<QQuickItem> scSubBody;
            const bool scSubBodyReady = waitUntil([&] {
                scSubBody = findSheetBody(window, QStringLiteral("piSessionSheet"), scSubId);
                return scSubBody != nullptr && findItem(scSubBody, "piSessionWebView") != nullptr;
            }, 10000);
            QString scSubDom = QStringLiteral("no-body");
            const bool scSubDomOk = scSubBodyReady && waitUntil([&] {
                scSubDom = scEvalOn(findItem(scSubBody, "piSessionWebView"), QStringLiteral(
                    "(() => { const t = document.querySelector('[data-testid=transcript]');"
                    " return JSON.stringify({ composer: !!document.querySelector('[data-testid=composer]'),"
                    " transcript: !!t, task: !!(t && t.textContent.includes('找一下名册的入口')) }); })()"));
                const QJsonObject o = QJsonDocument::fromJson(scSubDom.toUtf8()).object();
                return !o.value(QLatin1String("composer")).toBool()
                    && o.value(QLatin1String("transcript")).toBool()
                    && o.value(QLatin1String("task")).toBool();
            }, 15000);
            // 关子页签走产品路径（closeSheetById → closeTab → 终止 drain）：captain
            // 必须无恙——桥仍在、页签仍在、后端从未收到 captain 的 close。
            // 信纸录制判据照 SUB8：controlReply 按 op/id 比对。
            QList<QVariantMap> scControlReplies;
            const ScopedConnection scControlGuard(QObject::connect(
                link, &PiSessionLink::controlReply, selfTest,
                [&scControlReplies](const QVariantMap &reply) { scControlReplies.append(reply); }));
            call(selfTest, "closeSheet", scSubId, {}, 1);
            const bool scSubClosed = waitUntil([&] {
                return !call(selfTest, "hasOpenSheet", scSubId, {}, 1).toBool();
            }, 12000);
            pump(300);   // 收口 activity 与后续应答落定，缺席断言才有意义
            bool scCaptainClosed = false;
            for (const QVariantMap &reply : std::as_const(scControlReplies))
                if (reply.value(QLatin1String("op")).toString() == QLatin1String("close")
                    && reply.value(QLatin1String("id")).toString() == sSid)
                    scCaptainClosed = true;
            const bool scCaptainIntact = scSubClosed && !scCaptainClosed
                && call(selfTest, "hasOpenSheet", sId, {}, 1).toBool()
                && link && link->bridgeFor(sSid) != nullptr;
            // captain 视图重载过（隐藏即卸载 → 回来重建），名册面板是模块级 signal、
            // 随页面重载归零：先切回 captain 页签（见上），再重开面板才能继续中止链。
            call(selfTest, "activateTab", scNid, scCaptainIdx, 2);
            pump(300);
            const bool scCaptainBack = scCaptainIntact && waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=subagent-banner]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 15000);
            const bool scReopenedPanel = scCaptainBack
                && clickTestID(QStringLiteral("subagent-banner"))
                && waitUntil([&] {
                       return pageEval(QStringLiteral(
                           "!!document.querySelector('[data-testid=subagent-list]') ? 'true' : 'false'"))
                           == QLatin1String("true");
                   }, 5000);
            const bool clickedAbort = scReopenedPanel
                && clickTestID(QStringLiteral("subagent-abort-run-selftest-running"));
            const bool abortReceived = waitPaper([](const QJsonObject &o) {
                return o.value("type").toString() == QLatin1String("response")
                    && o.value("command").toString() == QLatin1String("_zu/subagents/abort")
                    && o.value("success").toBool();
            }, 8000);
            // 名册按交付条目回画：running 行的 chip 变化（zu.delivery → 重拉 → 重渲染）
            const bool abortRepainted = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "(() => { const el = document.querySelector('[data-testid=subagent-chip-run-selftest-running]');"
                    " if (!el) return 'false';"
                    " return el.getAttribute('aria-label') !== '%1' ? 'true' : 'false'; })()")
                    .arg(runningStatusLabel))
                    == QLatin1String("true");
            }, 8000);
            // 收起：再点摘要行开合（折叠节无独立关闭钮，docs/composer-dock.md §4）
            const bool clickedRosterClose = clickTestID(QStringLiteral("subagent-banner"));
            const bool rosterClosed = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!document.querySelector('[data-testid=subagent-list]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 5000);
            const bool subagentsOk = subagentsSettled && rosterBannerShown && rosterClickedBanner && rosterPanelOpen && completionShown
                && chipsOk && rosterNoScrim && rosterClickedComposer && rosterComposerFocusable && rosterGeometryOk
                && scSubPlacement && scSubDomOk && scCaptainIntact
                && clickedAbort && abortReceived && abortRepainted
                && clickedRosterClose && rosterClosed;
            if (!subagentsOk)
                qDebug().noquote() << "    [SC16e 诊断] settled =" << subagentsSettled << "banner =" << rosterBannerShown
                                   << "openClick =" << rosterClickedBanner << "panel =" << rosterPanelOpen
                                   << "completion =" << completionShown << "chips =" << chipsOk
                                   << chipRunningLabel << chipSettledLabel
                                   << "noScrim =" << rosterNoScrim << "composerClick =" << rosterClickedComposer
                                   << "composerFocus =" << rosterComposerFocusable << "geometry =" << rosterGeometry
                                   << "rowClick =" << scRowClicked << "subOpened =" << scSubOpened
                                   << "placement =" << scSubPlacement << "subDom =" << scSubDom
                                   << "subClosed =" << scSubClosed << "captainIntact =" << scCaptainIntact
                                   << "captainBack =" << scCaptainBack << "panelReopened =" << scReopenedPanel
                                   << "abortClick =" << clickedAbort << "abortRcvd =" << abortReceived
                                   << "repaint =" << abortRepainted << "closeClick =" << clickedRosterClose
                                   << "closed =" << rosterClosed
                                   << "body =" << pageEval(QStringLiteral("document.body.innerText.slice(0, 400)"));
            check(subagentsOk, "SCRIPTED：子代理名册横幅开合折叠节（无遮罩/composer 可聚焦/节在停靠栈内输入上方），chip 文字与 aria-label 一致，完成消息进通知泳道；行头直达只读页签（id 即镜像地址/kind/落 captain 容器/桥只读，子页签无 composer 且转录含运行任务），关子页签不 drain captain（桥与页签仍在、后端未收 captain 的 close），重载后重开节真实点击中止→后端收到 abort 且名册回画");
            // SC17. /quit 斜杠命令（与 Pi TUI 同款精确匹配）：composer 打字
            // /quit + 真实点击发送 → 页面经外壳通道（ShellBridge 信号，不带 id）
            // 请外壳关本 sheet → closeTab 产品路径（终止 drain，空闲即 settled）
            // → 优雅 close 释放 runtime（会话文件保留）。sheet 从常驻 body 层
            // 退休。放在 SC10 之前：
            // 此后视图卸载，pageEval 有空守卫，SC10 只读累计计数不受影响
            QVariantList quitReplies;
            const ScopedConnection quitRepliesGuard(QObject::connect(
                link, &PiSessionLink::controlReply, selfTest,
                [&quitReplies](const QVariantMap &reply) { quitReplies.append(reply); }));
            const bool quitComposerReady = waitUntil([&] {
                return pageEval(QStringLiteral(
                    "!!document.querySelector('[data-testid=session-input]') ? 'true' : 'false'"))
                    == QLatin1String("true");
            }, 10000);
            if (sView)
                sView->forceActiveFocus();
            const QString quitTyped = pageEval(QLatin1String(kComposerHelpersJs) + QStringLiteral(
                "(() => { const el = document.querySelector('[data-testid=session-input]');"
                " return window.__steerType(el, '/quit', false); })()"));
            const bool quitClickedSend = clickTestID(QStringLiteral("session-send"));
            const bool quitSheetGone = waitUntil([&] {
                return !call(selfTest, "openSheetIdsJson").toString().contains(sId);
            }, 10000);
            // sheet 已关，视图随之销毁：sView 置空，不让悬垂指针留到 SC17 之后
            //（pageEval 会自己重找且有空守卫；将来谁直接用 sView 会明白地失败）
            sView = nullptr;
            const bool quitClosedOk = waitUntil([&] {
                for (const QVariant &v : std::as_const(quitReplies)) {
                    const QVariantMap m = v.toMap();
                    if (m.value("op").toString() == "close" && m.value("ok").toBool()
                        && m.value("id").toString() == sSid)
                        return true;
                }
                return false;
            }, 10000);
            const bool quitOk = quitComposerReady && quitTyped == QLatin1String("ok")
                && quitClickedSend && quitSheetGone && quitClosedOk;
            if (!quitOk)
                qDebug().noquote() << "    [SC17 诊断] composer =" << quitComposerReady << "typed =" << quitTyped
                                   << "clicked =" << quitClickedSend << "rect =" << lastRect
                                   << "sheetGone =" << quitSheetGone << "closedOk =" << quitClosedOk
                                   << "openSheets =" << call(selfTest, "openSheetIdsJson").toString();
            check(quitOk, "SCRIPTED：/quit 经外壳通道关本 sheet，后端收到 close 应答 ok");

            // SC10. 全程页面 JS 控制台无错误：计数跨 attach 累计（P 组的实例、
            // SC5 切回重建的实例都在内），断言的是累计量
            const int sJsErrors = selfTest->property("jsErrorCount").toInt();
            if (sJsErrors > 0)
                qDebug().noquote() << "    [SC10 诊断] 控制台错误（累计）" << sJsErrors
                                   << "条，最近一条：" << selfTest->property("jsLastError").toString();
            check(sJsErrors == 0, "SCRIPTED：全程页面 JS 控制台无错误（跨 attach 累计）");
        }
        // 复原桩路径（R 组会另行覆盖；无 R 组时保持一致起点）
        qputenv("STEER_PI_HARNESS",
                QByteArrayLiteral(STEER_SOURCE_DIR) + QByteArrayLiteral("/script/stub-pi-harness.mjs"));
        qunsetenv("STEER_SCRIPT_DELAY_MS");
    } else {
        qDebug().noquote() << "SKIP  SC 组（脚本化后端端到端）："
                              "未设 STEER_SELFTEST_SCRIPTED_HARNESS，已跳过";
    }

    // ---- R. 真实后端端到端（可选）：STEER_SELFTEST_REAL_HARNESS=1 才跑 ----
    // 隔离：STEER_STATE_ROOT / STEER_PI_AGENT_DIR 指向临时目录，不碰真实 ~/.pi；
    // STEER_PI_IDLE_MS / STEER_PI_EXIT_MS 由子进程继承，调短休眠与退出计时
    if (runReal) {
        const QString realPath =
            QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/pi-harness/dist/pi-harness");
        if (!QFileInfo::exists(realPath)) {
            check(false, "REAL 组：找不到 pi-harness/dist/pi-harness（先构建 sidecar）");
        } else {
            // 同 SC 的冷启前置：前序组留活 link 时 R 会静默跑在 stub 上
            // （真实后端断言整片失败）。先停再设环境
            stopBackendAndWait(link, "REAL 冷启：旧后端已退出");
            const QString tmpRoot = QDir::tempPath()
                + QStringLiteral("/steer-selftest-real-%1").arg(QCoreApplication::applicationPid());
            QDir().mkpath(tmpRoot);
            // 真实后端不叠登录 shell 环境：用户的 shell 配置里有真凭据，隔离的
            // agent 目录下不该出现它们，被测进程也不能拿着真凭据去调模型。
            // P 组夹具留在应用环境里的预置值一并摘掉，登录 shell 还原
            qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
            qunsetenv("ZDOTDIR");
            qunsetenv("STEER_FIXTURE_BOTH");
            for (const char *name : {"http_proxy", "https_proxy", "all_proxy", "no_proxy",
                                     "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"})
                qunsetenv(name);
            if (shellBefore.isEmpty())
                qunsetenv("SHELL");
            else
                qputenv("SHELL", shellBefore);
            // 自检不调真实模型：把各家模型的凭据从应用环境里摘掉。后端继承应用
            // 环境，启动自检的终端里要是导出过这些，R3 的 prompt 就会真的打出去。
            // 名单难免有漏，下面还有「没有可用模型」的断言兜底
            for (const char *name : {"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY",
                                     "GOOGLE_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY",
                                     "XAI_API_KEY", "ZAI_API_KEY", "MISTRAL_API_KEY",
                                     "DEEPSEEK_API_KEY", "CEREBRAS_API_KEY", "DASHSCOPE_API_KEY",
                                     "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"})
                qunsetenv(name);
            qputenv("STEER_PI_HARNESS", realPath.toUtf8());
            qputenv("STEER_STATE_ROOT", tmpRoot.toUtf8());
            qputenv("STEER_PI_AGENT_DIR", (tmpRoot + QStringLiteral("/pi-agent")).toUtf8());
            qputenv("STEER_PI_IDLE_MS", QByteArrayLiteral("300"));
            qputenv("STEER_PI_EXIT_MS", QByteArrayLiteral("600"));

            call(selfTest, "setupSession");
            const QString sidR = layout(selfTest)["sheets"].toArray().at(0).toString();
            const QString piSidR = sidR.startsWith(QLatin1String("session:"))
                                       ? sidR.mid(qstrlen("session:")) : QString();
            const bool readyR = waitUntil([&] { return link->bridgeFor(piSidR) != nullptr; });
            PiSessionBridge *bridgeR = link->bridgeFor(piSidR);
            check(readyR && bridgeR != nullptr, "REAL 组夹具：会话 sheet 与桥就绪");

            QVariantList realLines;
            ScopedConnection realLinesGuard;
            if (bridgeR) {
                realLinesGuard = ScopedConnection(QObject::connect(
                    bridgeR, &PiSessionBridge::lineReceived, selfTest,
                    [&realLines](const QString &line) { realLines.append(line); }));
            }

            // R1. 页面自己发的 get_state：应答到达桥，data.sessionId 与会话 id 一致
            const bool r1 = waitUntil([&] {
                for (const QVariant &v : std::as_const(realLines)) {
                    const QJsonObject o =
                        QJsonDocument::fromJson(v.toString().toUtf8()).object();
                    if (o.value("type").toString() == "response"
                        && o.value("command").toString() == "get_state"
                        && o.value("success").toBool()
                        && o.value("data").toObject().value("sessionId").toString() == piSidR)
                        return true;
                }
                return false;
            }, 20000);
            if (!r1) {
                for (const QVariant &v : std::as_const(realLines))
                    qDebug().noquote() << "    [R1 诊断]" << v.toString().left(160);
            }
            check(r1, "REAL：页面 get_state 应答到达桥，data.sessionId 与会话 id 一致");

            // 没有凭据时 Pi 选不出模型，get_state 里 model.id 是 unknown（实测）。
            // 它不是 unknown，就说明有凭据漏进了隔离环境——R3 的 prompt 不能发
            QString realModelId;
            for (const QVariant &v : std::as_const(realLines)) {
                const QJsonObject o =
                    QJsonDocument::fromJson(v.toString().toUtf8()).object();
                if (o.value("type").toString() == "response"
                    && o.value("command").toString() == "get_state"
                    && o.value("success").toBool()) {
                    realModelId = o.value("data").toObject().value("model").toObject()
                                      .value("id").toString();
                    break;
                }
            }
            const bool noModel = r1 && realModelId == QLatin1String("unknown");
            check(noModel, QStringLiteral("REAL：隔离环境里没有可用模型，自检不会调到真实模型（model.id = %1）")
                               .arg(realModelId));

            // R2. 后端空闲退出（running 变 false）后，经桥再发 get_state：
            // 进程重新拉起、会话重新 open，仍拿到成功应答
            const bool exited = waitUntil([&] { return !link->running(); }, 15000);
            const int markerR2 = realLines.size();
            if (bridgeR) {
                QMetaObject::invokeMethod(bridgeR, "send",
                                          Q_ARG(QString, QStringLiteral(
                                              "{\"id\":\"51\",\"type\":\"get_state\"}")));
            }
            const bool r2 = waitUntil([&] {
                for (int i = markerR2; i < realLines.size(); i++) {
                    const QJsonObject o =
                        QJsonDocument::fromJson(realLines.at(i).toString().toUtf8()).object();
                    if (o.value("id").toString() == "51"
                        && o.value("type").toString() == "response"
                        && o.value("command").toString() == "get_state"
                        && o.value("success").toBool())
                        return true;
                }
                return false;
            }, 20000);
            check(exited && r2 && link->running(),
                  "REAL：后端空闲退出后经桥重发 get_state，进程重拉、会话重 open、应答成功");

            // R3. 页面发 prompt：没有可用模型，后端回一条失败应答，页面一侧不会
            // 一直挂着。只有确认过「没有可用模型」才发——有模型的话这一条就真的
            // 打到模型上去了
            const int markerR3 = realLines.size();
            if (noModel && bridgeR) {
                QMetaObject::invokeMethod(bridgeR, "send",
                                          Q_ARG(QString, QStringLiteral(
                                              "{\"id\":\"52\",\"type\":\"prompt\","
                                              "\"message\":\"hi\"}")));
            }
            const bool r3 = noModel && waitUntil([&] {
                for (int i = markerR3; i < realLines.size(); i++) {
                    const QJsonObject o =
                        QJsonDocument::fromJson(realLines.at(i).toString().toUtf8()).object();
                    if (o.value("id").toString() == "52"
                        && o.value("type").toString() == "response"
                        && o.value("command").toString() == "prompt"
                        && !o.value("success").toBool())
                        return true;
                }
                return false;
            }, 20000);
            check(r3, "REAL：prompt 拿到失败应答（没有可用模型），页面不挂起");

            if (quitOpen) {
                // T 组：会话页留着，走退出路径
                quitWithSheetOpen(link);
            } else {
                call(selfTest, "closeOnlySheet");
                stopBackendAndWait(link, "REAL 收尾：后端已退出");
            }
            // 隔离目录用完即删（后端此时已经停了，会话文件没人占着）
            QDir(tmpRoot).removeRecursively();
        }
    } else {
        qDebug().noquote() << "SKIP  REAL 组（真实后端端到端）："
                              "未设 STEER_SELFTEST_REAL_HARNESS，已跳过";
    }

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

} // namespace SteerSelfTest

#include "selftest.moc"
