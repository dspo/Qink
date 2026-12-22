#include "streamdown/document.h"

#include <QCoreApplication>
#include <QMetaObject>
#include <QModelIndex>
#include <QPointer>
#include <QRunnable>
#include <QThreadPool>
#include <QVector>
#include <algorithm>
#include <utility>
#include <vector>

#include "render_internal.h"
#include "streamdown/renderer.h"

namespace streamdown {
namespace {

QString firstNonEmptyLine(const QString &text) {
    const QStringList lines = text.split(QLatin1Char('\n'));
    for (const QString &line : lines) {
        const QString trimmed = line.trimmed();
        if (!trimmed.isEmpty()) return trimmed;
    }
    return {};
}

QString computeFirstBlockText(const std::vector<Block> &blocks) {
    for (const Block &block : blocks) {
        const QString line = firstNonEmptyLine(block.source);
        if (!line.isEmpty()) return line;
    }
    return {};
}

bool blockEquals(const Block &a, const Block &b) {
    return a.id == b.id && a.revision == b.revision && a.kind == b.kind && a.status == b.status &&
           a.source == b.source && a.html == b.html && a.text == b.text &&
           a.language == b.language && a.tex == b.tex && a.hasMath == b.hasMath &&
           a.streaming == b.streaming && a.plainTextOnly == b.plainTextOnly &&
           a.headingLevel == b.headingLevel;
}

}  // namespace

StreamDocument::StreamDocument(QObject *parent)
    : QAbstractListModel(parent), m_parser(std::make_unique<IncrementalParser>()) {
    m_deferredTimer.setSingleShot(true);
    m_deferredTimer.setInterval(80);
    connect(&m_deferredTimer, &QTimer::timeout, this, &StreamDocument::startDeferredRender);
}

StreamDocument::~StreamDocument() = default;

int StreamDocument::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_blocks.size());
}

QVariant StreamDocument::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= static_cast<int>(m_blocks.size()))
        return {};
    const Block &block = m_blocks[static_cast<size_t>(index.row())];
    switch (role) {
        case static_cast<int>(Roles::BlockIdRole):
            return QString::number(block.id);
        case static_cast<int>(Roles::KindRole):
            return static_cast<int>(block.kind);
        case static_cast<int>(Roles::RevisionRole):
            return QVariant::fromValue<qulonglong>(block.revision);
        case static_cast<int>(Roles::StatusRole):
            return static_cast<int>(block.status);
        case static_cast<int>(Roles::HtmlRole):
            return block.html;
        case static_cast<int>(Roles::SourceRole):
            return block.source;
        case static_cast<int>(Roles::TextRole):
            return block.text;
        case static_cast<int>(Roles::LanguageRole):
            return block.language;
        case static_cast<int>(Roles::HasMathRole):
            return block.hasMath;
        case static_cast<int>(Roles::StreamingRole):
            return block.streaming;
        case static_cast<int>(Roles::PlainTextOnlyRole):
            return block.plainTextOnly;
        case static_cast<int>(Roles::HeadingLevelRole):
            return block.headingLevel;
        default:
            return {};
    }
}

QHash<int, QByteArray> StreamDocument::roleNames() const {
    return {
        {static_cast<int>(Roles::BlockIdRole), QByteArrayLiteral("blockId")},
        {static_cast<int>(Roles::KindRole), QByteArrayLiteral("kind")},
        {static_cast<int>(Roles::RevisionRole), QByteArrayLiteral("revision")},
        {static_cast<int>(Roles::StatusRole), QByteArrayLiteral("status")},
        {static_cast<int>(Roles::HtmlRole), QByteArrayLiteral("html")},
        {static_cast<int>(Roles::SourceRole), QByteArrayLiteral("source")},
        {static_cast<int>(Roles::TextRole), QByteArrayLiteral("text")},
        {static_cast<int>(Roles::LanguageRole), QByteArrayLiteral("language")},
        {static_cast<int>(Roles::HasMathRole), QByteArrayLiteral("hasMath")},
        {static_cast<int>(Roles::StreamingRole), QByteArrayLiteral("streaming")},
        {static_cast<int>(Roles::PlainTextOnlyRole), QByteArrayLiteral("plainTextOnly")},
        {static_cast<int>(Roles::HeadingLevelRole), QByteArrayLiteral("headingLevel")},
    };
}

int StreamDocument::count() const { return static_cast<int>(m_blocks.size()); }

bool StreamDocument::streaming() const { return m_streaming; }

bool StreamDocument::active() const { return m_active; }

void StreamDocument::setActive(bool active) {
    if (m_active == active) return;
    m_active = active;
    if (!m_active && m_asyncPending) {
        ++m_asyncGeneration;
        m_pendingReset = m_asyncSource;
        m_hasPendingReset = true;
        m_pendingDelta.clear();
        m_asyncPending = false;
        m_asyncSource.clear();
    }
    emit activeChanged();
    if (m_active) flushPending();
}

bool StreamDocument::breaks() const { return m_parser->renderOptions().breaks; }

void StreamDocument::setBreaks(bool breaks) {
    if (m_parser->renderOptions().breaks == breaks) return;
    RenderOptions options = m_parser->renderOptions();
    options.breaks = breaks;
    m_parser->setRenderOptions(options);
    if (m_asyncPending) {
        const QString source = m_asyncSource;
        emit breaksChanged();
        setMarkdownAsync(source);
        return;
    }
    emit breaksChanged();
    if (m_parser->hasContent()) {
        const QString source = m_parser->fullSource();
        if (m_active) {
            auto update = m_parser->reset(source);
            if (update) applyUpdate(true, 0);
        } else {
            m_pendingReset = source;
            m_hasPendingReset = true;
            m_pendingDelta.clear();
        }
    }
}

bool StreamDocument::allowRemoteImages() const {
    return m_parser->renderOptions().allowRemoteImages;
}

void StreamDocument::setAllowRemoteImages(bool allow) {
    if (m_parser->renderOptions().allowRemoteImages == allow) return;
    RenderOptions options = m_parser->renderOptions();
    options.allowRemoteImages = allow;
    m_parser->setRenderOptions(options);
    if (m_asyncPending) {
        const QString source = m_asyncSource;
        emit allowRemoteImagesChanged();
        setMarkdownAsync(source);
        return;
    }
    emit allowRemoteImagesChanged();
    if (m_parser->hasContent()) {
        const QString source = m_parser->fullSource();
        if (m_active) {
            auto update = m_parser->reset(source);
            if (update) applyUpdate(true, 0);
        } else {
            m_pendingReset = source;
            m_hasPendingReset = true;
            m_pendingDelta.clear();
        }
    }
}

QString StreamDocument::firstBlockText() const { return m_firstBlockText; }

bool StreamDocument::truncated() const { return m_truncated; }

QString StreamDocument::errorString() const { return m_errorString; }

const std::vector<Block> &StreamDocument::blocks() const { return m_blocks; }

void StreamDocument::setMarkdown(const QString &markdown) {
    cancelAsyncParse();
    cancelDeferredRender();
    if (!m_active) {
        m_pendingReset = markdown;
        m_hasPendingReset = true;
        m_pendingDelta.clear();
        m_finishPending = false;
        return;
    }
    clearError();
    if (m_streaming) {
        m_streaming = false;
        emit streamingChanged();
    }
    auto update = m_parser->reset(markdown);
    if (!update) {
        setError(update.error().code, update.error().message);
        beginResetModel();
        m_blocks.clear();
        endResetModel();
        emit countChanged();
        updateDerivedStrings();
        return;
    }
    applyUpdate(true, 0);
}

void StreamDocument::append(const QString &delta) {
    if (delta.isEmpty() || m_truncated) return;
    if (!m_active) {
        m_pendingDelta += delta;
        return;
    }
    if (m_asyncPending) materializeAsyncParse();
    if (m_hasPendingReset) flushPending();
    if (!m_streaming) {
        m_streaming = true;
        emit streamingChanged();
    }
    auto update = m_parser->append(QStringView(delta));
    if (!update) {
        setError(update.error().code, update.error().message);
        return;
    }
    clearError();
    applyUpdate(update->fullReset, update->firstChangedRow);
}

void StreamDocument::finishStreaming() {
    cancelDeferredRender();
    if (!m_active) {
        m_finishPending = true;
        return;
    }
    if (m_asyncPending) materializeAsyncParse();
    flushPending();
    const ParseUpdate update = m_parser->finish();
    applyUpdate(update.fullReset, update.firstChangedRow);
    if (m_streaming) {
        m_streaming = false;
        emit streamingChanged();
    }
    m_finishPending = false;
}

void StreamDocument::clear() {
    cancelAsyncParse();
    cancelDeferredRender();
    m_pendingDelta.clear();
    m_pendingReset.clear();
    m_hasPendingReset = false;
    m_finishPending = false;
    clearError();
    m_streaming = false;
    emit streamingChanged();
    auto update = m_parser->reset(QString());
    if (update) applyUpdate(true, 0);
}

QString StreamDocument::source() const {
    if (m_asyncPending) return m_asyncSource;
    return m_parser->fullSource();
}

QString StreamDocument::renderHtml(const QString &markdown) const {
    return renderMarkdownToRichText(markdown, m_parser->renderOptions()).html;
}

void StreamDocument::setParseLimits(const ParseLimits &limits) {
    const bool wasActive = m_active;
    const QString content =
        m_hasPendingReset
            ? m_pendingReset + m_pendingDelta
            : (m_asyncPending ? m_asyncSource : m_parser->fullSource()) + m_pendingDelta;
    cancelAsyncParse();
    cancelDeferredRender();
    RenderOptions options = m_parser->renderOptions();
    m_parser = std::make_unique<IncrementalParser>(limits, options);
    m_pendingReset.clear();
    m_pendingDelta.clear();
    m_hasPendingReset = false;
    m_finishPending = false;
    clearError();
    if (m_streaming) {
        m_streaming = false;
        emit streamingChanged();
    }
    if (!wasActive) {
        if (!content.isEmpty()) {
            m_pendingReset = content;
            m_hasPendingReset = true;
        }
        beginResetModel();
        m_blocks.clear();
        endResetModel();
        emit countChanged();
        updateDerivedStrings();
        return;
    }
    if (content.isEmpty()) {
        beginResetModel();
        m_blocks.clear();
        endResetModel();
        emit countChanged();
        updateDerivedStrings();
        return;
    }
    auto update = m_parser->reset(content);
    if (!update) {
        setError(update.error().code, update.error().message);
        beginResetModel();
        m_blocks.clear();
        endResetModel();
        emit countChanged();
        updateDerivedStrings();
        return;
    }
    applyUpdate(true, 0);
}

void StreamDocument::flushPending() {
    if (m_hasPendingReset) {
        const QString markdown = std::move(m_pendingReset);
        const QString delta = std::move(m_pendingDelta);
        m_pendingReset.clear();
        m_pendingDelta.clear();
        m_hasPendingReset = false;
        setMarkdown(markdown);
        if (!delta.isEmpty()) append(delta);
    } else if (!m_pendingDelta.isEmpty()) {
        const QString delta = std::move(m_pendingDelta);
        m_pendingDelta.clear();
        append(delta);
    }
    if (m_finishPending) {
        m_finishPending = false;
        finishStreaming();
    }
}

bool StreamDocument::blockChanged(const Block &a, const Block &b) const {
    return !blockEquals(a, b);
}

void StreamDocument::applyUpdate(bool fullReset, int firstChangedRow) {
    const std::vector<Block> &next = m_parser->blocks();
    const int oldCount = static_cast<int>(m_blocks.size());
    const int newCount = static_cast<int>(next.size());
    if (fullReset) {
        beginResetModel();
        m_blocks = next;
        endResetModel();
        emit countChanged();
        updateDerivedStrings();
        return;
    }
    firstChangedRow = std::max(firstChangedRow, 0);
    firstChangedRow = std::min(firstChangedRow, oldCount);

    std::vector<int> changed;
    const int overlap = std::min(oldCount, newCount);
    for (int i = firstChangedRow; i < overlap; ++i) {
        if (blockChanged(m_blocks[static_cast<size_t>(i)], next[static_cast<size_t>(i)]))
            changed.push_back(i);
    }
    const QVector<int> allRoles{
        static_cast<int>(Roles::BlockIdRole),       static_cast<int>(Roles::KindRole),
        static_cast<int>(Roles::RevisionRole),      static_cast<int>(Roles::StatusRole),
        static_cast<int>(Roles::HtmlRole),          static_cast<int>(Roles::SourceRole),
        static_cast<int>(Roles::TextRole),          static_cast<int>(Roles::LanguageRole),
        static_cast<int>(Roles::HasMathRole),       static_cast<int>(Roles::StreamingRole),
        static_cast<int>(Roles::PlainTextOnlyRole), static_cast<int>(Roles::HeadingLevelRole)};

    if (newCount > oldCount) {
        for (int i = firstChangedRow; i < oldCount; ++i)
            m_blocks[static_cast<size_t>(i)] = next[static_cast<size_t>(i)];
        for (const int row : changed) emit dataChanged(index(row), index(row), allRoles);
        beginInsertRows(QModelIndex(), oldCount, newCount - 1);
        for (int i = oldCount; i < newCount; ++i) m_blocks.push_back(next[static_cast<size_t>(i)]);
        endInsertRows();
        emit countChanged();
    } else if (newCount < oldCount) {
        beginRemoveRows(QModelIndex(), newCount, oldCount - 1);
        m_blocks.resize(static_cast<size_t>(newCount));
        endRemoveRows();
        for (int i = firstChangedRow; i < newCount; ++i)
            m_blocks[static_cast<size_t>(i)] = next[static_cast<size_t>(i)];
        for (const int row : changed) {
            if (row < newCount) emit dataChanged(index(row), index(row), allRoles);
        }
        emit countChanged();
    } else {
        for (int i = firstChangedRow; i < newCount; ++i)
            m_blocks[static_cast<size_t>(i)] = next[static_cast<size_t>(i)];
        for (const int row : changed) emit dataChanged(index(row), index(row), allRoles);
    }
    updateDerivedStrings();
    scheduleDeferredRender();
}

void StreamDocument::updateDerivedStrings() {
    m_sourceCacheValid = false;
    const QString nextFirst = computeFirstBlockText(m_blocks);
    if (nextFirst != m_firstBlockText) {
        m_firstBlockText = nextFirst;
        emit firstBlockTextChanged();
    }
}

void StreamDocument::scheduleDeferredRender() {
    if (m_blocks.empty()) return;
    const Block &last = m_blocks.back();
    if (last.status != BlockStatus::Deferred || !last.streaming || last.source.isEmpty()) return;
    if (m_deferredSource != last.source) {
        m_deferredSource = last.source;
        ++m_deferredGeneration;
    }
    m_deferredTimer.start();
}

void StreamDocument::cancelDeferredRender() {
    m_deferredTimer.stop();
    ++m_deferredGeneration;
    m_deferredSource.clear();
    m_deferredRenderPending = false;
}

void StreamDocument::startDeferredRender() {
    if (m_deferredWorkerBusy) {
        m_deferredRenderPending = true;
        return;
    }
    if (m_blocks.empty()) return;
    const Block &last = m_blocks.back();
    if (last.status != BlockStatus::Deferred || !last.streaming || last.source.isEmpty()) return;
    const QString source = last.source;
    const RenderOptions options = m_parser->renderOptions();
    const quint64 generation = m_deferredGeneration;
    m_deferredWorkerBusy = true;
    QPointer<StreamDocument> self(this);
    QThreadPool::globalInstance()->start(QRunnable::create([self, source, options, generation]() {
        if (!self) return;
        const RenderDocumentResult result = renderMarkdownToRichText(source, options);
        QMetaObject::invokeMethod(
            self.data(),
            [self, source, result, generation]() {
                if (!self) return;
                self->applyDeferredRender(source, result.html, result.hasMath, generation);
            },
            Qt::QueuedConnection);
    }));
}

void StreamDocument::applyDeferredRender(const QString &source, const QString &html, bool hasMath,
                                         quint64 generation) {
    m_deferredWorkerBusy = false;
    if (m_blocks.empty()) return;
    Block &last = m_blocks.back();
    const bool stillCurrent = generation == m_deferredGeneration &&
                              last.status == BlockStatus::Deferred && last.source == source;
    if (stillCurrent) {
        last.html = html;
        last.hasMath = hasMath;
        emit dataChanged(index(static_cast<int>(m_blocks.size()) - 1),
                         index(static_cast<int>(m_blocks.size()) - 1),
                         {static_cast<int>(Roles::HtmlRole), static_cast<int>(Roles::HasMathRole)});
    }
    if (m_deferredRenderPending) {
        m_deferredRenderPending = false;
        m_deferredTimer.start();
    } else if (!stillCurrent && last.status == BlockStatus::Deferred && last.streaming) {
        m_deferredTimer.start();
    }
}

void StreamDocument::cancelAsyncParse() {
    ++m_asyncGeneration;
    m_asyncPending = false;
    m_asyncSource.clear();
}

void StreamDocument::materializeAsyncParse() {
    if (!m_asyncPending) return;
    const QString source = m_asyncSource;
    ++m_asyncGeneration;
    m_asyncPending = false;
    m_asyncSource.clear();
    auto update = m_parser->reset(source);
    if (!update) {
        setError(update.error().code, update.error().message);
        return;
    }
    applyUpdate(true, 0);
}

void StreamDocument::setMarkdownAsync(const QString &markdown) {
    if (!m_active) {
        setMarkdown(markdown);
        return;
    }
    cancelDeferredRender();
    ++m_asyncGeneration;
    m_asyncSource = markdown;
    m_asyncPending = !markdown.isEmpty();
    if (m_streaming) {
        m_streaming = false;
        emit streamingChanged();
    }
    clearError();
    beginResetModel();
    m_blocks.clear();
    endResetModel();
    emit countChanged();
    updateDerivedStrings();
    if (!m_asyncPending) {
        m_asyncSource.clear();
        return;
    }
    internal::ensureCmarkRegistered();
    const RenderOptions options = m_parser->renderOptions();
    const ParseLimits limits = m_parser->limits();
    const quint64 generation = m_asyncGeneration;
    QPointer<StreamDocument> self(this);
    struct AsyncBox {
        std::unique_ptr<IncrementalParser> parser;
        ParseUpdate update;
        ParseError error;
        bool ok = false;
    };
    auto box = std::make_shared<AsyncBox>();
    QThreadPool::globalInstance()->start(
        QRunnable::create([self, markdown, options, limits, generation, box]() {
            auto parser = std::make_unique<IncrementalParser>(limits, options);
            auto update = parser->reset(markdown);
            if (update) {
                box->ok = true;
                box->update = *update;
                box->parser = std::move(parser);
            } else {
                box->error = update.error();
            }
            if (!self) return;
            QMetaObject::invokeMethod(
                self.data(),
                [self, box, generation]() {
                    if (!self) return;
                    if (generation != self->m_asyncGeneration || !self->m_asyncPending) return;
                    self->m_asyncPending = false;
                    self->m_asyncSource.clear();
                    if (!box->ok) {
                        self->setError(box->error.code, box->error.message);
                        return;
                    }
                    self->m_parser = std::move(box->parser);
                    self->applyUpdate(true, 0);
                },
                Qt::QueuedConnection);
        }));
}

void StreamDocument::setError(ParseErrorCode code, const QString &message) {
    Q_UNUSED(code);
    if (!m_truncated) {
        m_truncated = true;
        emit truncatedChanged();
    }
    if (m_errorString != message) {
        m_errorString = message;
        emit errorStringChanged();
        emit parseError(message);
    }
}

void StreamDocument::clearError() {
    if (m_truncated) {
        m_truncated = false;
        emit truncatedChanged();
    }
    if (!m_errorString.isEmpty()) {
        m_errorString.clear();
        emit errorStringChanged();
    }
}

}  // namespace streamdown
