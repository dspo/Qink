#include "diagnostics_model.h"

#include <utility>

namespace quickidea {

DiagnosticsModel::DiagnosticsModel(QObject *parent) : QAbstractListModel(parent) {}

QHash<int, QByteArray> DiagnosticsModel::roleNames() const {
    static const QHash<int, QByteArray> roles = {
        {static_cast<int>(Role::PathRole), QByteArrayLiteral("path")},
        {static_cast<int>(Role::RelPathRole), QByteArrayLiteral("relPath")},
        {static_cast<int>(Role::LineRole), QByteArrayLiteral("line")},
        {static_cast<int>(Role::ColRole), QByteArrayLiteral("col")},
        {static_cast<int>(Role::EndLineRole), QByteArrayLiteral("endLine")},
        {static_cast<int>(Role::EndColRole), QByteArrayLiteral("endCol")},
        {static_cast<int>(Role::SeverityRole), QByteArrayLiteral("severity")},
        {static_cast<int>(Role::MessageRole), QByteArrayLiteral("message")},
        {static_cast<int>(Role::SourceRole), QByteArrayLiteral("source")},
        {static_cast<int>(Role::CodeRole), QByteArrayLiteral("code")},
    };
    return roles;
}

int DiagnosticsModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) {
        return 0;
    }
    return static_cast<int>(m_items.size());
}

QVariant DiagnosticsModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_items.size()) {
        return {};
    }
    const Item &item = m_items.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::PathRole:
            return item.path;
        case Role::RelPathRole:
            return item.relPath;
        case Role::LineRole:
            return item.line;
        case Role::ColRole:
            return item.col;
        case Role::EndLineRole:
            return item.endLine;
        case Role::EndColRole:
            return item.endCol;
        case Role::SeverityRole:
            return item.severity;
        case Role::MessageRole:
            return item.message;
        case Role::SourceRole:
            return item.source;
        case Role::CodeRole:
            return item.code;
        default:
            return {};
    }
}

void DiagnosticsModel::setItems(QVector<Item> items) {
    const auto sameItem = [](const Item &a, const Item &b) {
        return a.path == b.path && a.relPath == b.relPath && a.severity == b.severity &&
               a.message == b.message && a.source == b.source && a.code == b.code &&
               a.line == b.line && a.col == b.col && a.endLine == b.endLine && a.endCol == b.endCol;
    };
    const int oldCount = static_cast<int>(m_items.size());
    const int newCount = static_cast<int>(items.size());
    int prefix = 0;
    while (prefix < oldCount && prefix < newCount &&
           sameItem(m_items.at(prefix), items.at(prefix))) {
        ++prefix;
    }
    int suffix = 0;
    while (suffix < oldCount - prefix && suffix < newCount - prefix &&
           sameItem(m_items.at(oldCount - 1 - suffix), items.at(newCount - 1 - suffix))) {
        ++suffix;
    }
    const int oldMidEnd = oldCount - suffix;
    const int newMidEnd = newCount - suffix;
    if (prefix == oldMidEnd && prefix == newMidEnd) {
        return;
    }
    if (prefix == oldMidEnd) {
        beginInsertRows(QModelIndex(), prefix, newMidEnd - 1);
        m_items = std::move(items);
        endInsertRows();
        return;
    }
    if (prefix == newMidEnd) {
        beginRemoveRows(QModelIndex(), prefix, oldMidEnd - 1);
        m_items = std::move(items);
        endRemoveRows();
        return;
    }
    if (oldMidEnd - prefix == newMidEnd - prefix) {
        for (int i = prefix; i < newMidEnd; ++i) {
            m_items[i] = items.at(i);
        }
        emit dataChanged(index(prefix), index(newMidEnd - 1));
        return;
    }
    beginRemoveRows(QModelIndex(), prefix, oldMidEnd - 1);
    m_items.erase(m_items.begin() + prefix, m_items.begin() + oldMidEnd);
    endRemoveRows();
    beginInsertRows(QModelIndex(), prefix, newMidEnd - 1);
    m_items = std::move(items);
    endInsertRows();
}

const DiagnosticsModel::Item *DiagnosticsModel::itemAt(int row) const {
    if (row < 0 || row >= m_items.size()) {
        return nullptr;
    }
    return &m_items.at(row);
}

}  // namespace quickidea
