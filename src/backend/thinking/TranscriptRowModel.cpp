#include "TranscriptRowModel.h"

namespace {

const QStringList &keys() {
    static const QStringList kKeys = {
        QStringLiteral("kind"),
        QStringLiteral("rowId"),
        QStringLiteral("text"),
        QStringLiteral("thoughts"),
        QStringLiteral("toolName"),
        QStringLiteral("toolKind"),
        QStringLiteral("toolStatus"),
        QStringLiteral("output"),
        QStringLiteral("diffText"),
        QStringLiteral("metaJson"),
        QStringLiteral("childrenJson"),
        QStringLiteral("severity"),
        QStringLiteral("pendingApproval"),
        QStringLiteral("approvalId"),
        QStringLiteral("approvalMode"),
        QStringLiteral("streaming"),
        QStringLiteral("open"),
        QStringLiteral("turnId"),
        QStringLiteral("folded"),
        QStringLiteral("pending"),
        QStringLiteral("hit"),
        QStringLiteral("hitSeq"),
        QStringLiteral("latest"),
        QStringLiteral("startAt"),
        QStringLiteral("durationMs"),
        QStringLiteral("loginState"),
        QStringLiteral("loginProvider"),
        QStringLiteral("loginProvidersJson"),
        QStringLiteral("loginUserCode"),
        QStringLiteral("loginUri"),
        QStringLiteral("loginExpiresAt"),
        QStringLiteral("loginEmail"),
        QStringLiteral("loginOrgName"),
        QStringLiteral("loginError"),
    };
    return kKeys;
}

const QHash<QString, int> &roleMap() {
    static const QHash<QString, int> kMap = [] {
        QHash<QString, int> out;
        const QStringList &ks = keys();
        for (qsizetype i = 0; i < ks.size(); ++i)
            out.insert(ks.at(i), static_cast<int>(Qt::UserRole) + static_cast<int>(i));
        return out;
    }();
    return kMap;
}

}  // namespace

const QStringList &TranscriptRowModel::rowKeys() { return keys(); }

int TranscriptRowModel::roleFor(const QString &key) { return roleMap().value(key, -1); }

TranscriptRowModel::TranscriptRowModel(QObject *parent) : QAbstractListModel(parent) {}

int TranscriptRowModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_rows.size());
}

int TranscriptRowModel::count() const { return static_cast<int>(m_rows.size()); }

QVariant TranscriptRowModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const qsizetype pos = role - static_cast<int>(Qt::UserRole);
    if (pos < 0 || pos >= keys().size()) return {};
    const QString &key = keys().at(pos);
    const QVariant value = m_rows.at(index.row()).value(key);
    return value.isValid() ? value : QVariant();
}

QHash<int, QByteArray> TranscriptRowModel::roleNames() const {
    QHash<int, QByteArray> out;
    const QStringList &ks = keys();
    for (qsizetype i = 0; i < ks.size(); ++i)
        out.insert(static_cast<int>(Qt::UserRole) + static_cast<int>(i), ks.at(i).toUtf8());
    return out;
}

QVariantMap TranscriptRowModel::get(int index) const {
    if (index < 0 || index >= m_rows.size()) return {};
    return m_rows.at(index);
}

QVariantList TranscriptRowModel::railItems() const {
    QVariantList out;
    const qsizetype n = m_rows.size();
    for (qsizetype i = 0; i < n; ++i) {
        const QVariantMap &row = m_rows.at(i);
        const QString kind = row.value(QStringLiteral("kind")).toString();
        if (kind != QLatin1String("user") && kind != QLatin1String("userQuoted")) continue;
        QString assistantText;
        bool running = false;
        for (qsizetype j = i + 1; j < n; ++j) {
            const QVariantMap &next = m_rows.at(j);
            const QString nextKind = next.value(QStringLiteral("kind")).toString();
            if (nextKind == QLatin1String("user") || nextKind == QLatin1String("userQuoted")) break;
            if (nextKind != QLatin1String("assistant")) continue;
            if (next.value(QStringLiteral("streaming")).toBool()) running = true;
            const QString text = next.value(QStringLiteral("text")).toString();
            if (assistantText.isEmpty() && !text.isEmpty()) assistantText = text;
        }
        out.append(QVariantMap{
            {QStringLiteral("rowIndex"), static_cast<int>(i)},
            {QStringLiteral("rowId"), row.value(QStringLiteral("rowId"))},
            {QStringLiteral("userText"), row.value(QStringLiteral("text"))},
            {QStringLiteral("assistantText"), assistantText},
            {QStringLiteral("running"), running},
            {QStringLiteral("assistantReady"), !assistantText.isEmpty()},
        });
    }
    return out;
}

QVariantList TranscriptRowModel::railStructure() const {
    QVariantList out;
    const qsizetype n = m_rows.size();
    for (qsizetype i = 0; i < n; ++i) {
        const QVariantMap &row = m_rows.at(i);
        const QString kind = row.value(QStringLiteral("kind")).toString();
        if (kind != QLatin1String("user") && kind != QLatin1String("userQuoted")) continue;
        bool running = false;
        bool assistantReady = false;
        for (qsizetype j = i + 1; j < n; ++j) {
            const QVariantMap &next = m_rows.at(j);
            const QString nextKind = next.value(QStringLiteral("kind")).toString();
            if (nextKind == QLatin1String("user") || nextKind == QLatin1String("userQuoted")) break;
            if (nextKind != QLatin1String("assistant")) continue;
            if (next.value(QStringLiteral("streaming")).toBool()) running = true;
            if (!next.value(QStringLiteral("text")).toString().isEmpty()) assistantReady = true;
        }
        out.append(QVariantMap{
            {QStringLiteral("rowIndex"), static_cast<int>(i)},
            {QStringLiteral("rowId"), row.value(QStringLiteral("rowId"))},
            {QStringLiteral("running"), running},
            {QStringLiteral("assistantReady"), assistantReady},
        });
    }
    return out;
}

QVariantMap TranscriptRowModel::rowAt(int index) const {
    if (index < 0 || index >= m_rows.size()) return {};
    return m_rows.at(index);
}

void TranscriptRowModel::setRowValue(int index, const QString &key, const QVariant &value) {
    if (index < 0 || index >= m_rows.size()) return;
    QVariantMap &row = m_rows[index];
    if (row.contains(key) && row.value(key) == value) return;
    row.insert(key, value);
    const int role = roleFor(key);
    if (role >= 0) {
        const QModelIndex mi = this->index(index);
        emit dataChanged(mi, mi, {role});
    } else {
        const QModelIndex mi = this->index(index);
        emit dataChanged(mi, mi);
    }
}

void TranscriptRowModel::set(int index, const QVariantMap &patch) {
    if (index < 0 || index >= m_rows.size()) return;
    QVector<int> roles;
    bool changed = false;
    QVariantMap &row = m_rows[index];
    for (auto it = patch.constBegin(); it != patch.constEnd(); ++it) {
        if (row.contains(it.key()) && row.value(it.key()) == it.value()) continue;
        row.insert(it.key(), it.value());
        changed = true;
        const int role = roleFor(it.key());
        if (role >= 0 && !roles.contains(role)) roles.append(role);
    }
    if (!changed) return;
    const QModelIndex mi = this->index(index);
    if (roles.isEmpty())
        emit dataChanged(mi, mi);
    else
        emit dataChanged(mi, mi, roles);
}

void TranscriptRowModel::setProperty(int index, const QString &property, const QVariant &value) {
    setRowValue(index, property, value);
}

void TranscriptRowModel::append(const QVariantMap &row) {
    const int pos = static_cast<int>(m_rows.size());
    beginInsertRows(QModelIndex(), pos, pos);
    m_rows.append(row);
    endInsertRows();
    emit countChanged();
}

void TranscriptRowModel::remove(int index) {
    if (index < 0 || index >= m_rows.size()) return;
    beginRemoveRows(QModelIndex(), index, index);
    m_rows.removeAt(index);
    endRemoveRows();
    emit countChanged();
}

void TranscriptRowModel::clear() {
    if (m_rows.isEmpty()) return;
    beginResetModel();
    m_rows.clear();
    endResetModel();
    emit countChanged();
}
