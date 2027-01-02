// 自检 SHELL 组合：占位回归（PH）、持久化重启环（X/RESTORE）、
// 鼠标/布局/外壳通道默认流（场景注入 + Z..S3 + W/V/V6 + STATUS/PJ/PJ-ROOTS）。
// 从 selftest.cpp 纯移动；UrlHandlerProbe 的 Q_OBJECT 经文末 selftest_shell.moc。
#include <QFileInfo>
#include <algorithm>

#include "ShellBridge.h"
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

// 引擎单例取法（selftest_capabilities.cpp 同款纪律：向引擎要同一实例，不 new 第二份）
QObject *engineSingleton(QQuickItem *anchor, const char *name) {
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

}  // namespace

// V6 组夹具：拦截 QDesktopServices 的系统拉起（setUrlHandler 要求收 QUrl
// 参数的槽，lambda 不可），白名单断言只看 openExternal 返回值与 handler 是否
// 收到 URL，不弹外部应用。类内 Q_OBJECT 由 AUTOMOC 经文末 selftest_shell.moc 处理
class UrlHandlerProbe : public QObject {
    Q_OBJECT
public:
    QStringList received;

public slots:
    void handle(const QUrl &url) { received.append(url.toString()); }
};

// ---- PH. 占位回归（STEER_SELFTEST_PLACEHOLDER=1）：切容器中途的派生
// updateCounts 不得回收「已搁置但仍挂 active 名」容器的句柄（占位回归）
int runPlaceholder(QQuickItem *selfTest) {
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
    if (!firstVisit) diag();
    check(firstVisit, "PH：首访分屏容器会话句柄为 session（不落占位）");
    // 回场 A：A 的句柄不得在切走时被误回收
    call(selfTest, "openContainerById", cidA, {}, 1);
    const bool aKept = waitUntil([&] { return kindOf(sa) == QLatin1String("session"); }, 5000);
    if (!aKept) diag();
    check(aKept, "PH：切走后回场，原活动容器会话句柄仍为 session");
    // A 加页签再切 B 再回 A：实例化路径的派生回调同款中间态
    call(selfTest, "instantiateSession");
    pump(200);
    call(selfTest, "openContainerById", cidB, {}, 1);
    pump(200);
    call(selfTest, "openContainerById", cidA, {}, 1);
    const bool afterInstantiate =
        waitUntil([&] { return kindOf(sa) == QLatin1String("session") && bOk(); }, 5000);
    if (!afterInstantiate) diag();
    check(afterInstantiate, "PH：实例化 + 往返后两侧会话句柄仍为 session");
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

// ---- X. 持久化重启环（STEER_SELFTEST_RESTORE=1）：夹具已在引擎装载前播入
// 隔离的状态根（seedRestoreFixture），这里断言 v1 布局按 restore 策略还原、
// 门控解除后真 body 起航、关闭/归档立即持久化——单容器单进程覆盖完整闭环。
// 其余自检组不适用本模式，断言完即返回
int runRestore(QQuickWindow *window, QQuickItem *selfTest) {
    const QString sessionId = QStringLiteral("session:01234567-89ab-cdef-0123-456789abcdef");
    const QString webId = QStringLiteral("web:c-fixture-1-1");
    const QString cid = QStringLiteral("c-fixture-1");
    const QString web2Id = QStringLiteral("web:c-fixture-2-1");
    const QString cid2 = QStringLiteral("c-fixture-2");
    const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");

    // 容器流入（stateReady 异步）：两个夹具容器（fixture-1 活动打开，
    // fixture-2 从不打开，留给归档用例）
    const bool containerIn =
        waitUntil([&] { return call(selfTest, "containerCount").toInt() == 2; });
    check(containerIn, "RESTORE：registry 夹具容器流入侧栏");

    // 项目多根读侧投影（PR multi-root，与容器同批 stateReady 流入）：
    // 旧单根（只有 path 字段）投影成单根 primary；多根投影 path=主根、
    // roots 原样携带——restore 全链路（loadProjects → applyState → 行）
    const bool projectsIn = waitUntil([&] {
        const QJsonArray rows =
            QJsonDocument::fromJson(call(selfTest, "projectsRowsJson").toString().toUtf8()).array();
        return rows.size() == 2;
    });
    check(projectsIn, "RESTORE：projects 夹具项目流入侧栏");
    {
        const QJsonArray rows =
            QJsonDocument::fromJson(call(selfTest, "projectsRowsJson").toString().toUtf8()).array();
        bool legacyOk = false;
        bool rootsOk = false;
        for (const auto &rv : rows) {
            const QJsonObject r = rv.toObject();
            const QJsonArray roots = r["roots"].toArray();
            if (r["id"].toString() == QLatin1String("p-legacy-1")) {
                legacyOk = r["path"].toString() == QStringLiteral("/tmp/steer-fixture") &&
                           roots.size() == 1 &&
                           roots.at(0).toObject()["path"].toString() ==
                               QStringLiteral("/tmp/steer-fixture") &&
                           roots.at(0).toObject()["primary"].toBool();
            }
            if (r["id"].toString() == QLatin1String("p-roots-1")) {
                rootsOk = r["path"].toString() == QStringLiteral("/tmp/steer-fixture-2") &&
                          roots.size() == 2 && !roots.at(0).toObject()["primary"].toBool() &&
                          roots.at(1).toObject()["primary"].toBool();
            }
        }
        check(legacyOk && rootsOk, "RESTORE：项目多根读侧投影（旧单根兼容投影、多根主根正确）");
    }

    // 树还原：nid 已重铸，断言结构与页签位次，不断言具体 nid
    const bool treeOk = waitUntil([&] {
        const QJsonObject root = layout(selfTest);
        const QJsonArray kids = root["children"].toArray();
        return root["type"].toString() == QLatin1String("split") && kids.size() == 2 &&
               kids.at(0).toObject()["type"].toString() == QLatin1String("tabs") &&
               kids.at(1).toObject()["type"].toString() == QLatin1String("tabs") &&
               kids.at(0).toObject()["sheets"].toArray().at(0).toString() == sessionId &&
               kids.at(1).toObject()["sheets"].toArray().at(0).toString() == webId;
    });
    check(treeOk, "RESTORE：v1 dock 树还原（分屏两组、页签各就各位）");

    // 激活态还原（nid 重铸后按旧→新映射跟过来）
    bool activeOk = false;
    {
        const QJsonObject am =
            QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8()).object();
        const QJsonArray kids = layout(selfTest)["children"].toArray();
        activeOk = kids.size() == 2 && am[kids.at(0).toObject()["nid"].toString()].toInt() == 0 &&
                   am[kids.at(1).toObject()["nid"].toString()].toInt() == 0;
    }
    check(activeOk, "RESTORE：激活态随树还原");

    // auto：会话 body 常驻、频道登记（后台真实装载——频道常驻，视图随后才加载）
    auto *process =
        qobject_cast<steer::plugin::SidecarProcess *>(call(selfTest, "piLink").value<QObject *>());
    check(process != nullptr, "RESTORE 夹具：拿得到 Pi 的 sidecar 进程句柄");
    const bool sessLive =
        process &&
        waitUntil(
            [&] {
                const QJsonArray openArr =
                    QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8())
                        .array();
                return openArr.contains(sessionId) &&
                       process->findChannel(sessionId.mid(QStringLiteral("session:").size())) !=
                           nullptr;
            },
            10000);
    check(sessLive, "RESTORE：auto 策略——会话 body 常驻、频道登记（后台真实装载）");

    // auto（piano，Piano 四期重启恢复验证）：描述符还原为常驻 body、不挂门，
    // titleCache 落页签标题；握手级断言以真 sidecar 在场为门（缺产物如实 SKIP，
    // 与 PIANO 组同款门）
    const QString pianoId = QStringLiteral("piano:c-fixture-1-1");
    const bool pianoRestored = waitUntil(
        [&] {
            const QJsonArray openArr =
                QJsonDocument::fromJson(call(selfTest, "openSheetIdsJson").toString().toUtf8())
                    .array();
            return openArr.contains(pianoId) &&
                   findSheetBody(window, QStringLiteral("pianoBody"), pianoId) != nullptr;
        },
        10000);
    check(pianoRestored &&
              call(selfTest, "sheetKind", pianoId, {}, 1).toString() == QLatin1String("piano") &&
              !call(selfTest, "sheetGated", pianoId, {}, 1).toBool(),
          "RESTORE：piano auto——描述符还原为常驻 body、不挂门");
    check(call(selfTest, "sheetTitle", pianoId, {}, 1).toString() == QStringLiteral("夹具 Piano"),
          "RESTORE：piano titleCache 落页签标题");
    const QString pianoHarness =
        QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/piano-harness/dist/piano-harness");
    if (!QFileInfo::exists(pianoHarness)) {
        qDebug().noquote() << "SKIP  RESTORE piano 握手级断言：找不到" << pianoHarness
                           << "（先 bun run build:piano-harness）";
    } else {
        QObject *pianoLink = call(selfTest, "pianoLink").value<QObject *>();
        const bool pianoReady =
            pianoLink &&
            waitUntil(
                [&] { return pianoLink->property("status").toString() == QLatin1String("ready"); },
                20000);
        check(pianoReady, "RESTORE：piano auto——真 sidecar 握手 ok（status=ready）");
        QPointer<QQuickItem> pianoBody;
        QObject *pianoConversation = nullptr;
        const bool pianoAttached = waitUntil(
            [&] {
                pianoBody = findSheetBody(window, QStringLiteral("pianoBody"), pianoId);
                if (!pianoBody) return false;
                pianoConversation = pianoBody->property("conversation").value<QObject *>();
                return pianoConversation != nullptr &&
                       pianoConversation->property("attached").toBool();
            },
            20000);
        check(pianoAttached, "RESTORE：piano auto——重放同键 attach 就位（conversation.attached）");
        check(pianoConversation != nullptr &&
                  pianoConversation->property("key").toString() == pianoId,
              "RESTORE：piano 会话键 = 还原后的 sheet id（重启身份同一性）");
    }

    // manual：挂门、不真装载；titleCache 作为 handle 初值落到页签
    check(call(selfTest, "sheetGated", webId, {}, 1).toBool(),
          "RESTORE：manual 策略——web 挂恢复门");
    check(!call(selfTest, "sheetGated", sessionId, {}, 1).toBool(), "RESTORE：auto 策略不挂门");
    const bool titleOk = waitUntil([&] {
        return call(selfTest, "sheetTitle", webId, {}, 1).toString() ==
               QStringLiteral("夹具网页标题");
    });
    check(titleOk, "RESTORE：titleCache 作为 handle 初值落到页签");

    // 恢复占位页就位
    const bool gateVisible =
        waitUntil([&] { return findItem(window->contentItem(), "restoreGateSheet") != nullptr; });
    check(gateVisible, "RESTORE：恢复占位页（RestoreGateSheet）就位");

    // 门解除：Loader 换真 body，描述符 url 作种子起航
    call(selfTest, "liftGate", webId, {}, 1);
    QQuickItem *webBody = nullptr;
    const QString seedUrl = QStringLiteral("qrc:///steer/selftest-title/index.html");
    // 等状态而非等对象：body 发现时 currentUrl 绑定可能尚未求值（读回 ""），
    // 一并等到 url == 种子才算就位（issues-1209 issue_5 的断言竞态）
    const bool webReady = waitUntil([&] {
        webBody = nullptr;
        std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
            if (item->objectName() == QLatin1String("webSheet")) {
                const QObject *h = item->property("handle").value<QObject *>();
                if (h && h->property("sheetId").toString() == webId) webBody = item;
            }
            for (QQuickItem *child : item->childItems()) collect(child);
        };
        collect(window->contentItem());
        return webBody != nullptr && webBody->property("currentUrl").toString() == seedUrl;
    });
    check(webReady && webBody, "RESTORE：门解除——body 换为 WebSheet，描述符 url 作种子起航");
    check(!call(selfTest, "sheetGated", webId, {}, 1).toBool(), "RESTORE：门解除后不再挂门");

    // 关闭持久化：恢复占位上的「关闭」走产品路径 closeTab 立即落盘——
    // v1 文件里 web 已摘除、分屏折叠为单组
    call(selfTest, "closeSheet", webId, {}, 1);
    pump(100);
    const QJsonObject persisted =
        QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8())
            .object();
    check(persisted["v"].toInt() == 1 &&
              persisted["root"].toObject()["type"].toString() == QLatin1String("tabs") &&
              persisted["root"].toObject()["sheets"].toArray() == QJsonArray{sessionId, pianoId} &&
              !persisted["sheets"].toObject().contains(webId),
          "RESTORE：关闭 sheet 立即持久化（web 摘除、分屏折叠为单组，左组余 session + piano）");

    // auto 会话照常关闭（释放运行时，频道注销）
    call(selfTest, "closeSheet", sessionId, {}, 1);
    const bool sessClosed =
        !process || waitUntil(
                        [&] {
                            return process->findChannel(
                                       sessionId.mid(QStringLiteral("session:").size())) == nullptr;
                        },
                        5000);
    check(sessClosed, "RESTORE：auto 会话关闭释放运行时");

    // piano 页签照常关闭（产品路径；末页签关闭即自动归档 cid 的前提由此恢复）
    call(selfTest, "closeSheet", pianoId, {}, 1);
    pump(100);

    // 归档一个本轮从未打开的容器：persistContainer 必须拒绝投影（无内存态），
    // 磁盘布局原样保留——N1 回归（曾把真实布局抹成空画布）
    call(selfTest, "archiveContainer", cid2, {}, 1);
    pump(100);
    const QJsonObject persisted2 =
        QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", cid2, {}, 1).toString().toUtf8())
            .object();
    // 会话是 cid 的末页签，关闭即自动归档 cid（可逆），故此刻活动容器只剩 0 个
    check(persisted2["v"].toInt() == 1 &&
              persisted2["root"].toObject()["sheets"].toArray().size() == 1 &&
              persisted2["sheets"].toObject().contains(web2Id) &&
              call(selfTest, "containerCount").toInt() == 0,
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
    check(registry["activeContainerId"].toString().isEmpty() && regContainers.size() == 2 &&
              regContainers.at(0).toObject()["archived"].toBool() &&
              regContainers.at(1).toObject()["archived"].toBool() &&
              call(selfTest, "containerCount").toInt() == 0,
          "RESTORE：归档持久化（registry 置位、侧栏清空）");
    check(QFileInfo::exists(
              QDir(stateRoot).filePath(QStringLiteral("layouts/") + cid + QStringLiteral(".json"))),
          "RESTORE：归档保留布局文件（归档可逆）");

    // 收尾：停后端、清夹具目录，不留进程不留目录
    stopBackendAndWait(process, "QUIT 收尾：后端已退出");
    QDir(stateRoot).removeRecursively();

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

void runShellGroups(QQuickWindow *window, QQuickItem *selfTest, QQuickItem *canvas) {
    // ---- 场景注入：1 组 2 页签（对标手测截图）----
    call(selfTest, "setup");
    {
        const QJsonObject root = layout(selfTest);
        check(root["type"].toString() == "tabs" && root["sheets"].toArray().size() == 2,
              "注入后：单组双页签");
    }

    // ---- Z. 热区 25%（方案 A）：组跨度 20% 处即触发分屏，中央仍是并入 ----
    const qreal canvasW = canvas->property("width").toReal();
    const qreal canvasH = canvas->property("height").toReal();
    {
        const QVariantMap specL =
            call(canvas, "computeDrop", canvasW * 0.2, canvasH * 0.5, 2).toMap();
        const QVariantMap specC =
            call(canvas, "computeDrop", canvasW * 0.5, canvasH * 0.5, 2).toMap();
        check(specL["mode"].toString() == "split" && specL["side"].toString() == "left" &&
                  specC["mode"].toString() == "center",
              "热区 25%：组跨度 20% 处分屏、中央并入");
    }

    // ---- A. 组内重排（直调）：第 0 页签拖到条尾 ----
    QString before = call(selfTest, "layoutJson").toString();
    dragTo(canvas, selfTest, 0, tabCenter(canvas, canvasW, 1, 2));
    {
        const QJsonArray sheets = layout(selfTest)["sheets"].toArray();
        const bool reordered =
            sheets.size() == 2 &&
            sheets.at(1).toString() == layoutBefore(before)["sheets"].toArray().at(0).toString();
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
        const bool split =
            root["type"].toString() == "split" && root["axis"].toString() == "h" &&
            kids.size() == 2 &&
            kids.at(0).toObject()["sheets"].toArray().at(0).toString() == droppedId &&
            kids.at(1).toObject()["sheets"].toArray().at(0).toString() != droppedId;
        check(split, "直调四向分屏：左缘 split h");
    }

    // ---- C. center 落回源组：原位还原（不跳组尾）----
    call(selfTest, "setup");
    before = call(selfTest, "layoutJson").toString();
    dragTo(canvas, selfTest, 0, QPointF(canvasW * 0.5, canvasH * 0.5));
    check(call(selfTest, "layoutJson").toString() == before, "直调 center 落回源组：原位还原");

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
        // 落点取页签 1 中心的右侧：中心恰是 barIndexAt 的插入槽分界（公式
        // 正好 2.0，浮点/几何边界敏感，issues-1209 issue_5）；+8pt 仍在该页签内
        const QPointF to = realTabCenter(window, 1) + QPointF(8, 0);
        mousePress(window, from);
        mouseMove(window, from + QPointF(8, 0));  // 越过 6pt 阈值
        mouseMove(window, to);
        pump();
        qDebug().noquote() << "  [D] drag=" << canvas->property("drag").toMap()
                           << "dropSpec=" << canvas->property("dropSpec").toMap();
        mouseRelease(window, to);
        pump();
        qDebug().noquote() << "  [D] after:" << call(selfTest, "layoutJson").toString();
        check(call(selfTest, "layoutJson").toString() != before &&
                  layout(selfTest)["sheets"].toArray().size() == 2,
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
        qDebug().noquote() << "  [F] canvasW=" << canvasW << "sizes=" << root["sizes"].toArray()
                           << "g0=" << g0["x"].toReal() << "x" << g0["w"].toReal()
                           << "g1=" << g1["x"].toReal() << "x" << g1["w"].toReal()
                           << "sum=" << g0["w"].toReal() + g1["w"].toReal() + 1;
        // 吸附网格上精确铺满：末组末端 == 吸附后的画布宽；缝隙有界（0…单元，
        // 相位决定——原始边界差 1 逻辑像素，不足一个单元时可能被吸附归零）
        const qreal unitF = canvas->property("snapUnit").toReal();
        const qreal gapF = g1["x"].toReal() - (g0["x"].toReal() + g0["w"].toReal());
        check(
            gapF > -1e-6 && gapF < unitF + 1e-6 &&
                qAbs(g1["x"].toReal() + g1["w"].toReal() - qRound(canvasW / unitF) * unitF) < 1e-6,
            "诊断F：分屏两组铺满画布宽");

        // F2: 缩放窗口 → 几何应跟随重排
        const QSize oldSize = window->size();
        window->resize(1000, 800);
        pump(120);
        const qreal canvasW2 = canvas->property("width").toReal();
        const QVariantMap g0b = call(canvas, "nodeGeom", nid0, 0, 1).toMap();
        const QVariantMap g1b = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        qDebug().noquote() << "  [F2] canvasW=" << canvasW2 << "g0.w=" << g0b["w"].toReal()
                           << "g1.w=" << g1b["w"].toReal();
        const qreal gapF2 = g1b["x"].toReal() - (g0b["x"].toReal() + g0b["w"].toReal());
        check(gapF2 > -1e-6 && gapF2 < unitF + 1e-6 &&
                  qAbs(g1b["x"].toReal() + g1b["w"].toReal() - qRound(canvasW2 / unitF) * unitF) <
                      1e-6,
              "诊断F2：缩放后两组仍铺满画布宽");
        window->resize(oldSize);
        pump(120);

        // G: 把组0的页签拖到组1 body 中央 → 应并入组1 同一条 bar（根回到单组双页签）
        const QVariantMap g1c = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nid0, 0, g1c["x"].toReal() + g1c["w"].toReal() * 0.5,
                   g1c["y"].toReal() + g1c["h"].toReal() * 0.6);
        const QJsonObject merged = layout(selfTest);
        check(merged["type"].toString() == "tabs" && merged["sheets"].toArray().size() == 2,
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
            return qAbs(v / unit - qRound(v / unit)) < 1e-6 &&
                   qAbs(v * dpr - qRound(v * dpr)) < 1e-6;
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
        check(aligned(g0["x"].toReal()) && aligned(g0["y"].toReal()) && aligned(g0["w"].toReal()) &&
                  aligned(g0["h"].toReal()) && aligned(g1["x"].toReal()) &&
                  aligned(g1["y"].toReal()) && aligned(g1["w"].toReal()) &&
                  aligned(g1["h"].toReal()),
              "F3h：小数权重节点矩形落在设备像素网格");
        const qreal gap = g1["x"].toReal() - (g0["x"].toReal() + g0["w"].toReal());
        check(gap > -1e-6 && gap < unit + 1e-6 &&
                  qAbs(g1["x"].toReal() + g1["w"].toReal() - snapv(cw)) < 1e-6,
              "F3h：缝隙有界（0…单元），末组贴齐画布末端");
        const QString sid0 =
            root["children"].toArray().at(0).toObject()["sheets"].toArray().at(0).toString();
        const QObject *theme = engineSingleton(canvas, "Theme");
        const qreal sheetInset =
            theme ? theme->property("swLift").toDouble() + theme->property("swHeight").toDouble()
                  : 0.0;
        const QVariantMap p0 = call(canvas, "projectionFor", sid0, {}, 1).toMap();
        check(aligned(p0["x"].toReal()) && aligned(p0["y"].toReal()) && aligned(p0["w"].toReal()) &&
                  aligned(p0["h"].toReal()) &&
                  qAbs(p0["y"].toReal() - snapv(g0["y"].toReal() + sheetInset)) < 1e-6 &&
                  qAbs(p0["y"].toReal() + p0["h"].toReal() -
                       snapv(g0["y"].toReal() + g0["h"].toReal())) < 1e-6,
              QStringLiteral("F3h：sheet 投影（含 %1pt 页签条带）设备对齐且贴齐节点底")
                  .arg(sheetInset));

        // v 轴：右组补一页后拖到下缘 → 嵌套 split v，同法注入小数权重
        call(selfTest, "addSheetTo", nid1, QVariant(), 1);
        pump();
        const QVariantMap g1v = call(canvas, "nodeGeom", nid1, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nid1, 0, g1v["x"].toReal() + g1v["w"].toReal() * 0.5,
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
        check(aligned(v0["x"].toReal()) && aligned(v0["y"].toReal()) && aligned(v0["w"].toReal()) &&
                  aligned(v0["h"].toReal()) && aligned(v1["x"].toReal()) &&
                  aligned(v1["y"].toReal()) && aligned(v1["w"].toReal()) &&
                  aligned(v1["h"].toReal()),
              "F3v：小数权重节点矩形落在设备像素网格");
        const qreal vgap = v1["y"].toReal() - (v0["y"].toReal() + v0["h"].toReal());
        check(vgap > -1e-6 && vgap < unit + 1e-6 &&
                  qAbs(v1["y"].toReal() + v1["h"].toReal() -
                       snapv(g1v["y"].toReal() + g1v["h"].toReal())) < 1e-6,
              "F3v：缝隙有界（0…单元），底组贴齐父级末端");

        // F3w：浏览器页内嵌 chrome 偏移同样过网格——webView 全局（scene）
        // 矩形 ×dpr 整数（Column 36+2 堆叠在分数 dpr 下把页面顶到半像素）
        QQuickItem *webView = nullptr;
        waitUntil(
            [&] {
                webView = qobject_cast<QQuickItem *>(
                    findNamedObject(window, QStringLiteral("browserWebView")));
                return webView != nullptr;
            },
            5000);
        check(webView != nullptr, "F3w：浏览器视图就位");
        if (webView) {
            const QPointF tl = webView->mapToScene(QPointF(0, 0));
            const auto devAligned = [dpr](qreal v) {
                return qAbs(v * dpr - qRound(v * dpr)) < 1e-6;
            };
            const bool wok = devAligned(tl.x()) && devAligned(tl.y()) &&
                             devAligned(webView->property("width").toReal()) &&
                             devAligned(webView->property("height").toReal());
            if (!wok)
                qDebug().noquote()
                    << "    [F3w 诊断] tl=" << tl << "size=" << webView->property("width").toReal()
                    << "x" << webView->property("height").toReal() << "dpr=" << dpr;
            check(wok, "F3w：浏览器视图全局矩形落在设备像素网格");
        }

        // F3s：侧栏宽落点归整（画布原点祖先链闭环）——写入任意整数，
        // 消费端绑定吸附到单元倍数（拖拽中 pressed 才保持原始值跟手）
        call(selfTest, "setSidebarWidth", 233, {}, 1);
        pump();
        QQuickItem *sb =
            qobject_cast<QQuickItem *>(findNamedObject(window, QStringLiteral("sidebar")));
        const qreal sbw = sb ? sb->property("width").toReal() : -1;
        check(sb && qAbs(sbw / unit - qRound(sbw / unit)) < 1e-6, "F3s：侧栏宽落点归整到吸附单元");
        call(selfTest, "setSidebarWidth", 232, {}, 1);
        pump();
    }

    // ---- N1. 回归（用户报障）：多面板时唯一页签拖回自身 sheet → 无操作，其余面板不受扰 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));  // 先分屏成两组
    {
        const QString beforeTree = call(selfTest, "layoutJson").toString();
        const QJsonObject root = layout(selfTest);
        const QString nidR = root["children"].toArray().at(1).toObject()["nid"].toString();
        const QVariantMap gR = call(canvas, "nodeGeom", nidR, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidR, 0, gR["x"].toReal() + gR["w"].toReal() * 0.5,
                   gR["y"].toReal() + gR["h"].toReal() * 0.6);
        check(call(selfTest, "layoutJson").toString() == beforeTree,
              "回归N1：唯一页签落回自身组无操作（不清空其余面板）");
    }

    // ---- N2. 回归：三层树（异轴包裹）清空内层组 → 退化 split 被替身，无残留 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));  // S[G_a, G_b]
    {
        const QString nidL =
            layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        call(selfTest, "addSheetTo", nidL, QVariant(), 1);  // 左组补一个页签 → 2 个
        const QVariantMap gL = call(canvas, "nodeGeom", nidL, 0, 1).toMap();
        // 垂直轴（下缘）→ 包二元 split，形成三层树
        dragFromTo(canvas, selfTest, nidL, 0, gL["x"].toReal() + gL["w"].toReal() * 0.5,
                   gL["y"].toReal() + gL["h"].toReal() - 10);
        const QJsonObject t3 = layout(selfTest);
        const QJsonArray k3 = t3["children"].toArray();
        check(t3["type"].toString() == "split" && k3.size() == 2 &&
                  k3.at(0).toObject()["type"].toString() == "split",
              "N2 夹具：三层树就绪");
        // 清空内层组（下缘包裹时原左组在嵌套 split 的孩子 0）→ 拖到 G_b 中央并入
        const QString nidInner =
            k3.at(0).toObject()["children"].toArray().at(0).toObject()["nid"].toString();
        const QString nidB = k3.at(1).toObject()["nid"].toString();
        const QVariantMap gB = call(canvas, "nodeGeom", nidB, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidInner, 0, gB["x"].toReal() + gB["w"].toReal() * 0.5,
                   gB["y"].toReal() + gB["h"].toReal() * 0.6);
        const QJsonObject t4 = layout(selfTest);
        const QJsonArray k4 = t4["children"].toArray();
        const bool clean = t4["type"].toString() == "split" && k4.size() == 2 &&
                           k4.at(0).toObject()["type"].toString() == "tabs" &&
                           k4.at(1).toObject()["type"].toString() == "tabs" &&
                           t4["sizes"].toArray().size() == 2;
        check(clean, "回归N2：深层空组折叠后无退化 split 残留");
    }

    // ---- N3. 回归（对齐 Zed）：同轴停靠插兄弟均分；源组消散后剩余成员摊平空间 ----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));  // S[R1, X1]
    {
        const QString nidR =
            layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
        call(selfTest, "addSheetTo", nidR, QVariant(), 1);  // R1 → 2 页签，拖后不消散
        const QVariantMap gR = call(canvas, "nodeGeom", nidR, 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidR, 1, gR["x"].toReal() + 10,
                   gR["y"].toReal() + gR["h"].toReal() * 0.6);
        const QJsonObject t3 = layout(selfTest);
        const QJsonArray k3 = t3["children"].toArray();
        check(t3["type"].toString() == "split" && k3.size() == 3 &&
                  qAbs(t3["sizes"].toArray().at(0).toDouble() - 1.0 / 3) < 0.01,
              "N3 夹具：同轴停靠插兄弟、整轴均分");
        // 用户场景：拖中间组页签到右侧组左缘 → 源组消散 → 仍三等分铺满
        const QString nidMid = k3.at(0).toObject()["nid"].toString();
        const QVariantMap gX =
            call(canvas, "nodeGeom", k3.at(2).toObject()["nid"].toString(), 0, 1).toMap();
        dragFromTo(canvas, selfTest, nidMid, 0, gX["x"].toReal() + gX["w"].toReal() * 0.12,
                   gX["y"].toReal() + gX["h"].toReal() * 0.5);
        const QJsonObject t4 = layout(selfTest);
        const QJsonArray k4 = t4["children"].toArray();
        const QVariantMap g0 =
            call(canvas, "nodeGeom", k4.at(0).toObject()["nid"].toString(), 0, 1).toMap();
        const QVariantMap g1 =
            call(canvas, "nodeGeom", k4.at(1).toObject()["nid"].toString(), 0, 1).toMap();
        const QVariantMap g2 =
            call(canvas, "nodeGeom", k4.at(2).toObject()["nid"].toString(), 0, 1).toMap();
        const qreal unitN = canvas->property("snapUnit").toReal();
        const qreal gapN1 = g1["x"].toReal() - (g0["x"].toReal() + g0["w"].toReal());
        const qreal gapN2 = g2["x"].toReal() - (g1["x"].toReal() + g1["w"].toReal());
        check(
            t4["type"].toString() == "split" && k4.size() == 3 &&
                qAbs(g0["w"].toReal() - canvasW / 3) < 2 + unitN && gapN1 > -1e-6 &&
                gapN1 < unitN + 1e-6 && gapN2 > -1e-6 && gapN2 < unitN + 1e-6 &&
                qAbs(g2["x"].toReal() + g2["w"].toReal() - qRound(canvasW / unitN) * unitN) < 1e-6,
            "回归N3：源组消散仍三等分铺满（Zed 同结果）");
    }

    // ---- S1. 回归：上下分的中缝真实鼠标拖拽（分隔柄必须压在 body 之上可按）----
    call(selfTest, "setup");
    dragTo(canvas, selfTest, 1, QPointF(canvasW * 0.5, canvasH * 0.85));  // 下缘 → 上下分
    {
        const QString nidA =
            layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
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
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));  // 左缘 → 左右分
    {
        const QString nidA =
            layout(selfTest)["children"].toArray().at(0).toObject()["nid"].toString();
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
    dragTo(canvas, selfTest, 1, QPointF(10, canvasH * 0.6));  // S[G_a, G_b]
    {
        const QString nidB =
            layout(selfTest)["children"].toArray().at(1).toObject()["nid"].toString();
        call(selfTest, "addSheetTo", nidB, QVariant(), 1);  // G_b → 2 页签，拖后不消散
        const QVariantMap gB = call(canvas, "nodeGeom", nidB, 0, 1).toMap();
        // G_b 下缘（垂直轴）→ 包裹出嵌套 split v
        dragFromTo(canvas, selfTest, nidB, 0, gB["x"].toReal() + gB["w"].toReal() * 0.5,
                   gB["y"].toReal() + gB["h"].toReal() - 10);
        const QJsonObject t3 = layout(selfTest);
        const QJsonArray k3 = t3["children"].toArray();
        check(k3.at(1).toObject()["type"].toString() == "split" &&
                  k3.at(1).toObject()["axis"].toString() == "v",
              "S3 夹具：右列嵌套 split v");
        // 拖嵌套 split 的水平中缝（右列区域内）→ 上组高度增大
        const QJsonArray inner = k3.at(1).toObject()["children"].toArray();
        const QVariantMap gTop =
            call(canvas, "nodeGeom", inner.at(0).toObject()["nid"].toString(), 0, 1).toMap();
        const qreal seamY = gTop["y"].toReal() + gTop["h"].toReal();
        // 同 S1：按柄中心（可见细线），避开分数 dpr 的浮点边界
        const QPointF seam =
            canvas->mapToScene(QPointF(gTop["x"].toReal() + gTop["w"].toReal() * 0.5, seamY + 4));
        mousePress(window, seam);
        pump();
        mouseMove(window, seam + QPointF(0, 30));
        mouseMove(window, seam + QPointF(0, 60));
        pump();
        mouseRelease(window, seam + QPointF(0, 60));
        pump();
        const double s0 = layout(selfTest)["children"]
                              .toArray()
                              .at(1)
                              .toObject()["sizes"]
                              .toArray()
                              .at(0)
                              .toDouble();
        check(s0 > 0.55, "回归S3：嵌套上下分中缝可拖拽（上组高度增大）");
    }

    // ---- W. web 标题上报（属性上报协议首个示范）：页面 <title> → handle → 页签 ----
    {
        call(selfTest, "setup");  // 单组双 web 页签
        const QJsonArray wSheets = layout(selfTest)["sheets"].toArray();
        const QString wId = wSheets.last().toString();
        // body 是 heavy 异步 Loader；常驻层还可能有前序组被搁置画布的 web body，
        // 所以必须按 handle.sheetId 精确定位本 sheet 的 body，找到第一个不算数
        QQuickItem *web = nullptr;
        const bool webReady = waitUntil([&] {
            std::function<void(QQuickItem *)> collect = [&](QQuickItem *item) {
                if (item->objectName() == QLatin1String("webSheet")) {
                    const QObject *h = item->property("handle").value<QObject *>();
                    if (h && h->property("sheetId").toString() == wId) web = item;
                }
                for (QQuickItem *child : item->childItems()) collect(child);
            };
            collect(window->contentItem());
            return web != nullptr;
        });
        if (!webReady) {
            check(false, "W 组夹具：找不到 webSheet（body 未就位）");
        } else {
            // 导航到仓库自带的 qrc 自检夹具页：<title> 与 favicon 确定且离线可达
            call(web, "navigate", QStringLiteral("qrc:///steer/selftest-title/index.html"),
                 QVariant(), 1);
            const QString expected = QStringLiteral("Steer · 自检标题夹具");
            const bool reported = waitUntil(
                [&] { return call(selfTest, "sheetTitle", wId, {}, 1).toString() == expected; });
            qDebug().noquote() << "  [W] title="
                               << call(selfTest, "sheetTitle", wId, {}, 1).toString();
            check(reported, "web 标题上报：页面 <title> 经协议写入 handle");
            // 读侧跟随：页签标签文本即上报后的标题
            bool labelFound = false;
            std::function<void(QQuickItem *)> findTabText = [&](QQuickItem *item) {
                if (labelFound) return;
                if (item->objectName() == QLatin1String("tab")) {
                    for (QObject *child : item->findChildren<QObject *>())
                        if (child->property("text").toString() == expected) labelFound = true;
                }
                for (QQuickItem *child : item->childItems()) findTabText(child);
            };
            findTabText(window->contentItem());
            check(labelFound, "读侧跟随：页签标签文本即上报后的标题");

            // 图标上报：诊断页 <head> 内联了 data: favicon，同一次导航即可断言
            const bool iconReported = waitUntil(
                [&] { return !call(selfTest, "sheetIcon", wId, {}, 1).toString().isEmpty(); });
            const QString iconUrl = call(selfTest, "sheetIcon", wId, {}, 1).toString();
            check(iconReported && !iconUrl.isEmpty(), "web 图标上报：favicon 经协议写入 handle");
            // 读侧跟随：页签图标 Image 的 source 即上报的 icon
            bool iconFound = false;
            std::function<void(QQuickItem *)> findTabImage = [&](QQuickItem *item) {
                if (iconFound) return;
                if (item->objectName() == QLatin1String("tab")) {
                    for (QObject *child : item->findChildren<QObject *>()) {
                        if (child->property("source").toString() == iconUrl) {
                            iconFound = true;
                            break;
                        }
                    }
                }
                for (QQuickItem *child : item->childItems()) findTabImage(child);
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
        for (const auto &value : vSheets)
            if (value.toString() == vSheet) vInTree = true;
        const QJsonObject vActive =
            QJsonDocument::fromJson(call(selfTest, "activeMapJson").toString().toUtf8()).object();
        const bool vActiveOk = vActive[vRootNid].toInt() == vSheets.size() - 1;
        const QJsonObject vPersisted =
            QJsonDocument::fromJson(
                call(selfTest, "persistedLayoutJson", vCid, {}, 1).toString().toUtf8())
                .object();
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
        for (const auto &cv : vRegistry["containers"].toArray())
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
        const QString v5Fresh =
            call(selfTest, "openBrowserWithUrl", QStringLiteral("https://example.com/fresh"), {}, 1)
                .toString();
        const QJsonObject v5Persisted =
            QJsonDocument::fromJson(
                call(selfTest, "persistedLayoutJson", v5Cid, {}, 1).toString().toUtf8())
                .object();
        const QString v5KeepUrlAfter = v5Persisted["sheets"]
                                           .toObject()
                                           .value(v5Keep)
                                           .toObject()["params"]
                                           .toObject()
                                           .value("url")
                                           .toString();
        check(v5Closed && !v5Fresh.isEmpty() && v5Fresh != v5Keep && v5Fresh != v5First &&
                  v5KeepUrlAfter == v5KeepUrl,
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
            QStringLiteral("tel"),  QStringLiteral("sms"),   QStringLiteral("javascript"),
            QStringLiteral("data"), QStringLiteral("file"),  QStringLiteral("steer-custom"),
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
        for (const QString &url : allowed) allowOk = allowOk && bridge.openExternal(url);
        check(allowOk && probe.received == allowed,
              "V6 白名单：http/https/mailto/tel/sms 放行且交给系统处理");

        const QStringList denied = {
            QStringLiteral("javascript:alert(1)"),
            QStringLiteral("data:text/html,x"),
            QStringLiteral("file:///etc/passwd"),
            QStringLiteral("steer-custom:payload"),
            QStringLiteral("tel:"),
            QStringLiteral("sms:"),
            QStringLiteral("mailto:"),
            QStringLiteral("java\tscript:alert(1)"),
            QStringLiteral("example.com/a"),
        };
        const qsizetype receivedBefore = probe.received.size();
        bool denyOk = true;
        for (const QString &url : denied) denyOk = denyOk && !bridge.openExternal(url);
        check(denyOk && probe.received.size() == receivedBefore,
              "V6 白名单：危险/自定义 scheme、空 path 与混淆引用维持拒绝");

        for (const QString &scheme : schemes) QDesktopServices::unsetUrlHandler(scheme);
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
        const QJsonObject active{
            {"busy", true}, {"unread", true}, {"lastActiveAt", static_cast<double>(stamp)}};
        call(selfTest, "setSheetStatus", sid,
             QString::fromUtf8(QJsonDocument(active).toJson(QJsonDocument::Compact)), 2);
        pump(50);
        const QJsonObject counts =
            QJsonDocument::fromJson(
                call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8())
                .object();
        check(counts["runningCount"].toInt() == 1 && counts["unreadCount"].toInt() == 1 &&
                  counts["errorCount"].toInt() == 0 &&
                  static_cast<qint64>(counts["lastActiveAt"].toDouble()) == stamp,
              "STATUS：容器行聚合 busy/unread/lastActiveAt");
        const QString persistedAfter = call(selfTest, "persistedLayoutJson", cid, {}, 1).toString();
        check(persistedBefore == persistedAfter, "STATUS：状态聚合不触发 layouts 落盘");

        // 展示态优先级（issue_14）：error > waiting > running——同一 sheet 只进
        // 一个桶；unread 是独立事件沿，不参与互斥
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":true,\"waiting\":true,\"unread\":true}"), 2);
        pump(20);
        const QJsonObject waitingCounts =
            QJsonDocument::fromJson(
                call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8())
                .object();
        check(waitingCounts["waitingCount"].toInt() == 1 &&
                  waitingCounts["runningCount"].toInt() == 0 &&
                  waitingCounts["unreadCount"].toInt() == 1,
              "STATUS：waiting 压过 running（阻塞待答不算在跑），unread 并列");
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":true,\"waiting\":true,\"failed\":true}"), 2);
        pump(20);
        const QJsonObject errorCounts =
            QJsonDocument::fromJson(
                call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8())
                .object();
        check(errorCounts["errorCount"].toInt() == 1 && errorCounts["waitingCount"].toInt() == 0 &&
                  errorCounts["runningCount"].toInt() == 0,
              "STATUS：error 压过 waiting/running（红点语义不变）");
        // clearing：应答退休后回 running（busy 仍真、waiting/failed 已灭）
        call(selfTest, "setSheetStatus", sid, QStringLiteral("{\"busy\":true}"), 2);
        pump(20);
        const QJsonObject clearedCounts =
            QJsonDocument::fromJson(
                call(selfTest, "containerStatusJson", cid, {}, 1).toString().toUtf8())
                .object();
        check(clearedCounts["runningCount"].toInt() == 1 &&
                  clearedCounts["waitingCount"].toInt() == 0 &&
                  clearedCounts["errorCount"].toInt() == 0,
              "STATUS：clearing 后回 running（waiting/error 同帧回落）");

        // 行高固定两行、状态行常显：有计数时分段点亮且行高不变，
        // 清零后分段熄灭、行高依旧（SidebarContainerRow 独立探针）
        call(selfTest, "setStatusProbe",
             QStringLiteral("{\"running\":1,\"waiting\":1,\"unread\":1,\"error\":1}"), {}, 1);
        pump(20);
        const QJsonObject expanded =
            QJsonDocument::fromJson(call(selfTest, "statusProbeJson").toString().toUtf8()).object();
        check(expanded["height"].toInt() == 48 && expanded["runningShown"].toBool() &&
                  expanded["waitingShown"].toBool() && expanded["unreadShown"].toBool() &&
                  expanded["errorShown"].toBool() &&
                  expanded["spinnerVariant"].toString() == QLatin1String("error"),
              "STATUS：行高恒两行（48 = 46 卡 + 2 间距）且计数分段点亮；spinner 变体 error 优先");
        // issue_5：数量裸数字无「+」前缀（running/waiting/unread/error 四处）
        check(expanded["runningText"].toString() == QLatin1String("1") &&
                  expanded["waitingText"].toString() == QLatin1String("1") &&
                  expanded["unreadText"].toString() == QLatin1String("1") &&
                  expanded["errorText"].toString() == QLatin1String("1"),
              "STATUS：计数 label 裸数字无「+」前缀（issue_5）");
        // issue_5 不变量：未读=空心蓝圈（info 描边）/ 错误=实心红点；
        // 四格四色直角 icon 为身份色，不承担状态语义
        check(expanded["unreadHollow"].toBool() && expanded["unreadRingInfo"].toBool() &&
                  expanded["errorSolid"].toBool(),
              "STATUS：未读空心蓝圈 / 错误实心红点不变量（issue_5）");
        check(expanded["iconQuadsOk"].toBool(),
              "STATUS：sheets icon 四格四色直角身份色（issue_5）");
        call(selfTest, "setStatusProbe", QStringLiteral("{\"running\":1,\"waiting\":1}"), {}, 1);
        pump(20);
        const QJsonObject waitPriority =
            QJsonDocument::fromJson(call(selfTest, "statusProbeJson").toString().toUtf8()).object();
        check(waitPriority["spinnerVariant"].toString() == QLatin1String("waiting"),
              "STATUS：spinner 变体 waiting 压过 working");
        call(selfTest, "setStatusProbe",
             QStringLiteral("{\"running\":0,\"waiting\":0,\"unread\":0,\"error\":0}"), {}, 1);
        pump(20);
        const QJsonObject collapsed =
            QJsonDocument::fromJson(call(selfTest, "statusProbeJson").toString().toUtf8()).object();
        check(collapsed["height"].toInt() == 48 && !collapsed["runningShown"].toBool() &&
                  !collapsed["waitingShown"].toBool() && !collapsed["unreadShown"].toBool() &&
                  !collapsed["errorShown"].toBool() &&
                  collapsed["spinnerVariant"].toString() == QLatin1String("working"),
              "STATUS：计数清零后分段熄灭、行高不变，spinner 回 working");

        // 页签琥珀点（issue_14）：handle.waiting 驱动 tabWaitingDot 显形，
        // 清零即灭（真实 TabGroup 委托，非独立探针）
        call(selfTest, "setSheetStatus", sid, QStringLiteral("{\"waiting\":true}"), 2);
        pump(50);
        QQuickItem *waitingDot = findItem(window->contentItem(), QStringLiteral("tabWaitingDot"));
        check(waitingDot && waitingDot->isVisible(), "STATUS：待答页签琥珀点显形（tabWaitingDot）");
        call(selfTest, "setSheetStatus", sid, QStringLiteral("{}"), 2);
        pump(50);
        waitingDot = findItem(window->contentItem(), QStringLiteral("tabWaitingDot"));
        check(!waitingDot || !waitingDot->isVisible(), "STATUS：应答退休后琥珀点熄灭");

        // 复位 handle，避免复活后的容器带着红点/未读进入后续用例
        call(selfTest, "setSheetStatus", sid,
             QStringLiteral("{\"busy\":false,\"waiting\":false,\"unread\":false,\"failed\":false,"
                            "\"lastActiveAt\":0}"),
             2);
        pump(20);
    }

    // ---- HOSTTOAST. 宿主级 toast（issues-1207 issue_7）：阻塞待答注意力全覆盖，
    // 不依赖活着的会话页。注意力事实经 EventBus 的 steer.attention /
    // steer.attentionCleared 事件发布（issues-1208 issue_7 起不再写 handle.waiting）；
    // 视觉层用 findItem 核对 HostToastLayer/HostToast 真渲染卡片。----
    {
        call(selfTest, "setupOneWeb");
        const QString cid = call(selfTest, "activeContainerId").toString();
        const QString sidA = call(selfTest, "firstSheetOfContainer", cid, {}, 1).toString();
        const QString sidB =
            call(selfTest, "openBrowserWithUrl", QStringLiteral("about:blank"), {}, 1).toString();
        check(!cid.isEmpty() && !sidA.isEmpty() && !sidB.isEmpty() && sidA != sidB,
              "HOSTTOAST：两个 web sheet 就位（B 活跃、A 隐藏）");
        // 窗口活跃态探针：焦点页短路要在活跃态下验证（Main.qml 的 Binding 会在
        // 真实 active 变化时回写；这里若落 false 用测试缝置真）
        if (!call(selfTest, "hostWindowActive").toBool())
            call(selfTest, "setHostWindowActive", true, {}, 1);
        const auto toasts = [&]() {
            return QJsonDocument::fromJson(call(selfTest, "hostToastsJson").toString().toUtf8())
                .array();
        };
        const auto countNamed = [](QQuickItem *root, const QString &name) {
            int n = 0;
            std::function<void(QQuickItem *)> walk = [&](QQuickItem *item) {
                if (!item) return;
                if (item->objectName() == name) n++;
                const auto kids = item->childItems();
                for (QQuickItem *child : kids) walk(child);
            };
            walk(root);
            return n;
        };
        const auto collectNamed = [](QQuickItem *root, const QString &name) {
            QList<QQuickItem *> out;
            std::function<void(QQuickItem *)> walk = [&](QQuickItem *item) {
                if (!item) return;
                if (item->objectName() == name) out.append(item);
                const auto kids = item->childItems();
                for (QQuickItem *child : kids) walk(child);
            };
            walk(root);
            return out;
        };
        const auto clearStatus = [&](const QString &sheetId) {
            call(selfTest, "setSheetStatus", sheetId, QStringLiteral("{}"), 2);
            pump(20);
        };
        // 注意力事件经 EventBus（进程内入口）：source = sheetId（sheetIdForEvent 直命）
        QObject *bus = engineSingleton(selfTest, "EventBus");
        check(bus != nullptr, "HOSTTOAST：EventBus 单例就位");
        const auto publishAttention = [&](const QString &sheetId, bool on) {
            QVariantMap opts;
            opts.insert(QStringLiteral("sheetId"), sheetId);
            QMetaObject::invokeMethod(bus, "publish", Q_ARG(QString, QStringLiteral("selftest")),
                                      Q_ARG(QString, on ? QStringLiteral("steer.attention")
                                                        : QStringLiteral("steer.attentionCleared")),
                                      Q_ARG(QVariantMap, opts));
            pump(20);
        };
        const auto publishEvent = [&](const QString &name, const QString &sourceSheetId) {
            QVariantMap opts;
            if (!sourceSheetId.isEmpty()) opts.insert(QStringLiteral("sheetId"), sourceSheetId);
            QMetaObject::invokeMethod(bus, "publish", Q_ARG(QString, QStringLiteral("selftest")),
                                      Q_ARG(QString, name), Q_ARG(QVariantMap, opts));
            pump(20);
        };
        const auto attentionCount = [&]() { return call(selfTest, "attentionCount").toInt(); };
        const auto attentionHas = [&](const QString &sheetId) {
            return call(selfTest, "attentionHas", sheetId, {}, 1).toBool();
        };

        // 聚焦页不弹：活跃可见的 B 获得注意不弹宿主 toast（登记在）
        publishAttention(sidB, true);
        check(toasts().isEmpty() && attentionHas(sidB),
              "HOSTTOAST：聚焦页获得注意不弹宿主 toast（登记在）");
        publishAttention(sidB, false);
        check(!attentionHas(sidB), "HOSTTOAST：attentionCleared 清除登记");

        // 隐藏的 A 获得注意（busy 电平同时置真：toast 不再看电平）→ 宿主 toast
        call(selfTest, "setSheetStatus", sidA, QStringLiteral("{\"busy\":true}"), 2);
        publishAttention(sidA, true);
        pump(10);
        {
            const QJsonArray items = toasts();
            const QJsonObject t = items.size() == 1 ? items.at(0).toObject() : QJsonObject{};
            check(items.size() == 1 && t["key"].toString() == "attention:" + sidA &&
                      t["severity"].toString() == QLatin1String("warn") && t["sticky"].toBool() &&
                      t["dismissible"].toBool() && t["hasAction"].toBool() &&
                      t["message"].toString().contains(QStringLiteral("待你回答")) &&
                      t["actionLabel"].toString() == QStringLiteral("去回答"),
                  "HOSTTOAST：隐藏 sheet 的 waiting 上升沿弹宿主 toast（attention "
                  "key/warn/驻留/动作）");
        }
        // 视觉层在场：layer 常驻、卡片文字可见（真 QML 层，不是只改状态）
        {
            QQuickItem *layer = findItem(window->contentItem(), QStringLiteral("hostToastLayer"));
            QQuickItem *card = findItem(window->contentItem(), QStringLiteral("hostToastCard"));
            QQuickItem *msg = findItem(window->contentItem(), QStringLiteral("hostToastMessage"));
            check(layer && layer->isVisible() && card && card->isVisible() && msg &&
                      msg->property("text").toString().contains(QStringLiteral("待你回答")),
                  "HOSTTOAST：宿主 toast 层渲染卡片与文案（HostToastLayer/HostToast）");
        }

        // 第二个隐藏会话等待 → 逐条堆叠（不聚合、不互相顶替）
        const QString sidC =
            call(selfTest, "openBrowserWithUrl", QStringLiteral("about:blank"), {}, 1).toString();
        check(!sidC.isEmpty(), "HOSTTOAST：打开第三个 web sheet 使 B 隐藏");
        publishAttention(sidB, true);
        pump(10);
        {
            const QJsonArray items = toasts();
            check(items.size() == 2, "HOSTTOAST：多会话等待逐条堆叠（不聚合）");
            const int cardCount =
                countNamed(window->contentItem(), QStringLiteral("hostToastCard"));
            check(cardCount == 2, "HOSTTOAST：视觉上逐条渲染两张卡片");
        }
        // 解除 → 对应 toast 撤下（事件驱动，不再靠电平对账同步）
        publishAttention(sidB, false);
        {
            const QJsonArray items = toasts();
            check(items.size() == 1 &&
                      items.at(0).toObject()["key"].toString() == "attention:" + sidA,
                  "HOSTTOAST：waiting 回落撤下对应 toast（其余保留）");
        }
        // 点击主操作：先撤 toast，再聚焦目标 sheet 并请求 ask 跳转
        call(selfTest, "activateHostToast", "attention:" + sidA, {}, 1);
        pump(20);
        check(toasts().isEmpty() && call(selfTest, "pendingAskJump", sidA, {}, 1).toBool(),
              "HOSTTOAST：点击 toast 撤下并聚焦目标 sheet（ask 跳转入待投表）");

        // 同一次注意手动关闭后不重弹（重复 attention 被登记去重；其它状态变化不弹）；
        // cleared→attention 才是新的一轮
        publishAttention(sidA, false);
        clearStatus(sidA);
        const QString sidD =
            call(selfTest, "openBrowserWithUrl", QStringLiteral("about:blank"), {}, 1).toString();
        check(!sidD.isEmpty(), "HOSTTOAST：打开第四个 web sheet 使 A 再次隐藏");
        publishAttention(sidA, true);
        pump(10);
        check(toasts().size() == 1, "HOSTTOAST：新注意轮次再次弹 toast");
        call(selfTest, "dismissHostToast", "attention:" + sidA, {}, 1);
        pump(20);
        check(toasts().isEmpty(), "HOSTTOAST：手动关闭撤下 toast");
        call(selfTest, "setSheetStatus", sidA, QStringLiteral("{\"busy\":true}"), 2);
        pump(10);
        publishAttention(sidA, true);
        check(toasts().isEmpty(), "HOSTTOAST：同一轮注意手动关闭后重复 attention / 状态回调不重弹");
        publishAttention(sidA, false);
        publishAttention(sidA, true);
        check(toasts().size() == 1, "HOSTTOAST：cleared 后再 attention 开启新轮次重弹");

        // 非框架事件名不弹；无来源 attention 不进登记；failed 句柄由对账撤下
        publishAttention(sidA, false);
        clearStatus(sidA);
        publishEvent(QStringLiteral("custom.event"), sidA);
        check(toasts().isEmpty(), "HOSTTOAST：非框架事件名不弹 toast");
        publishEvent(QStringLiteral("steer.attention"), QString());
        check(toasts().isEmpty() && attentionCount() == 0,
              "HOSTTOAST：无来源 attention 不进登记、不弹 toast");
        publishAttention(sidA, true);
        check(toasts().size() == 1 && attentionCount() == 1, "HOSTTOAST：attention 登记 1 条");
        call(selfTest, "setSheetStatus", sidA, QStringLiteral("{\"failed\":true}"), 2);
        pump(20);
        check(toasts().isEmpty() && attentionCount() == 0,
              "HOSTTOAST：failed 句柄由 reconcile 撤 toast 并删登记");
        clearStatus(sidA);
        pump(10);

        // 通用调用面：调用方可覆盖行为参数，同 key 替换、动作回调、自动消失
        call(selfTest, "clearHostToasts");
        clearStatus(sidA);
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:1\",\"message\":\"已保存\",\"actionLabel\":\"撤销\","
                            "\"severity\":\"info\",\"durationMs\":40,\"probeAction\":true}"),
             {}, 1);
        pump(10);
        {
            const QJsonArray items = toasts();
            const QJsonObject t = items.size() == 1 ? items.at(0).toObject() : QJsonObject{};
            check(items.size() == 1 && t["key"].toString() == QLatin1String("probe:1") &&
                      t["severity"].toString() == QLatin1String("info") && !t["sticky"].toBool() &&
                      t["hasAction"].toBool(),
                  "HOSTTOAST：通用 showHostToast 行为参数生效（severity/duration/回调）");
        }
        call(selfTest, "activateHostToast", "probe:1", {}, 1);
        pump(10);
        check(toasts().isEmpty() && call(selfTest, "hostToastProbeActionsCount").toInt() == 1,
              "HOSTTOAST：点击通用 toast 先撤再执行动作回调");
        // 先用长时长证明「在场」不受时长竞态影响：短时长 toast 的计时器由卡片
        // delegate 启动，快机器上 pump(10) 的嵌套事件循环可能已跨过 30ms（macOS
        // runner 实测），「在场」断言就会读到已撤下。在场与消失分开验证。
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:auto\",\"message\":\"短暂\",\"durationMs\":400}"), {},
             1);
        check(waitUntil([&] { return toasts().size() == 1; }, 2000) && toasts().size() == 1,
              "HOSTTOAST：自动消失前在场");
        // 等条件而非固定时长：计时器加撤下链路在忙碌机器上会超过固定 pump 的时长
        check(waitUntil([&] { return toasts().isEmpty(); }, 3000),
              "HOSTTOAST：durationMs 到点自动消失");
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:keep\",\"message\":\"驻留\",\"sticky\":true,"
                            "\"dismissible\":false,\"durationMs\":20}"),
             {}, 1);
        pump(100);
        {
            const QJsonArray items = toasts();
            const QJsonObject t = items.size() == 1 ? items.at(0).toObject() : QJsonObject{};
            check(items.size() == 1 && t["sticky"].toBool() && !t["dismissible"].toBool(),
                  "HOSTTOAST：sticky 不自动消失、dismissible=false 透传");
        }
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:keep\",\"message\":\"替换\",\"sticky\":true}"), {},
             1);
        pump(10);
        {
            const QJsonArray items = toasts();
            const QJsonObject t = items.size() == 1 ? items.at(0).toObject() : QJsonObject{};
            check(items.size() == 1 && t["message"].toString() == QStringLiteral("替换"),
                  "HOSTTOAST：同 key 原地替换（不叠第二条）");
        }
        // durationMs 非有限值回落默认 4000（NaN 不交给 Timer）
        call(selfTest, "clearHostToasts");
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:nan\",\"message\":\"NaN\","
                            "\"durationMs\":\"oops\",\"sticky\":true}"),
             {}, 1);
        pump(10);
        {
            const QJsonArray items = toasts();
            const QJsonObject t = items.size() == 1 ? items.at(0).toObject() : QJsonObject{};
            check(items.size() == 1 && t["durationMs"].toDouble() == 4000.0,
                  "HOSTTOAST：durationMs 非有限值回落默认 4000");
        }
        call(selfTest, "clearHostToasts");

        // attention 堆叠上限 3：第 4 个等待会话到来撤最旧（仍逐条不聚合）
        const QString sidE =
            call(selfTest, "openBrowserWithUrl", QStringLiteral("about:blank"), {}, 1).toString();
        check(!sidE.isEmpty(), "HOSTTOAST：打开第五个 web sheet 使 D 隐藏");
        const QStringList waitSids{sidA, sidB, sidC, sidD};
        for (const QString &ws : waitSids) publishAttention(ws, true);
        {
            const QJsonArray items = toasts();
            check(items.size() == 3, "HOSTTOAST：attention 堆叠上限 3（超出不涨）");
            if (items.size() == 3) {
                check(items.at(0).toObject()["key"].toString() == "attention:" + sidB &&
                          items.at(1).toObject()["key"].toString() == "attention:" + sidC &&
                          items.at(2).toObject()["key"].toString() == "attention:" + sidD,
                      "HOSTTOAST：超限撤最旧（A 被 B/C/D 顶替，仍逐条）");
            }
        }
        // 收尾注意力状态（含 E 在后续用例前归零）
        for (const QString &ws : waitSids) {
            publishAttention(ws, false);
            clearStatus(ws);
        }
        call(selfTest, "clearHostToasts");

        // delegate 持久：撤一条其余卡片不重建（int 模型寻址，不整体 regenerate）
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:p1\",\"message\":\"甲\",\"sticky\":true}"), {}, 1);
        call(selfTest, "showHostToast",
             QStringLiteral("{\"key\":\"probe:p2\",\"message\":\"乙\",\"sticky\":true}"), {}, 1);
        pump(20);
        {
            const QList<QQuickItem *> toastsBefore =
                collectNamed(window->contentItem(), QStringLiteral("hostToastCard"));
            call(selfTest, "dismissHostToast", "probe:p2", {}, 1);
            pump(20);
            const QList<QQuickItem *> after =
                collectNamed(window->contentItem(), QStringLiteral("hostToastCard"));
            check(
                toastsBefore.size() == 2 && after.size() == 1 && toastsBefore.at(0) == after.at(0),
                "HOSTTOAST：撤一条 toast 其余卡片 delegate 不重建（不重放入场动画）");
        }

        // 收尾：清掉全部 toast 与状态，不带注意力状态进入后续用例
        call(selfTest, "clearHostToasts");
        clearStatus(sidA);
        clearStatus(sidB);
        clearStatus(sidC);
        clearStatus(sidD);
        clearStatus(sidE);
        for (const QString &ws : QStringList{sidA, sidB, sidC, sidD, sidE})
            publishAttention(ws, false);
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
            if (!file.open(QIODevice::ReadOnly)) return QJsonObject{};
            return QJsonDocument::fromJson(file.readAll()).object();
        };
        const auto liveIds = [&](const QString &projectId) {
            QStringList ids;
            const QJsonArray arr =
                QJsonDocument::fromJson(
                    call(selfTest, "projectLiveContainerIdsJson", projectId, {}, 1)
                        .toString()
                        .toUtf8())
                    .array();
            for (const auto &v : arr) ids << v.toString();
            return ids;
        };
        const auto sidebarRows = [&]() {
            QQuickItem *sidebar = findItem(window->contentItem(), QStringLiteral("sidebar"));
            return sidebar ? callList(sidebar, QStringLiteral("buildRows")) : QVariantList{};
        };
        const auto hasProjectRow = [&](const QString &projectId) {
            return std::ranges::any_of(sidebarRows(), [&](const QVariant &row) {
                const QVariantMap m = row.toMap();
                return m.value("type").toString() == QLatin1String("project") &&
                       m.value("path").toString() == projectId;
            });
        };

        const QJsonObject created =
            QJsonDocument::fromJson(
                call(selfTest, "createProject", QStringLiteral("PJ 夹具项目"), projDir, 2)
                    .toString()
                    .toUtf8())
                .object();
        const QString pid = created["id"].toString();
        check(!pid.isEmpty() && created["error"].toString().isEmpty(), "PJ1：创建项目");

        call(selfTest, "createContainerWithPage", pid, QStringLiteral("web"), 2);
        call(selfTest, "createContainerWithPage", pid, QStringLiteral("web"), 2);
        const QStringList cids = liveIds(pid);
        check(cids.size() == 2, "PJ2：项目下两个容器（侧栏活动列表）");

        // 先走一遍取消：确认框只是待决请求，不发起 drain、不动容器
        call(selfTest, "removeProject", pid, {}, 1);
        const QJsonObject pending =
            QJsonDocument::fromJson(call(selfTest, "pendingProjectRemovalJson").toString().toUtf8())
                .object();
        check(pending["id"].toString() == pid && pending["containerIds"].toArray().size() == 2 &&
                  pending["sheetIds"].toArray().size() == 2,
              "PJ3：移除先弹项目级确认（项目名 + 容器数 + sheet 集合）");
        call(selfTest, "cancelProjectRemoval");
        const QJsonObject beforeRow =
            QJsonDocument::fromJson(
                call(selfTest, "projectRowJson", pid, {}, 1).toString().toUtf8())
                .object();
        check(liveIds(pid).size() == 2 && !beforeRow["deleted"].toBool(),
              "PJ3b：取消确认后容器与项目原样");

        call(selfTest, "removeProject", pid, {}, 1);
        call(selfTest, "confirmProjectRemoval");
        pump(100);

        const QJsonObject afterRow =
            QJsonDocument::fromJson(
                call(selfTest, "projectRowJson", pid, {}, 1).toString().toUtf8())
                .object();
        check(liveIds(pid).isEmpty() &&
                  call(selfTest, "isArchived", cids.value(0), {}, 1).toBool() &&
                  call(selfTest, "isArchived", cids.value(1), {}, 1).toBool(),
              "PJ4：确认后容器级联归档（活动列表摘行、归档数据补行）");
        check(afterRow["deleted"].toBool() && afterRow["deletedAt"].toVariant().toLongLong() > 0,
              "PJ5：项目行带 deleted/deletedAt 角色");

        const QJsonObject registry =
            readObj(QDir(stateRoot).filePath(QStringLiteral("registry.json")));
        bool registryArchived = true;
        for (const QString &cid : cids) {
            bool found = false;
            for (const auto &cv : registry["containers"].toArray()) {
                const QJsonObject c = cv.toObject();
                if (c["id"].toString() == cid) {
                    found = true;
                    registryArchived = registryArchived && c["archived"].toBool();
                }
            }
            registryArchived = registryArchived && found;
        }
        check(registryArchived, "PJ6：registry 归档该项目全部容器");

        const QJsonObject projectsFile =
            readObj(QDir(stateRoot).filePath(QStringLiteral("projects.json")));
        const QJsonObject membership = projectsFile["membership"].toObject();
        bool membershipKept = true;
        for (const QString &cid : cids)
            membershipKept = membershipKept && membership.value(cid).toString() == pid;
        bool projectDeleted = false;
        for (const auto &pv : projectsFile["projects"].toArray()) {
            const QJsonObject p = pv.toObject();
            if (p["id"].toString() == pid) projectDeleted = p["deleted"].toBool();
        }
        bool layoutsKept = true;
        for (const QString &cid : cids) {
            layoutsKept =
                layoutsKept && QFileInfo::exists(QDir(stateRoot).filePath(
                                   QStringLiteral("layouts/") + cid + QStringLiteral(".json")));
        }
        check(projectDeleted && membershipKept && layoutsKept,
              "PJ7：projects.json 标记 deleted，membership 与布局文件保留");

        bool projectRowVisible = false;
        bool archivedRowVisible = false;
        for (const QVariant &row : sidebarRows()) {
            const QVariantMap m = row.toMap();
            if (m.value("type").toString() == QLatin1String("project") &&
                m.value("path").toString() == pid)
                projectRowVisible = true;
            if (m.value("type").toString() == QLatin1String("container") &&
                cids.contains(m.value("containerId").toString()))
                archivedRowVisible = true;
        }
        check(!projectRowVisible && !archivedRowVisible,
              "PJ8：Sidebar 不渲染已删除项目与已归档容器（issue #9）");

        // 同名同目录再建：id 追加、不冲突；新项目照常渲染并可挂容器
        const QJsonObject recreated =
            QJsonDocument::fromJson(
                call(selfTest, "createProject", QStringLiteral("PJ 夹具项目"), projDir, 2)
                    .toString()
                    .toUtf8())
                .object();
        const QString pid2 = recreated["id"].toString();
        if (!pid2.isEmpty())
            call(selfTest, "createContainerWithPage", pid2, QStringLiteral("web"), 2);
        check(!pid2.isEmpty() && pid2 != pid && recreated["error"].toString().isEmpty() &&
                  hasProjectRow(pid2) && !hasProjectRow(pid) && liveIds(pid2).size() == 1,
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
            if (!file.open(QIODevice::ReadOnly)) return QJsonObject{};
            return QJsonDocument::fromJson(file.readAll()).object();
        };
        // rootsDraft JSON 序列化器（与 ProjectDialog 传给 createProject 的形状一致）
        const auto rootsJson = [](std::initializer_list<QJsonObject> roots) {
            QJsonArray arr;
            for (const QJsonObject &r : roots) arr.append(r);
            return QString::fromUtf8(QJsonDocument(arr).toJson(QJsonDocument::Compact));
        };

        // 1) 双根、主根在次位：落盘恰一 primary=次位；返回记录 path=主根
        const QJsonObject created =
            QJsonDocument::fromJson(call(selfTest, "createProjectRoots", QStringLiteral("多根夹具"),
                                         rootsJson({
                                             QJsonObject{{"path", rootA}, {"primary", false}},
                                             QJsonObject{{"path", rootB}, {"primary", true}},
                                         }),
                                         2)
                                        .toString()
                                        .toUtf8())
                .object();
        const QString pid = created["id"].toString();
        check(!pid.isEmpty() && created["error"].toString().isEmpty(), "PJROOTS1：多根创建落盘");
        const QJsonArray recRoots = created["roots"].toArray();
        check(created["path"].toString() == rootB && recRoots.size() == 2 &&
                  recRoots.at(0).toObject()["path"].toString() == rootA &&
                  !recRoots.at(0).toObject()["primary"].toBool() &&
                  recRoots.at(1).toObject()["path"].toString() == rootB &&
                  recRoots.at(1).toObject()["primary"].toBool(),
              "PJROOTS2：记录投影 path=主根（primary 是属性不是列表位置）");

        bool diskOk = false;
        {
            const QJsonArray diskProjects =
                readObj(QDir(stateRoot).filePath(QStringLiteral("projects.json")))["projects"]
                    .toArray();
            int primaryCount = 0;
            QString diskPrimaryPath;
            for (const auto &pv : diskProjects) {
                const QJsonObject p = pv.toObject();
                if (p["id"].toString() != pid) continue;
                const QJsonArray roots = p["roots"].toArray();
                for (const auto &rv : roots) {
                    const QJsonObject r = rv.toObject();
                    if (r["primary"].toBool()) {
                        primaryCount++;
                        diskPrimaryPath = r["path"].toString();
                    }
                }
                diskOk = roots.size() == 2 && primaryCount == 1 && diskPrimaryPath == rootB;
            }
        }
        check(diskOk, "PJROOTS3：projects.json roots 数组恰一 primary（次位）");

        const QJsonObject row =
            QJsonDocument::fromJson(
                call(selfTest, "projectRowJson", pid, {}, 1).toString().toUtf8())
                .object();
        check(row["path"].toString() == rootB && row["roots"].toArray().size() == 2,
              "PJROOTS4：侧栏行携带 roots 且 path=主根（restore 链路同款投影）");

        // 2) 容器 cwd 快照取主根
        call(selfTest, "createContainerWithPage", pid, QStringLiteral("web"), 2);
        const QJsonArray cidsArr =
            QJsonDocument::fromJson(
                call(selfTest, "projectLiveContainerIdsJson", pid, {}, 1).toString().toUtf8())
                .array();
        const QString cid = cidsArr.at(0).toString();
        check(!cid.isEmpty() && call(selfTest, "containerCwd", cid, {}, 1).toString() == rootB,
              "PJROOTS5：新容器 cwd 快照取主根");

        // 3) 去重 + 恰一 primary 收口：重复路径先到先得、多声明取先
        const QJsonObject deduped =
            QJsonDocument::fromJson(call(selfTest, "createProjectRoots", QStringLiteral("去重夹具"),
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
        check(!pid2.isEmpty() && deduped["error"].toString().isEmpty() && dedupRoots.size() == 2 &&
                  dedupRoots.at(0).toObject()["path"].toString() == rootA &&
                  dedupRoots.at(0).toObject()["primary"].toBool() &&
                  !dedupRoots.at(1).toObject()["primary"].toBool() &&
                  deduped["path"].toString() == rootA,
              "PJROOTS6：重复路径先到先得去重、primary 多声明取先");

        // 4) 全部零声明：首根顶上
        const QJsonObject noFlags = QJsonDocument::fromJson(call(selfTest, "createProjectRoots",
                                                                 QStringLiteral("零声明夹具"),
                                                                 rootsJson({
                                                                     QJsonObject{{"path", rootA}},
                                                                     QJsonObject{{"path", rootB}},
                                                                 }),
                                                                 2)
                                                                .toString()
                                                                .toUtf8())
                                        .object();
        const QJsonArray noFlagRoots = noFlags["roots"].toArray();
        check(noFlags["path"].toString() == rootA && noFlagRoots.size() == 2 &&
                  noFlagRoots.at(0).toObject()["primary"].toBool() &&
                  !noFlagRoots.at(1).toObject()["primary"].toBool(),
              "PJROOTS7：primary 零声明首根顶上");

        // 清夹具目录（roots-fixture-* 是空目录，直接删）
        QDir(stateRoot).rmdir(QStringLiteral("roots-fixture-a"));
        QDir(stateRoot).rmdir(QStringLiteral("roots-fixture-b"));
    }
}

}  // namespace SteerSelfTest

#include "selftest_shell.moc"
