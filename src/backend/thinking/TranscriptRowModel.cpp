#include "TranscriptRowModel.h"

#include <QModelIndex>
#include <memory>

#include "boundary/qt_ownership.h"
#include "streamdown/document.h"

namespace {

const QStringList &keys() {
    static const QStringList kKeys = {
        QStringLiteral("kind"),
        QStringLiteral("rowId"),
        QStringLiteral("text"),
        QStringLiteral("thoughts"),
        QStringLiteral("toolName"),
        QStringLiteral("toolKind"),
        QStringLiteral("toolStatus"),
        QStringLiteral("output"),
        QStringLiteral("diffText"),
        QStringLiteral("metaJson"),
        // 转录图片引用（issues-1222 #3）：user 行 imagesJson 经 role 暴露给 delegate
        QStringLiteral("imagesJson"),
        QStringLiteral("childrenJson"),
        QStringLiteral("severity"),
        QStringLiteral("pendingApproval"),
        QStringLiteral("approvalId"),
        QStringLiteral("approvalMode"),
        QStringLiteral("streaming"),
        QStringLiteral("open"),
        QStringLiteral("turnId"),
        QStringLiteral("folded"),
        QStringLiteral("pending"),
        QStringLiteral("hit"),
        QStringLiteral("hitSeq"),
        QStringLiteral("latest"),
        // 行级「本轮最后一条 assistant 行」记账（issues-1222 #6）：控件行只跟轮末行。
        // 写者唯一：TranscriptStore::markTurnFinalAssistant；轮中恒 false。
        QStringLiteral("turnFinal"),
        QStringLiteral("startAt"),
        QStringLiteral("durationMs"),
        QStringLiteral("loginState"),
        QStringLiteral("loginProvider"),
        QStringLiteral("loginProvidersJson"),
        QStringLiteral("loginUserCode"),
        QStringLiteral("loginUri"),
        QStringLiteral("loginExpiresAt"),
        QStringLiteral("loginEmail"),
        QStringLiteral("loginOrgName"),
        QStringLiteral("loginError"),
        QStringLiteral("hasThoughts"),
        QStringLiteral("hasText"),
    };
    return kKeys;
}

const QHash<QString, int> &roleMap() {
    static const QHash<QString, int> kMap = [] {
        QHash<QString, int> out;
        const QStringList &ks = keys();
        for (qsizetype i = 0; i < ks.size(); ++i)
            out.insert(ks.at(i), static_cast<int>(Qt::UserRole) + static_cast<int>(i));
        return out;
    }();
    return kMap;
}

QString fieldKey(const QString &field) {
    if (field == QLatin1String("thoughts")) return QStringLiteral("thoughts");
    if (field == QLatin1String("text")) return QStringLiteral("text");
    return {};
}

}  // namespace

const QStringList &TranscriptRowModel::rowKeys() { return keys(); }

int TranscriptRowModel::roleFor(const QString &key) { return roleMap().value(key, -1); }

TranscriptRowModel::TranscriptRowModel(QObject *parent) : QAbstractListModel(parent) {}

int TranscriptRowModel::rowCount(const QModelIndex &parent) const {
    if (parent.isValid()) return 0;
    return static_cast<int>(m_rows.size());
}

int TranscriptRowModel::count() const { return static_cast<int>(m_rows.size()); }

bool TranscriptRowModel::isAssistantRow(int index) const {
    if (index < 0 || index >= m_rows.size()) return false;
    return m_rows.at(index).value(QStringLiteral("kind")).toString() == QLatin1String("assistant");
}

streamdown::StreamDocument *TranscriptRowModel::docFor(int index, const QString &field) const {
    if (index < 0 || index >= m_docs.size()) return nullptr;
    const QString key = fieldKey(field);
    if (key.isEmpty()) return nullptr;
    const RowDocs &docs = m_docs.at(index);
    return key == QLatin1String("thoughts") ? docs.thoughts : docs.text;
}

streamdown::StreamDocument *TranscriptRowModel::ensureDoc(int index, const QString &field) {
    if (index < 0 || index >= m_docs.size()) return nullptr;
    const QString key = fieldKey(field);
    if (key.isEmpty()) return nullptr;
    RowDocs &docs = m_docs[index];
    const bool thoughts = key == QLatin1String("thoughts");
    streamdown::StreamDocument *&slot = thoughts ? docs.thoughts : docs.text;
    if (slot == nullptr) {
        slot = steer::boundary::qt::createQt<streamdown::StreamDocument>(this);
        if (thoughts) slot->setBreaks(true);
        slot->setActive(m_streamActive);
        m_docRows.insert(slot, index);
        wireDocSignals(slot, key);
    }
    return slot;
}

void TranscriptRowModel::wireDocSignals(streamdown::StreamDocument *doc, const QString &field) {
    if (doc == nullptr || field.isEmpty()) return;
    const int hasRole = roleFor(field == QLatin1String("text") ? QStringLiteral("hasText")
                                                               : QStringLiteral("hasThoughts"));
    if (hasRole < 0) return;
    auto lastHasBlocks = std::make_shared<bool>(doc->count() > 0);
    connect(doc, &streamdown::StreamDocument::countChanged, this,
            [this, doc, hasRole, lastHasBlocks]() {
                const bool nowHasBlocks = doc->count() > 0;
                if (nowHasBlocks == *lastHasBlocks) return;
                *lastHasBlocks = nowHasBlocks;
                const int row = m_docRows.value(doc, -1);
                if (row >= 0) emit dataChanged(index(row), index(row), {hasRole});
            });
}

void TranscriptRowModel::releaseDocs(int index) {
    if (index < 0 || index >= m_docs.size()) return;
    RowDocs &docs = m_docs[index];
    if (docs.thoughts != nullptr) {
        m_docRows.remove(docs.thoughts);
        docs.thoughts->deleteLater();
        docs.thoughts = nullptr;
    }
    if (docs.text != nullptr) {
        m_docRows.remove(docs.text);
        docs.text->deleteLater();
        docs.text = nullptr;
    }
}

QVariant TranscriptRowModel::rowFieldValue(int index, const QString &key) const {
    if (index < 0 || index >= m_rows.size()) return {};
    if (key == QLatin1String("text") || key == QLatin1String("thoughts")) {
        if (streamdown::StreamDocument *doc = docFor(index, key); doc != nullptr)
            return doc->source();
        return m_rows.at(index).value(key);
    }
    if (key == QLatin1String("hasThoughts") || key == QLatin1String("hasText")) {
        const QString field = key == QLatin1String("hasThoughts") ? QStringLiteral("thoughts")
                                                                  : QStringLiteral("text");
        if (streamdown::StreamDocument *doc = docFor(index, field); doc != nullptr)
            return doc->count() > 0;
        return !m_rows.at(index).value(field).toString().isEmpty();
    }
    return m_rows.at(index).value(key);
}

QVariant TranscriptRowModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const qsizetype pos = role - static_cast<int>(Qt::UserRole);
    if (pos < 0 || pos >= keys().size()) return {};
    const QString &key = keys().at(pos);
    const QVariant value = rowFieldValue(index.row(), key);
    return value.isValid() ? value : QVariant();
}

QHash<int, QByteArray> TranscriptRowModel::roleNames() const {
    QHash<int, QByteArray> out;
    const QStringList &ks = keys();
    for (qsizetype i = 0; i < ks.size(); ++i)
        out.insert(static_cast<int>(Qt::UserRole) + static_cast<int>(i), ks.at(i).toUtf8());
    return out;
}

QVariantMap TranscriptRowModel::materializedRow(int index) const {
    if (index < 0 || index >= m_rows.size()) return {};
    QVariantMap row = m_rows.at(index);
    if (isAssistantRow(index)) {
        if (streamdown::StreamDocument *textDoc = docFor(index, QStringLiteral("text"));
            textDoc != nullptr)
            row.insert(QStringLiteral("text"), textDoc->source());
        if (streamdown::StreamDocument *thoughtsDoc = docFor(index, QStringLiteral("thoughts"));
            thoughtsDoc != nullptr)
            row.insert(QStringLiteral("thoughts"), thoughtsDoc->source());
    }
    return row;
}

QVariantMap TranscriptRowModel::get(int index) const { return materializedRow(index); }

streamdown::StreamDocument *TranscriptRowModel::streamDocument(int index,
                                                               const QString &field) const {
    return docFor(index, field);
}

QVariantList TranscriptRowModel::railItems() const {
    QVariantList out;
    const qsizetype n = m_rows.size();
    for (qsizetype i = 0; i < n; ++i) {
        const QVariantMap &row = m_rows.at(i);
        const QString kind = row.value(QStringLiteral("kind")).toString();
        if (kind != QLatin1String("user") && kind != QLatin1String("userQuoted")) continue;
        QString assistantText;
        bool running = false;
        for (qsizetype j = i + 1; j < n; ++j) {
            const QVariantMap &next = m_rows.at(j);
            const QString nextKind = next.value(QStringLiteral("kind")).toString();
            if (nextKind == QLatin1String("user") || nextKind == QLatin1String("userQuoted")) break;
            if (nextKind != QLatin1String("assistant")) continue;
            if (next.value(QStringLiteral("streaming")).toBool()) running = true;
            const QString text =
                rowFieldValue(static_cast<int>(j), QStringLiteral("text")).toString();
            if (assistantText.isEmpty() && !text.isEmpty()) assistantText = text;
        }
        out.append(QVariantMap{
            {QStringLiteral("rowIndex"), static_cast<int>(i)},
            {QStringLiteral("rowId"), row.value(QStringLiteral("rowId"))},
            {QStringLiteral("userText"), row.value(QStringLiteral("text"))},
            {QStringLiteral("assistantText"), assistantText},
            {QStringLiteral("running"), running},
            {QStringLiteral("assistantReady"), !assistantText.isEmpty()},
        });
    }
    return out;
}

QVariantList TranscriptRowModel::railStructure() const {
    QVariantList out;
    const qsizetype n = m_rows.size();
    for (qsizetype i = 0; i < n; ++i) {
        const QVariantMap &row = m_rows.at(i);
        const QString kind = row.value(QStringLiteral("kind")).toString();
        if (kind != QLatin1String("user") && kind != QLatin1String("userQuoted")) continue;
        bool running = false;
        bool assistantReady = false;
        for (qsizetype j = i + 1; j < n; ++j) {
            const QVariantMap &next = m_rows.at(j);
            const QString nextKind = next.value(QStringLiteral("kind")).toString();
            if (nextKind == QLatin1String("user") || nextKind == QLatin1String("userQuoted")) break;
            if (nextKind != QLatin1String("assistant")) continue;
            if (next.value(QStringLiteral("streaming")).toBool()) running = true;
            bool textReady = false;
            if (streamdown::StreamDocument *doc =
                    docFor(static_cast<int>(j), QStringLiteral("text"));
                doc != nullptr) {
                textReady = doc->count() > 0;
            } else {
                textReady = !next.value(QStringLiteral("text")).toString().isEmpty();
            }
            if (textReady) assistantReady = true;
        }
        out.append(QVariantMap{
            {QStringLiteral("rowIndex"), static_cast<int>(i)},
            {QStringLiteral("rowId"), row.value(QStringLiteral("rowId"))},
            {QStringLiteral("running"), running},
            {QStringLiteral("assistantReady"), assistantReady},
        });
    }
    return out;
}

QVariantMap TranscriptRowModel::rowAt(int index) const { return materializedRow(index); }

QVariantMap TranscriptRowModel::rawRowAt(int index) const {
    if (index < 0 || index >= m_rows.size()) return {};
    return m_rows.at(index);
}

void TranscriptRowModel::setRowValue(int index, const QString &key, const QVariant &value) {
    if (index < 0 || index >= m_rows.size()) return;
    if (isAssistantRow(index) &&
        (key == QLatin1String("text") || key == QLatin1String("thoughts"))) {
        streamdown::StreamDocument *doc = ensureDoc(index, key);
        const QString next = value.toString();
        if (doc == nullptr || doc->source() == next) return;
        doc->setMarkdown(next);
        const int role = roleFor(key);
        if (role >= 0) emit dataChanged(this->index(index), this->index(index), {role});
        return;
    }
    QVariantMap &row = m_rows[index];
    if (row.contains(key) && row.value(key) == value) return;
    row.insert(key, value);
    if (isAssistantRow(index) && key == QLatin1String("streaming") && !value.toBool()) {
        if (streamdown::StreamDocument *thoughts = docFor(index, QStringLiteral("thoughts"));
            thoughts != nullptr)
            thoughts->finishStreaming();
        if (streamdown::StreamDocument *text = docFor(index, QStringLiteral("text"));
            text != nullptr)
            text->finishStreaming();
    }
    const int role = roleFor(key);
    if (role >= 0) {
        const QModelIndex mi = this->index(index);
        emit dataChanged(mi, mi, {role});
    } else {
        const QModelIndex mi = this->index(index);
        emit dataChanged(mi, mi);
    }
}

void TranscriptRowModel::set(int index, const QVariantMap &patch) {
    if (index < 0 || index >= m_rows.size()) return;
    QVector<int> roles;
    bool changed = false;
    QVariantMap effectivePatch = patch;
    if (isAssistantRow(index)) {
        for (const QString &key : {QStringLiteral("text"), QStringLiteral("thoughts")}) {
            if (!effectivePatch.contains(key)) continue;
            const QString next = effectivePatch.value(key).toString();
            streamdown::StreamDocument *doc = ensureDoc(index, key);
            effectivePatch.remove(key);
            if (doc == nullptr || doc->source() == next) continue;
            doc->setMarkdown(next);
            changed = true;
            const int role = roleFor(key);
            if (role >= 0 && !roles.contains(role)) roles.append(role);
        }
    }
    QVariantMap &row = m_rows[index];
    bool streamingEnded = false;
    for (auto it = effectivePatch.constBegin(); it != effectivePatch.constEnd(); ++it) {
        if (row.contains(it.key()) && row.value(it.key()) == it.value()) continue;
        row.insert(it.key(), it.value());
        if (isAssistantRow(index) && it.key() == QLatin1String("streaming") && !it.value().toBool())
            streamingEnded = true;
        changed = true;
        const int role = roleFor(it.key());
        if (role >= 0 && !roles.contains(role)) roles.append(role);
    }
    if (!changed) return;
    if (streamingEnded) {
        if (streamdown::StreamDocument *thoughts = docFor(index, QStringLiteral("thoughts"));
            thoughts != nullptr)
            thoughts->finishStreaming();
        if (streamdown::StreamDocument *text = docFor(index, QStringLiteral("text"));
            text != nullptr)
            text->finishStreaming();
    }
    const QModelIndex mi = this->index(index);
    if (roles.isEmpty())
        emit dataChanged(mi, mi);
    else
        emit dataChanged(mi, mi, roles);
}

void TranscriptRowModel::setProperty(int index, const QString &property, const QVariant &value) {
    setRowValue(index, property, value);
}

void TranscriptRowModel::appendText(int index, const QString &field, const QString &delta) {
    if (index < 0 || index >= m_rows.size() || delta.isEmpty()) return;
    if (fieldKey(field).isEmpty()) return;
    streamdown::StreamDocument *doc = ensureDoc(index, field);
    if (doc == nullptr) return;
    // 热路径只追加 delta；has* 角色由 wireDocSignals 监听文档 countChanged
    // 在空↔非空翻转时发 dataChanged，不再每帧整串 source()/哑信号。
    doc->append(delta);
}

void TranscriptRowModel::setStreamActive(bool active) {
    if (m_streamActive == active) return;
    m_streamActive = active;
    for (const RowDocs &docs : m_docs) {
        if (docs.thoughts != nullptr) docs.thoughts->setActive(active);
        if (docs.text != nullptr) docs.text->setActive(active);
    }
}

int TranscriptRowModel::lastDraftAssistantIndex() const {
    for (int i = static_cast<int>(m_rows.size()) - 1; i >= 0; --i) {
        const QVariantMap &row = m_rows.at(i);
        if (row.value(QStringLiteral("kind")).toString() == QLatin1String("assistant") &&
            row.value(QStringLiteral("streaming")).toBool())
            return i;
    }
    return -1;
}

void TranscriptRowModel::attachDocsForRow(int index, const QVariantMap &row) {
    RowDocs docs;
    if (row.value(QStringLiteral("kind")).toString() == QLatin1String("assistant")) {
        docs.thoughts = steer::boundary::qt::createQt<streamdown::StreamDocument>(this);
        docs.thoughts->setBreaks(true);
        docs.thoughts->setActive(m_streamActive);
        docs.text = steer::boundary::qt::createQt<streamdown::StreamDocument>(this);
        docs.text->setActive(m_streamActive);
        const QString thoughts = row.value(QStringLiteral("thoughts")).toString();
        const QString text = row.value(QStringLiteral("text")).toString();
        const bool streaming = row.value(QStringLiteral("streaming")).toBool();
        const auto load = [this, streaming](streamdown::StreamDocument *doc,
                                            const QString &source) {
            if (source.isEmpty()) return;
            // 可见历史行走后台解析，避免重开长会话时首屏主线程一次性全量解析；
            // 隐藏 sheet 由 doc active=false 缓冲，显示时一次 flush。
            if (m_streamActive && !streaming)
                doc->setMarkdownAsync(source);
            else
                doc->setMarkdown(source);
        };
        load(docs.thoughts, thoughts);
        load(docs.text, text);
    }
    if (index >= m_docs.size())
        m_docs.append(docs);
    else
        m_docs[index] = docs;
    if (docs.thoughts != nullptr) m_docRows.insert(docs.thoughts, index);
    if (docs.text != nullptr) m_docRows.insert(docs.text, index);
    if (docs.thoughts != nullptr) wireDocSignals(docs.thoughts, QStringLiteral("thoughts"));
    if (docs.text != nullptr) wireDocSignals(docs.text, QStringLiteral("text"));
}

void TranscriptRowModel::append(const QVariantMap &sourceRow) {
    QVariantMap row = sourceRow;
    if (row.value(QStringLiteral("kind")).toString() == QLatin1String("assistant")) {
        row.remove(QStringLiteral("text"));
        row.remove(QStringLiteral("thoughts"));
    }
    const int pos = static_cast<int>(m_rows.size());
    beginInsertRows(QModelIndex(), pos, pos);
    m_rows.append(row);
    attachDocsForRow(pos, sourceRow);
    endInsertRows();
    emit countChanged();
}

void TranscriptRowModel::remove(int index) {
    if (index < 0 || index >= m_rows.size()) return;
    beginRemoveRows(QModelIndex(), index, index);
    m_rows.removeAt(index);
    releaseDocs(index);
    m_docs.removeAt(index);
    for (auto it = m_docRows.begin(); it != m_docRows.end(); ++it) {
        if (it.value() > index) --it.value();
    }
    endRemoveRows();
    emit countChanged();
}

void TranscriptRowModel::clear() {
    if (m_rows.isEmpty()) return;
    beginResetModel();
    m_rows.clear();
    for (int i = 0; i < m_docs.size(); ++i) releaseDocs(i);
    m_docs.clear();
    m_docRows.clear();
    endResetModel();
    emit countChanged();
}
