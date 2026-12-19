// Git 控制器（QI-016 ~ QI-019）：状态/暂存/提交/分支/日志/stash、diff 数据与
// 变更行装饰、冲突三版本、目录/文件比较。所有操作经 VcsClient 命令表校验。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonArray>
#include <QObject>
#include <QQuickItem>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVector>
#include <functional>

#include "git_changes_model.h"
#include "ide_window_session.h"

namespace quickidea {

class VcsClient;

class GitController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("GitController 由 WorkbenchController 持有")
    Q_PROPERTY(quickidea::GitChangesModel *changes READ changes CONSTANT)
    Q_PROPERTY(bool hasRepository READ hasRepository NOTIFY statusChanged)
    Q_PROPERTY(QString branchHead READ branchHead NOTIFY statusChanged)
    Q_PROPERTY(QString headCommit READ headCommit NOTIFY statusChanged)
    Q_PROPERTY(QString upstream READ upstream NOTIFY statusChanged)
    Q_PROPERTY(int ahead READ ahead NOTIFY statusChanged)
    Q_PROPERTY(int behind READ behind NOTIFY statusChanged)
    Q_PROPERTY(QString operation READ operation NOTIFY statusChanged)
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusTextChanged)
    Q_PROPERTY(QVariantList branches READ branches NOTIFY branchesChanged)
    Q_PROPERTY(QVariantList commits READ commits NOTIFY commitsChanged)
    Q_PROPERTY(QVariantList stashes READ stashes NOTIFY stashesChanged)
    Q_PROPERTY(QVariantList compareFiles READ compareFiles NOTIFY compareChanged)
    Q_PROPERTY(bool diffVisible READ diffVisible NOTIFY diffChanged)
    Q_PROPERTY(bool diffMergeEditable READ diffMergeEditable NOTIFY diffChanged)
    Q_PROPERTY(QString diffTitle READ diffTitle NOTIFY diffChanged)
    Q_PROPERTY(QString diffPath READ diffPath NOTIFY diffChanged)
    Q_PROPERTY(QString diffOldText READ diffOldText NOTIFY diffChanged)
    Q_PROPERTY(QString diffNewText READ diffNewText NOTIFY diffChanged)
    Q_PROPERTY(QString diffUnifiedText READ diffUnifiedText NOTIFY diffChanged)
    Q_PROPERTY(bool conflictVisible READ conflictVisible NOTIFY conflictChanged)
    Q_PROPERTY(QString conflictPath READ conflictPath NOTIFY conflictChanged)
    Q_PROPERTY(QString conflictBase READ conflictBase NOTIFY conflictChanged)
    Q_PROPERTY(QString conflictOurs READ conflictOurs NOTIFY conflictChanged)
    Q_PROPERTY(QString conflictTheirs READ conflictTheirs NOTIFY conflictChanged)
    Q_PROPERTY(QString conflictMerged READ conflictMerged NOTIFY conflictChanged)
    Q_PROPERTY(bool conflictSidesReversed READ conflictSidesReversed NOTIFY conflictChanged)
    Q_PROPERTY(bool commitDetailsVisible READ commitDetailsVisible NOTIFY commitDetailsChanged)
    Q_PROPERTY(QString commitDetailId READ commitDetailId NOTIFY commitDetailsChanged)
    Q_PROPERTY(QString commitDetailMessage READ commitDetailMessage NOTIFY commitDetailsChanged)
    Q_PROPERTY(QVariantList commitFiles READ commitFiles NOTIFY commitDetailsChanged)
    Q_PROPERTY(QVariantList revisionFiles READ revisionFiles NOTIFY revisionChanged)
    Q_PROPERTY(QString revisionFrom READ revisionFrom NOTIFY revisionChanged)
    Q_PROPERTY(QString revisionTo READ revisionTo NOTIFY revisionChanged)
    Q_PROPERTY(QVariantList directoryEntries READ directoryEntries NOTIFY directoryCompareChanged)
    Q_PROPERTY(QString directoryProgress READ directoryProgress NOTIFY directoryCompareChanged)

public:
    explicit GitController(VcsClient *vcs, QObject *parent = nullptr);

    [[nodiscard]] GitChangesModel *changes() const { return m_changes; }
    [[nodiscard]] bool hasRepository() const { return m_hasRepository; }
    [[nodiscard]] QString branchHead() const { return m_branchHead; }
    [[nodiscard]] QString headCommit() const { return m_headCommit; }
    [[nodiscard]] QString upstream() const { return m_upstream; }
    [[nodiscard]] int ahead() const { return m_ahead; }
    [[nodiscard]] int behind() const { return m_behind; }
    [[nodiscard]] QString operation() const { return m_operation; }
    [[nodiscard]] QString statusText() const { return m_statusText; }
    [[nodiscard]] QVariantList branches() const { return m_branches; }
    [[nodiscard]] QVariantList commits() const { return m_commits; }
    [[nodiscard]] QVariantList stashes() const { return m_stashes; }
    [[nodiscard]] QVariantList compareFiles() const { return m_compareFiles; }
    [[nodiscard]] bool diffVisible() const { return m_diffVisible; }
    [[nodiscard]] bool diffMergeEditable() const { return m_diffMergeEditable; }
    void setDarkTheme(bool dark) { m_darkTheme = dark; }
    [[nodiscard]] QString diffTitle() const { return m_diffTitle; }
    [[nodiscard]] QString diffPath() const { return m_diffPath; }
    [[nodiscard]] QString diffOldText() const { return m_diffOldText; }
    [[nodiscard]] QString diffNewText() const { return m_diffNewText; }
    [[nodiscard]] QString diffUnifiedText() const { return m_diffUnifiedText; }
    [[nodiscard]] bool conflictVisible() const { return m_conflictVisible; }
    [[nodiscard]] QString conflictPath() const { return m_conflictPath; }
    [[nodiscard]] QString conflictBase() const { return m_conflictBase; }
    [[nodiscard]] QString conflictOurs() const { return m_conflictOurs; }
    [[nodiscard]] QString conflictTheirs() const { return m_conflictTheirs; }
    [[nodiscard]] QString conflictMerged() const { return m_conflictMerged; }
    [[nodiscard]] bool conflictSidesReversed() const { return m_conflictSidesReversed; }
    [[nodiscard]] QString projectRoot() const { return m_projectRoot; }
    [[nodiscard]] bool commitDetailsVisible() const { return m_commitDetailsVisible; }
    [[nodiscard]] QString commitDetailId() const { return m_commitDetailId; }
    [[nodiscard]] QString commitDetailMessage() const { return m_commitDetailMessage; }
    [[nodiscard]] QVariantList commitFiles() const { return m_commitFiles; }
    [[nodiscard]] QVariantList revisionFiles() const { return m_revisionFiles; }
    [[nodiscard]] QString revisionFrom() const { return m_revisionFrom; }
    [[nodiscard]] QString revisionTo() const { return m_revisionTo; }
    [[nodiscard]] QVariantList directoryEntries() const { return m_directoryEntries; }
    [[nodiscard]] QString directoryProgress() const { return m_directoryProgress; }

    void setProjectRoot(const QString &root);
    void setIncludeUntracked(bool include);
    [[nodiscard]] bool includeUntracked() const { return m_includeUntracked; }

    Q_INVOKABLE void refresh();
    Q_INVOKABLE void refreshStatus();
    Q_INVOKABLE void refreshBranches();
    Q_INVOKABLE void refreshLog();
    Q_INVOKABLE void refreshStashes();
    Q_INVOKABLE void stageRow(int row);
    Q_INVOKABLE void unstageRow(int row);
    Q_INVOKABLE void discardRow(int row);
    Q_INVOKABLE void discardPath(const QString &path);
    Q_INVOKABLE void stageAll();
    Q_INVOKABLE void unstageAll();
    Q_INVOKABLE void commit(const QString &message);
    Q_INVOKABLE void checkoutBranch(const QString &name);
    Q_INVOKABLE void createBranch(const QString &name);
    Q_INVOKABLE void deleteBranch(const QString &name);
    Q_INVOKABLE void renameBranch(const QString &from, const QString &to);
    Q_INVOKABLE void mergeBranch(const QString &name);
    Q_INVOKABLE void rebaseOnto(const QString &name);
    Q_INVOKABLE void stashPush(const QString &message);
    Q_INVOKABLE void stashApply(int index, bool pop);
    Q_INVOKABLE void stashDrop(int index);
    Q_INVOKABLE void openDiff(const QString &path, bool staged);
    Q_INVOKABLE void openRevisionDiff(const QString &path, const QString &from, const QString &to);
    Q_INVOKABLE void closeDiff();
    Q_INVOKABLE void saveMergedText(const QString &text);
    Q_INVOKABLE void applyDiffDecorations(QQuickItem *oldEditor, QQuickItem *newEditor);
    Q_INVOKABLE int firstChangedLine() const;
    Q_INVOKABLE void loadConflictVersions(const QString &path);
    Q_INVOKABLE void resolveConflict(const QString &choice);
    Q_INVOKABLE void comparePaths(const QStringList &paths, const QString &revision);
    Q_INVOKABLE void openCompareFile(int index);
    Q_INVOKABLE void closeCompare();
    Q_INVOKABLE void openCommitDetails(int row);
    Q_INVOKABLE void closeCommitDetails();
    Q_INVOKABLE void openCommitFile(int index);
    Q_INVOKABLE void loadRevisionFiles(const QString &from, const QString &to);
    Q_INVOKABLE void openRevisionFile(int index);
    Q_INVOKABLE void closeRevisionFiles();
    Q_INVOKABLE void applyUnifiedDiffDecorations(QQuickItem *editor);
    Q_INVOKABLE void compareDirectories(const QString &left, const QString &right);
    Q_INVOKABLE void openDirectoryEntry(int index);
    Q_INVOKABLE void mergeDirectoryEntry(int index, bool leftToRight);
    Q_INVOKABLE void mergeDirectoryPath(const QString &path, bool leftToRight,
                                        const QString &leftRoot, const QString &rightRoot);
    Q_INVOKABLE void runConfirmedAction(const QString &action, int index, const QString &name,
                                        const QString &path, const QString &leftRoot,
                                        const QString &rightRoot);
    Q_INVOKABLE void closeDirectoryCompare();

    // 测试探针。
    [[nodiscard]] int statusRequestCount() const { return m_statusRequestCount; }
    [[nodiscard]] int diffRequestCount() const { return m_diffRequestCount; }
    [[nodiscard]] int conflictRequestCount() const { return m_conflictRequestCount; }
    [[nodiscard]] int compareRequestCount() const { return m_compareRequestCount; }

signals:
    void statusChanged();
    void statusTextChanged();
    void branchesChanged();
    void commitsChanged();
    void stashesChanged();
    void compareChanged();
    void diffChanged();
    void conflictChanged();
    void commitDetailsChanged();
    void revisionChanged();
    void directoryCompareChanged();
    void conflictResolutionRequested(const QString &path, const QString &text);
    void commitFinished(bool ok);
    void errorOccurred(const QString &message);

private:
    void setStatus(const QString &status);
    void handleError(const QString &prefix, const RpcResult &result);
    void runPaths(const QString &cmdPrefix, const QStringList &paths);
    void applyHunksFromResult(const QJsonArray &array);
    void finishRevisionDiff(int request);
    void readFileAsync(const QString &path,
                       std::function<void(const QString &text, const QString &error)> callback);
    void computeUnifiedDiffAsync(const QString &oldText, const QString &newText,
                                 std::function<void(const QString &unified)> callback);
    [[nodiscard]] QString repoArg() const { return {}; }

    VcsClient *m_vcs = nullptr;
    GitChangesModel *m_changes = nullptr;
    QString m_projectRoot;
    bool m_hasRepository = false;
    QString m_branchHead;
    QString m_headCommit;
    QString m_upstream;
    int m_ahead = 0;
    int m_behind = 0;
    QString m_operation;
    QString m_statusText;
    QVariantList m_branches;
    QVariantList m_commits;
    QVariantList m_stashes;
    QVariantList m_compareFiles;
    QStringList m_compareRoots;

    bool m_diffVisible = false;
    bool m_diffMergeEditable = false;
    bool m_darkTheme = false;
    quint64 m_generation = 0;
    quint64 m_revisionRequestCounter = 0;
    QString m_diffTitle;
    QString m_diffPath;
    bool m_diffStaged = false;
    QString m_diffOldText;
    QString m_diffNewText;
    QString m_diffUnifiedText;
    QVector<int> m_oldChangedLines;
    QVector<int> m_newChangedLines;

    bool m_conflictVisible = false;
    QString m_conflictPath;
    QString m_conflictBase;
    QString m_conflictOurs;
    QString m_conflictTheirs;
    QString m_conflictMerged;
    bool m_conflictSidesReversed = false;

    bool m_includeUntracked = true;
    bool m_commitDetailsVisible = false;
    QString m_commitDetailId;
    QString m_commitDetailMessage;
    QVariantList m_commitFiles;
    QVariantList m_revisionFiles;
    QString m_revisionFrom;
    QString m_revisionTo;
    QString m_compareRevision;
    int m_pendingDiffParts = 0;
    QVariantList m_directoryEntries;
    QString m_directoryLeft;
    QString m_directoryRight;
    QString m_directoryProgress;
    bool m_directoryCompareOpen = false;
    bool m_oversizedReadNotified = false;
    bool m_binaryReadNotified = false;
    int m_fsRequestCounter = 0;
    int m_progressChannel = -1;
    QString m_mergeSourceRoot;
    QString m_mergeDestRoot;
    QString m_mergeRelPath;
    int m_statusRequestCount = 0;
    int m_diffRequestCount = 0;
    int m_conflictRequestCount = 0;
    int m_compareRequestCount = 0;
};

}  // namespace quickidea
