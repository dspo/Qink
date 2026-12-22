#include "insight_controller.h"

#include <QColor>
#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QSet>
#include <algorithm>

#include "boundary/qt_ownership.h"
#include "diagnostics_model.h"
#include "ide_window_session.h"
#include "lsp_client.h"

namespace quickidea {

namespace {

[[nodiscard]] QColor severityColor(const QString &severity) {
    if (severity == QLatin1String("warning")) {
        return QColor(217, 119, 6);
    }
    if (severity == QLatin1String("info")) {
        return QColor(37, 99, 235);
    }
    if (severity == QLatin1String("hint")) {
        return QColor(107, 114, 128);
    }
    return QColor(220, 38, 38);
}

[[nodiscard]] int severityRank(const QString &severity) {
    if (severity == QLatin1String("error")) {
        return 0;
    }
    if (severity == QLatin1String("warning")) {
        return 1;
    }
    if (severity == QLatin1String("info")) {
        return 2;
    }
    return 3;
}

[[nodiscard]] quickmirror::view::GutterMarkKind gutterKindFor(const QString &severity) {
    if (severity == QLatin1String("warning")) {
        return quickmirror::view::GutterMarkKind::Warning;
    }
    if (severity == QLatin1String("info") || severity == QLatin1String("hint")) {
        return quickmirror::view::GutterMarkKind::Info;
    }
    return quickmirror::view::GutterMarkKind::Error;
}

}  // namespace

InsightController::InsightController(IdeWindowSession *client, QObject *parent)
    : QObject(parent),
      m_client(client),
      m_lsp(steer::boundary::qt::createQt<LspClient>(client, this)),
      m_diagnosticsModel(steer::boundary::qt::createQt<DiagnosticsModel>(this)) {
    connect(m_lsp, &LspClient::errorOccurred, this, &InsightController::errorOccurred);
}

void InsightController::setProjectRoot(const QString &root) {
    if (m_projectRoot == root) {
        return;
    }
    m_projectRoot = root;
    rebuildItems();
    emit diagnosticsChanged();
}

QString InsightController::relativePath(const QString &path) const {
    if (m_projectRoot.isEmpty()) {
        return path;
    }
    const QString prefix =
        m_projectRoot.endsWith(QLatin1Char('/')) ? m_projectRoot : m_projectRoot + QLatin1Char('/');
    if (path.startsWith(prefix)) {
        return path.mid(prefix.size());
    }
    return path;
}

void InsightController::setActiveDocument(const DocumentContext &context) {
    if (m_activePath == context.path && m_activeDocId == context.docId &&
        m_activeQueries == context.queries) {
        return;
    }
    m_activePath = context.path;
    m_activeDocId = context.docId;
    m_activeQueries = context.queries;
}

void InsightController::clearActiveDocument() {
    m_activePath.clear();
    m_activeDocId = -1;
    m_activeQueries.reset();
}

void InsightController::handleDiagnosticsEvent(const QJsonObject &event) {
    const QString path = event.value(QStringLiteral("path")).toString();
    if (path.isEmpty()) {
        return;
    }
    QString source = event.value(QStringLiteral("source")).toString();
    if (source.isEmpty()) {
        source = QStringLiteral("unknown");
    }
    QVector<SourceDiagnostic> items;
    const QJsonArray array = event.value(QStringLiteral("items")).toArray();
    items.reserve(array.size());
    for (const auto &value : array) {
        const QJsonObject object = value.toObject();
        const QJsonObject range = object.value(QStringLiteral("range")).toObject();
        const QJsonObject start = range.value(QStringLiteral("start")).toObject();
        const QJsonObject end = range.value(QStringLiteral("end")).toObject();
        SourceDiagnostic diagnostic;
        diagnostic.path = path;
        diagnostic.source = source;
        diagnostic.severity = object.value(QStringLiteral("severity")).toString();
        if (diagnostic.severity.isEmpty()) {
            diagnostic.severity = QStringLiteral("error");
        }
        diagnostic.message = object.value(QStringLiteral("message")).toString();
        const QJsonValue code = object.value(QStringLiteral("code"));
        diagnostic.code = code.isString() ? code.toString() : QString();
        diagnostic.line = start.value(QStringLiteral("line")).toInt();
        diagnostic.col = start.value(QStringLiteral("col")).toInt();
        diagnostic.endLine = end.value(QStringLiteral("line")).toInt();
        diagnostic.endCol = end.value(QStringLiteral("col")).toInt();
        items.append(diagnostic);
    }

    QHash<QString, QVector<SourceDiagnostic>> &perPath = m_bySource[path];
    if (items.isEmpty()) {
        perPath.remove(source);
    } else {
        perPath.insert(source, items);
    }
    if (perPath.isEmpty()) {
        m_bySource.remove(path);
    }
    rebuildItems();
    emit diagnosticsChanged();
    emit diagnosticsUpdated(path);
}

void InsightController::clearDiagnostics() {
    if (m_bySource.isEmpty()) {
        return;
    }
    m_bySource.clear();
    rebuildItems();
    emit diagnosticsChanged();
}

void InsightController::rebuildItems() {
    m_items.clear();
    m_errorCount = 0;
    m_warningCount = 0;
    m_infoCount = 0;

    QStringList paths = m_bySource.keys();
    std::sort(paths.begin(), paths.end());
    QSet<QString> seenDiagnostics;
    for (const QString &path : paths) {
        const QHash<QString, QVector<SourceDiagnostic>> &perSource = m_bySource.value(path);
        QStringList sources = perSource.keys();
        std::sort(sources.begin(), sources.end());
        for (const QString &source : sources) {
            const QVector<SourceDiagnostic> &diagnostics = perSource.value(source);
            for (const SourceDiagnostic &diagnostic : diagnostics) {
                // 跨来源（LSP/文法/静态扫描）同范围同代码诊断去重，避免问题面板重复项。
                const QString dedupKey =
                    diagnostic.path + QLatin1Char('\n') + QString::number(diagnostic.line) +
                    QLatin1Char(':') + QString::number(diagnostic.col) + QLatin1Char('-') +
                    QString::number(diagnostic.endLine) + QLatin1Char(':') +
                    QString::number(diagnostic.endCol) + QLatin1Char('\n') + diagnostic.code;
                if (seenDiagnostics.contains(dedupKey)) {
                    continue;
                }
                seenDiagnostics.insert(dedupKey);
                DiagnosticsModel::Item item;
                item.path = diagnostic.path;
                item.relPath = relativePath(diagnostic.path);
                item.severity = diagnostic.severity;
                item.message = diagnostic.message;
                item.source = diagnostic.source;
                item.code = diagnostic.code;
                item.line = diagnostic.line;
                item.col = diagnostic.col;
                item.endLine = diagnostic.endLine;
                item.endCol = diagnostic.endCol;
                m_items.append(item);
                if (item.severity == QLatin1String("error")) {
                    ++m_errorCount;
                } else if (item.severity == QLatin1String("warning")) {
                    ++m_warningCount;
                } else if (item.severity == QLatin1String("info")) {
                    ++m_infoCount;
                }
            }
        }
    }
    std::stable_sort(m_items.begin(), m_items.end(),
                     [](const DiagnosticsModel::Item &a, const DiagnosticsModel::Item &b) {
                         if (a.path != b.path) {
                             return a.path < b.path;
                         }
                         if (a.line != b.line) {
                             return a.line < b.line;
                         }
                         if (a.col != b.col) {
                             return a.col < b.col;
                         }
                         const int rankA = severityRank(a.severity);
                         const int rankB = severityRank(b.severity);
                         if (rankA != rankB) {
                             return rankA < rankB;
                         }
                         return a.message < b.message;
                     });
    m_diagnosticsModel->setItems(m_items);
}

bool InsightController::hasDiagnosticsForActivePath() const {
    return !m_activePath.isEmpty() && m_bySource.contains(m_activePath);
}

std::vector<quickmirror::view::MarkDecoration> InsightController::marksForActiveDoc() const {
    std::vector<quickmirror::view::MarkDecoration> marks;
    const auto perPath = m_bySource.constFind(m_activePath);
    if (perPath == m_bySource.cend() || m_activeQueries == nullptr ||
        !m_activeQueries->offsetForPosition) {
        return marks;
    }
    const int size = m_activeQueries->length ? m_activeQueries->length() : 0;
    for (auto sourceIt = perPath.value().cbegin(); sourceIt != perPath.value().cend(); ++sourceIt) {
        for (const SourceDiagnostic &diagnostic : sourceIt.value()) {
            const int from = m_activeQueries->offsetForPosition(diagnostic.line, diagnostic.col);
            int to = m_activeQueries->offsetForPosition(diagnostic.endLine, diagnostic.endCol);
            if (to <= from) {
                if (from >= size) {
                    continue;
                }
                to = from + 1;
            }
            quickmirror::view::MarkDecoration mark;
            mark.from = std::clamp(from, 0, size);
            mark.to = std::clamp(to, 0, size);
            if (mark.to <= mark.from) {
                continue;
            }
            mark.color = severityColor(diagnostic.severity);
            mark.style = quickmirror::view::MarkStyle::WavyUnderline;
            marks.push_back(mark);
        }
    }
    return marks;
}

std::vector<quickmirror::view::GutterDecoration> InsightController::gutterForActiveDoc() const {
    std::vector<quickmirror::view::GutterDecoration> decorations;
    const auto perPath = m_bySource.constFind(m_activePath);
    if (perPath == m_bySource.cend()) {
        return decorations;
    }
    for (auto sourceIt = perPath.value().cbegin(); sourceIt != perPath.value().cend(); ++sourceIt) {
        for (const SourceDiagnostic &diagnostic : sourceIt.value()) {
            quickmirror::view::GutterDecoration decoration;
            decoration.line = std::max(0, diagnostic.line);
            decoration.color = severityColor(diagnostic.severity);
            decoration.kind = gutterKindFor(diagnostic.severity);
            decorations.push_back(decoration);
        }
    }
    return decorations;
}

void InsightController::openDiagnostic(int row) {
    const DiagnosticsModel::Item *item = m_diagnosticsModel->itemAt(row);
    if (item == nullptr) {
        return;
    }
    const int endCol = item->endLine == item->line ? item->endCol : item->col;
    emit navigateRequested(item->path, item->line, item->col, endCol, 0);
}

}  // namespace quickidea
