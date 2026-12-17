#include "host/AttentionRegistry.h"

#include "boundary/qt_ownership.h"

namespace steer::host {

QVariantMap AttentionRegistry::Entry::toVariantMap() const {
    return QVariantMap{
        {QStringLiteral("key"), key},
        {QStringLiteral("appId"), appId},
        {QStringLiteral("sheetId"), sheetId},
        {QStringLiteral("address"), address},
    };
}

QObject *AttentionRegistry::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<AttentionRegistry>();
}

AttentionRegistry::AttentionRegistry(QObject *parent) : QObject(parent) {}

QString AttentionRegistry::keyOf(const QString &sheetId, const QString &address) const {
    if (!sheetId.isEmpty()) return QStringLiteral("sheet:") + sheetId;
    if (!address.isEmpty()) return QStringLiteral("channel:") + address;
    return {};
}

QList<AttentionRegistry::Entry>::const_iterator AttentionRegistry::find(const QString &key) const {
    for (auto it = m_entries.cbegin(); it != m_entries.cend(); ++it) {
        if (it->key == key) return it;
    }
    return m_entries.cend();
}

QList<AttentionRegistry::Entry>::iterator AttentionRegistry::find(const QString &key) {
    for (auto it = m_entries.begin(); it != m_entries.end(); ++it) {
        if (it->key == key) return it;
    }
    return m_entries.end();
}

bool AttentionRegistry::has(const QString &sheetId, const QString &address) const {
    const QString key = keyOf(sheetId, address);
    return !key.isEmpty() && find(key) != m_entries.cend();
}

void AttentionRegistry::raise(const QString &appId, const QString &sheetId,
                              const QString &address) {
    const QString key = keyOf(sheetId, address);
    if (key.isEmpty() || find(key) != m_entries.cend()) return;
    const Entry entry{key, appId, sheetId, address};
    m_entries.append(entry);
    emit raised(entry.toVariantMap());
    emit changed();
}

void AttentionRegistry::clear(const QString &sheetId, const QString &address) {
    const QString key = keyOf(sheetId, address);
    if (key.isEmpty()) return;
    auto it = find(key);
    if (it == m_entries.end()) return;
    const QVariantMap entry = it->toVariantMap();
    m_entries.erase(it);
    emit cleared(entry);
    emit changed();
}

void AttentionRegistry::dropSheet(const QString &sheetId) { clear(sheetId, QString()); }

void AttentionRegistry::dropAddress(const QString &address) { clear(QString(), address); }

int AttentionRegistry::count() const { return static_cast<int>(m_entries.size()); }

QVariantList AttentionRegistry::entriesList() const {
    QVariantList out;
    out.reserve(m_entries.size());
    for (const Entry &entry : m_entries) out.append(entry.toVariantMap());
    return out;
}

QVariantList AttentionRegistry::entriesOfApp(const QString &appId) const {
    QVariantList out;
    for (const Entry &entry : m_entries) {
        if (entry.appId == appId) out.append(entry.toVariantMap());
    }
    return out;
}

}  // namespace steer::host
