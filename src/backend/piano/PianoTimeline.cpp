#include "PianoTimeline.h"

#include <algorithm>
#include <ranges>

#include "PianoDiff.h"

namespace steer::piano {
namespace {
QVariantList blocksOf(const QVariantMap &message) {
    const QVariant content = message.value(QStringLiteral("content"));
    if (content.typeId() != QMetaType::QString) return content.toList();
    if (content.toString().isEmpty()) return {};
    return {QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                        {QStringLiteral("text"), content}}};
}
}  // namespace

PianoTimeline::PianoTimeline(QObject *parent) : QAbstractListModel(parent) {}

int PianoTimeline::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : static_cast<int>(m_items.size());
}

QHash<int, QByteArray> PianoTimeline::roleNames() const {
    const auto k = [](Role r) { return static_cast<int>(r); };
    return {{k(Role::Kind), "kind"},
            {k(Role::EntryId), "entryId"},
            {k(Role::Message), "message"},
            {k(Role::Text), "text"},
            {k(Role::StopReason), "stopReason"},
            {k(Role::Live), "live"},
            {k(Role::TurnEnd), "turnEnd"},
            {k(Role::LastAnswer), "lastAnswer"},
            {k(Role::TurnKey), "turnKey"},
            {k(Role::WorkHeader), "workHeader"},
            {k(Role::WorkSeconds), "workSeconds"},
            {k(Role::Folded), "folded"},
            {k(Role::FoldMode), "foldMode"},
            {k(Role::Blocks), "blocks"},
            {k(Role::ErrorMessage), "errorMessage"}};
}

QVariant PianoTimeline::data(const QModelIndex &idx, int role) const {
    if (!idx.isValid() || idx.row() >= rowCount()) return {};
    const auto &item = m_items.at(idx.row());
    switch (static_cast<Role>(role)) {
        case Role::Kind:
            return item.kind;
        case Role::EntryId:
            return item.id;
        case Role::Message:
            return item.message;
        case Role::Text:
            return item.text;
        case Role::StopReason:
            return item.stop;
        case Role::Live:
            return item.live;
        case Role::TurnEnd:
            return item.end;
        case Role::LastAnswer:
            return item.last;
        case Role::TurnKey:
            return item.turn;
        case Role::WorkHeader:
            return item.header;
        case Role::WorkSeconds:
            return item.seconds;
        case Role::Folded:
            return item.folded;
        case Role::FoldMode:
            // Atomic role: avoid briefly unloading the live answer when the
            // folded flag and conclusion flag change in the same commit.
            return item.folded ? (item.conclusion ? 1 : 2) : 0;
        case Role::Blocks:
            return item.blocks;
        case Role::ErrorMessage:
            return item.message.value(QStringLiteral("errorMessage")).toString();
        default:
            return {};
    }
}

QVariantList PianoTimeline::navigation() const { return m_navigation; }

QString PianoTimeline::identity(int row) const { return m_items.at(row).identity; }

qreal PianoTimeline::estimate(int row) const {
    const auto &item = m_items.at(row);
    if (item.kind == QLatin1String("pi.tool-result")) return 0;
    if (item.kind == QLatin1String("pi.user")) return 88;
    if (item.kind != QLatin1String("pi.assistant")) return 28;
    if (item.folded && !item.conclusion) return item.header ? 28 : 0;
    return 32 + static_cast<int>(std::min<qsizetype>(item.text.size() / 70, 100)) * 22;
}

QVariantList PianoTimeline::search(const QString &needle) const {
    QVariantList hits;
    if (needle.isEmpty()) return hits;
    for (int i = 0; i < rowCount(); ++i) {
        const auto &item = m_items.at(i);
        if (item.kind == QLatin1String("pi.tool-result")) continue;
        if (item.text.contains(needle, Qt::CaseInsensitive) ||
            item.reasoning.contains(needle, Qt::CaseInsensitive) ||
            item.message.value(QStringLiteral("toolName"))
                .toString()
                .contains(needle, Qt::CaseInsensitive)) {
            hits.append(QVariantMap{{QStringLiteral("row"), i}});
        }
    }
    return hits;
}

void PianoTimeline::clearMemory() {
    m_folds.clear();
    m_open.clear();
    m_touched.clear();
    m_reading = false;
    m_anchor.clear();
    m_revision = 0;
    emit readingChanged();
    emit memoryCleared();
}

void PianoTimeline::setFoldWork(bool enabled) {
    if (enabled == m_foldWork) return;
    m_foldWork = enabled;
    QSet<QString> defaults;
    for (const auto &item : std::as_const(m_items)) {
        if (item.header && !m_folds.contains(item.turn)) defaults.insert(item.turn);
    }
    for (int i = 0; i < rowCount(); ++i) {
        auto &item = m_items[i];
        if (!defaults.contains(item.turn)) continue;
        item.folded = enabled;
        emit dataChanged(index(i), index(i),
                         {static_cast<int>(Role::Folded), static_cast<int>(Role::FoldMode)});
    }
    emit foldWorkChanged();
    emit regrouped();
}

bool PianoTimeline::isOpen(const QString &key) const { return m_open.contains(key); }
bool PianoTimeline::hasOpen(const QString &key) const { return m_touched.contains(key); }

void PianoTimeline::remember(const QString &key, const QString &turn, bool open) {
    m_touched.insert(key);
    if (open)
        m_open.insert(key, turn);
    else
        m_open.remove(key);
}

void PianoTimeline::setFolded(const QString &turn, bool folded) {
    m_folds.insert(turn, folded);
    for (int i = 0; i < rowCount(); ++i) {
        Item &item = m_items[i];
        if (item.turn != turn || item.folded == folded) continue;
        item.folded = folded;
        emit dataChanged(index(i), index(i),
                         {static_cast<int>(Role::Folded), static_cast<int>(Role::FoldMode)});
    }
    emit regrouped();
}

void PianoTimeline::toggle(int row) {
    if (row < 0 || row >= rowCount() || !m_items.at(row).header) return;
    setFolded(m_items.at(row).turn, !m_items.at(row).folded);
}

void PianoTimeline::reveal(int row) {
    if (row >= 0 && row < rowCount() && m_items.at(row).folded)
        setFolded(m_items.at(row).turn, false);
}

void PianoTimeline::sync(const PianoEntryModel &entries, const QVariantMap &live) {
    const bool busy =
        live.contains(QStringLiteral("run")) || live.contains(QStringLiteral("generation"));
    const bool failed = live.contains(QStringLiteral("runFailure"));
    const auto message =
        live.value(QStringLiteral("generation")).toMap().value(QStringLiteral("message")).toMap();
    const bool streaming = !message.isEmpty();
    const bool wasLive = !m_items.isEmpty() && m_items.last().live;
    if (m_revision == entries.revision() && m_busy == busy && m_failed == failed &&
        streaming == wasLive) {
        if (streaming && m_items.last().message != message) {
            auto &tail = m_items.last();
            tail.message = message;
            tail.blocks = blocksOf(message);
            const auto idx = index(rowCount() - 1);
            emit dataChanged(idx, idx,
                             {static_cast<int>(Role::Blocks), static_cast<int>(Role::Message)});
            emit tailUpdated();
        }
        return;
    }
    m_revision = entries.revision();
    m_busy = busy;
    m_failed = failed;
    QList<Item> items;
    items.reserve(entries.count() + 1);
    for (const auto &row : entries.rows()) {
        Item item;
        item.id = row.entryId;
        item.kind = row.kind;
        item.text = row.text;
        item.reasoning = row.reasoning;
        item.stop = row.stopReason;
        item.message = row.message;
        if (row.kind == QLatin1String("pi.assistant")) item.blocks = blocksOf(row.message);
        items.append(std::move(item));
    }
    if (streaming) {
        Item tail;
        tail.id = QStringLiteral("live:") + (items.isEmpty() ? QString() : items.last().id);
        tail.kind = QStringLiteral("pi.assistant");
        tail.message = message;
        tail.blocks = blocksOf(message);
        tail.live = true;
        items.append(std::move(tail));
    }
    group(&items, busy, failed);
    apply(std::move(items));
}

void PianoTimeline::group(QList<Item> *items, bool busy, bool failed) {
    QVariantList nav;
    int lastAnswer = -1;
    const int size = static_cast<int>(items->size());
    for (int start = 0; start < size;) {
        const auto &input = items->at(start);
        int next = start + 1;
        while (next < size && items->at(next).kind != QLatin1String("pi.user") &&
               items->at(next).kind != QLatin1String("pi.reset"))
            ++next;
        const bool running = next == size && busy;
        bool abnormal = next == size && failed;
        int first = -1;
        int last = -1;
        QString preview;
        for (int i = start; i < next; ++i) {
            auto &item = (*items)[i];
            if (item.kind != QLatin1String("pi.assistant")) continue;
            if (first < 0) first = i;
            last = i;
            item.turn = input.id;
            if (preview.isEmpty()) preview = item.text.left(320);
            abnormal |=
                item.stop == QLatin1String("error") || item.stop == QLatin1String("aborted");
        }
        if (input.kind == QLatin1String("pi.user")) {
            nav.append(QVariantMap{{QStringLiteral("rowIndex"), start},
                                   {QStringLiteral("rowId"), input.id},
                                   {QStringLiteral("userText"), input.text.left(320)},
                                   {QStringLiteral("assistantText"), preview},
                                   {QStringLiteral("running"), running}});
        }
        if (last >= 0) {
            lastAnswer = last;
            auto &answer = (*items)[last];
            answer.end = !running;
            answer.conclusion = !answer.text.isEmpty() && answer.stop == QLatin1String("stop");
            const bool work = first != last || !answer.reasoning.isEmpty();
            if (!running && !abnormal && answer.conclusion && work) {
                auto &head = (*items)[first];
                head.header = true;
                const auto begin = input.message.value(QStringLiteral("timestamp")).toLongLong();
                const auto end = answer.message.value(QStringLiteral("timestamp")).toLongLong();
                if (begin > 0 && end >= begin)
                    head.seconds = static_cast<int>((end - begin) / 1000);
                if (!m_folds.contains(input.id) && !m_open.key(input.id).isEmpty())
                    m_folds.insert(input.id, false);
                for (int i = first; i <= last; ++i)
                    (*items)[i].folded = m_folds.value(input.id, m_foldWork);
            }
        }
        start = next;
    }
    if (lastAnswer >= 0) (*items)[lastAnswer].last = true;
    if (nav != m_navigation) {
        m_navigation = nav;
        emit navigationChanged();
    }
}

void PianoTimeline::apply(QList<Item> items) {
    QList<QString> before;
    QList<QString> after;
    for (const auto &item : std::as_const(m_items)) before.append(item.id);
    for (const auto &item : std::as_const(items)) after.append(item.id);
    // Match the first new assistant record after the previous durable tail.
    if (!before.isEmpty() && m_items.last().live) {
        const int prev =
            before.size() > 1 ? static_cast<int>(after.indexOf(before.at(before.size() - 2))) : -1;
        if ((prev >= 0 || before.size() == 1) && prev + 1 < items.size() &&
            items.at(prev + 1).kind == QLatin1String("pi.assistant"))
            before.last() = items.at(prev + 1).id;
    }
    const auto plan = pianoDiffById(before, after);
    for (auto &item : items) item.identity = item.id;
    for (const auto &match : plan.matched)
        items[match.second].identity = m_items.at(match.first).identity;
    const auto removals = pianoGroupRanges(plan.removedOld);
    for (const PianoRange &removal : std::views::reverse(removals)) {
        beginRemoveRows({}, removal.first, removal.last);
        m_items.remove(removal.first, removal.last - removal.first + 1);
        endRemoveRows();
    }
    for (const auto &range : pianoGroupRanges(plan.insertedNew)) {
        beginInsertRows({}, range.first, range.last);
        for (int i = range.first; i <= range.last; ++i) m_items.insert(i, items.at(i));
        endInsertRows();
    }
    for (const auto &match : plan.matched) {
        const int i = match.second;
        if (m_items.at(i) == items.at(i)) continue;
        m_items[i] = items.at(i);
        emit dataChanged(index(i), index(i));
    }
    emit regrouped();
}
}  // namespace steer::piano
