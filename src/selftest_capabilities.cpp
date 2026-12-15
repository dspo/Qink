// 自检 CAP 组合：capabilities「声明 == 接线」（docs/subapp-framework.md §8.2/§11.2，
// PR2 任务 B2）。manifest 的 shell.* 声明是审计面，接线事实是 body 的 WebChannel
// registeredObjects——逐 web-app surface 核对两侧一致：声明 shell.* 的应用（pi）
// body channel 必含 shell 且落点是 ShellBridge 实例；未声明的（codespace）必不含。
// 漂移即红。夹具经产品路径建 body（session/subsession/codespace），offscreen 跑。
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

// 引擎单例取法（selftest_settings.cpp 同款纪律：向引擎要同一实例，不 new 第二份）
QObject *engineSingleton(QQuickItem *anchor, const char *name)
{
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine)
        return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0)
        return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

// body objectName（SheetHost 分派表的落点组件）。新 web-app kind 须在此与下方
// 夹具分支同步登记，否则本组红——名册漂移守卫的一部分。hosting "web-app" 一律
// 通用 WebAppSheet（session/subsession/codespace 同一个 objectName）
QString bodyNameForKind(const QString &kind)
{
    if (kind == QLatin1String("session") || kind == QLatin1String("subsession")
        || kind == QLatin1String("codespace"))
        return QStringLiteral("webAppSheet");
    return QString();
}

// 常驻 body 层第一个 session sheet id（subsession 夹具的 captain 归属校验要用）
QString firstSessionSheet(QQuickItem *selfTest)
{
    const QJsonArray ids = QJsonDocument::fromJson(
        call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
    for (const QJsonValue &v : ids) {
        const QString id = v.toString();
        if (id.startsWith(QLatin1String("session:")))
            return id;
    }
    return QString();
}

} // namespace

int runCapabilities(QQuickWindow *window, QQuickItem *selfTest)
{
    QObject *registry = engineSingleton(selfTest, "AppRegistry");
    check(registry != nullptr, "CAP：AppRegistry 单例就位");
    if (!registry) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    // ---- 声明面：manifest 全部 web-app surface 及其 shell.* 声明 ----
    QVariantList apps;
    QMetaObject::invokeMethod(registry, "apps", Q_RETURN_ARG(QVariantList, apps));
    struct Surface
    {
        QString appId;
        QString kind;
        bool shellDecl;
    };
    QList<Surface> surfaces;
    for (const QVariant &a : apps) {
        const QVariantMap app = a.toMap();
        bool shellDecl = false;
        for (const QVariant &c : app.value(QStringLiteral("capabilities")).toList()) {
            if (c.toString().startsWith(QLatin1String("shell.")))
                shellDecl = true;
        }
        for (const QVariant &s : app.value(QStringLiteral("surfaces")).toList()) {
            const QVariantMap surf = s.toMap();
            if (surf.value(QStringLiteral("hosting")).toString() == QLatin1String("web-app")) {
                surfaces.append({app.value(QStringLiteral("id")).toString(),
                                 surf.value(QStringLiteral("kind")).toString(), shellDecl});
            }
        }
    }
    check(surfaces.size() >= 3,
          "CAP：manifest web-app surface 枚举就位（session/subsession/codespace）");

    QTemporaryDir tmp;
    check(tmp.isValid(), "CAP 夹具：临时目录铸好");

    auto *process = qobject_cast<steer::plugin::SidecarProcess *>(
        call(selfTest, "piLink").value<QObject *>());

    // ---- 接线面：逐 surface 经产品路径建 body，探针读 channel 注册面 ----
    for (const Surface &surf : surfaces) {
        const QString label = surf.appId + QLatin1Char('/') + surf.kind;
        const QString bodyName = bodyNameForKind(surf.kind);
        check(!bodyName.isEmpty(),
              QStringLiteral("CAP：%1 body 组件名已登记（新 web-app kind 须同步夹具）").arg(label));
        if (bodyName.isEmpty())
            continue;

        // 夹具：session 直建；codespace 带临时 root；subsession 需 captain 归属
        //（openSubsessionSheet 只认已有会话页签的 captain，不查 run 名册）
        QString sheetId;
        if (surf.kind == QLatin1String("session")) {
            call(selfTest, "setupSession");
            sheetId = firstSessionSheet(selfTest);
        } else if (surf.kind == QLatin1String("codespace")) {
            sheetId = call(selfTest, "setupCodespace", tmp.path(), {}, 1).toString();
        } else if (surf.kind == QLatin1String("subsession")) {
            QString captainSheet = firstSessionSheet(selfTest);
            if (captainSheet.isEmpty()) {
                call(selfTest, "setupSession");
                captainSheet = firstSessionSheet(selfTest);
            }
            if (!captainSheet.isEmpty()) {
                const QString captainId = captainSheet.mid(QStringLiteral("session:").size());
                sheetId = call3(selfTest, "openSubsessionSheet", captainId,
                                QStringLiteral("cap-run"), QStringLiteral("CAP 镜像")).toString();
            }
        }
        check(!sheetId.isEmpty(), QStringLiteral("CAP：%1 夹具 sheet 已开").arg(label));
        if (sheetId.isEmpty())
            continue;

        // 探针轮询 body 就位（SheetHost 常驻层 Loader 异步创建）
        QString idsJson;
        const bool ready = waitUntil([&] {
            idsJson = call(selfTest, "sheetChannelIdsJson",
                           QVariant::fromValue<QObject *>(window->contentItem()),
                           sheetId, 2).toString();
            return !idsJson.isEmpty();
        }, 10000);
        check(ready, QStringLiteral("CAP：%1 body 就位（channel 探针可读）").arg(label));
        QStringList ids;
        const QJsonArray arr = QJsonDocument::fromJson(idsJson.toUtf8()).array();
        for (const QJsonValue &v : arr)
            ids << v.toString();

        // 声明==接线：shell.* 声明 ⇔ channel 登记 shell（双向，漂移即红）
        if (surf.shellDecl) {
            check(ids.contains(QLatin1String("shell")),
                  QStringLiteral("CAP：%1 声明 shell.* → channel 必登记 shell（实际 [%2]）")
                      .arg(label, ids.join(QLatin1Char(','))));
            // 名实相符：shell 落点必须是 ShellBridge 实例（不是别的对象冒名）
            QQuickItem *body = findSheetBody(window, bodyName, sheetId);
            bool shellBridgeFound = false;
            if (body) {
                for (QObject *o : body->findChildren<QObject *>()) {
                    if (qstrcmp(o->metaObject()->className(), "ShellBridge") == 0)
                        shellBridgeFound = true;
                }
            }
            check(shellBridgeFound,
                  QStringLiteral("CAP：%1 shell 注册对象是 ShellBridge 实例").arg(label));
        } else {
            check(!ids.contains(QLatin1String("shell")),
                  QStringLiteral("CAP：%1 未声明 shell.* → channel 不得登记 shell（实际 [%2]）")
                      .arg(label, ids.join(QLatin1Char(','))));
        }
    }

    // 收尾：停后端（session/subsession 夹具拉起过桩），清隔离状态根
    stopBackendAndWait(process, "CAP 收尾：后端已退出");
    QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

} // namespace SteerSelfTest