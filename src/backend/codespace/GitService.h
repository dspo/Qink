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

private:
    static QString gitExe();
    // 在 workDir 跑 git args，阻塞等结束（线程池内调用）；{ok, stdout, stderr, exitCode}
    static QVariantMap run(const QString &workDir, const QStringList &args, int timeoutMs = 8000);
};
