#include "PianoViewport.h"

#include <QScopedValueRollback>
#include <algorithm>
#include <ranges>

#include "PianoDiff.h"

namespace steer::piano {
namespace {
constexpr int kRow = Qt::UserRole + 100;
constexpr int kY = kRow + 1;
constexpr int kKey = kY + 1;
}  // namespace

PianoViewport::PianoViewport(QObject *parent) : QAbstractListModel(parent) {}
PianoTimeline *PianoViewport::source() const { return m_source.data(); }

void PianoViewport::setSource(PianoTimeline *source) {
    if (source == m_source) return;
    if (m_source) disconnect(m_source, nullptr, this, nullptr);
    beginResetModel();
    m_source = source;
    m_follow = !source || !source->m_reading;
    m_top = 0;
    m_heights.clear();
    m_visible.clear();
    m_keys.clear();
    m_positions = {0};
    endResetModel();
    if (source) {
        connect(source, &PianoTimeline::regrouped, this, &PianoViewport::rebuild);
        connect(source, &PianoTimeline::tailUpdated, this, &PianoViewport::updateTail);
        connect(source, &QObject::destroyed, this, &PianoViewport::rebuild);
    }
    emit sourceChanged();
    rebuild();
}

int PianoViewport::count() const { return static_cast<int>(m_keys.size()); }
int PianoViewport::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : static_cast<int>(m_visible.size());
}
qreal PianoViewport::extent() const { return m_extent; }
qreal PianoViewport::position(int row) const { return m_positions.value(row, m_extent); }
int PianoViewport::rowAt(qreal y) const {
    if (m_keys.isEmpty()) return -1;
    const auto it = std::upper_bound(m_positions.cbegin(), m_positions.cend(), y);
    return std::clamp(static_cast<int>(it - m_positions.cbegin()) - 1, 0, count() - 1);
}
int PianoViewport::localRow(int row) const {
    for (int i = 0; i < rowCount(); ++i) {
        if (m_visible.at(i).row == row) return i;
    }
    return -1;
}
QHash<int, QByteArray> PianoViewport::roleNames() const {
    auto roles = m_source ? m_source->roleNames() : QHash<int, QByteArray>{};
    roles.insert(kRow, "sourceRow");
    roles.insert(kY, "rowY");
    roles.insert(kKey, "stableKey");
    return roles;
}
QVariant PianoViewport::data(const QModelIndex &idx, int role) const {
    if (!m_source || !idx.isValid() || idx.row() >= rowCount()) return {};
    const auto &slot = m_visible.at(idx.row());
    if (role == kRow) return slot.row;
    if (role == kY) return slot.y;
    if (role == kKey) return slot.key;
    return m_source->data(m_source->index(slot.row), role);
}

void PianoViewport::updateTail() {
    const int i = localRow(count() - 1);
    if (i < 0) return;
    emit dataChanged(index(i), index(i),
                     {static_cast<int>(PianoTimeline::Role::Blocks),
                      static_cast<int>(PianoTimeline::Role::Message)});
}

void PianoViewport::rebuild() {
    const int anchor = rowAt(m_top);
    const auto key = m_keys.value(anchor);
    const qreal delta = m_top - position(anchor);
    m_keys.clear();
    m_positions = {0};
    qreal y = 0;
    const int n = m_source ? m_source->rowCount() : 0;
    for (int row = 0; row < n; ++row) {
        const auto id = m_source->identity(row);
        if (!m_follow && id == key) m_top = y + delta;
        if (!m_follow && key.isEmpty() && id == m_source->m_anchor)
            m_top = y + m_source->m_anchorOffset;
        m_keys.append(id);
        const auto estimate = m_source->estimate(row);
        if (estimate > 0) y += m_heights.value(id, estimate);
        m_positions.append(y);
    }
    m_content = true;
    emit countChanged();
    refresh();
}

void PianoViewport::view(qreal top, qreal height, bool follow) {
    if (m_refreshing) return;
    m_top = top;
    m_height = std::max(0.0, height);
    m_follow = follow;
    refresh();
}

void PianoViewport::measure(int row, const QString &key, qreal height) {
    if (row < 0 || row >= count() || m_keys.at(row) != key || height <= 0) return;
    const qreal h = std::ceil(height);
    m_heights.insert(key, h);
    const qreal delta = h - (position(row + 1) - position(row));
    if (qFuzzyIsNull(delta)) return;
    if (!m_follow && position(row + 1) <= m_top) m_top += delta;
    for (int i = row + 1; i <= count(); ++i) m_positions[i] += delta;
    refresh();
}

void PianoViewport::refresh() {
    m_dirty = true;
    if (m_refreshing) return;
    QScopedValueRollback<bool> guard(m_refreshing, true);
    // Delegate construction can report new sizes synchronously. Drain them before
    // paint without entering another beginInsertRows while one is in progress.
    while (m_dirty) {
        m_dirty = false;
        const qreal bottom = std::max(0.0, m_positions.last() - m_height);
        m_top = m_follow ? bottom : std::clamp(m_top, 0.0, bottom);
        updateWindow(std::exchange(m_content, false));
    }
    if (m_extent != m_positions.last()) {
        m_extent = m_positions.last();
        emit extentChanged();
    }
    if (m_source && !m_follow && count() > 0 && m_height > 0) {
        const int anchor = rowAt(m_top);
        m_source->m_anchor = m_keys.at(anchor);
        m_source->m_anchorOffset = m_top - position(anchor);
    }
    emit align(m_top);
}

void PianoViewport::updateWindow(bool content) {
    QList<Slot> next;
    if (m_height > 0 && count() > 0) {
        const qreal buffer = std::max(200.0, m_height * 0.3);
        const int first = rowAt(std::max(0.0, m_top - buffer));
        const int last = rowAt(m_top + m_height + buffer);
        for (int i = first; i <= last; ++i) {
            if (position(i + 1) > position(i)) next.append({m_keys.at(i), i, position(i)});
        }
    }
    reconcile(next, content);
}

void PianoViewport::reconcile(const QList<Slot> &next, bool content) {
    QList<QString> oldIds;
    QList<QString> newIds;
    for (const auto &slot : std::as_const(m_visible)) oldIds.append(slot.key);
    for (const auto &slot : next) newIds.append(slot.key);
    const auto plan = pianoDiffById(oldIds, newIds);
    const auto removals = pianoGroupRanges(plan.removedOld);
    for (const PianoRange &removal : std::views::reverse(removals)) {
        beginRemoveRows({}, removal.first, removal.last);
        m_visible.remove(removal.first, removal.last - removal.first + 1);
        endRemoveRows();
    }
    for (const auto &range : pianoGroupRanges(plan.insertedNew)) {
        beginInsertRows({}, range.first, range.last);
        for (int i = range.first; i <= range.last; ++i) m_visible.insert(i, next.at(i));
        endInsertRows();
    }
    for (const auto &pair : plan.matched) {
        const int i = pair.second;
        const bool moved = m_visible.at(i).y != next.at(i).y;
        m_visible[i] = next.at(i);
        if (content) {
            auto roles = roleNames().keys();
            roles.removeAll(static_cast<int>(PianoTimeline::Role::Kind));
            emit dataChanged(index(i), index(i), roles);
        } else if (moved) {
            emit dataChanged(index(i), index(i), {kY});
        }
    }
}
}  // namespace steer::piano
