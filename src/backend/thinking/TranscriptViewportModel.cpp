#include "TranscriptViewportModel.h"

#include <QModelIndex>
#include <algorithm>
#include <utility>

#include "streamdown/document.h"

namespace {

int roleIdForKey(const QString &key) {
    const QStringList &keys = TranscriptRowModel::rowKeys();
    const qsizetype idx = keys.indexOf(key);
    return idx < 0 ? -1 : static_cast<int>(Qt::UserRole) + static_cast<int>(idx);
}

QVector<int> blockRoles() {
    return {
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockKindRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockHtmlRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockTextRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockLanguageRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockHasMathRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockStatusRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockStreamingRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockIdRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockIsThoughtsRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockPlainTextRole),
        static_cast<int>(TranscriptViewportModel::ExtraRole::BlockHeadingLevelRole),
    };
}

QVariant docData(streamdown::StreamDocument *doc, int row, streamdown::StreamDocument::Roles role) {
    if (doc == nullptr) return {};
    return doc->data(doc->index(row, 0), static_cast<int>(role));
}

constexpr bool validIndex(int index, size_t size) {
    return index >= 0 && std::cmp_less(index, size);
}

}  // namespace

TranscriptViewportModel::TranscriptViewportModel(QObject *parent) : QAbstractListModel(parent) {}

TranscriptViewportModel::~TranscriptViewportModel() { clearInfos(); }

int TranscriptViewportModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_entries.size());
}

int TranscriptViewportModel::count() const { return static_cast<int>(m_entries.size()); }

QHash<int, QByteArray> TranscriptViewportModel::roleNames() const {
    QHash<int, QByteArray> out;
    const QStringList &keys = TranscriptRowModel::rowKeys();
    for (qsizetype i = 0; i < keys.size(); ++i)
        out.insert(static_cast<int>(Qt::UserRole) + static_cast<int>(i), keys.at(i).toUtf8());
    out.insert(static_cast<int>(ExtraRole::RowIndexRole), QByteArrayLiteral("rowIndex"));
    out.insert(static_cast<int>(ExtraRole::HeadTitleRole), QByteArrayLiteral("headTitle"));
    out.insert(static_cast<int>(ExtraRole::HeadVisibleRole), QByteArrayLiteral("headVisible"));
    out.insert(static_cast<int>(ExtraRole::ThoughtsOpenRole), QByteArrayLiteral("thoughtsOpen"));
    out.insert(static_cast<int>(ExtraRole::BlockKindRole), QByteArrayLiteral("blockKind"));
    out.insert(static_cast<int>(ExtraRole::BlockHtmlRole), QByteArrayLiteral("blockHtml"));
    out.insert(static_cast<int>(ExtraRole::BlockTextRole), QByteArrayLiteral("blockText"));
    out.insert(static_cast<int>(ExtraRole::BlockLanguageRole), QByteArrayLiteral("blockLanguage"));
    out.insert(static_cast<int>(ExtraRole::BlockHasMathRole), QByteArrayLiteral("blockHasMath"));
    out.insert(static_cast<int>(ExtraRole::BlockStatusRole), QByteArrayLiteral("blockStatus"));
    out.insert(static_cast<int>(ExtraRole::BlockStreamingRole),
               QByteArrayLiteral("blockStreaming"));
    out.insert(static_cast<int>(ExtraRole::BlockIdRole), QByteArrayLiteral("blockId"));
    out.insert(static_cast<int>(ExtraRole::BlockIsThoughtsRole),
               QByteArrayLiteral("blockIsThoughts"));
    out.insert(static_cast<int>(ExtraRole::EntryKindRole), QByteArrayLiteral("entryKind"));
    out.insert(static_cast<int>(ExtraRole::BlockPlainTextRole),
               QByteArrayLiteral("blockPlainText"));
    out.insert(static_cast<int>(ExtraRole::BlockHeadingLevelRole),
               QByteArrayLiteral("blockHeadingLevel"));
    return out;
}

QVariant TranscriptViewportModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || !validIndex(index.row(), m_entries.size())) return {};
    const Entry &e = m_entries[static_cast<size_t>(index.row())];
    const QStringList &keys = TranscriptRowModel::rowKeys();
    if (role >= static_cast<int>(Qt::UserRole) &&
        role < static_cast<int>(Qt::UserRole) + keys.size()) {
        const QString &key = keys.at(role - static_cast<int>(Qt::UserRole));
        if (key == QLatin1String("kind")) return e.kind;
        return e.rowValues.value(key);
    }
    switch (static_cast<ExtraRole>(role)) {
        case ExtraRole::RowIndexRole:
            return e.sourceRow;
        case ExtraRole::HeadTitleRole:
            return e.headTitle;
        case ExtraRole::HeadVisibleRole:
            return e.headVisible;
        case ExtraRole::ThoughtsOpenRole:
            return e.thoughtsOpen;
        case ExtraRole::BlockKindRole:
            return e.blockKind;
        case ExtraRole::BlockHtmlRole:
            return e.blockHtml;
        case ExtraRole::BlockTextRole:
            return e.blockText;
        case ExtraRole::BlockLanguageRole:
            return e.blockLanguage;
        case ExtraRole::BlockHasMathRole:
            return e.blockHasMath;
        case ExtraRole::BlockStatusRole:
            return e.blockStatus;
        case ExtraRole::BlockStreamingRole:
            return e.blockStreaming;
        case ExtraRole::BlockIdRole:
            return e.blockId;
        case ExtraRole::BlockIsThoughtsRole:
            return e.isThoughts;
        case ExtraRole::BlockPlainTextRole:
            return e.blockPlainText;
        case ExtraRole::BlockHeadingLevelRole:
            return e.blockHeadingLevel;
        case ExtraRole::EntryKindRole:
            switch (e.entryKind) {
                case EntryKind::Row:
                    return QStringLiteral("row");
                case EntryKind::ThinkingHead:
                    return QStringLiteral("thinkingHead");
                case EntryKind::AssistantBlock:
                    return QStringLiteral("assistantBlock");
                case EntryKind::AssistantCaret:
                    return QStringLiteral("assistantCaret");
                case EntryKind::AssistantTruncated:
                    return QStringLiteral("assistantTruncated");
                case EntryKind::AssistantActions:
                    return QStringLiteral("assistantActions");
            }
            return {};
        default:
            return {};
    }
}

TranscriptRowModel *TranscriptViewportModel::rowsModel() const { return m_rowsModel.data(); }

void TranscriptViewportModel::clearInfos() {
    for (RowInfo &info : m_infos) {
        for (const QMetaObject::Connection &conn : info.conns) QObject::disconnect(conn);
    }
    m_infos.clear();
}

void TranscriptViewportModel::setRowsModel(TranscriptRowModel *model) {
    if (m_rowsModel.data() == model) return;
    for (const QMetaObject::Connection &conn : m_sourceConns) QObject::disconnect(conn);
    m_sourceConns.clear();
    m_rowsModel = model;
    if (m_rowsModel != nullptr) {
        m_sourceConns.push_back(
            QObject::connect(m_rowsModel, &QAbstractItemModel::rowsInserted, this,
                             [this](const QModelIndex &parent, int first, int last) {
                                 if (parent.isValid() || !std::cmp_equal(first, m_infos.size())) {
                                     rebuildAll();
                                     return;
                                 }
                                 appendRowsIncremental(first, last);
                             }));
        m_sourceConns.push_back(
            QObject::connect(m_rowsModel, &QAbstractItemModel::rowsRemoved, this,
                             [this](const QModelIndex &, int, int) { rebuildAll(); }));
        m_sourceConns.push_back(QObject::connect(m_rowsModel, &QAbstractItemModel::modelReset, this,
                                                 [this]() { rebuildAll(); }));
        m_sourceConns.push_back(QObject::connect(
            m_rowsModel, &QAbstractItemModel::dataChanged, this,
            [this](const QModelIndex &tl, const QModelIndex &br, const QList<int> &roles) {
                handleSourceDataChanged(tl, br, roles);
            }));
    }
    emit rowsModelChanged();
    rebuildAll();
}

TranscriptViewportModel::Entry TranscriptViewportModel::makeRowEntry(int rowIndex,
                                                                     const QVariantMap &raw) const {
    Entry e;
    e.entryKind = EntryKind::Row;
    e.kind = raw.value(QStringLiteral("kind")).toString();
    e.sourceRow = rowIndex;
    e.rowValues = raw;
    e.rowId = raw.value(QStringLiteral("rowId")).toString();
    e.turnId = raw.value(QStringLiteral("turnId")).toString();
    e.streaming = raw.value(QStringLiteral("streaming")).toBool();
    e.hit = raw.value(QStringLiteral("hit")).toBool();
    e.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
    return e;
}

TranscriptViewportModel::Entry TranscriptViewportModel::makeBlockEntry(
    int rowIndex, const QVariantMap &raw, bool thoughts, streamdown::StreamDocument *doc,
    int docRow) const {
    Entry e;
    e.entryKind = EntryKind::AssistantBlock;
    e.kind = QStringLiteral("assistantBlock");
    e.sourceRow = rowIndex;
    e.rowValues = raw;
    e.rowId = raw.value(QStringLiteral("rowId")).toString();
    e.turnId = raw.value(QStringLiteral("turnId")).toString();
    e.streaming = raw.value(QStringLiteral("streaming")).toBool();
    e.hit = raw.value(QStringLiteral("hit")).toBool();
    e.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
    e.isThoughts = thoughts;
    e.docRow = docRow;
    updateBlockEntry(&e, doc, docRow);
    return e;
}

void TranscriptViewportModel::updateBlockEntry(Entry *entry, streamdown::StreamDocument *doc,
                                               int docRow) const {
    if (entry == nullptr) return;
    entry->blockKind = docData(doc, docRow, streamdown::StreamDocument::Roles::KindRole).toInt();
    const QString rawBlockId =
        docData(doc, docRow, streamdown::StreamDocument::Roles::BlockIdRole).toString();
    entry->blockId = entry->rowId + QLatin1Char(':') + rawBlockId;
    entry->blockHtml = docData(doc, docRow, streamdown::StreamDocument::Roles::HtmlRole).toString();
    entry->blockText = docData(doc, docRow, streamdown::StreamDocument::Roles::TextRole).toString();
    entry->blockLanguage =
        docData(doc, docRow, streamdown::StreamDocument::Roles::LanguageRole).toString();
    entry->blockHasMath =
        docData(doc, docRow, streamdown::StreamDocument::Roles::HasMathRole).toBool();
    entry->blockStatus =
        docData(doc, docRow, streamdown::StreamDocument::Roles::StatusRole).toInt();
    entry->blockStreaming =
        docData(doc, docRow, streamdown::StreamDocument::Roles::StreamingRole).toBool();
    entry->blockPlainText =
        docData(doc, docRow, streamdown::StreamDocument::Roles::PlainTextOnlyRole).toBool();
    entry->blockHeadingLevel =
        docData(doc, docRow, streamdown::StreamDocument::Roles::HeadingLevelRole).toInt();
}

void TranscriptViewportModel::connectDocSignals(int rowIndex, RowInfo *info) {
    if (info == nullptr) return;
    auto connectDoc = [this, rowIndex, info](streamdown::StreamDocument *doc, bool thoughts) {
        if (doc == nullptr) return;
        info->conns.push_back(QObject::connect(
            doc, &QAbstractItemModel::dataChanged, this,
            [this, rowIndex, thoughts](const QModelIndex &tl, const QModelIndex &br,
                                       const QList<int> &roles) {
                handleDocDataChanged(rowIndex, thoughts, tl, br, roles);
            }));
        info->conns.push_back(
            QObject::connect(doc, &QAbstractItemModel::rowsInserted, this,
                             [this, rowIndex, thoughts](const QModelIndex &, int first, int last) {
                                 handleDocRowsInserted(rowIndex, thoughts, first, last);
                             }));
        info->conns.push_back(QObject::connect(doc, &QAbstractItemModel::rowsRemoved, this,
                                               [this, rowIndex](const QModelIndex &, int, int) {
                                                   handleDocResetOrRemoved(rowIndex);
                                               }));
        info->conns.push_back(
            QObject::connect(doc, &QAbstractItemModel::modelReset, this,
                             [this, rowIndex]() { handleDocResetOrRemoved(rowIndex); }));
        if (thoughts) {
            info->conns.push_back(QObject::connect(
                doc, &streamdown::StreamDocument::firstBlockTextChanged, this,
                [this, rowIndex]() { handleFirstBlockTextChanged(rowIndex, true); }));
        }
        // 截断态翻转会增/删 assistantTruncated 项（issues-1222 #6 解耦后它是独立项），
        // 必须驱动形状重建；两个 doc 任一翻转都重算整行。
        //
        // 触发语义：StreamDocument::truncatedChanged 是**值翻转**边沿信号——
        // setError/clearError 都只在 m_truncated 真正变化时 emit。流式阶段每个
        // delta 都调 clearError()，但稳定态（未截断）下它是 no-op，不会发信号；
        // 截断后 append 直接 return，也不再翻转。所以本接线不会在流式中反复重建
        // 行形状，只在「首次截断」与「setMarkdown 重置回未截断」两个边沿各触发一次
        //（计数回归见 transcript_store_test 的 truncatedChanged 边沿用例）。
        info->conns.push_back(
            QObject::connect(doc, &streamdown::StreamDocument::truncatedChanged, this,
                             [this, rowIndex]() { handleDocTruncatedChanged(rowIndex); }));
    };
    connectDoc(info->thoughtsDoc, true);
    connectDoc(info->textDoc, false);
}

std::vector<TranscriptViewportModel::Entry> TranscriptViewportModel::buildAssistantEntries(
    int rowIndex, const QVariantMap &raw, streamdown::StreamDocument *thoughtsDoc,
    streamdown::StreamDocument *textDoc, bool thoughtsOpen) const {
    std::vector<Entry> out;
    const bool streaming = raw.value(QStringLiteral("streaming")).toBool();
    Entry head;
    head.entryKind = EntryKind::ThinkingHead;
    head.kind = QStringLiteral("thinkingHead");
    head.sourceRow = rowIndex;
    head.rowValues = raw;
    head.rowId = raw.value(QStringLiteral("rowId")).toString();
    head.turnId = raw.value(QStringLiteral("turnId")).toString();
    head.streaming = streaming;
    head.hit = raw.value(QStringLiteral("hit")).toBool();
    head.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
    head.thoughtsOpen = thoughtsOpen;
    head.headVisible = thoughtsDoc != nullptr && thoughtsDoc->count() > 0;
    head.headTitle = thoughtsDoc != nullptr ? thoughtsDoc->firstBlockText() : QString();
    const bool truncated = (thoughtsDoc != nullptr && thoughtsDoc->truncated()) ||
                           (textDoc != nullptr && textDoc->truncated());
    out.push_back(std::move(head));

    if (thoughtsOpen && thoughtsDoc != nullptr) {
        const int n = thoughtsDoc->rowCount();
        out.reserve(out.size() + static_cast<size_t>(n) + 2);
        // row 0 的块承载 ThinkingHead 标题；正文从 row 1 起，避免标题重复渲染。
        for (int r = 1; r < n; ++r)
            out.push_back(makeBlockEntry(rowIndex, raw, true, thoughtsDoc, r));
    }
    if (textDoc != nullptr) {
        const int n = textDoc->rowCount();
        out.reserve(out.size() + static_cast<size_t>(n) + 2);
        for (int r = 0; r < n; ++r) out.push_back(makeBlockEntry(rowIndex, raw, false, textDoc, r));
    }
    Entry caret;
    caret.entryKind = EntryKind::AssistantCaret;
    caret.kind = QStringLiteral("assistantCaret");
    caret.sourceRow = rowIndex;
    caret.rowValues = raw;
    caret.rowId = raw.value(QStringLiteral("rowId")).toString();
    caret.turnId = raw.value(QStringLiteral("turnId")).toString();
    caret.streaming = streaming;
    caret.hit = raw.value(QStringLiteral("hit")).toBool();
    caret.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
    out.push_back(std::move(caret));

    // 截断提示独立于控件行（issues-1222 #6 解耦）：中途行被截断时提示不能随
    // actions 一起消失，所以它自成一项，只要该行 truncated 就产出，排在 actions 前。
    if (truncated) {
        Entry notice;
        notice.entryKind = EntryKind::AssistantTruncated;
        notice.kind = QStringLiteral("assistantTruncated");
        notice.sourceRow = rowIndex;
        notice.rowValues = raw;
        notice.rowId = raw.value(QStringLiteral("rowId")).toString();
        notice.turnId = raw.value(QStringLiteral("turnId")).toString();
        notice.streaming = streaming;
        notice.hit = raw.value(QStringLiteral("hit")).toBool();
        notice.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
        out.push_back(std::move(notice));
    }

    // 控件行只跟轮末行（issues-1222 #6）：turnFinal 由 TranscriptStore 记账
    //（每轮至多一条 assistant 行为 true）；轮中行不产出本项。streaming 中的
    // 轮末行仍产出，由 delegate 按 !streaming 门控显隐（流式中不显示）。
    if (raw.value(QStringLiteral("turnFinal")).toBool()) {
        Entry actions;
        actions.entryKind = EntryKind::AssistantActions;
        actions.kind = QStringLiteral("assistantActions");
        actions.sourceRow = rowIndex;
        actions.rowValues = raw;
        actions.rowId = raw.value(QStringLiteral("rowId")).toString();
        actions.turnId = raw.value(QStringLiteral("turnId")).toString();
        actions.streaming = streaming;
        actions.hit = raw.value(QStringLiteral("hit")).toBool();
        actions.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
        out.push_back(std::move(actions));
    }
    return out;
}

void TranscriptViewportModel::appendAssistantEntries(int rowIndex, const QVariantMap &raw,
                                                     RowInfo *info) {
    if (info == nullptr) return;
    info->assistant = true;
    info->firstEntry = static_cast<int>(m_entries.size());
    info->thoughtsDoc = m_rowsModel->streamDocument(rowIndex, QStringLiteral("thoughts"));
    info->textDoc = m_rowsModel->streamDocument(rowIndex, QStringLiteral("text"));
    const bool streaming = raw.value(QStringLiteral("streaming")).toBool();
    info->thoughtsOpen = streaming;
    info->userToggled = false;
    std::vector<Entry> fresh =
        buildAssistantEntries(rowIndex, raw, info->thoughtsDoc, info->textDoc, info->thoughtsOpen);
    for (Entry &e : fresh) {
        const int idx = static_cast<int>(m_entries.size());
        if (e.entryKind == EntryKind::AssistantBlock) {
            if (e.isThoughts)
                info->thoughtEntries.push_back(idx);
            else
                info->textEntries.push_back(idx);
        }
        m_entries.push_back(std::move(e));
    }
    connectDocSignals(rowIndex, info);
}

void TranscriptViewportModel::shiftIndicesForLaterRows(int rowIndex, int pos, int delta) {
    for (int r = rowIndex + 1; validIndex(r, m_infos.size()); ++r) {
        RowInfo &o = m_infos[static_cast<size_t>(r)];
        if (o.firstEntry >= pos) o.firstEntry += delta;
        for (int &idx : o.thoughtEntries)
            if (idx >= pos) idx += delta;
        for (int &idx : o.textEntries)
            if (idx >= pos) idx += delta;
    }
}

void TranscriptViewportModel::refreshAssistantEntries(int rowIndex) {
    if (m_rebuilding || m_rowsModel == nullptr) return;
    if (!validIndex(rowIndex, m_infos.size())) return;
    if (rowIndex >= m_rowsModel->count()) return;
    RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    if (!info.assistant) return;
    const int first = info.firstEntry;
    if (!validIndex(first, m_entries.size())) return;
    const QVariantMap raw = m_rowsModel->rawRowAt(rowIndex);
    const bool open = info.thoughtsOpen;
    const int desiredThoughts =
        open && info.thoughtsDoc != nullptr ? std::max(0, info.thoughtsDoc->rowCount() - 1) : 0;
    const int desiredText = info.textDoc != nullptr ? info.textDoc->rowCount() : 0;
    std::vector<Entry> fresh =
        buildAssistantEntries(rowIndex, raw, info.thoughtsDoc, info.textDoc, open);

    // 快路径形状判：块数一致**且总项数一致**。turnFinal 翻转会增/删 assistantActions
    // 项（issues-1222 #6），truncated 翻转会增/删 assistantTruncated 项——这两种
    // 都必须走慢路径增删，否则原地换值会把后续项错位覆盖。
    int oldEnd = first;
    while (validIndex(oldEnd, m_entries.size()) &&
           m_entries[static_cast<size_t>(oldEnd)].sourceRow == rowIndex) {
        ++oldEnd;
    }
    const int oldCount = oldEnd - first;
    const bool sameShape = std::cmp_equal(info.thoughtEntries.size(), desiredThoughts) &&
                           std::cmp_equal(info.textEntries.size(), desiredText) &&
                           std::cmp_equal(fresh.size(), static_cast<size_t>(oldCount));
    if (sameShape) {
        // 快路径：块数量/展开态未变（如 setMarkdown 原位替换）——原地换值并
        // 发 dataChanged，保留 delegate 身份与复用池。
        for (int i = 0; validIndex(i, fresh.size()); ++i) {
            const int idx = first + i;
            if (!validIndex(idx, m_entries.size())) break;
            const EntryKind kind = fresh[static_cast<size_t>(i)].entryKind;
            m_entries[static_cast<size_t>(idx)] = std::move(fresh[static_cast<size_t>(i)]);
            if (kind == EntryKind::AssistantBlock)
                emit dataChanged(index(idx), index(idx), blockRoles());
            else
                emit dataChanged(index(idx), index(idx));
        }
        return;
    }

    if (oldCount > 0) {
        beginRemoveRows(QModelIndex(), first, oldEnd - 1);
        m_entries.erase(m_entries.begin() + first, m_entries.begin() + oldEnd);
        shiftIndicesForLaterRows(rowIndex, first, -oldCount);
        info.thoughtEntries.clear();
        info.textEntries.clear();
        endRemoveRows();
    }
    const int newCount = static_cast<int>(fresh.size());
    beginInsertRows(QModelIndex(), first, first + newCount - 1);
    m_entries.insert(m_entries.begin() + first, std::make_move_iterator(fresh.begin()),
                     std::make_move_iterator(fresh.end()));
    shiftIndicesForLaterRows(rowIndex, first, newCount);
    info.firstEntry = first;
    for (int i = 0; i < newCount; ++i) {
        const Entry &e = m_entries[static_cast<size_t>(first) + static_cast<size_t>(i)];
        if (e.entryKind != EntryKind::AssistantBlock) continue;
        if (e.isThoughts)
            info.thoughtEntries.push_back(first + i);
        else
            info.textEntries.push_back(first + i);
    }
    endInsertRows();
    if (newCount != oldCount) emit countChanged();
}

void TranscriptViewportModel::appendRowsIncremental(int first, int last) {
    if (m_rebuilding || m_rowsModel == nullptr || last < first) return;
    std::vector<Entry> newEntries;
    std::vector<RowInfo> newInfos;
    const int rowCount = last - first + 1;
    newInfos.reserve(static_cast<size_t>(rowCount));
    for (int row = first; row <= last; ++row) {
        const QVariantMap raw = m_rowsModel->rawRowAt(row);
        RowInfo info;
        info.firstEntry = static_cast<int>(m_entries.size() + newEntries.size());
        if (raw.value(QStringLiteral("kind")).toString() == QLatin1String("assistant")) {
            info.assistant = true;
            info.thoughtsDoc = m_rowsModel->streamDocument(row, QStringLiteral("thoughts"));
            info.textDoc = m_rowsModel->streamDocument(row, QStringLiteral("text"));
            const bool streaming = raw.value(QStringLiteral("streaming")).toBool();
            info.thoughtsOpen = streaming;
            info.userToggled = false;
            const std::vector<Entry> fresh =
                buildAssistantEntries(row, raw, info.thoughtsDoc, info.textDoc, info.thoughtsOpen);
            for (size_t i = 0; i < fresh.size(); ++i) {
                const Entry &e = fresh[i];
                if (e.entryKind == EntryKind::AssistantBlock) {
                    const int idx = info.firstEntry + static_cast<int>(i);
                    if (e.isThoughts)
                        info.thoughtEntries.push_back(idx);
                    else
                        info.textEntries.push_back(idx);
                }
                newEntries.push_back(e);
            }
        } else {
            info.assistant = false;
            newEntries.push_back(makeRowEntry(row, raw));
        }
        newInfos.push_back(std::move(info));
    }
    const int pos = static_cast<int>(m_entries.size());
    const int newCount = static_cast<int>(newEntries.size());
    if (newCount > 0) beginInsertRows(QModelIndex(), pos, pos + newCount - 1);
    for (Entry &e : newEntries) m_entries.push_back(std::move(e));
    for (RowInfo &info : newInfos) m_infos.push_back(std::move(info));
    if (newCount > 0) endInsertRows();
    for (int row = first; row <= last; ++row)
        connectDocSignals(row, &m_infos[static_cast<size_t>(row)]);
    if (newCount > 0) emit countChanged();
}

void TranscriptViewportModel::rebuildAll() {
    m_rebuilding = true;
    beginResetModel();
    clearInfos();
    m_entries.clear();
    if (m_rowsModel != nullptr) {
        const int n = m_rowsModel->count();
        m_infos.reserve(static_cast<size_t>(std::max(n, 0)));
        for (int i = 0; i < n; ++i) {
            const QVariantMap raw = m_rowsModel->rawRowAt(i);
            RowInfo info;
            if (raw.value(QStringLiteral("kind")).toString() == QLatin1String("assistant")) {
                appendAssistantEntries(i, raw, &info);
            } else {
                info.assistant = false;
                info.firstEntry = static_cast<int>(m_entries.size());
                m_entries.push_back(makeRowEntry(i, raw));
            }
            m_infos.push_back(std::move(info));
        }
    }
    endResetModel();
    m_rebuilding = false;
    emit countChanged();
}

void TranscriptViewportModel::adjustIndicesFrom(int pos, int delta) {
    for (RowInfo &info : m_infos) {
        if (info.firstEntry >= pos) info.firstEntry += delta;
        for (int &idx : info.thoughtEntries)
            if (idx >= pos) idx += delta;
        for (int &idx : info.textEntries)
            if (idx >= pos) idx += delta;
    }
}

void TranscriptViewportModel::emitHeadChanged(int rowIndex, const QVector<int> &roles) {
    if (!validIndex(rowIndex, m_infos.size())) return;
    const int idx = m_infos[static_cast<size_t>(rowIndex)].firstEntry;
    if (!validIndex(idx, m_entries.size())) return;
    emit dataChanged(index(idx), index(idx), roles);
}

void TranscriptViewportModel::applyThoughtsOpen(int rowIndex, bool open, bool userToggle) {
    if (!validIndex(rowIndex, m_infos.size())) return;
    RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    if (!info.assistant) return;
    if (userToggle) info.userToggled = true;
    if (info.thoughtsOpen == open) return;
    const int headIdx = info.firstEntry;
    if (validIndex(headIdx, m_entries.size()))
        m_entries[static_cast<size_t>(headIdx)].thoughtsOpen = open;

    if (open) {
        streamdown::StreamDocument *doc = info.thoughtsDoc;
        const int n = doc != nullptr ? std::max(0, doc->rowCount() - 1) : 0;
        if (n > 0) {
            const QVariantMap raw =
                m_rowsModel != nullptr ? m_rowsModel->rawRowAt(rowIndex) : QVariantMap{};
            const int base = headIdx + 1;
            std::vector<Entry> fresh;
            fresh.reserve(static_cast<size_t>(n));
            for (int r = 1; r <= n; ++r)
                fresh.push_back(makeBlockEntry(rowIndex, raw, true, doc, r));
            beginInsertRows(QModelIndex(), base, base + n - 1);
            m_entries.insert(m_entries.begin() + base, std::make_move_iterator(fresh.begin()),
                             std::make_move_iterator(fresh.end()));
            adjustIndicesFrom(base, n);
            info.thoughtEntries.clear();
            for (int r = 0; r < n; ++r) info.thoughtEntries.push_back(base + r);
            info.thoughtsOpen = true;
            endInsertRows();
        } else {
            info.thoughtsOpen = true;
        }
    } else {
        if (!info.thoughtEntries.empty()) {
            const int first = info.thoughtEntries.front();
            const int last = info.thoughtEntries.back();
            const int n = last - first + 1;
            beginRemoveRows(QModelIndex(), first, last);
            m_entries.erase(m_entries.begin() + first, m_entries.begin() + last + 1);
            info.thoughtEntries.clear();
            info.thoughtsOpen = false;
            adjustIndicesFrom(last + 1, -n);
            endRemoveRows();
        } else {
            info.thoughtsOpen = false;
        }
    }
    emitHeadChanged(rowIndex, {static_cast<int>(ExtraRole::ThoughtsOpenRole)});
}

void TranscriptViewportModel::toggleThinking(int rowIndex) {
    if (!validIndex(rowIndex, m_infos.size())) return;
    RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    if (!info.assistant) return;
    applyThoughtsOpen(rowIndex, !info.thoughtsOpen, true);
}

void TranscriptViewportModel::setProperty(int rowIndex, const QString &property,
                                          const QVariant &value) {
    if (m_rowsModel != nullptr) m_rowsModel->setProperty(rowIndex, property, value);
}

int TranscriptViewportModel::itemIndexForRow(int rowIndex) const {
    if (!validIndex(rowIndex, m_infos.size())) return -1;
    return m_infos[static_cast<size_t>(rowIndex)].firstEntry;
}

int TranscriptViewportModel::anchorIndexForRow(int rowIndex) const {
    if (!validIndex(rowIndex, m_infos.size())) return -1;
    const RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    const int head = info.firstEntry;
    if (!info.assistant) return head;
    if (validIndex(head, m_entries.size()) && m_entries[static_cast<size_t>(head)].headVisible)
        return head;
    for (int i = head + 1;
         validIndex(i, m_entries.size()) && m_entries[static_cast<size_t>(i)].sourceRow == rowIndex;
         ++i) {
        if (m_entries[static_cast<size_t>(i)].entryKind == EntryKind::AssistantBlock) return i;
    }
    return head;
}

int TranscriptViewportModel::itemIndexForRowEntry(int rowIndex, const QString &entryKind) const {
    for (int i = 0; validIndex(i, m_entries.size()); ++i) {
        const Entry &e = m_entries[static_cast<size_t>(i)];
        if (e.sourceRow != rowIndex) continue;
        QString name;
        switch (e.entryKind) {
            case EntryKind::Row:
                name = QStringLiteral("row");
                break;
            case EntryKind::ThinkingHead:
                name = QStringLiteral("thinkingHead");
                break;
            case EntryKind::AssistantBlock:
                name = QStringLiteral("assistantBlock");
                break;
            case EntryKind::AssistantCaret:
                name = QStringLiteral("assistantCaret");
                break;
            case EntryKind::AssistantTruncated:
                name = QStringLiteral("assistantTruncated");
                break;
            case EntryKind::AssistantActions:
                name = QStringLiteral("assistantActions");
                break;
        }
        if (name == entryKind) return i;
    }
    return -1;
}

int TranscriptViewportModel::blockIndexForRow(int rowIndex, bool thoughts, int block) const {
    if (block < 0) return -1;
    int seen = 0;
    for (int i = 0; validIndex(i, m_entries.size()); ++i) {
        const Entry &e = m_entries[static_cast<size_t>(i)];
        if (e.sourceRow != rowIndex || e.entryKind != EntryKind::AssistantBlock) continue;
        if (e.isThoughts != thoughts) continue;
        if (seen == block) return i;
        ++seen;
    }
    return -1;
}

int TranscriptViewportModel::rowIndexForItem(int viewportIndex) const {
    if (!validIndex(viewportIndex, m_entries.size())) return -1;
    return m_entries[static_cast<size_t>(viewportIndex)].sourceRow;
}

void TranscriptViewportModel::handleDocDataChanged(int rowIndex, bool thoughts,
                                                   const QModelIndex &topLeft,
                                                   const QModelIndex &bottomRight,
                                                   const QList<int> &roles) {
    Q_UNUSED(roles);
    if (m_rebuilding || !validIndex(rowIndex, m_infos.size())) return;
    RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    if (!info.assistant) return;
    if (thoughts && !info.thoughtsOpen) return;
    streamdown::StreamDocument *doc = thoughts ? info.thoughtsDoc : info.textDoc;
    std::vector<int> &vec = thoughts ? info.thoughtEntries : info.textEntries;
    if (doc == nullptr) return;
    const int first = std::max(topLeft.row(), 0);
    const int last = std::min(bottomRight.row(), doc->rowCount() - 1);
    for (int r = first; r <= last; ++r) {
        const int vecRow = thoughts ? r - 1 : r;
        if (!validIndex(vecRow, vec.size())) continue;
        const int idx = vec[static_cast<size_t>(vecRow)];
        if (!validIndex(idx, m_entries.size())) continue;
        updateBlockEntry(&m_entries[static_cast<size_t>(idx)], doc, r);
        emit dataChanged(index(idx), index(idx), blockRoles());
    }
}

void TranscriptViewportModel::handleDocRowsInserted(int rowIndex, bool thoughts, int first,
                                                    int last) {
    if (m_rebuilding || !validIndex(rowIndex, m_infos.size())) return;
    RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    if (!info.assistant) return;
    streamdown::StreamDocument *doc = thoughts ? info.thoughtsDoc : info.textDoc;
    if (doc == nullptr) return;
    if (thoughts) {
        // 头可见/标题随思考块变化（即使处于折叠态也要更新）
        const int headIdx = info.firstEntry;
        if (validIndex(headIdx, m_entries.size())) {
            Entry &head = m_entries[static_cast<size_t>(headIdx)];
            head.headVisible = doc->count() > 0;
            head.headTitle = doc->firstBlockText();
            emit dataChanged(index(headIdx), index(headIdx),
                             {static_cast<int>(ExtraRole::HeadVisibleRole),
                              static_cast<int>(ExtraRole::HeadTitleRole)});
        }
        if (!info.thoughtsOpen) return;
    }
    const int insertedCount = last - first + 1;
    const int oldCount = doc->rowCount() - insertedCount;
    if (first != oldCount) {
        rebuildAll();
        return;
    }
    // thoughts 的 doc row 0 是 ThinkingHead 标题，不生成正文块。
    const int entryStart = thoughts ? std::max(first, 1) : first;
    const int newCount = last - entryStart + 1;
    if (newCount <= 0) return;
    const QVariantMap raw =
        m_rowsModel != nullptr ? m_rowsModel->rawRowAt(rowIndex) : QVariantMap{};
    std::vector<Entry> fresh;
    fresh.reserve(static_cast<size_t>(newCount));
    for (int r = entryStart; r <= last; ++r)
        fresh.push_back(makeBlockEntry(rowIndex, raw, thoughts, doc, r));

    int pos = info.firstEntry + 1 + static_cast<int>(info.thoughtEntries.size());
    if (!thoughts && !info.textEntries.empty()) pos = info.textEntries.back() + 1;
    beginInsertRows(QModelIndex(), pos, pos + newCount - 1);
    m_entries.insert(m_entries.begin() + pos, std::make_move_iterator(fresh.begin()),
                     std::make_move_iterator(fresh.end()));
    adjustIndicesFrom(pos, newCount);
    std::vector<int> &vec = thoughts ? info.thoughtEntries : info.textEntries;
    for (int r = 0; r < newCount; ++r) vec.push_back(pos + r);
    endInsertRows();

    if (thoughts) {
        const int headIdx = info.firstEntry;
        if (validIndex(headIdx, m_entries.size())) {
            Entry &head = m_entries[static_cast<size_t>(headIdx)];
            head.headVisible = true;
            head.headTitle = doc->firstBlockText();
            emit dataChanged(index(headIdx), index(headIdx),
                             {static_cast<int>(ExtraRole::HeadVisibleRole),
                              static_cast<int>(ExtraRole::HeadTitleRole)});
        }
    }
}

void TranscriptViewportModel::handleDocResetOrRemoved(int rowIndex) {
    refreshAssistantEntries(rowIndex);
}

void TranscriptViewportModel::handleFirstBlockTextChanged(int rowIndex, bool thoughts) {
    if (!thoughts || m_rebuilding || !validIndex(rowIndex, m_infos.size())) return;
    RowInfo &info = m_infos[static_cast<size_t>(rowIndex)];
    if (!info.assistant || info.thoughtsDoc == nullptr) return;
    const int headIdx = info.firstEntry;
    if (!validIndex(headIdx, m_entries.size())) return;
    Entry &head = m_entries[static_cast<size_t>(headIdx)];
    const QString title = info.thoughtsDoc->firstBlockText();
    if (head.headTitle == title) return;
    head.headTitle = title;
    emit dataChanged(index(headIdx), index(headIdx), {static_cast<int>(ExtraRole::HeadTitleRole)});
}

void TranscriptViewportModel::handleDocTruncatedChanged(int rowIndex) {
    // 截断提示是独立视口项：翻转会增/删项，按形状重建（refreshAssistantEntries 内部
    // 以「总项数一致」判快慢路径——形状未变时退化为原地换值）。行索引/非 assistant
    // 守卫由它一并承担。
    refreshAssistantEntries(rowIndex);
}

void TranscriptViewportModel::handleSourceDataChanged(const QModelIndex &topLeft,
                                                      const QModelIndex &bottomRight,
                                                      const QList<int> &roles) {
    if (m_rebuilding || m_rowsModel == nullptr) return;
    const int hitRole = roleIdForKey(QStringLiteral("hit"));
    const int hitSeqRole = roleIdForKey(QStringLiteral("hitSeq"));
    const int streamingRole = roleIdForKey(QStringLiteral("streaming"));
    const int rowIdRole = roleIdForKey(QStringLiteral("rowId"));
    const int turnIdRole = roleIdForKey(QStringLiteral("turnId"));
    const int textRole = roleIdForKey(QStringLiteral("text"));
    const int thoughtsRole = roleIdForKey(QStringLiteral("thoughts"));
    const int hasTextRole = roleIdForKey(QStringLiteral("hasText"));
    const int hasThoughtsRole = roleIdForKey(QStringLiteral("hasThoughts"));
    const int turnFinalRole = roleIdForKey(QStringLiteral("turnFinal"));
    const int rowKeyCount = static_cast<int>(TranscriptRowModel::rowKeys().size());
    auto mappedRowRoles = [&](const QList<int> &in) {
        QVector<int> out;
        for (const int role : in) {
            if (role >= static_cast<int>(Qt::UserRole) &&
                role < static_cast<int>(Qt::UserRole) + rowKeyCount)
                out.append(role);
        }
        return out;
    };
    for (int row = std::max(topLeft.row(), 0);
         row <= bottomRight.row() && validIndex(row, m_infos.size()); ++row) {
        RowInfo &info = m_infos[static_cast<size_t>(row)];
        if (row >= m_rowsModel->count()) continue;
        const QVariantMap raw = m_rowsModel->rawRowAt(row);
        if (!info.assistant) {
            const int idx = info.firstEntry;
            if (!validIndex(idx, m_entries.size())) continue;
            Entry &e = m_entries[static_cast<size_t>(idx)];
            e.rowValues = raw;
            e.kind = raw.value(QStringLiteral("kind")).toString();
            e.rowId = raw.value(QStringLiteral("rowId")).toString();
            e.turnId = raw.value(QStringLiteral("turnId")).toString();
            e.streaming = raw.value(QStringLiteral("streaming")).toBool();
            e.hit = raw.value(QStringLiteral("hit")).toBool();
            e.hitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
            if (roles.isEmpty()) {
                emit dataChanged(index(idx), index(idx));
            } else {
                const QVector<int> outRoles = mappedRowRoles(roles);
                if (outRoles.isEmpty())
                    emit dataChanged(index(idx), index(idx));
                else
                    emit dataChanged(index(idx), index(idx), outRoles);
            }
            continue;
        }
        bool docOnly = !roles.isEmpty();
        for (const int role : roles) {
            if (role != textRole && role != thoughtsRole && role != hasTextRole &&
                role != hasThoughtsRole) {
                docOnly = false;
                break;
            }
        }
        if (docOnly) continue;

        // turnFinal 翻转（轮末记账让位/收尾，issues-1222 #6）会增/删 assistantActions
        // 项——这是形状变化，交给 refreshAssistantEntries 按新形状增删，不能走下方
        // 的原地换值（它不改项数，会把后续项错位覆盖）。
        if (turnFinalRole >= 0 && roles.contains(turnFinalRole)) {
            const bool oldTurnFinal = m_entries[static_cast<size_t>(info.firstEntry)]
                                          .rowValues.value(QStringLiteral("turnFinal"))
                                          .toBool();
            const bool newTurnFinal = raw.value(QStringLiteral("turnFinal")).toBool();
            if (oldTurnFinal != newTurnFinal) {
                refreshAssistantEntries(row);
                continue;
            }
        }

        const int headIdx = info.firstEntry;
        if (!validIndex(headIdx, m_entries.size())) continue;
        const Entry &headBefore = m_entries[static_cast<size_t>(headIdx)];
        const bool oldStreaming = headBefore.streaming;
        const bool oldHit = headBefore.hit;
        const int oldHitSeq = headBefore.hitSeq;
        const QString oldRowId = headBefore.rowId;
        const QString oldTurnId = headBefore.turnId;
        const bool newStreaming = raw.value(QStringLiteral("streaming")).toBool();
        const bool newHit = raw.value(QStringLiteral("hit")).toBool();
        const int newHitSeq = raw.value(QStringLiteral("hitSeq"), -1).toInt();
        const QString newRowId = raw.value(QStringLiteral("rowId")).toString();
        const QString newTurnId = raw.value(QStringLiteral("turnId")).toString();

        for (Entry &e : m_entries) {
            if (e.sourceRow != row) continue;
            e.rowValues = raw;
            e.rowId = newRowId;
            e.turnId = newTurnId;
            e.streaming = newStreaming;
            e.hit = newHit;
            e.hitSeq = newHitSeq;
        }
        if (validIndex(headIdx, m_entries.size()) &&
            m_entries[static_cast<size_t>(headIdx)].sourceRow == row) {
            Entry &head = m_entries[static_cast<size_t>(headIdx)];
            if (info.thoughtsDoc != nullptr) {
                head.headVisible = info.thoughtsDoc->count() > 0;
                head.headTitle = info.thoughtsDoc->firstBlockText();
            }
        }
        if (newStreaming != oldStreaming && !info.userToggled) {
            if (newStreaming && !info.thoughtsOpen)
                applyThoughtsOpen(row, true, false);
            else if (!newStreaming && info.thoughtsOpen)
                applyThoughtsOpen(row, false, false);
        }
        QVector<int> outRoles = mappedRowRoles(roles);
        if (newHit != oldHit && hitRole >= 0 && !outRoles.contains(hitRole))
            outRoles.append(hitRole);
        if (newHitSeq != oldHitSeq && hitSeqRole >= 0 && !outRoles.contains(hitSeqRole))
            outRoles.append(hitSeqRole);
        if (newRowId != oldRowId && rowIdRole >= 0 && !outRoles.contains(rowIdRole))
            outRoles.append(rowIdRole);
        if (newTurnId != oldTurnId && turnIdRole >= 0 && !outRoles.contains(turnIdRole))
            outRoles.append(turnIdRole);
        if (newStreaming != oldStreaming && streamingRole >= 0 && !outRoles.contains(streamingRole))
            outRoles.append(streamingRole);
        if (outRoles.isEmpty()) continue;
        for (int idx = 0; validIndex(idx, m_entries.size()); ++idx) {
            if (m_entries[static_cast<size_t>(idx)].sourceRow == row)
                emit dataChanged(index(idx), index(idx), outRoles);
        }
    }
}
