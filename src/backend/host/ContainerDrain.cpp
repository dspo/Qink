#include "ContainerDrain.h"

#include <qqml.h>

#include <QDateTime>
#include <QJSEngine>
#include <QQmlEngine>

namespace {

constexpr int kDeclareWindowMs = 2000;
constexpr int kGlobalCapMs = 30000;
constexpr int kQuitGraceMs = 3000;
constexpr int kPulseIntervalMs = 100;

}  // namespace

ContainerDrain::ContainerDrain(QObject *parent) : QObject(parent) {
    m_pulse.setInterval(kPulseIntervalMs);
    m_pulse.setSingleShot(false);
    connect(&m_pulse, &QTimer::timeout, this, &ContainerDrain::tick);
}

QString ContainerDrain::phase() const { return m_phase; }

QString ContainerDrain::reason() const { return m_reason; }

void ContainerDrain::setReason(const QString &reason) {
    if (m_reason == reason) return;
    m_reason = reason;
    emit reasonChanged();
}

QVariantList ContainerDrain::dialogReasons() const { return m_dialogReasons; }

QString ContainerDrain::dialogTitle() const { return m_dialogTitle; }

void ContainerDrain::setDialogTitle(const QString &title) {
    if (m_dialogTitle == title) return;
    m_dialogTitle = title;
    emit dialogTitleChanged();
}

bool ContainerDrain::autoAdjudicate() const { return m_autoAdjudicate; }

void ContainerDrain::setAutoAdjudicate(bool value) {
    if (m_autoAdjudicate == value) return;
    m_autoAdjudicate = value;
    emit autoAdjudicateChanged();
}

int ContainerDrain::declareWindowMs() const { return kDeclareWindowMs; }

int ContainerDrain::globalCapMs() const { return kGlobalCapMs; }

void ContainerDrain::setPhase(const QString &phase) {
    if (m_phase == phase) return;
    m_phase = phase;
    emit phaseChanged();
}

QObject *ContainerDrain::engineSingleton(const char *name) const {
    QQmlEngine *engine = qmlEngine(this);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

QObject *ContainerDrain::shellStore() const { return engineSingleton("ShellStore"); }

QObject *ContainerDrain::appRegistry() const { return engineSingleton("AppRegistry"); }

QVariantMap ContainerDrain::surfaceSpec(const QString &kind) const {
    QObject *registry = appRegistry();
    if (!registry) return {};
    QVariantMap spec;
    if (!QMetaObject::invokeMethod(registry, "surfaceSpec", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, spec), Q_ARG(QString, kind)))
        return {};
    return spec;
}

QString ContainerDrain::objectId(const QVariant &value) { return value.toString(); }

QObject *ContainerDrain::callShellObject(const QString &method, const QString &id) const {
    QObject *shell = shellStore();
    if (!shell) return nullptr;
    QVariant result;
    if (!QMetaObject::invokeMethod(shell, method.toUtf8().constData(), Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariant, result), Q_ARG(QVariant, id)))
        return nullptr;
    if (result.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue value = result.value<QJSValue>();
        return value.isObject() ? value.toQObject() : nullptr;
    }
    return result.value<QObject *>();
}

bool ContainerDrain::start(const QVariant &ids, const QString &reason, const QString &dialogTitle,
                           const QJSValue &finalizeCb, bool autoAdjudicate) {
    if (m_phase != QLatin1String("idle")) return false;
    setReason(reason);
    setDialogTitle(dialogTitle);
    m_finalizeCb = finalizeCb;
    setAutoAdjudicate(autoAdjudicate);

    QVariantList idList;
    if (ids.metaType().id() == qMetaTypeId<QJSValue>())
        idList = ids.value<QJSValue>().toVariant().toList();
    else
        idList = ids.toList();

    QHash<QString, Sheet> nextSheets;
    QList<QString> nextOrder;
    QList<QString> graceful;
    nextOrder.reserve(idList.size());
    for (const QVariant &entry : idList) {
        const QString id = objectId(entry);
        nextOrder.append(id);
        const QString kind = [&] {
            QObject *handle = callShellObject(QStringLiteral("handleFor"), id);
            return handle ? handle->property("kind").toString() : QString();
        }();
        const QVariantMap spec = surfaceSpec(kind);
        Sheet sheet;
        if (spec.value(QStringLiteral("termination")).toString() != QLatin1String("graceful")) {
            sheet.state = QStringLiteral("settled");
            nextSheets.insert(id, sheet);
            continue;
        }
        QObject *lc = callShellObject(QStringLiteral("lifecycleFor"), id);
        if (!lc) {
            sheet.state = QStringLiteral("settled");
            nextSheets.insert(id, sheet);
            continue;
        }
        sheet.state = QStringLiteral("declaring");
        sheet.lc = lc;
        sheet.graceMs = reason == QLatin1String("quit")
                            ? kQuitGraceMs
                            : spec.value(QStringLiteral("graceMs")).toInt();
        connectLifecycle(id, lc, sheet);
        nextSheets.insert(id, sheet);
        graceful.append(id);
    }
    m_sheets = nextSheets;
    m_order = nextOrder;

    if (graceful.isEmpty()) {
        finalize();
        return true;
    }
    setPhase(QStringLiteral("declare"));
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    m_declareDeadline = now + kDeclareWindowMs;
    m_globalDeadline = now + kGlobalCapMs;
    m_pulse.start();
    for (const QString &id : graceful) {
        auto it = m_sheets.find(id);
        if (it == m_sheets.end() || !it->lc) continue;
        invokeSignal(it->lc, "requested", reason);
    }
    return true;
}

void ContainerDrain::connectLifecycle(const QString &id, QObject *lc, Sheet &sheet) {
    m_lcToId.insert(lc, id);
    sheet.connections.append(connect(lc, SIGNAL(ready()), this, SLOT(onLifecycleReady())));
    sheet.connections.append(connect(lc, SIGNAL(needsTime()), this, SLOT(onLifecycleNeedsTime())));
    sheet.connections.append(
        connect(lc, SIGNAL(askUser(QString)), this, SLOT(onLifecycleAskUser(QString))));
    sheet.connections.append(connect(lc, SIGNAL(done()), this, SLOT(onLifecycleDone())));
}

void ContainerDrain::invokeSignal(QObject *object, const char *signal, const QVariant &arg) {
    if (!object) return;
    if (!arg.isValid()) {
        QMetaObject::invokeMethod(object, signal, Qt::DirectConnection);
        return;
    }
    if (arg.metaType().id() == QMetaType::QString)
        QMetaObject::invokeMethod(object, signal, Qt::DirectConnection,
                                  Q_ARG(QString, arg.toString()));
    else
        QMetaObject::invokeMethod(object, signal, Qt::DirectConnection, Q_ARG(int, arg.toInt()));
}

void ContainerDrain::invokeForceHook(QObject *lc) const {
    if (!lc) return;
    const QVariant hook = lc->property("forceHook");
    if (!hook.isValid() || hook.isNull()) return;
    if (hook.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue fn = hook.value<QJSValue>();
        if (fn.isCallable()) fn.call();
        return;
    }
    QJSValue fn = hook.value<QJSValue>();
    if (fn.isCallable()) fn.call();
}

void ContainerDrain::onLifecycleReady() {
    if (auto *lc = sender()) {
        const QString id = m_lcToId.value(lc);
        if (!id.isEmpty()) declareReady(id);
    }
}

void ContainerDrain::onLifecycleNeedsTime() {
    if (auto *lc = sender()) {
        const QString id = m_lcToId.value(lc);
        if (!id.isEmpty()) declareNeedsTime(id);
    }
}

void ContainerDrain::onLifecycleAskUser(const QString &reason) {
    if (auto *lc = sender()) {
        const QString id = m_lcToId.value(lc);
        if (!id.isEmpty()) declareAskUser(id, reason);
    }
}

void ContainerDrain::onLifecycleDone() {
    if (auto *lc = sender()) {
        const QString id = m_lcToId.value(lc);
        if (!id.isEmpty()) sheetDone(id);
    }
}

void ContainerDrain::declareReady(const QString &id) {
    auto it = m_sheets.find(id);
    if (it == m_sheets.end()) return;
    it->state = QStringLiteral("settled");
    checkDeclareComplete();
}

void ContainerDrain::declareNeedsTime(const QString &id) {
    auto it = m_sheets.find(id);
    if (it == m_sheets.end()) return;
    it->state = QStringLiteral("needsTime");
    checkDeclareComplete();
}

void ContainerDrain::declareAskUser(const QString &id, const QString &reason) {
    auto it = m_sheets.find(id);
    if (it == m_sheets.end()) return;
    it->state = QStringLiteral("askUser");
    it->reason = reason;
    checkDeclareComplete();
}

void ContainerDrain::checkDeclareComplete() {
    if (m_phase != QLatin1String("declare")) return;
    for (const QString &id : m_order) {
        const auto it = m_sheets.constFind(id);
        if (it != m_sheets.constEnd() && it->state == QLatin1String("declaring")) return;
    }
    adjudicate();
}

void ContainerDrain::adjudicate() {
    QVariantList reasons;
    for (const QString &id : m_order) {
        const auto it = m_sheets.constFind(id);
        if (it != m_sheets.constEnd() && it->state == QLatin1String("askUser"))
            reasons.append(it->reason);
    }
    if (reasons.isEmpty() || m_autoAdjudicate) {
        proceedAll();
        return;
    }
    m_dialogReasons = reasons;
    emit dialogReasonsChanged();
    setPhase(QStringLiteral("adjudicate"));
}

void ContainerDrain::continueDrain() {
    if (m_phase == QLatin1String("adjudicate")) proceedAll();
}

void ContainerDrain::cancelDrain() {
    if (m_phase != QLatin1String("adjudicate")) return;
    for (const QString &id : m_order) {
        auto it = m_sheets.find(id);
        if (it == m_sheets.end() || !it->lc || it->state == QLatin1String("settled")) continue;
        invokeSignal(it->lc, "aborted");
    }
    cleanup();
}

void ContainerDrain::proceedAll() {
    setPhase(QStringLiteral("cleanup"));
    m_dialogReasons.clear();
    emit dialogReasonsChanged();
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    for (const QString &id : m_order) {
        auto it = m_sheets.find(id);
        if (it == m_sheets.end()) continue;
        if (it->state == QLatin1String("needsTime") || it->state == QLatin1String("askUser")) {
            it->state = QStringLiteral("cleaning");
            it->deadline = now + it->graceMs;
            invokeSignal(it->lc, "proceed", QVariant(it->graceMs));
        }
    }
    checkAllSettled();
}

void ContainerDrain::sheetDone(const QString &id) {
    auto it = m_sheets.find(id);
    if (it == m_sheets.end()) return;
    it->state = QStringLiteral("settled");
    checkAllSettled();
}

void ContainerDrain::checkAllSettled() {
    if (m_phase != QLatin1String("cleanup")) return;
    for (const QString &id : m_order) {
        const auto it = m_sheets.constFind(id);
        if (it != m_sheets.constEnd() && it->state != QLatin1String("settled")) return;
    }
    finalize();
}

void ContainerDrain::tick() {
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    if (m_phase == QLatin1String("declare")) {
        if (now > m_declareDeadline) {
            for (const QString &id : m_order) {
                const auto it = m_sheets.constFind(id);
                if (it != m_sheets.constEnd() && it->state == QLatin1String("declaring"))
                    forceSheet(id);
            }
            adjudicate();
        }
    } else if (m_phase == QLatin1String("cleanup")) {
        for (const QString &id : m_order) {
            const auto it = m_sheets.constFind(id);
            if (it != m_sheets.constEnd() && it->state == QLatin1String("cleaning") &&
                now > it->deadline)
                forceSheet(id);
        }
        if (now > m_globalDeadline) {
            for (const QString &id : m_order) {
                const auto it = m_sheets.constFind(id);
                if (it != m_sheets.constEnd() && it->state != QLatin1String("settled"))
                    forceSheet(id);
            }
        }
        checkAllSettled();
    }
}

void ContainerDrain::forceSheet(const QString &id) {
    auto it = m_sheets.find(id);
    if (it == m_sheets.end()) return;
    invokeForceHook(it->lc);
    it->state = QStringLiteral("settled");
}

void ContainerDrain::finalize() {
    const QJSValue cb = m_finalizeCb;
    cleanup();
    if (cb.isCallable()) cb.call();
}

void ContainerDrain::cleanup() {
    m_pulse.stop();
    for (Sheet &sheet : m_sheets) {
        for (const QMetaObject::Connection &connection : sheet.connections)
            QObject::disconnect(connection);
        if (sheet.lc) m_lcToId.remove(sheet.lc.data());
    }
    m_sheets.clear();
    m_order.clear();
    m_lcToId.clear();
    setPhase(QStringLiteral("idle"));
    m_dialogReasons.clear();
    emit dialogReasonsChanged();
    m_dialogTitle.clear();
    emit dialogTitleChanged();
    m_finalizeCb = QJSValue();
    m_autoAdjudicate = false;
    emit autoAdjudicateChanged();
}
