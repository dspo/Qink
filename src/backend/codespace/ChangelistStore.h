#pragma once

#include <QString>
#include <QVariantMap>

// Changelists：IDEA 式变更分组（应用层元数据，git 无此概念）。把变更文件归入
// 命名分组，多任务并行不混提交。per-project 持久化于状态根
// <stateRoot>/codespace/<sha1(root)>/changelists.json（原子写）。
// default 分组恒在（不可删），未归类文件归 default。静态方法、只产出值，
// 供 CodespaceBridge::runFs 线程池值捕获调用（同 GitService 纪律）。
class ChangelistStore {
public:
    // → {ok, changelists:[{id,name}], assignments:{absPath:clId}}（缺省 default 恒在）
    static QVariantMap load(const QString &root);
    // 新建分组（name trim 非空）→ {ok, id}
    static QVariantMap create(const QString &root, const QString &name);
    // 重命名（含 default）→ {ok}
    static QVariantMap rename(const QString &root, const QString &id, const QString &name);
    // 删除分组（default 不可删；其文件归 default）→ {ok}
    static QVariantMap remove(const QString &root, const QString &id);
    // 归类文件到分组（changelistId=default 即取消归类）→ {ok}
    static QVariantMap assign(const QString &root, const QString &path,
                              const QString &changelistId);
};