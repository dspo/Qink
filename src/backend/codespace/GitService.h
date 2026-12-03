#pragma once

#include <QString>
#include <QVariantMap>

// Git 只读视图的后端：git CLI 包装（clean-room，权威数据源是 git 本身）。
// 静态方法、只产出值——供 CodespaceBridge::runFs 的线程池任务值捕获调用，
// 不触达桥 this（同 fs 任务的 D-101 纪律）。本期：status（徽标+分支）/
// diff（预览）/ log（文件历史）；blame/log 图/提交/changelists 留后续 PR。
class GitService {
public:
    // git status --porcelain=v2 -z --branch → {ok, isRepo, branch, repoTop,
    // files:[{path(绝对), status, index, worktree, staged}]}。非仓库 isRepo:false。
    static QVariantMap status(const QString &root);
    // git diff [--cached] -- path → {ok, diff}（未跟踪文件 diff 为空）
    static QVariantMap diff(const QString &root, const QString &path, bool staged);
    // git log -n limit [-- path] → {ok, commits:[{hash, author, date, subject}]}
    // path 空 = 仓库 log；非空 = 文件历史
    static QVariantMap log(const QString &root, const QString &path, int limit);
    // git blame --porcelain -- path → {ok, lines:[{line, hash, author, date, summary}]}
    static QVariantMap blame(const QString &root, const QString &path);
    // git show --format= <hash> -- path → {ok, diff}（某提交对某文件的 diff）
    static QVariantMap show(const QString &root, const QString &hash, const QString &path);
    // 提交工作流（写侧，仅暂存区 + 附加式提交，不碰工作树、无 amend/force）：
    // git add -- paths → {ok}；git restore --staged -- paths → {ok}
    static QVariantMap stage(const QString &root, const QStringList &paths);
    static QVariantMap unstage(const QString &root, const QStringList &paths);
    // git commit -m message（仅提交已暂存）→ {ok, hash}；空 message/无暂存拒绝
    static QVariantMap commit(const QString &root, const QString &message);

private:
    static QString gitExe();
    // 在 workDir 跑 git args，阻塞等结束（线程池内调用）；{ok, stdout, stderr, exitCode}
    static QVariantMap run(const QString &workDir, const QStringList &args, int timeoutMs = 8000);
};
