#include "quick_idea_controller.h"

#include <quickmirror/core/selection.h>
#include <quickmirror/core/text.h>
#include <quickmirror/view/shared_editor_state.h>

#include <QCoreApplication>
#include <QDateTime>
#include <QDesktopServices>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QFutureWatcher>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonValue>
#include <QKeyEvent>
#include <QKeySequence>
#include <QList>
#include <QPointer>
#include <QQmlEngine>
#include <QQuickItem>
#include <QQuickWindow>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QSignalBlocker>
#include <QUrl>
#include <QUuid>
#include <QVariantMap>
#include <QtConcurrent>
#include <algorithm>
#include <memory>
#include <utility>

#include "QuickIdeaEditorLayout.h"
#include "boundary/qt_ownership.h"
#include "changeset_json.h"
#include "completion_controller.h"
#include "completion_edit.h"
#include "file_tree_model.h"
#include "host/HostNotifier.h"
#include "host/SettingsStore.h"
#include "host/StateRoot.h"
#include "ide_server_host.h"
#include "ide_server_path.h"
#include "ide_window_session.h"
#include "insight_controller.h"
#include "lexical_highlighter.h"
#include "lsp_client.h"
#include "search_results_model.h"
#include "text_positions.h"
#include "vcs_client.h"

namespace quickidea {

namespace {

[[nodiscard]] QString canonicalOrAbsolute(const QString &path) {
    const QFileInfo info(path);
    const QString canonical = info.canonicalFilePath();
    return canonical.isEmpty() ? info.absoluteFilePath() : canonical;
}

// 轻量文档查询回调：绑定活动 EditorView 的 rope 查询（O(log N) / 行级），
// 避免各语言服务 controller 每键持有/比较整篇文本。
[[nodiscard]] std::shared_ptr<const DocumentQueries> makeDocumentQueriesForView(
    const QPointer<quickmirror::view::EditorView> &view) {
    auto queries = std::make_shared<DocumentQueries>();
    queries->length = [view]() -> int {
        return view.data() != nullptr ? view.data()->documentLength() : 0;
    };
    queries->lineColAt = [view](int offset) -> TextPosition {
        if (view.data() == nullptr) {
            return {};
        }
        const QPair<int, int> position = view.data()->lineColAt(offset);
        return TextPosition{position.first, position.second};
    };
    queries->offsetForPosition = [view](int line, int col) -> int {
        return view.data() != nullptr ? view.data()->offsetForPosition(line, col) : 0;
    };
    queries->lineTextAt = [view](int offset) -> QString {
        return view.data() != nullptr ? view.data()->lineTextAt(offset) : QString();
    };
    queries->wordPrefixAt = [view](int offset) -> QString {
        return view.data() != nullptr ? view.data()->wordPrefixAt(offset) : QString();
    };
    return queries;
}

[[nodiscard]] QJsonArray splitPatternList(const QString &text) {
    QJsonArray array;
    const QStringList parts = text.split(QLatin1Char(','), Qt::SkipEmptyParts);
    for (const QString &raw : parts) {
        const QString part = raw.trimmed();
        if (!part.isEmpty()) {
            array.append(part);
        }
    }
    return array;
}

struct ReplaceOutcome {
    QString text;
    int count = 0;
};

struct RecoveryWriteOutcome {
    bool ok = false;
    QString error;
};

[[nodiscard]] RecoveryWriteOutcome writeRecoveryFileBlocking(const QString &path,
                                                             const QString &text) {
    const QString target = path + QStringLiteral(".recovery");
    QSaveFile file(target);
    if (!file.open(QIODevice::WriteOnly)) {
        return {false, file.errorString()};
    }
    const QByteArray bytes = text.toUtf8();
    if (file.write(bytes) != bytes.size() || !file.commit()) {
        return {false, file.errorString()};
    }
    return {true, {}};
}

[[nodiscard]] ReplaceOutcome replaceAllText(const QString &text, const QString &pattern,
                                            const QString &replacement, bool caseSensitive,
                                            bool regex, bool wholeWord = false) {
    ReplaceOutcome outcome;
    outcome.text = text;
    if (pattern.isEmpty()) {
        return outcome;
    }
    const Qt::CaseSensitivity sensitivity = caseSensitive ? Qt::CaseSensitive : Qt::CaseInsensitive;
    if (wholeWord) {
        const QString escaped = regex ? pattern : QRegularExpression::escape(pattern);
        return replaceAllText(text, QStringLiteral("\\b(?:%1)\\b").arg(escaped), replacement,
                              caseSensitive, true, false);
    }
    if (!regex) {
        QString out;
        out.reserve(text.size());
        qsizetype pos = 0;
        for (;;) {
            const qsizetype index = text.indexOf(pattern, pos, sensitivity);
            if (index < 0) {
                break;
            }
            out += QStringView(text).mid(pos, index - pos);
            out += replacement;
            pos = index + pattern.size();
            ++outcome.count;
        }
        out += QStringView(text).mid(pos);
        outcome.text = out;
        return outcome;
    }
    QRegularExpression expression(pattern, caseSensitive
                                               ? QRegularExpression::NoPatternOption
                                               : QRegularExpression::CaseInsensitiveOption);
    if (!expression.isValid()) {
        return outcome;
    }
    auto iterator = expression.globalMatch(text);
    while (iterator.hasNext()) {
        const QRegularExpressionMatch match = iterator.next();
        if (match.capturedLength() > 0) {
            ++outcome.count;
        }
    }
    if (outcome.count > 0) {
        outcome.text.replace(expression, replacement);
    }
    return outcome;
}

[[nodiscard]] QColor syntaxHighlightColor(const QString &kind, bool dark) {
    if (kind == QLatin1String("keyword") || kind == QLatin1String("label") ||
        kind == QLatin1String("operator")) {
        return dark ? QColor(207, 142, 109) : QColor(0, 51, 179);
    }
    if (kind == QLatin1String("string") || kind == QLatin1String("stringSpecial") ||
        kind == QLatin1String("escape") || kind == QLatin1String("regexp")) {
        return dark ? QColor(106, 171, 115) : QColor(6, 125, 23);
    }
    if (kind == QLatin1String("number") || kind == QLatin1String("constant") ||
        kind == QLatin1String("atom")) {
        return dark ? QColor(104, 151, 187) : QColor(23, 80, 235);
    }
    if (kind == QLatin1String("comment") || kind == QLatin1String("docComment")) {
        return dark ? QColor(122, 126, 133) : QColor(140, 140, 140);
    }
    if (kind == QLatin1String("function") || kind == QLatin1String("functionCall") ||
        kind == QLatin1String("builtin")) {
        return dark ? QColor(86, 200, 216) : QColor(0, 98, 122);
    }
    if (kind == QLatin1String("type") || kind == QLatin1String("namespace") ||
        kind == QLatin1String("attribute")) {
        return dark ? QColor(192, 132, 252) : QColor(122, 62, 157);
    }
    if (kind == QLatin1String("tag") || kind == QLatin1String("macro") ||
        kind == QLatin1String("property") || kind == QLatin1String("variable") ||
        kind == QLatin1String("selfVariable")) {
        return dark ? QColor(152, 118, 170) : QColor(135, 16, 148);
    }
    return dark ? QColor(200, 200, 200) : QColor(31, 31, 31);
}

[[nodiscard]] bool isNoServerError(const RpcError &error) {
    if (error.kind != QLatin1String("unavailable")) {
        return false;
    }
    // 后端区分“没有运行中的服务器”与“服务器不支持该特性”：
    // "vtsls doesn't support inline completion" 属于后者。
    static const QRegularExpression lacksFeature(QStringLiteral("^\\S.* doesn't support \\S.*$"));
    return !lacksFeature.match(error.message).hasMatch();
}

[[nodiscard]] bool supportsShorthandSyntax(const QString &path) {
    const QString suffix = QFileInfo(path).suffix().toLower();
    return suffix == QLatin1String("ts") || suffix == QLatin1String("tsx") ||
           suffix == QLatin1String("mts") || suffix == QLatin1String("cts") ||
           suffix == QLatin1String("js") || suffix == QLatin1String("jsx") ||
           suffix == QLatin1String("mjs") || suffix == QLatin1String("cjs") ||
           suffix == QLatin1String("rs");
}

[[nodiscard]] bool syntaxNodeIsShorthand(const RpcResult &result) {
    if (!result.ok || !result.result.isObject()) {
        return false;
    }
    const QJsonObject root = result.result.toObject();
    const QString kind =
        root.value(QStringLiteral("node")).toObject().value(QStringLiteral("kind")).toString();
    if (kind == QLatin1String("shorthand_property_identifier") ||
        kind == QLatin1String("shorthand_property_identifier_pattern") ||
        kind == QLatin1String("shorthand_field_identifier")) {
        return true;
    }
    const QJsonArray ancestors = root.value(QStringLiteral("ancestors")).toArray();
    return !ancestors.isEmpty() &&
           ancestors.first().toObject().value(QStringLiteral("kind")).toString() ==
               QLatin1String("shorthand_field_initializer");
}

[[nodiscard]] bool lspPositionBefore(const QJsonObject &a, const QJsonObject &b) {
    const int aLine = a.value(QStringLiteral("line")).toInt();
    const int bLine = b.value(QStringLiteral("line")).toInt();
    if (aLine != bLine) {
        return aLine < bLine;
    }
    return a.value(QStringLiteral("col")).toInt() <= b.value(QStringLiteral("col")).toInt();
}

[[nodiscard]] bool lspRangesOverlap(const QJsonObject &a, const QJsonObject &b) {
    const QJsonObject aStart = a.value(QStringLiteral("start")).toObject();
    const QJsonObject aEnd = a.value(QStringLiteral("end")).toObject();
    const QJsonObject bStart = b.value(QStringLiteral("start")).toObject();
    const QJsonObject bEnd = b.value(QStringLiteral("end")).toObject();
    return !lspPositionBefore(aEnd, bStart) && !lspPositionBefore(bEnd, aStart);
}

// 合并 LSP 文件重命名引用更新与“在注释和字符串中搜索”的文本编辑：
// 同一路径合并 edits，文本编辑跳过与 LSP 编辑重叠的范围。
[[nodiscard]] QJsonObject mergeFileRefactorEdits(const QJsonObject &lspEdit,
                                                 const QJsonObject &textEdit) {
    QJsonArray files;
    QHash<QString, int> indexByPath;
    const auto appendFile = [&](const QJsonObject &entry) {
        const QString kind = entry.value(QStringLiteral("kind")).toString();
        const QString path = entry.value(QStringLiteral("path")).toString();
        if (kind == QLatin1String("edit")) {
            const QString key = canonicalOrAbsolute(path);
            const auto found = indexByPath.constFind(key);
            if (found != indexByPath.constEnd()) {
                QJsonObject existing = files.at(*found).toObject();
                QJsonArray edits = existing.value(QStringLiteral("edits")).toArray();
                for (const auto &value : entry.value(QStringLiteral("edits")).toArray()) {
                    edits.append(value);
                }
                existing.insert(QStringLiteral("edits"), edits);
                files.replace(*found, existing);
                return;
            }
            indexByPath.insert(key, static_cast<int>(files.size()));
            files.append(entry);
            return;
        }
        files.append(entry);
    };

    for (const auto &value : lspEdit.value(QStringLiteral("files")).toArray()) {
        if (value.isObject()) {
            appendFile(value.toObject());
        }
    }
    for (const auto &value : textEdit.value(QStringLiteral("files")).toArray()) {
        if (!value.isObject()) {
            continue;
        }
        const QJsonObject entry = value.toObject();
        if (entry.value(QStringLiteral("kind")).toString() != QLatin1String("edit")) {
            continue;
        }
        const QString path = entry.value(QStringLiteral("path")).toString();
        const QString key = canonicalOrAbsolute(path);
        const auto found = indexByPath.constFind(key);
        if (found == indexByPath.constEnd()) {
            if (!entry.value(QStringLiteral("edits")).toArray().isEmpty()) {
                indexByPath.insert(key, static_cast<int>(files.size()));
                files.append(entry);
            }
            continue;
        }
        QJsonObject existing = files.at(*found).toObject();
        QJsonArray existingEdits = existing.value(QStringLiteral("edits")).toArray();
        for (const auto &extra : entry.value(QStringLiteral("edits")).toArray()) {
            const QJsonObject extraEdit = extra.toObject();
            const QJsonObject extraRange = extraEdit.value(QStringLiteral("range")).toObject();
            bool overlaps = false;
            for (const auto &present : existingEdits) {
                if (lspRangesOverlap(present.toObject().value(QStringLiteral("range")).toObject(),
                                     extraRange)) {
                    overlaps = true;
                    break;
                }
            }
            if (!overlaps) {
                existingEdits.append(extra);
            }
        }
        existing.insert(QStringLiteral("edits"), existingEdits);
        files.replace(*found, existing);
    }

    QJsonArray preconditions;
    for (const auto &value : lspEdit.value(QStringLiteral("preconditions")).toArray()) {
        preconditions.append(value);
    }
    for (const auto &value : textEdit.value(QStringLiteral("preconditions")).toArray()) {
        preconditions.append(value);
    }
    QJsonObject merged;
    merged.insert(QStringLiteral("files"), files);
    if (!preconditions.isEmpty()) {
        merged.insert(QStringLiteral("preconditions"), preconditions);
    }
    return merged;
}

struct RenameScanFile {
    QString path;
    QString text;
    std::vector<std::pair<int, int>> occurrences;
};

struct RenameScanResult {
    QVector<RenameScanFile> files;
};

[[nodiscard]] RenameScanResult scanRenameTextFiles(const QString &searchRoot,
                                                   const QString &fallbackPath,
                                                   const QString &oldName,
                                                   const QString &activePath,
                                                   const QString &activeText) {
    RenameScanResult result;
    if (oldName.isEmpty()) {
        return result;
    }
    QStringList searchPaths;
    if (!searchRoot.isEmpty()) {
        QDirIterator it(searchRoot, QDir::Files | QDir::NoDotAndDotDot,
                        QDirIterator::Subdirectories);
        while (it.hasNext() && searchPaths.size() < 5000) {
            const QString path = it.next();
            if (path.contains(QStringLiteral("/.git/")) ||
                path.contains(QStringLiteral("/build/")) ||
                path.contains(QStringLiteral("/node_modules/"))) {
                continue;
            }
            searchPaths.append(path);
        }
    } else if (!fallbackPath.isEmpty()) {
        searchPaths.append(fallbackPath);
    }
    const QString activeCanonical =
        activePath.isEmpty() ? QString() : canonicalOrAbsolute(activePath);
    for (const QString &path : searchPaths) {
        QString targetText;
        if (!activeCanonical.isEmpty() && canonicalOrAbsolute(path) == activeCanonical) {
            targetText = activeText;
        } else {
            QFile file(path);
            if (!file.open(QIODevice::ReadOnly) || file.size() > 2LL * 1024 * 1024) {
                continue;
            }
            const QByteArray bytes = file.readAll();
            if (bytes.contains('\0')) {
                continue;
            }
            targetText = QString::fromUtf8(bytes);
        }
        if (targetText.isEmpty() || !targetText.contains(oldName)) {
            continue;
        }
        auto occurrences =
            findTextOccurrencesInCommentsAndStrings(targetText, languageForPath(path), oldName);
        if (!occurrences.empty()) {
            result.files.append(RenameScanFile{path, targetText, std::move(occurrences)});
        }
    }
    return result;
}

[[nodiscard]] const QStringList &reservedShortcutSequences() {
    static const QStringList reserved = {
        QKeySequence(Qt::Key_Up).toString(QKeySequence::PortableText),
        QKeySequence(Qt::Key_Down).toString(QKeySequence::PortableText),
        QKeySequence(Qt::Key_Return).toString(QKeySequence::PortableText),
        QKeySequence(Qt::Key_Enter).toString(QKeySequence::PortableText),
        QKeySequence(Qt::Key_Tab).toString(QKeySequence::PortableText),
        QKeySequence(Qt::Key_Escape).toString(QKeySequence::PortableText),
    };
    return reserved;
}

}  // namespace

QuickIdeaController::QuickIdeaController(QObject *parent)
    : QuickIdeaController(IdeServerHost::instance(),
                          QStringLiteral("qi-") + QUuid::createUuid().toString(QUuid::Id128),
                          parent) {}

QuickIdeaController::QuickIdeaController(IdeServerHost *host, const QString &windowId,
                                         QObject *parent)
    : QObject(parent),
      m_host(host != nullptr ? host : IdeServerHost::instance()),
      m_client(m_host->createSession(windowId, this)),
      m_layout(steer::boundary::qt::createQt<QuickIdeaEditorLayout>(this)),
      m_fileTree(steer::boundary::qt::createQt<FileTreeModel>(m_client, this)),
      m_searchResults(steer::boundary::qt::createQt<SearchResultsModel>(this)),
      m_insight(steer::boundary::qt::createQt<InsightController>(m_client, this)),
      m_completion(steer::boundary::qt::createQt<CompletionController>(m_insight->lsp(), this)),
      m_hover(steer::boundary::qt::createQt<HoverController>(m_insight->lsp(), this)),
      m_navigation(steer::boundary::qt::createQt<NavigationController>(m_insight->lsp(), this)),
      m_assist(steer::boundary::qt::createQt<EditorAssistController>(m_insight->lsp(), this)),
      m_vcs(steer::boundary::qt::createQt<VcsClient>(m_client, this)),
      m_git(steer::boundary::qt::createQt<GitController>(m_vcs, this)),
      m_markdown(steer::boundary::qt::createQt<MarkdownDocument>(this)) {
    if (m_insight != nullptr && m_insight->lsp() != nullptr) {
        m_insight->lsp()->setSyncGate(
            [this](std::function<void()> send, std::function<void()> fail) {
                runWhenSynced(std::move(send), std::move(fail));
            });
    }
    m_autoSaveTimer.setSingleShot(true);
    m_autoSaveTimer.setInterval(180);
    connect(&m_autoSaveTimer, &QTimer::timeout, this, &QuickIdeaController::autoSaveTick);
    m_syntaxTimer.setSingleShot(true);
    m_syntaxTimer.setInterval(60);
    connect(&m_syntaxTimer, &QTimer::timeout, this, &QuickIdeaController::refreshSyntaxHighlights);
    m_markdownTimer.setSingleShot(true);
    m_markdownTimer.setInterval(120);
    connect(&m_markdownTimer, &QTimer::timeout, this, &QuickIdeaController::updateMarkdownPreview);
    m_searchTimer.setSingleShot(true);
    m_searchTimer.setInterval(140);
    connect(&m_searchTimer, &QTimer::timeout, this, &QuickIdeaController::runSearchEverywhereQuery);
    connect(m_layout, &QuickIdeaEditorLayout::changed, this,
            &QuickIdeaController::syncLayoutBindings);
    connect(m_layout, &QuickIdeaEditorLayout::geometryChanged, this,
            &QuickIdeaController::sheetStateChanged);
    connect(m_layout, &QuickIdeaEditorLayout::changed, this,
            &QuickIdeaController::sheetStateChanged);
    connect(m_fileTree, &FileTreeModel::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    connect(m_client, &IdeWindowSession::stateChanged, this,
            &QuickIdeaController::onClientStateChanged);
    connect(m_client, &IdeWindowSession::errorStringChanged, this, [this]() {
        if (!m_client->errorString().isEmpty()) {
            reportError(m_client->errorString());
        }
    });
    connect(m_client, &IdeWindowSession::eventReceived, this, &QuickIdeaController::onClientEvent);
    connect(m_insight, &InsightController::navigateRequested, this,
            [this](const QString &path, int line, int colStart, int colEnd, int textOffset) {
                openSearchResult(path, line, colStart, colEnd, textOffset);
            });
    connect(m_insight, &InsightController::diagnosticsUpdated, this, [this](const QString &path) {
        if (m_activeIndex >= 0 && canonicalOrAbsolute(path) == canonicalOrAbsolute(activePath())) {
            refreshDiagnosticDecorations();
        }
    });
    connect(m_insight, &InsightController::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    connect(m_completion, &CompletionController::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    connect(m_hover, &HoverController::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    // ⌘/Ctrl 悬浮链接态 → 下划线装饰（对标 OpenIDEA navigation.ts:329 linkMark）。
    connect(m_hover, &HoverController::linkChanged, this,
            &QuickIdeaController::refreshLinkDecoration);
    connect(m_navigation, &NavigationController::navigateRequested, this,
            [this](const QString &path, int line, int colStart, int colEnd, int textOffset) {
                openSearchResult(path, line, colStart, colEnd, textOffset);
            });
    connect(m_navigation, &NavigationController::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    connect(m_assist, &EditorAssistController::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    connect(m_assist, &EditorAssistController::inlayHintsChanged, this,
            &QuickIdeaController::refreshInlayDecorations);
    connect(m_assist, &EditorAssistController::applyEditsRequested, this,
            [this](const QString &path, const QJsonArray &edits) { applyTextEdits(path, edits); });
    connect(m_assist, &EditorAssistController::inlineAcceptRequested, this,
            [this](const QString &text, int from, int to) { applyInlineAccept(text, from, to); });
    connect(m_git, &GitController::errorOccurred, this,
            [this](const QString &message) { reportError(message); });
    connect(m_git->changes(), &GitChangesModel::countChanged, this,
            &QuickIdeaController::rebuildGitStatusCache);
    connect(m_git, &GitController::statusChanged, this, [this]() { updateTitleHint(); });
    connect(
        m_git, &GitController::conflictResolutionRequested, this,
        [this](const QString &path, const QString &text) { applyConflictResolution(path, text); });
    connect(m_markdown, &MarkdownDocument::openLinkRequested, this, [this](const QString &target) {
        const QUrl url(target);
        const QString scheme = url.scheme();
        if (scheme == QLatin1String("http") || scheme == QLatin1String("https") ||
            scheme == QLatin1String("mailto")) {
            QDesktopServices::openUrl(url);
            return;
        }
        if (target.isEmpty()) {
            return;
        }
        if (QFileInfo::exists(target)) {
            openFile(target);
        } else {
            reportError(QStringLiteral("链接目标不存在：%1").arg(target));
        }
    });

    loadRecentProjects();
    loadEditorSettings();
    m_host->ensureStarted();
}

QuickIdeaController::~QuickIdeaController() {
    if (m_hover != nullptr) {
        for (const QPointer<QQuickWindow> &window : std::as_const(m_hoverWindowFilters)) {
            // 窗口可能先于 controller 销毁（QPointer 已为 null），判空避免空指针解引用。
            if (window != nullptr) {
                window->removeEventFilter(m_hover);
            }
        }
    }
    const auto views = m_connectedViews;
    for (quickmirror::view::EditorView *view : views) {
        if (view != nullptr) {
            view->clearKeyHandler();
            disconnect(view, nullptr, this, nullptr);
        }
    }
    if (m_client != nullptr && m_host != nullptr) {
        m_host->detachWindow(m_client->window());
    }
}

QString QuickIdeaController::serverState() const {
    return m_client != nullptr ? m_client->stateName() : QStringLiteral("stopped");
}

bool QuickIdeaController::serverReady() const { return m_client != nullptr && m_client->ready(); }

QVariantList QuickIdeaController::openDocuments() const {
    QVariantList list;
    list.reserve(m_docs.size());
    for (const DocSession &doc : m_docs) {
        QVariantMap map;
        map.insert(QStringLiteral("name"), doc.name);
        map.insert(QStringLiteral("path"), doc.path);
        map.insert(QStringLiteral("docId"), doc.docId);
        map.insert(QStringLiteral("version"), doc.version);
        map.insert(QStringLiteral("dirty"), doc.dirty);
        map.insert(QStringLiteral("language"), doc.language);
        list.append(map);
    }
    return list;
}

QString QuickIdeaController::activePath() const {
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return {};
    }
    return m_docs.at(m_activeIndex).path;
}

QString QuickIdeaController::activeName() const {
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return {};
    }
    return m_docs.at(m_activeIndex).name;
}

QString QuickIdeaController::activeLanguage() const {
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return {};
    }
    return m_docs.at(m_activeIndex).language;
}

bool QuickIdeaController::activeDirty() const {
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return false;
    }
    return m_docs.at(m_activeIndex).dirty;
}

QVariantList QuickIdeaController::recentProjects() const {
    QVariantList list;
    for (const QString &path : m_recentPaths) {
        QVariantMap map;
        map.insert(QStringLiteral("path"), path);
        map.insert(QStringLiteral("name"), QFileInfo(path).fileName());
        list.append(map);
    }
    return list;
}

void QuickIdeaController::loadRecentProjects() {
    m_recentPaths.clear();
    const QString path =
        QDir(steer::host::stateRoot()).filePath(QStringLiteral("quickidea/recent.json"));
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        return;
    }
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll());
    const QJsonArray projects = document.object().value(QStringLiteral("projects")).toArray();
    for (const auto &value : projects) {
        const QString root = value.toObject().value(QStringLiteral("root")).toString();
        if (!root.isEmpty() && !m_recentPaths.contains(root)) {
            m_recentPaths.append(root);
        }
    }
}

void QuickIdeaController::addRecentProject(const QString &path) {
    m_recentPaths.removeAll(path);
    m_recentPaths.prepend(path);
    while (m_recentPaths.size() > 10) {
        m_recentPaths.removeLast();
    }
    persistRecentProjects();
    emit recentProjectsChanged();
}

void QuickIdeaController::reportError(const QString &message) {
    if (m_errorMessage == message) {
        return;
    }
    m_errorMessage = message;
    emit errorMessageChanged();
    emit errorOccurred(message);
}

void QuickIdeaController::clearError() {
    if (m_errorMessage.isEmpty()) {
        return;
    }
    m_errorMessage.clear();
    emit errorMessageChanged();
}

int QuickIdeaController::indexOfDoc(int docId) const {
    for (int i = 0; i < m_docs.size(); ++i) {
        if (m_docs.at(i).docId == docId) {
            return i;
        }
    }
    return -1;
}

std::optional<int> QuickIdeaController::indexOfPath(const QString &path) const {
    const QString normalized = canonicalOrAbsolute(path);
    for (int i = 0; i < m_docs.size(); ++i) {
        if (m_docs.at(i).path == path || canonicalOrAbsolute(m_docs.at(i).path) == normalized) {
            return i;
        }
    }
    return std::nullopt;
}

void QuickIdeaController::onClientStateChanged() {
    emit serverStateChanged();
    if (m_client->ready()) {
        if (!m_pendingProjectPath.isEmpty()) {
            const QString projectPath = std::exchange(m_pendingProjectPath, {});
            const QString filePath = std::exchange(m_pendingOpenFile, {});
            beginOpenProject(projectPath, filePath);
        } else {
            // unavailable 只表示等待 sidecar 复原，不能永久卡住该文档的自动重试。
            bool cleared = false;
            for (DocSession &doc : m_docs) {
                if (!doc.blockedByUnavailable) {
                    continue;
                }
                clearDocSaveFailure(doc);
                cleared = true;
            }
            if (cleared) {
                emit openDocumentsChanged();
                bool anyError = false;
                for (const DocSession &doc : std::as_const(m_docs)) {
                    if (!doc.saveError.isEmpty()) {
                        anyError = true;
                        break;
                    }
                }
                if (!anyError) {
                    setSaveError({});
                }
            }
            if (!m_docs.isEmpty()) {
                m_autoSaveTimer.start();
            }
        }
    }
}

void QuickIdeaController::onClientEvent(const QString & /*window*/, const QJsonObject &event) {
    const QString type = event.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("docPatched")) {
        handleDocPatched(event);
    } else if (type == QLatin1String("docDirty")) {
        handleDocDirty(event);
    } else if (type == QLatin1String("fsChanged")) {
        if (m_projectOpen) {
            m_fileTree->refresh();
            if (m_git != nullptr && m_gitAutoRefresh) {
                m_git->refreshStatus();
            }
        }
    } else if (type == QLatin1String("diagnostics")) {
        m_insight->handleDiagnosticsEvent(event);
    } else if (type == QLatin1String("indexState")) {
        const bool nowIndexing = event.value(QStringLiteral("indexing")).toBool();
        const int files = event.value(QStringLiteral("files")).toInt();
        const int symbols = event.value(QStringLiteral("symbols")).toInt();
        const bool wasIndexing = m_indexing;
        const bool changed =
            m_indexing != nowIndexing || m_indexFiles != files || m_indexSymbols != symbols;
        m_indexing = nowIndexing;
        m_indexFiles = files;
        m_indexSymbols = symbols;
        if (wasIndexing != nowIndexing) {
            emit indexingChanged();
        }
        if (changed) {
            emit indexStatusChanged();
        }
    } else if (type == QLatin1String("languageServer")) {
        const int serverId = event.value(QStringLiteral("server")).toInt();
        const QString name = event.value(QStringLiteral("name")).toString();
        const QString status = event.value(QStringLiteral("status")).toString();
        const QString message = event.value(QStringLiteral("message")).toString();
        bool updated = false;
        for (QVariant &value : m_lspServers) {
            const QVariantMap map = value.toMap();
            if (map.value(QStringLiteral("id")).toInt() != serverId) {
                continue;
            }
            QVariantMap next = map;
            next.insert(QStringLiteral("name"), name);
            next.insert(QStringLiteral("status"), status);
            next.insert(QStringLiteral("message"), message);
            value = next;
            updated = true;
            break;
        }
        if (!updated) {
            QVariantMap map;
            map.insert(QStringLiteral("id"), serverId);
            map.insert(QStringLiteral("name"), name);
            map.insert(QStringLiteral("status"), status);
            map.insert(QStringLiteral("message"), message);
            map.insert(QStringLiteral("languages"), QVariantList{});
            map.insert(QStringLiteral("root"), QString());
            m_lspServers.append(map);
        }
        rebuildLspSummary();
        // 新服务器或进入 ready：补拉一次快照获取语言/根目录/pid。
        if (!updated || status == QLatin1String("ready")) {
            refreshLspServers();
        }
    } else if (type == QLatin1String("languageServerRemoved")) {
        const int serverId = event.value(QStringLiteral("server")).toInt();
        for (int i = 0; i < m_lspServers.size(); ++i) {
            if (m_lspServers.at(i).toMap().value(QStringLiteral("id")).toInt() == serverId) {
                m_lspServers.removeAt(i);
                break;
            }
        }
        rebuildLspSummary();
    }
}

void QuickIdeaController::openProject(const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    const QFileInfo info(path);
    if (!info.exists()) {
        reportError(QStringLiteral("路径不存在：%1").arg(path));
        return;
    }
    QString projectPath;
    QString filePath;
    if (info.isFile()) {
        filePath = canonicalOrAbsolute(path);
        projectPath = canonicalOrAbsolute(info.absolutePath());
    } else {
        projectPath = canonicalOrAbsolute(path);
    }

    if (!m_client->ready()) {
        if (m_client->state() == IdeWindowSession::State::Failed) {
            reportError(m_client->errorString().isEmpty()
                            ? QStringLiteral("sidecar 未就绪，无法打开项目")
                            : m_client->errorString());
            return;
        }
        m_pendingProjectPath = projectPath;
        m_pendingOpenFile = filePath;
        return;
    }
    if (!m_docs.isEmpty()) {
        runAfterFlush([this, projectPath, filePath](bool ok) {
            if (!ok) {
                reportError(QStringLiteral("打开项目前保存失败，已取消切换"));
                return;
            }
            if (!m_client->ready()) {
                m_pendingProjectPath = projectPath;
                m_pendingOpenFile = filePath;
                if (m_host != nullptr) {
                    m_host->ensureStarted();
                }
                return;
            }
            beginOpenProject(projectPath, filePath);
        });
        return;
    }
    beginOpenProject(projectPath, filePath);
}

void QuickIdeaController::beginOpenProject(const QString &path, const QString &filePath) {
    const quint64 generation = ++m_openGeneration;
    m_client->invoke(
        QStringLiteral("project_trust_status"), QJsonObject{{QStringLiteral("path"), path}},
        [this, path, filePath, generation](const RpcResult &statusResult) {
            if (generation != m_openGeneration) {
                return;
            }
            if (!statusResult.ok) {
                reportError(QStringLiteral("查询项目信任失败：%1").arg(statusResult.error.message));
                return;
            }
            const bool trusted =
                statusResult.result.toObject().value(QStringLiteral("trusted")).toBool();
            if (trusted) {
                finishOpenProject(path, filePath);
                return;
            }
            // 本地项目自动确认并明确提示（后续可在设置中改为逐次确认）。
            emit statusMessage(QStringLiteral("已信任本地项目：%1").arg(path));
            m_client->invoke(
                QStringLiteral("project_trust_set"),
                QJsonObject{{QStringLiteral("path"), path},
                            {QStringLiteral("trusted"), true},
                            {QStringLiteral("folder"), false}},
                [this, path, filePath, generation](const RpcResult &setResult) {
                    if (generation != m_openGeneration) {
                        return;
                    }
                    if (!setResult.ok) {
                        reportError(
                            QStringLiteral("信任项目失败：%1").arg(setResult.error.message));
                        return;
                    }
                    finishOpenProject(path, filePath);
                });
        });
}

void QuickIdeaController::finishOpenProject(const QString &path, const QString &filePath) {
    const quint64 generation = ++m_openGeneration;
    m_client->invoke(
        QStringLiteral("open_project"), QJsonObject{{QStringLiteral("path"), path}},
        [this, path, filePath, generation](const RpcResult &result) {
            if (generation != m_openGeneration) {
                return;
            }
            if (!result.ok) {
                reportError(QStringLiteral("打开项目失败：%1").arg(result.error.message));
                return;
            }
            const QJsonObject info = result.result.toObject();
            bool needsFlush = false;
            for (const DocSession &doc : std::as_const(m_docs)) {
                if (doc.needsSave || doc.dirty || !doc.pendingEdits.isEmpty() || doc.editInFlight ||
                    doc.resyncing) {
                    needsFlush = true;
                    break;
                }
            }
            if (needsFlush) {
                runAfterFlush([this, path, filePath, info, generation](bool ok) {
                    if (generation != m_openGeneration) {
                        return;
                    }
                    if (!ok) {
                        reportError(QStringLiteral("打开项目前保存失败，已取消切换"));
                        return;
                    }
                    applyOpenedProject(path, filePath, info, generation);
                });
                return;
            }
            applyOpenedProject(path, filePath, info, generation);
        });
}

void QuickIdeaController::applyOpenedProject(const QString &path, const QString &filePath,
                                             const QJsonObject &info, quint64 generation) {
    if (generation != m_openGeneration) {
        return;
    }
    // flushAll 对原本干净的文档同步完成，等待其他文档期间用户仍可能继续输入；
    // 重置工作区前重新检查并循环 flush，确认没有待同步编辑后才切换（dirty 可能仅
    // 表示服务端标记，不能单凭它循环，否则只读/服务端 dirty 文档会同步递归）。
    for (const DocSession &doc : std::as_const(m_docs)) {
        if (doc.needsSave || !doc.pendingEdits.isEmpty() || doc.editInFlight || doc.resyncing ||
            doc.saving) {
            runAfterFlush([this, path, filePath, info, generation](bool ok) {
                if (generation != m_openGeneration) {
                    return;
                }
                if (!ok) {
                    reportError(QStringLiteral("打开项目前保存失败，已取消切换"));
                    return;
                }
                applyOpenedProject(path, filePath, info, generation);
            });
            return;
        }
    }
    const QVector<RecoveryDoc> carriedRecovery = m_recoveryDocs;
    const QString carriedRecoveryRoot = m_recoveryRoot;
    resetWorkspace();
    m_errorMessage.clear();
    emit errorMessageChanged();
    m_projectRoot = canonicalOrAbsolute(info.value(QStringLiteral("root")).toString().isEmpty()
                                            ? path
                                            : info.value(QStringLiteral("root")).toString());
    if (!carriedRecovery.isEmpty() && !carriedRecoveryRoot.isEmpty() &&
        canonicalOrAbsolute(m_projectRoot) == carriedRecoveryRoot) {
        m_recoveryDocs = carriedRecovery;
        m_recoveryRoot = carriedRecoveryRoot;
    }
    m_repoRoot = m_projectRoot;
    m_projectName = info.value(QStringLiteral("name")).toString();
    if (m_projectName.isEmpty()) {
        m_projectName = QFileInfo(m_projectRoot).fileName();
    }
    m_projectOpen = true;
    m_insight->setProjectRoot(m_projectRoot);
    m_navigation->setProjectRoot(m_projectRoot);
    m_git->setProjectRoot(m_projectRoot);
    m_fileTree->setProjectRoot(m_projectRoot);
    m_markdown->setProjectRoot(m_projectRoot);
    addRecentProject(m_projectRoot);
    updateTitleHint();
    emit projectChanged();
    emit sheetStateChanged();
    refreshIndexStatus();
    refreshLspServers();
    refreshWorktrees();
    if (m_git != nullptr) {
        m_git->refresh();
    }
    if (m_restorePending) {
        loadLayoutForRestore(m_restoreSeed);
    }
    if (!filePath.isEmpty()) {
        openFile(filePath);
    } else if (m_restorePending) {
        openRestoredDocs();
    }
    m_restorePending = false;
    restoreRecoveryDocs();
}

void QuickIdeaController::resetWorkspace() {
    materializeAllDocTexts();
    ++m_openGeneration;
    ++m_fileRenameGeneration;
    ++m_flushAllToken;
    const auto flushWaiters = std::exchange(m_flushAllWaiters, {});
    m_flushAllPending = false;
    m_flushAllRemaining = 0;
    m_flushAllOk = true;
    failSyncWaiters();
    for (int i = static_cast<int>(m_docs.size()) - 1; i >= 0; --i) {
        finishDocWaiters(i, false);
    }
    for (const auto &waiter : flushWaiters) {
        if (waiter) {
            waiter(false);
        }
    }
    m_recoveryDocs.clear();
    m_recoveryRoot.clear();
    m_autoSaveTimer.stop();
    for (DocSession &doc : m_docs) {
        if (doc.docId >= 0 && m_client != nullptr && m_client->ready()) {
            // 调用方已保证可关闭：openProject/rename/delete/refactor 先 flushAll 并校验
            // 结果，retryServer 已快照未保存文本文本等待 reopen 后回放，worktree 切换在
            // flushed(true) 后才进入这里；此处只通知 sidecar 释放旧文档。
            m_client->invoke(QStringLiteral("doc_close"),
                             QJsonObject{{QStringLiteral("doc"), doc.docId}},
                             [](const RpcResult &) {});
        }
    }
    for (quickmirror::view::EditorView *view : m_connectedViews) {
        if (view == nullptr) {
            continue;
        }
        view->clearDecorations(QStringLiteral("diagnostics"));
        view->clearDecorations(QStringLiteral("syntax"));
        view->clearDecorations(QStringLiteral("inlay"));
        view->clearDecorations(QStringLiteral("rename-occurrence"));
        view->setReadOnly(false);
        view->setText(QString());
        const QString key = m_viewDoc.value(view);
        if (const auto it = m_docShared.find(key);
            it != m_docShared.end() && it.value() != nullptr) {
            it.value()->detach(view);
        }
    }
    for (quickmirror::view::SharedEditorState *shared : std::as_const(m_docShared)) {
        if (shared != nullptr) {
            shared->deleteLater();
        }
    }
    m_docShared.clear();
    m_viewDoc.clear();
    m_docs.clear();
    m_activeIndex = -1;
    m_editor = nullptr;
    {
        const QSignalBlocker blocker(m_layout);
        m_layout->clear();
    }
    m_indexing = false;
    m_indexFiles = 0;
    m_indexSymbols = 0;
    m_lspServers.clear();
    rebuildLspSummary();
    m_searchEverywhereVisible = false;
    m_searchEverywhereResults.clear();
    m_searchEverywhereStatus.clear();
    ++m_searchGeneration;
    ++m_renameGeneration;
    m_renameInPlaceActive = false;
    m_renameDialogVisible = false;
    m_renamePreviewVisible = false;
    m_renameHintText.clear();
    m_renamePreviewEdit = {};
    ++m_syntaxGeneration;
    m_syntaxTimer.stop();
    clearFindState();
    finishSearch();
    m_searchResults->clear();
    m_searchFilePaths.clear();
    m_lastSearchPattern.clear();
    m_lastSearchCaseSensitive = false;
    m_lastSearchRegex = false;
    m_lastSearchWholeWord = false;
    clearConflict();
    resetFileRenameState();
    m_pendingJump = {};
    m_searchScopeKind = QStringLiteral("project");
    m_searchScopePath.clear();
    m_searchScopePaths.clear();
    m_searchScopeLabel.clear();
    emit searchScopeChanged();
    emit searchEverywhereChanged();
    emit renameChanged();
    emit indexStatusChanged();
    emit indexingChanged();
    m_fileTree->clear();
    m_insight->clearDiagnostics();
    m_insight->clearActiveDocument();
    if (m_git != nullptr) {
        m_git->setProjectRoot(QString());
    }
    rebuildGitStatusCache();
    if (m_completion != nullptr) {
        m_completion->clearContext();
    }
    if (m_hover != nullptr) {
        m_hover->clearContext();
    }
    if (m_navigation != nullptr) {
        m_navigation->clearContext();
    }
    if (m_assist != nullptr) {
        m_assist->clearContext();
    }
    m_worktrees.clear();
    m_worktreesLoading = false;
    emit worktreesChanged();
    emit openDocumentsChanged();
    emit activeIndexChanged();
    emit activeDocumentChanged();
    emit activeEditorChanged();
    emit sheetStateChanged();
    if (m_markdown != nullptr) {
        m_markdownTimer.stop();
        m_markdownPath.clear();
        m_markdown->clear();
    }
    updateCursorText();
}

void QuickIdeaController::setMarkdownPreviewVisible(bool visible) {
    if (m_markdownPreviewVisible == visible) {
        return;
    }
    m_markdownPreviewVisible = visible;
    emit markdownPreviewVisibleChanged();
    if (visible) {
        m_markdownTimer.stop();
        updateMarkdownPreview();
    } else {
        m_markdownTimer.stop();
    }
}

void QuickIdeaController::updateMarkdownPreview() {
    if (!m_markdownPreviewVisible || m_markdown == nullptr || m_editor == nullptr ||
        m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return;
    }
    const DocSession &active = m_docs.at(m_activeIndex);
    if (!active.path.endsWith(QStringLiteral(".md"), Qt::CaseInsensitive)) {
        if (m_markdownPath != active.path) {
            m_markdownPath = active.path;
            m_markdown->clear();
        }
        return;
    }
    if (m_markdownPath != active.path) {
        m_markdownPath = active.path;
        m_markdown->clear();
    }
    m_markdown->setSource(m_editor->text(), QFileInfo(active.path).absolutePath());
}

void QuickIdeaController::openFile(const QString &path) {
    m_pendingJump = {};
    openFileInternal(path);
}

void QuickIdeaController::openFileInternal(const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    if (!m_client->ready()) {
        reportError(QStringLiteral("后端尚未就绪，无法打开文件"));
        return;
    }
    if (!m_projectOpen) {
        openProject(path);
        return;
    }
    const QString target = canonicalOrAbsolute(path);
    if (const auto existing = indexOfPath(target); existing.has_value()) {
        const int idx = *existing;
        const QString key =
            m_docs.at(idx).key.isEmpty() ? keyForPath(m_docs.at(idx).path) : m_docs.at(idx).key;
        if (m_docs.at(idx).key.isEmpty()) {
            m_docs[idx].key = key;
        }
        m_layout->openDoc(key);
        if (m_activeIndex == idx && m_layout->activeDocId() == key) {
            syncLayoutBindings();
        }
        return;
    }
    const quint64 generation = m_openGeneration;
    m_client->invoke(
        QStringLiteral("doc_open"), QJsonObject{{QStringLiteral("path"), target}},
        [this, target, generation](const RpcResult &result) {
            if (generation != m_openGeneration) {
                return;
            }
            if (!result.ok) {
                reportError(QStringLiteral("打开文件失败：%1").arg(result.error.message));
                return;
            }
            const QJsonObject doc = result.result.toObject();
            DocSession session;
            const QString reported = doc.value(QStringLiteral("path")).toString();
            session.path = canonicalOrAbsolute(reported.isEmpty() ? target : reported);
            session.key = session.path;
            session.name = QFileInfo(session.path).fileName();
            session.language = doc.value(QStringLiteral("language")).toString();
            session.text = doc.value(QStringLiteral("text")).toString();
            session.docId = doc.value(QStringLiteral("id")).toInt();
            session.version = doc.value(QStringLiteral("version")).toInt();
            session.dirty = doc.value(QStringLiteral("dirty")).toBool();
            session.readOnly = doc.value(QStringLiteral("readOnly")).toBool();
            session.needsSave = false;

            if (const int existing = indexOfDoc(session.docId); existing >= 0) {
                m_layout->openDoc(m_docs.at(existing).key);
                return;
            }
            if (const auto existingPath = indexOfPath(session.path); existingPath.has_value()) {
                m_layout->openDoc(m_docs.at(*existingPath).key);
                return;
            }
            m_docs.append(std::move(session));
            emit openDocumentsChanged();
            m_layout->openDoc(target);
            if (m_layout->activeDocId() == target) {
                syncLayoutBindings();
                maybeJumpToPending();
            }
            if (!m_recoveryDocs.isEmpty()) {
                for (int ri = 0; ri < m_recoveryDocs.size(); ++ri) {
                    if (canonicalOrAbsolute(m_recoveryDocs.at(ri).path) == target) {
                        const RecoveryDoc entry = m_recoveryDocs.takeAt(ri);
                        if (entry.hasUnsaved && entry.hasText) {
                            if (entry.useRecoveryFile) {
                                const quint64 recoveryGeneration = m_openGeneration;
                                auto *watcher = steer::boundary::qt::createQt<
                                    QFutureWatcher<RecoveryWriteOutcome>>(this);
                                connect(watcher, &QFutureWatcher<RecoveryWriteOutcome>::finished,
                                        this,
                                        [this, watcher, target, entry, ri, recoveryGeneration]() {
                                            const RecoveryWriteOutcome outcome = watcher->result();
                                            watcher->deleteLater();
                                            if (outcome.ok) {
                                                emit statusMessage(
                                                    QStringLiteral(
                                                        "冲突期间未保存内容已写入 %1.recovery")
                                                        .arg(target));
                                                return;
                                            }
                                            if (recoveryGeneration == m_openGeneration) {
                                                const int insertAt = std::clamp(
                                                    ri, 0, static_cast<int>(m_recoveryDocs.size()));
                                                m_recoveryDocs.insert(insertAt, entry);
                                            }
                                            reportError(
                                                QStringLiteral("恢复内容写入 %1.recovery 失败：%2")
                                                    .arg(target, outcome.error));
                                        });
                                watcher->setFuture(QtConcurrent::run([target, text = entry.text]() {
                                    return writeRecoveryFileBlocking(target, text);
                                }));
                            } else {
                                applyRecoveredDocText(target, entry.text);
                            }
                        }
                        break;
                    }
                }
                if (!m_recoveryDocs.isEmpty()) {
                    QTimer::singleShot(0, this, &QuickIdeaController::restoreRecoveryDocs);
                }
            }
        });
}

void QuickIdeaController::activateTab(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    const QString key =
        m_docs.at(index).key.isEmpty() ? keyForPath(m_docs.at(index).path) : m_docs.at(index).key;
    if (m_docs.at(index).key.isEmpty()) {
        m_docs[index].key = key;
    }
    if (m_layout->activeDocId() == key && m_activeIndex == index &&
        m_layout->activePaneId() == m_layout->paneOfDoc(key)) {
        syncLayoutBindings();
        return;
    }
    m_layout->openDoc(key);
    if (m_layout->activeDocId() != key) {
        syncLayoutBindings();
    }
}

void QuickIdeaController::applyActiveDocument() {
    const bool valid = m_activeIndex >= 0 && m_activeIndex < m_docs.size();
    if (m_editor) {
        if (valid) {
            m_editor->setReadOnly(m_docs.at(m_activeIndex).readOnly);
        } else {
            m_editor->setReadOnly(false);
        }
    }
    emit activeDocumentChanged();
    updateCursorText();
    refreshDiagnosticDecorations();
    refreshInlayDecorations();
}

void QuickIdeaController::refreshDiagnosticDecorations() {
    if (m_editor == nullptr) {
        return;
    }
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        m_editor->clearDecorations(QStringLiteral("diagnostics"));
        return;
    }
    m_editor->setMarkDecorations(QStringLiteral("diagnostics"), m_insight->marksForActiveDoc());
    m_editor->setGutterDecorations(QStringLiteral("diagnostics"), m_insight->gutterForActiveDoc());
}

void QuickIdeaController::refreshLinkDecoration() {
    if (m_editor == nullptr) {
        return;
    }
    if (!m_hover->linkVisible()) {
        m_editor->clearDecorations(QStringLiteral("nav-link"));
        return;
    }
    // 链接态下划线色：与 QML Theme.info（dark #7ea8ff / light #3d63d1，即信息/链接语义色）
    // 同值；C++ 侧无法访问 QML 单例，按项目既有模式（如 rename-occurrence）按主题名选色。
    const QColor linkColor =
        m_themeName == QLatin1String("dark") ? QColor(0x7e, 0xa8, 0xff) : QColor(0x3d, 0x63, 0xd1);
    m_editor->setMarkDecorations(
        QStringLiteral("nav-link"),
        {quickmirror::view::MarkDecoration{m_hover->linkFrom(), m_hover->linkTo(), linkColor,
                                           quickmirror::view::MarkStyle::Underline}});
}

void QuickIdeaController::syncCompletionContext() {
    if (m_editor == nullptr || m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        if (m_completion != nullptr) {
            m_completion->clearContext();
        }
        if (m_hover != nullptr) {
            m_hover->clearContext();
        }
        if (m_navigation != nullptr) {
            m_navigation->clearContext();
        }
        if (m_assist != nullptr) {
            m_assist->clearContext();
        }
        if (m_insight != nullptr) {
            m_insight->clearActiveDocument();
        }
        return;
    }
    const DocumentContext context = activeDocumentContext(m_editor->cursorPosition());
    if (m_completion != nullptr) {
        m_completion->setContext(context);
    }
    if (m_hover != nullptr) {
        m_hover->setContext(context);
    }
    if (m_navigation != nullptr) {
        m_navigation->setContext(context);
    }
    if (m_assist != nullptr) {
        m_assist->setContext(context);
    }
    if (m_insight != nullptr) {
        m_insight->setActiveDocument(context);
    }
}

bool QuickIdeaController::handleEditorKey(QKeyEvent *event) {
    if (m_completion == nullptr || event == nullptr) {
        return false;
    }
    if (event->type() == QEvent::KeyRelease) {
        // QuickMirror 不转发 release（修饰键跟踪由 HoverController 的窗口级 eventFilter 承担，
        // 见 attachPaneEditor）；此分支仅为类型完备性守卫。
        return false;
    }
    const int key = event->key();
    if (m_renameInPlaceActive) {
        if (matchesShortcut(event, QStringLiteral("rename"))) {
            openRenameDialogFromInPlace();
            return true;
        }
        const bool ctrlOrMeta = event->modifiers().testFlag(Qt::ControlModifier) ||
                                event->modifiers().testFlag(Qt::MetaModifier);
        if (key == Qt::Key_Return || key == Qt::Key_Enter || key == Qt::Key_Tab) {
            commitRenameInPlace();
            return true;
        }
        if (key == Qt::Key_Escape || (ctrlOrMeta && key == Qt::Key_Z)) {
            cancelRenameInPlace();
            return true;
        }
        if ((key == Qt::Key_Down || key == Qt::Key_Up) && !m_renameSuggestions.isEmpty()) {
            cycleRenameSuggestion(key == Qt::Key_Down ? 1 : -1);
            return true;
        }
        return false;
    }
    if (key == Qt::Key_Shift && !event->isAutoRepeat() &&
        (event->modifiers() & (Qt::ControlModifier | Qt::AltModifier | Qt::MetaModifier)) == 0) {
        const qint64 now = QDateTime::currentMSecsSinceEpoch();
        if (m_lastShiftPressMs > 0 && now - m_lastShiftPressMs <= 400) {
            m_lastShiftPressMs = 0;
            openSearchEverywhere(QStringLiteral("all"));
            return true;
        }
        m_lastShiftPressMs = now;
        return false;
    }
    if (key == Qt::Key_Escape && m_searchEverywhereVisible) {
        closeSearchEverywhere();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("search.files"))) {
        openSearchEverywhere(QStringLiteral("files"));
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("search.symbols"))) {
        openSearchEverywhere(QStringLiteral("symbols"));
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("search.recent"))) {
        openSearchEverywhere(QStringLiteral("recent"));
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("completion.manual"))) {
        m_completion->requestManual();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("hover"))) {
        if (m_hover != nullptr) {
            m_hover->requestHoverAtCursor();
        }
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("codeActions")) && m_assist != nullptr) {
        m_assist->requestCodeActions();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("rename"))) {
        requestRename();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("format")) && m_assist != nullptr) {
        m_assist->formatDocument();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("inlay.toggle")) && m_assist != nullptr) {
        setInlayHintsEnabled(!m_assist->inlayHintsEnabled());
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("inline.manual")) && m_assist != nullptr) {
        m_assist->requestInlineCompletion(false);
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("goto.implementation")) && m_navigation != nullptr) {
        m_navigation->gotoImplementation();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("goto.declaration")) && m_navigation != nullptr) {
        m_navigation->gotoDeclaration();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("references")) && m_navigation != nullptr) {
        m_navigation->findReferences();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("goto.definition")) && m_navigation != nullptr) {
        m_navigation->gotoDefinition();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("symbols.workspace")) && m_navigation != nullptr) {
        m_navigation->openSymbolSearch();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("symbols.document")) && m_navigation != nullptr) {
        m_navigation->findDocumentSymbols();
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("hierarchy.call")) && m_navigation != nullptr) {
        m_navigation->findCallHierarchy(true);
        return true;
    }
    if (matchesShortcut(event, QStringLiteral("hierarchy.type")) && m_navigation != nullptr) {
        m_navigation->findTypeHierarchy(true);
        return true;
    }
    if (!m_completion->visible()) {
        if (key == Qt::Key_Tab && m_assist != nullptr && m_assist->inlineCompletionVisible()) {
            m_assist->acceptInlineCompletion();
            return true;
        }
        // 就地用法弹窗的键盘路由（弹窗不抢焦点，由编辑器统一转交；对标 OpenIDEA
        // UsagesPopup.tsx:106-133 listNavigate）：↑↓/Enter/Esc，其它键不动。
        if (m_navigation != nullptr && m_navigation->usagesPopupVisible() &&
            (event->modifiers() & (Qt::ControlModifier | Qt::AltModifier | Qt::MetaModifier)) ==
                0) {
            const bool plain = (event->modifiers() & Qt::ShiftModifier) == 0;
            if (plain && key == Qt::Key_Down) {
                m_navigation->moveUsageSelection(1);
                return true;
            }
            if (plain && key == Qt::Key_Up) {
                m_navigation->moveUsageSelection(-1);
                return true;
            }
            if (plain && (key == Qt::Key_Return || key == Qt::Key_Enter)) {
                m_navigation->activateUsageItem();
                return true;
            }
        }
        if (key == Qt::Key_Escape) {
            bool handled = false;
            if (m_navigation != nullptr && m_navigation->usagesPopupVisible()) {
                m_navigation->dismissUsagesPopup();
                handled = true;
            }
            if (m_hover != nullptr && (m_hover->hoverVisible() || m_hover->signatureVisible())) {
                m_hover->dismiss();
                handled = true;
            }
            if (m_assist != nullptr) {
                if (m_assist->codeActionsVisible()) {
                    m_assist->closeCodeActions();
                    handled = true;
                }
                if (m_assist->inlineCompletionVisible()) {
                    m_assist->dismissInlineCompletion();
                    handled = true;
                }
            }
            return handled;
        }
        return false;
    }
    const int count = m_completion->model()->rowCount();
    switch (key) {
        case Qt::Key_Down:
            if (count > 0) {
                m_completion->setCurrentIndex((m_completion->currentIndex() + 1) % count);
            }
            return true;
        case Qt::Key_Up:
            if (count > 0) {
                const int current = m_completion->currentIndex();
                m_completion->setCurrentIndex((current <= 0 ? count : current) - 1);
            }
            return true;
        case Qt::Key_Return:
        case Qt::Key_Enter:
        case Qt::Key_Tab:
            if (m_completion->currentIndex() >= 0) {
                acceptCompletion(m_completion->currentIndex());
            }
            return true;
        case Qt::Key_Escape:
            m_completion->close();
            return true;
        default:
            return false;
    }
}

void QuickIdeaController::acceptCompletion(int row) {
    if (m_completion == nullptr || m_editor == nullptr || m_activeIndex < 0 ||
        m_activeIndex >= m_docs.size()) {
        return;
    }
    const CompletionModel::Item *item = m_completion->model()->itemAt(row);
    if (item == nullptr) {
        return;
    }
    const QString text = m_editor->text();
    const int cursor = m_editor->cursorPosition();
    const std::optional<CompletionApplication> application =
        buildCompletionApplication(text, cursor, item->raw);
    if (!application.has_value()) {
        m_completion->close();
        return;
    }
    std::vector<quickmirror::ChangeSpec> specs;
    specs.reserve(static_cast<std::size_t>(application->changes.size()));
    for (const CompletionChange &change : application->changes) {
        quickmirror::SingleChangeSpec spec;
        spec.from = change.from;
        spec.to = change.to;
        spec.insert = quickmirror::Text::fromString(change.insert);
        specs.emplace_back(std::move(spec));
    }
    const int oldLength = static_cast<int>(text.size());
    const quickmirror::ChangeSet changes =
        quickmirror::ChangeSet::of(quickmirror::ChangeSpec(std::move(specs)), oldLength);
    m_completion->close();
    if (!m_editor->applyChanges(changes, quickmirror::EditorSelection::single(application->cursor),
                                true, false)) {
        reportError(QStringLiteral("应用补全失败（文档已变化）"));
        return;
    }
    enqueueDocumentEdit(changes);
    updateCursorText();
}

void QuickIdeaController::acceptInlineCompletion() {
    if (m_assist != nullptr) {
        m_assist->acceptInlineCompletion();
    }
}

void QuickIdeaController::applyInlineAccept(const QString &text, int from, int to) {
    if (m_editor == nullptr || m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return;
    }
    const QString editorText = m_editor->text();
    const int size = static_cast<int>(editorText.size());
    const int clampedFrom = std::clamp(from, 0, size);
    const int clampedTo = std::clamp(to, clampedFrom, size);
    const quickmirror::ChangeSet changes = quickmirror::ChangeSet::of(
        quickmirror::ChangeSpec(quickmirror::SingleChangeSpec{clampedFrom, clampedTo,
                                                              quickmirror::Text::fromString(text)}),
        size);
    const int cursor = clampedFrom + static_cast<int>(text.size());
    if (!m_editor->applyChanges(changes, quickmirror::EditorSelection::single(cursor), true,
                                false)) {
        return;
    }
    enqueueDocumentEdit(changes);
    updateCursorText();
}

void QuickIdeaController::applyTextEdits(const QString &path, const QJsonArray &edits) {
    const auto buildChanges = [&edits](const QString &baseText,
                                       QVector<CompletionChange> *changes) {
        for (const auto &value : edits) {
            if (!value.isObject()) {
                continue;
            }
            const QJsonObject object = value.toObject();
            const QJsonObject range = object.value(QStringLiteral("range")).toObject();
            const QJsonObject start = range.value(QStringLiteral("start")).toObject();
            const QJsonObject end = range.value(QStringLiteral("end")).toObject();
            int from = offsetForTextPosition(baseText, start.value(QStringLiteral("line")).toInt(),
                                             start.value(QStringLiteral("col")).toInt());
            int to = offsetForTextPosition(baseText, end.value(QStringLiteral("line")).toInt(),
                                           end.value(QStringLiteral("col")).toInt());
            if (to < from) {
                std::swap(from, to);
            }
            const QString newText = object.contains(QStringLiteral("new_text"))
                                        ? object.value(QStringLiteral("new_text")).toString()
                                        : object.value(QStringLiteral("newText")).toString();
            changes->append(CompletionChange{from, to, newText});
        }
    };
    const auto toSpecs = [](const QVector<CompletionChange> &changes) {
        std::vector<quickmirror::ChangeSpec> specs;
        specs.reserve(static_cast<std::size_t>(changes.size()));
        for (const CompletionChange &change : changes) {
            specs.emplace_back(quickmirror::SingleChangeSpec{
                change.from, change.to, quickmirror::Text::fromString(change.insert)});
        }
        return specs;
    };

    if (const auto existing = indexOfPath(path); existing.has_value()) {
        const int index = *existing;
        DocSession &session = m_docs[index];
        const bool isActive = index == m_activeIndex && m_editor != nullptr;
        const QString baseText = materializeDocText(index);
        QVector<CompletionChange> parsed;
        buildChanges(baseText, &parsed);
        const QVector<CompletionChange> normalized = normalizeTextEditChanges(std::move(parsed));
        if (normalized.isEmpty()) {
            return;
        }
        const int oldLength = static_cast<int>(baseText.size());
        const quickmirror::ChangeSet changes =
            quickmirror::ChangeSet::of(quickmirror::ChangeSpec(toSpecs(normalized)), oldLength);
        if (isActive) {
            const quickmirror::EditorSelection mapped =
                quickmirror::EditorSelection::single(m_editor->cursorPosition()).map(changes, -1);
            if (!m_editor->applyChanges(changes, mapped.asSingle(), true, false)) {
                reportError(QStringLiteral("应用编辑失败（文档已变化）"));
                return;
            }
            enqueueDocumentEdit(changes);
            updateCursorText();
            return;
        }
        session.text = changes.apply(quickmirror::Text::fromString(baseText)).toString();
        session.textDirty = false;
        ++session.revision;
        session.pendingEdits.append(changesToEditArg(changes));
        session.dirty = true;
        session.needsSave = true;
        if (!session.saveBlocked) {
            session.saveError.clear();
        }
        emit openDocumentsChanged();
        pumpEdits(index);
        return;
    }
    if (!edits.isEmpty() && m_editor != nullptr && m_activeIndex >= 0) {
        // 路径不一致（例如虚拟文档）：按当前活动文档坐标应用仍然安全时由坐标夹取兜底。
        applyTextEdits(activePath(), edits);
    }
}

void QuickIdeaController::refreshInlayDecorations() {
    if (m_editor == nullptr) {
        return;
    }
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size() || m_assist == nullptr ||
        !m_assist->inlayHintsEnabled()) {
        m_editor->clearDecorations(QStringLiteral("inlay"));
        return;
    }
    std::vector<quickmirror::view::InlayDecoration> inlays;
    inlays.reserve(static_cast<std::size_t>(m_assist->inlayHints().size()));
    for (const EditorAssistController::InlayHint &hint : m_assist->inlayHints()) {
        quickmirror::view::InlayDecoration inlay;
        inlay.pos = hint.pos;
        inlay.text = hint.label;
        inlay.color =
            hint.kind == QLatin1String("type") ? QColor(100, 110, 125) : QColor(135, 110, 60);
        inlay.background = QColor(235, 240, 246, 160);
        inlay.paddingLeft = hint.paddingLeft;
        inlay.paddingRight = hint.paddingRight;
        inlays.push_back(std::move(inlay));
    }
    m_editor->setInlayDecorations(QStringLiteral("inlay"), std::move(inlays));
}

void QuickIdeaController::applyConflictResolution(const QString &path, const QString &text) {
    if (const auto existing = indexOfPath(path); existing.has_value()) {
        const int index = *existing;
        DocSession &session = m_docs[index];
        const bool isActive = index == m_activeIndex && m_editor != nullptr;
        const QString baseText = materializeDocText(index);
        const quickmirror::ChangeSet changes = quickmirror::ChangeSet::of(
            quickmirror::ChangeSpec(quickmirror::SingleChangeSpec{
                0, static_cast<int>(baseText.size()), quickmirror::Text::fromString(text)}),
            static_cast<int>(baseText.size()));
        if (isActive) {
            const int cursor = std::min(m_editor->cursorPosition(), static_cast<int>(text.size()));
            if (m_editor->applyChanges(changes, quickmirror::EditorSelection::single(cursor), true,
                                       false)) {
                enqueueDocumentEdit(changes);
                updateCursorText();
            }
        } else {
            session.text = text;
            session.textDirty = false;
            ++session.revision;
            session.pendingEdits.append(changesToEditArg(changes));
            session.dirty = true;
            session.needsSave = true;
            if (!session.saveBlocked) {
                session.saveError.clear();
            }
            emit openDocumentsChanged();
            pumpEdits(index);
        }
        return;
    }
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        reportError(QStringLiteral("写入冲突解决结果失败：%1").arg(path));
        return;
    }
    file.write(text.toUtf8());
    file.close();
    if (m_projectOpen) {
        m_fileTree->refresh();
    }
}

void QuickIdeaController::refreshIndexStatus() {
    if (!m_client->ready() || !m_projectOpen) {
        return;
    }
    m_client->invoke(QStringLiteral("index_status"), {}, [this](const RpcResult &result) {
        if (!result.ok || !result.result.isObject()) {
            return;
        }
        const QJsonObject object = result.result.toObject();
        const bool wasIndexing = m_indexing;
        m_indexing = object.value(QStringLiteral("indexing")).toBool();
        m_indexFiles = object.value(QStringLiteral("files")).toInt();
        m_indexSymbols = object.value(QStringLiteral("symbols")).toInt();
        if (wasIndexing != m_indexing) {
            emit indexingChanged();
        }
        emit indexStatusChanged();
    });
}

void QuickIdeaController::refreshLspServers() {
    if (m_insight == nullptr || m_insight->lsp() == nullptr || !m_client->ready()) {
        return;
    }
    m_insight->lsp()->servers([this](const RpcResult &result) {
        if (!result.ok || !result.result.isArray()) {
            return;
        }
        QVariantList servers;
        for (const auto &value : result.result.toArray()) {
            if (!value.isObject()) {
                continue;
            }
            const QJsonObject object = value.toObject();
            QVariantMap map;
            map.insert(QStringLiteral("id"), object.value(QStringLiteral("id")).toInt());
            map.insert(QStringLiteral("name"), object.value(QStringLiteral("name")).toString());
            map.insert(QStringLiteral("root"), object.value(QStringLiteral("root")).toString());
            map.insert(QStringLiteral("status"), object.value(QStringLiteral("status")).toString());
            map.insert(QStringLiteral("pid"), object.value(QStringLiteral("pid")).toInt());
            map.insert(QStringLiteral("message"), QString());
            QVariantList languages;
            for (const auto &language : object.value(QStringLiteral("languages")).toArray()) {
                languages.append(language.toString());
            }
            map.insert(QStringLiteral("languages"), languages);
            servers.append(map);
        }
        m_lspServers = std::move(servers);
        rebuildLspSummary();
    });
}

void QuickIdeaController::rebuildLspSummary() {
    QStringList names;
    bool hasError = false;
    bool hasBusy = false;
    bool hasReady = false;
    for (const QVariant &value : m_lspServers) {
        const QVariantMap server = value.toMap();
        const QString status = server.value(QStringLiteral("status")).toString();
        if (status == QLatin1String("crashed") || status == QLatin1String("misconfigured") ||
            status == QLatin1String("missing")) {
            hasError = true;
        }
        if (status == QLatin1String("starting") || status == QLatin1String("busy")) {
            hasBusy = true;
        }
        if (status == QLatin1String("ready")) {
            hasReady = true;
        }
        if (status != QLatin1String("stopped")) {
            const QString name = server.value(QStringLiteral("name")).toString();
            if (!name.isEmpty() && !names.contains(name)) {
                names.append(name);
            }
        }
    }
    if (names.isEmpty()) {
        for (const QVariant &value : m_lspServers) {
            const QString name = value.toMap().value(QStringLiteral("name")).toString();
            if (!name.isEmpty() && !names.contains(name)) {
                names.append(name);
            }
        }
    }
    QString summary;
    if (!names.isEmpty()) {
        summary = names.size() == 1
                      ? names.first()
                      : QStringLiteral("%1 +%2").arg(names.first()).arg(names.size() - 1);
    }
    m_lspStatusTone = hasError   ? QStringLiteral("error")
                      : hasBusy  ? QStringLiteral("busy")
                      : hasReady ? QStringLiteral("ok")
                                 : QStringLiteral("idle");
    m_lspStatusSummary = summary;
    emit lspServersChanged();
}

void QuickIdeaController::restartLanguageServer(int serverId) {
    if (m_insight == nullptr || m_insight->lsp() == nullptr) {
        return;
    }
    m_insight->lsp()->restartServer(serverId, [this](const RpcResult &result) {
        if (!result.ok) {
            reportError(QStringLiteral("重启语言服务器失败：%1").arg(result.error.message));
            return;
        }
        refreshLspServers();
    });
}

void QuickIdeaController::openSearchEverywhere(const QString &tab) {
    m_searchEverywhereTab = tab.isEmpty() ? QStringLiteral("all") : tab;
    m_searchEverywhereVisible = true;
    m_searchEverywhereQuery.clear();
    m_searchEverywhereResults.clear();
    m_searchEverywhereStatus =
        m_searchEverywhereTab == QLatin1String("recent") ? QStringLiteral("最近文件") : QString();
    ++m_searchGeneration;
    emit searchEverywhereChanged();
    if (m_searchEverywhereTab == QLatin1String("recent")) {
        runSearchEverywhereQuery();
    }
}

void QuickIdeaController::closeSearchEverywhere() {
    if (!m_searchEverywhereVisible) {
        return;
    }
    m_searchEverywhereVisible = false;
    ++m_searchGeneration;
    m_searchTimer.stop();
    emit searchEverywhereChanged();
}

void QuickIdeaController::setSearchEverywhereQuery(const QString &query) {
    if (m_searchEverywhereQuery == query) {
        return;
    }
    m_searchEverywhereQuery = query;
    emit searchEverywhereChanged();
    if (m_searchEverywhereTab != QLatin1String("recent")) {
        m_searchTimer.start();
    }
}

void QuickIdeaController::openSearchEverywhereResult(int row) {
    if (row < 0 || row >= m_searchEverywhereResults.size()) {
        return;
    }
    const QVariantMap map = m_searchEverywhereResults.at(row).toMap();
    const QString path = map.value(QStringLiteral("path")).toString();
    const int line = map.value(QStringLiteral("line")).toInt();
    const int col = map.value(QStringLiteral("col")).toInt();
    const int endCol = map.value(QStringLiteral("endCol")).toInt();
    closeSearchEverywhere();
    if (!path.isEmpty()) {
        openSearchResult(path, line, col, endCol, 0);
    }
}

void QuickIdeaController::runSearchEverywhereQuery() {
    if (!m_client->ready() || !m_projectOpen) {
        return;
    }
    const quint64 generation = ++m_searchGeneration;
    const QString tab = m_searchEverywhereTab;
    if (tab == QLatin1String("recent")) {
        m_client->invoke(
            QStringLiteral("recent_files"), {}, [this, generation](const RpcResult &result) {
                if (generation != m_searchGeneration) {
                    return;
                }
                QVariantList results;
                if (result.ok) {
                    for (const auto &value : result.result.toArray()) {
                        const QString path = value.toString();
                        QVariantMap map;
                        map.insert(QStringLiteral("name"), QFileInfo(path).fileName());
                        map.insert(QStringLiteral("detail"), path);
                        map.insert(QStringLiteral("path"), path);
                        map.insert(QStringLiteral("line"), 0);
                        map.insert(QStringLiteral("col"), 0);
                        map.insert(QStringLiteral("endCol"), 0);
                        map.insert(QStringLiteral("kind"), QStringLiteral("file"));
                        results.append(map);
                    }
                }
                m_searchEverywhereResults = std::move(results);
                m_searchEverywhereStatus =
                    QStringLiteral("%1 个最近文件").arg(m_searchEverywhereResults.size());
                emit searchEverywhereChanged();
            });
        return;
    }
    const QString query = m_searchEverywhereQuery.trimmed();
    if (query.isEmpty()) {
        m_searchEverywhereResults.clear();
        m_searchEverywhereStatus.clear();
        emit searchEverywhereChanged();
        return;
    }
    auto finish = [this, generation]() {
        if (generation != m_searchGeneration) {
            return;
        }
        m_searchEverywhereStatus =
            QStringLiteral("%1 个结果").arg(m_searchEverywhereResults.size());
        emit searchEverywhereChanged();
    };
    const bool wantSymbols = tab == QLatin1String("all") || tab == QLatin1String("symbols");
    const bool wantFiles = tab == QLatin1String("all") || tab == QLatin1String("files");
    m_searchEverywhereResults.clear();
    m_searchEverywhereStatus = QStringLiteral("搜索中…");
    emit searchEverywhereChanged();
    if (wantSymbols) {
        m_client->invoke(
            QStringLiteral("find_symbols"),
            QJsonObject{{QStringLiteral("query"), query},
                        {QStringLiteral("filter"), QStringLiteral("all")},
                        {QStringLiteral("limit"), 60}},
            [this, generation, wantFiles, query, finish](const RpcResult &result) {
                if (generation != m_searchGeneration) {
                    return;
                }
                if (result.ok) {
                    for (const auto &value : result.result.toArray()) {
                        const QJsonObject object = value.toObject();
                        const QJsonObject range = object.value(QStringLiteral("range")).toObject();
                        const QJsonObject start = range.value(QStringLiteral("start")).toObject();
                        const QJsonObject end = range.value(QStringLiteral("end")).toObject();
                        QVariantMap map;
                        map.insert(QStringLiteral("name"),
                                   object.value(QStringLiteral("name")).toString());
                        map.insert(QStringLiteral("kind"),
                                   object.value(QStringLiteral("kind")).toString());
                        const QString container =
                            object.value(QStringLiteral("container")).toString();
                        const QString rel = object.value(QStringLiteral("relPath")).toString();
                        map.insert(
                            QStringLiteral("detail"),
                            container.isEmpty() ? rel : container + QStringLiteral(" · ") + rel);
                        map.insert(QStringLiteral("path"),
                                   object.value(QStringLiteral("path")).toString());
                        map.insert(QStringLiteral("line"),
                                   start.value(QStringLiteral("line")).toInt());
                        map.insert(QStringLiteral("col"),
                                   start.value(QStringLiteral("col")).toInt());
                        map.insert(QStringLiteral("endCol"),
                                   end.value(QStringLiteral("col")).toInt());
                        m_searchEverywhereResults.append(map);
                    }
                }
                if (!wantFiles) {
                    finish();
                    return;
                }
                m_client->invoke(
                    QStringLiteral("find_files"),
                    QJsonObject{{QStringLiteral("query"), query}, {QStringLiteral("limit"), 60}},
                    [this, generation, finish](const RpcResult &fileResult) {
                        if (generation != m_searchGeneration) {
                            return;
                        }
                        if (fileResult.ok) {
                            for (const auto &value : fileResult.result.toArray()) {
                                const QJsonObject object = value.toObject();
                                const QString path =
                                    object.value(QStringLiteral("path")).toString();
                                QVariantMap map;
                                map.insert(QStringLiteral("name"), QFileInfo(path).fileName());
                                map.insert(QStringLiteral("kind"), QStringLiteral("file"));
                                map.insert(QStringLiteral("detail"),
                                           object.value(QStringLiteral("relPath")).toString());
                                map.insert(QStringLiteral("path"), path);
                                map.insert(QStringLiteral("line"), 0);
                                map.insert(QStringLiteral("col"), 0);
                                map.insert(QStringLiteral("endCol"), 0);
                                m_searchEverywhereResults.append(map);
                            }
                        }
                        finish();
                    });
            });
        return;
    }
    if (wantFiles) {
        m_client->invoke(
            QStringLiteral("find_files"),
            QJsonObject{{QStringLiteral("query"), query}, {QStringLiteral("limit"), 60}},
            [this, generation, finish](const RpcResult &fileResult) {
                if (generation != m_searchGeneration) {
                    return;
                }
                if (fileResult.ok) {
                    for (const auto &value : fileResult.result.toArray()) {
                        const QJsonObject object = value.toObject();
                        const QString path = object.value(QStringLiteral("path")).toString();
                        QVariantMap map;
                        map.insert(QStringLiteral("name"), QFileInfo(path).fileName());
                        map.insert(QStringLiteral("kind"), QStringLiteral("file"));
                        map.insert(QStringLiteral("detail"),
                                   object.value(QStringLiteral("relPath")).toString());
                        map.insert(QStringLiteral("path"), path);
                        map.insert(QStringLiteral("line"), 0);
                        map.insert(QStringLiteral("col"), 0);
                        map.insert(QStringLiteral("endCol"), 0);
                        m_searchEverywhereResults.append(map);
                    }
                }
                finish();
            });
    }
}

void QuickIdeaController::clearSyntaxHighlights() {
    ++m_syntaxGeneration;
    if (m_editor != nullptr) {
        m_editor->clearDecorations(QStringLiteral("syntax"));
    }
}

void QuickIdeaController::refreshSyntaxHighlights() {
    if (m_insight == nullptr || m_insight->lsp() == nullptr || m_editor == nullptr ||
        m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        clearSyntaxHighlights();
        return;
    }
    const quint64 generation = ++m_syntaxGeneration;
    const DocSession &active = m_docs.at(m_activeIndex);
    if (active.docId < 0) {
        return;
    }
    m_insight->lsp()->syntaxHighlights(
        active.docId, [this, generation, docId = active.docId](const RpcResult &result) {
            if (generation != m_syntaxGeneration) {
                return;
            }
            if (!result.ok || !result.result.isObject()) {
                applySyntaxHighlights(generation, docId, QJsonObject());
                return;
            }
            applySyntaxHighlights(generation, docId, result.result.toObject());
        });
}

void QuickIdeaController::applySyntaxHighlights(quint64 generation, int docId,
                                                const QJsonObject &result) {
    if (generation != m_syntaxGeneration || m_editor == nullptr || m_activeIndex < 0 ||
        m_activeIndex >= m_docs.size() || m_docs.at(m_activeIndex).docId != docId) {
        return;
    }
    const bool dark = m_themeName == QLatin1String("dark");
    std::vector<quickmirror::view::MarkDecoration> marks;
    const QJsonArray data = result.value(QStringLiteral("data")).toArray();
    const QJsonArray kinds = result.value(QStringLiteral("kinds")).toArray();
    const QStringList kindNames = {
        QStringLiteral("keyword"),       QStringLiteral("string"),
        QStringLiteral("stringSpecial"), QStringLiteral("escape"),
        QStringLiteral("regexp"),        QStringLiteral("atom"),
        QStringLiteral("number"),        QStringLiteral("constant"),
        QStringLiteral("comment"),       QStringLiteral("docComment"),
        QStringLiteral("function"),      QStringLiteral("functionCall"),
        QStringLiteral("builtin"),       QStringLiteral("type"),
        QStringLiteral("namespace"),     QStringLiteral("variable"),
        QStringLiteral("selfVariable"),  QStringLiteral("property"),
        QStringLiteral("attribute"),     QStringLiteral("macro"),
        QStringLiteral("label"),         QStringLiteral("tag"),
        QStringLiteral("operator"),      QStringLiteral("punctuation"),
    };
    for (int i = 0; i + 2 < static_cast<int>(data.size()); i += 3) {
        const int from = data.at(i).toInt();
        const int to = data.at(i + 1).toInt();
        const int kindIndex = data.at(i + 2).toInt();
        if (from < 0 || to <= from) {
            continue;
        }
        QString kind;
        if (kindIndex >= 0 && kindIndex < static_cast<int>(kinds.size())) {
            kind = kinds.at(kindIndex).toString();
        }
        if (kind.isEmpty() && kindIndex >= 0 && kindIndex < static_cast<int>(kindNames.size())) {
            kind = kindNames.at(kindIndex);
        }
        marks.push_back(quickmirror::view::MarkDecoration{
            from, to, syntaxHighlightColor(kind, dark), quickmirror::view::MarkStyle::Foreground});
    }
    const QString path = m_docs.at(m_activeIndex).path;
    if (marks.empty()) {
        const QString language = languageForPath(path);
        if (!language.isEmpty() && m_editor->documentLength() > 0) {
            marks = buildLexicalHighlightMarks(m_editor->text(), language, dark);
        }
    }
    if (m_editor->documentLength() > 0) {
        m_editor->setMarkDecorations(QStringLiteral("syntax"), std::move(marks));
    }
}

void QuickIdeaController::runWhenSynced(std::function<void()> callback,
                                        std::function<void()> fail) {
    if (!callback) {
        return;
    }
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size() || m_editor == nullptr) {
        callback();
        return;
    }
    const DocSession &session = m_docs.at(m_activeIndex);
    if (session.saveBlocked) {
        if (fail) {
            fail();
        }
        return;
    }
    if (session.pendingEdits.isEmpty() && !session.editInFlight && !session.resyncing) {
        callback();
        return;
    }
    m_syncWaiters.append(SyncWaiter{std::move(callback), std::move(fail)});
    pumpEdits(m_activeIndex);
}

void QuickIdeaController::flushSyncWaiters() {
    if (m_syncWaiters.isEmpty()) {
        return;
    }
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        failSyncWaiters();
        return;
    }
    const DocSession &session = m_docs.at(m_activeIndex);
    if (!session.pendingEdits.isEmpty() || session.editInFlight || session.resyncing) {
        return;
    }
    const QVector<SyncWaiter> waiters = std::exchange(m_syncWaiters, {});
    for (const SyncWaiter &waiter : waiters) {
        if (waiter.deliver) {
            waiter.deliver();
        }
    }
}

void QuickIdeaController::failSyncWaiters() {
    if (m_syncWaiters.isEmpty()) {
        return;
    }
    const QVector<SyncWaiter> waiters = std::exchange(m_syncWaiters, {});
    for (const SyncWaiter &waiter : waiters) {
        if (waiter.fail) {
            waiter.fail();
        }
    }
}

void QuickIdeaController::setRenameSuggestions(const QStringList &suggestions) {
    QStringList unique;
    for (const QString &raw : suggestions) {
        if (!raw.isEmpty() && !unique.contains(raw)) {
            unique.append(raw);
        }
    }
    if (m_renameSuggestions == unique) {
        return;
    }
    m_renameSuggestions = unique;
    emit renameChanged();
}

void QuickIdeaController::setRenameDialogText(const QString &text) {
    if (m_renameDialogText == text) {
        return;
    }
    m_renameDialogText = text;
    emit renameChanged();
}

bool QuickIdeaController::cycleRenameSuggestion(int delta) {
    if (m_renameSuggestions.isEmpty()) {
        return false;
    }
    QString current;
    if (m_renameInPlaceActive && m_editor != nullptr) {
        current = m_editor->linkedEditTypedName();
    } else if (m_renameDialogVisible) {
        current = m_renameDialogText;
    } else {
        return false;
    }
    const int count = static_cast<int>(m_renameSuggestions.size());
    int index = static_cast<int>(m_renameSuggestions.indexOf(current));
    if (index < 0) {
        index = delta > 0 ? -1 : 0;
    }
    const int next = (index + delta + count * 2) % count;
    const QString name = m_renameSuggestions.at(next);
    applyRenameSuggestion(name);
    return true;
}

void QuickIdeaController::applyRenameSuggestion(const QString &name) {
    if (m_renameSuggestions.isEmpty() || !m_renameSuggestions.contains(name)) {
        return;
    }
    if (m_renameInPlaceActive && m_editor != nullptr) {
        if (m_editor->setLinkedEditText(name)) {
            emit renameChanged();
        }
        return;
    }
    if (m_renameDialogVisible) {
        setRenameDialogText(name);
    }
}

void QuickIdeaController::setRenameSearchComments(bool enabled) {
    if (m_renameSearchComments == enabled) {
        return;
    }
    m_renameSearchComments = enabled;
    emit renameChanged();
}

void QuickIdeaController::setRenameScope(const QString &scope) {
    const QString normalized = scope == QLatin1String("project")     ? QStringLiteral("project")
                               : scope == QLatin1String("directory") ? QStringLiteral("directory")
                                                                     : QStringLiteral("file");
    if (m_renameScope == normalized) {
        return;
    }
    m_renameScope = normalized;
    emit renameChanged();
}

void QuickIdeaController::setRenameDialogVisible(bool visible) {
    if (m_renameDialogVisible == visible) {
        return;
    }
    m_renameDialogVisible = visible;
    emit renameChanged();
}

void QuickIdeaController::clearRenameOccurrenceMarks() {
    if (m_editor != nullptr) {
        m_editor->clearDecorations(QStringLiteral("rename-occurrence"));
    }
}

void QuickIdeaController::showRenameDialog(const QString &oldName, const QString &initial,
                                           const QString &note) {
    m_renameOldName = oldName;
    m_renameDialogTitle = QStringLiteral("Rename '%1'").arg(oldName);
    m_renameDialogInitial = initial;
    m_renameDialogText = initial;
    m_renameDialogNote = note;
    m_renameDialogVisible = true;
    emit renameChanged();
}

void QuickIdeaController::requestRename() {
    if (m_renameInPlaceActive) {
        openRenameDialogFromInPlace();
        return;
    }
    if (m_editor == nullptr || m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        reportError(QStringLiteral("没有可重命名的活动文档"));
        return;
    }
    if (m_editor->readOnly() || m_docs.at(m_activeIndex).readOnly) {
        emit statusMessage(QStringLiteral("文件只读，无法重命名"));
        return;
    }
    if (m_renameDialogVisible || m_renamePreviewVisible) {
        return;
    }
    const DocSession &active = m_docs.at(m_activeIndex);
    const QString text = m_editor->text();
    const int cursor = std::clamp(m_editor->cursorPosition(), 0, static_cast<int>(text.size()));
    const TextPosition position = textPositionForOffset(text, cursor);
    m_renameDocId = active.docId;
    m_renamePath = active.path;
    m_renameLanguage = active.language.isEmpty() ? languageForPath(active.path) : active.language;
    m_renameLine = position.line;
    m_renameCol = position.col;
    resetSyntaxRenamePlan();
    m_renameSuggestions.clear();
    m_renameDialogText.clear();
    emit renameChanged();
    const quint64 generation = ++m_renameGeneration;
    runWhenSynced([this, generation]() {
        if (generation == m_renameGeneration) {
            requestRenamePrepare(generation);
        }
    });
}

void QuickIdeaController::requestRenamePrepare(quint64 generation) {
    if (m_insight == nullptr || m_insight->lsp() == nullptr || m_renameDocId < 0 ||
        generation != m_renameGeneration || m_editor == nullptr) {
        return;
    }
    m_insight->lsp()->prepareRename(
        m_renameDocId, m_renameLine, m_renameCol, [this, generation](const RpcResult &result) {
            if (generation != m_renameGeneration || m_editor == nullptr) {
                return;
            }
            if (!result.ok) {
                if (result.error.kind == QLatin1String("cancelled")) {
                    return;
                }
                startSyntaxRename(generation, m_renameLine, m_renameCol,
                                  isNoServerError(result.error), result.error.message);
                return;
            }
            if (!result.result.isObject()) {
                if (m_insight != nullptr && m_insight->lsp() != nullptr) {
                    m_insight->lsp()->syntaxErrors(
                        m_renameDocId, [this, generation](const RpcResult &errors) {
                            if (generation != m_renameGeneration) {
                                return;
                            }
                            const QJsonArray list =
                                errors.result.toObject().value(QStringLiteral("errors")).toArray();
                            if (errors.ok && !list.isEmpty()) {
                                startSyntaxRename(generation, m_renameLine, m_renameCol, false,
                                                  QString());
                            } else {
                                emit statusMessage(QStringLiteral("此元素无法重命名"));
                            }
                        });
                }
                return;
            }
            const QJsonObject object = result.result.toObject();
            const QString placeholder = object.value(QStringLiteral("placeholder")).toString();
            const QJsonObject range = object.value(QStringLiteral("range")).toObject();
            const QString text = m_editor->text();
            int from = -1;
            int to = -1;
            if (range.contains(QStringLiteral("start")) && range.contains(QStringLiteral("end"))) {
                const QJsonObject start = range.value(QStringLiteral("start")).toObject();
                const QJsonObject end = range.value(QStringLiteral("end")).toObject();
                from = offsetForTextPosition(text, start.value(QStringLiteral("line")).toInt(),
                                             start.value(QStringLiteral("col")).toInt());
                to = offsetForTextPosition(text, end.value(QStringLiteral("line")).toInt(),
                                           end.value(QStringLiteral("col")).toInt());
            }
            if (from < 0 || to <= from) {
                const QString word =
                    placeholder.isEmpty()
                        ? text.mid(wordStartOffset(text, m_editor->cursorPosition()),
                                   wordEndOffset(text, m_editor->cursorPosition()) -
                                       wordStartOffset(text, m_editor->cursorPosition()))
                        : placeholder;
                showRenameDialog(word.isEmpty() ? text : word, word, QString());
                return;
            }
            from = std::clamp(from, 0, static_cast<int>(text.size()));
            to = std::clamp(to, from, static_cast<int>(text.size()));
            const QString oldName = text.mid(from, to - from);
            if (oldName.isEmpty()) {
                showRenameDialog(placeholder, placeholder, QString());
                return;
            }
            m_renameFrom = from;
            m_renameTo = to;
            m_renameOldName = oldName;
            beginInPlaceRename(from, to, oldName);
        });
}

void QuickIdeaController::beginInPlaceRename(int primaryFrom, int primaryTo,
                                             const QString &oldName) {
    if (m_editor == nullptr || m_insight == nullptr || m_insight->lsp() == nullptr) {
        return;
    }
    const quint64 generation = m_renameGeneration;
    const QString text = m_editor->text();
    const int docLine = m_renameLine;
    const int docCol = m_renameCol;
    m_insight->lsp()->documentHighlights(
        m_renameDocId, docLine, docCol,
        [this, generation, primaryFrom, primaryTo, oldName, text](const RpcResult &result) {
            if (generation != m_renameGeneration || m_editor == nullptr ||
                m_editor->text() != text) {
                return;
            }
            std::vector<std::pair<int, int>> linked;
            if (result.ok && result.result.isArray()) {
                for (const auto &value : result.result.toArray()) {
                    if (!value.isObject()) {
                        continue;
                    }
                    const QJsonObject range =
                        value.toObject().value(QStringLiteral("range")).toObject();
                    const QJsonObject start = range.value(QStringLiteral("start")).toObject();
                    const QJsonObject end = range.value(QStringLiteral("end")).toObject();
                    int from =
                        offsetForTextPosition(text, start.value(QStringLiteral("line")).toInt(),
                                              start.value(QStringLiteral("col")).toInt());
                    int to = offsetForTextPosition(text, end.value(QStringLiteral("line")).toInt(),
                                                   end.value(QStringLiteral("col")).toInt());
                    if (to < from) {
                        std::swap(from, to);
                    }
                    if (to <= from || (to > primaryFrom && from < primaryTo)) {
                        continue;
                    }
                    if (text.mid(from, to - from) != oldName) {
                        continue;
                    }
                    linked.emplace_back(from, to);
                }
            }
            std::sort(linked.begin(), linked.end());
            linked.erase(std::unique(linked.begin(), linked.end()), linked.end());
            std::vector<quickmirror::view::MarkDecoration> marks;
            const QColor occurrenceColor = m_themeName == QLatin1String("dark")
                                               ? QColor(255, 205, 90, 110)
                                               : QColor(255, 213, 79, 120);
            const auto addMark = [&marks, occurrenceColor](int from, int to) {
                marks.push_back(quickmirror::view::MarkDecoration{
                    from, to, occurrenceColor, quickmirror::view::MarkStyle::Background});
            };
            addMark(primaryFrom, primaryTo);
            for (const auto &[from, to] : linked) {
                addMark(from, to);
            }
            m_editor->setMarkDecorations(QStringLiteral("rename-occurrence"), marks);
            m_renameInPlaceActive = true;
            m_renameFrom = primaryFrom;
            m_renameTo = primaryTo;
            m_renameOldName = oldName;
            const QString keys = shortcutText(QStringLiteral("rename"));
            m_renameHintText = keys.isEmpty()
                                   ? QStringLiteral("Enter 提交 · Esc 取消")
                                   : QStringLiteral("按 %1 显示包含更多选项的对话框").arg(keys);
            m_editor->beginLinkedEdit(primaryFrom, primaryTo, linked);
            emit renameChanged();
        });
}

void QuickIdeaController::commitRenameInPlace() {
    if (!m_renameInPlaceActive || m_editor == nullptr) {
        return;
    }
    m_renameSuppressEditorSync = true;
    const QString typed = m_editor->endLinkedEdit();
    m_renameSuppressEditorSync = false;
    m_renameInPlaceActive = false;
    m_renameHintText.clear();
    m_renameSuggestions.clear();
    m_renameDialogText.clear();
    clearRenameOccurrenceMarks();
    emit renameChanged();
    updateCursorText();
    const QString trimmed = typed.trimmed();
    if (!trimmed.isEmpty() && trimmed != m_renameOldName) {
        finishRename(m_renameOldName, trimmed);
    }
}

void QuickIdeaController::cancelRenameInPlace() {
    if (!m_renameInPlaceActive || m_editor == nullptr) {
        return;
    }
    m_renameSuppressEditorSync = true;
    (void)m_editor->cancelLinkedEdit();
    m_renameSuppressEditorSync = false;
    m_renameInPlaceActive = false;
    m_renameHintText.clear();
    m_renameSuggestions.clear();
    m_renameDialogText.clear();
    clearRenameOccurrenceMarks();
    emit renameChanged();
    updateCursorText();
}

void QuickIdeaController::openRenameDialogFromInPlace() {
    if (!m_renameInPlaceActive || m_editor == nullptr) {
        return;
    }
    m_renameSuppressEditorSync = true;
    const QString typed = m_editor->endLinkedEdit();
    m_renameSuppressEditorSync = false;
    m_renameInPlaceActive = false;
    m_renameHintText.clear();
    clearRenameOccurrenceMarks();
    emit renameChanged();
    updateCursorText();
    showRenameDialog(m_renameOldName, typed, QString());
}

void QuickIdeaController::submitRenameDialog(const QString &name) {
    const QString trimmed = name.trimmed();
    setRenameDialogVisible(false);
    if (m_renameSyntaxPlan) {
        m_renameSuggestions.clear();
        if (trimmed.isEmpty() || trimmed == m_syntaxOldName) {
            resetSyntaxRenamePlan();
            return;
        }
        finishSyntaxRename(trimmed);
        return;
    }
    m_renameSuggestions.clear();
    if (trimmed.isEmpty() || trimmed == m_renameOldName || m_renameOldName.isEmpty()) {
        return;
    }
    finishRename(m_renameOldName, trimmed);
}

void QuickIdeaController::cancelRenameDialog() {
    setRenameDialogVisible(false);
    m_renameDialogNote.clear();
    m_renameSuggestions.clear();
    m_renameDialogText.clear();
    resetSyntaxRenamePlan();
}

void QuickIdeaController::applyRenameEdit(const QJsonObject &edit) {
    if (m_insight == nullptr || m_insight->lsp() == nullptr) {
        return;
    }
    m_insight->lsp()->applyWorkspaceEdit(edit, [this](const RpcResult &result) {
        if (!result.ok) {
            reportError(QStringLiteral("应用重命名失败：%1").arg(result.error.message));
            return;
        }
        emit statusMessage(QStringLiteral("重命名完成"));
    });
}

void QuickIdeaController::confirmRenamePreview() {
    if (!m_renamePreviewVisible) {
        return;
    }
    m_renamePreviewVisible = false;
    const QJsonObject edit = m_renamePreviewEdit;
    const bool applySyntax = m_renamePreviewApplySyntax;
    const bool applyFile = m_renamePreviewApplyFile;
    const QString syntaxName = m_syntaxNewName;
    m_renamePreviewEdit = {};
    m_renamePreviewApplySyntax = false;
    m_renamePreviewApplyFile = false;
    emit renameChanged();
    if (applyFile) {
        applyFileRenameMove(edit);
        return;
    }
    if (applySyntax) {
        applySyntaxRenameChanges(syntaxName);
        return;
    }
    applyRenameEdit(edit);
}

void QuickIdeaController::cancelRenamePreview() {
    if (!m_renamePreviewVisible) {
        return;
    }
    m_renamePreviewVisible = false;
    m_renamePreviewEdit = {};
    m_renamePreviewApplySyntax = false;
    if (m_renamePreviewApplyFile) {
        m_renamePreviewApplyFile = false;
        resetFileRenameState();
    }
    resetSyntaxRenamePlan();
    emit renameChanged();
}

void QuickIdeaController::finishRename(const QString &oldName, const QString &newName) {
    if (m_insight == nullptr || m_insight->lsp() == nullptr || m_renameDocId < 0 ||
        newName.isEmpty() || newName == oldName) {
        return;
    }
    if (m_pendingRenameRequest > 0) {
        m_insight->lsp()->cancelRequest(m_pendingRenameRequest);
        m_pendingRenameRequest = 0;
    }
    const quint64 generation = ++m_renameGeneration;
    emit statusMessage(QStringLiteral("正在重命名…"));
    m_pendingRenameRequest = m_insight->lsp()->rename(
        m_renameDocId, m_renameLine, m_renameCol, newName,
        [this, generation, oldName, newName](const RpcResult &result) {
            if (generation != m_renameGeneration) {
                return;
            }
            m_pendingRenameRequest = 0;
            if (!result.ok) {
                reportError(QStringLiteral("重命名失败：%1").arg(result.error.message));
                return;
            }
            if (!result.result.isObject()) {
                return;
            }
            const QJsonObject object = result.result.toObject();
            const QJsonObject edit = object.value(QStringLiteral("edit")).toObject();
            const QString incomplete = object.value(QStringLiteral("incomplete")).toString();
            QString note;
            if (incomplete == QLatin1String("indexing")) {
                note = QStringLiteral("可能不完整：语言服务器仍在索引");
            } else if (incomplete == QLatin1String("tooManyFiles")) {
                note = QStringLiteral("可能不完整：引用文件过多");
            } else if (incomplete == QLatin1String("filesSkipped")) {
                note = QStringLiteral("可能不完整：部分文件过大或不可读");
            }
            QString searchRoot;
            if (m_renameScope == QLatin1String("project") && !m_projectRoot.isEmpty()) {
                searchRoot = m_projectRoot;
            } else if (m_renameScope == QLatin1String("directory") && !m_renamePath.isEmpty()) {
                searchRoot = QFileInfo(m_renamePath).absolutePath();
            }
            const QString fallbackPath = m_renamePath;
            const bool scanNeeded = m_renameSearchComments && !oldName.isEmpty() &&
                                    (!searchRoot.isEmpty() || !fallbackPath.isEmpty());
            if (!scanNeeded) {
                completeRenameEdit(edit, note, oldName, newName, generation);
                return;
            }
            QString activeSnapshotPath;
            QString activeSnapshotText;
            if (m_editor != nullptr && m_activeIndex >= 0 && m_activeIndex < m_docs.size()) {
                activeSnapshotPath = activePath();
                activeSnapshotText = m_editor->text();
            }
            auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<RenameScanResult>>(this);
            connect(
                watcher, &QFutureWatcher<RenameScanResult>::finished, this,
                [this, watcher, edit, note, oldName, newName, generation]() {
                    const RenameScanResult scan = watcher->result();
                    watcher->deleteLater();
                    if (generation != m_renameGeneration) {
                        return;
                    }
                    QJsonObject merged = edit;
                    if (!scan.files.isEmpty()) {
                        QJsonArray files = merged.value(QStringLiteral("files")).toArray();
                        for (const RenameScanFile &candidate : scan.files) {
                            QJsonArray existingEdits;
                            int fileIndex = -1;
                            for (int i = 0; i < files.size(); ++i) {
                                const QJsonObject entry = files.at(i).toObject();
                                if (entry.value(QStringLiteral("kind")).toString() ==
                                        QLatin1String("edit") &&
                                    canonicalOrAbsolute(
                                        entry.value(QStringLiteral("path")).toString()) ==
                                        canonicalOrAbsolute(candidate.path)) {
                                    fileIndex = i;
                                    existingEdits = entry.value(QStringLiteral("edits")).toArray();
                                    break;
                                }
                            }
                            std::vector<std::pair<int, int>> covered;
                            for (const auto &ev : existingEdits) {
                                const QJsonObject eo = ev.toObject();
                                const QJsonObject r = eo.value(QStringLiteral("range")).toObject();
                                const QJsonObject s = r.value(QStringLiteral("start")).toObject();
                                const QJsonObject e = r.value(QStringLiteral("end")).toObject();
                                covered.emplace_back(
                                    offsetForTextPosition(candidate.text,
                                                          s.value(QStringLiteral("line")).toInt(),
                                                          s.value(QStringLiteral("col")).toInt()),
                                    offsetForTextPosition(candidate.text,
                                                          e.value(QStringLiteral("line")).toInt(),
                                                          e.value(QStringLiteral("col")).toInt()));
                            }
                            QJsonArray extra;
                            for (const auto &[found, end] : candidate.occurrences) {
                                bool overlaps = false;
                                for (const auto &[cf, ct] : covered) {
                                    if (found < ct && end > cf) {
                                        overlaps = true;
                                        break;
                                    }
                                }
                                if (overlaps) {
                                    continue;
                                }
                                const TextPosition startPos =
                                    textPositionForOffset(candidate.text, found);
                                const TextPosition endPos =
                                    textPositionForOffset(candidate.text, end);
                                extra.append(QJsonObject{
                                    {QStringLiteral("range"), lspRange(startPos.line, startPos.col,
                                                                       endPos.line, endPos.col)},
                                    {QStringLiteral("new_text"), newName}});
                            }
                            if (extra.isEmpty()) {
                                continue;
                            }
                            if (fileIndex >= 0) {
                                QJsonObject entry = files.at(fileIndex).toObject();
                                for (const auto &ev : extra) {
                                    existingEdits.append(ev);
                                }
                                entry.insert(QStringLiteral("edits"), existingEdits);
                                files.replace(fileIndex, entry);
                            } else {
                                files.append(
                                    QJsonObject{{QStringLiteral("kind"), QStringLiteral("edit")},
                                                {QStringLiteral("path"), candidate.path},
                                                {QStringLiteral("edits"), extra},
                                                {QStringLiteral("version"), QJsonValue::Null}});
                            }
                        }
                        merged.insert(QStringLiteral("files"), files);
                    }
                    completeRenameEdit(merged, note, oldName, newName, generation);
                });
            watcher->setFuture(QtConcurrent::run(
                [searchRoot, fallbackPath, oldName, activeSnapshotPath, activeSnapshotText]() {
                    return scanRenameTextFiles(searchRoot, fallbackPath, oldName,
                                               activeSnapshotPath, activeSnapshotText);
                }));
        });
}

void QuickIdeaController::completeRenameEdit(const QJsonObject &edit, const QString &note,
                                             const QString &oldName, const QString &newName,
                                             quint64 generation) {
    if (generation != m_renameGeneration) {
        return;
    }
    const QJsonArray files = edit.value(QStringLiteral("files")).toArray();
    int occurrences = 0;
    int fileOperations = 0;
    QVariantList entries;
    QSet<QString> seenPaths;
    for (const auto &value : files) {
        if (!value.isObject()) {
            continue;
        }
        const QJsonObject file = value.toObject();
        const QString kind = file.value(QStringLiteral("kind")).toString();
        const QString path = file.value(QStringLiteral("path")).toString();
        const int edits = static_cast<int>(file.value(QStringLiteral("edits")).toArray().size());
        if (kind == QLatin1String("edit")) {
            if (edits == 0) {
                continue;
            }
            occurrences += edits;
            seenPaths.insert(canonicalOrAbsolute(path));
            entries.append(
                QVariantMap{{QStringLiteral("path"), path},
                            {QStringLiteral("relPath"), QDir(m_projectRoot).relativeFilePath(path)},
                            {QStringLiteral("edits"), edits},
                            {QStringLiteral("operation"), QString()}});
        } else {
            if (kind == QLatin1String("create") || kind == QLatin1String("delete") ||
                kind == QLatin1String("rename")) {
                ++fileOperations;
                QVariantMap map;
                map.insert(QStringLiteral("path"), path);
                map.insert(QStringLiteral("relPath"), QDir(m_projectRoot).relativeFilePath(path));
                map.insert(QStringLiteral("edits"), 0);
                map.insert(QStringLiteral("operation"), kind);
                if (kind == QLatin1String("rename")) {
                    map.insert(QStringLiteral("to"), file.value(QStringLiteral("to")).toString());
                }
                entries.append(map);
            }
        }
    }
    if (entries.isEmpty() && note.isEmpty()) {
        emit statusMessage(QStringLiteral("没有可重命名的位置"));
        return;
    }
    const bool needsPreview = entries.size() > 1 || fileOperations > 0 || !note.isEmpty();
    if (!needsPreview) {
        applyRenameEdit(edit);
        return;
    }
    m_renamePreviewTitle = QStringLiteral("Rename '%1' to '%2'").arg(oldName, newName);
    m_renamePreviewSummary = QStringLiteral("%1 occurrences in %2 files")
                                 .arg(occurrences)
                                 .arg(seenPaths.size() + fileOperations);
    m_renamePreviewWarnings.clear();
    if (!note.isEmpty()) {
        m_renamePreviewWarnings.append(note);
    }
    m_renamePreviewEntries = entries;
    m_renamePreviewConfirmLabel =
        note.isEmpty() ? QStringLiteral("Do Refactor") : QStringLiteral("Rename Anyway");
    m_renamePreviewApplyFile = false;
    m_renamePreviewApplySyntax = false;
    m_renamePreviewEdit = edit;
    m_renamePreviewVisible = true;
    emit renameChanged();
}

void QuickIdeaController::resetSyntaxRenamePlan() {
    m_renameSyntaxPlan = false;
    m_renamePreviewApplySyntax = false;
    m_syntaxCertain = true;
    m_syntaxOldName.clear();
    m_syntaxNewName.clear();
    m_syntaxSpans.clear();
    m_syntaxShorthand.clear();
    m_syntaxScopeFrom = 0;
    m_syntaxScopeTo = 0;
    m_syntaxConflictCount = 0;
}

void QuickIdeaController::startSyntaxRename(quint64 generation, int line, int col, bool noServer,
                                            const QString &unavailableReason) {
    if (m_insight == nullptr || m_insight->lsp() == nullptr || m_editor == nullptr ||
        m_renameDocId < 0) {
        return;
    }
    if (m_renameLanguage.isEmpty()) {
        m_renameLanguage = languageForPath(m_renamePath);
    }
    m_insight->lsp()->syntaxSupport(m_renameLanguage, [this, generation, line, col, noServer,
                                                       unavailableReason](
                                                          const RpcResult &support) {
        if (generation != m_renameGeneration || m_editor == nullptr) {
            return;
        }
        const bool localsSupported =
            support.ok && support.result.isObject() &&
            support.result.toObject().value(QStringLiteral("locals")).toBool(false);
        if (!localsSupported) {
            if (noServer && !m_renamePath.isEmpty()) {
                // 纯文本/无服务器且没有语法 locals：Shift+F6 转为文件重命名（IDEA 行为）。
                openFileRenameDialog(m_renamePath);
            } else if (!unavailableReason.isEmpty()) {
                reportError(QStringLiteral("重命名不可用：%1").arg(unavailableReason));
            } else {
                emit statusMessage(QStringLiteral("此元素无法重命名"));
            }
            return;
        }
        const QString text = m_editor->text();
        m_insight->lsp()->syntaxLocals(
            m_renameDocId, line, col, [this, generation, text, line, col](const RpcResult &result) {
                if (generation != m_renameGeneration || m_editor == nullptr) {
                    return;
                }
                if (!result.ok || !result.result.isObject()) {
                    if (result.error.kind != QLatin1String("cancelled")) {
                        emit statusMessage(
                            QStringLiteral("重命名不可用：没有语言服务器且语法无法分析此元素"));
                    }
                    return;
                }
                const QJsonObject object = result.result.toObject();
                const QString status = object.value(QStringLiteral("status")).toString();
                if (status == QLatin1String("noIdentifier")) {
                    emit statusMessage(QStringLiteral("此元素无法重命名"));
                    return;
                }
                if (status != QLatin1String("local")) {
                    emit statusMessage(QStringLiteral("仅局部变量可按语法重命名（%1）")
                                           .arg(object.value(QStringLiteral("name")).toString()));
                    return;
                }
                const QJsonObject symbol = object.value(QStringLiteral("symbol")).toObject();
                const QString name = symbol.value(QStringLiteral("name")).toString();
                const auto rangeOffsets = [&text](const QJsonObject &range, int *from, int *to) {
                    const QJsonObject start = range.value(QStringLiteral("start")).toObject();
                    const QJsonObject end = range.value(QStringLiteral("end")).toObject();
                    *from = offsetForTextPosition(text, start.value(QStringLiteral("line")).toInt(),
                                                  start.value(QStringLiteral("col")).toInt());
                    *to = offsetForTextPosition(text, end.value(QStringLiteral("line")).toInt(),
                                                end.value(QStringLiteral("col")).toInt());
                };
                int from = 0;
                int to = 0;
                rangeOffsets(symbol.value(QStringLiteral("definition")).toObject(), &from, &to);
                if (from < 0 || to <= from || text.mid(from, to - from) != name) {
                    emit statusMessage(QStringLiteral("此元素无法重命名"));
                    return;
                }
                resetSyntaxRenamePlan();
                m_renameSyntaxPlan = true;
                m_syntaxOldName = name;
                m_syntaxCertain = symbol.value(QStringLiteral("certain")).toBool(true);
                m_syntaxSpans.append({from, to});
                for (const auto &ref : symbol.value(QStringLiteral("references")).toArray()) {
                    int rf = 0;
                    int rt = 0;
                    rangeOffsets(ref.toObject(), &rf, &rt);
                    if (rt > rf && text.mid(rf, rt - rf) == name) {
                        m_syntaxSpans.append({rf, rt});
                    }
                }
                rangeOffsets(symbol.value(QStringLiteral("scope")).toObject(), &m_syntaxScopeFrom,
                             &m_syntaxScopeTo);
                m_syntaxConflictCount =
                    static_cast<int>(symbol.value(QStringLiteral("conflicts")).toArray().size());
                showSyntaxRenameDialogIfReady(name, line, col);
            });
    });
}

void QuickIdeaController::showSyntaxRenameDialogIfReady(const QString &name, int line, int col) {
    m_renameLine = line;
    m_renameCol = col;
    m_syntaxShorthand = QVector<bool>(static_cast<int>(m_syntaxSpans.size()), false);
    const QString note =
        QStringLiteral("Based on syntax (language server not ready): local occurrences only");
    if (m_editor == nullptr || m_insight == nullptr || m_insight->lsp() == nullptr ||
        m_syntaxSpans.isEmpty() || !supportsShorthandSyntax(m_renamePath)) {
        showRenameDialog(name, name, note);
        return;
    }
    const QString text = m_editor->text();
    auto remaining = std::make_shared<int>(static_cast<int>(m_syntaxSpans.size()));
    const quint64 generation = m_renameGeneration;
    for (int i = 0; i < m_syntaxSpans.size(); ++i) {
        const auto [from, to] = m_syntaxSpans.at(i);
        const TextPosition start = textPositionForOffset(text, from);
        const TextPosition end = textPositionForOffset(text, to);
        m_insight->lsp()->syntaxNodeAt(
            m_renameDocId, start.line, start.col, end.line, end.col,
            [this, generation, remaining, i, name](const RpcResult &result) {
                if (generation == m_renameGeneration && m_renameSyntaxPlan &&
                    i < m_syntaxShorthand.size()) {
                    m_syntaxShorthand[i] = syntaxNodeIsShorthand(result);
                }
                if (--(*remaining) == 0 && generation == m_renameGeneration && m_renameSyntaxPlan) {
                    showRenameDialog(
                        name, name,
                        QStringLiteral(
                            "Based on syntax (language server not ready): local occurrences only"));
                }
            });
    }
}

void QuickIdeaController::finishSyntaxRename(const QString &newName) {
    if (m_editor == nullptr || m_insight == nullptr || m_insight->lsp() == nullptr ||
        !m_renameSyntaxPlan) {
        return;
    }
    static const QRegularExpression identifier(QStringLiteral("^[A-Za-z_$][A-Za-z0-9_$]*$"));
    if (identifier.match(m_syntaxOldName).hasMatch() && !identifier.match(newName).hasMatch()) {
        emit statusMessage(QStringLiteral("'%1' 不是合法标识符").arg(newName));
        return;
    }
    const QString oldName = m_syntaxOldName;
    const quint64 generation = m_renameGeneration;
    m_insight->lsp()->syntaxIdentifiers(
        m_renameDocId, newName, [this, generation, newName, oldName](const RpcResult &result) {
            if (generation != m_renameGeneration || m_editor == nullptr) {
                return;
            }
            QStringList risks;
            if (!m_syntaxCertain) {
                risks.append(
                    QStringLiteral("'%1' 在当前作用域声明了多次，按位置拆分引用").arg(oldName));
            }
            int clashes = 0;
            if (result.ok) {
                for (const auto &value : result.result.toArray()) {
                    const QJsonObject occurrence = value.toObject();
                    if (occurrence.value(QStringLiteral("qualified")).toBool()) {
                        continue;
                    }
                    const QJsonObject range = occurrence.value(QStringLiteral("range")).toObject();
                    const QJsonObject start = range.value(QStringLiteral("start")).toObject();
                    const int offset = offsetForTextPosition(
                        m_editor->text(), start.value(QStringLiteral("line")).toInt(),
                        start.value(QStringLiteral("col")).toInt());
                    if (offset >= m_syntaxScopeFrom && offset <= m_syntaxScopeTo) {
                        ++clashes;
                    }
                }
            }
            if (clashes > 0) {
                risks.append(
                    QStringLiteral("'%1' 已在当前作用域使用（%2 处）").arg(newName).arg(clashes));
            }
            if (risks.isEmpty()) {
                applySyntaxRenameChanges(newName);
                return;
            }
            m_syntaxNewName = newName;
            m_renamePreviewApplySyntax = true;
            m_renamePreviewTitle = QStringLiteral("Rename '%1' to '%2'").arg(oldName, newName);
            m_renamePreviewSummary =
                QStringLiteral("%1 occurrences in 1 files").arg(m_syntaxSpans.size());
            m_renamePreviewWarnings = QVariantList();
            for (const QString &risk : risks) {
                m_renamePreviewWarnings.append(risk);
            }
            m_renamePreviewWarnings.append(
                QStringLiteral("Based on syntax. Only the occurrences below will be renamed."));
            m_renamePreviewConfirmLabel = QStringLiteral("Rename Anyway");
            QVariantList entries;
            const QString text = m_editor->text();
            for (const auto &[from, to] : m_syntaxSpans) {
                const TextPosition pos = textPositionForOffset(text, from);
                const int lineStart =
                    static_cast<int>(text.lastIndexOf(QLatin1Char('\n'), from)) + 1;
                const int lineEnd = static_cast<int>(text.indexOf(QLatin1Char('\n'), from));
                entries.append(QVariantMap{
                    {QStringLiteral("path"), m_renamePath},
                    {QStringLiteral("relPath"),
                     QStringLiteral("L%1  %2")
                         .arg(pos.line + 1)
                         .arg(text.mid(lineStart, (lineEnd < 0 ? text.size() : lineEnd) - lineStart)
                                  .trimmed())},
                    {QStringLiteral("edits"), 0},
                    {QStringLiteral("operation"), QString()}});
            }
            m_renamePreviewEntries = entries;
            m_renamePreviewVisible = true;
            emit renameChanged();
        });
}

void QuickIdeaController::applySyntaxRenameChanges(const QString &newName) {
    if (m_editor == nullptr || !m_renameSyntaxPlan) {
        return;
    }
    const QString text = m_editor->text();
    const int oldLength = static_cast<int>(text.size());
    std::vector<quickmirror::ChangeSpec> specs;
    int count = 0;
    for (int index = 0; index < m_syntaxSpans.size(); ++index) {
        const auto [from, to] = m_syntaxSpans.at(index);
        if (from < 0 || to > oldLength || to <= from) {
            continue;
        }
        if (text.mid(from, to - from) != m_syntaxOldName) {
            emit statusMessage(QStringLiteral("文件已变化，重命名已取消"));
            resetSyntaxRenamePlan();
            return;
        }
        const bool shorthand = index < m_syntaxShorthand.size() && m_syntaxShorthand.at(index);
        const QString replacement =
            shorthand ? QStringLiteral("%1: %2").arg(m_syntaxOldName, newName) : newName;
        specs.emplace_back(
            quickmirror::SingleChangeSpec{from, to, quickmirror::Text::fromString(replacement)});
        ++count;
    }
    if (specs.empty()) {
        resetSyntaxRenamePlan();
        return;
    }
    const quickmirror::ChangeSet changes =
        quickmirror::ChangeSet::of(quickmirror::ChangeSpec(std::move(specs)), oldLength);
    const quickmirror::EditorSelection mapped =
        quickmirror::EditorSelection::single(m_editor->cursorPosition()).map(changes, -1);
    if (m_editor->applyChanges(changes, mapped.asSingle(), true, false)) {
        enqueueDocumentEdit(changes);
        updateCursorText();
        emit statusMessage(QStringLiteral("已按语法重命名 %1 处").arg(count));
    }
    resetSyntaxRenamePlan();
}

quint64 QuickIdeaController::nextRefactorRequestId() {
    if (m_insight != nullptr && m_insight->lsp() != nullptr) {
        return static_cast<quint64>(m_insight->lsp()->newRequestId());
    }
    return ++m_refactorRequestId;
}

void QuickIdeaController::requestFileRename(const QString &path) {
    const QString target = path.isEmpty() ? activePath() : path;
    openFileRenameDialog(target);
}

void QuickIdeaController::openFileRenameDialog(const QString &path) {
    if (!m_client->ready() || !m_projectOpen || path.isEmpty()) {
        return;
    }
    const QString normalized = canonicalOrAbsolute(path);
    if (normalized == canonicalOrAbsolute(m_projectRoot)) {
        reportError(QStringLiteral("无法重命名项目根目录"));
        return;
    }
    const QFileInfo info(normalized);
    if (!info.exists()) {
        reportError(QStringLiteral("重命名目标不存在：%1").arg(path));
        return;
    }
    // 取消上一个仍在进行的文件重命名搜索并清理状态。
    for (const qint64 id : std::as_const(m_renameFileRequestIds)) {
        m_client->invoke(QStringLiteral("cancel_request"), QJsonObject{{QStringLiteral("id"), id}},
                         [](const RpcResult &) {});
    }
    ++m_fileRenameGeneration;
    m_renameFileMoves = {};
    m_renameFileLspEdit = {};
    m_renameFileTextEdit = {};
    m_renameFileMergedEdit = {};
    m_renameFileErrors.clear();
    m_renameFilePendingEdits = 0;
    m_renameFileRequestIds.clear();
    m_renameFileBusy = false;
    m_renameFileDialogPath = normalized;
    m_renameFileDialogOldName = info.fileName();
    m_renameFileDialogIsDir = info.isDir();
    m_renameFileDialogName = m_renameFileDialogOldName;
    m_renameFileDialogError.clear();
    m_renameFileDialogVisible = true;
    emit renameFileDialogChanged();
}

void QuickIdeaController::setRenameFileDialogName(const QString &name) {
    if (m_renameFileDialogName == name) {
        return;
    }
    m_renameFileDialogName = name;
    m_renameFileDialogError = validateRenameFileName(name);
    emit renameFileDialogChanged();
}

void QuickIdeaController::setRenameFileSearchReferences(bool enabled) {
    if (m_renameFileSearchReferences == enabled) {
        return;
    }
    m_renameFileSearchReferences = enabled;
    emit renameFileDialogChanged();
}

void QuickIdeaController::setRenameFileSearchText(bool enabled) {
    if (m_renameFileSearchText == enabled) {
        return;
    }
    m_renameFileSearchText = enabled;
    emit renameFileDialogChanged();
}

QString QuickIdeaController::validateRenameFileName(const QString &name) const {
    if (name.isEmpty()) {
        return QStringLiteral("Name must not be empty.");
    }
    if (name == QLatin1String(".") || name == QLatin1String("..")) {
        return QStringLiteral("The name must not be '.' or '..'.");
    }
    if (name.contains(QLatin1Char('/')) || name.contains(QLatin1Char('\\')) ||
        name.contains(QChar(0))) {
        return QStringLiteral("A name can't contain path separators.");
    }
    if (m_renameFileDialogOldName.isEmpty() || name == m_renameFileDialogOldName) {
        return {};
    }
    const QString parent = QFileInfo(m_renameFileDialogPath).absolutePath();
    const QStringList entries =
        QDir(parent).entryList(QDir::AllEntries | QDir::NoDotAndDotDot | QDir::Hidden);
    for (const QString &entry : entries) {
        if (entry == m_renameFileDialogOldName) {
            continue;
        }
        if (entry.compare(name, Qt::CaseInsensitive) == 0) {
            return QStringLiteral("A file or folder named '%1' already exists here.").arg(name);
        }
    }
    return {};
}

void QuickIdeaController::submitFileRenameDialog(const QString &name) {
    if (!m_renameFileDialogVisible || m_renameFileBusy) {
        return;
    }
    m_renameFileDialogName = name;
    const QString error = validateRenameFileName(name);
    if (!error.isEmpty()) {
        m_renameFileDialogError = error;
        emit renameFileDialogChanged();
        return;
    }
    if (name == m_renameFileDialogOldName) {
        cancelFileRenameDialog();
        return;
    }
    const QFileInfo info(m_renameFileDialogPath);
    const QString target = QDir::cleanPath(QDir(info.absolutePath()).filePath(name));
    m_renameFileMoves = QJsonArray{QJsonObject{{QStringLiteral("from"), m_renameFileDialogPath},
                                               {QStringLiteral("to"), target}}};
    m_renameFileDialogError.clear();
    m_renameFileLspEdit = {};
    m_renameFileTextEdit = {};
    m_renameFileErrors.clear();
    m_renameFilePendingEdits = 0;
    m_renameFileRequestIds.clear();
    m_renameFileBusy = true;
    const quint64 generation = ++m_fileRenameGeneration;
    emit renameFileDialogChanged();
    if (!m_renameFileSearchReferences && !m_renameFileSearchText) {
        completeFileRenameSearch();
        return;
    }
    // 语言服务器与文本搜索读取磁盘/文档层：先过统一保存闸门（flushAll）再启动搜索，
    // 避免基于未落盘缓冲计算引用编辑；保存失败保留原状态并取消重命名。
    runAfterFlush([this, generation](bool ok) {
        if (generation != m_fileRenameGeneration || !m_renameFileBusy) {
            return;
        }
        if (!ok) {
            reportError(QStringLiteral("重命名前保存失败，已取消重命名"));
            resetFileRenameState();
            return;
        }
        if (!m_client->ready()) {
            reportError(QStringLiteral("后端尚未就绪，无法重命名"));
            resetFileRenameState();
            return;
        }
        startFileRenameSearch();
    });
}

void QuickIdeaController::cancelFileRenameDialog() {
    for (const qint64 id : std::as_const(m_renameFileRequestIds)) {
        m_client->invoke(QStringLiteral("cancel_request"), QJsonObject{{QStringLiteral("id"), id}},
                         [](const RpcResult &) {});
    }
    resetFileRenameState();
}

void QuickIdeaController::resetFileRenameState() {
    ++m_fileRenameGeneration;
    m_renameFileDialogVisible = false;
    m_renameFileBusy = false;
    m_renameFileDialogError.clear();
    m_renameFileMoves = {};
    m_renameFileLspEdit = {};
    m_renameFileTextEdit = {};
    m_renameFileMergedEdit = {};
    m_renameFileErrors.clear();
    m_renameFilePendingEdits = 0;
    m_renameFileRequestIds.clear();
    emit renameFileDialogChanged();
}

void QuickIdeaController::startFileRenameSearch() {
    if (!m_client->ready() || m_renameFileMoves.isEmpty()) {
        if (m_renameFileBusy) {
            completeFileRenameSearch();
        }
        return;
    }
    const quint64 generation = m_fileRenameGeneration;
    const QJsonArray moves = m_renameFileMoves;
    m_renameFilePendingEdits = 0;
    if (m_renameFileSearchReferences) {
        ++m_renameFilePendingEdits;
        const qint64 request = static_cast<qint64>(nextRefactorRequestId());
        m_renameFileRequestIds.append(request);
        m_client->invoke(
            QStringLiteral("refactor_file_move_edits"),
            QJsonObject{{QStringLiteral("request"), request}, {QStringLiteral("moves"), moves}},
            [this, generation](const RpcResult &result) {
                if (generation != m_fileRenameGeneration || !m_renameFileBusy) {
                    return;
                }
                if (result.ok && result.result.isObject()) {
                    const QJsonObject object = result.result.toObject();
                    m_renameFileLspEdit = object.value(QStringLiteral("edit")).toObject();
                    for (const auto &value : object.value(QStringLiteral("errors")).toArray()) {
                        if (value.isString()) {
                            m_renameFileErrors.append(value.toString());
                        }
                    }
                } else if (result.error.kind != QLatin1String("cancelled")) {
                    m_renameFileErrors.append(result.error.message.isEmpty()
                                                  ? QStringLiteral("语言服务器引用搜索失败")
                                                  : result.error.message);
                }
                --m_renameFilePendingEdits;
                if (m_renameFilePendingEdits <= 0) {
                    completeFileRenameSearch();
                }
            });
    }
    if (m_renameFileSearchText) {
        ++m_renameFilePendingEdits;
        const qint64 request = static_cast<qint64>(nextRefactorRequestId());
        m_renameFileRequestIds.append(request);
        m_client->invoke(
            QStringLiteral("refactor_file_move_text_edits"),
            QJsonObject{{QStringLiteral("request"), request}, {QStringLiteral("moves"), moves}},
            [this, generation](const RpcResult &result) {
                if (generation != m_fileRenameGeneration || !m_renameFileBusy) {
                    return;
                }
                if (result.ok && result.result.isObject()) {
                    m_renameFileTextEdit = result.result.toObject();
                } else if (result.error.kind != QLatin1String("cancelled")) {
                    m_renameFileErrors.append(result.error.message.isEmpty()
                                                  ? QStringLiteral("在注释和字符串中搜索失败")
                                                  : result.error.message);
                }
                --m_renameFilePendingEdits;
                if (m_renameFilePendingEdits <= 0) {
                    completeFileRenameSearch();
                }
            });
    }
    if (m_renameFilePendingEdits <= 0) {
        completeFileRenameSearch();
    }
}

void QuickIdeaController::completeFileRenameSearch() {
    if (!m_renameFileBusy) {
        return;
    }
    const QJsonObject merged = mergeFileRefactorEdits(m_renameFileLspEdit, m_renameFileTextEdit);
    m_renameFileMergedEdit = merged;
    m_renameFileDialogVisible = false;
    m_renameFileBusy = false;
    m_renameFileRequestIds.clear();
    emit renameFileDialogChanged();

    const QString oldPath = m_renameFileDialogPath;
    const bool isDir = m_renameFileDialogIsDir;
    const QString oldName = m_renameFileDialogOldName;
    const QString newName =
        m_renameFileMoves.isEmpty()
            ? m_renameFileDialogName
            : QFileInfo(m_renameFileMoves.first().toObject().value(QStringLiteral("to")).toString())
                  .fileName();
    int occurrences = 0;
    QVariantList entries;
    QSet<QString> seenPaths;
    bool touchesOtherFiles = false;
    for (const auto &value : merged.value(QStringLiteral("files")).toArray()) {
        if (!value.isObject()) {
            continue;
        }
        const QJsonObject file = value.toObject();
        if (file.value(QStringLiteral("kind")).toString() != QLatin1String("edit")) {
            continue;
        }
        const int edits = static_cast<int>(file.value(QStringLiteral("edits")).toArray().size());
        if (edits <= 0) {
            continue;
        }
        const QString path = file.value(QStringLiteral("path")).toString();
        const QString canonical = canonicalOrAbsolute(path);
        occurrences += edits;
        seenPaths.insert(canonical);
        const bool insideMoved =
            canonical == canonicalOrAbsolute(oldPath) ||
            (isDir && canonical.startsWith(canonicalOrAbsolute(oldPath) + QLatin1Char('/')));
        if (!insideMoved) {
            touchesOtherFiles = true;
        }
        entries.append(
            QVariantMap{{QStringLiteral("path"), path},
                        {QStringLiteral("relPath"), QDir(m_projectRoot).relativeFilePath(path)},
                        {QStringLiteral("edits"), edits},
                        {QStringLiteral("operation"), QString()}});
    }
    if (!touchesOtherFiles) {
        applyFileRenameMove(merged);
        return;
    }
    m_renamePreviewTitle =
        QStringLiteral("Refactoring Preview: Rename '%1' to '%2'").arg(oldName, newName);
    m_renamePreviewSummary = QStringLiteral("References to update: %1 occurrences in %2 files")
                                 .arg(occurrences)
                                 .arg(seenPaths.size());
    m_renamePreviewWarnings = QVariantList();
    m_renamePreviewEntries = entries;
    m_renamePreviewConfirmLabel = QStringLiteral("Do Refactor");
    m_renamePreviewApplyFile = true;
    m_renamePreviewApplySyntax = false;
    m_renamePreviewEdit = merged;
    m_renamePreviewVisible = true;
    emit renameChanged();
}

void QuickIdeaController::applyFileRenameMove(const QJsonObject &edit) {
    if (!m_client->ready() || m_renameFileMoves.isEmpty()) {
        if (!m_client->ready()) {
            reportError(QStringLiteral("后端尚未就绪，无法完成重命名"));
        }
        resetFileRenameState();
        return;
    }
    const quint64 generation = m_fileRenameGeneration;
    const QString from =
        m_renameFileMoves.first().toObject().value(QStringLiteral("from")).toString();
    const QString to = m_renameFileMoves.first().toObject().value(QStringLiteral("to")).toString();
    const bool isDir = m_renameFileDialogIsDir;
    const QStringList errors = m_renameFileErrors;
    const QJsonArray moves = m_renameFileMoves;
    runAfterFlush([this, edit, generation, from, to, isDir, errors, moves](bool ok) {
        if (!ok) {
            reportError(QStringLiteral("重命名前保存失败，已取消重命名"));
            resetFileRenameState();
            return;
        }
        if (generation != m_fileRenameGeneration) {
            return;
        }
        closeDocsMatchingPath(
            from, isDir,
            [this, edit, generation, from, to, errors, moves](bool closeOk, bool activeRemoved,
                                                              const ClosedDocsSnapshot &snapshot) {
                if (generation != m_fileRenameGeneration) {
                    return;
                }
                if (!closeOk) {
                    reportError(QStringLiteral("关闭受影响文档失败，已取消重命名"));
                    resetFileRenameState();
                    return;
                }
                if (!m_client->ready()) {
                    reportError(QStringLiteral("后端尚未就绪，无法完成重命名"));
                    restoreClosedDocs(snapshot);
                    resetFileRenameState();
                    return;
                }
                m_client->invoke(
                    QStringLiteral("refactor_move_files"),
                    QJsonObject{{QStringLiteral("moves"), moves},
                                {QStringLiteral("edit"), edit},
                                {QStringLiteral("label"), QStringLiteral("Rename")}},
                    [this, generation, from, to, errors, activeRemoved,
                     snapshot](const RpcResult &result) {
                        if (generation != m_fileRenameGeneration) {
                            return;
                        }
                        if (!result.ok) {
                            reportError(QStringLiteral("重命名失败：%1").arg(result.error.message));
                            restoreClosedDocs(snapshot);
                            resetFileRenameState();
                            return;
                        }
                        m_fileTree->refresh();
                        if (activeRemoved) {
                            openFile(to);
                        }
                        if (!errors.isEmpty()) {
                            emit statusMessage(
                                QStringLiteral("重命名完成，但部分引用可能未更新：%1")
                                    .arg(errors.join(QStringLiteral("; "))));
                        } else {
                            emit statusMessage(QStringLiteral("重命名完成"));
                        }
                        resetFileRenameState();
                    });
            });
    });
}

void QuickIdeaController::closeTab(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    const QString key =
        m_docs.at(index).key.isEmpty() ? keyForPath(m_docs.at(index).path) : m_docs.at(index).key;
    const QString paneId = m_layout->paneOfDoc(key);
    closeTabInPane(paneId.isEmpty() ? m_layout->activePaneId() : paneId, key);
}

void QuickIdeaController::attachEditor(QQuickItem *editor) {
    attachPaneEditor(m_layout->activePaneId(), editor);
}

void QuickIdeaController::onEditorChangesCommitted(const quickmirror::ChangeSet &changes) {
    enqueueDocumentEditFor(m_editor, changes);
}

void QuickIdeaController::enqueueDocumentEdit(const quickmirror::ChangeSet &changes) {
    if (m_activeIndex < 0 || m_activeIndex >= m_docs.size() || m_editor == nullptr) {
        return;
    }
    DocSession &session = m_docs[m_activeIndex];
    session.textDirty = true;
    ++session.revision;
    session.dirty = true;
    session.needsSave = true;
    session.saveError.clear();
    session.pendingEdits.append(changesToEditArg(changes));
    emit openDocumentsChanged();
    emit activeDocumentChanged();
    m_autoSaveTimer.start();
}

void QuickIdeaController::setDocSaveFailure(DocSession &doc, const QString &message,
                                            const QString &errorKind, bool blockOnNonUnavailable) {
    doc.saveError = message;
    doc.saveBlocked = blockOnNonUnavailable || errorKind == QLatin1String("unavailable");
    doc.blockedByUnavailable = errorKind == QLatin1String("unavailable");
}

void QuickIdeaController::clearDocSaveFailure(DocSession &doc) {
    doc.saveError.clear();
    doc.saveBlocked = false;
    doc.blockedByUnavailable = false;
}

void QuickIdeaController::pumpEdits(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    DocSession &session = m_docs[index];
    if (session.editInFlight || session.resyncing || session.saving) {
        return;
    }
    if (session.saveBlocked) {
        if (!session.saveWaiters.isEmpty()) {
            reportError(QStringLiteral("该文档同步被阻塞，请先重试保存"));
            finishDocWaiters(index, false);
        }
        return;
    }
    if (m_conflictActive && session.docId == m_conflictDocId) {
        return;
    }
    if (!session.pendingEdits.isEmpty()) {
        if (!m_client->ready()) {
            reportError(QStringLiteral("后端未就绪，无法同步编辑"));
            finishDocWaiters(index, false);
            return;
        }
        const QJsonObject changes = session.pendingEdits.takeFirst();
        session.editInFlight = true;
        const int docId = session.docId;
        const int baseVersion = session.version;
        m_client->invoke(QStringLiteral("doc_edit"),
                         QJsonObject{{QStringLiteral("doc"), docId},
                                     {QStringLiteral("baseVersion"), baseVersion},
                                     {QStringLiteral("changes"), changes}},
                         [this, docId, changes](const RpcResult &result) {
                             const int idx = indexOfDoc(docId);
                             if (idx < 0) {
                                 failSyncWaiters();
                                 return;
                             }
                             DocSession &current = m_docs[idx];
                             current.editInFlight = false;
                             if (result.ok) {
                                 current.version = result.result.toInt();
                                 clearDocSaveFailure(current);
                                 emit openDocumentsChanged();
                                 pumpEdits(idx);
                                 return;
                             }
                             if (result.error.kind == QLatin1String("outOfSync")) {
                                 // 该编辑在服务端未生效：放回队首，避免冲突未建立/快照失败时
                                 // 后续 doc_save 用缺失该编辑的文本覆盖磁盘。
                                 current.pendingEdits.prepend(changes);
                                 current.needsSave = true;
                                 current.dirty = true;
                                 startConflictFetch(idx);
                                 finishDocWaiters(idx, false);
                                 return;
                             }
                             // 非 outOfSync（含 sidecar 崩溃/停止的 unavailable）：保留待发编辑与
                             // 本地文本，仅记录错误等待重试；禁止用服务端快照覆盖本地。
                             // 被发出的这条编辑在服务端未生效，必须放回队首以保持后续偏移
                             // 基准一致，避免队列剩余编辑或 doc_save 用缺失编辑的文本落盘。
                             current.pendingEdits.prepend(changes);
                             setDocSaveFailure(current, result.error.message, result.error.kind,
                                               false);
                             current.needsSave = true;
                             current.dirty = true;
                             emit openDocumentsChanged();
                             emit activeDocumentChanged();
                             const QString message =
                                 QStringLiteral("同步编辑失败：%1").arg(result.error.message);
                             reportError(message);
                             setSaveError(message);
                             finishDocWaiters(idx, false);
                         });
        return;
    }
    flushSyncWaiters();
    if (session.needsSave || session.pendingSave) {
        if (!m_client->ready()) {
            reportError(QStringLiteral("后端未就绪，无法保存文档"));
            finishDocWaiters(index, false);
            return;
        }
        session.pendingSave = false;
        session.saving = true;
        const int docId = session.docId;
        m_client->invoke(
            QStringLiteral("doc_save"), QJsonObject{{QStringLiteral("doc"), docId}},
            [this, docId](const RpcResult &result) {
                const int idx = indexOfDoc(docId);
                if (idx < 0) {
                    failSyncWaiters();
                    return;
                }
                DocSession &current = m_docs[idx];
                current.saving = false;
                if (result.ok) {
                    clearDocSaveFailure(current);
                    current.needsSave = !current.pendingEdits.isEmpty();
                    current.dirty = current.needsSave;
                    emit openDocumentsChanged();
                    emit activeDocumentChanged();
                    if (m_git != nullptr && m_gitAutoRefresh) {
                        m_git->refreshStatus();
                    }
                    if (!current.pendingEdits.isEmpty()) {
                        pumpEdits(idx);
                        return;
                    }
                    finishDocWaiters(idx, true);
                    return;
                }
                setDocSaveFailure(current, result.error.message, result.error.kind, false);
                current.needsSave = true;
                const QString message = QStringLiteral("保存失败：%1").arg(result.error.message);
                reportError(message);
                setSaveError(message);
                finishDocWaiters(idx, false);
            });
        return;
    }
    finishDocWaiters(index, true);
}

void QuickIdeaController::requestSave(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    m_docs[index].pendingSave = true;
    m_docs[index].needsSave = true;
    clearDocSaveFailure(m_docs[index]);
    pumpEdits(index);
}

void QuickIdeaController::saveActive() {
    if (m_activeIndex >= 0 && m_activeIndex < m_docs.size()) {
        requestSave(m_activeIndex);
    }
}

void QuickIdeaController::saveAll() {
    for (int i = 0; i < m_docs.size(); ++i) {
        if (m_docs.at(i).needsSave || !m_docs.at(i).pendingEdits.isEmpty()) {
            requestSave(i);
        }
    }
}

void QuickIdeaController::resyncDocument(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    DocSession &session = m_docs[index];
    if (session.resyncing || session.editInFlight || !session.pendingEdits.isEmpty()) {
        return;
    }
    session.resyncing = true;
    const int docId = session.docId;
    m_client->invoke(
        QStringLiteral("doc_snapshot"), QJsonObject{{QStringLiteral("doc"), docId}},
        [this, docId](const RpcResult &result) {
            const int idx = indexOfDoc(docId);
            if (idx < 0) {
                return;
            }
            DocSession &current = m_docs[idx];
            current.resyncing = false;
            if (!result.ok) {
                reportError(QStringLiteral("重新同步文档失败：%1").arg(result.error.message));
                finishDocWaiters(idx, false);
                return;
            }
            const QJsonObject info = result.result.toObject();
            current.version = info.value(QStringLiteral("version")).toInt();
            current.text = info.value(QStringLiteral("text")).toString();
            current.textDirty = false;
            ++current.revision;
            current.dirty = info.value(QStringLiteral("dirty")).toBool();
            current.needsSave = false;
            current.language = info.value(QStringLiteral("language")).toString(current.language);
            current.readOnly = info.value(QStringLiteral("readOnly")).toBool(current.readOnly);
            const QVector<quickmirror::view::EditorView *> views = viewsForDoc(current.key);
            for (quickmirror::view::EditorView *view : views) {
                if (view == nullptr) {
                    continue;
                }
                const int cursor =
                    std::min(view->cursorPosition(), static_cast<int>(current.text.size()));
                view->setText(current.text);
                view->setCursorPosition(cursor);
                view->setReadOnly(current.readOnly);
            }
            emit openDocumentsChanged();
            emit activeDocumentChanged();
            if (idx == m_activeIndex && m_editor) {
                updateCursorText();
                refreshDiagnosticDecorations();
            }
            pumpEdits(idx);
        });
}

void QuickIdeaController::handleDocPatched(const QJsonObject &event) {
    const int docId = event.value(QStringLiteral("doc")).toInt();
    const int index = indexOfDoc(docId);
    if (index < 0) {
        return;
    }
    DocSession &session = m_docs[index];
    const int baseVersion = event.value(QStringLiteral("baseVersion")).toInt();
    const int version = event.value(QStringLiteral("version")).toInt();

    if (m_conflictActive && docId == m_conflictDocId) {
        return;  // 冲突未决期间忽略后续外部补丁，按冲突快照处理
    }
    if (!session.pendingEdits.isEmpty() || session.editInFlight) {
        startConflictFetch(index);
        return;
    }
    quickmirror::view::EditorView *view = viewForDoc(session.key);
    if (session.resyncing || session.version != baseVersion || view == nullptr) {
        resyncDocument(index);
        return;
    }
    const int docLength = view->documentLength();
    const auto changes =
        changesFromJson(event.value(QStringLiteral("changes")).toArray(), docLength);
    if (!changes.has_value()) {
        resyncDocument(index);
        return;
    }
    const quickmirror::EditorSelection oldSelection =
        quickmirror::EditorSelection::single(view->selectionStart(), view->selectionEnd());
    const quickmirror::EditorSelection mapped = oldSelection.map(*changes, -1);
    if (!view->applyChanges(*changes, mapped, true, false)) {
        resyncDocument(index);
        return;
    }
    session.version = version;
    session.text = view->text();
    session.textDirty = false;
    ++session.revision;
    emit openDocumentsChanged();
    if (index == m_activeIndex) {
        emit activeDocumentChanged();
        updateCursorText();
    }
}

void QuickIdeaController::handleDocDirty(const QJsonObject &event) {
    const int docId = event.value(QStringLiteral("doc")).toInt();
    const bool dirty = event.value(QStringLiteral("dirty")).toBool();
    const int index = indexOfDoc(docId);
    if (index < 0) {
        return;
    }
    if (m_docs.at(index).dirty == dirty) {
        return;
    }
    m_docs[index].dirty = dirty;
    emit openDocumentsChanged();
    if (index == m_activeIndex) {
        emit activeDocumentChanged();
    }
}

void QuickIdeaController::updateCursorText() {
    const bool valid = m_editor != nullptr && m_activeIndex >= 0 && m_activeIndex < m_docs.size();
    if (valid) {
        DocSession &active = m_docs[m_activeIndex];
        const int rawCursor = m_editor->cursorPosition();
        const int selStart = m_editor->selectionStart();
        const int selEnd = m_editor->selectionEnd();
        // 同一文档状态（编辑/光标/选区信号级联）只做一次控制层同步：
        // 文档/光标/选区/视图/路径都未变时直接早退。
        const bool sameState = m_cursorContextState.initialized && m_cursorContextState.valid &&
                               m_cursorContextState.index == m_activeIndex &&
                               m_cursorContextState.docId == active.docId &&
                               m_cursorContextState.revision == active.revision &&
                               m_cursorContextState.view == m_editor.data() &&
                               m_cursorContextState.cursor == rawCursor &&
                               m_cursorContextState.selectionStart == selStart &&
                               m_cursorContextState.selectionEnd == selEnd &&
                               m_cursorContextState.path == active.path;
        if (sameState) {
            return;
        }
        const bool documentContextChanged = !m_cursorContextState.initialized ||
                                            !m_cursorContextState.valid ||
                                            m_cursorContextState.index != m_activeIndex ||
                                            m_cursorContextState.docId != active.docId ||
                                            m_cursorContextState.revision != active.revision ||
                                            m_cursorContextState.view != m_editor.data() ||
                                            m_cursorContextState.path != active.path;
        active.cursor = rawCursor;
        active.selectionStart = selStart;
        active.selectionEnd = selEnd;
        syncCompletionContext();
        if (m_markdown != nullptr) {
            if (active.path.endsWith(QStringLiteral(".md"), Qt::CaseInsensitive)) {
                if (m_markdownPath != active.path) {
                    m_markdownPath = active.path;
                    m_markdownTimer.stop();
                    m_markdown->clear();
                }
                if (m_markdownPreviewVisible) {
                    m_markdownTimer.start();
                }
            } else {
                m_markdownTimer.stop();
                m_markdownPath.clear();
                m_markdown->clear();
            }
        }
        // 语法定时器只由内容/文档变化触发，光标/选区移动不重启。
        if (documentContextChanged) {
            scheduleSyntaxRefreshForActive();
        }
        const QPair<int, int> lineCol = m_editor->lineColAt(rawCursor);
        QString text =
            QStringLiteral("Ln %1, Col %2").arg(lineCol.first + 1).arg(lineCol.second + 1);
        const int selected = selEnd - selStart;
        if (selected > 0) {
            text += QStringLiteral(" · %1 selected").arg(selected);
        }
        m_cursorContextState = {
            true,      true,     m_activeIndex, active.docId, active.revision, m_editor.data(),
            rawCursor, selStart, selEnd,        active.path};
        if (m_cursorText == text) {
            return;
        }
        m_cursorText = text;
        emit cursorTextChanged();
        return;
    }
    if (m_cursorContextState.initialized && !m_cursorContextState.valid) {
        return;
    }
    m_queriesView = nullptr;
    m_activeQueries.reset();
    if (m_markdown != nullptr) {
        m_markdownTimer.stop();
        m_markdownPath.clear();
        m_markdown->clear();
    }
    clearSyntaxHighlights();
    syncCompletionContext();
    const QString text = QStringLiteral("Ln 1, Col 1");
    m_cursorContextState = CursorContextState{};
    m_cursorContextState.initialized = true;
    if (m_cursorText == text) {
        return;
    }
    m_cursorText = text;
    emit cursorTextChanged();
}

void QuickIdeaController::refreshFileTree() {
    if (m_projectOpen) {
        m_fileTree->refresh();
    }
}

// ---------------------------------------------------------------------------
// 全局搜索（QI-006）
// ---------------------------------------------------------------------------

void QuickIdeaController::setSearchSummary(const QString &summary) {
    if (m_searchSummary == summary) {
        return;
    }
    m_searchSummary = summary;
    emit searchSummaryChanged();
}

void QuickIdeaController::finishSearch() {
    if (m_activeSearchChannel >= 0) {
        m_client->closeChannel(m_activeSearchChannel);
        m_activeSearchChannel = -1;
    }
    m_activeSearchRequest = 0;
    if (m_searching) {
        m_searching = false;
        emit searchingChanged();
    }
}

void QuickIdeaController::startSearch(const QString &pattern, bool caseSensitive, bool regex,
                                      bool wholeWord, const QString &include,
                                      const QString &exclude) {
    if (!m_client->ready() || !m_projectOpen) {
        reportError(QStringLiteral("请先打开项目并等待后端就绪"));
        return;
    }
    if (m_searching) {
        cancelSearch();
    }
    m_lastSearchPattern = pattern;
    m_lastSearchCaseSensitive = caseSensitive;
    m_lastSearchRegex = regex;
    m_lastSearchWholeWord = wholeWord;
    m_searchResults->beginSearch();
    m_searchFilePaths.clear();
    if (pattern.isEmpty()) {
        setSearchSummary({});
        return;
    }
    const int requestId = ++m_searchRequestCounter;
    m_activeSearchRequest = requestId;
    const int channel = m_client->openChannel(
        [this, requestId](const QJsonValue &data) { handleSearchChannel(requestId, data); });
    m_activeSearchChannel = channel;
    m_searching = true;
    emit searchingChanged();
    setSearchSummary(QStringLiteral("搜索中…"));

    QJsonObject query;
    query.insert(QStringLiteral("pattern"), pattern);
    query.insert(QStringLiteral("isRegex"), regex);
    query.insert(QStringLiteral("caseSensitive"), caseSensitive);
    query.insert(QStringLiteral("wholeWord"), wholeWord);
    query.insert(QStringLiteral("include"), splitPatternList(include));
    query.insert(QStringLiteral("exclude"), splitPatternList(exclude));
    QJsonObject scope;
    if (m_searchScopeKind == QLatin1String("directory") && !m_searchScopePath.isEmpty()) {
        scope.insert(QStringLiteral("kind"), QStringLiteral("directory"));
        scope.insert(QStringLiteral("path"), canonicalOrAbsolute(m_searchScopePath));
    } else if (m_searchScopeKind == QLatin1String("files") && !m_searchScopePaths.isEmpty()) {
        QJsonArray paths;
        for (const QVariant &pathValue : std::as_const(m_searchScopePaths)) {
            const QString path = pathValue.toString();
            if (!path.isEmpty()) {
                paths.append(canonicalOrAbsolute(path));
            }
        }
        if (!paths.isEmpty()) {
            scope.insert(QStringLiteral("kind"), QStringLiteral("files"));
            scope.insert(QStringLiteral("paths"), paths);
        } else {
            scope.insert(QStringLiteral("kind"), QStringLiteral("project"));
        }
    } else {
        scope.insert(QStringLiteral("kind"), QStringLiteral("project"));
    }
    query.insert(QStringLiteral("scope"), scope);
    query.insert(QStringLiteral("maxMatches"), 1000);

    QJsonObject args;
    args.insert(QStringLiteral("request"), requestId);
    args.insert(QStringLiteral("query"), query);
    args.insert(QStringLiteral("onEvent"), IdeWindowSession::channelArgument(channel));
    m_client->invoke(QStringLiteral("search_start"), args,
                     [this, requestId](const RpcResult &result) {
                         if (requestId != m_activeSearchRequest) {
                             return;
                         }
                         if (result.ok) {
                             return;
                         }
                         if (result.error.kind != QLatin1String("cancelled")) {
                             reportError(QStringLiteral("搜索失败：%1").arg(result.error.message));
                         }
                         finishSearch();
                         if (result.error.kind == QLatin1String("cancelled")) {
                             setSearchSummary(QStringLiteral("已取消"));
                         }
                     });
}

void QuickIdeaController::handleSearchChannel(int requestId, const QJsonValue &dataValue) {
    if (requestId != m_activeSearchRequest) {
        return;
    }
    const QJsonObject data = dataValue.toObject();
    const QString type = data.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("file")) {
        const QJsonObject file = data.value(QStringLiteral("file")).toObject();
        const QString path = file.value(QStringLiteral("path")).toString();
        QString relPath = file.value(QStringLiteral("relPath")).toString();
        if (!m_projectRoot.isEmpty()) {
            const QString canonicalPath = canonicalOrAbsolute(path);
            const QString canonicalRoot = canonicalOrAbsolute(m_projectRoot);
            if (canonicalPath.startsWith(canonicalRoot + QLatin1Char('/'))) {
                relPath = canonicalPath.mid(canonicalRoot.size() + 1);
            } else if (relPath.startsWith(QLatin1Char('/'))) {
                relPath = QDir(m_projectRoot).relativeFilePath(path);
            }
        }
        QVector<SearchResultsModel::Match> matches;
        const QJsonArray matchArray = file.value(QStringLiteral("matches")).toArray();
        for (const auto &matchValue : matchArray) {
            const QJsonObject matchObject = matchValue.toObject();
            const int line = matchObject.value(QStringLiteral("line")).toInt();
            const QString text = matchObject.value(QStringLiteral("text")).toString();
            const int textOffset = matchObject.value(QStringLiteral("textOffset")).toInt();
            const QJsonArray ranges = matchObject.value(QStringLiteral("ranges")).toArray();
            for (const auto &rangeValue : ranges) {
                const QJsonArray range = rangeValue.toArray();
                if (range.size() < 2) {
                    continue;
                }
                SearchResultsModel::Match match;
                match.line = line;
                match.text = text;
                match.textOffset = textOffset;
                match.colStart = range.at(0).toInt();
                match.colEnd = range.at(1).toInt();
                matches.append(match);
            }
        }
        if (!path.isEmpty() && !matches.isEmpty()) {
            if (!m_searchFilePaths.contains(path)) {
                m_searchFilePaths.append(path);
            }
            m_searchResults->addFile(path, relPath, matches);
        }
    } else if (type == QLatin1String("done")) {
        const QJsonObject summary = data.value(QStringLiteral("summary")).toObject();
        const bool cancelled = summary.value(QStringLiteral("cancelled")).toBool();
        const bool limitHit = summary.value(QStringLiteral("limitHit")).toBool();
        finishSearch();
        if (cancelled) {
            setSearchSummary(QStringLiteral("已取消"));
        } else {
            QString text = QStringLiteral("%1 个文件 · %2 处匹配")
                               .arg(summary.value(QStringLiteral("files")).toInt())
                               .arg(summary.value(QStringLiteral("matches")).toInt());
            if (limitHit) {
                text += QStringLiteral("（已达上限）");
            }
            setSearchSummary(text);
        }
    }
}

void QuickIdeaController::cancelSearch() {
    if (!m_searching) {
        return;
    }
    const int requestId = m_activeSearchRequest;
    finishSearch();
    if (requestId > 0 && m_client->ready()) {
        m_client->invoke(QStringLiteral("cancel_request"),
                         QJsonObject{{QStringLiteral("id"), requestId}}, [](const RpcResult &) {});
    }
    setSearchSummary(QStringLiteral("已取消"));
}

void QuickIdeaController::openSearchResult(const QString &path, int line, int colStart, int colEnd,
                                           int textOffset) {
    m_pendingJump =
        PendingJump{canonicalOrAbsolute(path), line, colStart, colEnd, textOffset, true};
    openFileInternal(path);
    maybeJumpToPending();
}

void QuickIdeaController::openSearchResultRow(int row) {
    if (m_searchResults == nullptr) {
        return;
    }
    const QModelIndex index = m_searchResults->index(row, 0);
    if (!index.isValid() ||
        m_searchResults->data(index, static_cast<int>(SearchResultsModel::Role::KindRole))
                .toString() != QLatin1String("match")) {
        return;
    }
    openSearchResult(
        m_searchResults->data(index, static_cast<int>(SearchResultsModel::Role::PathRole))
            .toString(),
        m_searchResults->data(index, static_cast<int>(SearchResultsModel::Role::LineRole)).toInt(),
        m_searchResults->data(index, static_cast<int>(SearchResultsModel::Role::ColStartRole))
            .toInt(),
        m_searchResults->data(index, static_cast<int>(SearchResultsModel::Role::ColEndRole))
            .toInt(),
        m_searchResults->data(index, static_cast<int>(SearchResultsModel::Role::TextOffsetRole))
            .toInt());
}

int QuickIdeaController::replaceAllInActiveFile(const QString &replacement) {
    if (m_activeIndex < 0 || m_editor == nullptr || m_lastSearchPattern.isEmpty()) {
        return 0;
    }
    QString pattern = m_lastSearchPattern;
    bool regex = m_lastSearchRegex;
    if (m_lastSearchWholeWord) {
        const QString escaped = regex ? pattern : QRegularExpression::escape(pattern);
        pattern = QStringLiteral("\\b(?:%1)\\b").arg(escaped);
        regex = true;
    }
    if (m_editor->find(pattern, m_lastSearchCaseSensitive, regex, 0, true, true) < 0) {
        return 0;
    }
    return m_editor->replaceAll(replacement);
}

void QuickIdeaController::replaceAllInProject(const QString &replacement) {
    if (m_lastSearchPattern.isEmpty() || !m_client->ready() || !m_projectOpen) {
        return;
    }
    const QString pattern = m_lastSearchPattern;
    const bool caseSensitive = m_lastSearchCaseSensitive;
    const bool regex = m_lastSearchRegex;
    const bool wholeWord = m_lastSearchWholeWord;
    const QStringList paths = m_searchFilePaths;
    if (paths.isEmpty()) {
        setSearchSummary(QStringLiteral("没有可替换的搜索结果"));
        return;
    }

    for (const QString &path : paths) {
        if (const auto existing = indexOfPath(path); existing.has_value()) {
            const int index = *existing;
            DocSession &session = m_docs[index];
            const bool isActive = index == m_activeIndex && m_editor != nullptr;
            const QString baseText = materializeDocText(index);
            const ReplaceOutcome outcome =
                replaceAllText(baseText, pattern, replacement, caseSensitive, regex, wholeWord);
            if (outcome.count == 0 || outcome.text == baseText) {
                continue;
            }
            const int oldLength = static_cast<int>(baseText.size());
            const quickmirror::ChangeSet full = quickmirror::ChangeSet::of(
                quickmirror::ChangeSpec(quickmirror::SingleChangeSpec{
                    0, oldLength, quickmirror::Text::fromString(outcome.text)}),
                oldLength);
            if (isActive) {
                const int cursor =
                    std::min(m_editor->cursorPosition(), static_cast<int>(outcome.text.size()));
                if (!m_editor->applyChanges(full, quickmirror::EditorSelection::single(cursor),
                                            true, false)) {
                    reportError(QStringLiteral("替换失败（文档已变化）：%1").arg(path));
                    continue;
                }
            }
            session.text = outcome.text;
            session.textDirty = false;
            ++session.revision;
            session.pendingEdits.append(changesToEditArg(full));
            session.dirty = true;
            session.needsSave = true;
            if (!session.saveBlocked) {
                session.saveError.clear();
            }
            emit openDocumentsChanged();
            if (isActive) {
                emit activeDocumentChanged();
                updateCursorText();
            }
            pumpEdits(index);
            continue;
        }

        // 未打开文件：后端打开 → 整文档替换（changeSet）→ 保存 → 关闭。
        m_client->invoke(
            QStringLiteral("doc_open"), QJsonObject{{QStringLiteral("path"), path}},
            [this, path, pattern, replacement, caseSensitive, regex,
             wholeWord](const RpcResult &openResult) {
                if (!openResult.ok) {
                    reportError(QStringLiteral("替换失败：无法打开 %1：%2")
                                    .arg(path, openResult.error.message));
                    return;
                }
                const QJsonObject doc = openResult.result.toObject();
                const int docId = doc.value(QStringLiteral("id")).toInt();
                const int version = doc.value(QStringLiteral("version")).toInt();
                const QString text = doc.value(QStringLiteral("text")).toString();
                const ReplaceOutcome outcome =
                    replaceAllText(text, pattern, replacement, caseSensitive, regex, wholeWord);
                if (outcome.count == 0 || outcome.text == text) {
                    m_client->invoke(QStringLiteral("doc_close"),
                                     QJsonObject{{QStringLiteral("doc"), docId}},
                                     [](const RpcResult &) {});
                    return;
                }
                QJsonObject change;
                change.insert(QStringLiteral("from"), 0);
                change.insert(QStringLiteral("to"), static_cast<int>(text.size()));
                change.insert(QStringLiteral("insert"), outcome.text);
                QJsonObject changes;
                changes.insert(QStringLiteral("changes"), QJsonArray{change});
                m_client->invoke(
                    QStringLiteral("doc_edit"),
                    QJsonObject{{QStringLiteral("doc"), docId},
                                {QStringLiteral("baseVersion"), version},
                                {QStringLiteral("changes"), changes}},
                    [this, docId](const RpcResult &editResult) {
                        if (!editResult.ok) {
                            reportError(QStringLiteral("项目替换写回失败：%1")
                                            .arg(editResult.error.message));
                            return;
                        }
                        m_client->invoke(
                            QStringLiteral("doc_save"), QJsonObject{{QStringLiteral("doc"), docId}},
                            [this, docId](const RpcResult &saveResult) {
                                if (!saveResult.ok) {
                                    reportError(QStringLiteral("项目替换保存失败：%1")
                                                    .arg(saveResult.error.message));
                                }
                                m_client->invoke(QStringLiteral("doc_close"),
                                                 QJsonObject{{QStringLiteral("doc"), docId}},
                                                 [](const RpcResult &) {});
                            });
                    });
            });
    }
    emit statusMessage(QStringLiteral("已对 %1 个命中文件发起全部替换").arg(paths.size()));
}

void QuickIdeaController::syncFromDisk() {
    if (!m_client->ready() || !m_projectOpen) {
        return;
    }
    m_client->invoke(
        QStringLiteral("doc_sync_from_disk"), QJsonObject{}, [this](const RpcResult &result) {
            if (!result.ok) {
                reportError(QStringLiteral("同步磁盘变更失败：%1").arg(result.error.message));
            }
        });
}

void QuickIdeaController::clearConflict() {
    if (!m_conflictActive && m_conflictDocId < 0) {
        return;
    }
    m_conflictActive = false;
    m_conflictMessage.clear();
    m_conflictDocId = -1;
    m_conflictServerText.clear();
    m_conflictServerVersion = 0;
    m_conflictServerDirty = false;
    m_conflictServerLanguage.clear();
    emit conflictChanged();
}

void QuickIdeaController::startConflictFetch(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    if (m_conflictActive && m_docs.at(index).docId == m_conflictDocId) {
        return;
    }
    DocSession &session = m_docs[index];
    const int docId = session.docId;
    session.resyncing = true;
    m_client->invoke(
        QStringLiteral("doc_snapshot"), QJsonObject{{QStringLiteral("doc"), docId}},
        [this, docId](const RpcResult &result) {
            const int idx = indexOfDoc(docId);
            if (idx < 0) {
                return;
            }
            m_docs[idx].resyncing = false;
            if (!result.ok) {
                const QString message =
                    QStringLiteral("获取冲突快照失败：%1").arg(result.error.message);
                DocSession &current = m_docs[idx];
                setDocSaveFailure(current, message, result.error.kind, true);
                current.needsSave = true;
                current.dirty = true;
                emit openDocumentsChanged();
                emit activeDocumentChanged();
                reportError(message);
                setSaveError(message);
                finishDocWaiters(idx, false);
                return;
            }
            const QJsonObject info = result.result.toObject();
            m_conflictDocId = docId;
            m_conflictServerText = info.value(QStringLiteral("text")).toString();
            m_conflictServerVersion = info.value(QStringLiteral("version")).toInt();
            m_conflictServerDirty = info.value(QStringLiteral("dirty")).toBool();
            m_conflictServerLanguage = info.value(QStringLiteral("language")).toString();
            m_conflictActive = true;
            m_conflictMessage = QStringLiteral("文件在外部被修改，同时你有未同步的本地编辑：%1")
                                    .arg(m_docs.at(idx).name);
            emit conflictChanged();
        });
}

void QuickIdeaController::resolveConflictKeepLocal() {
    if (!m_conflictActive) {
        return;
    }
    const int index = indexOfDoc(m_conflictDocId);
    if (index < 0) {
        clearConflict();
        return;
    }
    DocSession &session = m_docs[index];
    const QString localText = materializeDocText(index);
    const int serverLength = static_cast<int>(m_conflictServerText.size());
    const int baseVersion = m_conflictServerVersion;

    session.pendingEdits.clear();
    session.editInFlight = true;
    clearDocSaveFailure(session);
    session.text = localText;
    session.textDirty = false;
    session.needsSave = true;
    session.dirty = true;
    const int docId = session.docId;
    QJsonObject change;
    change.insert(QStringLiteral("from"), 0);
    change.insert(QStringLiteral("to"), serverLength);
    change.insert(QStringLiteral("insert"), localText);
    QJsonObject changes;
    changes.insert(QStringLiteral("changes"), QJsonArray{change});
    m_client->invoke(
        QStringLiteral("doc_edit"),
        QJsonObject{{QStringLiteral("doc"), docId},
                    {QStringLiteral("baseVersion"), baseVersion},
                    {QStringLiteral("changes"), changes}},
        [this, docId, localText](const RpcResult &result) {
            const int idx = indexOfDoc(docId);
            if (idx < 0) {
                return;
            }
            DocSession &current = m_docs[idx];
            current.editInFlight = false;
            if (!result.ok) {
                setDocSaveFailure(current, result.error.message, result.error.kind, false);
                current.needsSave = true;
                current.dirty = true;
                const QString message =
                    QStringLiteral("保留本地编辑失败：%1").arg(result.error.message);
                m_conflictMessage = message;
                emit openDocumentsChanged();
                emit activeDocumentChanged();
                emit conflictChanged();
                reportError(message);
                return;
            }
            current.version = result.result.toInt();
            current.dirty = true;
            current.needsSave = true;
            clearDocSaveFailure(current);
            current.text = localText;
            current.textDirty = false;
            const QVector<quickmirror::view::EditorView *> views = viewsForDoc(current.key);
            for (quickmirror::view::EditorView *view : views) {
                if (view == nullptr || view->text() == localText) {
                    continue;
                }
                const int cursor =
                    std::min(view->cursorPosition(), static_cast<int>(localText.size()));
                view->setText(localText);
                view->setCursorPosition(cursor);
            }
            clearConflict();
            emit openDocumentsChanged();
            emit activeDocumentChanged();
            pumpEdits(idx);
        });
}

void QuickIdeaController::resolveConflictReload() {
    if (!m_conflictActive) {
        return;
    }
    const int index = indexOfDoc(m_conflictDocId);
    const QString serverText = m_conflictServerText;
    const int serverVersion = m_conflictServerVersion;
    const bool serverDirty = m_conflictServerDirty;
    const QString serverLanguage = m_conflictServerLanguage;
    if (index >= 0) {
        DocSession &session = m_docs[index];
        session.version = serverVersion;
        session.text = serverText;
        session.textDirty = false;
        ++session.revision;
        session.dirty = serverDirty;
        session.needsSave = serverDirty && !session.readOnly;
        clearDocSaveFailure(session);
        if (!serverLanguage.isEmpty()) {
            session.language = serverLanguage;
        }
        session.pendingEdits.clear();
        session.pendingSave = false;
        session.editInFlight = false;
        session.resyncing = false;
        const QVector<quickmirror::view::EditorView *> views = viewsForDoc(session.key);
        for (quickmirror::view::EditorView *view : views) {
            if (view == nullptr) {
                continue;
            }
            const int cursor =
                std::min(view->cursorPosition(), static_cast<int>(serverText.size()));
            view->setText(serverText);
            view->setCursorPosition(cursor);
            view->setReadOnly(session.readOnly);
        }
        if (index == m_activeIndex && m_editor != nullptr) {
            updateCursorText();
            refreshDiagnosticDecorations();
        }
    }
    clearConflict();
    emit openDocumentsChanged();
    emit activeDocumentChanged();
    if (index >= 0 && index < m_docs.size()) {
        pumpEdits(index);
    }
}

// ---------------------------------------------------------------------------
// 设置（QI-007）：编辑器主题/字号/行高/行号，QSettings 持久化。
// ---------------------------------------------------------------------------

void QuickIdeaController::loadEditorSettings() {
    QVariantMap defaults;
    defaults.insert(QStringLiteral("editorFontSize"), 13);
    defaults.insert(QStringLiteral("editorLineHeight"), 1.55);
    defaults.insert(QStringLiteral("gutterVisible"), true);
    defaults.insert(QStringLiteral("inlayHintsEnabled"), true);
    defaults.insert(QStringLiteral("gitAutoRefresh"), true);
    defaults.insert(QStringLiteral("gitStashIncludeUntracked"), true);
    defaults.insert(QStringLiteral("searchDefaultCaseSensitive"), false);
    defaults.insert(QStringLiteral("searchDefaultRegex"), false);
    defaults.insert(QStringLiteral("searchDefaultWholeWord"), false);
#if defined(Q_OS_MACOS)
    const QString primaryModifier = QStringLiteral("Meta");
#else
    const QString primaryModifier = QStringLiteral("Ctrl");
#endif
    const auto primaryShortcut = [&primaryModifier](const QString &suffix) {
        return primaryModifier + QLatin1Char('+') + suffix;
    };
    const QString defaultCompletionShortcut = primaryShortcut(QStringLiteral("Space"));
    const QVector<QPair<QString, QString>> bindings = {
        {QStringLiteral("completion.manual"), defaultCompletionShortcut},
        {QStringLiteral("hover"), QStringLiteral("F1")},
        {QStringLiteral("goto.definition"), QStringLiteral("F12")},
        {QStringLiteral("goto.declaration"), primaryShortcut(QStringLiteral("F12"))},
        {QStringLiteral("goto.implementation"), primaryShortcut(QStringLiteral("Shift+F12"))},
        {QStringLiteral("references"), QStringLiteral("Shift+F12")},
        {QStringLiteral("symbols.workspace"), primaryShortcut(QStringLiteral("T"))},
        {QStringLiteral("symbols.document"), primaryShortcut(QStringLiteral("Shift+O"))},
        {QStringLiteral("hierarchy.call"), primaryShortcut(QStringLiteral("Shift+H"))},
        {QStringLiteral("hierarchy.type"), primaryShortcut(QStringLiteral("Shift+T"))},
        {QStringLiteral("codeActions"), primaryShortcut(QStringLiteral("."))},
        {QStringLiteral("rename"), QStringLiteral("Shift+F6")},
        {QStringLiteral("format"), QStringLiteral("Shift+Alt+F")},
        {QStringLiteral("inlay.toggle"), QStringLiteral("Shift+Alt+I")},
        {QStringLiteral("inline.manual"), QStringLiteral("Alt+\\")},
        {QStringLiteral("search.files"), primaryShortcut(QStringLiteral("N"))},
        {QStringLiteral("search.symbols"), primaryShortcut(QStringLiteral("Shift+N"))},
        {QStringLiteral("search.recent"), primaryShortcut(QStringLiteral("E"))},
    };
    m_shortcuts.clear();
    for (const auto &[command, sequence] : bindings) {
        defaults.insert(QStringLiteral("binding.%1").arg(command), sequence);
        m_shortcuts.insert(command, sequence);
    }
    applySettings(defaults);
}

QVariantList QuickIdeaController::shortcuts() const {
    const QVector<QPair<QString, QString>> labels = {
        {QStringLiteral("completion.manual"), QStringLiteral("手动补全")},
        {QStringLiteral("hover"), QStringLiteral("悬浮提示")},
        {QStringLiteral("goto.definition"), QStringLiteral("跳转定义")},
        {QStringLiteral("goto.declaration"), QStringLiteral("跳转声明")},
        {QStringLiteral("goto.implementation"), QStringLiteral("跳转实现")},
        {QStringLiteral("references"), QStringLiteral("查找引用")},
        {QStringLiteral("symbols.workspace"), QStringLiteral("工作区符号")},
        {QStringLiteral("symbols.document"), QStringLiteral("文档符号")},
        {QStringLiteral("hierarchy.call"), QStringLiteral("调用层级")},
        {QStringLiteral("hierarchy.type"), QStringLiteral("类型层级")},
        {QStringLiteral("codeActions"), QStringLiteral("代码操作")},
        {QStringLiteral("rename"), QStringLiteral("重命名")},
        {QStringLiteral("format"), QStringLiteral("格式化文档")},
        {QStringLiteral("inlay.toggle"), QStringLiteral("切换 inlay hints")},
        {QStringLiteral("inline.manual"), QStringLiteral("手动 inline completion")},
        {QStringLiteral("search.files"), QStringLiteral("查找文件（索引）")},
        {QStringLiteral("search.symbols"), QStringLiteral("查找符号（索引）")},
        {QStringLiteral("search.recent"), QStringLiteral("最近文件")},
    };
    QVariantList result;
    result.reserve(labels.size());
    for (const auto &[command, label] : labels) {
        QVariantMap map;
        map.insert(QStringLiteral("command"), command);
        map.insert(QStringLiteral("label"), label);
        map.insert(QStringLiteral("sequence"),
                   QKeySequence(m_shortcuts.value(command)).toString(QKeySequence::NativeText));
        result.append(map);
    }
    return result;
}

QString QuickIdeaController::shortcutText(const QString &command) const {
    const QString sequence = m_shortcuts.value(command);
    if (sequence.isEmpty()) {
        return {};
    }
    return QKeySequence(sequence).toString(QKeySequence::NativeText);
}

bool QuickIdeaController::setShortcut(const QString &command, const QString &sequence) {
    if (!m_shortcuts.contains(command)) {
        return false;
    }
    const QString trimmed = sequence.trimmed();
    if (!trimmed.isEmpty()) {
        const QKeySequence candidate(trimmed);
        if (candidate.isEmpty()) {
            reportError(QStringLiteral("无效的快捷键序列：%1").arg(trimmed));
            return false;
        }
        const QString normalized = candidate.toString(QKeySequence::PortableText);
        const QStringList &reserved = reservedShortcutSequences();
        if (reserved.contains(normalized)) {
            reportError(
                QStringLiteral("快捷键冲突：%1 为编辑器保留键（补全/导航/Esc）").arg(normalized));
            return false;
        }
        for (auto it = m_shortcuts.cbegin(); it != m_shortcuts.cend(); ++it) {
            if (it.key() == command || it.value().isEmpty()) {
                continue;
            }
            const QString other = QKeySequence(it.value()).toString(QKeySequence::PortableText);
            if (other == normalized) {
                reportError(QStringLiteral("快捷键冲突：%1 已绑定到 %2").arg(normalized, it.key()));
                return false;
            }
        }
    }
    if (!updateSetting(QStringLiteral("binding.%1").arg(command), trimmed)) {
        return false;
    }
    m_shortcuts.insert(command, trimmed);
    emit shortcutsChanged();
    return true;
}

bool QuickIdeaController::matchesShortcut(QKeyEvent *event, const QString &command) const {
    if (event == nullptr) {
        return false;
    }
    const QString text = m_shortcuts.value(command);
    if (text.isEmpty()) {
        return false;
    }
    const QKeySequence sequence(text);
    const Qt::KeyboardModifiers mask =
        Qt::ControlModifier | Qt::AltModifier | Qt::ShiftModifier | Qt::MetaModifier;
    const QKeyCombination combo(static_cast<Qt::KeyboardModifiers>(event->modifiers() & mask),
                                static_cast<Qt::Key>(event->key()));
    for (int i = 0; i < sequence.count(); ++i) {
        if (sequence[static_cast<uint>(i)] == combo) {
            return true;
        }
    }
    return false;
}

void QuickIdeaController::setThemeName(const QString &name) {
    if (name != QLatin1String("light") && name != QLatin1String("dark")) {
        return;
    }
    if (m_themeName == name) {
        return;
    }
    m_themeName = name;
    if (m_git != nullptr) {
        m_git->setDarkTheme(name == QLatin1String("dark"));
    }
    emit settingsChanged();
    refreshSyntaxHighlights();
}

void QuickIdeaController::setEditorFontSize(int size) {
    const int clamped = std::clamp(size, 8, 48);
    if (m_editorFontSize == clamped) {
        return;
    }
    m_editorFontSize = clamped;
    updateSetting(QStringLiteral("editorFontSize"), clamped);
    emit settingsChanged();
}

void QuickIdeaController::setEditorLineHeight(qreal factor) {
    const qreal clamped = std::clamp(factor, 1.0, 3.0);
    if (qFuzzyCompare(m_editorLineHeight, clamped)) {
        return;
    }
    m_editorLineHeight = clamped;
    updateSetting(QStringLiteral("editorLineHeight"), clamped);
    emit settingsChanged();
}

void QuickIdeaController::setGutterVisible(bool visible) {
    if (m_gutterVisible == visible) {
        return;
    }
    m_gutterVisible = visible;
    updateSetting(QStringLiteral("gutterVisible"), visible);
    emit settingsChanged();
}

void QuickIdeaController::setGitAutoRefresh(bool enabled) {
    if (m_gitAutoRefresh == enabled) {
        return;
    }
    m_gitAutoRefresh = enabled;
    updateSetting(QStringLiteral("gitAutoRefresh"), enabled);
    emit settingsChanged();
}

void QuickIdeaController::setGitStashIncludeUntracked(bool enabled) {
    if (m_gitStashIncludeUntracked == enabled) {
        return;
    }
    m_gitStashIncludeUntracked = enabled;
    updateSetting(QStringLiteral("gitStashIncludeUntracked"), enabled);
    if (m_git != nullptr) {
        m_git->setIncludeUntracked(enabled);
    }
    emit settingsChanged();
}

void QuickIdeaController::setSearchDefaultCaseSensitive(bool enabled) {
    if (m_searchDefaultCaseSensitive == enabled) {
        return;
    }
    m_searchDefaultCaseSensitive = enabled;
    updateSetting(QStringLiteral("searchDefaultCaseSensitive"), enabled);
    emit settingsChanged();
}

void QuickIdeaController::setSearchDefaultRegex(bool enabled) {
    if (m_searchDefaultRegex == enabled) {
        return;
    }
    m_searchDefaultRegex = enabled;
    updateSetting(QStringLiteral("searchDefaultRegex"), enabled);
    emit settingsChanged();
}

void QuickIdeaController::setSearchDefaultWholeWord(bool enabled) {
    if (m_searchDefaultWholeWord == enabled) {
        return;
    }
    m_searchDefaultWholeWord = enabled;
    updateSetting(QStringLiteral("searchDefaultWholeWord"), enabled);
    emit settingsChanged();
}

// ---------------------------------------------------------------------------
// 文件操作（QI-005）：新建文件/目录、重命名、删除、复制；成功后刷新文件树，
// 受影响的活动/已打开文档标签同步关闭或重开。
// ---------------------------------------------------------------------------

void QuickIdeaController::closeDocsMatchingPath(
    const QString &path, bool prefix,
    std::function<void(bool ok, bool activeRemoved, const ClosedDocsSnapshot &snapshot)> done) {
    const QString normalized = canonicalOrAbsolute(path);
    const QString prefixPath = normalized + QLatin1Char('/');
    const auto matchesPath = [normalized, prefixPath, prefix](const QString &docPath) {
        const QString clean = canonicalOrAbsolute(docPath);
        return prefix ? (clean == normalized || clean.startsWith(prefixPath)) : clean == normalized;
    };
    QStringList keys;
    for (const DocSession &doc : m_docs) {
        if (matchesPath(doc.path)) {
            keys.append(doc.key.isEmpty() ? doc.path : doc.key);
        }
    }
    if (keys.isEmpty()) {
        if (done) {
            done(true, false, ClosedDocsSnapshot{});
        }
        return;
    }
    struct CloseBatch {
        int remaining = 0;
        bool allOk = true;
    };
    auto state = std::make_shared<CloseBatch>();
    state->remaining = static_cast<int>(keys.size());
    const auto finish = [this, matchesPath, done, state](bool flushOk) {
        if (!flushOk || !state->allOk) {
            reportError(QStringLiteral("保存失败，已保留匹配的文档"));
            if (done) {
                done(false, false, ClosedDocsSnapshot{});
            }
            return;
        }
        ClosedDocsSnapshot snapshot;
        snapshot.layout = m_layout != nullptr ? m_layout->serialize() : QVariantMap{};
        bool activeRemoved = false;
        QStringList currentKeys;
        for (int i = 0; i < m_docs.size(); ++i) {
            const DocSession &doc = m_docs.at(i);
            if (!matchesPath(doc.path)) {
                continue;
            }
            const QString key = doc.key.isEmpty() ? doc.path : doc.key;
            if (m_layout != nullptr && m_layout->activeDocId() == key) {
                activeRemoved = true;
            }
            ClosedDocSnapshot entry;
            entry.key = key;
            entry.path = doc.path;
            entry.cursor = doc.cursor;
            if (i == m_activeIndex && m_editor != nullptr) {
                entry.cursor = m_editor->cursorPosition();
            }
            snapshot.docs.append(std::move(entry));
            currentKeys.append(key);
        }
        for (const QString &key : currentKeys) {
            const int idx = docIndexByKey(key);
            if (idx < 0) {
                continue;
            }
            removeDocFromLayout(idx);
            finalizeClosedDoc(idx);
        }
        emit openDocumentsChanged();
        syncLayoutBindings();
        if (done) {
            done(true, activeRemoved, snapshot);
        }
    };
    for (const QString &key : keys) {
        const int idx = docIndexByKey(key);
        if (idx < 0) {
            --state->remaining;
            if (state->remaining <= 0) {
                finish(state->allOk);
            }
            continue;
        }
        flushDocument(idx, [state, finish](bool ok) {
            state->allOk = state->allOk && ok;
            --state->remaining;
            if (state->remaining <= 0) {
                finish(ok);
            }
        });
    }
}

void QuickIdeaController::restoreClosedDocs(const ClosedDocsSnapshot &snapshot) {
    if (snapshot.docs.isEmpty() || m_layout == nullptr) {
        return;
    }
    if (m_client == nullptr || !m_client->ready()) {
        reportError(QStringLiteral("后端尚未就绪，已取消操作；重试后请重新打开相关文件"));
        return;
    }
    if (!snapshot.layout.isEmpty()) {
        m_layout->restore(snapshot.layout);
    }
    const quint64 generation = m_openGeneration;
    for (const ClosedDocSnapshot &entry : snapshot.docs) {
        const QString target = entry.path;
        const QString key = entry.key.isEmpty() ? canonicalOrAbsolute(target) : entry.key;
        if (target.isEmpty() || indexOfPath(target).has_value() || docIndexByKey(key) >= 0) {
            continue;
        }
        m_client->invoke(
            QStringLiteral("doc_open"), QJsonObject{{QStringLiteral("path"), target}},
            [this, target, key, entry, generation](const RpcResult &result) {
                if (generation != m_openGeneration) {
                    return;
                }
                if (!result.ok) {
                    if (m_layout != nullptr) {
                        m_layout->removeDoc(key);
                    }
                    syncLayoutBindings();
                    reportError(QStringLiteral("恢复文档失败：%1").arg(result.error.message));
                    return;
                }
                if (indexOfPath(target).has_value() || docIndexByKey(key) >= 0) {
                    syncLayoutBindings();
                    return;
                }
                const QJsonObject doc = result.result.toObject();
                DocSession session;
                const QString reported = doc.value(QStringLiteral("path")).toString();
                session.path = canonicalOrAbsolute(reported.isEmpty() ? target : reported);
                session.key = key;
                session.name = QFileInfo(session.path).fileName();
                session.language = doc.value(QStringLiteral("language")).toString();
                session.text = doc.value(QStringLiteral("text")).toString();
                session.docId = doc.value(QStringLiteral("id")).toInt();
                session.version = doc.value(QStringLiteral("version")).toInt();
                session.dirty = doc.value(QStringLiteral("dirty")).toBool();
                session.readOnly = doc.value(QStringLiteral("readOnly")).toBool();
                session.needsSave = false;
                session.cursor = entry.cursor;
                m_docs.append(std::move(session));
                emit openDocumentsChanged();
                syncLayoutBindings();
                const int maxPos = static_cast<int>(m_docs.at(m_docs.size() - 1).text.size());
                const auto views = viewsForDoc(key);
                for (quickmirror::view::EditorView *view : views) {
                    if (view != nullptr) {
                        view->setCursorPosition(std::clamp(entry.cursor, 0, maxPos));
                    }
                }
            });
    }
}

void QuickIdeaController::createFile(const QString &path) {
    if (!m_client->ready() || !m_projectOpen || path.isEmpty()) {
        return;
    }
    m_client->invoke(
        QStringLiteral("fs_create_file"),
        QJsonObject{{QStringLiteral("path"), canonicalOrAbsolute(path)}},
        [this](const RpcResult &result) {
            if (!result.ok) {
                reportError(QStringLiteral("新建文件失败：%1").arg(result.error.message));
                return;
            }
            m_fileTree->refresh();
        });
}

void QuickIdeaController::createDir(const QString &path) {
    if (!m_client->ready() || !m_projectOpen || path.isEmpty()) {
        return;
    }
    m_client->invoke(
        QStringLiteral("fs_create_dir"),
        QJsonObject{{QStringLiteral("path"), canonicalOrAbsolute(path)}},
        [this](const RpcResult &result) {
            if (!result.ok) {
                reportError(QStringLiteral("新建目录失败：%1").arg(result.error.message));
                return;
            }
            m_fileTree->refresh();
        });
}

void QuickIdeaController::renamePath(const QString &from, const QString &to) {
    if (!m_client->ready() || !m_projectOpen || from.isEmpty() || to.isEmpty()) {
        return;
    }
    const QString source = canonicalOrAbsolute(from);
    const QString target = canonicalOrAbsolute(to);
    const bool isDir = QFileInfo(source).isDir();
    const bool reopen = !isDir && m_activeIndex >= 0 &&
                        canonicalOrAbsolute(m_docs.at(m_activeIndex).path) == source;
    runAfterFlush([this, source, target, isDir, reopen](bool ok) {
        if (!ok) {
            reportError(QStringLiteral("重命名前保存失败，已取消重命名"));
            return;
        }
        if (!m_client->ready()) {
            reportError(QStringLiteral("后端尚未就绪，无法重命名"));
            return;
        }
        closeDocsMatchingPath(
            source, isDir,
            [this, source, target, reopen](bool closeOk, bool activeRemoved,
                                           const ClosedDocsSnapshot &snapshot) {
                if (!closeOk) {
                    reportError(QStringLiteral("关闭受影响文档失败，已取消重命名"));
                    return;
                }
                if (!m_client->ready()) {
                    reportError(QStringLiteral("后端尚未就绪，无法重命名"));
                    restoreClosedDocs(snapshot);
                    return;
                }
                m_client->invoke(
                    QStringLiteral("fs_rename"),
                    QJsonObject{{QStringLiteral("from"), source}, {QStringLiteral("to"), target}},
                    [this, source, target, reopen, activeRemoved,
                     snapshot](const RpcResult &result) {
                        if (!result.ok) {
                            reportError(QStringLiteral("重命名失败：%1").arg(result.error.message));
                            restoreClosedDocs(snapshot);
                            return;
                        }
                        m_fileTree->refresh();
                        if (reopen && activeRemoved) {
                            openFile(target);
                        }
                    });
            });
    });
}

void QuickIdeaController::deletePath(const QString &path) {
    if (!m_client->ready() || !m_projectOpen || path.isEmpty()) {
        return;
    }
    const QString target = canonicalOrAbsolute(path);
    const bool isDir = QFileInfo(target).isDir();
    runAfterFlush([this, target, isDir](bool ok) {
        if (!ok) {
            reportError(QStringLiteral("删除前保存失败，已取消删除"));
            return;
        }
        if (!m_client->ready()) {
            reportError(QStringLiteral("后端尚未就绪，无法删除"));
            return;
        }
        closeDocsMatchingPath(
            target, isDir, [this, target](bool closeOk, bool, const ClosedDocsSnapshot &snapshot) {
                if (!closeOk) {
                    reportError(QStringLiteral("关闭受影响文档失败，已取消删除"));
                    return;
                }
                if (!m_client->ready()) {
                    reportError(QStringLiteral("后端尚未就绪，无法删除"));
                    restoreClosedDocs(snapshot);
                    return;
                }
                m_client->invoke(
                    QStringLiteral("fs_delete"), QJsonObject{{QStringLiteral("path"), target}},
                    [this, snapshot](const RpcResult &result) {
                        if (!result.ok) {
                            reportError(QStringLiteral("删除失败：%1").arg(result.error.message));
                            restoreClosedDocs(snapshot);
                            return;
                        }
                        m_fileTree->refresh();
                    });
            });
    });
}

void QuickIdeaController::copyPath(const QString &from, const QString &to) {
    if (!m_client->ready() || !m_projectOpen || from.isEmpty() || to.isEmpty()) {
        return;
    }
    m_client->invoke(QStringLiteral("fs_copy"),
                     QJsonObject{{QStringLiteral("from"), canonicalOrAbsolute(from)},
                                 {QStringLiteral("to"), canonicalOrAbsolute(to)}},
                     [this](const RpcResult &result) {
                         if (!result.ok) {
                             reportError(QStringLiteral("复制失败：%1").arg(result.error.message));
                             return;
                         }
                         m_fileTree->refresh();
                     });
}

void QuickIdeaController::maybeJumpToPending() {
    if (!m_pendingJump.valid || m_editor == nullptr || m_activeIndex < 0) {
        return;
    }
    if (canonicalOrAbsolute(activePath()) != canonicalOrAbsolute(m_pendingJump.path)) {
        return;
    }
    const PendingJump jump = std::exchange(m_pendingJump, {});
    const QString text = m_editor->text();
    const int textSize = static_cast<int>(text.size());
    int lineStart = 0;
    int currentLine = 0;
    for (int i = 0; i < textSize && currentLine < jump.line; ++i) {
        if (text.at(i) == QLatin1Char('\n')) {
            ++currentLine;
            lineStart = i + 1;
        }
    }
    const int pos = std::clamp(lineStart + jump.textOffset + jump.colStart, 0, textSize);
    const int end = std::clamp(lineStart + jump.textOffset + jump.colEnd, pos, textSize);
    m_editor->goToLine(jump.line + 1);
    if (end > pos) {
        const QString needle = text.mid(pos, end - pos);
        if (!needle.isEmpty()) {
            m_editor->find(needle, true, false, pos, true, false);
        }
    } else {
        m_editor->setCursorPosition(pos);
    }
    updateCursorText();
}

// ---------------------------------------------------------------------------
// 正式 QuickIdea Sheet 集成：多 pane 编辑器、即时保存、worktree、搜索范围、
// Sheet 状态持久化与设置桥。
// ---------------------------------------------------------------------------

QQuickItem *QuickIdeaController::activeEditor() const { return m_editor.data(); }

QString QuickIdeaController::activePaneId() const {
    return m_layout != nullptr ? m_layout->activePaneId() : QString();
}

void QuickIdeaController::setExplorerWidth(int width) {
    const int clamped = std::clamp(width, 180, 440);
    if (m_explorerWidth == clamped) {
        return;
    }
    m_explorerWidth = clamped;
    emit uiStateChanged();
    emit sheetStateChanged();
}

void QuickIdeaController::setExplorerCollapsed(bool collapsed) {
    if (m_explorerCollapsed == collapsed) {
        return;
    }
    m_explorerCollapsed = collapsed;
    emit uiStateChanged();
    emit sheetStateChanged();
}

void QuickIdeaController::setPanelMode(const QString &mode) {
    static const QStringList allowed = {QString(), QStringLiteral("search"), QStringLiteral("git"),
                                        QStringLiteral("problems"), QStringLiteral("navigation")};
    if (!allowed.contains(mode) || m_panelMode == mode) {
        return;
    }
    m_panelMode = mode;
    emit uiStateChanged();
    emit sheetStateChanged();
}

void QuickIdeaController::setPanelWidth(int width) {
    const int clamped = std::clamp(width, 220, 520);
    if (m_panelWidth == clamped) {
        return;
    }
    m_panelWidth = clamped;
    emit uiStateChanged();
    emit sheetStateChanged();
}

bool QuickIdeaController::inlayHintsEnabled() const {
    return m_assist != nullptr ? m_assist->inlayHintsEnabled() : m_inlayHintsEnabled;
}

void QuickIdeaController::setInlayHintsEnabled(bool enabled) {
    if (inlayHintsEnabled() == enabled) {
        return;
    }
    m_inlayHintsEnabled = enabled;
    if (m_assist != nullptr) {
        m_assist->setInlayHintsEnabled(enabled);
    }
    updateSetting(QStringLiteral("inlayHintsEnabled"), enabled);
    refreshInlayDecorations();
    emit settingsChanged();
}

void QuickIdeaController::initialize(const QString &sheetId, const QString &initialRoot,
                                     const QString &initialWorktree, const QVariantMap &seed) {
    if (m_initialized) {
        return;
    }
    m_initialized = true;
    m_sheetId = sheetId;
    emit sheetIdChanged();
    m_initialRoot =
        initialRoot.isEmpty() ? seed.value(QStringLiteral("root")).toString() : initialRoot;
    QString seedWorktree = seed.value(QStringLiteral("worktreeName")).toString();
    if (seedWorktree.isEmpty()) {
        seedWorktree = seed.value(QStringLiteral("worktree")).toString();
    }
    m_initialWorktree = !initialWorktree.isEmpty() && initialWorktree != QLatin1String("main")
                            ? initialWorktree
                            : seedWorktree;
    if (m_initialWorktree.isEmpty()) {
        m_initialWorktree = initialWorktree.isEmpty() ? QStringLiteral("main") : initialWorktree;
    }
    m_worktreeName = m_initialWorktree;
    m_restoreSeed = seed;
    const QVariantMap ui = seed.value(QStringLiteral("ui")).toMap();
    if (!ui.isEmpty()) {
        m_explorerWidth =
            std::clamp(ui.value(QStringLiteral("explorerWidth"), 236).toInt(), 180, 440);
        m_explorerCollapsed = ui.value(QStringLiteral("explorerCollapsed"), false).toBool();
        const QString mode = ui.value(QStringLiteral("panelMode")).toString();
        if (mode == QLatin1String("search") || mode == QLatin1String("git") ||
            mode == QLatin1String("problems") || mode == QLatin1String("navigation")) {
            m_panelMode = mode;
        }
        m_panelWidth = std::clamp(ui.value(QStringLiteral("panelWidth"), 300).toInt(), 220, 520);
        emit uiStateChanged();
    }
    const QVariantMap layoutSeed = seed.value(QStringLiteral("editorLayout")).toMap();
    m_restorePending = !layoutSeed.isEmpty();
    m_searchScopeLabel = QFileInfo(m_initialRoot).fileName();
    emit searchScopeChanged();
    emit sheetStateChanged();
    if (!m_initialRoot.isEmpty()) {
        openProject(m_initialRoot);
    }
    if (m_host != nullptr) {
        m_host->ensureStarted();
    }
}

void QuickIdeaController::attachSettings() {
    if (m_settingsStore != nullptr) {
        return;
    }
    QQmlEngine *engine = qmlEngine(this);
    if (engine == nullptr) {
        return;
    }
    m_settingsStore = engine->singletonInstance<steer::host::SettingsStore *>(
        QStringLiteral("Steer"), QStringLiteral("SettingsStore"));
    if (m_settingsStore == nullptr) {
        return;
    }
    connect(m_settingsStore, &steer::host::SettingsStore::settingsChanged, this,
            [this](const QString &appId) {
                if (appId == QLatin1String("quickidea") && m_settingsStore != nullptr) {
                    applySettings(m_settingsStore->get(QStringLiteral("quickidea")));
                }
            });
    applySettings(m_settingsStore->get(QStringLiteral("quickidea")));
}

void QuickIdeaController::applySettings(const QVariantMap &values) {
    m_editorFontSize =
        std::clamp(values.value(QStringLiteral("editorFontSize"), m_editorFontSize).toInt(), 8, 48);
    m_editorLineHeight = std::clamp(
        values.value(QStringLiteral("editorLineHeight"), m_editorLineHeight).toDouble(), 1.0, 3.0);
    m_gutterVisible = values.value(QStringLiteral("gutterVisible"), m_gutterVisible).toBool();
    m_inlayHintsEnabled =
        values.value(QStringLiteral("inlayHintsEnabled"), m_inlayHintsEnabled).toBool();
    if (m_assist != nullptr) {
        m_assist->setInlayHintsEnabled(m_inlayHintsEnabled);
    }
    m_gitAutoRefresh = values.value(QStringLiteral("gitAutoRefresh"), m_gitAutoRefresh).toBool();
    m_gitStashIncludeUntracked =
        values.value(QStringLiteral("gitStashIncludeUntracked"), m_gitStashIncludeUntracked)
            .toBool();
    if (m_git != nullptr) {
        m_git->setIncludeUntracked(m_gitStashIncludeUntracked);
    }
    m_searchDefaultCaseSensitive =
        values.value(QStringLiteral("searchDefaultCaseSensitive"), m_searchDefaultCaseSensitive)
            .toBool();
    m_searchDefaultRegex =
        values.value(QStringLiteral("searchDefaultRegex"), m_searchDefaultRegex).toBool();
    m_searchDefaultWholeWord =
        values.value(QStringLiteral("searchDefaultWholeWord"), m_searchDefaultWholeWord).toBool();
    const QStringList commands = {
        QStringLiteral("completion.manual"),
        QStringLiteral("hover"),
        QStringLiteral("goto.definition"),
        QStringLiteral("goto.declaration"),
        QStringLiteral("goto.implementation"),
        QStringLiteral("references"),
        QStringLiteral("symbols.workspace"),
        QStringLiteral("symbols.document"),
        QStringLiteral("hierarchy.call"),
        QStringLiteral("hierarchy.type"),
        QStringLiteral("codeActions"),
        QStringLiteral("rename"),
        QStringLiteral("format"),
        QStringLiteral("inlay.toggle"),
        QStringLiteral("inline.manual"),
        QStringLiteral("search.files"),
        QStringLiteral("search.symbols"),
        QStringLiteral("search.recent"),
    };
    const QStringList &reserved = reservedShortcutSequences();
    const auto normalize = [&reserved](const QString &raw, QString *normalized) {
        const QString trimmed = raw.trimmed();
        if (trimmed.isEmpty()) {
            normalized->clear();
            return true;
        }
        const QKeySequence candidate(trimmed);
        if (candidate.isEmpty()) {
            return false;
        }
        const QString portable = candidate.toString(QKeySequence::PortableText);
        if (reserved.contains(portable)) {
            return false;
        }
        *normalized = trimmed;
        return true;
    };
    bool shortcutsChangedNow = false;
    QHash<QString, QString> nextShortcuts = m_shortcuts;
    for (const QString &command : commands) {
        const QString key = QStringLiteral("binding.%1").arg(command);
        if (!values.contains(key)) {
            continue;
        }
        const QString raw = values.value(key).toString();
        QString normalized;
        bool ok = normalize(raw, &normalized);
        if (ok && !normalized.isEmpty()) {
            const QString portable = QKeySequence(normalized).toString(QKeySequence::PortableText);
            for (auto it = nextShortcuts.cbegin(); it != nextShortcuts.cend(); ++it) {
                if (it.key() == command || it.value().isEmpty()) {
                    continue;
                }
                if (QKeySequence(it.value()).toString(QKeySequence::PortableText) == portable) {
                    ok = false;
                    break;
                }
            }
        }
        if (!ok) {
            continue;
        }
        if (nextShortcuts.value(command) != normalized) {
            nextShortcuts.insert(command, normalized);
            shortcutsChangedNow = true;
        }
    }
    if (shortcutsChangedNow) {
        m_shortcuts = std::move(nextShortcuts);
    }
    applyAllViewSettings();
    refreshInlayDecorations();
    refreshSyntaxHighlights();
    if (shortcutsChangedNow) {
        emit shortcutsChanged();
    }
    emit settingsChanged();
}

bool QuickIdeaController::updateSetting(const QString &key, const QVariant &value) {
    if (m_settingsStore != nullptr) {
        return m_settingsStore->set(QStringLiteral("quickidea"), QVariantMap{{key, value}});
    }
    return true;
}

void QuickIdeaController::retryServer() {
    if (m_host == nullptr) {
        return;
    }
    materializeAllDocTexts();
    const QString root = !m_projectRoot.isEmpty() ? m_projectRoot : m_initialRoot;
    finishSearch();
    QVector<RecoveryDoc> recovery;
    for (const DocSession &doc : std::as_const(m_docs)) {
        if (doc.path.isEmpty()) {
            continue;
        }
        const bool hasUnsaved = doc.needsSave || doc.dirty || !doc.pendingEdits.isEmpty();
        RecoveryDoc entry;
        entry.path = doc.path;
        entry.hasUnsaved = hasUnsaved;
        if (hasUnsaved) {
            entry.text = doc.text;
            entry.hasText = true;
            entry.useRecoveryFile = m_conflictActive && doc.docId == m_conflictDocId;
        }
        recovery.append(std::move(entry));
    }
    resetWorkspace();
    m_recoveryDocs = std::move(recovery);
    m_recoveryRoot = canonicalOrAbsolute(root);
    if (!root.isEmpty()) {
        m_pendingProjectPath = root;
        m_pendingOpenFile.clear();
    }
    m_host->restart();
}

void QuickIdeaController::restoreRecoveryDocs() {
    if (m_recoveryDocs.isEmpty() || !m_projectOpen || !m_client->ready()) {
        return;
    }
    if (m_recoveryRoot.isEmpty() ||
        canonicalOrAbsolute(m_recoveryRoot) != canonicalOrAbsolute(m_projectRoot)) {
        m_recoveryDocs.clear();
        m_recoveryRoot.clear();
        return;
    }
    const RecoveryDoc next = m_recoveryDocs.first();
    if (indexOfPath(next.path).has_value()) {
        m_recoveryDocs.removeFirst();
        restoreRecoveryDocs();
        return;
    }
    openFileInternal(next.path);
}

void QuickIdeaController::applyRecoveredDocText(const QString &path, const QString &text) {
    const auto existing = indexOfPath(path);
    if (!existing.has_value()) {
        return;
    }
    const QString oldText = materializeDocText(*existing);
    if (oldText == text) {
        return;
    }
    int line = 0;
    int col = 0;
    for (const QChar ch : oldText) {
        if (ch == QLatin1Char('\n')) {
            ++line;
            col = 0;
        } else {
            ++col;
        }
    }
    QJsonObject edit;
    edit.insert(QStringLiteral("range"),
                QJsonObject{{QStringLiteral("start"),
                             QJsonObject{{QStringLiteral("line"), 0}, {QStringLiteral("col"), 0}}},
                            {QStringLiteral("end"), QJsonObject{{QStringLiteral("line"), line},
                                                                {QStringLiteral("col"), col}}}});
    edit.insert(QStringLiteral("new_text"), text);
    applyTextEdits(m_docs.at(*existing).path, QJsonArray{edit});
}

void QuickIdeaController::writeShutdownFallback(const QString &path, const QString &text,
                                                bool recoveryFile) {
    if (path.isEmpty()) {
        return;
    }
    const QString target = recoveryFile ? path + QStringLiteral(".recovery") : path;
    QSaveFile file(target);
    const QByteArray bytes = text.toUtf8();
    if (!file.open(QIODevice::WriteOnly)) {
        reportShutdownFailure(
            QStringLiteral("兜底保存失败：%1（%2）").arg(target, file.errorString()));
        return;
    }
    if (file.write(bytes) != bytes.size() || !file.commit()) {
        reportShutdownFailure(
            QStringLiteral("兜底保存失败：%1（%2）").arg(target, file.errorString()));
        return;
    }
    setSaveError({});
}

void QuickIdeaController::reportShutdownFailure(const QString &message) {
    if (QQmlEngine *engine = qmlEngine(this)) {
        if (auto *notifier = engine->singletonInstance<HostNotifier *>(
                QStringLiteral("Steer"), QStringLiteral("HostNotifier"))) {
            notifier->notifyShutdownFailure(message);
            return;
        }
    }
    reportError(message);
}

void QuickIdeaController::shutdown() {
    if (m_shuttingDown) {
        return;
    }
    materializeAllDocTexts();
    m_shuttingDown = true;
    finishSearch();
    m_autoSaveTimer.stop();
    m_markdownTimer.stop();
    for (const DocSession &doc : std::as_const(m_docs)) {
        if ((doc.needsSave || doc.dirty) && !doc.path.isEmpty() && !doc.readOnly) {
            const bool conflict = m_conflictActive && doc.docId == m_conflictDocId;
            writeShutdownFallback(doc.path, doc.text, conflict);
        }
        if (doc.docId >= 0 && m_client != nullptr && m_client->ready()) {
            m_client->invoke(QStringLiteral("doc_close"),
                             QJsonObject{{QStringLiteral("doc"), doc.docId}},
                             [](const RpcResult &) {});
        }
    }
    for (const RecoveryDoc &entry : std::as_const(m_recoveryDocs)) {
        if (entry.hasUnsaved && entry.hasText) {
            writeShutdownFallback(entry.path, entry.text, entry.useRecoveryFile);
        }
    }
}

void QuickIdeaController::attachPaneEditor(const QString &paneId, QQuickItem *editor) {
    auto *view = qobject_cast<quickmirror::view::EditorView *>(editor);
    if (view == nullptr || paneId.isEmpty()) {
        return;
    }
    // 悬浮修饰键跟踪装在窗口上（对标 OpenIDEA window-wide navigationModifier）：焦点在
    // FindBar/侧栏时按 ⌘ 也能进入链接态；窗口失活由过滤器复位。每窗口只装一次。
    if (m_hover != nullptr && view->window() != nullptr &&
        !m_hoverWindowFilters.contains(QPointer<QQuickWindow>(view->window()))) {
        view->window()->installEventFilter(m_hover);
        m_hoverWindowFilters.append(QPointer<QQuickWindow>(view->window()));
    }
    if (m_paneEditors.value(paneId).data() == view) {
        syncLayoutBindings();
        return;
    }
    if (quickmirror::view::EditorView *old = m_paneEditors.value(paneId).data();
        old != nullptr && old != view) {
        detachView(old);
    }
    m_paneEditors.insert(paneId, view);
    m_viewPane.insert(view, paneId);
    view->setSyntaxHighlightingEnabled(false);
    if (!m_connectedViews.contains(view)) {
        m_connectedViews.insert(view);
        connect(view, &quickmirror::view::EditorView::changesCommitted, this,
                [this, view](const quickmirror::ChangeSet &changes) {
                    if (m_renameSuppressEditorSync ||
                        (m_renameInPlaceActive && view == m_editor.data())) {
                        return;
                    }
                    enqueueDocumentEditFor(view, changes);
                });
        connect(view, &quickmirror::view::EditorView::cursorPositionChanged, this, [this, view]() {
            const int idx = docIndexByKey(m_viewDoc.value(view));
            if (idx >= 0) {
                m_docs[idx].cursor = view->cursorPosition();
                m_docs[idx].selectionStart = view->selectionStart();
                m_docs[idx].selectionEnd = view->selectionEnd();
            }
            if (view == m_editor) {
                updateCursorText();
            }
        });
        connect(view, &quickmirror::view::EditorView::selectionChanged, this, [this, view]() {
            const int idx = docIndexByKey(m_viewDoc.value(view));
            if (idx >= 0) {
                m_docs[idx].selectionStart = view->selectionStart();
                m_docs[idx].selectionEnd = view->selectionEnd();
            }
            if (view == m_editor) {
                updateCursorText();
            }
        });
        connect(view, &quickmirror::view::EditorView::linkedEditExitRequested, this, [this]() {
            if (m_renameInPlaceActive) {
                commitRenameInPlace();
            }
        });
        connect(view, &QObject::destroyed, this, [this, view]() {
            m_viewDoc.remove(view);
            m_viewPane.remove(view);
            m_connectedViews.remove(view);
            if (m_editor.data() == view) {
                m_editor = nullptr;
            }
            for (auto it = m_paneEditors.begin(); it != m_paneEditors.end();) {
                if (it.value().data() == view || it.value().isNull()) {
                    it = m_paneEditors.erase(it);
                } else {
                    ++it;
                }
            }
        });
    }
    view->setKeyHandler(
        [this, view](QKeyEvent *event) { return handleEditorKeyForView(view, event); });
    syncLayoutBindings();
}

void QuickIdeaController::activatePane(const QString &paneId) {
    if (m_layout != nullptr) {
        m_layout->activatePane(paneId);
    }
}

void QuickIdeaController::detachView(quickmirror::view::EditorView *view) {
    if (view == nullptr) {
        return;
    }
    const QString key = m_viewDoc.value(view);
    if (!key.isEmpty()) {
        const int idx = docIndexByKey(key);
        if (idx >= 0) {
            (void)materializeDocText(idx);
        }
    }
    if (quickmirror::view::SharedEditorState *shared = view->sharedState(); shared != nullptr) {
        shared->detach(view);
    }
    view->clearKeyHandler();
    disconnect(view, nullptr, this, nullptr);
    m_viewDoc.remove(view);
    m_viewPane.remove(view);
    m_connectedViews.remove(view);
    m_paneEditors.remove(m_paneEditors.key(view));
    if (m_editor.data() == view) {
        m_editor = nullptr;
    }
}

void QuickIdeaController::syncLayoutBindings() {
    if (m_layout == nullptr) {
        return;
    }
    if (m_syncingLayout) {
        m_layoutDirty = true;
        return;
    }
    m_syncingLayout = true;
    const QVariantList panes = m_layout->panes();
    for (const QVariant &paneValue : panes) {
        const QVariantMap pane = paneValue.toMap();
        const QString paneId = pane.value(QStringLiteral("paneId")).toString();
        const QString activeDocId = pane.value(QStringLiteral("activeDocId")).toString();
        quickmirror::view::EditorView *view = m_paneEditors.value(paneId).data();
        if (view == nullptr) {
            continue;
        }
        m_viewPane.insert(view, paneId);
        if (activeDocId.isEmpty() || docIndexByKey(activeDocId) < 0) {
            if (m_viewDoc.contains(view)) {
                const int oldIdx = docIndexByKey(m_viewDoc.value(view));
                if (oldIdx >= 0) {
                    (void)materializeDocText(oldIdx);
                }
                if (quickmirror::view::SharedEditorState *shared = view->sharedState();
                    shared != nullptr) {
                    shared->detach(view);
                }
                m_viewDoc.remove(view);
            }
            view->setReadOnly(false);
            view->clearDecorations(QStringLiteral("diagnostics"));
            view->clearDecorations(QStringLiteral("syntax"));
            view->clearDecorations(QStringLiteral("inlay"));
            view->clearDecorations(QStringLiteral("rename-occurrence"));
            if (view->documentLength() > 0) {
                view->setText(QString());
            }
            continue;
        }
        if (m_viewDoc.value(view) != activeDocId) {
            bindViewToDoc(view, activeDocId);
        }
    }
    const QString activePane = m_layout->activePaneId();
    const QString activeDocKey = m_layout->activeDocId();
    quickmirror::view::EditorView *activeView = m_paneEditors.value(activePane).data();
    const int newIndex = docIndexByKey(activeDocKey);
    const bool editorChanged = (m_editor.data() != activeView) || (m_activeIndex != newIndex);
    m_editor = activeView;
    m_activeIndex = newIndex;
    applyAllViewSettings();
    m_syncingLayout = false;
    if (editorChanged) {
        emit activeEditorChanged();
        emit activeIndexChanged();
    }
    if (m_findVisible && m_findPaneId != activePane) {
        closeFind();
    }
    applyActiveDocument();
    if (m_pendingJump.valid && !activeDocKey.isEmpty() &&
        canonicalOrAbsolute(m_pendingJump.path) == canonicalOrAbsolute(activeDocKey)) {
        maybeJumpToPending();
    }
    if (m_layoutDirty) {
        m_layoutDirty = false;
        syncLayoutBindings();
    }
}

void QuickIdeaController::bindViewToDoc(quickmirror::view::EditorView *view,
                                        const QString &docKey) {
    if (view == nullptr) {
        return;
    }
    const int idx = docIndexByKey(docKey);
    if (idx < 0) {
        return;
    }
    if (m_viewDoc.value(view) == docKey) {
        view->setReadOnly(m_docs.at(idx).readOnly);
        return;
    }
    const QString oldKey = m_viewDoc.value(view);
    if (!oldKey.isEmpty() && oldKey != docKey) {
        const int oldIdx = docIndexByKey(oldKey);
        if (oldIdx >= 0) {
            (void)materializeDocText(oldIdx);
        }
    }
    if (quickmirror::view::SharedEditorState *oldState = view->sharedState(); oldState != nullptr) {
        oldState->detach(view);
    }
    DocSession &doc = m_docs[idx];
    quickmirror::view::SharedEditorState *shared = sharedStateForDoc(docKey);
    view->setSyntaxHighlightingEnabled(false);
    view->setReadOnly(doc.readOnly);
    if (shared->views().isEmpty()) {
        view->setText(materializeDocText(idx));
        const int maxPos = view->documentLength();
        view->setCursorPosition(std::clamp(doc.cursor, 0, maxPos));
        shared->attach(view);
    } else {
        shared->attach(view);
        const int maxPos = view->documentLength();
        view->setCursorPosition(std::clamp(doc.cursor, 0, maxPos));
    }
    m_viewDoc.insert(view, docKey);
    applyAllViewSettings();
    if (view == m_editor) {
        refreshDiagnosticDecorations();
        refreshInlayDecorations();
    }
}

quickmirror::view::EditorView *QuickIdeaController::viewForDoc(const QString &docKey) const {
    const int idx = docIndexByKey(docKey);
    if (idx < 0) {
        return nullptr;
    }
    const QString key = m_docs.at(idx).key;
    for (auto it = m_viewDoc.cbegin(); it != m_viewDoc.cend(); ++it) {
        if (it.value() == key && it.key() != nullptr) {
            return it.key();
        }
    }
    return nullptr;
}

QVector<quickmirror::view::EditorView *> QuickIdeaController::viewsForDoc(
    const QString &docKey) const {
    QVector<quickmirror::view::EditorView *> result;
    const int idx = docIndexByKey(docKey);
    if (idx < 0) {
        return result;
    }
    const QString key = m_docs.at(idx).key;
    for (auto it = m_viewDoc.cbegin(); it != m_viewDoc.cend(); ++it) {
        if (it.value() == key && it.key() != nullptr) {
            result.append(it.key());
        }
    }
    return result;
}

quickmirror::view::SharedEditorState *QuickIdeaController::sharedStateForDoc(
    const QString &docKey) {
    const auto found = m_docShared.constFind(docKey);
    if (found != m_docShared.cend() && found.value() != nullptr) {
        return found.value();
    }
    auto *shared = steer::boundary::qt::createQt<quickmirror::view::SharedEditorState>(this);
    m_docShared.insert(docKey, shared);
    return shared;
}

int QuickIdeaController::docIndexByKey(const QString &docKey) const {
    if (docKey.isEmpty()) {
        return -1;
    }
    for (int i = 0; i < m_docs.size(); ++i) {
        if (m_docs.at(i).key == docKey) {
            return i;
        }
    }
    const QString normalized = canonicalOrAbsolute(docKey);
    for (int i = 0; i < m_docs.size(); ++i) {
        if (canonicalOrAbsolute(m_docs.at(i).path) == normalized) {
            return i;
        }
    }
    return -1;
}

QString QuickIdeaController::keyForPath(const QString &path) const {
    return canonicalOrAbsolute(path);
}

std::shared_ptr<const DocumentQueries> QuickIdeaController::activeDocumentQueries() {
    quickmirror::view::EditorView *view = m_editor.data();
    if (view == nullptr) {
        m_queriesView = nullptr;
        m_activeQueries.reset();
        return {};
    }
    if (m_queriesView.data() != view) {
        m_queriesView = view;
        m_activeQueries = makeDocumentQueriesForView(m_queriesView);
    }
    return m_activeQueries;
}

DocumentContext QuickIdeaController::activeDocumentContext(int cursor) {
    DocumentContext context;
    if (m_editor == nullptr || m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        return context;
    }
    const DocSession &active = m_docs.at(m_activeIndex);
    context.docId = active.docId;
    context.path = active.path;
    context.cursor = cursor;
    context.version = active.revision;
    context.queries = activeDocumentQueries();
    return context;
}

QString QuickIdeaController::materializeDocText(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return {};
    }
    DocSession &doc = m_docs[index];
    if (!doc.textDirty) {
        return doc.text;
    }
    quickmirror::view::EditorView *view = viewForDoc(doc.key);
    if (view == nullptr && index == m_activeIndex && m_editor != nullptr) {
        view = m_editor.data();
    }
    if (view != nullptr) {
        doc.text = view->text();
        doc.textDirty = false;
    }
    return doc.text;
}

void QuickIdeaController::materializeAllDocTexts() {
    for (int i = 0; i < m_docs.size(); ++i) {
        if (m_docs.at(i).textDirty) {
            (void)materializeDocText(i);
        }
    }
}

void QuickIdeaController::scheduleSyntaxRefreshForActive() {
    if (m_editor == nullptr || m_activeIndex < 0 || m_activeIndex >= m_docs.size()) {
        clearSyntaxHighlights();
        return;
    }
    const DocSession &active = m_docs.at(m_activeIndex);
    if (active.docId >= 0) {
        m_syntaxTimer.start();
    } else {
        clearSyntaxHighlights();
    }
}

void QuickIdeaController::enqueueDocumentEditFor(quickmirror::view::EditorView *view,
                                                 const quickmirror::ChangeSet &changes) {
    if (view == nullptr) {
        return;
    }
    const QString key = m_viewDoc.value(view);
    const int idx = docIndexByKey(key);
    if (idx < 0) {
        return;
    }
    if (m_renameSuppressEditorSync || (m_renameInPlaceActive && view == m_editor.data())) {
        return;
    }
    DocSession &doc = m_docs[idx];
    ++doc.revision;
    const int cursor = view->cursorPosition();
    if (view == m_editor) {
        QString inserted;
        changes.iterChanges([&inserted](int, int, int, int, const quickmirror::Text &text) {
            inserted += text.toString();
        });
        if (inserted.size() > 64) {
            inserted.truncate(64);
        }
        if (m_completion != nullptr) {
            m_completion->handleEdit(cursor, doc.revision, inserted);
        }
        if (m_hover != nullptr) {
            m_hover->handleEdit(cursor, doc.revision, inserted);
        }
        if (m_assist != nullptr) {
            m_assist->handleEdit(cursor, doc.revision, inserted);
        }
    }
    doc.textDirty = true;
    doc.cursor = cursor;
    doc.selectionStart = view->selectionStart();
    doc.selectionEnd = view->selectionEnd();
    doc.pendingEdits.append(changesToEditArg(changes));
    const bool becameDirty = !doc.dirty;
    doc.dirty = true;
    doc.needsSave = true;
    if (!doc.saveBlocked) {
        doc.saveError.clear();
    }
    // 逐键不再重复发无变化的文档列表/活动文档属性通知（QML 绑定面不变）；
    // dirty 状态切换与异步版本更新仍照常通知。
    if (becameDirty) {
        emit openDocumentsChanged();
    }
    if (idx == m_activeIndex) {
        if (becameDirty) {
            emit activeDocumentChanged();
        }
        updateCursorText();
    }
    m_autoSaveTimer.start();
}

void QuickIdeaController::autoSaveTick() {
    if (m_shuttingDown || !m_client->ready()) {
        return;
    }
    const int count = static_cast<int>(m_docs.size());
    for (int i = 0; i < count && i < m_docs.size(); ++i) {
        const DocSession &doc = m_docs.at(i);
        if (doc.needsSave || !doc.pendingEdits.isEmpty()) {
            pumpEdits(i);
        }
    }
}

void QuickIdeaController::flushDocument(int index, std::function<void(bool)> callback) {
    if (index < 0 || index >= m_docs.size()) {
        if (callback) {
            callback(false);
        }
        return;
    }
    DocSession &doc = m_docs[index];
    if (callback) {
        doc.saveWaiters.append(std::move(callback));
    }
    if (doc.saveBlocked) {
        finishDocWaiters(index, false);
        return;
    }
    if (doc.pendingEdits.isEmpty() && !doc.editInFlight && !doc.saving && !doc.needsSave) {
        finishDocWaiters(index, true);
        return;
    }
    doc.pendingSave = true;
    doc.needsSave = true;
    pumpEdits(index);
}

void QuickIdeaController::finishDocWaiters(int index, bool ok) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    if (!ok) {
        failSyncWaiters();
    }
    const auto waiters = std::exchange(m_docs[index].saveWaiters, {});
    for (const auto &callback : waiters) {
        if (callback) {
            callback(ok);
        }
    }
}

void QuickIdeaController::finalizeClosedDoc(int index) {
    if (index < 0 || index >= m_docs.size()) {
        return;
    }
    const DocSession closing = m_docs.at(index);
    const QString key = closing.key;
    if (const auto it = m_docShared.find(key); it != m_docShared.end()) {
        if (it.value() != nullptr) {
            it.value()->deleteLater();
        }
        m_docShared.erase(it);
    }
    for (auto it = m_viewDoc.begin(); it != m_viewDoc.end();) {
        if (it.value() == key) {
            it = m_viewDoc.erase(it);
        } else {
            ++it;
        }
    }
    if (closing.docId >= 0 && m_client != nullptr && m_client->ready() && !m_shuttingDown) {
        m_client->invoke(QStringLiteral("doc_close"),
                         QJsonObject{{QStringLiteral("doc"), closing.docId}},
                         [](const RpcResult &) {});
    }
    m_docs.remove(index);
    if (m_activeIndex == index) {
        m_activeIndex = -1;
    } else if (m_activeIndex > index) {
        --m_activeIndex;
    }
    emit openDocumentsChanged();
}

void QuickIdeaController::removeDocFromLayout(int index) {
    if (index < 0 || index >= m_docs.size() || m_layout == nullptr) {
        return;
    }
    const QString key = m_docs.at(index).key;
    if (!key.isEmpty()) {
        m_layout->removeDoc(key);
    }
}

void QuickIdeaController::closeTabInPane(const QString &paneId, const QString &docId) {
    if (paneId.isEmpty() || docId.isEmpty() || m_layout == nullptr) {
        return;
    }
    const int idx = docIndexByKey(docId);
    if (idx < 0) {
        m_layout->closeTab(paneId, docId);
        return;
    }
    const QString key = m_docs.at(idx).key;
    flushDocument(idx, [this, paneId, key](bool ok) {
        if (!ok) {
            reportError(QStringLiteral("关闭前保存失败，已保留标签页"));
            return;
        }
        if (m_layout == nullptr) {
            return;
        }
        m_layout->closeTab(paneId, key);
        if (!m_layout->containsDoc(key)) {
            const int idx2 = docIndexByKey(key);
            if (idx2 >= 0) {
                finalizeClosedDoc(idx2);
            }
        }
        syncLayoutBindings();
    });
}

void QuickIdeaController::closeActiveTab() {
    if (m_layout == nullptr) {
        return;
    }
    const QString paneId = m_layout->activePaneId();
    const QString docId = m_layout->paneActiveDoc(paneId);
    if (!docId.isEmpty()) {
        closeTabInPane(paneId, docId);
    }
}

void QuickIdeaController::closeOtherTabs(const QString &paneId, const QString &keepDocId) {
    if (m_layout == nullptr) {
        return;
    }
    const QVariantList panes = m_layout->panes();
    for (const QVariant &paneValue : panes) {
        const QVariantMap pane = paneValue.toMap();
        if (pane.value(QStringLiteral("paneId")).toString() != paneId) {
            continue;
        }
        const QStringList tabs = pane.value(QStringLiteral("tabs")).toStringList();
        for (const QString &tab : tabs) {
            if (tab != keepDocId) {
                closeTabInPane(paneId, tab);
            }
        }
    }
}

void QuickIdeaController::closeTabsToRight(const QString &paneId, const QString &docId) {
    if (m_layout == nullptr) {
        return;
    }
    const QVariantList panes = m_layout->panes();
    for (const QVariant &paneValue : panes) {
        const QVariantMap pane = paneValue.toMap();
        if (pane.value(QStringLiteral("paneId")).toString() != paneId) {
            continue;
        }
        const QStringList tabs = pane.value(QStringLiteral("tabs")).toStringList();
        const int at = static_cast<int>(tabs.indexOf(docId));
        if (at < 0) {
            return;
        }
        for (int i = static_cast<int>(tabs.size()) - 1; i > at; --i) {
            closeTabInPane(paneId, tabs.at(i));
        }
    }
}

void QuickIdeaController::closeAllTabsInPane(const QString &paneId) {
    if (m_layout == nullptr) {
        return;
    }
    const QVariantList panes = m_layout->panes();
    for (const QVariant &paneValue : panes) {
        const QVariantMap pane = paneValue.toMap();
        if (pane.value(QStringLiteral("paneId")).toString() != paneId) {
            continue;
        }
        const QStringList tabs = pane.value(QStringLiteral("tabs")).toStringList();
        for (const QString &tab : tabs) {
            closeTabInPane(paneId, tab);
        }
    }
}

void QuickIdeaController::splitActivePane(const QString &zone) {
    if (m_layout == nullptr) {
        return;
    }
    const QString paneId = m_layout->activePaneId();
    const QString docId = m_layout->paneActiveDoc(paneId);
    if (!paneId.isEmpty() && !docId.isEmpty()) {
        m_layout->duplicateOnEdge(docId, paneId, zone);
    }
}

void QuickIdeaController::finishFlushAll(bool ok) {
    m_flushAllPending = false;
    const auto waiters = std::exchange(m_flushAllWaiters, {});
    const QPointer<QuickIdeaController> self(this);
    for (const auto &waiter : waiters) {
        if (waiter) {
            waiter(ok);
        }
        if (self.isNull()) {
            return;
        }
    }
    emit flushed(ok);
}

void QuickIdeaController::runAfterFlush(std::function<void(bool)> action) {
    if (action) {
        m_flushAllWaiters.append(std::move(action));
    }
    if (m_flushAllPending) {
        return;
    }
    if (m_docs.isEmpty()) {
        finishFlushAll(true);
        return;
    }
    flushAll();
}

void QuickIdeaController::flushAll() {
    if (m_flushAllPending) {
        return;
    }
    const int count = static_cast<int>(m_docs.size());
    if (count == 0) {
        finishFlushAll(true);
        return;
    }
    m_flushAllPending = true;
    m_flushAllRemaining = count;
    m_flushAllOk = true;
    const quint64 token = ++m_flushAllToken;
    for (int i = 0; i < count; ++i) {
        flushDocument(i, [this, token](bool ok) {
            if (token != m_flushAllToken) {
                return;
            }
            m_flushAllOk = m_flushAllOk && ok;
            --m_flushAllRemaining;
            if (m_flushAllRemaining <= 0) {
                finishFlushAll(m_flushAllOk);
            }
        });
    }
}

void QuickIdeaController::retrySave() {
    setSaveError({});
    for (int i = 0; i < m_docs.size(); ++i) {
        if (!m_docs.at(i).saveError.isEmpty() || m_docs.at(i).needsSave ||
            m_docs.at(i).saveBlocked) {
            clearDocSaveFailure(m_docs[i]);
            m_docs[i].pendingSave = true;
            m_docs[i].needsSave = true;
            pumpEdits(i);
        }
    }
}

QVariantMap QuickIdeaController::sheetParams() const {
    QVariantMap params;
    // 项目异步打开期间/打开失败时保留种子根，避免初始化瞬间把描述符 root 清空。
    const QString root =
        m_projectRoot.isEmpty() ? canonicalOrAbsolute(m_initialRoot) : m_projectRoot;
    params.insert(QStringLiteral("root"), root);
    params.insert(QStringLiteral("repoRoot"), m_repoRoot);
    params.insert(QStringLiteral("worktreeName"), m_git != nullptr && !m_git->branchHead().isEmpty()
                                                      ? m_git->branchHead()
                                                      : m_worktreeName);
    params.insert(QStringLiteral("editorLayout"),
                  m_layout != nullptr ? m_layout->serialize() : QVariantMap{});
    QVariantMap ui;
    ui.insert(QStringLiteral("explorerWidth"), m_explorerWidth);
    ui.insert(QStringLiteral("explorerCollapsed"), m_explorerCollapsed);
    ui.insert(QStringLiteral("panelMode"), m_panelMode);
    ui.insert(QStringLiteral("panelWidth"), m_panelWidth);
    params.insert(QStringLiteral("ui"), ui);
    return params;
}

void QuickIdeaController::refreshWorktrees() {
    if (!m_client->ready() || !m_projectOpen || m_vcs == nullptr) {
        return;
    }
    const QString repo = m_repoRoot.isEmpty() ? m_projectRoot : m_repoRoot;
    m_worktreesLoading = true;
    emit worktreesChanged();
    const quint64 generation = m_openGeneration;
    m_vcs->worktrees(repo, [this, generation](const RpcResult &result) {
        if (generation != m_openGeneration) {
            return;
        }
        m_worktreesLoading = false;
        if (!result.ok) {
            emit worktreesChanged();
            return;
        }
        QVariantList entries;
        QString mainRoot;
        for (const auto &value : result.result.toArray()) {
            const QJsonObject object = value.toObject();
            const QString path =
                canonicalOrAbsolute(object.value(QStringLiteral("path")).toString());
            const QString branch = object.value(QStringLiteral("branch")).toString();
            const bool isMain = object.value(QStringLiteral("main")).toBool();
            if (isMain && !path.isEmpty()) {
                mainRoot = path;
            }
            QVariantMap map;
            map.insert(QStringLiteral("path"), path);
            map.insert(QStringLiteral("dir"), QFileInfo(path).fileName());
            map.insert(QStringLiteral("branch"),
                       branch.isEmpty() ? QStringLiteral("detached") : branch);
            map.insert(QStringLiteral("head"), object.value(QStringLiteral("head")).toString());
            map.insert(QStringLiteral("main"), isMain);
            map.insert(QStringLiteral("locked"), object.value(QStringLiteral("locked")).toBool());
            map.insert(QStringLiteral("prunable"),
                       object.value(QStringLiteral("prunable")).toBool());
            map.insert(QStringLiteral("current"),
                       !path.isEmpty() && path == canonicalOrAbsolute(m_projectRoot));
            entries.append(map);
            if (path == canonicalOrAbsolute(m_projectRoot) && !branch.isEmpty()) {
                m_worktreeName = branch;
            }
        }
        if (!mainRoot.isEmpty()) {
            m_repoRoot = mainRoot;
        }
        m_worktrees = entries;
        updateTitleHint();
        emit worktreesChanged();
        emit projectChanged();
    });
}

void QuickIdeaController::switchWorktree(const QString &path) {
    if (path.isEmpty() || m_layout == nullptr) {
        return;
    }
    const QString target = canonicalOrAbsolute(path);
    if (target == m_projectRoot) {
        return;
    }
    if (!m_client->ready()) {
        reportError(QStringLiteral("后端尚未就绪，无法切换 worktree"));
        return;
    }
    runAfterFlush([this, target](bool ok) {
        if (!ok) {
            reportError(QStringLiteral("切换 worktree 前保存失败，已取消切换"));
            return;
        }
        switchWorktreeNow(target);
    });
}

void QuickIdeaController::switchWorktreeNow(const QString &path) {
    if (!m_client->ready()) {
        reportError(QStringLiteral("后端尚未就绪，无法切换 worktree"));
        return;
    }
    // worktree 根通常位于主项目之外的路径；复用项目信任流程，确保切换后
    // 语言服务器按新根被信任并启用（上游 trust 按规范化根精确匹配）。
    beginOpenProject(path, QString());
}

void QuickIdeaController::openWorktreeInNewSheet(const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    const QString target = canonicalOrAbsolute(path);
    QString branch;
    for (const QVariant &value : std::as_const(m_worktrees)) {
        const QVariantMap map = value.toMap();
        if (canonicalOrAbsolute(map.value(QStringLiteral("path")).toString()) == target) {
            branch = map.value(QStringLiteral("branch")).toString();
            break;
        }
    }
    if (branch.isEmpty()) {
        branch = QStringLiteral("main");
    }
    emit openWorktreeSheetRequested(target, branch);
}

void QuickIdeaController::searchProject() {
    clearSearchScopeInternal();
    setPanelMode(QStringLiteral("search"));
}

void QuickIdeaController::searchInFile(const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    m_searchScopeKind = QStringLiteral("files");
    m_searchScopePath.clear();
    m_searchScopePaths = QVariantList{canonicalOrAbsolute(path)};
    m_searchScopeLabel = QFileInfo(path).fileName();
    setPanelMode(QStringLiteral("search"));
    emit searchScopeChanged();
}

void QuickIdeaController::searchInDirectory(const QString &path) {
    if (path.isEmpty()) {
        return;
    }
    const QString target = canonicalOrAbsolute(path);
    m_searchScopeKind = QStringLiteral("directory");
    m_searchScopePath = target;
    m_searchScopePaths.clear();
    QString label = target;
    const QString root = canonicalOrAbsolute(m_projectRoot);
    if (!root.isEmpty() && target.startsWith(root + QLatin1Char('/'))) {
        label = target.mid(root.size() + 1);
    } else {
        label = QFileInfo(target).fileName();
    }
    m_searchScopeLabel = label;
    setPanelMode(QStringLiteral("search"));
    emit searchScopeChanged();
}

void QuickIdeaController::searchInFiles(const QStringList &paths) {
    if (paths.isEmpty()) {
        return;
    }
    m_searchScopeKind = QStringLiteral("files");
    m_searchScopePath.clear();
    QVariantList canonicalPaths;
    for (const QString &path : paths) {
        if (!path.isEmpty()) {
            canonicalPaths.append(canonicalOrAbsolute(path));
        }
    }
    m_searchScopePaths = canonicalPaths;
    m_searchScopeLabel = paths.size() == 1 ? QFileInfo(paths.first()).fileName()
                                           : QStringLiteral("%1 个文件").arg(paths.size());
    setPanelMode(QStringLiteral("search"));
    emit searchScopeChanged();
}

void QuickIdeaController::clearSearchScope() { clearSearchScopeInternal(); }

void QuickIdeaController::clearSearchScopeInternal() {
    m_searchScopeKind = QStringLiteral("project");
    m_searchScopePath.clear();
    m_searchScopePaths.clear();
    m_searchScopeLabel = QFileInfo(m_projectRoot).fileName();
    emit searchScopeChanged();
}

void QuickIdeaController::replaceAllInSearchResults(const QString &replacement) {
    replaceAllInProject(replacement);
}

void QuickIdeaController::clearFindState() {
    m_findVisible = false;
    m_findPaneId.clear();
    m_findReplaceMode = false;
    m_findQuery.clear();
    m_findReplacement.clear();
    m_findCaseSensitive = false;
    m_findRegex = false;
    m_findWholeWord = false;
    m_findMatchCount = 0;
    m_findCurrentMatch = -1;
    emit findChanged();
}

void QuickIdeaController::syncFindState() {
    const int count = m_editor != nullptr ? m_editor->searchMatchCount() : 0;
    const int current = m_editor != nullptr ? m_editor->currentMatchIndex() : -1;
    if (m_findMatchCount == count && m_findCurrentMatch == current) {
        return;
    }
    m_findMatchCount = count;
    m_findCurrentMatch = current;
    emit findChanged();
}

void QuickIdeaController::runFind(bool forward) {
    if (m_editor == nullptr) {
        return;
    }
    if (m_findQuery.isEmpty()) {
        m_editor->clearSearch();
        syncFindState();
        return;
    }
    QString pattern = m_findQuery;
    bool regex = m_findRegex;
    if (m_findWholeWord) {
        const QString escaped = regex ? pattern : QRegularExpression::escape(pattern);
        pattern = QStringLiteral("\\b(?:%1)\\b").arg(escaped);
        regex = true;
    }
    const int from = forward ? m_editor->selectionEnd() : m_editor->selectionStart();
    const int found = m_editor->find(pattern, m_findCaseSensitive, regex, from, forward, true);
    if (found < 0 && !m_findQuery.isEmpty()) {
        m_editor->find(pattern, m_findCaseSensitive, regex,
                       forward ? 0 : static_cast<int>(m_editor->text().size()), forward, true);
    }
    syncFindState();
}

void QuickIdeaController::openFind(bool replace) {
    if (m_editor == nullptr || m_activeIndex < 0) {
        return;
    }
    m_findVisible = true;
    m_findPaneId = m_layout->activePaneId();
    m_findReplaceMode = replace;
    ++m_findFocusToken;
    if (m_findQuery.isEmpty()) {
        const int start = m_editor->selectionStart();
        const int end = m_editor->selectionEnd();
        if (end > start && end - start <= 200) {
            const QString selected = m_editor->text().mid(start, end - start);
            if (!selected.contains(QLatin1Char('\n'))) {
                m_findQuery = selected;
            }
        }
    }
    emit findChanged();
    if (!m_findQuery.isEmpty()) {
        runFind(true);
    } else {
        syncFindState();
    }
}

void QuickIdeaController::closeFind() {
    if (!m_findVisible && m_findMatchCount == 0) {
        return;
    }
    m_findVisible = false;
    m_findPaneId.clear();
    m_findReplaceMode = false;
    if (m_editor != nullptr) {
        m_editor->clearSearch();
    }
    m_findMatchCount = 0;
    m_findCurrentMatch = -1;
    emit findChanged();
}

void QuickIdeaController::setFindQuery(const QString &text) {
    if (m_findQuery == text) {
        return;
    }
    m_findQuery = text;
    emit findChanged();
    runFind(true);
}

void QuickIdeaController::setFindReplacement(const QString &text) {
    if (m_findReplacement == text) {
        return;
    }
    m_findReplacement = text;
    emit findChanged();
}

void QuickIdeaController::setFindCaseSensitive(bool enabled) {
    if (m_findCaseSensitive == enabled) {
        return;
    }
    m_findCaseSensitive = enabled;
    emit findChanged();
    runFind(true);
}

void QuickIdeaController::setFindRegex(bool enabled) {
    if (m_findRegex == enabled) {
        return;
    }
    m_findRegex = enabled;
    emit findChanged();
    runFind(true);
}

void QuickIdeaController::setFindWholeWord(bool enabled) {
    if (m_findWholeWord == enabled) {
        return;
    }
    m_findWholeWord = enabled;
    emit findChanged();
    runFind(true);
}

void QuickIdeaController::findNext() {
    if (m_editor == nullptr) {
        return;
    }
    if (m_findQuery.isEmpty()) {
        return;
    }
    m_editor->findNext();
    syncFindState();
}

void QuickIdeaController::findPrevious() {
    if (m_editor == nullptr) {
        return;
    }
    if (m_findQuery.isEmpty()) {
        return;
    }
    m_editor->findPrevious();
    syncFindState();
}

void QuickIdeaController::replaceCurrent() {
    if (m_editor == nullptr) {
        return;
    }
    m_editor->replaceCurrent(m_findReplacement);
    syncFindState();
}

void QuickIdeaController::replaceAllInFind() {
    if (m_editor == nullptr) {
        return;
    }
    m_editor->replaceAll(m_findReplacement);
    syncFindState();
}

void QuickIdeaController::persistRecentProjects() {
    const QString dir = QDir(steer::host::stateRoot()).filePath(QStringLiteral("quickidea"));
    QDir().mkpath(dir);
    QJsonArray projects;
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    for (const QString &root : std::as_const(m_recentPaths)) {
        projects.append(QJsonObject{{QStringLiteral("root"), root},
                                    {QStringLiteral("worktreeName"), QStringLiteral("main")},
                                    {QStringLiteral("lastOpenedAt"), now}});
    }
    QJsonObject root;
    root.insert(QStringLiteral("projects"), projects);
    QSaveFile file(QDir(dir).filePath(QStringLiteral("recent.json")));
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        return;
    }
    file.write(QJsonDocument(root).toJson(QJsonDocument::Compact));
    file.commit();
}

void QuickIdeaController::loadLayoutForRestore(const QVariantMap &seed) {
    const QVariantMap layoutMap = seed.value(QStringLiteral("editorLayout")).toMap();
    if (layoutMap.isEmpty()) {
        return;
    }
    if (!m_layout->restore(layoutMap)) {
        return;
    }
    m_restoreTabs.clear();
    const QVariantList panes = m_layout->panes();
    for (const QVariant &paneValue : panes) {
        const QVariantMap pane = paneValue.toMap();
        const QStringList tabs = pane.value(QStringLiteral("tabs")).toStringList();
        for (const QString &tab : tabs) {
            if (!QFileInfo::exists(tab)) {
                m_layout->removeDoc(tab);
                continue;
            }
            if (!m_restoreTabs.contains(tab)) {
                m_restoreTabs.append(tab);
            }
        }
    }
}

void QuickIdeaController::openRestoredDocs() {
    if (m_restoreTabs.isEmpty()) {
        syncLayoutBindings();
        return;
    }
    m_restorePendingCount = static_cast<int>(m_restoreTabs.size());
    const quint64 generation = m_openGeneration;
    const QStringList tabs = m_restoreTabs;
    m_restoreTabs.clear();
    for (const QString &key : tabs) {
        if (docIndexByKey(key) >= 0) {
            --m_restorePendingCount;
            if (m_restorePendingCount <= 0) {
                syncLayoutBindings();
            }
            continue;
        }
        m_client->invoke(
            QStringLiteral("doc_open"), QJsonObject{{QStringLiteral("path"), key}},
            [this, key, generation](const RpcResult &result) {
                if (generation != m_openGeneration) {
                    return;
                }
                if (result.ok) {
                    const QJsonObject doc = result.result.toObject();
                    DocSession session;
                    const QString reported = doc.value(QStringLiteral("path")).toString();
                    session.path = canonicalOrAbsolute(reported.isEmpty() ? key : reported);
                    session.key = key;
                    session.name = QFileInfo(session.path).fileName();
                    session.language = doc.value(QStringLiteral("language")).toString();
                    session.text = doc.value(QStringLiteral("text")).toString();
                    session.docId = doc.value(QStringLiteral("id")).toInt();
                    session.version = doc.value(QStringLiteral("version")).toInt();
                    session.dirty = doc.value(QStringLiteral("dirty")).toBool();
                    session.readOnly = doc.value(QStringLiteral("readOnly")).toBool();
                    if (docIndexByKey(key) < 0) {
                        m_docs.append(std::move(session));
                    }
                } else {
                    m_layout->removeDoc(key);
                }
                emit openDocumentsChanged();
                --m_restorePendingCount;
                if (m_restorePendingCount <= 0) {
                    syncLayoutBindings();
                    maybeJumpToPending();
                }
            });
    }
}

void QuickIdeaController::finishOpenProjectInternal(const QString &path,
                                                    const QString &requestedFile) {
    finishOpenProject(path, requestedFile);
}

void QuickIdeaController::updateTitleHint() {
    const QString base = QFileInfo(m_projectRoot).fileName();
    if (base.isEmpty()) {
        return;
    }
    QString branch;
    if (m_git != nullptr && !m_git->branchHead().isEmpty()) {
        branch = m_git->branchHead();
    } else if (!m_worktreeName.isEmpty()) {
        branch = m_worktreeName;
    }
    const QString next = branch.isEmpty() ? base : base + QStringLiteral(" · ") + branch;
    if (m_titleHint == next) {
        return;
    }
    m_titleHint = next;
    emit titleHintChanged();
}

void QuickIdeaController::applyAllViewSettings() {
    const QString theme = m_themeName;
    for (quickmirror::view::EditorView *view : std::as_const(m_connectedViews)) {
        if (view == nullptr) {
            continue;
        }
        view->setSyntaxHighlightingEnabled(false);
        view->setFontSize(m_editorFontSize);
        view->setLineHeight(m_editorLineHeight);
        view->setGutterVisible(m_gutterVisible);
        if (view->theme() != theme &&
            (theme == QLatin1String("light") || theme == QLatin1String("dark"))) {
            view->setTheme(theme);
        }
    }
}

void QuickIdeaController::refreshAllEditorContext() { applyActiveDocument(); }

void QuickIdeaController::handleActiveViewChanged() {
    emit activeEditorChanged();
    applyActiveDocument();
}

bool QuickIdeaController::handleEditorKeyForView(quickmirror::view::EditorView *view,
                                                 QKeyEvent *event) {
    if (view == nullptr) {
        return false;
    }
    const QString paneId = m_viewPane.value(view);
    if (!paneId.isEmpty() && m_layout != nullptr && m_layout->activePaneId() != paneId) {
        m_layout->activatePane(paneId);
    }
    return handleEditorKey(event);
}

void QuickIdeaController::setSaveError(const QString &text) {
    if (m_saveErrorText == text) {
        return;
    }
    m_saveErrorText = text;
    emit saveErrorChanged();
}

QVariantMap QuickIdeaController::documentInfo(const QString &path) const {
    QVariantMap out;
    const QString key = keyForPath(path);
    const int idx = docIndexByKey(key);
    if (idx < 0) {
        out.insert(QStringLiteral("key"), key);
        out.insert(QStringLiteral("path"), path);
        out.insert(QStringLiteral("name"), QFileInfo(path).fileName());
        out.insert(QStringLiteral("language"), QStringLiteral("plaintext"));
        return out;
    }
    const DocSession &doc = m_docs.at(idx);
    out.insert(QStringLiteral("key"), doc.key);
    out.insert(QStringLiteral("path"), doc.path);
    out.insert(QStringLiteral("name"), doc.name);
    out.insert(QStringLiteral("language"), doc.language);
    out.insert(QStringLiteral("readOnly"), doc.readOnly);
    return out;
}

QString QuickIdeaController::iconTypeFor(const QString &name, bool isDir) const {
    if (isDir) {
        const QString lowerDir = name.toLower();
        if (lowerDir == QLatin1String("src") || lowerDir == QLatin1String("include") ||
            lowerDir == QLatin1String("lib")) {
            return QStringLiteral("folder-src");
        }
        if (lowerDir == QLatin1String("docs") || lowerDir == QLatin1String("doc")) {
            return QStringLiteral("folder-docs");
        }
        if (lowerDir == QLatin1String("test") || lowerDir == QLatin1String("tests")) {
            return QStringLiteral("folder-test");
        }
        if (lowerDir == QLatin1String("config") || lowerDir == QLatin1String("cmake")) {
            return QStringLiteral("folder-config");
        }
        if (lowerDir.startsWith(QLatin1Char('.'))) {
            return lowerDir == QLatin1String(".git") ? QStringLiteral("folder-git")
                                                     : QStringLiteral("folder-config");
        }
        if (lowerDir == QLatin1String("plugins") || lowerDir == QLatin1String("subapps") ||
            lowerDir == QLatin1String("framework")) {
            return QStringLiteral("folder-plugins");
        }
        if (lowerDir == QLatin1String("script") || lowerDir == QLatin1String("scripts") ||
            lowerDir == QLatin1String("tools")) {
            return QStringLiteral("folder-scripts");
        }
        if (lowerDir == QLatin1String("node_modules") || lowerDir == QLatin1String("third_party") ||
            lowerDir == QLatin1String("libs")) {
            return QStringLiteral("folder-deps");
        }
        if (lowerDir == QLatin1String("build") || lowerDir == QLatin1String("dist")) {
            return QStringLiteral("folder-dist");
        }
        return QStringLiteral("folder");
    }
    const QString lower = name.toLower();
    const QString suffix = QFileInfo(name).suffix().toLower();
    if (lower == QLatin1String(".gitignore") || lower == QLatin1String(".gitattributes") ||
        lower == QLatin1String(".gitmodules")) {
        return QStringLiteral("git");
    }
    if (lower == QLatin1String("cmakelists.txt") || lower == QLatin1String("makefile")) {
        return QStringLiteral("cmake");
    }
    if (lower == QLatin1String("package-lock.json") || lower == QLatin1String("bun.lock") ||
        lower == QLatin1String("yarn.lock") || lower == QLatin1String("pnpm-lock.yaml")) {
        return QStringLiteral("lock");
    }
    if (lower == QLatin1String("package.json")) {
        return QStringLiteral("npm");
    }
    if (lower == QLatin1String("dockerfile")) {
        return QStringLiteral("config");
    }
    if (lower == QLatin1String("readme.md") || lower == QLatin1String("readme")) {
        return QStringLiteral("md");
    }
    if (lower == QLatin1String(".editorconfig") || lower == QLatin1String(".env") ||
        lower == QLatin1String("tsconfig.json")) {
        return QStringLiteral("config");
    }
    static const QHash<QString, QString> map = {
        {QStringLiteral("cpp"), QStringLiteral("cpp")},
        {QStringLiteral("cc"), QStringLiteral("cpp")},
        {QStringLiteral("cxx"), QStringLiteral("cpp")},
        {QStringLiteral("c++"), QStringLiteral("cpp")},
        {QStringLiteral("hpp"), QStringLiteral("h")},
        {QStringLiteral("hh"), QStringLiteral("h")},
        {QStringLiteral("hxx"), QStringLiteral("h")},
        {QStringLiteral("h"), QStringLiteral("h")},
        {QStringLiteral("ts"), QStringLiteral("ts")},
        {QStringLiteral("mts"), QStringLiteral("ts")},
        {QStringLiteral("cts"), QStringLiteral("ts")},
        {QStringLiteral("tsx"), QStringLiteral("ts")},
        {QStringLiteral("js"), QStringLiteral("js")},
        {QStringLiteral("mjs"), QStringLiteral("js")},
        {QStringLiteral("cjs"), QStringLiteral("js")},
        {QStringLiteral("jsx"), QStringLiteral("js")},
        {QStringLiteral("json"), QStringLiteral("json")},
        {QStringLiteral("jsonc"), QStringLiteral("json")},
        {QStringLiteral("qml"), QStringLiteral("qml")},
        {QStringLiteral("qmltypes"), QStringLiteral("qml")},
        {QStringLiteral("qrc"), QStringLiteral("qml")},
        {QStringLiteral("pro"), QStringLiteral("qml")},
        {QStringLiteral("pri"), QStringLiteral("qml")},
        {QStringLiteral("md"), QStringLiteral("md")},
        {QStringLiteral("mdx"), QStringLiteral("md")},
        {QStringLiteral("markdown"), QStringLiteral("md")},
        {QStringLiteral("yaml"), QStringLiteral("yaml")},
        {QStringLiteral("yml"), QStringLiteral("yaml")},
        {QStringLiteral("sh"), QStringLiteral("shell")},
        {QStringLiteral("bash"), QStringLiteral("shell")},
        {QStringLiteral("zsh"), QStringLiteral("shell")},
        {QStringLiteral("fish"), QStringLiteral("shell")},
        {QStringLiteral("py"), QStringLiteral("python")},
        {QStringLiteral("rs"), QStringLiteral("rust")},
        {QStringLiteral("go"), QStringLiteral("go")},
        {QStringLiteral("png"), QStringLiteral("image")},
        {QStringLiteral("jpg"), QStringLiteral("image")},
        {QStringLiteral("jpeg"), QStringLiteral("image")},
        {QStringLiteral("gif"), QStringLiteral("image")},
        {QStringLiteral("webp"), QStringLiteral("image")},
        {QStringLiteral("svg"), QStringLiteral("image")},
        {QStringLiteral("ico"), QStringLiteral("image")},
        {QStringLiteral("toml"), QStringLiteral("config")},
        {QStringLiteral("ini"), QStringLiteral("config")},
        {QStringLiteral("cfg"), QStringLiteral("config")},
        {QStringLiteral("conf"), QStringLiteral("config")},
        {QStringLiteral("cmake"), QStringLiteral("cmake")},
        {QStringLiteral("txt"), QStringLiteral("text")},
        {QStringLiteral("log"), QStringLiteral("text")},
    };
    return map.value(suffix, QStringLiteral("file"));
}

void QuickIdeaController::rebuildGitStatusCache() {
    m_gitFileStatus.clear();
    m_gitDirStatus.clear();
    const auto rank = [](const QString &kind) {
        if (kind == QLatin1String("conflicted") || kind == QLatin1String("unmerged")) return 7;
        if (kind == QLatin1String("modified")) return 6;
        if (kind == QLatin1String("renamed")) return 5;
        if (kind == QLatin1String("added") || kind == QLatin1String("copied")) return 4;
        if (kind == QLatin1String("deleted")) return 3;
        if (kind == QLatin1String("untracked")) return 2;
        if (kind == QLatin1String("ignored")) return 1;
        return 0;
    };
    const auto addDir = [this, &rank](const QString &base, const QString &kind) {
        QString dir = base;
        while (true) {
            const qsizetype slash = dir.lastIndexOf(QLatin1Char('/'));
            if (slash <= 0) {
                break;
            }
            dir = dir.left(slash);
            auto it = m_gitDirStatus.find(dir);
            if (it == m_gitDirStatus.end() || rank(kind) > rank(it.value())) {
                m_gitDirStatus.insert(dir, kind);
            }
        }
    };
    if (m_git != nullptr) {
        const int count = m_git->changes()->count();
        for (int i = 0; i < count; ++i) {
            const GitChangesModel::Item *item = m_git->changes()->itemAt(i);
            if (item == nullptr || item->path.isEmpty()) {
                continue;
            }
            QString kind = !item->unstaged.isEmpty() ? item->unstaged : item->staged;
            if (kind == QLatin1String("unmerged")) {
                kind = QStringLiteral("conflicted");
            } else if (kind == QLatin1String("copied")) {
                kind = QStringLiteral("added");
            }
            if (kind.isEmpty()) {
                continue;
            }
            const QString canonical = canonicalOrAbsolute(item->path);
            m_gitFileStatus.insert(item->path, kind);
            m_gitFileStatus.insert(canonical, kind);
            addDir(item->path, kind);
            if (canonical != item->path) {
                addDir(canonical, kind);
            }
        }
    }
    ++m_gitStatusRevision;
    emit gitStatusChanged();
}

QString QuickIdeaController::gitStatusFor(const QString &path) const {
    if (path.isEmpty()) {
        return {};
    }
    const auto fileIt = m_gitFileStatus.constFind(path);
    if (fileIt != m_gitFileStatus.constEnd()) {
        return fileIt.value();
    }
    const auto dirIt = m_gitDirStatus.constFind(path);
    return dirIt != m_gitDirStatus.constEnd() ? dirIt.value() : QString();
}

QString QuickIdeaController::relativePathFor(const QString &path) const {
    if (m_projectRoot.isEmpty()) {
        return path;
    }
    const QString normalized = canonicalOrAbsolute(path);
    const QString root = canonicalOrAbsolute(m_projectRoot);
    if (normalized == root) {
        return QFileInfo(path).fileName();
    }
    if (normalized.startsWith(root + QLatin1Char('/'))) {
        return normalized.mid(root.size() + 1);
    }
    return path;
}

void QuickIdeaController::revealInFileManager(const QString &path) const {
    const QString target = QFileInfo(path).isDir() ? path : QFileInfo(path).absolutePath();
    QDesktopServices::openUrl(QUrl::fromLocalFile(target));
}

bool QuickIdeaController::fileTreeExpanded(int row) const {
    if (m_fileTree == nullptr || row < 0) {
        return false;
    }
    const QModelIndex modelIndex = m_fileTree->index(row, 0);
    return m_fileTree->data(modelIndex, static_cast<int>(FileTreeModel::Role::ExpandedRole))
        .toBool();
}

}  // namespace quickidea
