#include "completion_controller.h"

#include <QJsonArray>
#include <QJsonValue>
#include <algorithm>
#include <utility>

#include "boundary/qt_ownership.h"
#include "lsp_client.h"
#include "text_positions.h"

namespace quickidea {

namespace {

[[nodiscard]] bool isTriggerCharacter(const QString &text) {
    if (text.size() != 1) {
        return false;
    }
    const QChar ch = text.at(0);
    return ch == QLatin1Char('.') || ch == QLatin1Char('>') || ch == QLatin1Char(':');
}

[[nodiscard]] bool isWhitespaceOrLineBreak(const QString &text) {
    return std::ranges::any_of(text, [](QChar ch) { return ch.isSpace(); });
}

}  // namespace

CompletionController::CompletionController(LspClient *lsp, QObject *parent)
    : QObject(parent), m_lsp(lsp), m_model(steer::boundary::qt::createQt<CompletionModel>(this)) {
    m_rerunTimer.setSingleShot(true);
    m_rerunTimer.setInterval(120);
    connect(&m_rerunTimer, &QTimer::timeout, this, [this]() {
        if (m_visible && m_incomplete) {
            request({}, false);
        }
    });
}

QString CompletionController::documentation() const {
    const CompletionModel::Item *item = currentItem();
    return item != nullptr ? item->documentation : QString();
}

QString CompletionController::detail() const {
    const CompletionModel::Item *item = currentItem();
    if (item == nullptr) {
        return {};
    }
    if (item->detail.isEmpty()) {
        return item->labelDetail;
    }
    return item->detail;
}

const CompletionModel::Item *CompletionController::currentItem() const {
    if (!m_visible) {
        return nullptr;
    }
    return m_model->itemAt(m_currentIndex);
}

void CompletionController::setContext(const DocumentContext &context) {
    const int clampedCursor = std::clamp(context.cursor, 0, std::max(0, context.documentLength()));
    const bool sameState = context.docId == m_context.docId && context.path == m_context.path &&
                           context.version == m_context.version &&
                           clampedCursor == m_context.cursor &&
                           context.queries == m_context.queries;
    if (sameState) {
        return;
    }
    if (m_visible && (context.docId != m_context.docId || context.path != m_context.path ||
                      context.version != m_context.version || clampedCursor != m_context.cursor)) {
        close();
    }
    m_context = context;
    m_context.cursor = clampedCursor;
}

void CompletionController::clearContext() {
    close();
    m_context = DocumentContext{};
}

void CompletionController::setStatus(const QString &status) {
    if (m_statusText == status) {
        return;
    }
    m_statusText = status;
    emit statusTextChanged();
}

void CompletionController::requestManual() {
    if (m_context.docId < 0 || m_context.documentLength() == 0) {
        emit errorOccurred(QStringLiteral("没有可补全的活动文档"));
        return;
    }
    request({}, true);
}

void CompletionController::request(const QString &trigger, bool manual) {
    if (m_lsp == nullptr || m_context.docId < 0) {
        return;
    }
    m_rerunTimer.stop();
    cancelPending();
    const TextPosition position =
        m_context.positionAt(std::clamp(m_context.cursor, 0, m_context.documentLength()));
    const quint64 generation = ++m_generation;
    ++m_requestCount;
    setStatus(QStringLiteral("补全中…"));
    m_pendingRequest =
        m_lsp->completion(m_context.docId, position.line, position.col, trigger,
                          [this, generation, manual](const RpcResult &result) {
                              if (generation != m_generation) {
                                  return;
                              }
                              m_pendingRequest = 0;
                              if (!result.ok) {
                                  if (manual && result.error.kind != QLatin1String("cancelled")) {
                                      emit errorOccurred(result.error.message);
                                  }
                                  close();
                                  return;
                              }
                              applyResult(result.result.toObject(), manual);
                          });
    if (m_pendingRequest == 0) {
        // 命令缺失/后端未就绪：LspClient 已发出 errorOccurred，这里只收尾。
        setStatus({});
    }
}

void CompletionController::applyResult(const QJsonObject &result, bool /*manual*/) {
    m_incomplete = result.value(QStringLiteral("isIncomplete")).toBool();
    const QJsonArray array = result.value(QStringLiteral("items")).toArray();
    QVector<CompletionModel::Item> items;
    items.reserve(array.size());
    for (const auto &value : array) {
        if (value.isObject()) {
            items.append(CompletionModel::parseItem(value.toObject()));
        }
    }
    m_model->setItems(std::move(items));
    if (m_model->rowCount() == 0) {
        close();
        setStatus(QStringLiteral("无补全候选"));
        return;
    }
    m_prefix = m_context.wordPrefixAt(m_context.cursor);
    m_model->setFilter(m_prefix);
    emit prefixChanged();
    if (m_model->rowCount() == 0) {
        close();
        setStatus(QStringLiteral("无匹配候选"));
        return;
    }
    int preselect = -1;
    for (int row = 0; row < m_model->rowCount(); ++row) {
        const CompletionModel::Item *item = m_model->itemAt(row);
        if (item != nullptr && item->preselect) {
            preselect = row;
            break;
        }
    }
    m_currentIndex = preselect >= 0 ? preselect : 0;
    const bool becameVisible = !m_visible;
    m_visible = true;
    if (becameVisible) {
        emit visibleChanged();
    }
    emit currentIndexChanged();
    setStatus(QStringLiteral("%1 个候选%2")
                  .arg(m_model->rowCount())
                  .arg(m_incomplete ? QStringLiteral(" · 继续输入刷新") : QString()));
    resolveCurrent();
}

void CompletionController::updateFilter() {
    const QString prefix = m_context.wordPrefixAt(m_context.cursor);
    if (prefix != m_prefix) {
        m_prefix = prefix;
        m_model->setFilter(prefix);
        emit prefixChanged();
        if (m_model->rowCount() == 0) {
            close();
            setStatus(QStringLiteral("无匹配候选"));
            return;
        }
        const int previousIndex = m_currentIndex;
        m_currentIndex = std::clamp(m_currentIndex, 0, m_model->rowCount() - 1);
        if (m_currentIndex != previousIndex) {
            ++m_resolveToken;
        }
        emit currentIndexChanged();
        resolveCurrent();
    }
    setStatus(QStringLiteral("%1 个候选%2")
                  .arg(m_model->rowCount())
                  .arg(m_incomplete ? QStringLiteral(" · 继续输入刷新") : QString()));
}

void CompletionController::handleEdit(int cursor, quint64 version, const QString &insertedText) {
    m_context.cursor = std::clamp(cursor, 0, std::max(0, m_context.documentLength()));
    m_context.version = version;
    if (m_visible) {
        if (insertedText.isEmpty()) {
            // 删除：重新过滤；前缀消失即关闭。
            updateFilter();
            return;
        }
        if (insertedText.size() > 1 || isWhitespaceOrLineBreak(insertedText)) {
            close();
            return;
        }
        if (isTriggerCharacter(insertedText)) {
            request(insertedText, false);
            return;
        }
        updateFilter();
        if (m_visible && m_incomplete) {
            scheduleReRequest();
        }
        return;
    }
    if (isTriggerCharacter(insertedText)) {
        request(insertedText, false);
    }
}

void CompletionController::scheduleReRequest() {
    if (!m_visible) {
        return;
    }
    m_rerunTimer.start();
}

void CompletionController::setCurrentIndex(int index) {
    const int count = m_model->rowCount();
    const int target = count == 0 ? -1 : std::clamp(index, 0, count - 1);
    if (target == m_currentIndex) {
        return;
    }
    m_currentIndex = target;
    ++m_resolveToken;
    emit currentIndexChanged();
    resolveCurrent();
}

void CompletionController::resolveCurrent() {
    if (!m_visible || m_lsp == nullptr || m_currentIndex < 0) {
        return;
    }
    CompletionModel::Item *item = m_model->itemAt(m_currentIndex);
    if (item == nullptr || item->resolveRequested) {
        return;
    }
    item->resolveRequested = true;
    const quint64 token = ++m_resolveToken;
    const int requestedRow = m_currentIndex;
    const QJsonObject raw = item->raw;
    m_lsp->resolveCompletion(
        m_context.docId, raw, [this, token, requestedRow, raw](const RpcResult &result) {
            if (token != m_resolveToken || !m_visible || !result.ok) {
                return;
            }
            if (!result.result.isObject() || m_currentIndex != requestedRow) {
                return;
            }
            const CompletionModel::Item *current = m_model->itemAt(m_currentIndex);
            if (current == nullptr || current->raw != raw) {
                return;
            }
            m_model->updateItem(m_currentIndex, result.result.toObject());
            emit currentIndexChanged();
        });
}

void CompletionController::cancelPending() {
    if (m_pendingRequest > 0 && m_lsp != nullptr) {
        m_lsp->cancelRequest(m_pendingRequest);
        m_pendingRequest = 0;
    }
}

void CompletionController::close() {
    m_rerunTimer.stop();
    cancelPending();
    ++m_generation;
    ++m_resolveToken;
    const bool wasVisible = m_visible;
    m_visible = false;
    m_currentIndex = -1;
    m_prefix.clear();
    m_incomplete = false;
    m_model->clear();
    if (wasVisible) {
        emit visibleChanged();
        emit currentIndexChanged();
        emit prefixChanged();
    }
    setStatus({});
}

}  // namespace quickidea
