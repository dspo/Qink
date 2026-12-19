#include "vcs_client.h"

#include <QJsonValue>
#include <utility>

namespace quickidea {

namespace {

[[nodiscard]] QJsonValue optionalString(const QString &value) {
    return value.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(value);
}

[[nodiscard]] QJsonArray pathArray(const QStringList &paths) {
    QJsonArray array;
    for (const QString &path : paths) {
        array.append(path);
    }
    return array;
}

[[nodiscard]] QJsonObject defaultLogQuery() {
    return QJsonObject{
        {QStringLiteral("speedSearch"), QJsonValue::Null},
        {QStringLiteral("searchFields"), QJsonArray{}},
        {QStringLiteral("seek"), QJsonValue::Null},
        {QStringLiteral("retainUntil"), QJsonValue::Null},
        {QStringLiteral("branch"), QJsonValue::Null},
        {QStringLiteral("path"), QJsonValue::Null},
        {QStringLiteral("paths"), QJsonArray{}},
        {QStringLiteral("follow"), false},
        {QStringLiteral("author"), QJsonValue::Null},
        {QStringLiteral("text"), QJsonValue::Null},
        {QStringLiteral("skip"), 0},
        {QStringLiteral("limit"), 50},
    };
}

[[nodiscard]] QJsonObject defaultCommitOptions() {
    return QJsonObject{
        {QStringLiteral("amend"), false},
        {QStringLiteral("signOff"), false},
        {QStringLiteral("author"), QJsonValue::Null},
        {QStringLiteral("runHooks"), true},
        {QStringLiteral("partial"), QJsonArray{}},
    };
}

}  // namespace

VcsClient::VcsClient(IdeWindowSession *client, QObject *parent)
    : QObject(parent), m_client(client) {}

bool VcsClient::checkAvailable(const QString &cmd, const Callback &cb) {
    if (m_client == nullptr || !m_client->ready()) {
        const QString message = QStringLiteral("后端未就绪，无法调用 %1").arg(cmd);
        if (cb) {
            cb(RpcResult::failure(-32000, message, QStringLiteral("unavailable")));
        }
        return false;
    }
    if (!m_client->commands().contains(cmd)) {
        const QString message = QStringLiteral("sidecar 缺少必需命令：%1").arg(cmd);
        emit errorOccurred(message);
        if (cb) {
            cb(RpcResult::failure(-32601, message, QStringLiteral("unavailable")));
        }
        return false;
    }
    return true;
}

bool VcsClient::invokeChecked(const QString &cmd, const QJsonObject &args, Callback cb) {
    Callback callback = std::move(cb);
    if (!checkAvailable(cmd, callback)) {
        return false;
    }
    return m_client->invoke(cmd, args, std::move(callback)) > 0;
}

qint64 VcsClient::status(Callback cb) {
    return invokeChecked(QStringLiteral("vcs_status"), {}, std::move(cb)) ? 1 : 0;
}

qint64 VcsClient::roots(Callback cb) {
    return invokeChecked(QStringLiteral("vcs_roots"), {}, std::move(cb)) ? 1 : 0;
}

qint64 VcsClient::branchInfo(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_branch_info"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stage(const QStringList &paths, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_stage"),
                         QJsonObject{{QStringLiteral("paths"), pathArray(paths)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::unstage(const QStringList &paths, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_unstage"),
                         QJsonObject{{QStringLiteral("paths"), pathArray(paths)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::discard(const QStringList &paths, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_discard"),
                         QJsonObject{{QStringLiteral("paths"), pathArray(paths)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::commit(const QString &repo, const QString &message, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_commit"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("message"), message},
                                     {QStringLiteral("options"), defaultCommitOptions()}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::log(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_log"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("query"), defaultLogQuery()}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::branches(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_branches"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stashes(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_stashes"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::checkout(const QString &repo, const QString &branch, bool create, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_checkout"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("branch"), branch},
                                     {QStringLiteral("create"), create},
                                     {QStringLiteral("options"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::createBranch(const QString &repo, const QString &name, bool checkoutNew,
                               Callback cb) {
    return invokeChecked(QStringLiteral("vcs_create_branch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("name"), name},
                                     {QStringLiteral("start"), QJsonValue::Null},
                                     {QStringLiteral("checkout"), checkoutNew}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::deleteBranch(const QString &repo, const QString &branch, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_delete_branch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("branch"), branch}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::renameBranch(const QString &repo, const QString &from, const QString &to,
                               Callback cb) {
    return invokeChecked(QStringLiteral("vcs_rename_branch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("from"), from},
                                     {QStringLiteral("to"), to}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::merge(const QString &repo, const QString &branch, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_merge"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("branch"), branch}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::rebase(const QString &repo, const QString &onto, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_rebase"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("onto"), onto}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stashPush(const QString &repo, const QString &message, bool includeUntracked,
                            Callback cb) {
    return invokeChecked(QStringLiteral("vcs_stash_push"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("message"), optionalString(message)},
                                     {QStringLiteral("includeUntracked"), includeUntracked},
                                     {QStringLiteral("keepIndex"), false}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stashApply(const QString &repo, int index, bool pop, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_stash_apply"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("index"), index},
                                     {QStringLiteral("pop"), pop},
                                     {QStringLiteral("reinstateIndex"), false},
                                     {QStringLiteral("branch"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stashDrop(const QString &repo, int index, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_stash_drop"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("index"), index}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::diffText(const QString &path, bool staged, Callback cb) {
    return invokeChecked(
               QStringLiteral("vcs_diff_text"),
               QJsonObject{{QStringLiteral("path"), path}, {QStringLiteral("staged"), staged}},
               std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::lineHunks(const QString &path, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_line_hunks"),
                         QJsonObject{{QStringLiteral("path"), path}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::fileAt(const QString &path, const QString &rev, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_file_at"),
                         QJsonObject{{QStringLiteral("path"), path},
                                     {QStringLiteral("rev"), optionalString(rev)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::diffHunks(const QString &oldText, const QString &newText, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_diff_hunks"),
                         QJsonObject{{QStringLiteral("oldText"), oldText},
                                     {QStringLiteral("newText"), newText}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::conflictVersions(const QString &path, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_conflict_versions"),
                         QJsonObject{{QStringLiteral("path"), path}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::diffWithWorktree(const QString &repo, const QString &rev, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_diff_with_worktree"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("rev"), rev}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::diffRevisions(const QString &repo, const QString &from, const QString &to,
                                Callback cb) {
    return invokeChecked(QStringLiteral("vcs_diff_revisions"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("from"), from},
                                     {QStringLiteral("to"), to}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::comparePaths(const QStringList &paths, const QString &revision, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_compare_paths"),
                         QJsonObject{{QStringLiteral("paths"), pathArray(paths)},
                                     {QStringLiteral("revision"), revision},
                                     {QStringLiteral("repositories"), QJsonValue::Null},
                                     {QStringLiteral("request"), 1}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::compareScope(const QStringList &paths, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_compare_scope"),
                         QJsonObject{{QStringLiteral("paths"), pathArray(paths)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::blame(const QString &path, const QString &text, const QString &revision,
                        Callback cb) {
    return invokeChecked(QStringLiteral("vcs_blame"),
                         QJsonObject{{QStringLiteral("path"), path},
                                     {QStringLiteral("text"), optionalString(text)},
                                     {QStringLiteral("revision"), optionalString(revision)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::blockHistory(const QString &path, const QString &text, const QJsonArray &lines,
                               Callback cb) {
    return invokeChecked(QStringLiteral("vcs_block_history"),
                         QJsonObject{{QStringLiteral("request"), 1},
                                     {QStringLiteral("path"), path},
                                     {QStringLiteral("text"), text},
                                     {QStringLiteral("lines"), lines}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::logRefs(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_log_refs"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::logUsers(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_log_users"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::openExternalLog(const QString &path, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_open_external_log"),
                         QJsonObject{{QStringLiteral("path"), path}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::logDetails(const QString &repo, const QString &revision, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_log_details"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("revision"), revision}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::logDetailsBatch(const QString &repo, const QStringList &revisions, Callback cb) {
    QJsonArray array;
    for (const QString &revision : revisions) {
        array.append(revision);
    }
    return invokeChecked(QStringLiteral("vcs_log_details_batch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("revisions"), array},
                                     {QStringLiteral("request"), 1}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::logIndex(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_log_index"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("request"), 1}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::revisionChildren(const QString &repo, const QString &revision, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_revision_children"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("revision"), revision},
                                     {QStringLiteral("directory"), QJsonValue::Null}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::revisionFiles(const QString &repo, const QString &revision, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_revision_files"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("revision"), revision}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::commitFiles(const QString &repo, const QString &commit, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_commit_files"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("commit"), commit}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::commitsChanges(const QString &repo, const QStringList &commits, Callback cb) {
    QJsonArray array;
    for (const QString &commit : commits) {
        array.append(commit);
    }
    return invokeChecked(QStringLiteral("vcs_commits_changes"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("commits"), array}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::addToIgnore(const QStringList &paths, const QString &destination, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_add_to_ignore"),
                         QJsonObject{{QStringLiteral("paths"), pathArray(paths)},
                                     {QStringLiteral("destination"), destination}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stagePatch(const QString &patch, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_stage_patch"),
                         QJsonObject{{QStringLiteral("patch"), patch}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::stageHunks(const QString &path, const QList<int> &hunks, Callback cb) {
    QJsonArray array;
    for (const int hunk : hunks) {
        array.append(hunk);
    }
    return invokeChecked(
               QStringLiteral("vcs_stage_hunks"),
               QJsonObject{{QStringLiteral("path"), path}, {QStringLiteral("hunks"), array}},
               std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::undoCommit(const QString &repo, const QString &commit, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_undo_commit"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("commit"), commit}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::restoreBranch(const QString &repo, const QJsonObject &deleted, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_restore_branch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("deleted"), deleted}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::init(const QString &dir, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_init"), QJsonObject{{QStringLiteral("dir"), dir}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::gitVersion(const QString &path, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_git_version"),
                         QJsonObject{{QStringLiteral("path"), path}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::detectedGit(Callback cb) {
    return invokeChecked(QStringLiteral("vcs_detected_git"), {}, std::move(cb)) ? 1 : 0;
}

qint64 VcsClient::configGet(const QString &repo, const QString &key, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_config_get"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("key"), key}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::createTag(const QString &repo, const QString &name, const QString &commit,
                            const QString &message, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_create_tag"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("name"), name},
                                     {QStringLiteral("commit"), optionalString(commit)},
                                     {QStringLiteral("message"), optionalString(message)},
                                     {QStringLiteral("force"), false}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::tags(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_tags"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::mergeWith(const QString &repo, const QStringList &branches, Callback cb) {
    QJsonArray array;
    for (const QString &branch : branches) {
        array.append(branch);
    }
    return invokeChecked(QStringLiteral("vcs_merge_with"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("branches"), array},
                                     {QStringLiteral("options"), QJsonObject{}}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::rebaseWith(const QString &repo, const QString &upstream, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_rebase_with"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("upstream"), upstream},
                                     {QStringLiteral("options"), QJsonObject{}}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::remotes(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_remotes"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::editRemote(const QString &repo, const QJsonObject &edit, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_edit_remote"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("edit"), edit}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::worktrees(const QString &repo, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_worktrees"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::addWorktree(const QString &repo, const QString &path, const QString &commitish,
                              bool newBranch, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_add_worktree"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("path"), path},
                                     {QStringLiteral("commitish"), optionalString(commitish)},
                                     {QStringLiteral("newBranch"), newBranch}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::removeWorktree(const QString &repo, const QString &path, bool force,
                                 Callback cb) {
    return invokeChecked(QStringLiteral("vcs_remove_worktree"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("path"), path},
                                     {QStringLiteral("force"), force}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::mergeBase(const QString &repo, const QString &a, const QString &b, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_merge_base"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("a"), a},
                                     {QStringLiteral("b"), b}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::createPatch(const QString &repo, const QJsonObject &source, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_create_patch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("source"), source}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::patchPreview(const QString &repo, const QString &patch, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_patch_preview"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("patch"), patch}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::applyPatch(const QString &repo, const QString &patch, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_apply_patch"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("patch"), patch}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::shelve(const QString &name, const QStringList &paths, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_shelve"),
                         QJsonObject{{QStringLiteral("name"), name},
                                     {QStringLiteral("paths"), pathArray(paths)}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::shelves(Callback cb) {
    return invokeChecked(QStringLiteral("vcs_shelves"), {}, std::move(cb)) ? 1 : 0;
}

qint64 VcsClient::shelfRename(const QString &id, const QString &name, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_shelf_rename"),
                         QJsonObject{{QStringLiteral("id"), id}, {QStringLiteral("name"), name}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::shelfDiff(const QString &id, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_shelf_diff"), QJsonObject{{QStringLiteral("id"), id}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::shelfImport(const QString &repo, const QString &name, const QString &patch,
                              Callback cb) {
    return invokeChecked(QStringLiteral("vcs_shelf_import"),
                         QJsonObject{{QStringLiteral("repo"), optionalString(repo)},
                                     {QStringLiteral("name"), name},
                                     {QStringLiteral("patch"), patch}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::shelfPatch(const QString &id, const QString &path, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_shelf_patch"),
                         QJsonObject{{QStringLiteral("id"), id}, {QStringLiteral("path"), path}},
                         std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::changelistsLoad(Callback cb) {
    return invokeChecked(QStringLiteral("vcs_changelists_load"), {}, std::move(cb)) ? 1 : 0;
}

qint64 VcsClient::changelistsSave(const QJsonObject &changelists, Callback cb) {
    return invokeChecked(QStringLiteral("vcs_changelists_save"),
                         QJsonObject{{QStringLiteral("changelists"), changelists}}, std::move(cb))
               ? 1
               : 0;
}

qint64 VcsClient::writePatch(const QString &path, const QString &patch, Callback cb) {
    return invokeChecked(
               QStringLiteral("vcs_write_patch"),
               QJsonObject{{QStringLiteral("path"), path}, {QStringLiteral("patch"), patch}},
               std::move(cb))
               ? 1
               : 0;
}

}  // namespace quickidea
