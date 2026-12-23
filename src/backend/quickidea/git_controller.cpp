#include "git_controller.h"

#include <quickmirror/view/decorations.h>
#include <quickmirror/view/editor_view.h>

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFutureWatcher>
#include <QJsonObject>
#include <QJsonValue>
#include <QSaveFile>
#include <QSet>
#include <QtConcurrent>
#include <algorithm>
#include <utility>

#include "boundary/qt_ownership.h"
#include "vcs_client.h"

namespace quickidea {

namespace {

constexpr qint64 kTextReadLimit = qint64{2} * 1024 * 1024;
constexpr qint64 kBinarySniffBytes = 8192;

enum class FileReadStatus {
    Ok,
    Missing,
    TooLarge,
    Binary,
    OpenFailed,
};

struct FileReadOutcome {
    QString text;
    QString error;
    FileReadStatus status = FileReadStatus::Ok;
};

bool copyPathOverwrite(const QString &source, const QString &dest, QString *error) {
    const QFileInfo sourceInfo(source);
    if (!sourceInfo.exists()) {
        *error = QStringLiteral("源路径不存在：%1").arg(source);
        return false;
    }
    if (sourceInfo.isDir()) {
        if (!QDir().mkpath(dest)) {
            *error = QStringLiteral("无法创建目录：%1").arg(dest);
            return false;
        }
        const QDir sourceDir(source);
        const QFileInfoList entries = sourceDir.entryInfoList(
            QDir::AllEntries | QDir::NoDotAndDotDot | QDir::Hidden | QDir::System);
        return std::ranges::all_of(entries, [&](const QFileInfo &entry) {
            return copyPathOverwrite(entry.absoluteFilePath(),
                                     QDir(dest).filePath(entry.fileName()), error);
        });
    }
    const QFileInfo destInfo(dest);
    if (!QDir().mkpath(destInfo.absolutePath())) {
        *error = QStringLiteral("无法创建目标目录：%1").arg(destInfo.absolutePath());
        return false;
    }
    if (destInfo.exists() && !QFile::remove(dest)) {
        *error = QStringLiteral("无法覆盖目标文件：%1").arg(dest);
        return false;
    }
    if (!QFile::copy(source, dest)) {
        *error = QStringLiteral("无法复制文件到：%1").arg(dest);
        return false;
    }
    return true;
}

[[nodiscard]] FileReadOutcome readFileLimited(const QString &path) {
    const QFileInfo info(path);
    if (!info.exists() || !info.isFile()) {
        // 已删除文件 / 目录比较的缺失一侧是正常情况：视为空文本，不报错误。
        return {QString(), QString(), FileReadStatus::Missing};
    }
    if (info.size() > kTextReadLimit) {
        return {QString(), QString(), FileReadStatus::TooLarge};
    }
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        return {QString(), file.errorString(), FileReadStatus::OpenFailed};
    }
    QByteArray bytes = file.read(kBinarySniffBytes);
    if (bytes.contains('\0')) {
        return {QString(), QString(), FileReadStatus::Binary};
    }
    bytes += file.readAll();
    if (file.error() != QFileDevice::NoError) {
        return {QString(), file.errorString(), FileReadStatus::OpenFailed};
    }
    if (bytes.size() > kTextReadLimit) {
        return {QString(), QString(), FileReadStatus::TooLarge};
    }
    return {QString::fromUtf8(bytes), QString(), FileReadStatus::Ok};
}

[[nodiscard]] bool isChangedKind(const QString &kind) {
    return kind == QLatin1String("added") || kind == QLatin1String("modified");
}

[[nodiscard]] bool isOldChangedKind(const QString &kind) {
    return kind == QLatin1String("deleted") || kind == QLatin1String("modified");
}

// 生成统一 diff 文本（side-by-side 之外的统一视图数据；大文件退化为整段替换）。
[[nodiscard]] QString buildUnifiedDiff(const QString &oldText, const QString &newText) {
    if (oldText == newText) {
        return {};
    }
    const QStringList oldLines = oldText.split(QLatin1Char('\n'));
    const QStringList newLines = newText.split(QLatin1Char('\n'));
    QStringList out;
    out.append(QStringLiteral("--- a"));
    out.append(QStringLiteral("+++ b"));
    out.append(QStringLiteral("@@ -1,%1 +1,%2 @@").arg(oldLines.size()).arg(newLines.size()));
    const qsizetype product = oldLines.size() * newLines.size();
    if (product > 250000) {
        for (const QString &line : oldLines) {
            out.append(QStringLiteral("-") + line);
        }
        for (const QString &line : newLines) {
            out.append(QStringLiteral("+") + line);
        }
        return out.join(QLatin1Char('\n'));
    }
    const int n = static_cast<int>(oldLines.size());
    const int m = static_cast<int>(newLines.size());
    QVector<int> lcs(static_cast<qsizetype>(n + 1) * static_cast<qsizetype>(m + 1), 0);
    const auto at = [m](int i, int j) { return i * (m + 1) + j; };
    for (int i = n - 1; i >= 0; --i) {
        for (int j = m - 1; j >= 0; --j) {
            lcs[at(i, j)] = oldLines.at(i) == newLines.at(j)
                                ? lcs[at(i + 1, j + 1)] + 1
                                : std::max(lcs[at(i + 1, j)], lcs[at(i, j + 1)]);
        }
    }
    int i = 0;
    int j = 0;
    while (i < n && j < m) {
        if (oldLines.at(i) == newLines.at(j)) {
            out.append(QStringLiteral(" ") + oldLines.at(i));
            ++i;
            ++j;
        } else if (lcs[at(i + 1, j)] >= lcs[at(i, j + 1)]) {
            out.append(QStringLiteral("-") + oldLines.at(i));
            ++i;
        } else {
            out.append(QStringLiteral("+") + newLines.at(j));
            ++j;
        }
    }
    while (i < n) {
        out.append(QStringLiteral("-") + oldLines.at(i));
        ++i;
    }
    while (j < m) {
        out.append(QStringLiteral("+") + newLines.at(j));
        ++j;
    }
    return out.join(QLatin1Char('\n'));
}

}  // namespace

GitController::GitController(VcsClient *vcs, QObject *parent)
    : QObject(parent), m_vcs(vcs), m_changes(steer::boundary::qt::createQt<GitChangesModel>(this)) {
    if (m_vcs != nullptr) {
        connect(m_vcs, &VcsClient::errorOccurred, this, [this](const QString &message) {
            if (!message.isEmpty()) {
                setStatus(message);
            }
        });
    }
}

void GitController::setStatus(const QString &status) {
    if (m_statusText == status) {
        return;
    }
    m_statusText = status;
    emit statusTextChanged();
}

void GitController::handleError(const QString &prefix, const RpcResult &result) {
    setStatus({});
    emit errorOccurred(QStringLiteral("%1：%2").arg(prefix, result.error.message));
}

void GitController::setProjectRoot(const QString &root) {
    ++m_generation;
    if (m_progressChannel >= 0 && m_vcs != nullptr && m_vcs->client() != nullptr) {
        m_vcs->client()->closeChannel(m_progressChannel);
    }
    m_progressChannel = -1;
    const QString canonical = QFileInfo(root).canonicalFilePath();
    m_projectRoot = canonical.isEmpty() ? root : canonical;
    m_hasRepository = false;
    m_changes->clear();
    m_branchHead.clear();
    m_headCommit.clear();
    m_upstream.clear();
    m_ahead = 0;
    m_behind = 0;
    m_operation.clear();
    m_branches.clear();
    m_commits.clear();
    m_stashes.clear();
    m_compareFiles.clear();
    m_compareRoots.clear();
    m_compareRevision.clear();
    m_diffVisible = false;
    m_diffMergeEditable = false;
    m_pendingDiffParts = 0;
    m_conflictVisible = false;
    m_conflictPath.clear();
    m_conflictBase.clear();
    m_conflictOurs.clear();
    m_conflictTheirs.clear();
    m_conflictMerged.clear();
    m_conflictSidesReversed = false;
    m_directoryEntries.clear();
    m_directoryLeft.clear();
    m_directoryRight.clear();
    m_directoryProgress.clear();
    m_directoryCompareOpen = false;
    m_oversizedReadNotified = false;
    m_binaryReadNotified = false;
    m_mergeSourceRoot.clear();
    m_mergeDestRoot.clear();
    m_mergeRelPath.clear();
    m_commitDetailsVisible = false;
    m_commitDetailId.clear();
    m_commitDetailMessage.clear();
    m_commitFiles.clear();
    m_revisionFiles.clear();
    m_revisionFrom.clear();
    m_revisionTo.clear();
    setStatus({});
    emit statusChanged();
    emit branchesChanged();
    emit commitsChanged();
    emit stashesChanged();
    emit compareChanged();
    emit diffChanged();
    emit conflictChanged();
    emit commitDetailsChanged();
    emit revisionChanged();
    emit directoryCompareChanged();
}

void GitController::setIncludeUntracked(bool include) { m_includeUntracked = include; }

void GitController::refresh() {
    refreshStatus();
    refreshBranches();
    refreshLog();
    refreshStashes();
}

void GitController::refreshStatus() {
    if (m_vcs == nullptr || m_projectRoot.isEmpty()) {
        return;
    }
    ++m_statusRequestCount;
    const quint64 generation = m_generation;
    m_vcs->status([this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            const QString message = result.error.message;
            const QString lower = message.toLower();
            if (lower.contains(QStringLiteral("not a git repository")) ||
                message.contains(QStringLiteral("不是 git"))) {
                m_hasRepository = false;
                m_changes->clear();
            }
            setStatus(message);
            emit statusChanged();
            return;
        }
        m_hasRepository = true;
        m_changes->setFromJson(result.result.toArray());
        emit statusChanged();
    });
    m_vcs->branchInfo(repoArg(), [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok || !result.result.isObject()) {
            return;
        }
        const QJsonObject object = result.result.toObject();
        m_branchHead = object.value(QStringLiteral("head")).toString();
        m_headCommit = object.value(QStringLiteral("headCommit")).toString();
        m_upstream = object.value(QStringLiteral("upstream")).toString();
        m_ahead = object.value(QStringLiteral("ahead")).toInt();
        m_behind = object.value(QStringLiteral("behind")).toInt();
        m_operation = object.value(QStringLiteral("operation")).toString();
        emit statusChanged();
    });
}

void GitController::refreshBranches() {
    if (m_vcs == nullptr || m_projectRoot.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->branches(repoArg(), [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            return;
        }
        QVariantList list;
        for (const auto &value : result.result.toArray()) {
            if (!value.isObject()) {
                continue;
            }
            const QJsonObject object = value.toObject();
            QVariantMap map;
            map.insert(QStringLiteral("name"), object.value(QStringLiteral("name")).toString());
            map.insert(QStringLiteral("remote"), object.value(QStringLiteral("remote")).toBool());
            map.insert(QStringLiteral("current"), object.value(QStringLiteral("current")).toBool());
            map.insert(QStringLiteral("upstream"),
                       object.value(QStringLiteral("upstream")).toString());
            map.insert(QStringLiteral("ahead"), object.value(QStringLiteral("ahead")).toInt());
            map.insert(QStringLiteral("behind"), object.value(QStringLiteral("behind")).toInt());
            map.insert(QStringLiteral("commit"), object.value(QStringLiteral("commit")).toString());
            list.append(map);
        }
        m_branches = std::move(list);
        emit branchesChanged();
    });
}

void GitController::refreshLog() {
    if (m_vcs == nullptr || m_projectRoot.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->log(repoArg(), [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            return;
        }
        QVariantList list;
        for (const auto &value : result.result.toArray()) {
            if (!value.isObject()) {
                continue;
            }
            const QJsonObject object = value.toObject();
            QVariantMap map;
            map.insert(QStringLiteral("id"), object.value(QStringLiteral("id")).toString());
            map.insert(QStringLiteral("shortId"),
                       object.value(QStringLiteral("shortId")).toString());
            map.insert(QStringLiteral("summary"),
                       object.value(QStringLiteral("summary")).toString());
            map.insert(QStringLiteral("author"), object.value(QStringLiteral("author")).toString());
            map.insert(QStringLiteral("timeMs"), object.value(QStringLiteral("timeMs")).toDouble());
            QStringList refs;
            for (const auto &ref : object.value(QStringLiteral("refs")).toArray()) {
                refs.append(ref.toString());
            }
            map.insert(QStringLiteral("refs"), refs.join(QStringLiteral(", ")));
            map.insert(QStringLiteral("message"),
                       object.value(QStringLiteral("message")).toString());
            QVariantList parents;
            for (const auto &parent : object.value(QStringLiteral("parents")).toArray()) {
                parents.append(parent.toString());
            }
            map.insert(QStringLiteral("parents"), parents);
            list.append(map);
        }
        // 多分支 lane 图布局（从新到旧维护每 lane 期望的提交，处理分叉/合并）。
        QVector<QString> lanes;
        QVariantList arranged;
        for (const QVariant &value : list) {
            QVariantMap map = value.toMap();
            const QString id = map.value(QStringLiteral("id")).toString();
            const QStringList parents = map.value(QStringLiteral("parents")).toStringList();
            int lane = static_cast<int>(lanes.indexOf(id));
            if (lane < 0) {
                lane = static_cast<int>(lanes.indexOf(QString()));
                if (lane < 0) {
                    lane = static_cast<int>(lanes.size());
                    lanes.append(id);
                } else {
                    lanes[lane] = id;
                }
            }
            const QVector<QString> before = lanes;
            QVector<QString> after = lanes;
            after[lane].clear();
            QVariantList edges;
            for (const QString &parent : parents) {
                if (parent.isEmpty()) {
                    continue;
                }
                int parentLane = static_cast<int>(after.indexOf(parent));
                if (parentLane < 0) {
                    parentLane = static_cast<int>(after.indexOf(QString()));
                    if (parentLane < 0) {
                        parentLane = static_cast<int>(after.size());
                        after.append(parent);
                    } else {
                        after[parentLane] = parent;
                    }
                }
                edges.append(QVariantMap{{QStringLiteral("from"), lane},
                                         {QStringLiteral("to"), parentLane}});
            }
            QSet<int> active;
            const int beforeCount = static_cast<int>(before.size());
            const int afterCount = static_cast<int>(after.size());
            for (int i = 0; i < beforeCount; ++i) {
                if (!before.at(i).isEmpty()) {
                    active.insert(i);
                }
            }
            for (int i = 0; i < afterCount; ++i) {
                if (!after.at(i).isEmpty()) {
                    active.insert(i);
                }
            }
            QVariantList activeLanes;
            QList<int> sortedActive = active.values();
            std::sort(sortedActive.begin(), sortedActive.end());
            for (const int index : sortedActive) {
                activeLanes.append(index);
            }
            map.insert(QStringLiteral("lane"), lane);
            map.insert(QStringLiteral("laneCount"), std::max({1, beforeCount, afterCount}));
            map.insert(QStringLiteral("activeLanes"), activeLanes);
            map.insert(QStringLiteral("edges"), edges);
            arranged.append(map);
            lanes = after;
        }
        m_commits = std::move(arranged);
        emit commitsChanged();
    });
}

void GitController::refreshStashes() {
    if (m_vcs == nullptr || m_projectRoot.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->stashes(repoArg(), [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            return;
        }
        QVariantList list;
        for (const auto &value : result.result.toArray()) {
            if (!value.isObject()) {
                continue;
            }
            const QJsonObject object = value.toObject();
            QVariantMap map;
            map.insert(QStringLiteral("index"), object.value(QStringLiteral("index")).toInt());
            map.insert(QStringLiteral("message"),
                       object.value(QStringLiteral("message")).toString());
            list.append(map);
        }
        m_stashes = std::move(list);
        emit stashesChanged();
    });
}

void GitController::runPaths(const QString &cmdPrefix, const QStringList &paths) {
    if (m_vcs == nullptr || paths.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    auto cb = [this, cmdPrefix, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(cmdPrefix, result);
            return;
        }
        refreshStatus();
    };
    if (cmdPrefix == QLatin1String("stage")) {
        m_vcs->stage(paths, std::move(cb));
    } else if (cmdPrefix == QLatin1String("unstage")) {
        m_vcs->unstage(paths, std::move(cb));
    } else if (cmdPrefix == QLatin1String("discard")) {
        m_vcs->discard(paths, std::move(cb));
    }
}

void GitController::stageRow(int row) {
    const GitChangesModel::Item *item = m_changes->itemAt(row);
    if (item != nullptr) {
        runPaths(QStringLiteral("stage"), {item->path});
    }
}

void GitController::unstageRow(int row) {
    const GitChangesModel::Item *item = m_changes->itemAt(row);
    if (item != nullptr) {
        runPaths(QStringLiteral("unstage"), {item->path});
    }
}

void GitController::discardRow(int row) {
    const GitChangesModel::Item *item = m_changes->itemAt(row);
    if (item != nullptr) {
        runPaths(QStringLiteral("discard"), {item->path});
    }
}

void GitController::discardPath(const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    runPaths(QStringLiteral("discard"), {path});
}

void GitController::stageAll() {
    QStringList paths;
    for (int i = 0; i < m_changes->count(); ++i) {
        const GitChangesModel::Item *item = m_changes->itemAt(i);
        if (item != nullptr && !item->path.isEmpty()) {
            paths.append(item->path);
        }
    }
    runPaths(QStringLiteral("stage"), paths);
}

void GitController::unstageAll() {
    QStringList paths;
    for (int i = 0; i < m_changes->count(); ++i) {
        const GitChangesModel::Item *item = m_changes->itemAt(i);
        if (item != nullptr && !item->staged.isEmpty()) {
            paths.append(item->path);
        }
    }
    runPaths(QStringLiteral("unstage"), paths);
}

void GitController::commit(const QString &message) {
    if (m_vcs == nullptr || message.trimmed().isEmpty()) {
        return;
    }
    setStatus(QStringLiteral("提交中…"));
    const quint64 generation = m_generation;
    m_vcs->commit(repoArg(), message, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        setStatus({});
        if (!result.ok) {
            handleError(QStringLiteral("提交失败"), result);
            emit commitFinished(false);
            return;
        }
        refresh();
        emit commitFinished(true);
    });
}

void GitController::readFileAsync(
    const QString &path, std::function<void(const QString &text, const QString &error)> callback) {
    auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<FileReadOutcome>>(this);
    connect(watcher, &QFutureWatcher<FileReadOutcome>::finished, this,
            [this, watcher, callback = std::move(callback)]() {
                const FileReadOutcome outcome = watcher->result();
                watcher->deleteLater();
                if (outcome.status == FileReadStatus::TooLarge && !m_oversizedReadNotified) {
                    m_oversizedReadNotified = true;
                    emit errorOccurred(QStringLiteral("文件超过 2MB，已跳过文本预览"));
                } else if (outcome.status == FileReadStatus::Binary && !m_binaryReadNotified) {
                    m_binaryReadNotified = true;
                    emit errorOccurred(QStringLiteral("二进制文件不可作为文本预览"));
                }
                if (callback) {
                    callback(outcome.text, outcome.error);
                }
            });
    watcher->setFuture(QtConcurrent::run([path]() { return readFileLimited(path); }));
}

void GitController::computeUnifiedDiffAsync(const QString &oldText, const QString &newText,
                                            std::function<void(const QString &unified)> callback) {
    auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<QString>>(this);
    connect(watcher, &QFutureWatcher<QString>::finished, this,
            [watcher, callback = std::move(callback)]() {
                const QString unified = watcher->result();
                watcher->deleteLater();
                if (callback) {
                    callback(unified);
                }
            });
    watcher->setFuture(
        QtConcurrent::run([oldText, newText]() { return buildUnifiedDiff(oldText, newText); }));
}

void GitController::checkoutBranch(const QString &name) {
    if (m_vcs == nullptr || name.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->checkout(repoArg(), name, false, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("切换分支失败"), result);
            return;
        }
        refresh();
    });
}

void GitController::createBranch(const QString &name) {
    if (m_vcs == nullptr || name.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->createBranch(repoArg(), name, true, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("创建分支失败"), result);
            return;
        }
        refresh();
    });
}

void GitController::deleteBranch(const QString &name) {
    if (m_vcs == nullptr || name.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->deleteBranch(repoArg(), name, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("删除分支失败"), result);
            return;
        }
        refreshBranches();
    });
}

void GitController::renameBranch(const QString &from, const QString &to) {
    if (m_vcs == nullptr || from.isEmpty() || to.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->renameBranch(repoArg(), from, to, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("重命名分支失败"), result);
            return;
        }
        refreshBranches();
    });
}

void GitController::mergeBranch(const QString &name) {
    if (m_vcs == nullptr || name.isEmpty()) {
        return;
    }
    setStatus(QStringLiteral("合并中…"));
    const quint64 generation = m_generation;
    m_vcs->merge(repoArg(), name, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        setStatus({});
        if (!result.ok) {
            handleError(QStringLiteral("合并失败"), result);
            return;
        }
        refresh();
    });
}

void GitController::rebaseOnto(const QString &name) {
    if (m_vcs == nullptr || name.isEmpty()) {
        return;
    }
    setStatus(QStringLiteral("变基中…"));
    const quint64 generation = m_generation;
    m_vcs->rebase(repoArg(), name, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        setStatus({});
        if (!result.ok) {
            handleError(QStringLiteral("变基失败"), result);
            return;
        }
        refresh();
    });
}

void GitController::stashPush(const QString &message) {
    if (m_vcs == nullptr) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->stashPush(repoArg(), message, m_includeUntracked,
                     [this, generation](const RpcResult &result) {
                         if (generation != m_generation) {
                             return;
                         }
                         if (!result.ok) {
                             handleError(QStringLiteral("暂存失败"), result);
                             return;
                         }
                         refresh();
                     });
}

void GitController::stashApply(int index, bool pop) {
    if (m_vcs == nullptr) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->stashApply(repoArg(), index, pop, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("应用 stash 失败"), result);
            return;
        }
        refresh();
    });
}

void GitController::stashDrop(int index) {
    if (m_vcs == nullptr) {
        return;
    }
    const quint64 generation = m_generation;
    m_vcs->stashDrop(repoArg(), index, [this, generation](const RpcResult &result) {
        if (generation != m_generation) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("删除 stash 失败"), result);
            return;
        }
        refreshStashes();
    });
}

void GitController::openDiff(const QString &path, bool staged) {
    if (m_vcs == nullptr || path.isEmpty()) {
        return;
    }
    const quint64 generation = m_generation;
    const int request = ++m_diffRequestCount;
    m_diffPath = path;
    m_diffStaged = staged;
    m_diffVisible = true;
    m_diffMergeEditable = false;
    m_diffTitle = QStringLiteral("%1%2").arg(QFileInfo(path).fileName(),
                                             staged ? QStringLiteral(" (暂存)") : QString());
    m_diffOldText.clear();
    m_diffNewText.clear();
    m_diffUnifiedText.clear();
    m_oldChangedLines.clear();
    m_newChangedLines.clear();
    emit diffChanged();

    readFileAsync(path,
                  [this, generation, request, path](const QString &text, const QString &error) {
                      if (generation != m_generation || request != m_diffRequestCount ||
                          m_diffPath != path || !m_diffVisible) {
                          return;
                      }
                      if (!error.isEmpty()) {
                          emit errorOccurred(QStringLiteral("读取工作区文件失败：%1").arg(error));
                      }
                      m_diffNewText = text;
                      emit diffChanged();
                  });
    m_vcs->diffText(path, staged, [this, generation, request, path](const RpcResult &result) {
        if (generation != m_generation || request != m_diffRequestCount || m_diffPath != path ||
            !m_diffVisible) {
            return;
        }
        if (result.ok) {
            m_diffUnifiedText = result.result.toString();
            emit diffChanged();
        }
    });
    m_vcs->fileAt(path, QStringLiteral("HEAD"),
                  [this, generation, request, path](const RpcResult &result) {
                      if (generation != m_generation || request != m_diffRequestCount ||
                          m_diffPath != path || !m_diffVisible) {
                          return;
                      }
                      if (result.ok) {
                          m_diffOldText = result.result.toString();
                          emit diffChanged();
                      }
                  });
    m_vcs->lineHunks(path, [this, generation, request, path](const RpcResult &result) {
        if (generation != m_generation || request != m_diffRequestCount || m_diffPath != path ||
            !m_diffVisible) {
            return;
        }
        if (!result.ok) {
            return;
        }
        applyHunksFromResult(result.result.toArray());
        emit diffChanged();
    });
}

void GitController::applyHunksFromResult(const QJsonArray &array) {
    QVector<int> oldLines;
    QVector<int> newLines;
    for (const auto &value : array) {
        if (!value.isObject()) {
            continue;
        }
        const QJsonObject object = value.toObject();
        const QString kind = object.value(QStringLiteral("kind")).toString();
        const int start = object.value(QStringLiteral("start")).toInt();
        const int lines = object.value(QStringLiteral("lines")).toInt();
        const int oldStart = object.value(QStringLiteral("oldStart")).toInt();
        const int oldLinesCount = object.value(QStringLiteral("oldLines")).toInt();
        if (isChangedKind(kind)) {
            for (int i = 0; i < std::max(1, lines); ++i) {
                newLines.append(start + i);
            }
        }
        if (isOldChangedKind(kind)) {
            for (int i = 0; i < std::max(1, oldLinesCount); ++i) {
                oldLines.append(oldStart + i);
            }
        }
    }
    m_oldChangedLines = std::move(oldLines);
    m_newChangedLines = std::move(newLines);
}

void GitController::finishRevisionDiff(int request) {
    if (m_vcs == nullptr) {
        emit diffChanged();
        return;
    }
    const quint64 generation = m_generation;
    const QString diffPath = m_diffPath;
    const QString oldText = m_diffOldText;
    const QString newText = m_diffNewText;
    computeUnifiedDiffAsync(
        oldText, newText, [this, generation, request, diffPath](const QString &unified) {
            if (generation != m_generation || request != m_diffRequestCount ||
                m_diffPath != diffPath || !m_diffVisible || m_vcs == nullptr) {
                return;
            }
            m_diffUnifiedText = unified;
            emit diffChanged();
            const QString currentOld = m_diffOldText;
            const QString currentNew = m_diffNewText;
            m_vcs->diffHunks(currentOld, currentNew,
                             [this, generation, request, diffPath](const RpcResult &result) {
                                 if (generation != m_generation || request != m_diffRequestCount ||
                                     m_diffPath != diffPath || !m_diffVisible) {
                                     return;
                                 }
                                 if (result.ok) {
                                     applyHunksFromResult(result.result.toArray());
                                     emit diffChanged();
                                 }
                             });
        });
}

void GitController::openRevisionDiff(const QString &path, const QString &from, const QString &to) {
    if (m_vcs == nullptr || path.isEmpty()) {
        return;
    }
    const int request = ++m_diffRequestCount;
    const quint64 generation = m_generation;
    m_diffPath = path;
    m_diffTitle = QStringLiteral("%1 (%2..%3)").arg(QFileInfo(path).fileName(), from, to);
    m_diffVisible = true;
    m_diffMergeEditable = false;
    m_diffOldText.clear();
    m_diffNewText.clear();
    m_diffUnifiedText.clear();
    m_oldChangedLines.clear();
    m_newChangedLines.clear();
    m_pendingDiffParts = 2;
    emit diffChanged();
    m_vcs->fileAt(path, from, [this, generation, request, path](const RpcResult &result) {
        if (generation != m_generation || request != m_diffRequestCount || m_diffPath != path ||
            !m_diffVisible) {
            return;
        }
        if (result.ok) {
            m_diffOldText = result.result.toString();
        }
        if (--m_pendingDiffParts <= 0) {
            finishRevisionDiff(request);
        } else {
            emit diffChanged();
        }
    });
    m_vcs->fileAt(path, to, [this, generation, request, path](const RpcResult &result) {
        if (generation != m_generation || request != m_diffRequestCount || m_diffPath != path ||
            !m_diffVisible) {
            return;
        }
        if (result.ok) {
            m_diffNewText = result.result.toString();
        }
        if (--m_pendingDiffParts <= 0) {
            finishRevisionDiff(request);
        } else {
            emit diffChanged();
        }
    });
}

void GitController::closeDiff() {
    ++m_diffRequestCount;
    if (!m_diffVisible) {
        return;
    }
    m_diffVisible = false;
    m_diffMergeEditable = false;
    emit diffChanged();
}

void GitController::saveMergedText(const QString &text) {
    if (m_diffPath.isEmpty() || !m_diffMergeEditable) {
        return;
    }
    const QString path = m_diffPath;
    const QByteArray bytes = text.toUtf8();
    auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<QString>>(this);
    connect(watcher, &QFutureWatcher<QString>::finished, this, [this, watcher, path]() {
        const QString error = watcher->result();
        watcher->deleteLater();
        if (!error.isEmpty()) {
            emit errorOccurred(QStringLiteral("保存合并结果失败：%1（%2）").arg(path, error));
            return;
        }
        refreshStatus();
    });
    watcher->setFuture(QtConcurrent::run([path, bytes]() -> QString {
        QSaveFile file(path);
        if (!file.open(QIODevice::WriteOnly)) {
            return file.errorString();
        }
        if (file.write(bytes) != bytes.size() || !file.commit()) {
            return file.errorString();
        }
        return {};
    }));
}

void GitController::applyDiffDecorations(QQuickItem *oldEditor, QQuickItem *newEditor) {
    auto *oldView = qobject_cast<quickmirror::view::EditorView *>(oldEditor);
    auto *newView = qobject_cast<quickmirror::view::EditorView *>(newEditor);
    if (oldView != nullptr) {
        std::vector<quickmirror::view::LineDecoration> lines;
        lines.reserve(static_cast<std::size_t>(m_oldChangedLines.size()));
        const QColor color = m_darkTheme ? QColor(120, 40, 40, 140) : QColor(255, 220, 220);
        for (const int line : m_oldChangedLines) {
            lines.push_back(quickmirror::view::LineDecoration{line, color});
        }
        oldView->setLineDecorations(QStringLiteral("diff"), std::move(lines));
    }
    if (newView != nullptr) {
        std::vector<quickmirror::view::LineDecoration> lines;
        lines.reserve(static_cast<std::size_t>(m_newChangedLines.size()));
        const QColor color = m_darkTheme ? QColor(40, 110, 55, 140) : QColor(220, 245, 220);
        for (const int line : m_newChangedLines) {
            lines.push_back(quickmirror::view::LineDecoration{line, color});
        }
        newView->setLineDecorations(QStringLiteral("diff"), std::move(lines));
    }
}

int GitController::firstChangedLine() const {
    for (const int line : m_newChangedLines) {
        if (line >= 0) {
            return line;
        }
    }
    return 0;
}

void GitController::loadConflictVersions(const QString &path) {
    if (m_vcs == nullptr || path.isEmpty()) {
        return;
    }
    const int request = ++m_conflictRequestCount;
    const quint64 generation = m_generation;
    m_vcs->conflictVersions(path, [this, path, generation, request](const RpcResult &result) {
        if (generation != m_generation || request != m_conflictRequestCount) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("读取冲突版本失败"), result);
            return;
        }
        const QJsonObject object = result.result.toObject();
        m_conflictPath = path;
        m_conflictBase = object.value(QStringLiteral("base")).toString();
        m_conflictOurs = object.value(QStringLiteral("ours")).toString();
        m_conflictTheirs = object.value(QStringLiteral("theirs")).toString();
        m_conflictMerged = object.value(QStringLiteral("merged")).toString();
        const QJsonValue sides = object.value(QStringLiteral("sides"));
        m_conflictSidesReversed =
            sides.isObject() && sides.toObject().value(QStringLiteral("reversed")).toBool();
        m_conflictVisible = true;
        emit conflictChanged();
    });
}

void GitController::resolveConflict(const QString &choice) {
    if (!m_conflictVisible) {
        return;
    }
    if (choice.isEmpty()) {
        // 取消：仅关闭冲突对话框，绝不把 MERGED 版本写回工作区。
        ++m_conflictRequestCount;
        m_conflictVisible = false;
        emit conflictChanged();
        return;
    }
    QString text = m_conflictMerged;
    if (choice == QLatin1String("ours")) {
        text = m_conflictOurs;
    } else if (choice == QLatin1String("theirs")) {
        text = m_conflictTheirs;
    } else if (choice == QLatin1String("both")) {
        text = m_conflictOurs + m_conflictTheirs;
    }
    const QString path = m_conflictPath;
    ++m_conflictRequestCount;
    m_conflictVisible = false;
    emit conflictChanged();
    emit conflictResolutionRequested(path, text);
}

void GitController::comparePaths(const QStringList &paths, const QString &revision) {
    if (m_vcs == nullptr) {
        return;
    }
    const int request = ++m_compareRequestCount;
    const quint64 generation = m_generation;
    m_compareRevision = revision;
    m_vcs->comparePaths(paths, revision, [this, generation, request](const RpcResult &result) {
        if (generation != m_generation || request != m_compareRequestCount) {
            return;
        }
        if (!result.ok) {
            handleError(QStringLiteral("比较失败"), result);
            return;
        }
        QVariantList files;
        QStringList rootsPerFile;
        const QJsonObject object = result.result.toObject();
        for (const auto &repoValue : object.value(QStringLiteral("repositories")).toArray()) {
            const QJsonObject repo = repoValue.toObject();
            const QString root = repo.value(QStringLiteral("root")).toString();
            for (const auto &fileValue : repo.value(QStringLiteral("files")).toArray()) {
                const QJsonObject file = fileValue.toObject();
                QVariantMap map;
                QString rel = file.value(QStringLiteral("path")).toString();
                map.insert(QStringLiteral("path"), rel);
                map.insert(QStringLiteral("kind"), file.value(QStringLiteral("kind")).toString());
                map.insert(QStringLiteral("oldPath"),
                           file.value(QStringLiteral("oldPath")).toString());
                map.insert(QStringLiteral("added"), file.value(QStringLiteral("added")).toInt());
                map.insert(QStringLiteral("removed"),
                           file.value(QStringLiteral("removed")).toInt());
                map.insert(QStringLiteral("root"), root);
                files.append(map);
                rootsPerFile.append(root);
            }
        }
        m_compareFiles = std::move(files);
        m_compareRoots = std::move(rootsPerFile);
        emit compareChanged();
    });
}

void GitController::openCompareFile(int index) {
    if (index < 0 || index >= m_compareFiles.size() || m_vcs == nullptr) {
        return;
    }
    const QVariantMap map = m_compareFiles.at(index).toMap();
    QString path = map.value(QStringLiteral("path")).toString();
    if (!QDir::isAbsolutePath(path)) {
        path = QDir(map.value(QStringLiteral("root")).toString()).filePath(path);
    }
    const int request = ++m_diffRequestCount;
    const quint64 generation = m_generation;
    m_diffPath = path;
    m_diffTitle = QStringLiteral("%1 (%2)").arg(QFileInfo(path).fileName(), m_compareRevision);
    m_diffVisible = true;
    m_diffMergeEditable = false;
    m_diffOldText.clear();
    m_diffNewText.clear();
    m_diffUnifiedText.clear();
    m_oldChangedLines.clear();
    m_newChangedLines.clear();
    m_pendingDiffParts = 0;
    emit diffChanged();
    readFileAsync(path, [this, generation, request, path](const QString &text,
                                                          const QString &error) {
        if (generation != m_generation || request != m_diffRequestCount || m_diffPath != path ||
            !m_diffVisible) {
            return;
        }
        if (!error.isEmpty()) {
            emit errorOccurred(QStringLiteral("读取工作区文件失败：%1").arg(error));
        }
        m_diffNewText = text;
        emit diffChanged();
        const QString newText = m_diffNewText;
        m_vcs->fileAt(
            path, m_compareRevision,
            [this, generation, request, path, newText](const RpcResult &result) {
                if (generation != m_generation || request != m_diffRequestCount ||
                    m_diffPath != path || !m_diffVisible) {
                    return;
                }
                if (result.ok) {
                    m_diffOldText = result.result.toString();
                }
                const QString oldText = m_diffOldText;
                computeUnifiedDiffAsync(
                    oldText, newText,
                    [this, generation, request, path, oldText](const QString &unified) {
                        if (generation != m_generation || request != m_diffRequestCount ||
                            m_diffPath != path || !m_diffVisible) {
                            return;
                        }
                        m_diffUnifiedText = unified;
                        emit diffChanged();
                        const QString currentNew = m_diffNewText;
                        m_vcs->diffHunks(
                            oldText, currentNew,
                            [this, generation, request, path](const RpcResult &hunkResult) {
                                if (generation != m_generation || request != m_diffRequestCount ||
                                    m_diffPath != path || !m_diffVisible) {
                                    return;
                                }
                                if (hunkResult.ok) {
                                    applyHunksFromResult(hunkResult.result.toArray());
                                    emit diffChanged();
                                }
                            });
                    });
            });
    });
}

void GitController::openCommitDetails(int row) {
    if (m_vcs == nullptr || row < 0 || row >= m_commits.size()) {
        return;
    }
    const QVariantMap commit = m_commits.at(row).toMap();
    m_commitDetailId = commit.value(QStringLiteral("id")).toString();
    m_commitDetailMessage = commit.value(QStringLiteral("message")).toString();
    m_commitFiles.clear();
    m_commitDetailsVisible = true;
    emit commitDetailsChanged();
    const quint64 generation = m_generation;
    const QString commitId = m_commitDetailId;
    m_vcs->logDetails(repoArg(), commitId, [this, generation, commitId](const RpcResult &result) {
        if (generation != m_generation || m_commitDetailId != commitId) {
            return;
        }
        if (result.ok && result.result.isObject()) {
            const QString message =
                result.result.toObject().value(QStringLiteral("message")).toString();
            if (!message.isEmpty()) {
                m_commitDetailMessage = message;
                emit commitDetailsChanged();
            }
        }
    });
    m_vcs->commitFiles(repoArg(), commitId, [this, generation, commitId](const RpcResult &result) {
        if (generation != m_generation || m_commitDetailId != commitId) {
            return;
        }
        if (!result.ok || !result.result.isArray()) {
            return;
        }
        QVariantList files;
        for (const auto &value : result.result.toArray()) {
            if (!value.isObject()) {
                continue;
            }
            const QJsonObject object = value.toObject();
            QVariantMap map;
            map.insert(QStringLiteral("path"), object.value(QStringLiteral("path")).toString());
            map.insert(QStringLiteral("kind"), object.value(QStringLiteral("kind")).toString());
            map.insert(QStringLiteral("oldPath"),
                       object.value(QStringLiteral("oldPath")).toString());
            files.append(map);
        }
        m_commitFiles = std::move(files);
        emit commitDetailsChanged();
    });
}

void GitController::closeCommitDetails() {
    if (!m_commitDetailsVisible) {
        return;
    }
    m_commitDetailsVisible = false;
    emit commitDetailsChanged();
}

void GitController::openCommitFile(int index) {
    if (index < 0 || index >= m_commitFiles.size() || m_commitDetailId.isEmpty()) {
        return;
    }
    QString path = m_commitFiles.at(index).toMap().value(QStringLiteral("path")).toString();
    if (!QDir::isAbsolutePath(path)) {
        path = QDir(m_projectRoot).filePath(path);
    }
    openRevisionDiff(path, m_commitDetailId + QStringLiteral("^"), m_commitDetailId);
}

void GitController::loadRevisionFiles(const QString &from, const QString &to) {
    if (m_vcs == nullptr || from.isEmpty() || to.isEmpty()) {
        return;
    }
    m_revisionFrom = from;
    m_revisionTo = to;
    m_revisionFiles.clear();
    emit revisionChanged();
    const quint64 generation = m_generation;
    const quint64 revisionToken = ++m_revisionRequestCounter;
    m_vcs->diffRevisions(
        repoArg(), from, to, [this, generation, revisionToken](const RpcResult &result) {
            if (generation != m_generation || revisionToken != m_revisionRequestCounter) {
                return;
            }
            if (!result.ok || !result.result.isArray()) {
                return;
            }
            QVariantList files;
            for (const auto &value : result.result.toArray()) {
                if (!value.isObject()) {
                    continue;
                }
                const QJsonObject object = value.toObject();
                QVariantMap map;
                map.insert(QStringLiteral("path"), object.value(QStringLiteral("path")).toString());
                map.insert(QStringLiteral("kind"), object.value(QStringLiteral("kind")).toString());
                map.insert(QStringLiteral("oldPath"),
                           object.value(QStringLiteral("oldPath")).toString());
                files.append(map);
            }
            m_revisionFiles = std::move(files);
            emit revisionChanged();
        });
}

void GitController::openRevisionFile(int index) {
    if (index < 0 || index >= m_revisionFiles.size()) {
        return;
    }
    QString path = m_revisionFiles.at(index).toMap().value(QStringLiteral("path")).toString();
    if (!QDir::isAbsolutePath(path)) {
        path = QDir(m_projectRoot).filePath(path);
    }
    openRevisionDiff(path, m_revisionFrom, m_revisionTo);
}

void GitController::closeRevisionFiles() {
    if (m_revisionFiles.isEmpty() && m_revisionFrom.isEmpty() && m_revisionTo.isEmpty()) {
        return;
    }
    m_revisionFiles.clear();
    m_revisionFrom.clear();
    m_revisionTo.clear();
    emit revisionChanged();
}

void GitController::applyUnifiedDiffDecorations(QQuickItem *editor) {
    auto *view = qobject_cast<quickmirror::view::EditorView *>(editor);
    if (view == nullptr) {
        return;
    }
    std::vector<quickmirror::view::LineDecoration> lines;
    const QStringList unified = m_diffUnifiedText.split(QLatin1Char('\n'));
    for (int i = 0; i < static_cast<int>(unified.size()); ++i) {
        const QString &line = unified.at(i);
        const QColor addColor = m_darkTheme ? QColor(40, 110, 55, 140) : QColor(220, 245, 220);
        const QColor delColor = m_darkTheme ? QColor(120, 40, 40, 140) : QColor(255, 220, 220);
        if (line.startsWith(QLatin1Char('+')) && !line.startsWith(QStringLiteral("+++"))) {
            lines.push_back(quickmirror::view::LineDecoration{i, addColor});
        } else if (line.startsWith(QLatin1Char('-')) && !line.startsWith(QStringLiteral("---"))) {
            lines.push_back(quickmirror::view::LineDecoration{i, delColor});
        }
    }
    view->setLineDecorations(QStringLiteral("diff-unified"), std::move(lines));
}

void GitController::compareDirectories(const QString &left, const QString &right) {
    if (m_vcs == nullptr || m_vcs->client() == nullptr || left.isEmpty() || right.isEmpty()) {
        return;
    }
    m_directoryLeft = left;
    m_directoryRight = right;
    m_directoryCompareOpen = true;
    m_directoryProgress = QStringLiteral("比较中…");
    m_directoryEntries.clear();
    emit directoryCompareChanged();
    const int request = ++m_fsRequestCounter;
    const quint64 generation = m_generation;
    if (m_progressChannel >= 0) {
        m_vcs->client()->closeChannel(m_progressChannel);
    }
    m_progressChannel =
        m_vcs->client()->openChannel([this, generation, request](const QJsonValue &data) {
            if (generation != m_generation || request != m_fsRequestCounter) {
                return;
            }
            m_directoryProgress =
                QStringLiteral("已扫描 %1 / 已比较 %2")
                    .arg(data.toObject().value(QStringLiteral("scanned")).toInt())
                    .arg(data.toObject().value(QStringLiteral("compared")).toInt());
            emit directoryCompareChanged();
        });
    const int progressChannel = m_progressChannel;
    m_vcs->client()->invoke(
        QStringLiteral("fs_compare_directories"),
        QJsonObject{
            {QStringLiteral("left"), left},
            {QStringLiteral("right"), right},
            {QStringLiteral("request"), request},
            {QStringLiteral("onProgress"), IdeWindowSession::channelArgument(progressChannel)}},
        [this, generation, progressChannel, request](const RpcResult &result) {
            if (m_progressChannel == progressChannel && m_vcs != nullptr &&
                m_vcs->client() != nullptr) {
                m_vcs->client()->closeChannel(progressChannel);
                m_progressChannel = -1;
            }
            if (generation != m_generation || request != m_fsRequestCounter) {
                return;
            }
            if (!result.ok) {
                m_directoryProgress = result.error.message;
                emit directoryCompareChanged();
                emit errorOccurred(QStringLiteral("目录比较失败：%1").arg(result.error.message));
                return;
            }
            QVariantList entries;
            for (const auto &value : result.result.toArray()) {
                if (!value.isObject()) {
                    continue;
                }
                const QJsonObject object = value.toObject();
                QVariantMap map;
                map.insert(QStringLiteral("path"), object.value(QStringLiteral("path")).toString());
                map.insert(QStringLiteral("status"),
                           object.value(QStringLiteral("status")).toString());
                map.insert(QStringLiteral("leftKind"),
                           object.value(QStringLiteral("leftKind")).toString());
                map.insert(QStringLiteral("rightKind"),
                           object.value(QStringLiteral("rightKind")).toString());
                entries.append(map);
            }
            m_directoryEntries = std::move(entries);
            m_directoryProgress = QStringLiteral("共 %1 项差异").arg(m_directoryEntries.size());
            emit directoryCompareChanged();
        });
}

void GitController::openDirectoryEntry(int index) {
    if (index < 0 || index >= m_directoryEntries.size()) {
        return;
    }
    const QVariantMap entry = m_directoryEntries.at(index).toMap();
    const QString rel = entry.value(QStringLiteral("path")).toString();
    const QString leftPath = QDir(m_directoryLeft).filePath(rel);
    const QString rightPath = QDir(m_directoryRight).filePath(rel);
    const int request = ++m_diffRequestCount;
    const quint64 generation = m_generation;
    m_mergeSourceRoot = m_directoryLeft;
    m_mergeDestRoot = m_directoryRight;
    m_mergeRelPath = rel;
    m_diffPath = rightPath;
    m_diffTitle = QStringLiteral("%1（左目录 ↔ 右目录）").arg(rel);
    m_diffVisible = true;
    m_diffMergeEditable = true;
    m_diffOldText.clear();
    m_diffNewText.clear();
    m_diffUnifiedText.clear();
    m_oldChangedLines.clear();
    m_newChangedLines.clear();
    m_pendingDiffParts = 0;
    emit diffChanged();
    struct ReadPair {
        int remaining = 2;
        QString left;
        QString right;
    };
    auto pair = std::make_shared<ReadPair>();
    const auto finishPair = [this, pair, generation, request, rightPath]() {
        if (generation != m_generation || request != m_diffRequestCount ||
            m_diffPath != rightPath || !m_diffVisible) {
            return;
        }
        if (pair->remaining > 0) {
            return;
        }
        m_diffOldText = pair->left;
        m_diffNewText = pair->right;
        emit diffChanged();
        const QString rightText = pair->right;
        const QString leftText = pair->left;
        computeUnifiedDiffAsync(
            leftText, rightText,
            [this, generation, request, rightPath, leftText](const QString &unified) {
                if (generation != m_generation || request != m_diffRequestCount ||
                    m_diffPath != rightPath || !m_diffVisible) {
                    return;
                }
                m_diffUnifiedText = unified;
                emit diffChanged();
                if (m_vcs != nullptr && m_vcs->client() != nullptr) {
                    m_vcs->client()->invoke(
                        QStringLiteral("vcs_diff_hunks"),
                        QJsonObject{{QStringLiteral("oldText"), leftText},
                                    {QStringLiteral("newText"), m_diffNewText}},
                        [this, generation, request, rightPath](const RpcResult &result) {
                            if (generation != m_generation || request != m_diffRequestCount ||
                                m_diffPath != rightPath || !m_diffVisible) {
                                return;
                            }
                            if (result.ok && result.result.isArray()) {
                                applyHunksFromResult(result.result.toArray());
                                emit diffChanged();
                            }
                        });
                }
            });
    };
    readFileAsync(leftPath, [this, pair, finishPair, generation, request, rightPath](
                                const QString &text, const QString &error) {
        if (generation != m_generation || request != m_diffRequestCount ||
            m_diffPath != rightPath || !m_diffVisible) {
            return;
        }
        if (!error.isEmpty()) {
            emit errorOccurred(QStringLiteral("读取目录左侧文件失败：%1").arg(error));
        }
        pair->left = text;
        --pair->remaining;
        finishPair();
    });
    readFileAsync(rightPath, [this, pair, finishPair, generation, request, rightPath](
                                 const QString &text, const QString &error) {
        if (generation != m_generation || request != m_diffRequestCount ||
            m_diffPath != rightPath || !m_diffVisible) {
            return;
        }
        if (!error.isEmpty()) {
            emit errorOccurred(QStringLiteral("读取目录右侧文件失败：%1").arg(error));
        }
        pair->right = text;
        --pair->remaining;
        finishPair();
    });
}

void GitController::mergeDirectoryEntry(int index, bool leftToRight) {
    if (index < 0 || index >= m_directoryEntries.size() || m_vcs == nullptr ||
        m_vcs->client() == nullptr) {
        return;
    }
    const QVariantMap entry = m_directoryEntries.at(index).toMap();
    const QString rel = entry.value(QStringLiteral("path")).toString();
    mergeDirectoryPath(rel, leftToRight, m_directoryLeft, m_directoryRight);
}

void GitController::mergeDirectoryPath(const QString &path, bool leftToRight,
                                       const QString &leftRoot, const QString &rightRoot) {
    if (path.isEmpty() || leftRoot.isEmpty() || rightRoot.isEmpty() || m_vcs == nullptr ||
        m_vcs->client() == nullptr) {
        return;
    }
    const QString sourceRoot = leftToRight ? leftRoot : rightRoot;
    const QString destRoot = leftToRight ? rightRoot : leftRoot;
    const int fsRequest = m_fsRequestCounter;
    const bool directoryCompareOpen = m_directoryCompareOpen;
    const QString compareLeft = m_directoryLeft;
    const QString compareRight = m_directoryRight;
    QString error;
    if (!copyPathOverwrite(QDir(sourceRoot).filePath(path), QDir(destRoot).filePath(path),
                           &error)) {
        emit errorOccurred(QStringLiteral("合并保存失败：%1").arg(error));
        return;
    }
    refreshStatus();
    if (!directoryCompareOpen || fsRequest != m_fsRequestCounter || !m_directoryCompareOpen ||
        m_directoryLeft != leftRoot || m_directoryRight != rightRoot || compareLeft != leftRoot ||
        compareRight != rightRoot) {
        return;
    }
    compareDirectories(leftRoot, rightRoot);
}

void GitController::runConfirmedAction(const QString &action, int index, const QString &name,
                                       const QString &path, const QString &leftRoot,
                                       const QString &rightRoot) {
    if (action == QLatin1String("discard")) {
        if (!path.isEmpty()) {
            discardPath(path);
        } else {
            discardRow(index);
        }
    } else if (action == QLatin1String("stashDrop")) {
        stashDrop(index);
    } else if (action == QLatin1String("stashPop")) {
        stashApply(index, true);
    } else if (action == QLatin1String("branchDelete")) {
        deleteBranch(name);
    } else if (action == QLatin1String("branchMerge")) {
        mergeBranch(name);
    } else if (action == QLatin1String("branchRebase")) {
        rebaseOnto(name);
    } else if (action == QLatin1String("dirMergeRight")) {
        mergeDirectoryPath(path, true, leftRoot, rightRoot);
    } else if (action == QLatin1String("dirMergeLeft")) {
        mergeDirectoryPath(path, false, leftRoot, rightRoot);
    }
}

void GitController::closeDirectoryCompare() {
    ++m_fsRequestCounter;
    const bool wasOpen = m_directoryCompareOpen;
    m_directoryCompareOpen = false;
    if (m_progressChannel >= 0 && m_vcs != nullptr && m_vcs->client() != nullptr) {
        m_vcs->client()->closeChannel(m_progressChannel);
    }
    m_progressChannel = -1;
    if (!wasOpen && m_directoryEntries.isEmpty() && m_directoryProgress.isEmpty()) {
        return;
    }
    m_directoryEntries.clear();
    m_directoryProgress.clear();
    emit directoryCompareChanged();
}

void GitController::closeCompare() {
    ++m_compareRequestCount;
    if (m_compareFiles.isEmpty()) {
        return;
    }
    m_compareFiles.clear();
    m_compareRoots.clear();
    emit compareChanged();
}

}  // namespace quickidea
