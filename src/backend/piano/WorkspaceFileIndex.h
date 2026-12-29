#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QString>
#include <QVariantList>

#include "suggest/SuggestSources.h"

namespace steer::piano {

// 工作区文件索引（四期 @ 文件补全的真源，docs/piano-host.md §8）：rootDir 属性一设
// 即异步重建。git 仓库内用 `git ls-files -co --exclude-standard`（tracked +
// untracked-not-ignored，与编辑器「文件存在即可见」口径一致）；否则有界递归走查
//（跳隐藏目录与 node_modules/build/dist/target，20000 文件、12 层封顶）。行 =
// 相对 root 的路径；query(q, cap) 经 SuggestSources 的模糊内核出 fileItems 同形
// 条目，QML 直接喂 suggest 弹层。
//
// 线程：走查 / git 子进程在 worker 线程（QtConcurrent::run 纯函数，不触达
// this），QFutureWatcher 回 UI 线程整体重建模型——ImageAttachment::prepare 同款
// 纪律。root 在重建中变更时旧结果按代际号丢弃（迟到结果不落模型）。
class WorkspaceFileIndex : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT

    // 工作区根（绝对路径）。置值即触发异步重建；置空清空索引（ready 回 true、
    // 空集）；等值守卫发 rootChanged。
    Q_PROPERTY(QString rootDir READ rootDir WRITE setRootDir NOTIFY rootDirChanged)
    // 重建完成后 true（空集也算就绪）；重建中 false。
    Q_PROPERTY(bool ready READ ready NOTIFY readyChanged)
    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        PathRole = Qt::UserRole + 1,  // 绝对路径（root + '/' + 相对路径）
        RelativePathRole,             // 相对 root 路径（'/' 分隔；模糊匹配的 label）
        NameRole,                     // 文件名（basename）
    };
    Q_ENUM(Role)

    explicit WorkspaceFileIndex(QObject *parent = nullptr);

    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;

    [[nodiscard]] QString rootDir() const;
    void setRootDir(const QString &rootDir);
    [[nodiscard]] bool ready() const;
    [[nodiscard]] int count() const;

    // 模糊查询（SuggestSources::fileItemsFrom 同形：label/detail/icon/kind/
    // ranges/rich/score，score 降序、同分 label 升序；cap ≤ 0 取内核缺省 200）。
    // 纯读函数：只对当前索引行做投影，不改模型结构。
    [[nodiscard]] Q_INVOKABLE QVariantList query(const QString &q, int cap) const;

signals:
    void rootDirChanged();
    void readyChanged();
    void countChanged();

private:
    // worker 结果落模型（UI 线程）：代际号不匹配（root 已改/已清）即整包丢弃。
    void applyScanResult(int generation, const QStringList &relativePaths);
    // 相对路径 → fileItemsFrom 行投影（扫描结果落地时重建；query 只读）
    void buildRowCache();

    QString m_root;
    QStringList m_relativePaths;  // 相对 root 的 '/' 分隔路径（已排序）
    QVariantList m_rows;          // m_relativePaths 的行投影（query 的输入，随扫描重建）
    bool m_ready = true;          // 初始无索引即就绪（空集）
    int m_generation = 0;
    SuggestSources *const m_sources;  // 模糊排序内核宿主（父子对象，随本类析构）
};

}  // namespace steer::piano
