#include "PianoInboxModel.h"

#include <QModelIndex>
#include <QStringList>
#include <algorithm>

#include "PianoDiff.h"

namespace steer::piano {
namespace {

const QStringList &keys() {
    static const QStringList kKeys = {
        QStringLiteral("submissionId"), QStringLiteral("mode"),      QStringLiteral("text"),
        QStringLiteral("hasImages"),    QStringLiteral("entryKind"), QStringLiteral("summary"),
    };
    return kKeys;
}

// content：字符串（user 输入常态）或块数组（Text | Image）。
void collectInput(const QVariant &content, QString *text, bool *hasImages, QVariantList *images) {
    if (content.typeId() == QMetaType::QString) {
        *text = content.toString();
        return;
    }
    const QVariantList blocks = content.toList();
    for (const QVariant &blockValue : blocks) {
        const QVariantMap block = blockValue.toMap();
        const QString type = block.value(QStringLiteral("type")).toString();
        if (type == QLatin1String("text")) {
            if (!text->isEmpty()) text->append(QLatin1Char('\n'));
            text->append(block.value(QStringLiteral("text")).toString());
        } else if (type == QLatin1String("image")) {
            *hasImages = true;
            if (images == nullptr) continue;
            QString data = block.value(QStringLiteral("data")).toString();
            if (data.isEmpty()) data = block.value(QStringLiteral("dataBase64")).toString();
            QString mime = block.value(QStringLiteral("mimeType")).toString();
            if (mime.isEmpty()) mime = QStringLiteral("image/png");
            images->append(QVariantMap{{QStringLiteral("dataBase64"), data},
                                       {QStringLiteral("mimeType"), mime}});
        }
    }
}

[[nodiscard]] QList<QString> sortedIds(const QList<PianoInboxModel::Row> &rows) {
    QList<QString> ids;
    ids.reserve(rows.size());
    for (const PianoInboxModel::Row &row : rows) ids.append(row.submissionId);
    std::sort(ids.begin(), ids.end());
    return ids;
}

}  // namespace

PianoInboxModel::PianoInboxModel(QObject *parent) : QAbstractListModel(parent) {}

int PianoInboxModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_rows.size());
}

int PianoInboxModel::count() const { return static_cast<int>(m_rows.size()); }

QStringList PianoInboxModel::submissionIds() const {
    QStringList ids;
    ids.reserve(m_rows.size());
    for (const Row &row : m_rows) ids.append(row.submissionId);
    return ids;
}

namespace {
// 按 submissionId 找行（队列行数很小，线性查找）。
const PianoInboxModel::Row *rowById(const QList<PianoInboxModel::Row> &rows,
                                    const QString &submissionId) {
    for (const PianoInboxModel::Row &row : rows) {
        if (row.submissionId == submissionId) return &row;
    }
    return nullptr;
}
}  // namespace

QString PianoInboxModel::textOf(const QString &submissionId) const {
    const Row *row = rowById(m_rows, submissionId);
    return row != nullptr ? row->text : QString();
}

QString PianoInboxModel::modeOf(const QString &submissionId) const {
    const Row *row = rowById(m_rows, submissionId);
    return row != nullptr ? row->mode : QString();
}

bool PianoInboxModel::hasImagesOf(const QString &submissionId) const {
    const Row *row = rowById(m_rows, submissionId);
    return row != nullptr && row->hasImages;
}

QVariantList PianoInboxModel::imagesOf(const QString &submissionId) const {
    const Row *row = rowById(m_rows, submissionId);
    return row != nullptr ? row->images : QVariantList{};
}

QString PianoInboxModel::entryKindOf(const QString &submissionId) const {
    const Row *row = rowById(m_rows, submissionId);
    return row != nullptr ? row->entryKind : QString();
}

QString PianoInboxModel::summaryOf(const QString &submissionId) const {
    const Row *row = rowById(m_rows, submissionId);
    return row != nullptr ? row->summary : QString();
}

QVariant PianoInboxModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const Row &row = m_rows.at(index.row());
    switch (role) {
        case static_cast<int>(Role::SubmissionIdRole):
            return row.submissionId;
        case static_cast<int>(Role::ModeRole):
            return row.mode;
        case static_cast<int>(Role::TextRole):
            return row.text;
        case static_cast<int>(Role::HasImagesRole):
            return row.hasImages;
        case static_cast<int>(Role::EntryKindRole):
            return row.entryKind;
        case static_cast<int>(Role::SummaryRole):
            return row.summary;
        default:
            return {};
    }
}

QHash<int, QByteArray> PianoInboxModel::roleNames() const {
    QHash<int, QByteArray> out;
    const QStringList &ks = keys();
    for (qsizetype i = 0; i < ks.size(); ++i)
        out.insert(static_cast<int>(Qt::UserRole) + static_cast<int>(i) + 1, ks.at(i).toUtf8());
    return out;
}

PianoInboxModel::Row PianoInboxModel::rowFromItem(const QVariantMap &item) {
    Row row;
    row.submissionId = pianoIdToString(item.value(QStringLiteral("id")).toDouble());
    row.mode = item.value(QStringLiteral("mode")).toString();
    collectInput(item.value(QStringLiteral("content")), &row.text, &row.hasImages, &row.images);
    // write 条目（上下文写入：排队的 reset / 压缩摘要）携带 entry 草稿
    //（{ kind, data?, model?, head? }）：kind 原词进 EntryKindRole；pi.reset 的
    // handoff 以 user 消息随 entry.model 携带（durable harness.reset 的写入形状），
    // 作人话摘要，其余 kind 摘要留空。
    if (row.mode == QLatin1String("write")) {
        const QVariantMap entry = item.value(QStringLiteral("entry")).toMap();
        row.entryKind = entry.value(QStringLiteral("kind")).toString();
        if (row.entryKind == QLatin1String("pi.reset")) {
            const QVariantList model = entry.value(QStringLiteral("model")).toList();
            for (const QVariant &messageValue : model) {
                const QVariantMap message = messageValue.toMap();
                if (message.value(QStringLiteral("role")).toString() != QLatin1String("user"))
                    continue;
                QString handoff;
                bool ignoredImages = false;
                collectInput(message.value(QStringLiteral("content")), &handoff, &ignoredImages,
                             nullptr);
                row.summary = handoff;
                break;
            }
        }
    }
    return row;
}

void PianoInboxModel::sync(const QVariantList &items) {
    QList<Row> newRows;
    newRows.reserve(items.size());
    for (const QVariant &item : items) newRows.append(rowFromItem(item.toMap()));
    if (m_rows == newRows) return;
    bool sameOrder = m_rows.size() == newRows.size();
    for (int i = 0; sameOrder && i < m_rows.size(); ++i)
        sameOrder = m_rows.at(i).submissionId == newRows.at(i).submissionId;
    if (sameOrder) {
        for (int i = 0; i < m_rows.size(); ++i) {
            if (m_rows.at(i) == newRows.at(i)) continue;
            m_rows[i] = newRows.at(i);
            emit dataChanged(index(i), index(i));
        }
        return;
    }
    const bool sameMultiset =
        m_rows.size() == newRows.size() && sortedIds(m_rows) == sortedIds(newRows);
    if (!sameMultiset) {
        applyDiff(newRows);
        return;
    }
    QHash<QString, Row> oldById;
    for (const Row &row : std::as_const(m_rows)) oldById.insert(row.submissionId, row);
    applyReorder(newRows);
    for (int i = 0; i < m_rows.size(); ++i) {
        if (oldById.value(m_rows.at(i).submissionId) == m_rows.at(i)) continue;
        emit dataChanged(index(i), index(i));
    }
}

// 同一多重集的顺序变化：优先识别「单段连续块移动」发 rowsMoved（durable 的
// InboxEdit.move 即此形），任意重排退化为 layoutChanged（视图整体重取）。
void PianoInboxModel::applyReorder(const QList<Row> &newRows) {
    const int n = static_cast<int>(newRows.size());

    int a = 0;
    while (a < n && m_rows.at(a) == newRows.at(a))
        ++a;  // 注意：Row 相等含内容，挪动过的行内容相同、id 不同
    int b = n - 1;
    while (b >= 0 && m_rows.at(b) == newRows.at(b)) --b;

    // 按块长升序枚举被移块 [s..e]（窗口内坐标）与插入位 p（块移除后的窗口坐标），
    // 命中且能表达成 Qt rowsMoved（目标不在 [first, last+1]）即发移动。
    const int window = b - a + 1;
    for (int length = 1; length <= window; ++length) {
        for (int s = a; s + length - 1 <= b; ++s) {
            const int e = s + length - 1;
            QList<Row> reduced = m_rows.mid(a, window);
            for (int r = e - a; r >= s - a; --r) reduced.removeAt(r);
            for (int p = 0; p <= reduced.size(); ++p) {
                QList<Row> candidate = reduced;
                for (int k = 0; k < length; ++k) candidate.insert(p + k, m_rows.at(s + k));
                const bool matches =
                    std::equal(candidate.cbegin(), candidate.cend(), newRows.cbegin() + a);
                if (!matches) continue;
                const int first = s;
                const int last = e;
                // 插入位（块移除后的坐标）用于重排结果；beginMoveRows 的
                // destinationChild 是原序列坐标系：上移时两者相同，下移时 Qt 以
                // 「放在 destinationChild 之前」解释，须再加块长（[A,B,C] 把 A
                // 挪到末尾：插入位 2，Qt 要 3）——否则持久索引按 [B,A,C] 改挂
                const int insertAt = a + p;
                const int destinationChild = p > s - a ? insertAt + length : insertAt;
                const bool qtExpressible = destinationChild < first || destinationChild > last + 1;
                if (!qtExpressible) continue;
                QList<Row> reordered = m_rows;
                for (int r = e; r >= s; --r) reordered.removeAt(r);
                for (int k = 0; k < length; ++k) reordered.insert(insertAt + k, m_rows.at(s + k));
                beginMoveRows(QModelIndex(), first, last, QModelIndex(), destinationChild);
                m_rows = reordered;
                endMoveRows();
                return;
            }
        }
    }

    // 任意重排：layoutChanged（持久索引逐一改挂到新位置）。
    QHash<QString, int> newpos;
    for (int i = 0; i < n; ++i) newpos.insert(newRows.at(i).submissionId, i);
    const QList<Row> oldRows = m_rows;
    const QModelIndexList oldIndexes = persistentIndexList();
    layoutAboutToBeChanged();
    m_rows = newRows;
    for (const QModelIndex &old : oldIndexes) {
        if (old.row() < 0 || old.row() >= oldRows.size()) continue;
        const QString id = oldRows.at(old.row()).submissionId;
        changePersistentIndex(old, index(newpos.value(id, old.row())));
    }
    layoutChanged();
}

// 有增删：LCS 计划保守应用（删 → 插 → 匹配行内容变化 dataChanged）。
void PianoInboxModel::applyDiff(const QList<Row> &newRows) {
    QList<QString> oldIds;
    oldIds.reserve(m_rows.size());
    for (const Row &row : m_rows) oldIds.append(row.submissionId);
    QList<QString> newIds;
    newIds.reserve(newRows.size());
    for (const Row &row : newRows) newIds.append(row.submissionId);

    const PianoDiffPlan plan = pianoDiffById(oldIds, newIds);
    const QList<Row> oldRows = m_rows;

    int removed = 0;
    for (const PianoRange &range : pianoGroupRanges(plan.removedOld)) {
        const int first = range.first - removed;
        const int last = range.last - removed;
        beginRemoveRows(QModelIndex(), first, last);
        for (int r = last; r >= first; --r) m_rows.removeAt(r);
        endRemoveRows();
        removed += last - first + 1;
    }

    int inserted = 0;
    for (const PianoRange &range : pianoGroupRanges(plan.insertedNew)) {
        const int first = range.first - inserted;
        const int last = range.last - inserted;
        beginInsertRows(QModelIndex(), first, last);
        for (int r = first; r <= last; ++r) m_rows.insert(r, newRows.at(r));
        endInsertRows();
        inserted += last - first + 1;
    }

    for (const auto &pair : plan.matched) {
        if (oldRows.at(pair.first) == newRows.at(pair.second)) continue;
        m_rows[pair.second] = newRows.at(pair.second);             // 同 id 行内容更新
        emit dataChanged(index(pair.second), index(pair.second));  // 保守：整行重取
    }

    if (oldRows.size() != m_rows.size()) emit countChanged();
}

}  // namespace steer::piano
