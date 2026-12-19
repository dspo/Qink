#include "git_changes_model.h"

#include <QJsonObject>
#include <QJsonValue>

namespace quickidea {

GitChangesModel::GitChangesModel(QObject *parent) : QAbstractListModel(parent) {}

QString GitChangesModel::kindLetter(const QString &kind) {
    if (kind == QLatin1String("added")) {
        return QStringLiteral("A");
    }
    if (kind == QLatin1String("modified")) {
        return QStringLiteral("M");
    }
    if (kind == QLatin1String("deleted")) {
        return QStringLiteral("D");
    }
    if (kind == QLatin1String("renamed")) {
        return QStringLiteral("R");
    }
    if (kind == QLatin1String("untracked")) {
        return QStringLiteral("?");
    }
    if (kind == QLatin1String("ignored")) {
        return QStringLiteral("I");
    }
    if (kind == QLatin1String("conflicted")) {
        return QStringLiteral("!");
    }
    return {};
}

QHash<int, QByteArray> GitChangesModel::roleNames() const {
    static const QHash<int, QByteArray> roles = {
        {static_cast<int>(Role::PathRole), "path"},
        {static_cast<int>(Role::RelPathRole), "relPath"},
        {static_cast<int>(Role::StagedRole), "staged"},
        {static_cast<int>(Role::UnstagedRole), "unstaged"},
        {static_cast<int>(Role::RenamedFromRole), "renamedFrom"},
        {static_cast<int>(Role::StatusTextRole), "statusText"},
        {static_cast<int>(Role::StagedTextRole), "stagedText"},
        {static_cast<int>(Role::UnstagedTextRole), "unstagedText"}};
    return roles;
}

int GitChangesModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) {
        return 0;
    }
    return static_cast<int>(m_items.size());
}

QVariant GitChangesModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_items.size()) {
        return {};
    }
    const Item &item = m_items.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::PathRole:
            return item.path;
        case Role::RelPathRole:
            return item.relPath;
        case Role::StagedRole:
            return item.staged;
        case Role::UnstagedRole:
            return item.unstaged;
        case Role::RenamedFromRole:
            return item.renamedFrom;
        case Role::StatusTextRole: {
            const QString stagedLetter = kindLetter(item.staged);
            const QString unstagedLetter = kindLetter(item.unstaged);
            return (stagedLetter.isEmpty() ? QStringLiteral(" ") : stagedLetter) +
                   (unstagedLetter.isEmpty() ? QStringLiteral(" ") : unstagedLetter);
        }
        case Role::StagedTextRole:
            return kindLetter(item.staged);
        case Role::UnstagedTextRole:
            return kindLetter(item.unstaged);
        default:
            return {};
    }
}

void GitChangesModel::setFromJson(const QJsonArray &array) {
    beginResetModel();
    m_items.clear();
    m_items.reserve(array.size());
    for (const auto &value : array) {
        if (!value.isObject()) {
            continue;
        }
        const QJsonObject object = value.toObject();
        Item item;
        item.path = object.value(QStringLiteral("path")).toString();
        item.relPath = object.value(QStringLiteral("relPath")).toString();
        if (item.relPath.isEmpty()) {
            item.relPath = item.path;
        }
        item.staged = object.value(QStringLiteral("staged")).toString();
        item.unstaged = object.value(QStringLiteral("unstaged")).toString();
        item.renamedFrom = object.value(QStringLiteral("renamedFrom")).toString();
        m_items.append(std::move(item));
    }
    endResetModel();
    emit countChanged();
}

void GitChangesModel::clear() {
    if (m_items.isEmpty()) {
        return;
    }
    beginResetModel();
    m_items.clear();
    endResetModel();
    emit countChanged();
}

const GitChangesModel::Item *GitChangesModel::itemAt(int row) const {
    if (row < 0 || row >= m_items.size()) {
        return nullptr;
    }
    return &m_items.at(row);
}

}  // namespace quickidea
