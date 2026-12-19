// VCS 命令客户端封装（QI-015）：对上游 openidea-server 的 vcs_* 命令做参数
// 组装、命令表校验与错误映射。只调用 commands 表里存在的命令；缺失命令时
// 回调失败并发出 errorOccurred；后端未就绪时仅回调 unavailable，不刷后台错误。
// 路径均为绝对路径（后端按项目/仓库解析）。
#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QList>
#include <QObject>
#include <QString>
#include <QStringList>
#include <functional>

#include "ide_window_session.h"

namespace quickidea {

class VcsClient : public QObject {
    Q_OBJECT

public:
    using Callback = std::function<void(const RpcResult &)>;

    explicit VcsClient(IdeWindowSession *client, QObject *parent = nullptr);

    [[nodiscard]] IdeWindowSession *client() const { return m_client; }

    qint64 status(Callback cb);
    qint64 roots(Callback cb);
    qint64 branchInfo(const QString &repo, Callback cb);
    qint64 stage(const QStringList &paths, Callback cb);
    qint64 unstage(const QStringList &paths, Callback cb);
    qint64 discard(const QStringList &paths, Callback cb);
    qint64 commit(const QString &repo, const QString &message, Callback cb);
    qint64 log(const QString &repo, Callback cb);
    qint64 branches(const QString &repo, Callback cb);
    qint64 stashes(const QString &repo, Callback cb);
    qint64 checkout(const QString &repo, const QString &branch, bool create, Callback cb);
    qint64 createBranch(const QString &repo, const QString &name, bool checkout, Callback cb);
    qint64 deleteBranch(const QString &repo, const QString &branch, Callback cb);
    qint64 renameBranch(const QString &repo, const QString &from, const QString &to, Callback cb);
    qint64 merge(const QString &repo, const QString &branch, Callback cb);
    qint64 rebase(const QString &repo, const QString &onto, Callback cb);
    qint64 stashPush(const QString &repo, const QString &message, bool includeUntracked,
                     Callback cb);
    qint64 stashApply(const QString &repo, int index, bool pop, Callback cb);
    qint64 stashDrop(const QString &repo, int index, Callback cb);
    qint64 diffText(const QString &path, bool staged, Callback cb);
    qint64 lineHunks(const QString &path, Callback cb);
    qint64 fileAt(const QString &path, const QString &rev, Callback cb);
    qint64 diffHunks(const QString &oldText, const QString &newText, Callback cb);
    qint64 conflictVersions(const QString &path, Callback cb);
    qint64 diffWithWorktree(const QString &repo, const QString &rev, Callback cb);
    qint64 diffRevisions(const QString &repo, const QString &from, const QString &to, Callback cb);
    qint64 comparePaths(const QStringList &paths, const QString &revision, Callback cb);
    qint64 compareScope(const QStringList &paths, Callback cb);
    // 其余 vcs_* 命令的类型化便捷封装（覆盖日志/修订/补丁/shelf/worktree 等）。
    qint64 blame(const QString &path, const QString &text, const QString &revision, Callback cb);
    qint64 blockHistory(const QString &path, const QString &text, const QJsonArray &lines,
                        Callback cb);
    qint64 logRefs(const QString &repo, Callback cb);
    qint64 logUsers(const QString &repo, Callback cb);
    qint64 openExternalLog(const QString &path, Callback cb);
    qint64 logDetails(const QString &repo, const QString &revision, Callback cb);
    qint64 logDetailsBatch(const QString &repo, const QStringList &revisions, Callback cb);
    qint64 logIndex(const QString &repo, Callback cb);
    qint64 revisionChildren(const QString &repo, const QString &revision, Callback cb);
    qint64 revisionFiles(const QString &repo, const QString &revision, Callback cb);
    qint64 commitFiles(const QString &repo, const QString &commit, Callback cb);
    qint64 commitsChanges(const QString &repo, const QStringList &commits, Callback cb);
    qint64 addToIgnore(const QStringList &paths, const QString &destination, Callback cb);
    qint64 stagePatch(const QString &patch, Callback cb);
    qint64 stageHunks(const QString &path, const QList<int> &hunks, Callback cb);
    qint64 undoCommit(const QString &repo, const QString &commit, Callback cb);
    qint64 restoreBranch(const QString &repo, const QJsonObject &deleted, Callback cb);
    qint64 init(const QString &dir, Callback cb);
    qint64 gitVersion(const QString &path, Callback cb);
    qint64 detectedGit(Callback cb);
    qint64 configGet(const QString &repo, const QString &key, Callback cb);
    qint64 createTag(const QString &repo, const QString &name, const QString &commit,
                     const QString &message, Callback cb);
    qint64 tags(const QString &repo, Callback cb);
    qint64 mergeWith(const QString &repo, const QStringList &branches, Callback cb);
    qint64 rebaseWith(const QString &repo, const QString &upstream, Callback cb);
    qint64 remotes(const QString &repo, Callback cb);
    qint64 editRemote(const QString &repo, const QJsonObject &edit, Callback cb);
    qint64 worktrees(const QString &repo, Callback cb);
    qint64 addWorktree(const QString &repo, const QString &path, const QString &commitish,
                       bool newBranch, Callback cb);
    qint64 removeWorktree(const QString &repo, const QString &path, bool force, Callback cb);
    qint64 mergeBase(const QString &repo, const QString &a, const QString &b, Callback cb);
    qint64 createPatch(const QString &repo, const QJsonObject &source, Callback cb);
    qint64 patchPreview(const QString &repo, const QString &patch, Callback cb);
    qint64 applyPatch(const QString &repo, const QString &patch, Callback cb);
    qint64 shelve(const QString &name, const QStringList &paths, Callback cb);
    qint64 shelves(Callback cb);
    qint64 shelfRename(const QString &id, const QString &name, Callback cb);
    qint64 shelfDiff(const QString &id, Callback cb);
    qint64 shelfImport(const QString &repo, const QString &name, const QString &patch, Callback cb);
    qint64 shelfPatch(const QString &id, const QString &path, Callback cb);
    qint64 changelistsLoad(Callback cb);
    qint64 changelistsSave(const QJsonObject &changelists, Callback cb);
    qint64 writePatch(const QString &path, const QString &patch, Callback cb);

signals:
    void errorOccurred(const QString &message);

private:
    bool checkAvailable(const QString &cmd, const Callback &cb);
    bool invokeChecked(const QString &cmd, const QJsonObject &args, Callback cb);

    IdeWindowSession *m_client = nullptr;
};

}  // namespace quickidea
