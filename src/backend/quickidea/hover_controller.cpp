#include "hover_controller.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <algorithm>

#include "lsp_client.h"
#include "text_positions.h"

namespace quickidea {

namespace {

[[nodiscard]] QString markupText(const QJsonValue &value) {
    if (value.isString()) {
        return value.toString();
    }
    if (value.isObject()) {
        return value.toObject().value(QStringLiteral("value")).toString();
    }
    return {};
}

[[nodiscard]] QString markupContents(const QJsonValue &value) {
    if (value.isArray()) {
        QStringList parts;
        for (const auto &item : value.toArray()) {
            const QString text = markupText(item);
            if (!text.isEmpty()) {
                parts.append(text);
            }
        }
        return parts.join(QLatin1Char('\n'));
    }
    return markupText(value);
}

[[nodiscard]] QString escapeHtml(const QString &text) {
    QString out;
    out.reserve(text.size() + 16);
    for (const QChar ch : text) {
        if (ch == QLatin1Char('&')) {
            out += QStringLiteral("&amp;");
        } else if (ch == QLatin1Char('<')) {
            out += QStringLiteral("&lt;");
        } else if (ch == QLatin1Char('>')) {
            out += QStringLiteral("&gt;");
        } else {
            out.append(ch);
        }
    }
    return out;
}

[[nodiscard]] bool isSignatureTrigger(const QString &inserted) {
    if (inserted.isEmpty()) {
        return false;
    }
    const QChar last = inserted.at(inserted.size() - 1);
    return inserted.contains(QLatin1Char('(')) || last == QLatin1Char(',');
}

}  // namespace

HoverController::HoverController(LspClient *lsp, QObject *parent) : QObject(parent), m_lsp(lsp) {}

void HoverController::setStatus(const QString &status) {
    if (m_statusText == status) {
        return;
    }
    m_statusText = status;
    emit statusTextChanged();
}

void HoverController::setContext(int docId, const QString &text, int cursor) {
    const int clampedCursor = std::clamp(cursor, 0, static_cast<int>(text.size()));
    if (docId != m_docId || text != m_text) {
        clearHover();
        clearSignature();
        m_docId = docId;
        m_text = text;
        m_cursor = clampedCursor;
        return;
    }
    if (clampedCursor != m_cursor) {
        m_cursor = clampedCursor;
        if (m_signatureVisible) {
            clearSignature();
        }
    }
}

void HoverController::clearContext() {
    clearHover();
    clearSignature();
    m_docId = -1;
    m_text.clear();
    m_cursor = 0;
}

void HoverController::handleEdit(const QString &text, int cursor, const QString &insertedText) {
    m_text = text;
    m_cursor = std::clamp(cursor, 0, static_cast<int>(text.size()));
    if (m_hoverVisible) {
        clearHover();
    }
    if (isSignatureTrigger(insertedText)) {
        requestSignature();
    } else if (m_signatureVisible) {
        // 输入其他字符（含换行/')'）不再刷新的情况下关闭签名；继续输入逗号/空格
        // 参数仍由上面的触发分支刷新。
        if (insertedText.contains(QLatin1Char('\n')) || insertedText.contains(QLatin1Char(')')) ||
            insertedText.isEmpty()) {
            clearSignature();
        }
    }
}

void HoverController::requestHoverAt(int offset) {
    if (m_lsp == nullptr || m_docId < 0) {
        return;
    }
    const int clamped = std::clamp(offset, 0, static_cast<int>(m_text.size()));
    const TextPosition position = textPositionForOffset(m_text, clamped);
    const quint64 generation = ++m_hoverGeneration;
    ++m_hoverRequestCount;
    setStatus(QStringLiteral("查询悬浮…"));
    m_lsp->hover(
        m_docId, position.line, position.col, [this, generation, clamped](const RpcResult &result) {
            if (generation != m_hoverGeneration) {
                return;
            }
            setStatus({});
            if (!result.ok || !result.result.isObject()) {
                clearHover();
                return;
            }
            const QJsonObject object = result.result.toObject();
            const QString text = markupContents(object.value(QStringLiteral("contents"))).trimmed();
            if (text.isEmpty()) {
                clearHover();
                return;
            }
            m_hoverText = text;
            m_hoverOffset = clamped;
            m_hoverVisible = true;
            emit hoverChanged();
        });
}

void HoverController::requestHoverAtCursor() { requestHoverAt(m_cursor); }

void HoverController::clearHover() {
    ++m_hoverGeneration;
    if (!m_hoverVisible && m_hoverText.isEmpty()) {
        return;
    }
    m_hoverVisible = false;
    m_hoverText.clear();
    emit hoverChanged();
}

void HoverController::requestSignature() {
    if (m_lsp == nullptr || m_docId < 0) {
        return;
    }
    const TextPosition position = textPositionForOffset(m_text, m_cursor);
    const quint64 generation = ++m_signatureGeneration;
    ++m_signatureRequestCount;
    m_lsp->signatureHelp(m_docId, position.line, position.col,
                         [this, generation](const RpcResult &result) {
                             if (generation != m_signatureGeneration) {
                                 return;
                             }
                             if (!result.ok || !result.result.isObject()) {
                                 clearSignature();
                                 return;
                             }
                             applySignatureResult(result.result.toObject());
                         });
}

void HoverController::applySignatureResult(const QJsonObject &result) {
    const QJsonArray signatures = result.value(QStringLiteral("signatures")).toArray();
    if (signatures.isEmpty()) {
        clearSignature();
        return;
    }
    int active = result.value(QStringLiteral("activeSignature")).toInt(0);
    if (active < 0 || active >= signatures.size()) {
        active = 0;
    }
    const QJsonObject signature = signatures.at(active).toObject();
    const QString label = signature.value(QStringLiteral("label")).toString();
    if (label.isEmpty()) {
        clearSignature();
        return;
    }
    int activeParam = result.value(QStringLiteral("activeParameter")).toInt(0);
    const QJsonArray parameters = signature.value(QStringLiteral("parameters")).toArray();
    if (activeParam < 0 || activeParam >= parameters.size()) {
        activeParam = 0;
    }
    QString html = escapeHtml(label);
    if (!parameters.isEmpty()) {
        const QJsonArray range = parameters.at(activeParam).toArray();
        if (range.size() >= 2) {
            const int start = std::clamp(range.at(0).toInt(), 0, static_cast<int>(label.size()));
            const int end = std::clamp(range.at(1).toInt(), start, static_cast<int>(label.size()));
            html = escapeHtml(label.left(start)) + QStringLiteral("<b>") +
                   escapeHtml(label.mid(start, end - start)) + QStringLiteral("</b>") +
                   escapeHtml(label.mid(end));
        }
    }
    m_signatureLabel = label;
    m_signatureHtml = html;
    m_signatureDocumentation = markupText(signature.value(QStringLiteral("documentation")));
    m_signatureActiveSignature = active;
    m_signatureActiveParameter = activeParam;
    m_signatureVisible = true;
    emit signatureChanged();
}

void HoverController::clearSignature() {
    ++m_signatureGeneration;
    if (!m_signatureVisible && m_signatureLabel.isEmpty()) {
        return;
    }
    m_signatureVisible = false;
    m_signatureLabel.clear();
    m_signatureHtml.clear();
    m_signatureDocumentation.clear();
    m_signatureActiveSignature = 0;
    m_signatureActiveParameter = 0;
    emit signatureChanged();
}

void HoverController::dismiss() {
    clearHover();
    clearSignature();
}

}  // namespace quickidea
