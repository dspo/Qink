#include "PianoToolCallModel.h"

#include <QModelIndex>
#include <QStringList>
#include <utility>

#include "PianoDiff.h"

namespace steer::piano {
namespace {

const QStringList &keys() {
    static const QStringList kKeys = {
        QStringLiteral("callId"),         QStringLiteral("name"),
        QStringLiteral("arguments"),      QStringLiteral("status"),
        QStringLiteral("output"),         QStringLiteral("isError"),
        QStringLiteral("hasResult"),      QStringLiteral("resultText"),
        QStringLiteral("resultImages"),   QStringLiteral("details"),
        QStringLiteral("entryId"),        QStringLiteral("resultEntryId"),
        QStringLiteral("argumentsError"),
    };
    return kKeys;
}

// 结果 content 的 text 块拼接与 image 块收集（image 块原样透传，不转译字段）。
void collectResultContent(const QVariantMap &message, QString *text, QVariantList *images) {
    const QVariantList blocks = message.value(QStringLiteral("content")).toList();
    for (const QVariant &blockValue : blocks) {
        const QVariantMap block = blockValue.toMap();
        const QString type = block.value(QStringLiteral("type")).toString();
        if (type == QLatin1String("text")) {
            if (!text->isEmpty()) text->append(QLatin1Char('\n'));
            text->append(block.value(QStringLiteral("text")).toString());
        } else if (type == QLatin1String("image")) {
            images->append(block);
        }
    }
}

}  // namespace

PianoToolCallModel::PianoToolCallModel(QObject *parent) : QAbstractListModel(parent) {}

int PianoToolCallModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_rows.size());
}

int PianoToolCallModel::count() const { return static_cast<int>(m_rows.size()); }

int PianoToolCallModel::rowOf(const QString &callId) const {
    for (int row = 0; row < m_rows.size(); ++row) {
        if (m_rows.at(row).callId == callId) return row;
    }
    return -1;
}

const PianoToolCallModel::Row &PianoToolCallModel::rowAt(int row) const {
    static const Row kEmpty;
    if (row < 0 || row >= m_rows.size()) return kEmpty;
    return m_rows.at(row);
}

QVariant PianoToolCallModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const Row &row = m_rows.at(index.row());
    switch (role) {
        case static_cast<int>(Role::CallIdRole):
            return row.callId;
        case static_cast<int>(Role::NameRole):
            return row.name;
        case static_cast<int>(Role::ArgumentsRole):
            return row.arguments;
        case static_cast<int>(Role::StatusRole):
            return row.status;
        case static_cast<int>(Role::OutputRole):
            return row.output;
        case static_cast<int>(Role::IsErrorRole):
            return row.isError;
        case static_cast<int>(Role::HasResultRole):
            return row.hasResult;
        case static_cast<int>(Role::ResultTextRole):
            return row.resultText;
        case static_cast<int>(Role::ResultImagesRole):
            return row.resultImages;
        case static_cast<int>(Role::DetailsRole):
            return row.details;
        case static_cast<int>(Role::EntryIdRole):
            return row.entryId;
        case static_cast<int>(Role::ResultEntryIdRole):
            return row.resultEntryId;
        case static_cast<int>(Role::ArgumentsErrorRole):
            return row.argumentsError;
        default:
            return {};
    }
}

QHash<int, QByteArray> PianoToolCallModel::roleNames() const {
    QHash<int, QByteArray> out;
    const QStringList &ks = keys();
    for (qsizetype i = 0; i < ks.size(); ++i)
        out.insert(static_cast<int>(Qt::UserRole) + static_cast<int>(i) + 1, ks.at(i).toUtf8());
    return out;
}

void PianoToolCallModel::rebuild(const QVariantList &entries, const QVariantMap &live) {
    const auto tail =
        live.value(QStringLiteral("generation")).toMap().value(QStringLiteral("message")).toMap();
    QVariantList calls;
    if (tail.value(QStringLiteral("role")).toString() == QLatin1String("assistant")) {
        const auto content = tail.value(QStringLiteral("content")).toList();
        for (const auto &block : content) {
            if (block.toMap().value(QStringLiteral("type")).toString() == QLatin1String("toolCall"))
                calls.append(block);
        }
    }
    const auto toolSlots = live.value(QStringLiteral("tools")).toList();
    if (entries == m_entries && calls == m_liveCalls && m_slots == toolSlots) return;
    m_entries = entries;
    m_liveCalls = calls;
    m_slots = toolSlots;
    QList<Row> newRows;
    // 行下标表（QList 追加会重分配，不能存 Row 指针）；callId 以首见为准。
    QHash<QString, int> rowAtByCallId;

    // 一遍转录：assistant 条目产行，tool-result 条目按 toolCallId 并入。
    for (const QVariant &entryValue : entries) {
        const QVariantMap entry = entryValue.toMap();
        const QString entryId = pianoIdToString(entry.value(QStringLiteral("id")).toDouble());
        const QVariantList model = entry.value(QStringLiteral("model")).toList();
        if (model.isEmpty()) continue;
        const QVariantMap message = model.first().toMap();
        const QString role = message.value(QStringLiteral("role")).toString();
        if (role == QLatin1String("assistant")) {
            const QVariantList blocks = message.value(QStringLiteral("content")).toList();
            for (const QVariant &blockValue : blocks) {
                const QVariantMap block = blockValue.toMap();
                if (block.value(QStringLiteral("type")).toString() != QLatin1String("toolCall"))
                    continue;
                Row row;
                row.callId = block.value(QStringLiteral("id")).toString();
                row.name = block.value(QStringLiteral("name")).toString();
                row.arguments = block.value(QStringLiteral("arguments")).toMap();
                row.argumentsError = block.value(QStringLiteral("argumentsError")).toString();
                // 参数 JSON 解析失败（如输出被 max_tokens 截断）时调用从未执行，
                // 不能停留在 pending 让 ToolCard 永远画运行中。
                row.status = row.argumentsError.isEmpty() ? QStringLiteral("pending")
                                                          : QStringLiteral("invalid");
                row.isError = !row.argumentsError.isEmpty();
                row.entryId = entryId;
                if (!rowAtByCallId.contains(row.callId))
                    rowAtByCallId.insert(row.callId, static_cast<int>(newRows.size()));
                newRows.append(std::move(row));
            }
        } else if (role == QLatin1String("toolResult")) {
            const QString callId = message.value(QStringLiteral("toolCallId")).toString();
            const int rowIndex = rowAtByCallId.value(callId, -1);
            if (rowIndex < 0) continue;  // 没有发起行可挂（孤立结果不造行）
            Row &row = newRows[rowIndex];
            row.hasResult = true;
            row.isError = message.value(QStringLiteral("isError")).toBool();
            row.status = QStringLiteral("done");
            row.resultEntryId = entryId;
            collectResultContent(message, &row.resultText, &row.resultImages);
            const QVariantMap details = message.value(QStringLiteral("details")).toMap();
            if (!details.isEmpty()) row.details = details;
        }
    }

    // 流式半成品（pi.live.generation.message）里尚未提交的 toolCall 块：造行，entryId
    // 留空表示流式中。assistant 条目提交、live 清空在同一提交里，callId 相同的行
    // 被 diff 原位匹配，不闪。
    for (const QVariant &blockValue : std::as_const(calls)) {
        const QVariantMap block = blockValue.toMap();
        Row row;
        row.callId = block.value(QStringLiteral("id")).toString();
        row.name = block.value(QStringLiteral("name")).toString();
        row.arguments = block.value(QStringLiteral("arguments")).toMap();
        row.argumentsError = block.value(QStringLiteral("argumentsError")).toString();
        row.status =
            row.argumentsError.isEmpty() ? QStringLiteral("pending") : QStringLiteral("invalid");
        row.isError = !row.argumentsError.isEmpty();
        if (!rowAtByCallId.contains(row.callId))
            rowAtByCallId.insert(row.callId, static_cast<int>(newRows.size()));
        newRows.append(std::move(row));
    }

    // pi.live.tools：当前轮槽位（status / 保留输出 / details 兜底）。
    for (const QVariant &slotValue : toolSlots) {
        const QVariantMap slot = slotValue.toMap();
        const int rowIndex =
            rowAtByCallId.value(slot.value(QStringLiteral("callId")).toString(), -1);
        if (rowIndex < 0) continue;  // 槽位只在已有调用行上增强，不造行
        Row &row = newRows[rowIndex];
        if (row.status == QLatin1String("pending"))
            row.status = slot.value(QStringLiteral("status")).toString();
        row.output = slot.value(QStringLiteral("output")).toString();
        if (row.details.isEmpty()) row.details = slot.value(QStringLiteral("details")).toMap();
    }

    QList<QString> oldIds;
    oldIds.reserve(m_rows.size());
    for (const Row &row : m_rows) oldIds.append(row.callId);
    QList<QString> newIds;
    newIds.reserve(newRows.size());
    for (const Row &row : newRows) newIds.append(row.callId);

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
        m_rows[pair.second] = newRows.at(pair.second);  // 同 callId 行内容更新（槽位/结果差分）
        emit dataChanged(index(pair.second), index(pair.second));  // 保守：整行重取
    }

    if (oldRows.size() != m_rows.size()) emit countChanged();
}

// ── PianoToolCallRef ────────────────────────────────────────────────────────

PianoToolCallRef::PianoToolCallRef(QObject *parent) : QObject(parent) {}

PianoToolCallModel *PianoToolCallRef::model() const { return m_model; }

void PianoToolCallRef::setModel(PianoToolCallModel *model) {
    if (m_model.data() == model) return;
    for (const QMetaObject::Connection &connection : m_modelConnections) disconnect(connection);
    m_modelConnections.clear();
    m_model = model;
    if (m_model) {
        // 模型任何结构/内容变化都重读：行可能插入、删除、原位更新
        m_modelConnections.append(
            connect(m_model, &QAbstractItemModel::rowsInserted, this, &PianoToolCallRef::refresh));
        m_modelConnections.append(
            connect(m_model, &QAbstractItemModel::rowsRemoved, this, &PianoToolCallRef::refresh));
        m_modelConnections.append(
            connect(m_model, &QAbstractItemModel::dataChanged, this, &PianoToolCallRef::refresh));
        m_modelConnections.append(
            connect(m_model, &QAbstractItemModel::modelReset, this, &PianoToolCallRef::refresh));
        m_modelConnections.append(
            connect(m_model, &QObject::destroyed, this, &PianoToolCallRef::refresh));
    }
    emit modelChanged();
    refresh();
}

QString PianoToolCallRef::callId() const { return m_callId; }

void PianoToolCallRef::setCallId(const QString &callId) {
    if (m_callId == callId) return;
    m_callId = callId;
    emit callIdChanged();
    refresh();
}

bool PianoToolCallRef::found() const { return m_found; }
QString PianoToolCallRef::name() const { return m_row.name; }
QVariantMap PianoToolCallRef::arguments() const { return m_row.arguments; }
QString PianoToolCallRef::status() const { return m_row.status; }
QString PianoToolCallRef::output() const { return m_row.output; }
bool PianoToolCallRef::isError() const { return m_row.isError; }
bool PianoToolCallRef::hasResult() const { return m_row.hasResult; }
QString PianoToolCallRef::resultText() const { return m_row.resultText; }
QVariantList PianoToolCallRef::resultImages() const { return m_row.resultImages; }
QVariantMap PianoToolCallRef::details() const { return m_row.details; }
QString PianoToolCallRef::argumentsError() const { return m_row.argumentsError; }

void PianoToolCallRef::refresh() {
    PianoToolCallModel::Row row;
    bool found = false;
    if (m_model) {
        const int index = m_model->rowOf(m_callId);
        if (index >= 0) {
            row = m_model->rowAt(index);
            found = true;
        }
    }
    if (found != m_found) {
        m_found = found;
        emit foundChanged();
    }
    // 字段级 NOTIFY：只发了变化的那几条
    if (row.name != m_row.name) {
        m_row.name = row.name;
        emit nameChanged();
    }
    if (row.arguments != m_row.arguments) {
        m_row.arguments = row.arguments;
        emit argumentsChanged();
    }
    if (row.status != m_row.status) {
        m_row.status = row.status;
        emit statusChanged();
    }
    if (row.output != m_row.output) {
        m_row.output = row.output;
        emit outputChanged();
    }
    if (row.isError != m_row.isError) {
        m_row.isError = row.isError;
        emit isErrorChanged();
    }
    if (row.hasResult != m_row.hasResult) {
        m_row.hasResult = row.hasResult;
        emit hasResultChanged();
    }
    if (row.resultText != m_row.resultText) {
        m_row.resultText = row.resultText;
        emit resultTextChanged();
    }
    if (row.resultImages != m_row.resultImages) {
        m_row.resultImages = row.resultImages;
        emit resultImagesChanged();
    }
    if (row.details != m_row.details) {
        m_row.details = row.details;
        emit detailsChanged();
    }
    if (row.argumentsError != m_row.argumentsError) {
        m_row.argumentsError = row.argumentsError;
        emit argumentsErrorChanged();
    }
    m_row = row;
}

}  // namespace steer::piano
