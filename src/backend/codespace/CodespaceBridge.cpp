#include "CodespaceBridge.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFileSystemWatcher>
#include <QFutureWatcher>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMimeDatabase>
#include <QSaveFile>
#include <QTimer>
#include <QtConcurrent>
#include <algorithm>

#include "ChangelistStore.h"
#include "GitService.h"
#include "boundary/qt_ownership.h"

namespace {
// 文本预览上限：超过即 tooLarge，页面改用 readRange 看头部（对齐上游 fs_probe 语义）
constexpr qint64 kTextLimit = qint64{2} * 1024 * 1024;
// 图片预览上限：base64 经 QWebChannel 投回，过大撑爆 IPC
constexpr qint64 kImageLimit = qint64{32} * 1024 * 1024;
// 二进制启发式：前 8KB 含 NUL 即视为二进制（与上游 text loading 同启发式）
constexpr qint64 kBinarySniff = 8192;

bool looksBinary(const QByteArray &head) { return head.contains('\0'); }

QByteArray readHead(const QString &abs, qint64 n) {
    QFile f(abs);
    if (!f.open(QIODevice::ReadOnly)) return {};
    return f.read(n);
}

QString toJson(const QVariantMap &map) {
    return QString::fromUtf8(
        QJsonDocument(QJsonObject::fromVariantMap(map)).toJson(QJsonDocument::Compact));
}

QStringList parsePaths(const QString &json) {
    QStringList out;
    const auto doc = QJsonDocument::fromJson(json.toUtf8());
    if (!doc.isArray()) return out;
    for (const auto &v : doc.array()) {
        if (v.isString()) out << v.toString();
    }
    return out;
}
}  // namespace

CodespaceBridge::CodespaceBridge(QObject *parent) : steer::host::SheetBridge(parent) {
    m_watcher = steer::boundary::qt::createQt<QFileSystemWatcher>(this);
    m_debounce = steer::boundary::qt::createQt<QTimer>(this);
    m_debounce->setSingleShot(true);
    m_debounce->setInterval(150);
    connect(m_debounce, &QTimer::timeout, this, [this] {
        if (m_pendingChanges.isEmpty()) return;
        m_pendingChanges.removeDuplicates();
        const QStringList changed = m_pendingChanges;
        m_pendingChanges.clear();
        QJsonArray arr;
        for (const auto &p : changed) arr.append(p);
        emit fsChanged(QString::fromUtf8(QJsonDocument(arr).toJson(QJsonDocument::Compact)));
    });
    const auto onChange = [this](const QString &path) {
        m_pendingChanges << path;
        m_debounce->start();
    };
    connect(m_watcher, &QFileSystemWatcher::directoryChanged, this, onChange);
    connect(m_watcher, &QFileSystemWatcher::fileChanged, this, onChange);
}

CodespaceBridge::~CodespaceBridge() = default;

void CodespaceBridge::setRoot(const QString &root) {
    QString expanded = root;
    if (expanded.startsWith(QLatin1String("~/"))) expanded = QDir::homePath() + expanded.mid(1);
    const QString canonical = QDir(expanded).canonicalPath();
    const QString next = canonical.isEmpty() ? QDir::cleanPath(expanded) : canonical;
    if (m_root == next) return;
    m_root = next;
    emit rootChanged();
}

void CodespaceBridge::setUiState(const QString &uiState) {
    if (m_uiState == uiState) return;
    m_uiState = uiState;
    emit uiStateChanged();
}

QString CodespaceBridge::resolveInside(const QString &path) const {
    if (m_root.isEmpty() || path.isEmpty()) return {};
    QString abs = QDir::isAbsolutePath(path) ? path : m_root + QLatin1Char('/') + path;
    abs = QDir::cleanPath(abs);
    // 存在的路径取 canonical（解析符号链接），防 symlink 逃逸；不存在取 clean 绝对路径
    const QFileInfo fi(abs);
    QString real = fi.exists() ? fi.canonicalFilePath() : abs;
    if (real == m_root) return real;
    if (!real.startsWith(m_root + QLatin1Char('/'))) return {};
    return real;
}

void CodespaceBridge::emitResponse(int id, const QVariantMap &result) {
    emit response(id, toJson(result));
}

void CodespaceBridge::request(int id, const QString &method, const QString &paramsJson) {
    const auto doc = QJsonDocument::fromJson(paramsJson.toUtf8());
    const QJsonObject params = doc.isObject() ? doc.object() : QJsonObject{};
    const QString path = params.value(QLatin1String("path")).toString();
    // git 方法：status 不需 path；log 的 path 可选（空=仓库 log）；diff 需 path
    if (method == QLatin1String("gitStatus")) {
        doGitStatus(id, m_root);
        return;
    }
    if (method == QLatin1String("gitLog")) {
        const QString logPath = path.isEmpty() ? QString() : resolveInside(path);
        if (!path.isEmpty() && logPath.isEmpty()) {
            emitResponse(id, {{"ok", false}, {"error", "path outside root or invalid"}});
            return;
        }
        doGitLog(id, m_root, logPath, params.value(QLatin1String("limit")).toInt(50));
        return;
    }
    // 提交工作流：stage/unstage 多路径逐个沙箱校验；commit 不需 path
    if (method == QLatin1String("gitStage") || method == QLatin1String("gitUnstage")) {
        QStringList abs;
        const QJsonArray arr = params.value(QLatin1String("paths")).toArray();
        for (const auto &v : arr) {
            const QString a = resolveInside(v.toString());
            if (a.isEmpty()) {
                emitResponse(id, {{"ok", false}, {"error", "path outside root or invalid"}});
                return;
            }
            abs << a;
        }
        if (abs.isEmpty()) {
            emitResponse(id, {{"ok", false}, {"error", "no paths"}});
            return;
        }
        if (method == QLatin1String("gitStage"))
            doGitStage(id, m_root, abs);
        else
            doGitUnstage(id, m_root, abs);
        return;
    }
    if (method == QLatin1String("gitCommit")) {
        doGitCommit(id, m_root, params.value(QLatin1String("message")).toString());
        return;
    }
    if (method == QLatin1String("gitCommitPaths")) {
        QStringList abs;
        const QJsonArray arr = params.value(QLatin1String("paths")).toArray();
        for (const auto &v : arr) {
            const QString a = resolveInside(v.toString());
            if (a.isEmpty()) {
                emitResponse(id, {{"ok", false}, {"error", "path outside root or invalid"}});
                return;
            }
            abs << a;
        }
        doGitCommitPaths(id, m_root, params.value(QLatin1String("message")).toString(), abs);
        return;
    }
    // changelists（应用层变更分组元数据，非 git）：list/create/rename/delete 不需 path；
    // assign 需 path 沙箱校验
    if (method == QLatin1String("changelists")) {
        doChangelists(id, m_root);
        return;
    }
    if (method == QLatin1String("changelistCreate")) {
        doChangelistCreate(id, m_root, params.value(QLatin1String("name")).toString());
        return;
    }
    if (method == QLatin1String("changelistRename")) {
        doChangelistRename(id, m_root, params.value(QLatin1String("id")).toString(),
                           params.value(QLatin1String("name")).toString());
        return;
    }
    if (method == QLatin1String("changelistDelete")) {
        doChangelistDelete(id, m_root, params.value(QLatin1String("id")).toString());
        return;
    }
    if (method == QLatin1String("changelistAssign")) {
        const QString clPath = resolveInside(params.value(QLatin1String("path")).toString());
        if (clPath.isEmpty()) {
            emitResponse(id, {{"ok", false}, {"error", "path outside root or invalid"}});
            return;
        }
        doChangelistAssign(id, m_root, clPath,
                           params.value(QLatin1String("changelistId")).toString());
        return;
    }
    if (method == QLatin1String("search")) {
        doSearch(id, m_root, params.value(QLatin1String("query")).toString(),
                 params.value(QLatin1String("regex")).toBool(),
                 params.value(QLatin1String("caseInsensitive")).toBool(),
                 params.value(QLatin1String("limit")).toInt(200));
        return;
    }
    if (method == QLatin1String("gitAmend")) {
        doGitAmend(id, m_root, params.value(QLatin1String("message")).toString(),
                   params.value(QLatin1String("noEdit")).toBool());
        return;
    }
    if (method == QLatin1String("gitReplace")) {
        QStringList abs;
        const QJsonArray arr = params.value(QLatin1String("paths")).toArray();
        for (const auto &v : arr) {
            const QString a = resolveInside(v.toString());
            if (a.isEmpty()) {
                emitResponse(id, {{"ok", false}, {"error", "path outside root or invalid"}});
                return;
            }
            abs << a;
        }
        doGitReplace(id, m_root, params.value(QLatin1String("query")).toString(),
                     params.value(QLatin1String("replacement")).toString(),
                     params.value(QLatin1String("regex")).toBool(),
                     params.value(QLatin1String("caseInsensitive")).toBool(), abs);
        return;
    }
    if (method == QLatin1String("gitRebase")) {
        QStringList todo;
        const QJsonArray arr = params.value(QLatin1String("todo")).toArray();
        for (const auto &v : arr) todo << v.toString();
        doGitRebase(id, m_root, params.value(QLatin1String("base")).toString(), todo);
        return;
    }
    const QString abs = resolveInside(path);
    if (abs.isEmpty()) {
        emitResponse(id, {{"ok", false}, {"error", "path outside root or invalid"}});
        return;
    }
    if (method == QLatin1String("gitDiff"))
        doGitDiff(id, m_root, abs, params.value(QLatin1String("staged")).toBool());
    else if (method == QLatin1String("gitStageHunk"))
        doGitStageHunk(id, m_root, abs, params.value(QLatin1String("hunk")).toString(),
                       params.value(QLatin1String("reverse")).toBool());
    else if (method == QLatin1String("gitBlame"))
        doGitBlame(id, m_root, abs);
    else if (method == QLatin1String("gitShow"))
        doGitShow(id, m_root, abs, params.value(QLatin1String("hash")).toString());
    else if (method == QLatin1String("readDir"))
        doReadDir(id, abs);
    else if (method == QLatin1String("readText"))
        doReadText(id, abs);
    else if (method == QLatin1String("probe"))
        doProbe(id, abs);
    else if (method == QLatin1String("readImage"))
        doReadImage(id, abs);
    else if (method == QLatin1String("readRange"))
        doReadRange(id, abs, params.value(QLatin1String("offset")).toVariant().toLongLong(),
                    params.value(QLatin1String("length")).toVariant().toLongLong());
    else if (method == QLatin1String("writeText"))
        doWriteText(id, abs, params.value(QLatin1String("text")).toString(),
                    params.value(QLatin1String("baseMtime")).toVariant().toLongLong(),
                    params.value(QLatin1String("force")).toBool());
    else
        emitResponse(id, {{"ok", false}, {"error", "unknown method: " + method}});
}

void CodespaceBridge::runFs(int id, const std::function<QVariantMap()> &work) {
    // 任务只捕值、不触达 this；QFutureWatcher 是桥的子对象，随桥析构销毁并
    // 自动断连——桥亡后在跑任务的结果无人接收，不触达悬空 this（D-101）。
    auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<QVariantMap>>(this);
    connect(watcher, &QFutureWatcher<QVariantMap>::finished, this, [this, watcher, id] {
        emitResponse(id, watcher->result());
        watcher->deleteLater();
    });
    watcher->setFuture(QtConcurrent::run(work));
}

void CodespaceBridge::doReadDir(int id, const QString &abs) {
    runFs(id, [abs] {
        QVariantMap result;
        QDir dir(abs);
        if (!dir.exists()) {
            result = {{"ok", false}, {"error", "not a directory"}};
        } else {
            QVariantList entries;
            const auto infos =
                dir.entryInfoList(QDir::AllEntries | QDir::NoDotAndDotDot | QDir::Hidden,
                                  QDir::DirsFirst | QDir::Name | QDir::IgnoreCase);
            for (const auto &fi : infos) {
                QString kind = fi.isSymLink() ? QStringLiteral("symlink")
                               : fi.isDir()   ? QStringLiteral("dir")
                                              : QStringLiteral("file");
                entries.append(QVariantMap{
                    {"name", fi.fileName()},
                    {"path", fi.absoluteFilePath()},
                    {"kind", kind},
                    {"size", fi.size()},
                    {"mtime", fi.lastModified().toMSecsSinceEpoch()},
                    {"hidden", fi.isHidden()},
                });
            }
            result = {{"ok", true}, {"entries", entries}};
        }
        return result;
    });
}

void CodespaceBridge::doProbe(int id, const QString &abs) {
    runFs(id, [abs] {
        const QFileInfo fi(abs);
        QVariantMap result;
        if (!fi.exists() || !fi.isFile()) {
            result = {{"ok", false}, {"error", "not a file"}};
        } else {
            const qint64 size = fi.size();
            result = {{"ok", true},
                      {"size", size},
                      {"binary", looksBinary(readHead(abs, kBinarySniff))},
                      {"tooLarge", size > kTextLimit}};
        }
        return result;
    });
}

void CodespaceBridge::doReadText(int id, const QString &abs) {
    runFs(id, [abs] {
        const QFileInfo fi(abs);
        QVariantMap result;
        if (!fi.exists() || !fi.isFile()) {
            result = {{"ok", false}, {"error", "not a file"}};
        } else {
            const qint64 size = fi.size();
            if (size > kTextLimit) {
                result = {{"ok", true}, {"tooLarge", true}, {"size", size}};
            } else if (looksBinary(readHead(abs, kBinarySniff))) {
                result = {{"ok", true}, {"binary", true}, {"size", size}};
            } else {
                QFile f(abs);
                if (!f.open(QIODevice::ReadOnly)) {
                    // exists→open 窗口（权限/TOCTOU 被删）当错误上报，不当空内容成功（D-102）
                    result = {{"ok", false}, {"error", "cannot open"}};
                } else {
                    QByteArray bytes = f.readAll();
                    const bool hasBom = bytes.startsWith("\xEF\xBB\xBF");
                    if (hasBom) bytes.remove(0, 3);
                    // 严格 UTF-8 校验：有损解码 roundtrip 不符即非 UTF-8（GBK/Latin-1 等），
                    // 归不可编辑态（binary），杜绝「读→改→存」静默转码破坏原字节（评审问题 1）。
                    // BOM 在 doWriteText 侧按磁盘现状保留，readText 只管剥除供显示
                    const QString decoded = QString::fromUtf8(bytes);
                    if (decoded.toUtf8() != bytes) {
                        result = {{"ok", true}, {"binary", true}, {"size", size}};
                    } else {
                        result = {{"ok", true},
                                  {"text", decoded},
                                  {"encoding", "utf-8"},
                                  {"size", size},
                                  {"mtime", fi.lastModified().toMSecsSinceEpoch()}};
                    }
                }
            }
        }
        return result;
    });
}

void CodespaceBridge::doReadImage(int id, const QString &abs) {
    runFs(id, [abs] {
        const QFileInfo fi(abs);
        QVariantMap result;
        if (!fi.exists() || !fi.isFile()) {
            result = {{"ok", false}, {"error", "not a file"}};
        } else if (fi.size() > kImageLimit) {
            result = {{"ok", false}, {"error", "image too large"}};
        } else {
            QFile f(abs);
            if (!f.open(QIODevice::ReadOnly)) {
                result = {{"ok", false}, {"error", "cannot open"}};
            } else {
                const QByteArray bytes = f.readAll();
                const QString mime = QMimeDatabase().mimeTypeForFile(abs).name();
                if (!mime.startsWith(QLatin1String("image/"))) {
                    result = {{"ok", false}, {"error", "not an image"}};
                } else {
                    const QString dataUrl = QLatin1String("data:") + mime +
                                            QLatin1String(";base64,") +
                                            QString::fromLatin1(bytes.toBase64());
                    result = {
                        {"ok", true}, {"dataUrl", dataUrl}, {"mime", mime}, {"size", fi.size()}};
                }
            }
        }
        return result;
    });
}

void CodespaceBridge::doReadRange(int id, const QString &abs, qint64 offset, qint64 length) {
    runFs(id, [abs, offset, length] {
        const QFileInfo fi(abs);
        QVariantMap result;
        if (!fi.exists() || !fi.isFile()) {
            result = {{"ok", false}, {"error", "not a file"}};
        } else {
            QFile f(abs);
            const qint64 total = fi.size();
            if (!f.open(QIODevice::ReadOnly)) {
                result = {{"ok", false}, {"error", "cannot open"}};
            } else {
                QByteArray bytes;
                if (f.seek(std::clamp(offset, static_cast<qint64>(0), total)))
                    bytes = f.read(std::clamp(length, static_cast<qint64>(0),
                                              static_cast<qint64>(1024 * 1024)));
                result = {{"ok", true},
                          {"data", QString::fromLatin1(bytes.toBase64())},
                          {"total", total}};
            }
        }
        return result;
    });
}

void CodespaceBridge::doWriteText(int id, const QString &abs, const QString &text, qint64 baseMtime,
                                  bool force) {
    runFs(id, [abs, text, baseMtime, force] {
        QVariantMap result;
        const QFileInfo fi(abs);
        // 冲突门：磁盘现 mtime（不存在计 0）与页面读取时的 baseMtime 不符即冲突，
        // force 跳过（用户选择覆盖）。mtime 粒度受文件系统限制（同秒速改可能漏检，v1 接受）
        const qint64 currentMtime = fi.exists() ? fi.lastModified().toMSecsSinceEpoch() : 0;
        if (!force && currentMtime != baseMtime) {
            result = {{"ok", false}, {"error", "conflict"}, {"mtime", currentMtime}};
            return result;
        }
        // QSaveFile 原子写（temp + rename），保留权限；失败不损原文件
        QSaveFile f(abs);
        if (!f.open(QIODevice::WriteOnly)) {
            result = {{"ok", false}, {"error", "cannot open for write"}};
            return result;
        }
        QByteArray bytes = text.toUtf8();
        // 保留既有 UTF-8 BOM（读磁盘头 3 字节），避免保存静默丢 BOM（评审问题 1）
        if (readHead(abs, 3).startsWith("\xEF\xBB\xBF")) bytes.prepend("\xEF\xBB\xBF");
        if (f.write(bytes) != bytes.size()) {
            result = {{"ok", false}, {"error", "write failed"}};
            return result;
        }
        if (!f.commit()) {
            result = {{"ok", false}, {"error", "commit failed"}};
            return result;
        }
        const QFileInfo after(abs);
        result = {{"ok", true},
                  {"mtime", after.lastModified().toMSecsSinceEpoch()},
                  {"size", after.size()}};
        return result;
    });
}

void CodespaceBridge::doGitStatus(int id, const QString &root) {
    runFs(id, [root] { return GitService::status(root); });
}

void CodespaceBridge::doGitDiff(int id, const QString &root, const QString &path, bool staged) {
    runFs(id, [root, path, staged] { return GitService::diff(root, path, staged); });
}

void CodespaceBridge::doGitLog(int id, const QString &root, const QString &path, int limit) {
    runFs(id, [root, path, limit] { return GitService::log(root, path, limit); });
}

void CodespaceBridge::doGitBlame(int id, const QString &root, const QString &path) {
    runFs(id, [root, path] { return GitService::blame(root, path); });
}

void CodespaceBridge::doGitShow(int id, const QString &root, const QString &path,
                                const QString &hash) {
    runFs(id, [root, path, hash] { return GitService::show(root, hash, path); });
}

void CodespaceBridge::doGitStage(int id, const QString &root, const QStringList &paths) {
    runFs(id, [root, paths] { return GitService::stage(root, paths); });
}

void CodespaceBridge::doGitUnstage(int id, const QString &root, const QStringList &paths) {
    runFs(id, [root, paths] { return GitService::unstage(root, paths); });
}

void CodespaceBridge::doGitCommit(int id, const QString &root, const QString &message) {
    runFs(id, [root, message] { return GitService::commit(root, message); });
}

void CodespaceBridge::doGitCommitPaths(int id, const QString &root, const QString &message,
                                       const QStringList &paths) {
    runFs(id, [root, message, paths] { return GitService::commitPaths(root, message, paths); });
}

void CodespaceBridge::doGitStageHunk(int id, const QString &root, const QString &path,
                                     const QString &hunk, bool reverse) {
    runFs(id,
          [root, path, hunk, reverse] { return GitService::stageHunk(root, path, hunk, reverse); });
}

void CodespaceBridge::doChangelists(int id, const QString &root) {
    runFs(id, [root] { return ChangelistStore::load(root); });
}

void CodespaceBridge::doChangelistCreate(int id, const QString &root, const QString &name) {
    runFs(id, [root, name] { return ChangelistStore::create(root, name); });
}

void CodespaceBridge::doChangelistRename(int id, const QString &root, const QString &clId,
                                         const QString &name) {
    runFs(id, [root, clId, name] { return ChangelistStore::rename(root, clId, name); });
}

void CodespaceBridge::doChangelistDelete(int id, const QString &root, const QString &clId) {
    runFs(id, [root, clId] { return ChangelistStore::remove(root, clId); });
}

void CodespaceBridge::doChangelistAssign(int id, const QString &root, const QString &path,
                                         const QString &clId) {
    runFs(id, [root, path, clId] { return ChangelistStore::assign(root, path, clId); });
}

void CodespaceBridge::doSearch(int id, const QString &root, const QString &query, bool regex,
                               bool caseInsensitive, int limit) {
    runFs(id, [root, query, regex, caseInsensitive, limit] {
        return GitService::search(root, query, regex, caseInsensitive, limit);
    });
}

void CodespaceBridge::doGitAmend(int id, const QString &root, const QString &message, bool noEdit) {
    runFs(id, [root, message, noEdit] { return GitService::amend(root, message, noEdit); });
}

void CodespaceBridge::doGitReplace(int id, const QString &root, const QString &query,
                                   const QString &replacement, bool regex, bool caseInsensitive,
                                   const QStringList &paths) {
    runFs(id, [root, query, replacement, regex, caseInsensitive, paths] {
        return GitService::replace(root, query, replacement, regex, caseInsensitive, paths);
    });
}

void CodespaceBridge::doGitRebase(int id, const QString &root, const QString &base,
                                  const QStringList &todo) {
    runFs(id, [root, base, todo] { return GitService::rebase(root, base, todo); });
}

void CodespaceBridge::watch(const QString &pathsJson) {
    const QStringList paths = parsePaths(pathsJson);
    QStringList toAdd;
    for (const auto &p : paths) {
        const QString abs = resolveInside(p);
        if (!abs.isEmpty() && QFileInfo::exists(abs) && !m_watcher->files().contains(abs) &&
            !m_watcher->directories().contains(abs))
            toAdd << abs;
    }
    if (!toAdd.isEmpty()) m_watcher->addPaths(toAdd);
}

void CodespaceBridge::unwatch(const QString &pathsJson) {
    const QStringList paths = parsePaths(pathsJson);
    QStringList toRemove;
    for (const auto &p : paths) {
        const QString abs = resolveInside(p);
        if (!abs.isEmpty()) toRemove << abs;
    }
    if (!toRemove.isEmpty()) m_watcher->removePaths(toRemove);
}
