#include "location_model.h"

#include <utility>

namespace quickidea {

LocationModel::LocationModel(QObject *parent) : QAbstractListModel(parent) {}

QHash<int, QByteArray> LocationModel::roleNames() const {
    static const QHash<int, QByteArray> roles = {{static_cast<int>(Role::NameRole), "name"},
                                                 {static_cast<int>(Role::DetailRole), "detail"},
                                                 {static_cast<int>(Role::KindRole), "kind"},
                                                 {static_cast<int>(Role::PathRole), "path"},
                                                 {static_cast<int>(Role::RelPathRole), "relPath"},
                                                 {static_cast<int>(Role::LineRole), "line"},
                                                 {static_cast<int>(Role::ColRole), "col"},
                                                 {static_cast<int>(Role::EndLineRole), "endLine"},
                                                 {static_cast<int>(Role::EndColRole), "endCol"}};
    return roles;
}

int LocationModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) {
        return 0;
    }
    return static_cast<int>(m_items.size());
}

QVariant LocationModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_items.size()) {
        return {};
    }
    const Item &item = m_items.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::NameRole:
            return item.name;
        case Role::DetailRole:
            return item.detail;
        case Role::KindRole:
            return item.kind;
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
        default:
            return {};
    }
}

void LocationModel::setItems(QVector<Item> items) {
    beginResetModel();
    m_items = std::move(items);
    endResetModel();
    emit countChanged();
}

void LocationModel::clear() {
    if (m_items.isEmpty()) {
        return;
    }
    beginResetModel();
    m_items.clear();
    endResetModel();
    emit countChanged();
}

const LocationModel::Item *LocationModel::itemAt(int row) const {
    if (row < 0 || row >= m_items.size()) {
        return nullptr;
    }
    return &m_items.at(row);
}

}  // namespace quickidea
