#include "host/SheetBroker.h"

#include <qqml.h>

#include <QDebug>
#include <QGuiApplication>
#include <QJSValue>
#include <QJsonDocument>
#include <QMetaObject>
#include <QPointF>
#include <QQmlEngine>
#include <QQuickItem>
#include <QQuickWindow>
#include <QTimer>
#include <QVariantList>
#include <QWindow>
#include <algorithm>
#include <utility>

#include "boundary/qt_ownership.h"
#include "host/SheetClient.h"
#include "host/SheetConfirmation.h"
#include "host/SheetExposure.h"

namespace {

constexpr int kDefaultCallTimeoutMs = 3000;
constexpr int kMaxCallTimeoutMs = 30000;
constexpr int kMaxCallResultBytes = 262144;
constexpr int kMaxBlobs = 8;

QVariant normalized(const QVariant &value) {
    if (value.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue js = value.value<QJSValue>();
        if (js.isNull() || js.isUndefined()) return {};
        return js.toVariant();
    }
    return value;
}

QVariantMap mapOf(const QVariant &value) { return normalized(value).toMap(); }

QQuickItem *findItemByName(QQuickItem *root, const QString &name) {
    if (!root) return nullptr;
    if (root->objectName() == name) return root;
    const auto children = root->childItems();
    for (QQuickItem *child : children) {
        if (QQuickItem *hit = findItemByName(child, name)) return hit;
    }
    return nullptr;
}

QQuickItem *findSheetFrame(QQuickItem *root, const QString &sheetId) {
    if (!root) return nullptr;
    if (root->objectName() == QLatin1String("sheetFrame") &&
        root->property("sheetId").toString() == sheetId)
        return root;
    const auto children = root->childItems();
    for (QQuickItem *child : children) {
        if (QQuickItem *hit = findSheetFrame(child, sheetId)) return hit;
    }
    return nullptr;
}

bool isNumericType(int type) {
    return type == QMetaType::Int || type == QMetaType::UInt || type == QMetaType::LongLong ||
           type == QMetaType::ULongLong || type == QMetaType::Double || type == QMetaType::Float;
}

}  // namespace

QObject *SheetBroker::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<SheetBroker>();
}

SheetBroker::SheetBroker(QObject *parent) : QObject(parent) {
    m_confirmationGate = steer::boundary::qt::createQt<SheetConfirmationGate>(this);
    connect(m_confirmationGate, &SheetConfirmationGate::approved, this,
            [this](const QString &requestId) {
                const auto it = m_pending.find(requestId);
                if (it == m_pending.end() || !it.value().awaitingConfirmation) return;
                it.value().awaitingConfirmation = false;
                const QString targetId = it.value().targetSheetId;
                const QString method = it.value().method;
                const QVariantMap params = it.value().params;
                QTimer::singleShot(0, this, [this, requestId, targetId, method, params]() {
                    if (!m_pending.contains(requestId)) {
                        qWarning() << "SheetBroker: dropping confirmed dispatch for request"
                                   << requestId << "target" << targetId << "method" << method;
                        return;
                    }
                    if (SheetExposure *target = m_exposures.value(targetId))
                        target->dispatchInvoke(requestId, method, params);
                });
            });
    connect(m_confirmationGate, &SheetConfirmationGate::denied, this,
            [this](const QString &requestId, const QString &code, const QString &message) {
                const auto it = m_pending.find(requestId);
                if (it == m_pending.end()) return;
                m_pending.erase(it);
                emit callFinished(requestId, errorObject(code, message));
            });
}

void SheetBroker::registerCanvas(QObject *canvas) {
    if (m_canvas.data() == canvas) return;
    m_canvas = canvas;
}

void SheetBroker::setConfirmationUiReady(bool ready) {
    if (m_confirmationGate) m_confirmationGate->setUiReady(ready);
}

QQuickItem *SheetBroker::registeredCanvas() const {
    return qobject_cast<QQuickItem *>(m_canvas.data());
}

QQuickWindow *SheetBroker::hostWindow() const {
    if (QQuickItem *canvas = registeredCanvas()) return canvas->window();
    QQuickWindow *fallback = nullptr;
    const auto windows = QGuiApplication::topLevelWindows();
    for (QWindow *raw : windows) {
        auto *window = qobject_cast<QQuickWindow *>(raw);
        if (!window) continue;
        if (!fallback) fallback = window;
        if (findItemByName(window->contentItem(), QStringLiteral("canvasView")) != nullptr) {
            qWarning() << "SheetBroker: canvas not registered; falling back to window scan";
            return window;
        }
    }
    if (fallback)
        qWarning() << "SheetBroker: canvas not registered; falling back to first QQuickWindow";
    return fallback;
}

QObject *SheetBroker::singleton(const char *name) const {
    QQmlEngine *engine = qmlEngine(this);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

QObject *SheetBroker::shellStore() const { return singleton("ShellStore"); }

SheetExposure *SheetBroker::exposureFor(const QString &sheetId) {
    if (sheetId.isEmpty()) return nullptr;
    if (SheetExposure *existing = m_exposures.value(sheetId)) return existing;
    auto *exposure = steer::boundary::qt::createQt<SheetExposure>(sheetId, this);
    m_exposures.insert(sheetId, exposure);
    connect(exposure, &SheetExposure::responseReady, this,
            [this, sheetId](const QString &requestId, const QVariantMap &result) {
                onExposureResponse(sheetId, requestId, result);
            });
    return exposure;
}

void SheetBroker::releaseExposure(const QString &sheetId) {
    SheetExposure *exposure = m_exposures.take(sheetId);
    const QStringList pendingIds = m_pending.keys();
    for (const QString &requestId : pendingIds) {
        if (m_pending.value(requestId).targetSheetId != sheetId) continue;
        if (m_pending.value(requestId).awaitingConfirmation && m_confirmationGate)
            m_confirmationGate->forget(requestId);
        m_pending.remove(requestId);
        emit callFinished(requestId, errorObject(QStringLiteral("sheet_not_found"),
                                                 QStringLiteral("target sheet was closed")));
    }
    if (exposure) exposure->deleteLater();
    if (SheetClient *client = m_clients.take(sheetId)) client->deleteLater();
}

SheetClient *SheetBroker::clientFor(const QString &callerSheetId) {
    if (callerSheetId.isEmpty()) return nullptr;
    if (SheetClient *existing = m_clients.value(callerSheetId)) return existing;
    auto *client = steer::boundary::qt::createQt<SheetClient>(this, callerSheetId, this);
    m_clients.insert(callerSheetId, client);
    return client;
}

QObject *SheetBroker::handleFor(const QString &sheetId) const {
    QObject *shell = shellStore();
    if (!shell) return nullptr;
    QVariant ret;
    if (!QMetaObject::invokeMethod(shell, "handleFor", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariant, ret), Q_ARG(QVariant, QVariant(sheetId))))
        return nullptr;
    return normalized(ret).value<QObject *>();
}

QVariantMap SheetBroker::surfaceSpec(const QString &kind) const {
    QObject *registry = singleton("AppRegistry");
    if (!registry) return {};
    QVariantMap spec;
    if (!QMetaObject::invokeMethod(registry, "surfaceSpec", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, spec), Q_ARG(QString, kind)))
        return {};
    return spec;
}

QString SheetBroker::containerForSheet(const QString &sheetId) const {
    QObject *shell = shellStore();
    if (!shell) return {};
    const QVariantMap containers = mapOf(shell->property("sheetContainer"));
    return containers.value(sheetId).toString();
}

QStringList SheetBroker::sheetIdsInContainer(const QString &containerId) const {
    QObject *shell = shellStore();
    QObject *derive = singleton("ShellDeriveLogic");
    if (!shell || !derive) return {};
    const QVariant layouts = normalized(shell->property("layouts"));
    const QString activeContainerId = shell->property("activeContainerId").toString();
    const QVariant activeLayout = normalized(shell->property("layout"));
    QVariantList raw;
    if (!QMetaObject::invokeMethod(derive, "collectSheetsFor", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantList, raw), Q_ARG(QVariant, layouts),
                                   Q_ARG(QString, activeContainerId), Q_ARG(QVariant, activeLayout),
                                   Q_ARG(QVariantList, QVariantList{containerId})))
        return {};
    QStringList ids;
    for (const QVariant &item : raw) ids.append(item.toString());
    return ids;
}

QVariantMap SheetBroker::layoutInfo(const QString &containerId, const QString &sheetId) const {
    QVariantMap info{{QStringLiteral("found"), false}};
    QObject *shell = shellStore();
    QObject *derive = singleton("ShellDeriveLogic");
    if (!shell || !derive) return info;
    const QString activeContainerId = shell->property("activeContainerId").toString();
    const QVariantMap layouts = mapOf(shell->property("layouts"));
    QVariant tree;
    if (containerId == activeContainerId) {
        tree = normalized(shell->property("layout"));
    } else {
        tree = mapOf(layouts.value(containerId)).value(QStringLiteral("root"));
    }
    if (!tree.isValid() || tree.isNull()) tree = QVariantMap{};
    QVariantMap tab;
    if (!QMetaObject::invokeMethod(derive, "locateSheetTab", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, tab), Q_ARG(QVariant, tree),
                                   Q_ARG(QString, sheetId)) ||
        !tab.value(QStringLiteral("found")).toBool())
        return info;

    const QString nid = tab.value(QStringLiteral("nid")).toString();
    const int index = tab.value(QStringLiteral("index")).toInt();
    const QVariantMap activeMap = mapOf(shell->property("activeMap"));
    const int activeIndex = activeMap.contains(nid) ? activeMap.value(nid).toInt() : 0;
    info.insert(QStringLiteral("found"), true);
    info.insert(QStringLiteral("nid"), nid);
    info.insert(QStringLiteral("tabIndex"), index);
    info.insert(QStringLiteral("active"), activeIndex == index);
    info.insert(QStringLiteral("zoomed"), shell->property("zoomedNid").toString() == nid);

    bool visible = false;
    QVariant rect;
    if (containerId == activeContainerId) {
        QQuickItem *canvas = registeredCanvas();
        if (!canvas) {
            QQuickWindow *window = hostWindow();
            if (window)
                canvas = findItemByName(window->contentItem(), QStringLiteral("canvasView"));
        }
        QObject *geometry = singleton("CanvasGeometry");
        if (canvas && geometry) {
            QVariantMap proj;
            if (QMetaObject::invokeMethod(geometry, "projectionFor", Qt::DirectConnection,
                                          Q_RETURN_ARG(QVariantMap, proj), Q_ARG(QObject *, canvas),
                                          Q_ARG(QString, sheetId))) {
                visible = proj.value(QStringLiteral("shown")).toBool();
                if (visible) {
                    const QPointF origin = canvas->mapToScene(QPointF(0, 0));
                    rect = QVariantMap{
                        {QStringLiteral("x"),
                         origin.x() + proj.value(QStringLiteral("x")).toDouble()},
                        {QStringLiteral("y"),
                         origin.y() + proj.value(QStringLiteral("y")).toDouble()},
                        {QStringLiteral("w"), proj.value(QStringLiteral("w")).toDouble()},
                        {QStringLiteral("h"), proj.value(QStringLiteral("h")).toDouble()},
                        {QStringLiteral("space"), QStringLiteral("window")},
                    };
                }
            }
        }
    }
    info.insert(QStringLiteral("visible"), visible);
    info.insert(QStringLiteral("rect"), rect);
    return info;
}

QVariantMap SheetBroker::genericStatusOf(const QString &sheetId) const {
    QObject *handle = handleFor(sheetId);
    const auto flag = [handle](const char *name) {
        return handle ? handle->property(name).toBool() : false;
    };
    return QVariantMap{
        {QStringLiteral("busy"), flag("busy")},
        {QStringLiteral("waiting"), flag("waiting")},
        {QStringLiteral("unread"), flag("unread")},
        {QStringLiteral("failed"), flag("failed")},
        {QStringLiteral("lastActiveAt"),
         handle ? handle->property("lastActiveAt").toDouble() : 0.0},
    };
}

QVariantMap SheetBroker::apiSummary(const SheetExposure *exposure) const {
    if (!exposure) return {};
    const QVariantMap api = exposure->declaration().value(QStringLiteral("api")).toMap();
    if (api.isEmpty()) return {};
    return QVariantMap{
        {QStringLiteral("name"), api.value(QStringLiteral("name"))},
        {QStringLiteral("version"), api.value(QStringLiteral("version"))},
        {QStringLiteral("revision"), exposure->apiRevision()},
        {QStringLiteral("methodCount"), api.value(QStringLiteral("methods")).toList().size()},
    };
}

QVariantMap SheetBroker::buildSheetRow(const QString &containerId, const QString &sheetId,
                                       int index) const {
    QObject *handle = handleFor(sheetId);
    const QString kind =
        handle ? handle->property("kind").toString() : sheetId.section(QLatin1Char(':'), 0, 0);
    const QVariantMap spec = surfaceSpec(kind);
    const QVariantMap layout = layoutInfo(containerId, sheetId);
    SheetExposure *exposure = m_exposures.value(sheetId);

    QVariantMap row;
    row.insert(QStringLiteral("index"), index);
    row.insert(QStringLiteral("sheetId"), sheetId);
    row.insert(QStringLiteral("kind"), kind);
    row.insert(QStringLiteral("title"), handle ? handle->property("title").toString() : QString());
    row.insert(QStringLiteral("hosting"), spec.value(QStringLiteral("hosting")).toString());
    row.insert(QStringLiteral("appId"), spec.value(QStringLiteral("appId")).toString());
    row.insert(QStringLiteral("layout"),
               QVariantMap{
                   {QStringLiteral("nid"), layout.value(QStringLiteral("nid"))},
                   {QStringLiteral("tabIndex"), layout.value(QStringLiteral("tabIndex"))},
                   {QStringLiteral("active"), layout.value(QStringLiteral("active"))},
                   {QStringLiteral("zoomed"), layout.value(QStringLiteral("zoomed"))},
               });
    row.insert(QStringLiteral("visible"), layout.value(QStringLiteral("visible")).toBool());
    row.insert(QStringLiteral("rect"), layout.value(QStringLiteral("rect")));
    row.insert(QStringLiteral("available"), exposure ? exposure->available() : false);
    row.insert(QStringLiteral("genericStatus"), genericStatusOf(sheetId));

    const QVariantMap status = exposure ? exposure->status() : QVariantMap{};
    row.insert(
        QStringLiteral("status"),
        status.isEmpty()
            ? QVariantMap{}
            : QVariantMap{{QStringLiteral("revision"), status.value(QStringLiteral("revision"))},
                          {QStringLiteral("summary"), status.value(QStringLiteral("summary"))}});
    const QVariantMap api = apiSummary(exposure);
    row.insert(QStringLiteral("api"), api.isEmpty() ? QVariant() : QVariant(api));
    return row;
}

QVariantMap SheetBroker::fullSheetDescriptor(const QString &containerId, const QString &sheetId,
                                             int index) const {
    QVariantMap row = buildSheetRow(containerId, sheetId, index);
    SheetExposure *exposure = m_exposures.value(sheetId);
    if (!exposure) return row;
    row.insert(QStringLiteral("status"), exposure->status());
    const QVariantMap api = exposure->declaration().value(QStringLiteral("api")).toMap();
    if (!api.isEmpty()) {
        QVariantList methods;
        const QVariantList rawMethods = api.value(QStringLiteral("methods")).toList();
        for (const QVariant &item : rawMethods) {
            const QVariantMap method = item.toMap();
            methods.append(QVariantMap{
                {QStringLiteral("name"), method.value(QStringLiteral("name"))},
                {QStringLiteral("summary"), method.value(QStringLiteral("summary"))},
                {QStringLiteral("sideEffect"), method.value(QStringLiteral("sideEffect"))},
                {QStringLiteral("risk"), method.value(QStringLiteral("risk"))},
            });
        }
        row.insert(QStringLiteral("api"),
                   QVariantMap{
                       {QStringLiteral("name"), api.value(QStringLiteral("name"))},
                       {QStringLiteral("version"), api.value(QStringLiteral("version"))},
                       {QStringLiteral("revision"), exposure->apiRevision()},
                       {QStringLiteral("summary"), api.value(QStringLiteral("summary"))},
                       {QStringLiteral("methods"), methods},
                   });
    }
    return row;
}

QVariantMap SheetBroker::errorObject(const QString &code, const QString &message) const {
    return QVariantMap{
        {QStringLiteral("ok"), false},
        {QStringLiteral("error"),
         QVariantMap{{QStringLiteral("code"), code}, {QStringLiteral("message"), message}}},
    };
}

QString SheetBroker::resolveTargetSheet(const QString &callerSheetId, const QVariant &target,
                                        QVariantMap *error) const {
    const QString containerId = containerForSheet(callerSheetId);
    if (containerId.isEmpty()) {
        if (error) {
            *error = errorObject(QStringLiteral("sheet_not_found"),
                                 QStringLiteral("caller sheet not found"));
        }
        return {};
    }
    const QStringList ids = sheetIdsInContainer(containerId);
    QString targetId;
    if (isNumericType(target.metaType().id())) {
        const int index = target.toInt();
        if (index < 0 || index >= ids.size()) {
            if (error) {
                *error = errorObject(QStringLiteral("sheet_not_found"),
                                     QStringLiteral("sheet index out of range"));
            }
            return {};
        }
        targetId = ids.at(index);
    } else if (target.metaType().id() == QMetaType::QString) {
        targetId = target.toString();
    } else {
        if (error) {
            *error = errorObject(QStringLiteral("sheet_not_found"),
                                 QStringLiteral("invalid sheet target"));
        }
        return {};
    }
    if (!ids.contains(targetId)) {
        if (error) {
            *error = errorObject(QStringLiteral("sheet_not_found"),
                                 QStringLiteral("sheet not in caller container"));
        }
        return {};
    }
    return targetId;
}

QString SheetBroker::resolveTargetSheetId(const QString &callerSheetId,
                                          const QString &targetSheetId, QVariantMap *error) const {
    const QString containerId = containerForSheet(callerSheetId);
    if (containerId.isEmpty()) {
        if (error) {
            *error = errorObject(QStringLiteral("sheet_not_found"),
                                 QStringLiteral("caller sheet not found"));
        }
        return {};
    }
    if (!sheetIdsInContainer(containerId).contains(targetSheetId)) {
        if (error) {
            *error = errorObject(QStringLiteral("sheet_not_found"),
                                 QStringLiteral("target sheet not in caller container"));
        }
        return {};
    }
    return targetSheetId;
}

QVariantMap SheetBroker::listSheets(const QString &callerSheetId) const {
    const QString containerId = containerForSheet(callerSheetId);
    if (containerId.isEmpty())
        return errorObject(QStringLiteral("sheet_not_found"),
                           QStringLiteral("caller sheet not found"));
    const QStringList ids = sheetIdsInContainer(containerId);
    QVariantList rows;
    for (qsizetype i = 0; i < ids.size(); ++i)
        rows.append(buildSheetRow(containerId, ids.at(i), static_cast<int>(i)));
    return QVariantMap{
        {QStringLiteral("ok"), true},
        {QStringLiteral("containerId"), containerId},
        {QStringLiteral("sheets"), rows},
    };
}

QVariantMap SheetBroker::getSheet(const QString &callerSheetId, const QVariant &target) const {
    QVariantMap error;
    const QString targetId = resolveTargetSheet(callerSheetId, target, &error);
    if (targetId.isEmpty()) return error;
    const QString containerId = containerForSheet(callerSheetId);
    const QStringList ids = sheetIdsInContainer(containerId);
    const int index = static_cast<int>(ids.indexOf(targetId));
    return QVariantMap{
        {QStringLiteral("ok"), true},
        {QStringLiteral("sheet"), fullSheetDescriptor(containerId, targetId, index)},
    };
}

QVariantMap SheetBroker::describeSheet(const QString &callerSheetId,
                                       const QString &targetSheetId) const {
    QVariantMap error;
    const QString targetId = resolveTargetSheetId(callerSheetId, targetSheetId, &error);
    if (targetId.isEmpty()) return error;
    SheetExposure *exposure = m_exposures.value(targetId);
    if (!exposure)
        return errorObject(QStringLiteral("unsupported"),
                           QStringLiteral("sheet has no exposed API"));
    const QVariantMap api = exposure->declaration().value(QStringLiteral("api")).toMap();
    if (api.isEmpty())
        return errorObject(QStringLiteral("unsupported"),
                           QStringLiteral("sheet has no exposed API"));
    return QVariantMap{
        {QStringLiteral("ok"), true},
        {QStringLiteral("sheetId"), targetId},
        {QStringLiteral("apiRevision"), exposure->apiRevision()},
        {QStringLiteral("api"), api},
    };
}

QVariantMap SheetBroker::describeMethod(const QString &callerSheetId, const QString &targetSheetId,
                                        const QString &method) const {
    QVariantMap error;
    const QString targetId = resolveTargetSheetId(callerSheetId, targetSheetId, &error);
    if (targetId.isEmpty()) return error;
    SheetExposure *exposure = m_exposures.value(targetId);
    if (!exposure)
        return errorObject(QStringLiteral("unsupported"),
                           QStringLiteral("sheet has no exposed API"));
    const QVariantMap methodDecl = exposure->methodDeclaration(method);
    if (methodDecl.isEmpty())
        return errorObject(QStringLiteral("method_not_found"),
                           QStringLiteral("method is not exposed by target sheet"));
    const QVariantMap api = exposure->declaration().value(QStringLiteral("api")).toMap();
    return QVariantMap{
        {QStringLiteral("ok"), true},
        {QStringLiteral("sheetId"), targetId},
        {QStringLiteral("apiRevision"), exposure->apiRevision()},
        {QStringLiteral("method"), methodDecl},
        {QStringLiteral("guide"), api.value(QStringLiteral("guide"))},
    };
}

void SheetBroker::failLater(const QString &requestId, const QString &code, const QString &message) {
    const QVariantMap result = errorObject(code, message);
    QTimer::singleShot(0, this,
                       [this, requestId, result]() { emit callFinished(requestId, result); });
}

QString SheetBroker::callSheet(const QString &callerSheetId, const QString &targetSheetId,
                               const QString &method, const QVariantMap &params) {
    return callSheetWithTimeout(callerSheetId, targetSheetId, method, params,
                                kDefaultCallTimeoutMs);
}

QString SheetBroker::callSheetWithTimeout(const QString &callerSheetId,
                                          const QString &targetSheetId, const QString &method,
                                          const QVariantMap &params, int timeoutMs) {
    const QString requestId = QStringLiteral("sheet-call-%1").arg(++m_requestSeq);
    QVariantMap error;
    const QString targetId = resolveTargetSheetId(callerSheetId, targetSheetId, &error);
    if (targetId.isEmpty()) {
        const QVariantMap info = error.value(QStringLiteral("error")).toMap();
        failLater(requestId, info.value(QStringLiteral("code")).toString(),
                  info.value(QStringLiteral("message")).toString());
        return requestId;
    }
    SheetExposure *exposure = m_exposures.value(targetId);
    if (!exposure) {
        failLater(requestId, QStringLiteral("unsupported"),
                  QStringLiteral("sheet has no exposed API"));
        return requestId;
    }
    if (!exposure->available()) {
        failLater(requestId, QStringLiteral("sheet_unavailable"),
                  QStringLiteral("sheet body is not available"));
        return requestId;
    }
    const QVariantMap methodDecl = exposure->methodDeclaration(method);
    if (methodDecl.isEmpty()) {
        failLater(requestId, QStringLiteral("method_not_found"),
                  QStringLiteral("method is not exposed by target sheet"));
        return requestId;
    }
    const QString risk = methodDecl.value(QStringLiteral("risk")).toString();
    const bool dangerous = risk == QLatin1String("dangerous");
    const int effectiveTimeout =
        timeoutMs <= 0 ? kDefaultCallTimeoutMs : std::min(timeoutMs, kMaxCallTimeoutMs);
    if (dangerous) {
        const QString confirmKey =
            callerSheetId + QLatin1Char('|') + targetId + QLatin1Char('|') + method;
        const SheetConfirmationGate::RequestResult gateResult =
            m_confirmationGate->request(requestId, confirmKey, effectiveTimeout);
        if (!gateResult.pending) {
            failLater(requestId, gateResult.code, gateResult.message);
            return requestId;
        }
    }

    PendingCall pending;
    pending.callerSheetId = callerSheetId;
    pending.targetSheetId = targetId;
    pending.method = method;
    pending.apiRevision = exposure->apiRevision();
    const QString sideEffect = methodDecl.value(QStringLiteral("sideEffect")).toString();
    pending.sideEffecting = sideEffect != QLatin1String("none");
    pending.awaitingConfirmation = dangerous;
    pending.params = params;
    m_pending.insert(requestId, pending);

    QTimer::singleShot(effectiveTimeout, this, [this, requestId]() {
        const auto it = m_pending.find(requestId);
        if (it == m_pending.end()) return;
        const PendingCall timedOut = std::move(it.value());
        m_pending.erase(it);
        QVariantMap result;
        if (timedOut.awaitingConfirmation) {
            if (m_confirmationGate) m_confirmationGate->forget(requestId);
            // 确认期间超时按拒绝处理（未派发，无副作用）。
            result = errorObject(QStringLiteral("denied_by_user"),
                                 QStringLiteral("confirmation timed out; denied by default"));
        } else {
            result = errorObject(QStringLiteral("timeout"), QStringLiteral("sheet call timed out"));
            if (timedOut.sideEffecting) {
                QVariantMap errorInfo = result.value(QStringLiteral("error")).toMap();
                errorInfo.insert(QStringLiteral("sideEffect"), QStringLiteral("uncertain"));
                result.insert(QStringLiteral("error"), errorInfo);
            }
        }
        emit callFinished(requestId, result);
    });
    if (dangerous) {
        // 挂起等待宿主确认；gate 的 approved/denied 信号驱动后续（批准派发/拒绝拒绝）。
        QTimer::singleShot(0, this, [this, requestId, callerSheetId, targetId, method, params]() {
            if (!m_pending.contains(requestId) || !m_pending.value(requestId).awaitingConfirmation)
                return;
            emit confirmationRequested(requestId, callerSheetId, targetId, method, params);
        });
        return requestId;
    }
    // 异步派发：callSheet 必须先把 requestId 返回给调用方，再允许 provider
    // 的同步应答触发 callFinished（否则调用方还没拿到 requestId 就丢结果）。
    // 若 pending 已被超时/释放提前移除，派发必须可观测丢弃（不能静默）。
    QTimer::singleShot(0, this, [this, requestId, targetId, method, params]() {
        if (!m_pending.contains(requestId)) {
            qWarning() << "SheetBroker: dropping async dispatch for request" << requestId
                       << "target" << targetId << "method" << method;
            return;
        }
        if (SheetExposure *target = m_exposures.value(targetId))
            target->dispatchInvoke(requestId, method, params);
    });
    return requestId;
}

void SheetBroker::onExposureResponse(const QString &sheetId, const QString &requestId,
                                     const QVariantMap &response) {
    const auto it = m_pending.find(requestId);
    if (it == m_pending.end()) return;
    if (it.value().targetSheetId != sheetId) {
        qWarning() << "SheetBroker: forged response from" << sheetId << "for request" << requestId
                   << "targeted at" << it.value().targetSheetId << "ignored";
        return;
    }
    const PendingCall pending = std::move(it.value());
    m_pending.erase(it);

    QVariantMap result = response;
    if (!result.contains(QStringLiteral("ok"))) {
        result = errorObject(QStringLiteral("execution_error"),
                             QStringLiteral("provider returned an invalid response"));
    } else if (result.value(QStringLiteral("ok")).toBool()) {
        if (!result.contains(QStringLiteral("apiRevision")))
            result.insert(QStringLiteral("apiRevision"), pending.apiRevision);
    } else if (!result.value(QStringLiteral("error")).toMap().contains(QStringLiteral("code"))) {
        result =
            errorObject(QStringLiteral("execution_error"), QStringLiteral("provider call failed"));
    }
    if (QJsonDocument::fromVariant(result).toJson(QJsonDocument::Compact).size() >
        kMaxCallResultBytes) {
        result = errorObject(QStringLiteral("too_large"),
                             QStringLiteral("provider result exceeds size limit"));
    }
    emit callFinished(requestId, result);
}

void SheetBroker::resolveConfirmation(const QString &requestId, bool approved) {
    if (m_confirmationGate) m_confirmationGate->resolve(requestId, approved);
}

QString SheetBroker::storeBlob(const QImage &image, const QString &ownerSheetId) {
    const QString blobId = QStringLiteral("blob-%1").arg(++m_blobSeq);
    m_blobs.insert(blobId, BlobEntry{image, ownerSheetId});
    m_blobOrder.append(blobId);
    while (m_blobOrder.size() > kMaxBlobs) {
        const QString oldest = m_blobOrder.takeFirst();
        m_blobs.remove(oldest);
    }
    return blobId;
}

QVariantMap SheetBroker::screenshotSheet(const QString &callerSheetId,
                                         const QString &targetSheetId) {
    QVariantMap error;
    const QString targetId = resolveTargetSheetId(callerSheetId, targetSheetId, &error);
    if (targetId.isEmpty()) return error;
    QQuickWindow *window = hostWindow();
    if (!window)
        return errorObject(QStringLiteral("sheet_unavailable"),
                           QStringLiteral("host window is not available"));
    QQuickItem *frame = findSheetFrame(window->contentItem(), targetId);
    if (!frame || !frame->isVisible() || !frame->property("sheetShown").toBool() ||
        frame->width() <= 0 || frame->height() <= 0) {
        return errorObject(QStringLiteral("sheet_unavailable"),
                           QStringLiteral("sheet is not visible"));
    }
    const QImage windowImage = window->grabWindow();
    if (windowImage.isNull())
        return errorObject(QStringLiteral("execution_error"),
                           QStringLiteral("window capture failed"));

    QQuickItem *content = window->contentItem();
    const qreal contentWidth = content ? content->width() : window->width();
    const qreal contentHeight = content ? content->height() : window->height();
    const qreal sx = contentWidth > 0 ? windowImage.width() / contentWidth : 1.0;
    const qreal sy = contentHeight > 0 ? windowImage.height() / contentHeight : 1.0;
    const QPointF pos = frame->mapToScene(QPointF(0, 0));
    const QRect crop = QRectF(pos.x() * sx, pos.y() * sy, frame->width() * sx, frame->height() * sy)
                           .toAlignedRect()
                           .intersected(windowImage.rect());
    if (crop.isEmpty())
        return errorObject(QStringLiteral("execution_error"),
                           QStringLiteral("sheet capture region is empty"));
    const QImage shot = windowImage.copy(crop);
    const QString blobId = storeBlob(shot, callerSheetId);
    const QVariantList contentBlocks{
        QVariantMap{
            {QStringLiteral("type"), QStringLiteral("image")},
            {QStringLiteral("blobId"), blobId},
            {QStringLiteral("mimeType"), QStringLiteral("image/png")},
            {QStringLiteral("width"), shot.width()},
            {QStringLiteral("height"), shot.height()},
        },
    };
    return QVariantMap{
        {QStringLiteral("ok"), true},
        {QStringLiteral("content"), contentBlocks},
    };
}

QVariantMap SheetBroker::blobInfo(const QString &callerSheetId, const QString &blobId) const {
    const auto it = m_blobs.find(blobId);
    if (it == m_blobs.end() || it.value().ownerSheetId != callerSheetId)
        return errorObject(QStringLiteral("blob_not_found"), QStringLiteral("blob not found"));
    return QVariantMap{
        {QStringLiteral("ok"), true},
        {QStringLiteral("blobId"), blobId},
        {QStringLiteral("mimeType"), QStringLiteral("image/png")},
        {QStringLiteral("width"), it.value().image.width()},
        {QStringLiteral("height"), it.value().image.height()},
    };
}
