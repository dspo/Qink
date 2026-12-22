#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractItemModel>
#include <QAbstractListModel>
#include <QByteArray>
#include <QHash>
#include <QObject>
#include <QString>
#include <QTimer>
#include <QVariant>
#include <memory>
#include <vector>

#include "streamdown/parser.h"
#include "streamdown/types.h"

// QML model exposing a streamdown incremental document.
//
// - Streaming main path: C++ callers append deltas directly; QML binds the
//   document object rather than a full growing string.
// - active=false: append only buffers the raw delta (no parse, no model
//   signals); setActive(true) parses once and emits one update.
// - Structured payload (tables/lists) is not serialized to JSON for QML.
namespace streamdown {

class StreamDocument : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(int count READ count NOTIFY countChanged)
    Q_PROPERTY(bool streaming READ streaming NOTIFY streamingChanged)
    Q_PROPERTY(bool active READ active WRITE setActive NOTIFY activeChanged)
    Q_PROPERTY(bool breaks READ breaks WRITE setBreaks NOTIFY breaksChanged)
    Q_PROPERTY(bool allowRemoteImages READ allowRemoteImages WRITE setAllowRemoteImages NOTIFY
                   allowRemoteImagesChanged)
    Q_PROPERTY(QString firstBlockText READ firstBlockText NOTIFY firstBlockTextChanged)
    Q_PROPERTY(bool truncated READ truncated NOTIFY truncatedChanged)
    Q_PROPERTY(QString errorString READ errorString NOTIFY errorStringChanged)

public:
    enum class Kind : int {
        Markdown = static_cast<int>(BlockKind::Markdown),
        CodeBlock = static_cast<int>(BlockKind::CodeBlock),
        MathBlock = static_cast<int>(BlockKind::MathBlock),
    };
    Q_ENUM(Kind)
    enum class Status : int {
        Normal = static_cast<int>(BlockStatus::Normal),
        Incomplete = static_cast<int>(BlockStatus::Incomplete),
        Deferred = static_cast<int>(BlockStatus::Deferred),
    };
    Q_ENUM(Status)

    enum class Roles : int {
        BlockIdRole = Qt::UserRole + 1,
        KindRole,
        RevisionRole,
        StatusRole,
        HtmlRole,
        SourceRole,
        TextRole,
        LanguageRole,
        HasMathRole,
        StreamingRole,
        PlainTextOnlyRole,
        HeadingLevelRole,
    };
    Q_ENUM(Roles)

    explicit StreamDocument(QObject *parent = nullptr);
    ~StreamDocument() override;

    int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    QVariant data(const QModelIndex &index, int role) const override;
    QHash<int, QByteArray> roleNames() const override;

    int count() const;
    bool streaming() const;
    bool active() const;
    void setActive(bool active);
    bool breaks() const;
    void setBreaks(bool breaks);
    bool allowRemoteImages() const;
    void setAllowRemoteImages(bool allow);
    QString firstBlockText() const;
    bool truncated() const;
    QString errorString() const;
    [[nodiscard]] const std::vector<Block> &blocks() const;

    Q_INVOKABLE void setMarkdown(const QString &markdown);
    // Historical/snapshot parse off the UI thread; result installed on the
    // object's thread with generation cancellation. source() exposes pending
    // text until the worker finishes.
    void setMarkdownAsync(const QString &markdown);
    Q_INVOKABLE void append(const QString &delta);
    Q_INVOKABLE void finishStreaming();
    Q_INVOKABLE void clear();
    Q_INVOKABLE QString source() const;
    Q_INVOKABLE QString renderHtml(const QString &markdown) const;
    void setParseLimits(const ParseLimits &limits);

signals:
    void countChanged();
    void streamingChanged();
    void activeChanged();
    void breaksChanged();
    void allowRemoteImagesChanged();
    void firstBlockTextChanged();
    void truncatedChanged();
    void errorStringChanged();
    void parseError(const QString &message);

private:
    void flushPending();
    void applyUpdate(bool fullReset, int firstChangedRow);
    void updateDerivedStrings();
    [[nodiscard]] bool blockChanged(const Block &a, const Block &b) const;
    void setError(ParseErrorCode code, const QString &message);
    void clearError();
    void scheduleDeferredRender();
    void startDeferredRender();
    void applyDeferredRender(const QString &source, const QString &html, bool hasMath,
                             quint64 generation);
    void cancelDeferredRender();
    void cancelAsyncParse();
    void materializeAsyncParse();

    std::unique_ptr<IncrementalParser> m_parser;
    std::vector<Block> m_blocks;
    QString m_cachedSource;
    bool m_sourceCacheValid = true;
    QString m_firstBlockText;
    bool m_streaming = false;
    bool m_active = true;
    bool m_truncated = false;
    QString m_errorString;
    QString m_pendingDelta;
    QString m_pendingReset;
    bool m_hasPendingReset = false;
    bool m_finishPending = false;
    QTimer m_deferredTimer;
    QString m_deferredSource;
    quint64 m_deferredGeneration = 0;
    bool m_deferredWorkerBusy = false;
    bool m_deferredRenderPending = false;
    quint64 m_asyncGeneration = 0;
    QString m_asyncSource;
    bool m_asyncPending = false;
};

}  // namespace streamdown
