#include "PianoEntryModel.h"

#include <QModelIndex>
#include <QStringList>

#include "PianoDiff.h"

namespace steer::piano {
namespace {

const QStringList &keys() {
    static const QStringList kKeys = {
        QStringLiteral("entryId"),   QStringLiteral("kind"),       QStringLiteral("message"),
        QStringLiteral("role"),      QStringLiteral("text"),       QStringLiteral("reasoning"),
        QStringLiteral("toolCalls"), QStringLiteral("toolCallId"), QStringLiteral("toolName"),
        QStringLiteral("isError"),   QStringLiteral("stopReason"), QStringLiteral("hasImages"),
    };
    return kKeys;
}

// content：字符串（user 常态）或块数组（Text | Thinking | ToolCall | Image）。
void collectContent(const QVariant &content, QString *text, QString *reasoning,
                    QVariantList *toolCalls, bool *hasImages) {
    if (content.typeId() == QMetaType::QString) {
        if (text != nullptr) *text = content.toString();
        return;
    }
    const QVariantList blocks = content.toList();
    for (const QVariant &blockValue : blocks) {
        const QVariantMap block = blockValue.toMap();
        const QString type = block.value(QStringLiteral("type")).toString();
        if (type == QLatin1String("text")) {
            if (text != nullptr && !text->isEmpty()) text->append(QLatin1Char('\n'));
            if (text != nullptr) text->append(block.value(QStringLiteral("text")).toString());
        } else if (type == QLatin1String("thinking")) {
            if (reasoning != nullptr && !reasoning->isEmpty()) reasoning->append(QLatin1Char('\n'));
            if (reasoning != nullptr)
                reasoning->append(block.value(QStringLiteral("thinking")).toString());
        } else if (type == QLatin1String("toolCall")) {
            if (toolCalls != nullptr)
                toolCalls->append(QVariantMap{
                    {QStringLiteral("callId"), block.value(QStringLiteral("id"))},
                    {QStringLiteral("name"), block.value(QStringLiteral("name"))},
                    {QStringLiteral("arguments"), block.value(QStringLiteral("arguments"))},
                });
        } else if (type == QLatin1String("image")) {
            if (hasImages != nullptr) *hasImages = true;
        }
    }
}

}  // namespace

PianoEntryModel::PianoEntryModel(QObject *parent) : QAbstractListModel(parent) {}

int PianoEntryModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_rows.size());
}

int PianoEntryModel::count() const { return static_cast<int>(m_rows.size()); }

QVariant PianoEntryModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const Row &row = m_rows.at(index.row());
    switch (role) {
        case static_cast<int>(Role::EntryIdRole):
            return row.entryId;
        case static_cast<int>(Role::KindRole):
            return row.kind;
        case static_cast<int>(Role::MessageRole):
            return row.message;
        case static_cast<int>(Role::RoleRole):
            return row.role;
        case static_cast<int>(Role::TextRole):
            return row.text;
        case static_cast<int>(Role::ReasoningRole):
            return row.reasoning;
        case static_cast<int>(Role::ToolCallsRole):
            return row.toolCalls;
        case static_cast<int>(Role::ToolCallIdRole):
            return row.toolCallId;
        case static_cast<int>(Role::ToolNameRole):
            return row.toolName;
        case static_cast<int>(Role::IsErrorRole):
            return row.isError;
        case static_cast<int>(Role::StopReasonRole):
            return row.stopReason;
        case static_cast<int>(Role::HasImagesRole):
            return row.hasImages;
        default:
            return {};
    }
}

QHash<int, QByteArray> PianoEntryModel::roleNames() const {
    QHash<int, QByteArray> out;
    const QStringList &ks = keys();
    for (qsizetype i = 0; i < ks.size(); ++i)
        out.insert(static_cast<int>(Qt::UserRole) + static_cast<int>(i) + 1, ks.at(i).toUtf8());
    return out;
}

PianoEntryModel::Row PianoEntryModel::rowFromEntry(const QVariantMap &entry) {
    Row row;
    row.entryId = pianoIdToString(entry.value(QStringLiteral("id")).toDouble());
    row.kind = entry.value(QStringLiteral("kind")).toString();
    const QVariant head = entry.value(QStringLiteral("head"));
    row.contextBoundary = (head.isValid() && !head.isNull()) ||
                          !entry.value(QStringLiteral("edits")).toList().isEmpty() ||
                          row.kind == QLatin1String("pi.reset") ||
                          row.kind == QLatin1String("pi.compaction");
    const QVariantList model = entry.value(QStringLiteral("model")).toList();
    if (!model.isEmpty()) row.message = model.first().toMap();
    row.role = row.message.value(QStringLiteral("role")).toString();
    if (row.role == QLatin1String("toolResult")) {
        row.toolCallId = row.message.value(QStringLiteral("toolCallId")).toString();
        row.toolName = row.message.value(QStringLiteral("toolName")).toString();
        row.isError = row.message.value(QStringLiteral("isError")).toBool();
        collectContent(row.message.value(QStringLiteral("content")), nullptr, nullptr, nullptr,
                       &row.hasImages);
    } else {
        collectContent(row.message.value(QStringLiteral("content")), &row.text, &row.reasoning,
                       &row.toolCalls, &row.hasImages);
        if (row.role == QLatin1String("assistant"))
            row.stopReason = row.message.value(QStringLiteral("stopReason")).toString();
    }
    return row;
}

void PianoEntryModel::sync(const QVariantList &window) { sync(window, m_earlier); }

void PianoEntryModel::sync(const QVariantList &window, const QVariantList &earlier) {
    if (m_window == window && m_earlier == earlier) return;
    m_window = window;
    m_earlier = earlier;
    resync();
}

void PianoEntryModel::setEarlier(const QVariantList &earlier) {
    if (m_earlier == earlier) return;
    m_earlier = earlier;
    resync();
}

void PianoEntryModel::resync() {
    ++m_revision;
    QList<Row> newRows;
    newRows.reserve(m_earlier.size() + m_window.size());
    for (const QVariant &entry : m_earlier) newRows.append(rowFromEntry(entry.toMap()));
    for (const QVariant &entry : m_window) newRows.append(rowFromEntry(entry.toMap()));

    QList<QString> oldIds;
    oldIds.reserve(m_rows.size());
    for (const Row &row : m_rows) oldIds.append(row.entryId);
    QList<QString> newIds;
    newIds.reserve(newRows.size());
    for (const Row &row : newRows) newIds.append(row.entryId);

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

    for (const PianoRange &range : pianoGroupRanges(plan.insertedNew)) {
        const int first = range.first;
        const int last = range.last;
        beginInsertRows(QModelIndex(), first, last);
        for (int r = first; r <= last; ++r) m_rows.insert(r, newRows.at(r));
        endInsertRows();
    }

    for (const auto &pair : plan.matched) {
        if (oldRows.at(pair.first) == newRows.at(pair.second)) continue;
        m_rows[pair.second] = newRows.at(pair.second);  // 同 id 行内容更新（流式转录后重同步）
        const QModelIndex left = index(pair.second);
        const QModelIndex right = index(pair.second);
        emit dataChanged(left, right);  // 保守：不细列角色，视图整行重取
    }

    if (oldRows.size() != m_rows.size()) emit countChanged();
}

}  // namespace steer::piano
