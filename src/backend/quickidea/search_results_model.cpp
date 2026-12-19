#include "search_results_model.h"

namespace quickidea {

SearchResultsModel::SearchResultsModel(QObject *parent) : QAbstractListModel(parent) {}

QHash<int, QByteArray> SearchResultsModel::roleNames() const {
    static const QHash<int, QByteArray> roles = {
        {static_cast<int>(Role::KindRole), QByteArrayLiteral("kind")},
        {static_cast<int>(Role::PathRole), QByteArrayLiteral("path")},
        {static_cast<int>(Role::RelPathRole), QByteArrayLiteral("relPath")},
        {static_cast<int>(Role::LineRole), QByteArrayLiteral("line")},
        {static_cast<int>(Role::TextRole), QByteArrayLiteral("text")},
        {static_cast<int>(Role::ColStartRole), QByteArrayLiteral("colStart")},
        {static_cast<int>(Role::ColEndRole), QByteArrayLiteral("colEnd")},
        {static_cast<int>(Role::TextOffsetRole), QByteArrayLiteral("textOffset")},
        {static_cast<int>(Role::CountRole), QByteArrayLiteral("count")},
    };
    return roles;
}

bool SearchResultsModel::isMatchRow(int row) const {
    return row >= 0 && row < m_rows.size() && m_rows.at(row).kind == QLatin1String("match");
}

int SearchResultsModel::nextMatchRow(int from, int delta) const {
    const int count = static_cast<int>(m_rows.size());
    if (count <= 0 || delta == 0) {
        return -1;
    }
    const int step = delta > 0 ? 1 : -1;
    int index = from;
    if (index < 0 || index >= count) {
        index = delta > 0 ? -1 : count;
    }
    for (int stepIndex = 0; stepIndex < count; ++stepIndex) {
        index = (index + step + count) % count;
        if (m_rows.at(index).kind == QLatin1String("match")) {
            return index;
        }
    }
    return -1;
}

int SearchResultsModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) {
        return 0;
    }
    return static_cast<int>(m_rows.size());
}

QVariant SearchResultsModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) {
        return {};
    }
    const Row &row = m_rows.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::KindRole:
            return row.kind;
        case Role::PathRole:
            return row.path;
        case Role::RelPathRole:
            return row.relPath;
        case Role::LineRole:
            return row.line;
        case Role::TextRole:
            return row.text;
        case Role::ColStartRole:
            return row.colStart;
        case Role::ColEndRole:
            return row.colEnd;
        case Role::TextOffsetRole:
            return row.textOffset;
        case Role::CountRole:
            return row.count;
        default:
            return {};
    }
}

void SearchResultsModel::beginSearch() {
    beginResetModel();
    m_rows.clear();
    endResetModel();
}

void SearchResultsModel::clear() {
    beginResetModel();
    m_rows.clear();
    endResetModel();
}

void SearchResultsModel::addFile(const QString &path, const QString &relPath,
                                 const QVector<Match> &matches) {
    if (matches.isEmpty()) {
        return;
    }
    QVector<Row> additions;
    additions.reserve(1 + matches.size());
    Row header;
    header.kind = QStringLiteral("file");
    header.path = path;
    header.relPath = relPath;
    header.count = static_cast<int>(matches.size());
    additions.append(header);
    for (const Match &match : matches) {
        Row row;
        row.kind = QStringLiteral("match");
        row.path = path;
        row.relPath = relPath;
        row.line = match.line;
        row.text = match.text;
        row.colStart = match.colStart;
        row.colEnd = match.colEnd;
        row.textOffset = match.textOffset;
        additions.append(row);
    }
    const int insertAt = static_cast<int>(m_rows.size());
    beginInsertRows(QModelIndex(), insertAt, insertAt + static_cast<int>(additions.size()) - 1);
    for (const Row &row : additions) {
        m_rows.append(row);
    }
    endInsertRows();
}

}  // namespace quickidea
