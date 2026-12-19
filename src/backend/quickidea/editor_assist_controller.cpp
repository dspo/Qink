#include "editor_assist_controller.h"

#include <QJsonValue>
#include <algorithm>
#include <utility>

#include "lsp_client.h"
#include "text_positions.h"

namespace quickidea {

namespace {

[[nodiscard]] int endLineForText(const QString &text) {
    int line = 0;
    for (const QChar ch : text) {
        if (ch == QLatin1Char('\n')) {
            ++line;
        }
    }
    return line;
}

}  // namespace

EditorAssistController::EditorAssistController(LspClient *lsp, QObject *parent)
    : QObject(parent), m_lsp(lsp) {
    m_inlayTimer.setSingleShot(true);
    m_inlayTimer.setInterval(250);
    connect(&m_inlayTimer, &QTimer::timeout, this, [this]() {
        if (m_inlayHintsEnabled) {
            refreshInlayHints();
        }
    });
    m_inlineTimer.setSingleShot(true);
    m_inlineTimer.setInterval(180);
    connect(&m_inlineTimer, &QTimer::timeout, this, [this]() { requestInlineCompletion(true); });
}

QVariantList EditorAssistController::codeActions() const {
    QVariantList list;
    list.reserve(m_actions.size());
    for (const QJsonObject &action : m_actions) {
        QVariantMap map;
        map.insert(QStringLiteral("title"), action.value(QStringLiteral("title")).toString());
        map.insert(QStringLiteral("kind"), action.value(QStringLiteral("kind")).toString());
        map.insert(QStringLiteral("preferred"),
                   action.value(QStringLiteral("isPreferred")).toBool());
        const QString disabled = action.value(QStringLiteral("disabledReason")).toString();
        map.insert(QStringLiteral("disabledReason"), disabled);
        map.insert(QStringLiteral("disabled"), !disabled.isEmpty());
        list.append(map);
    }
    return list;
}

void EditorAssistController::setStatus(const QString &status) {
    if (m_statusText == status) {
        return;
    }
    m_statusText = status;
    emit statusTextChanged();
}

void EditorAssistController::setContext(int docId, const QString &path, const QString &text,
                                        int cursor) {
    const int clamped = std::clamp(cursor, 0, static_cast<int>(text.size()));
    if (docId != m_docId || path != m_path || text != m_text) {
        m_docId = docId;
        m_path = path;
        m_text = text;
        m_cursor = clamped;
        ++m_codeActionGeneration;
        ++m_inlayGeneration;
        ++m_formatGeneration;
        clearInline();
        m_actions.clear();
        m_codeActionsVisible = false;
        emit codeActionsChanged();
        if (!m_inlayHints.isEmpty()) {
            m_inlayHints.clear();
            emit inlayHintsChanged();
        }
        if (m_inlayHintsEnabled) {
            m_inlayTimer.start();
        }
        return;
    }
    if (clamped != m_cursor) {
        m_cursor = clamped;
        clearInline();
        ++m_codeActionGeneration;
        if (m_codeActionsVisible) {
            m_codeActionsVisible = false;
            emit codeActionsChanged();
        }
    }
}

void EditorAssistController::clearContext() {
    m_docId = -1;
    m_path.clear();
    m_text.clear();
    m_cursor = 0;
    ++m_codeActionGeneration;
    ++m_inlayGeneration;
    ++m_formatGeneration;
    m_actions.clear();
    m_codeActionsVisible = false;
    m_inlayHints.clear();
    m_inlayTimer.stop();
    m_inlineTimer.stop();
    emit codeActionsChanged();
    emit inlayHintsChanged();
    clearInline();
}

void EditorAssistController::handleEdit(const QString &text, int cursor,
                                        const QString &insertedText) {
    m_text = text;
    m_cursor = std::clamp(cursor, 0, static_cast<int>(text.size()));
    clearInline();
    ++m_codeActionGeneration;
    ++m_inlayGeneration;
    ++m_formatGeneration;
    if (!m_inlayHints.isEmpty()) {
        m_inlayHints.clear();
        emit inlayHintsChanged();
    }
    if (!insertedText.isEmpty() && insertedText != QLatin1String("\n")) {
        m_inlineTimer.start();
    }
    if (m_inlayHintsEnabled) {
        m_inlayTimer.start();
    }
    if (m_codeActionsVisible) {
        m_codeActionsVisible = false;
        emit codeActionsChanged();
    }
}

void EditorAssistController::setInlayHintsEnabled(bool enabled) {
    if (m_inlayHintsEnabled == enabled) {
        return;
    }
    m_inlayHintsEnabled = enabled;
    emit inlayHintsEnabledChanged();
    if (!enabled) {
        m_inlayTimer.stop();
        if (!m_inlayHints.isEmpty()) {
            m_inlayHints.clear();
            emit inlayHintsChanged();
        }
        setStatus({});
        return;
    }
    if (m_docId >= 0 && !m_text.isEmpty()) {
        refreshInlayHints();
    }
}

void EditorAssistController::refreshCodeActions(bool openMenu) {
    if (m_lsp == nullptr || m_docId < 0) {
        if (openMenu) {
            emit errorOccurred(QStringLiteral("没有可获取 code action 的活动文档"));
        }
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    ++m_codeActionRequestCount;
    const quint64 generation = ++m_codeActionGeneration;
    if (openMenu) {
        m_codeActionsVisible = true;
        setStatus(QStringLiteral("正在获取代码操作…"));
    }
    m_lsp->codeActions(m_docId, position.line, position.col, position.line, position.col,
                       QStringList{}, [this, openMenu, generation](const RpcResult &result) {
                           if (generation != m_codeActionGeneration) {
                               return;
                           }
                           if (!result.ok) {
                               setStatus({});
                               if (openMenu) {
                                   m_codeActionsVisible = false;
                                   emit codeActionsChanged();
                               }
                               emit errorOccurred(result.error.message);
                               return;
                           }
                           setStatus({});
                           QVector<QJsonObject> actions;
                           const QJsonArray array = result.result.toArray();
                           for (const auto &value : array) {
                               if (value.isObject()) {
                                   actions.append(value.toObject());
                               }
                           }
                           setCodeActions(std::move(actions));
                           if (openMenu) {
                               m_codeActionsVisible = true;
                               emit codeActionsChanged();
                           }
                       });
}

void EditorAssistController::setCodeActions(QVector<QJsonObject> actions) {
    m_actions = std::move(actions);
    emit codeActionsChanged();
}

void EditorAssistController::requestCodeActions() { refreshCodeActions(true); }

void EditorAssistController::closeCodeActions() {
    ++m_codeActionGeneration;
    if (!m_codeActionsVisible) {
        return;
    }
    m_codeActionsVisible = false;
    emit codeActionsChanged();
}

void EditorAssistController::applyCodeAction(int index) {
    if (m_lsp == nullptr || m_docId < 0 || index < 0 || index >= m_actions.size()) {
        return;
    }
    const QJsonObject action = m_actions.at(index);
    if (!action.value(QStringLiteral("disabledReason")).toString().isEmpty()) {
        return;
    }
    m_codeActionsVisible = false;
    emit codeActionsChanged();
    setStatus(QStringLiteral("应用代码操作…"));
    const int docId = m_docId;
    m_lsp->applyCodeAction(docId, action, [this, docId](const RpcResult &result) {
        if (docId != m_docId) {
            return;
        }
        setStatus({});
        if (!result.ok) {
            emit errorOccurred(result.error.message);
            return;
        }
        m_actions.clear();
        emit codeActionsChanged();
    });
}

void EditorAssistController::formatDocument() {
    if (m_lsp == nullptr || m_docId < 0) {
        emit errorOccurred(QStringLiteral("没有可格式化的活动文档"));
        return;
    }
    ++m_formatRequestCount;
    const quint64 generation = ++m_formatGeneration;
    const QString path = m_path;
    setStatus(QStringLiteral("正在格式化…"));
    m_lsp->formatDocument(m_docId, [this, generation, path](const RpcResult &result) {
        if (generation != m_formatGeneration) {
            if (m_statusText == QStringLiteral("正在格式化…")) {
                setStatus({});
            }
            return;
        }
        setStatus({});
        if (!result.ok) {
            emit errorOccurred(result.error.message);
            return;
        }
        const QJsonArray edits = result.result.toArray();
        if (!edits.isEmpty()) {
            emit applyEditsRequested(path, edits);
        }
    });
}

void EditorAssistController::refreshInlayHints() {
    if (m_lsp == nullptr || m_docId < 0 || !m_inlayHintsEnabled) {
        return;
    }
    const int endLine = endLineForText(m_text);
    const int endCol =
        static_cast<int>(m_text.size() - (m_text.lastIndexOf(QLatin1Char('\n')) + 1));
    ++m_inlayRequestCount;
    const quint64 generation = ++m_inlayGeneration;
    const int docId = m_docId;
    const QString textSnapshot = m_text;
    m_lsp->inlayHints(
        m_docId, 0, 0, endLine, std::max(0, endCol),
        [this, generation, docId, textSnapshot](const RpcResult &result) {
            if (generation != m_inlayGeneration || docId != m_docId) {
                return;
            }
            if (!result.ok) {
                return;
            }
            QVector<InlayHint> hints;
            const QJsonArray array = result.result.toArray();
            for (const auto &value : array) {
                if (!value.isObject()) {
                    continue;
                }
                const QJsonObject object = value.toObject();
                const QJsonObject position = object.value(QStringLiteral("position")).toObject();
                InlayHint hint;
                hint.pos = offsetForTextPosition(textSnapshot,
                                                 position.value(QStringLiteral("line")).toInt(),
                                                 position.value(QStringLiteral("col")).toInt());
                hint.label = object.value(QStringLiteral("label")).toString();
                hint.kind = object.value(QStringLiteral("kind")).toString();
                hint.paddingLeft = object.value(QStringLiteral("paddingLeft")).toBool();
                hint.paddingRight = object.value(QStringLiteral("paddingRight")).toBool();
                if (!hint.label.isEmpty()) {
                    hints.append(std::move(hint));
                }
            }
            m_inlayHints = std::move(hints);
            emit inlayHintsChanged();
        });
}

void EditorAssistController::requestInlineCompletion(bool automatic) {
    if (m_lsp == nullptr || m_docId < 0) {
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    const quint64 generation = ++m_inlineGeneration;
    ++m_inlineRequestCount;
    m_lsp->inlineCompletion(
        m_docId, position.line, position.col, automatic,
        [this, generation](const RpcResult &result) {
            if (generation != m_inlineGeneration) {
                return;
            }
            if (!result.ok || !result.result.isArray()) {
                clearInline();
                return;
            }
            const QJsonArray array = result.result.toArray();
            if (array.isEmpty() || !array.first().isObject()) {
                clearInline();
                return;
            }
            const QJsonObject item = array.first().toObject();
            const QString text = item.value(QStringLiteral("insertText")).toString();
            if (text.isEmpty()) {
                clearInline();
                return;
            }
            int from = m_cursor;
            int to = m_cursor;
            const QJsonValue range = item.value(QStringLiteral("range"));
            if (range.isObject()) {
                const QJsonObject object = range.toObject();
                const QJsonObject start = object.value(QStringLiteral("start")).toObject();
                const QJsonObject end = object.value(QStringLiteral("end")).toObject();
                from = offsetForTextPosition(m_text, start.value(QStringLiteral("line")).toInt(),
                                             start.value(QStringLiteral("col")).toInt());
                to = offsetForTextPosition(m_text, end.value(QStringLiteral("line")).toInt(),
                                           end.value(QStringLiteral("col")).toInt());
            }
            m_inlineText = text;
            m_inlineFrom = from;
            m_inlineTo = std::max(from, to);
            m_inlineVisible = true;
            emit inlineCompletionChanged();
        });
}

void EditorAssistController::clearInline() {
    ++m_inlineGeneration;
    m_inlineTimer.stop();
    if (!m_inlineVisible && m_inlineText.isEmpty()) {
        return;
    }
    m_inlineVisible = false;
    m_inlineText.clear();
    m_inlineFrom = 0;
    m_inlineTo = 0;
    emit inlineCompletionChanged();
}

void EditorAssistController::acceptInlineCompletion() {
    if (!m_inlineVisible || m_inlineText.isEmpty()) {
        return;
    }
    const QString text = m_inlineText;
    const int from = m_inlineFrom;
    const int to = m_inlineTo;
    clearInline();
    emit inlineAcceptRequested(text, from, to);
}

void EditorAssistController::dismissInlineCompletion() { clearInline(); }

}  // namespace quickidea
