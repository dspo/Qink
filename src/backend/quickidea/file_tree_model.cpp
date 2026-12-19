#include "file_tree_model.h"

#include <QFileInfo>
#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QTimer>
#include <algorithm>
#include <functional>
#include <utility>

#include "ide_window_session.h"

namespace quickidea {

namespace {

[[nodiscard]] QVector<FileTreeModel::Entry> parseEntries(const QJsonArray &array) {
    QVector<FileTreeModel::Entry> entries;
    entries.reserve(array.size());
    for (const auto &value : array) {
        const QJsonObject object = value.toObject();
        FileTreeModel::Entry entry;
        entry.name = object.value(QStringLiteral("name")).toString();
        entry.path = object.value(QStringLiteral("path")).toString();
        entry.kind = object.value(QStringLiteral("kind")).toString();
        entry.ignored = object.value(QStringLiteral("ignored")).toBool();
        entry.hidden = object.value(QStringLiteral("hidden")).toBool();
        entry.excluded = object.value(QStringLiteral("excluded")).toBool();
        if (!entry.name.isEmpty() && !entry.path.isEmpty()) {
            entries.append(entry);
        }
    }
    std::sort(entries.begin(), entries.end(),
              [](const FileTreeModel::Entry &a, const FileTreeModel::Entry &b) {
                  const bool aDir = a.kind == QLatin1String("dir");
                  const bool bDir = b.kind == QLatin1String("dir");
                  if (aDir != bDir) {
                      return aDir;
                  }
                  return QString::compare(a.name, b.name, Qt::CaseInsensitive) < 0;
              });
    return entries;
}

}  // namespace

FileTreeModel::FileTreeModel(IdeWindowSession *client, QObject *parent)
    : QAbstractListModel(parent), m_client(client) {}

QHash<int, QByteArray> FileTreeModel::roleNames() const {
    static const QHash<int, QByteArray> roles = {
        {static_cast<int>(Role::NameRole), QByteArrayLiteral("name")},
        {static_cast<int>(Role::PathRole), QByteArrayLiteral("path")},
        {static_cast<int>(Role::KindRole), QByteArrayLiteral("kind")},
        {static_cast<int>(Role::DepthRole), QByteArrayLiteral("depth")},
        {static_cast<int>(Role::ExpandedRole), QByteArrayLiteral("expanded")},
        {static_cast<int>(Role::IgnoredRole), QByteArrayLiteral("ignored")},
        {static_cast<int>(Role::HiddenRole), QByteArrayLiteral("hidden")},
        {static_cast<int>(Role::ExcludedRole), QByteArrayLiteral("excluded")},
    };
    return roles;
}

int FileTreeModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) {
        return 0;
    }
    return static_cast<int>(m_rows.size());
}

QVariant FileTreeModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) {
        return {};
    }
    const Row &row = m_rows.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::NameRole:
            return row.entry.name;
        case Role::PathRole:
            return row.entry.path;
        case Role::KindRole:
            return row.entry.kind;
        case Role::DepthRole:
            return row.depth;
        case Role::ExpandedRole:
            return row.expanded;
        case Role::IgnoredRole:
            return row.entry.ignored;
        case Role::HiddenRole:
            return row.entry.hidden;
        case Role::ExcludedRole:
            return row.entry.excluded;
        default:
            return {};
    }
}

void FileTreeModel::setProjectRoot(const QString &root) {
    m_root = root;
    m_cache.clear();
    m_expanded.clear();
    m_loading.clear();
    m_pendingRefresh.clear();
    beginResetModel();
    m_rows.clear();
    endResetModel();
    if (!m_root.isEmpty()) {
        loadDir(m_root, false);
    }
}

void FileTreeModel::clear() {
    m_root.clear();
    m_cache.clear();
    m_expanded.clear();
    m_loading.clear();
    m_pendingRefresh.clear();
    beginResetModel();
    m_rows.clear();
    endResetModel();
}

void FileTreeModel::loadDir(const QString &path, bool forRefresh) {
    if (m_client == nullptr) {
        return;
    }
    if (m_loading.contains(path)) {
        if (forRefresh) {
            m_pendingRefresh.insert(path);
        }
        return;
    }
    m_loading.insert(path);
    m_client->invoke(
        QStringLiteral("fs_read_dir"), QJsonObject{{QStringLiteral("path"), path}},
        [this, path, forRefresh](const RpcResult &result) {
            m_loading.remove(path);
            if (!result.ok) {
                if (forRefresh) {
                    // 刷新时目录已被重命名/删除：清掉旧缓存即可。
                    m_cache.remove(path);
                    m_expanded.remove(path);
                    scheduleRebuild();
                } else {
                    emit errorOccurred(
                        QStringLiteral("读取目录失败 %1：%2").arg(path, result.error.message));
                    m_expanded.remove(path);
                    const int row = rowOfPath(path);
                    if (row >= 0) {
                        m_rows[row].expanded = false;
                        emit dataChanged(index(row), index(row),
                                         {static_cast<int>(Role::ExpandedRole)});
                    }
                }
            } else {
                const QVector<Entry> entries = parseEntries(result.result.toArray());
                m_cache.insert(path, entries);
                if (path == m_root || forRefresh) {
                    scheduleRebuild();
                } else if (m_expanded.contains(path)) {
                    const int row = rowOfPath(path);
                    if (row >= 0) {
                        insertChildrenAfter(row, path, m_rows.at(row).depth);
                    }
                }
            }
            if (m_pendingRefresh.remove(path)) {
                loadDir(path, true);
            }
        });
}

void FileTreeModel::scheduleRebuild() {
    if (m_rebuildScheduled) {
        return;
    }
    m_rebuildScheduled = true;
    QTimer::singleShot(0, this, [this]() {
        if (!m_rebuildScheduled) {
            return;
        }
        m_rebuildScheduled = false;
        rebuildRows();
    });
}

void FileTreeModel::insertChildrenAfter(int parentRow, const QString &dirPath, int parentDepth) {
    const auto it = m_cache.constFind(dirPath);
    if (it == m_cache.cend()) {
        return;
    }
    const int depth = parentDepth + 1;
    QVector<Row> newRows;
    newRows.reserve(it.value().size());
    for (const Entry &entry : it.value()) {
        Row row;
        row.entry = entry;
        row.depth = depth;
        row.expanded = entry.kind == QLatin1String("dir") && m_expanded.contains(entry.path);
        row.loaded = m_cache.contains(entry.path);
        newRows.append(row);
    }
    if (newRows.isEmpty()) {
        return;
    }
    const int insertAt = parentRow + 1;
    beginInsertRows(QModelIndex(), insertAt, insertAt + static_cast<int>(newRows.size()) - 1);
    m_rows.insert(insertAt, newRows.size(), Row());
    for (qsizetype i = 0; i < newRows.size(); ++i) {
        m_rows[insertAt + i] = newRows.at(i);
    }
    endInsertRows();

    // 递归恢复已展开的子目录（从缓存插入，或按需加载）。
    QStringList children;
    for (const Entry &entry : it.value()) {
        if (entry.kind == QLatin1String("dir") && m_expanded.contains(entry.path)) {
            children.append(entry.path);
        }
    }
    for (const QString &child : children) {
        const int row = rowOfPath(child);
        if (row < 0) {
            continue;
        }
        if (m_cache.contains(child)) {
            insertChildrenAfter(row, child, m_rows.at(row).depth);
        } else {
            loadDir(child, false);
        }
    }
}

void FileTreeModel::collapseAt(int row) {
    const int depth = m_rows.at(row).depth;
    int end = row + 1;
    while (end < m_rows.size() && m_rows.at(end).depth > depth) {
        ++end;
    }
    if (end > row + 1) {
        beginRemoveRows(QModelIndex(), row + 1, end - 1);
        m_rows.remove(row + 1, end - row - 1);
        endRemoveRows();
    }
    const QString path = m_rows.at(row).entry.path;
    m_expanded.remove(path);
    m_rows[row].expanded = false;
    emit dataChanged(index(row), index(row), {static_cast<int>(Role::ExpandedRole)});
}

void FileTreeModel::rebuildRows() {
    QVector<Row> rows;
    QStringList missing;
    const std::function<void(const QString &, int)> addChildren = [&](const QString &dirPath,
                                                                      int depth) {
        const auto it = m_cache.constFind(dirPath);
        if (it == m_cache.cend()) {
            return;
        }
        for (const Entry &entry : it.value()) {
            const bool isDir = entry.kind == QLatin1String("dir");
            const bool expanded = isDir && m_expanded.contains(entry.path);
            Row row;
            row.entry = entry;
            row.depth = depth;
            row.expanded = expanded;
            row.loaded = m_cache.contains(entry.path);
            rows.append(row);
            if (expanded) {
                if (m_cache.contains(entry.path)) {
                    addChildren(entry.path, depth + 1);
                } else {
                    missing.append(entry.path);
                }
            }
        }
    };
    if (!m_root.isEmpty()) {
        addChildren(m_root, 0);
    }
    beginResetModel();
    m_rows = std::move(rows);
    endResetModel();
    for (const QString &path : missing) {
        loadDir(path, false);
    }
}

QString FileTreeModel::pathAt(int row) const {
    return row >= 0 && row < m_rows.size() ? m_rows.at(row).entry.path : QString();
}

QString FileTreeModel::kindAt(int row) const {
    return row >= 0 && row < m_rows.size() ? m_rows.at(row).entry.kind : QString();
}

int FileTreeModel::rowForPath(const QString &path) const {
    if (path.isEmpty()) {
        return -1;
    }
    const int row = rowOfPath(path);
    if (row >= 0) {
        return row;
    }
    const QString canonical = QFileInfo(path).canonicalFilePath();
    return canonical.isEmpty() ? -1 : rowOfPath(canonical);
}

void FileTreeModel::toggle(int row) {
    if (row < 0 || row >= m_rows.size()) {
        return;
    }
    const Row current = m_rows.at(row);
    if (current.entry.kind != QLatin1String("dir")) {
        return;
    }
    if (current.expanded) {
        collapseAt(row);
        return;
    }
    const QString path = current.entry.path;
    m_expanded.insert(path);
    m_rows[row].expanded = true;
    emit dataChanged(index(row), index(row), {static_cast<int>(Role::ExpandedRole)});
    if (m_cache.contains(path)) {
        insertChildrenAfter(row, path, current.depth);
    } else {
        loadDir(path, false);
    }
}

void FileTreeModel::refresh() {
    if (m_root.isEmpty()) {
        return;
    }
    QStringList paths = m_cache.keys();
    if (!paths.contains(m_root)) {
        paths.append(m_root);
    }
    const bool rootInCache = m_cache.contains(m_root);
    for (const QString &path : paths) {
        if (path == m_root && !rootInCache) {
            loadDir(path, false);
        } else {
            loadDir(path, true);
        }
    }
}

int FileTreeModel::rowOfPath(const QString &path) const {
    for (int i = 0; i < m_rows.size(); ++i) {
        if (m_rows.at(i).entry.path == path) {
            return i;
        }
    }
    return -1;
}

}  // namespace quickidea
