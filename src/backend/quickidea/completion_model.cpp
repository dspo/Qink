#include "completion_model.h"

#include <QJsonValue>
#include <algorithm>
#include <utility>

namespace quickidea {

namespace {

[[nodiscard]] QString markupText(const QJsonValue &value) {
    if (value.isString()) {
        return value.toString();
    }
    if (value.isObject()) {
        return value.toObject().value(QStringLiteral("value")).toString();
    }
    return {};
}

}  // namespace

CompletionModel::CompletionModel(QObject *parent) : QAbstractListModel(parent) {}

QHash<int, QByteArray> CompletionModel::roleNames() const {
    static const QHash<int, QByteArray> roles = {
        {static_cast<int>(Role::LabelRole), "label"},
        {static_cast<int>(Role::LabelDetailRole), "labelDetail"},
        {static_cast<int>(Role::DetailRole), "detail"},
        {static_cast<int>(Role::KindRole), "kind"},
        {static_cast<int>(Role::DocumentationRole), "documentation"},
        {static_cast<int>(Role::InsertTextRole), "insertText"},
        {static_cast<int>(Role::DeprecatedRole), "deprecated"},
        {static_cast<int>(Role::PreselectRole), "preselect"},
        {static_cast<int>(Role::SortTextRole), "sortText"},
        {static_cast<int>(Role::FilterTextRole), "filterText"},
        {static_cast<int>(Role::IsSnippetRole), "isSnippet"}};
    return roles;
}

int CompletionModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) {
        return 0;
    }
    return static_cast<int>(m_visible.size());
}

QVariant CompletionModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_visible.size()) {
        return {};
    }
    const Item &item = m_items.at(m_visible.at(index.row()));
    switch (static_cast<Role>(role)) {
        case Role::LabelRole:
            return item.label;
        case Role::LabelDetailRole:
            return item.labelDetail;
        case Role::DetailRole:
            return item.detail;
        case Role::KindRole:
            return item.kind;
        case Role::DocumentationRole:
            return item.documentation;
        case Role::InsertTextRole:
            return item.insertText;
        case Role::DeprecatedRole:
            return item.deprecated;
        case Role::PreselectRole:
            return item.preselect;
        case Role::SortTextRole:
            return item.sortText;
        case Role::FilterTextRole:
            return item.filterText;
        case Role::IsSnippetRole:
            return item.isSnippet;
        default:
            return {};
    }
}

CompletionModel::Item CompletionModel::parseItem(const QJsonObject &object) {
    Item item;
    item.raw = object;
    item.label = object.value(QStringLiteral("label")).toString();
    item.labelDetail = object.value(QStringLiteral("labelDetail")).toString();
    item.detail = object.value(QStringLiteral("detail")).toString();
    item.kind = object.value(QStringLiteral("kind")).toString();
    item.documentation = markupText(object.value(QStringLiteral("documentation")));
    item.insertText = object.value(QStringLiteral("insertText")).toString();
    if (item.insertText.isEmpty()) {
        item.insertText = item.label;
    }
    item.sortText = object.value(QStringLiteral("sortText")).toString();
    item.filterText = object.value(QStringLiteral("filterText")).toString();
    if (item.filterText.isEmpty()) {
        item.filterText = item.label;
    }
    item.deprecated = object.value(QStringLiteral("deprecated")).toBool();
    item.preselect = object.value(QStringLiteral("preselect")).toBool();
    item.isSnippet = object.value(QStringLiteral("isSnippet")).toBool();
    return item;
}

void CompletionModel::setItems(QVector<Item> items) {
    beginResetModel();
    m_items = std::move(items);
    std::stable_sort(m_items.begin(), m_items.end(), [](const Item &a, const Item &b) {
        const QString sortA = a.sortText.isEmpty() ? a.label : a.sortText;
        const QString sortB = b.sortText.isEmpty() ? b.label : b.sortText;
        if (sortA != sortB) {
            return sortA < sortB;
        }
        return a.label < b.label;
    });
    rebuildVisible();
    endResetModel();
    emit countChanged();
}

void CompletionModel::setFilter(const QString &prefix) {
    if (m_prefix == prefix) {
        return;
    }
    beginResetModel();
    m_prefix = prefix;
    rebuildVisible();
    endResetModel();
    emit countChanged();
}

void CompletionModel::rebuildVisible() {
    m_visible.clear();
    m_visible.reserve(m_items.size());
    for (int i = 0; i < m_items.size(); ++i) {
        if (matches(m_items.at(i))) {
            m_visible.append(i);
        }
    }
}

bool CompletionModel::matches(const Item &item) const {
    if (m_prefix.isEmpty()) {
        return true;
    }
    const QString text = item.filterText.isEmpty() ? item.label : item.filterText;
    return text.startsWith(m_prefix, Qt::CaseInsensitive);
}

void CompletionModel::updateItem(int row, const QJsonObject &object) {
    if (row < 0 || row >= m_visible.size()) {
        return;
    }
    const int itemRow = m_visible.at(row);
    Item updated = parseItem(object);
    const Item &old = m_items.at(itemRow);
    updated.resolved = true;
    updated.resolveRequested = true;
    // resolve 只补文档/详情，保留列表排序键与过滤键，避免条目在列表中跳动。
    updated.sortText = old.sortText;
    updated.filterText = old.filterText;
    m_items[itemRow] = std::move(updated);
    const QModelIndex modelIndex = index(row, 0);
    emit dataChanged(modelIndex, modelIndex);
}

void CompletionModel::clear() {
    beginResetModel();
    m_items.clear();
    m_visible.clear();
    m_prefix.clear();
    endResetModel();
    emit countChanged();
}

const CompletionModel::Item *CompletionModel::itemAt(int row) const {
    if (row < 0 || row >= m_visible.size()) {
        return nullptr;
    }
    return &m_items.at(m_visible.at(row));
}

CompletionModel::Item *CompletionModel::itemAt(int row) {
    if (row < 0 || row >= m_visible.size()) {
        return nullptr;
    }
    return &m_items[m_visible.at(row)];
}

}  // namespace quickidea
