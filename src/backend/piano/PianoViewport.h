#pragma once

#include <QPointer>

#include "PianoTimeline.h"

namespace steer::piano {

// One instance per view. Only the buffered interval is exposed to Qt Quick.
class PianoViewport : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(steer::piano::PianoTimeline *source READ source WRITE setSource NOTIFY sourceChanged)
    Q_PROPERTY(qreal extent READ extent NOTIFY extentChanged)
    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    explicit PianoViewport(QObject *parent = nullptr);
    PianoTimeline *source() const;
    void setSource(PianoTimeline *source);
    [[nodiscard]] int rowCount(const QModelIndex &parent = {}) const override;
    [[nodiscard]] QVariant data(const QModelIndex &idx, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] qreal extent() const;
    [[nodiscard]] int count() const;
    Q_INVOKABLE qreal position(int row) const;
    Q_INVOKABLE int rowAt(qreal y) const;
    Q_INVOKABLE int localRow(int row) const;
    Q_INVOKABLE void view(qreal top, qreal height, bool follow);
    Q_INVOKABLE void measure(int row, const QString &key, qreal height);

signals:
    void sourceChanged();
    void countChanged();
    void extentChanged();
    void align(qreal top);

private:
    struct Slot {
        QString key;
        int row = 0;
        qreal y = 0;
    };
    void rebuild();
    void refresh();
    void updateWindow(bool content);
    void reconcile(const QList<Slot> &next, bool content);
    void updateTail();
    QPointer<PianoTimeline> m_source;
    QList<Slot> m_visible;
    QList<QString> m_keys;
    QList<qreal> m_positions{0};
    QHash<QString, qreal> m_heights;
    qreal m_top = 0;
    qreal m_height = 0;
    qreal m_extent = 0;
    bool m_follow = true;
    bool m_refreshing = false;
    bool m_dirty = false;
    bool m_content = false;
};

}  // namespace steer::piano
