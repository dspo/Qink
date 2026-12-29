#include "WorkspaceFileIndex.h"

#include <QByteArray>
#include <QDir>
#include <QFileInfo>
#include <QFileInfoList>
#include <QFutureWatcher>
#include <QProcess>
#include <QStringList>
#include <QVariantMap>
#include <QtConcurrent/QtConcurrentRun>
#include <utility>

#include "boundary/qt_ownership.h"
#include "suggest/SuggestSources.h"

// WorkspaceFileIndex 实现：worker 线程纯函数走查（git ls-files 或有界递归），
// QFutureWatcher 回 UI 线程整体重建；代际号丢弃迟到结果（root 变更即作废旧扫描）。

namespace steer::piano {
namespace {

constexpr int kMaxFiles = 20000;  // 走查/索引条数封顶（超大仓不吃满内存）
constexpr int kMaxDepth = 12;     // 递归深度封顶（相对 root 的目录层数）

// 走查跳过的非隐藏目录（隐藏目录以 '.' 前缀统一跳过；.venv 双保险）。
bool isSkippedDirName(const QString &name) {
    return name == QLatin1String("node_modules") || name == QLatin1String("build") ||
           name == QLatin1String("dist") || name == QLatin1String("target") ||
           name == QLatin1String(".venv");
}

// 有界递归走查（worker 线程；不触达 this）：深度优先、目录名剪枝，符号链接不跟
//（环防护）。隐藏目录/文件（'.' 前缀）一律不入——@ 补全不需要 .DS_Store 噪声。
void walkDir(const QString &dirPath, const QString &root, int depth, QStringList *out) {
    if (depth > kMaxDepth || out->size() >= kMaxFiles) return;
    const QFileInfoList entries = QDir(dirPath).entryInfoList(
        QDir::Files | QDir::Dirs | QDir::NoDotAndDotDot, QDir::DirsFirst | QDir::Name);
    for (const QFileInfo &entry : entries) {
        if (out->size() >= kMaxFiles) return;
        const QString name = entry.fileName();
        if (name.startsWith(QLatin1Char('.'))) continue;
        if (entry.isSymLink()) continue;
        if (entry.isDir()) {
            if (isSkippedDirName(name)) continue;
            walkDir(entry.absoluteFilePath(), root, depth + 1, out);
        } else if (entry.isFile()) {
            out->append(QDir(root).relativeFilePath(entry.absoluteFilePath()));
        }
    }
}

// worker 入口：返回相对 root 的 '/' 分隔路径（已排序，两形态同口径）。
QStringList scanWorkspace(const QString &root) {
    // git 探测 + 清单：一次子进程一发一收（无 shell、参数数组传递）；等待上限
    // 有界，超时按非仓库回落走查。QProcess 局部对象随 worker 函数栈销毁。
    QProcess probe;
    probe.setWorkingDirectory(root);
    probe.start(QStringLiteral("git"),
                {QStringLiteral("rev-parse"), QStringLiteral("--is-inside-work-tree")});
    const bool probeOk =
        probe.waitForStarted(3000) && probe.waitForFinished(10000) && probe.exitCode() == 0;
    if (probeOk && probe.readAllStandardOutput().trimmed() == QByteArrayLiteral("true")) {
        QProcess ls;
        ls.setWorkingDirectory(root);
        ls.start(QStringLiteral("git"),
                 {QStringLiteral("ls-files"), QStringLiteral("-co"),
                  QStringLiteral("--exclude-standard"), QStringLiteral("-z")});
        if (ls.waitForStarted(3000) && ls.waitForFinished(60000) && ls.exitCode() == 0) {
            QStringList files;
            const QByteArray raw = ls.readAllStandardOutput();
            for (const QByteArray &part : raw.split('\0')) {
                if (!part.isEmpty()) files.append(QString::fromUtf8(part));  // git 恒 '/' 分隔
            }
            files.sort();
            return files;
        }
    }
    QStringList files;
    walkDir(root, root, 0, &files);
    files.sort();
    return files;
}

}  // namespace

WorkspaceFileIndex::WorkspaceFileIndex(QObject *parent)
    : QAbstractListModel(parent), m_sources(boundary::qt::createQt<SuggestSources>(this)) {}

int WorkspaceFileIndex::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : static_cast<int>(m_relativePaths.size());
}

int WorkspaceFileIndex::count() const { return static_cast<int>(m_relativePaths.size()); }

QVariant WorkspaceFileIndex::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_relativePaths.size()) return {};
    const QString &rel = m_relativePaths.at(index.row());
    switch (role) {
        case static_cast<int>(Role::PathRole):
            return m_root + QLatin1Char('/') + rel;
        case static_cast<int>(Role::RelativePathRole):
            return rel;
        case static_cast<int>(Role::NameRole): {
            const qsizetype slash = rel.lastIndexOf(QLatin1Char('/'));
            return slash >= 0 ? rel.mid(slash + 1) : rel;
        }
        default:
            return {};
    }
}

QHash<int, QByteArray> WorkspaceFileIndex::roleNames() const {
    return {{static_cast<int>(Role::PathRole), QByteArrayLiteral("path")},
            {static_cast<int>(Role::RelativePathRole), QByteArrayLiteral("relativePath")},
            {static_cast<int>(Role::NameRole), QByteArrayLiteral("name")}};
}

QString WorkspaceFileIndex::rootDir() const { return m_root; }

bool WorkspaceFileIndex::ready() const { return m_ready; }

void WorkspaceFileIndex::setRootDir(const QString &rootDir) {
    if (rootDir == m_root) return;
    m_root = rootDir;
    emit rootDirChanged();
    ++m_generation;  // 在途扫描即刻作废
    beginResetModel();
    m_relativePaths.clear();
    m_rows.clear();
    endResetModel();
    emit countChanged();
    const auto setReady = [this](bool ready) {
        if (m_ready != ready) {
            m_ready = ready;
            emit readyChanged();
        }
    };
    if (rootDir.isEmpty()) {
        setReady(true);  // 清空即就绪（空集）
        return;
    }
    setReady(false);
    const int generation = m_generation;
    auto *watcher = boundary::qt::createQt<QFutureWatcher<QStringList>>(this);
    connect(watcher, &QFutureWatcher<QStringList>::finished, this, [this, watcher, generation] {
        const QStringList result = watcher->result();
        watcher->deleteLater();
        applyScanResult(generation, result);
    });
    // worker 只捕值（rootDir 串），不触达 this——ImageAttachment::normalize 同款。
    watcher->setFuture(
        QtConcurrent::run([rootDir]() -> QStringList { return scanWorkspace(rootDir); }));
}

void WorkspaceFileIndex::applyScanResult(const int generation, const QStringList &relativePaths) {
    if (generation != m_generation) return;  // 迟到结果：root 已变更，整包丢弃
    beginResetModel();
    m_relativePaths = relativePaths;
    buildRowCache();
    endResetModel();
    emit countChanged();
    if (!m_ready) {
        m_ready = true;
        emit readyChanged();
    }
}

// 行投影只在扫描结果落地时建一次（query 每键同步调用，两万文件的仓库不能每次
// 重建两万个 QVariantMap）；fileItemsFrom 的行形状：{label, detail}——label 即相对
// 路径（接受时回填文本），detail 给所属目录（顶层文件标「文件」）。
void WorkspaceFileIndex::buildRowCache() {
    m_rows.clear();
    m_rows.reserve(m_relativePaths.size());
    for (const QString &rel : m_relativePaths) {
        const qsizetype slash = rel.lastIndexOf(QLatin1Char('/'));
        m_rows.append(QVariantMap{
            {QStringLiteral("label"), rel},
            {QStringLiteral("detail"), slash > 0 ? rel.left(slash) : QStringLiteral("文件")},
        });
    }
}

QVariantList WorkspaceFileIndex::query(const QString &q, int cap) const {
    return m_sources->fileItemsFrom(m_rows, q, cap);
}

}  // namespace steer::piano
