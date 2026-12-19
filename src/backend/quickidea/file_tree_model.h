// 项目文件树（MVS QI-004）：扁平懒加载树模型，供 QML ListView 直接渲染。
// 目录内容经 IdeWindowSession fs_read_dir 按需拉取；展开/折叠增量插删行；内容刷新
// 按缓存重建（保留用户展开状态）。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QSet>
#include <QString>
#include <QVariant>
#include <QVector>

namespace quickidea {

class IdeWindowSession;

class FileTreeModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("FileTreeModel 由 QuickIdeaController 持有")

public:
    enum class Role {
        NameRole = Qt::UserRole + 1,
        PathRole,
        KindRole,
        DepthRole,
        ExpandedRole,
        IgnoredRole,
        HiddenRole,
        ExcludedRole,
    };
    Q_ENUM(Role)

    // 目录项（JSON fs_read_dir 条目解析产物）。
    struct Entry {
        QString name;
        QString path;
        QString kind;  // "file" / "dir" / "symlink"
        bool ignored = false;
        bool hidden = false;
        bool excluded = false;
    };

    explicit FileTreeModel(IdeWindowSession *client, QObject *parent = nullptr);

    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;

    void setProjectRoot(const QString &root);
    void clear();
    [[nodiscard]] QString projectRoot() const { return m_root; }

    // 点击行：目录切换展开/折叠；文件忽略（由 QML/控制器决定打开）。
    Q_INVOKABLE void toggle(int row);
    [[nodiscard]] Q_INVOKABLE QString pathAt(int row) const;
    [[nodiscard]] Q_INVOKABLE QString kindAt(int row) const;
    [[nodiscard]] Q_INVOKABLE int rowForPath(const QString &path) const;
    // 重新拉取已加载的目录（FsChanged 触发），保留展开状态。
    Q_INVOKABLE void refresh();

signals:
    void errorOccurred(const QString &message);

private:
    struct Row {
        Entry entry;
        int depth = 0;
        bool expanded = false;
        bool loaded = false;
    };

    void loadDir(const QString &path, bool forRefresh);
    void insertChildrenAfter(int parentRow, const QString &dirPath, int parentDepth);
    void collapseAt(int row);
    void rebuildRows();
    void scheduleRebuild();
    [[nodiscard]] int rowOfPath(const QString &path) const;

    IdeWindowSession *m_client = nullptr;
    QString m_root;
    QHash<QString, QVector<Entry>> m_cache;
    QSet<QString> m_expanded;
    QSet<QString> m_loading;
    QSet<QString> m_pendingRefresh;
    bool m_rebuildScheduled = false;
    QVector<Row> m_rows;
};

}  // namespace quickidea
