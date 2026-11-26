// STEER_SELFTEST=1 的自检驱动：合成鼠标事件跑真实 MouseArea 拖拽管线，
// 并直调 CanvasView 的落点/落子函数覆盖纯逻辑分支。只断言内存模型。
#include "selftest.h"

#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQuickItem>
#include <QQuickWindow>
#include <QMouseEvent>
#include <QEventLoop>
#include <QTimer>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonArray>
#include <QDebug>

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

static void pump(int ms = 60)
{
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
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
    const qreal x = 4 + i * (tw + 2) + tw / 2;   // swContentInset=4, swGap=2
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

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

} // namespace SteerSelfTest
