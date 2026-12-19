#include "HostNotifier.h"

#include <qqml.h>

#include <QCoreApplication>
#include <QDateTime>
#include <QJSEngine>
#include <QQmlEngine>

#include "boundary/qt_ownership.h"

namespace {

QString trText(const char *text) { return QCoreApplication::translate("HostNotifier", text); }

}  // namespace

QObject *HostNotifier::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<HostNotifier>();
}

HostNotifier::HostNotifier(QObject *parent) : QObject(parent) {}

QVariantMap HostNotifier::active() const { return m_active; }

int HostNotifier::terminalMinIntervalMs() const { return 1000; }

QObject *HostNotifier::engineSingleton(const char *name) const {
    QQmlEngine *engine = qmlEngine(this);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

void HostNotifier::ensureAttached() {
    if (!m_system) {
        m_system = engineSingleton("SystemNotifier");
        if (m_system && !m_systemConnected) {
            connect(m_system, SIGNAL(activated(QString)), this, SLOT(onSystemActivated(QString)));
            connect(m_system, SIGNAL(replied(QString, QString)), this,
                    SLOT(onSystemReplied(QString, QString)));
            m_systemConnected = true;
        }
    }
    if (!m_attentionRegistry) {
        m_attentionRegistry = engineSingleton("AttentionRegistry");
        if (m_attentionRegistry && !m_attentionConnected) {
            connect(m_attentionRegistry, SIGNAL(cleared(QVariantMap)), this,
                    SLOT(onAttentionCleared(QVariantMap)));
            m_attentionConnected = true;
        }
    }
    if (!m_shell) {
        m_shell = engineSingleton("ShellStore");
        if (m_shell && !m_shellConnected) {
            connect(m_shell, SIGNAL(windowActiveChanged()), this,
                    SLOT(onShellWindowActiveChanged()));
            m_shellConnected = true;
        }
    }
}

QObject *HostNotifier::shellObject() const {
    if (!m_shell) m_shell = engineSingleton("ShellStore");
    return m_shell.data();
}

QVariantMap HostNotifier::variantMap(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return {};
    if (value.metaType().id() == qMetaTypeId<QJSValue>())
        return value.value<QJSValue>().toVariant().toMap();
    return value.toMap();
}

QObject *HostNotifier::variantObject(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return nullptr;
    if (value.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue js = value.value<QJSValue>();
        return js.isObject() ? js.toQObject() : nullptr;
    }
    if (value.metaType().flags().testFlag(QMetaType::PointerToQObject))
        return value.value<QObject *>();
    return nullptr;
}

bool HostNotifier::handleFailed(const QVariant &handle) {
    if (!handle.isValid() || handle.isNull()) return false;
    if (QObject *object = variantObject(handle)) return object->property("failed").toBool();
    return variantMap(handle).value(QStringLiteral("failed")).toBool();
}

QVariant HostNotifier::callShell1(const char *method, const QVariant &a0) const {
    QObject *shell = shellObject();
    if (!shell) return {};
    QVariant ret;
    if (!QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_RETURN_ARG(QVariant, ret),
                                   Q_ARG(QVariant, a0)))
        return {};
    return ret;
}

void HostNotifier::callShellVoid1(const char *method, const QVariant &a0) const {
    QObject *shell = shellObject();
    if (!shell) return;
    QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_ARG(QVariant, a0));
}

void HostNotifier::callShellVoid2(const char *method, const QVariant &a0,
                                  const QVariant &a1) const {
    QObject *shell = shellObject();
    if (!shell) return;
    QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_ARG(QVariant, a0),
                              Q_ARG(QVariant, a1));
}

void HostNotifier::callShellVoid3(const char *method, const QVariant &a0, const QVariant &a1,
                                  const QVariant &a2) const {
    QObject *shell = shellObject();
    if (!shell) return;
    QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_ARG(QVariant, a0),
                              Q_ARG(QVariant, a1), Q_ARG(QVariant, a2));
}

bool HostNotifier::shellWindowActive() const {
    QObject *shell = shellObject();
    return shell && shell->property("windowActive").toBool();
}

QVariantMap HostNotifier::sheetHandlesMap() const {
    QObject *shell = shellObject();
    if (!shell) return {};
    return variantMap(shell->property("sheetHandles"));
}

QVariantMap HostNotifier::surfaceSpec(const QString &kind) const {
    QObject *registry = engineSingleton("AppRegistry");
    if (!registry) return {};
    QVariantMap spec;
    if (!QMetaObject::invokeMethod(registry, "surfaceSpec", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, spec), Q_ARG(QString, kind)))
        return {};
    return spec;
}

QString HostNotifier::sheetIdForEvent(const QVariantMap &ev) const {
    return callShell1("sheetIdForEvent", QVariant(ev)).toString();
}

QString HostNotifier::titleFor(const QString &sheetId) const {
    if (sheetId.isEmpty()) return trText("Steer");
    const QVariantMap handles = sheetHandlesMap();
    if (!handles.contains(sheetId)) return trText("Steer");
    const QVariant handle = handles.value(sheetId);
    QString title;
    QString kind;
    if (QObject *object = variantObject(handle)) {
        title = object->property("title").toString();
        kind = object->property("kind").toString();
    } else {
        const QVariantMap map = variantMap(handle);
        title = map.value(QStringLiteral("title")).toString();
        kind = map.value(QStringLiteral("kind")).toString();
    }
    if (!title.isEmpty()) return title;
    const QVariantMap spec = surfaceSpec(kind);
    QString specTitle = spec.value(QStringLiteral("title")).toString();
    if (!specTitle.isEmpty()) return specTitle;
    return trText("Steer");
}

QString HostNotifier::shellFocusSheet(const QString &sheetId) const {
    return callShell1("focusSheet", QVariant(sheetId)).toString();
}

QVariantList HostNotifier::attentionEntries() const {
    QObject *registry = engineSingleton("AttentionRegistry");
    if (!registry) return {};
    QVariantList entries;
    if (!QMetaObject::invokeMethod(registry, "entriesList", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantList, entries)))
        return {};
    return entries;
}

bool HostNotifier::systemSupported() const {
    if (!m_system) m_system = engineSingleton("SystemNotifier");
    return m_system && m_system->property("supported").toBool();
}

void HostNotifier::systemNotify(const QString &identifier, const QString &title,
                                const QString &body, bool withReply) const {
    if (!m_system) return;
    QMetaObject::invokeMethod(m_system, "notify", Qt::DirectConnection, Q_ARG(QString, identifier),
                              Q_ARG(QString, title), Q_ARG(QString, body), Q_ARG(bool, withReply));
}

void HostNotifier::systemCancel(const QString &identifier) const {
    if (!m_system) return;
    QMetaObject::invokeMethod(m_system, "cancel", Qt::DirectConnection, Q_ARG(QString, identifier));
}

bool HostNotifier::hasActive(const QString &identifier) const {
    return m_active.contains(identifier);
}

QVariantMap HostNotifier::activeEntry(const QString &identifier) const {
    return variantMap(m_active.value(identifier));
}

void HostNotifier::setActive(const QString &identifier, const QString &sheetId,
                             const QString &kind) {
    m_active.insert(identifier, QVariantMap{{QStringLiteral("sheetId"), sheetId},
                                            {QStringLiteral("kind"), kind}});
    emit activeChanged();
}

void HostNotifier::removeActive(const QString &identifier) {
    if (!m_active.contains(identifier)) return;
    m_active.remove(identifier);
    emit activeChanged();
}

void HostNotifier::clearRoundMarks(const QString &sheetId) {
    m_toastShown.remove(sheetId);
    m_attentionSummary.remove(sheetId);
}

void HostNotifier::markToastShown(const QString &sheetId) {
    if (sheetId.isEmpty()) return;
    m_toastShown.insert(sheetId);
}

void HostNotifier::notifyAttention(const QString &sheetId, const QString &summary) {
    if (sheetId.isEmpty() || !systemSupported()) return;
    const QString id = QStringLiteral("attention:") + sheetId;
    if (hasActive(id)) return;
    setActive(id, sheetId, QStringLiteral("attention"));
    const QString body = summary.isEmpty() ? trText("待你回答") : summary;
    systemNotify(id, titleFor(sheetId), body, true);
}

void HostNotifier::cancelAttention(const QString &sheetId) {
    if (sheetId.isEmpty()) return;
    clearRoundMarks(sheetId);
    const QString id = QStringLiteral("attention:") + sheetId;
    if (!hasActive(id)) return;
    removeActive(id);
    systemCancel(id);
}

void HostNotifier::notifyWork(const QVariantMap &ev) {
    const QString sid = sheetIdForEvent(ev);
    if (sid.isEmpty()) return;
    const QString id = QStringLiteral("work:") + sid;
    setActive(id, sid, QStringLiteral("work"));
    QString body = trText("工作完成");
    if (ev.value(QStringLiteral("name")).toString() == QLatin1String("steer.workFailed")) {
        const QString summary = ev.value(QStringLiteral("summary")).toString();
        body = summary.isEmpty() ? trText("工作失败") : summary;
    }
    systemNotify(id, titleFor(sid), body, true);
}

void HostNotifier::onFrameworkEvent(const QVariantMap &ev) {
    ensureAttached();
    const QString name = ev.value(QStringLiteral("name")).toString();
    if (name == QLatin1String("steer.attention")) {
        const QString sid = sheetIdForEvent(ev);
        if (sid.isEmpty()) return;
        const QString summary = ev.value(QStringLiteral("summary")).toString();
        if (!summary.isEmpty()) m_attentionSummary.insert(sid, summary);
        if (!shellWindowActive()) notifyAttention(sid, summary);
        return;
    }
    if (name == QLatin1String("steer.attentionCleared")) {
        cancelAttention(sheetIdForEvent(ev));
        return;
    }
    if (name == QLatin1String("steer.workCompleted") || name == QLatin1String("steer.workFailed")) {
        if (shellWindowActive() || !systemSupported()) return;
        notifyWork(ev);
    }
}

void HostNotifier::notifyShutdownFailure(const QString &message) {
    ensureAttached();
    if (message.isEmpty()) return;
    const QVariantMap options{{QStringLiteral("key"), QStringLiteral("quickidea-shutdown-failure")},
                              {QStringLiteral("message"), message},
                              {QStringLiteral("severity"), QStringLiteral("warn")},
                              {QStringLiteral("sticky"), true},
                              {QStringLiteral("dismissible"), true}};
    callShellVoid1("showHostToast", QVariant(options));
    if (!shellWindowActive()) {
        systemNotify(QStringLiteral("quickidea:shutdown-failure"), titleFor(QString()), message,
                     false);
    }
}

void HostNotifier::notifyTerminal(const QString &sheetId, const QString &title,
                                  const QString &body) {
    ensureAttached();
    if (!systemSupported()) {
        callShellVoid2("requestTrayMessage", QVariant(title), QVariant(body));
        return;
    }
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    const qint64 last = m_terminalLastAt.value(sheetId, 0);
    if (now - last < terminalMinIntervalMs()) return;
    m_terminalLastAt.insert(sheetId, now);
    const QString id = QStringLiteral("terminal:") + sheetId;
    setActive(id, sheetId, QStringLiteral("terminal"));
    systemNotify(id, title.isEmpty() ? titleFor(sheetId) : title, body, false);
}

void HostNotifier::onSystemActivated(const QString &identifier) {
    ensureAttached();
    if (!hasActive(identifier)) return;
    const QVariantMap entry = activeEntry(identifier);
    removeActive(identifier);
    const QString sid = entry.value(QStringLiteral("sheetId")).toString();
    if (sid.isEmpty()) return;
    const QString hit = shellFocusSheet(sid);
    if (hit.isEmpty()) return;
    if (entry.value(QStringLiteral("kind")).toString() == QLatin1String("attention"))
        callShellVoid1("requestAskJump", QVariant(sid));
}

void HostNotifier::onSystemReplied(const QString &identifier, const QString &text) {
    ensureAttached();
    if (!hasActive(identifier)) return;
    const QVariantMap entry = activeEntry(identifier);
    removeActive(identifier);
    const QString sid = entry.value(QStringLiteral("sheetId")).toString();
    if (sid.isEmpty()) return;
    const QString hit = shellFocusSheet(sid);
    if (hit.isEmpty()) return;
    const QVariantMap data{{QStringLiteral("text"), text}};
    callShellVoid3("queueNotice", QVariant(sid),
                   QVariant(QStringLiteral("steer.notificationReply")), QVariant(data));
}

void HostNotifier::onAttentionCleared(const QVariantMap &entry) {
    cancelAttention(entry.value(QStringLiteral("sheetId")).toString());
}

void HostNotifier::onShellWindowActiveChanged() {
    if (shellWindowActive()) {
        const QVariantList entries = attentionEntries();
        for (const QVariant &entryVar : entries) {
            const QVariantMap entry = variantMap(entryVar);
            const QString sid = entry.value(QStringLiteral("sheetId")).toString();
            if (sid.isEmpty() || m_toastShown.contains(sid)) continue;
            const bool visibleActive =
                callShell1("sheetAttentionVisibleActive", QVariant(sid)).toBool();
            if (!visibleActive) {
                callShellVoid1("showWaitingAttention", QVariant(sid));
                markToastShown(sid);
            }
        }
        return;
    }
    if (!systemSupported()) return;
    const QVariantList entries = attentionEntries();
    for (const QVariant &entryVar : entries) {
        const QVariantMap entry = variantMap(entryVar);
        const QString sid = entry.value(QStringLiteral("sheetId")).toString();
        if (sid.isEmpty()) continue;
        notifyAttention(sid, m_attentionSummary.value(sid));
    }
}

void HostNotifier::reconcile() {
    ensureAttached();
    const QVariantMap handles = sheetHandlesMap();
    QSet<QString> dead;
    const QList<QString> keys = m_active.keys();
    for (const QString &key : keys) {
        const QVariantMap entry = activeEntry(key);
        const QString sid = entry.value(QStringLiteral("sheetId")).toString();
        if (sid.isEmpty()) continue;
        if (!handles.contains(sid) || handleFailed(handles.value(sid))) dead.insert(sid);
    }
    const QList<QString> ids(dead.cbegin(), dead.cend());
    for (const QString &sid : ids) dropSheet(sid);
}

void HostNotifier::dropSheet(const QString &sheetId) {
    clearRoundMarks(sheetId);
    const QList<QString> keys = m_active.keys();
    QStringList removeIds;
    for (const QString &key : keys) {
        const QVariantMap entry = activeEntry(key);
        if (entry.value(QStringLiteral("sheetId")).toString() == sheetId) removeIds.append(key);
    }
    for (const QString &key : removeIds) {
        systemCancel(key);
        removeActive(key);
    }
    m_terminalLastAt.remove(sheetId);
}
