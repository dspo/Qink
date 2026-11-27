// STEER_SELFTEST=1 的自检驱动：合成鼠标事件跑真实 MouseArea 拖拽管线，
// 并直调 CanvasView 的落点/落子函数覆盖纯逻辑分支。
// P 组经真实管道驱动 Pi 会话桥（宿主 ↔ 测试桩 stub-pi-harness.mjs），另含
// 登录 shell 环境注入（ZDOTDIR 夹具）、握手版本校验与启动失败作废通知的用例。
// R 组（STEER_SELFTEST_REAL_HARNESS=1）改接真实后端做端到端；
// T 组（STEER_SELFTEST_QUIT_OPEN=1）验证开着会话页正常退出，判据含进程退出码。
// X 组（STEER_SELFTEST_RESTORE=1）：持久化重启环——夹具在引擎装载前播入
// 隔离的状态根，断言 v1 布局按 restore 策略还原、关闭/归档立即持久化。
#include "selftest.h"

#include <QGuiApplication>
#include <QCoreApplication>
#include <QDir>
#include <QImage>
#include <QFile>
#include <QFileInfo>
#include <QQmlApplicationEngine>
#include <QQuickItem>
#include <QQuickWindow>
#include <QStandardPaths>
#include <QMouseEvent>
#include <QSet>
#include <QEventLoop>
#include <QTimer>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonArray>
#include <QDebug>

#include <functional>

#include "PiSessionBridge.h"
#include "PiSessionLink.h"

namespace SteerSelfTest {

static int s_failures = 0;

static void check(bool ok, const QString &what)
{
    qDebug().noquote() << (ok ? "PASS  " : "FAIL  ") << what;
    if (!ok)
        s_failures++;
}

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
        {"projects", QJsonArray{}},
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
                    {"url", QStringLiteral("qrc:///steer/pi-session/index.html")}}},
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
                    {"url", QStringLiteral("qrc:///steer/pi-session/index.html")}}},
            }},
        }},
    });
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
                      == QStringLiteral("qrc:///steer/pi-session/index.html"),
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
        check(persisted2["v"].toInt() == 1
                  && persisted2["root"].toObject()["sheets"].toArray().size() == 1
                  && persisted2["sheets"].toObject().contains(web2Id)
                  && call(selfTest, "containerCount").toInt() == 1,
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
        if (link) {
            link->stopBackend();
            waitUntil([&] { return !link->running(); }, 3000);
        }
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
        check(qAbs(g0["w"].toReal() + g1["w"].toReal() + 1 - canvasW) < 2,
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
        check(qAbs(g0b["w"].toReal() + g1b["w"].toReal() + 1 - canvasW2) < 2,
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
        check(t4["type"].toString() == "split" && k4.size() == 3
                  && qAbs(g0["w"].toReal() - canvasW / 3) < 2
                  && qAbs(g0["w"].toReal() + g1["w"].toReal() + g2["w"].toReal() + 2 - canvasW) < 2,
              "回归N3：源组消散仍三等分铺满（Zed 同结果）");
    }

    // ---- S1. 回归：上下分的中缝真实鼠标拖拽（分隔柄必须压在 body 之上可按）----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(canvasW * 0.5, canvasH * 0.85));   // 下缘 → 上下分
    {
        const QString nidA = layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        const QVariantMap gA = call(canvas, "nodeGeom", nidA, 0, 1).toMap();
        const qreal seamY = gA["y"].toReal() + gA["h"].toReal();
        const QPointF seam = canvas->mapToScene(QPointF(canvasW * 0.5, seamY));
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
        const QPointF seam = canvas->mapToScene(QPointF(seamX, canvasH * 0.6));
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
        const QPointF seam = canvas->mapToScene(QPointF(gTop["x"].toReal() + gTop["w"].toReal() * 0.5, seamY));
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
            // 导航到仓库自带的 qrc 诊断页：<title> 确定且离线可达
            call(web, "navigate", QStringLiteral("qrc:///steer/pi-session/index.html"), QVariant(), 1);
            const QString expected = QStringLiteral("Steer · Pi 会话（诊断占位页）");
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
                                   "export ZU_STATE_DIR=\"/fixture/state-must-not-apply\"\n"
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

    // ---- Y. LRU 逐出 × 快照回场：逐出时句柄随 body 一起销毁，回场走内存
    // 快照路径须补登记——web 页签不落占位（kind 恢复）、auto 会话重建（桥
    // 重新登记），本会话内从未挂门的页签不因回场误挂门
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
        // 第 7 个容器入列后，1、2 滑出 parkedOrder（LRU = 4），句柄已销毁
        const bool evicted = waitUntil([&] {
            const QJsonArray openArr = QJsonDocument::fromJson(
                call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
            return !openArr.contains(sessSheet) && !openArr.contains(webSheet);
        });
        check(evicted, "Y 组夹具：前两个容器已被 LRU 逐出（body 层不再持有）");
        // 回场 1：web 页签补登记——kind 恢复（不落兜底占位）、未挂门的不误挂
        call(selfTest, "openContainerById", webCid, {}, 1);
        const bool webBack = waitUntil([&] {
            return call(selfTest, "sheetKind", webSheet, {}, 1).toString()
                == QLatin1String("web");
        });
        check(webBack && call(selfTest, "sheetGated", webSheet, {}, 1) == QVariant(false),
              "LRU 逐出回场：句柄补登记（kind 恢复 web、不落占位），未挂门的页签不误挂门");
        // 回场 2：auto 会话重建——body 重建即 open，桥重新登记
        call(selfTest, "openContainerById", sessCid, {}, 1);
        PiSessionLink *linkY = qobject_cast<PiSessionLink *>(
            call(selfTest, "piLink").value<QObject *>());
        const bool sessBack = linkY && waitUntil([&] {
            return linkY->bridgeFor(sessSheet.mid(qstrlen("session:"))) != nullptr;
        }, 10000);
        check(sessBack, "LRU 逐出回场：auto 会话重建（桥重新登记）");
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
            auto offersDialog = [&](QObject *menu) {
                for (QObject *item : menu->children()) {
                    if (item->property("text").toString() == dialog)
                        return true;
                }
                return false;
            };
            // 每处至少要有一个实例；页签条那处每个页签组各有一份，都要有
            bool missing = false;
            for (const char *suffix : {".sidebar", ".tabGroup"}) {
                const QList<QObject *> found = menusNamed(QLatin1String(suffix));
                if (found.isEmpty()) {
                    missing = true;
                    qDebug().noquote() << "    [入口诊断] 界面上没有 newSheetMenu" << suffix;
                }
                for (QObject *menu : found) {
                    if (offersDialog(menu))
                        continue;
                    missing = true;
                    qDebug().noquote() << "    [入口诊断]" << menu->objectName() << "里没有「对话」";
                }
            }
            const QList<QObject *> emptyState =
                window->findChildren<QObject *>(QLatin1String("newSheetMenu.emptyState.chat"));
            const bool emptyStateHasDialog =
                emptyState.size() == 1
                && emptyState.first()->property("label").toString() == QStringLiteral("新建对话");
            check(!missing && emptyStateHasDialog,
                  "入口：侧栏「+」、页签条「+」、空容器页都能新建「对话」");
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
        check(helloOk && link->piVersion() == "stub-0.0.1" && link->protocolVersion() == 1,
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
            && envLine(QStringLiteral("ZU_STATE_DIR=%1/.steer").arg(home))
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

        // 占位页经 QWebChannel 连上后自己会发 get_state 与 get_entries
        //（命令全走桥，桩的 stderr 尾部可见）——覆盖「页面 → 桥」的入口
        const bool pageConnected = waitUntil([&] {
            return link->stderrTail().contains(QLatin1String("get_entries"));
        }, 10000);
        check(pageConnected, "占位页经 QWebChannel 连接，页面命令经桥到达桩");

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
            link->stopBackend();
            waitUntil([&] { return !link->running(); }, 3000);

            // B3. 握手版本校验：STUB_PROTOCOL_VERSION 改写应答版本 → 不匹配时
            // 告警、关停、backendExited(-1) 通知桥，且本次运行不再自动重启
            qputenv("STUB_PROTOCOL_VERSION", QByteArrayLiteral("2"));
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

    // ---- R. 真实后端端到端（可选）：STEER_SELFTEST_REAL_HARNESS=1 才跑 ----
    // 隔离：STEER_STATE_ROOT / STEER_PI_AGENT_DIR 指向临时目录，不碰真实 ~/.pi；
    // STEER_PI_IDLE_MS / STEER_PI_EXIT_MS 由子进程继承，调短休眠与退出计时
    if (runReal) {
        const QString realPath =
            QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/pi-harness/dist/pi-harness");
        if (!QFileInfo::exists(realPath)) {
            check(false, "REAL 组：找不到 pi-harness/dist/pi-harness（先构建 sidecar）");
        } else {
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

            // R1. 占位页自己发的 get_state：应答到达桥，data.sessionId 与会话 id 一致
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
            check(r1, "REAL：占位页 get_state 应答到达桥，data.sessionId 与会话 id 一致");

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
                link->stopBackend();
                waitUntil([&] { return !link->running(); }, 3000);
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
