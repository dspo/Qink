#pragma once

#include <QAbstractListModel>
#include <QSet>

#include "PianoEntryModel.h"

namespace steer::piano {

// Presentation state only. Durable entries and the in-flight message share one row
// identity across commit. A text delta never invalidates historical delegates.
class PianoTimeline : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("Owned by PianoConversation")
    Q_PROPERTY(QVariantList navigation READ navigation NOTIFY navigationChanged)
    Q_PROPERTY(bool reading MEMBER m_reading NOTIFY readingChanged)
    Q_PROPERTY(bool foldWork READ foldWork WRITE setFoldWork NOTIFY foldWorkChanged)

public:
    explicit PianoTimeline(QObject *parent = nullptr);
    [[nodiscard]] int rowCount(const QModelIndex &parent = {}) const override;
    [[nodiscard]] QVariant data(const QModelIndex &idx, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] QVariantList navigation() const;
    [[nodiscard]] bool foldWork() const { return m_foldWork; }
    void setFoldWork(bool enabled);
    [[nodiscard]] QString identity(int row) const;
    [[nodiscard]] qreal estimate(int row) const;
    Q_INVOKABLE QVariantList search(const QString &needle) const;
    Q_INVOKABLE void reveal(int row);
    Q_INVOKABLE void toggle(int row);
    Q_INVOKABLE bool isOpen(const QString &key) const;
    Q_INVOKABLE bool hasOpen(const QString &key) const;
    Q_INVOKABLE void remember(const QString &key, const QString &turn, bool open);
    void sync(const PianoEntryModel &entries, const QVariantMap &live);
    void clearMemory();

signals:
    void navigationChanged();
    void readingChanged();
    void foldWorkChanged();
    void regrouped();
    void memoryCleared();
    void tailUpdated();

private:
    friend class PianoViewport;
    enum class Role : int {
        Kind = static_cast<int>(Qt::UserRole) + 1,
        EntryId,
        Message,
        Text,
        StopReason,
        Live,
        TurnEnd,
        LastAnswer,
        TurnKey,
        WorkHeader,
        WorkSeconds,
        Folded,
        FoldMode,
        Blocks,
        ErrorMessage
    };
    struct Item {
        QString id;
        QString identity;
        QString kind;
        QString text;
        QString reasoning;
        QString stop;
        QString turn;
        QVariantMap message;
        QVariantList blocks;
        bool live = false;
        bool end = false;
        bool last = false;
        bool header = false;
        bool conclusion = false;
        bool folded = false;
        int seconds = -1;
        bool operator==(const Item &) const = default;
    };
    void group(QList<Item> *items, bool busy, bool failed);
    void apply(QList<Item> items);
    void setFolded(const QString &turn, bool folded);
    QList<Item> m_items;
    QVariantList m_navigation;
    QHash<QString, bool> m_folds;
    QHash<QString, QString> m_open;
    QSet<QString> m_touched;
    bool m_reading = false;
    bool m_foldWork = true;
    QString m_anchor;
    qreal m_anchorOffset = 0;
    bool m_busy = false;
    bool m_failed = false;
    quint64 m_revision = 0;
};

}  // namespace steer::piano
