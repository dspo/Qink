#include "PianoCatalogModels.h"

#include <QModelIndex>

#include "PianoDiff.h"

namespace steer::piano {

// ── PianoConversationListModel ─────────────────────────────────────────

PianoConversationListModel::PianoConversationListModel(QObject *parent)
    : QAbstractListModel(parent) {}

int PianoConversationListModel::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : static_cast<int>(m_rows.size());
}

int PianoConversationListModel::count() const { return static_cast<int>(m_rows.size()); }

QVariant PianoConversationListModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const Row &row = m_rows.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::ConversationKeyRole:
            return row.conversationKey;
        case Role::ConversationIdRole:
            return row.conversationId;
        case Role::TitleRole:
            return row.title;
        case Role::CwdRole:
            return row.cwd;
        case Role::BusyRole:
            return row.busy;
        case Role::ModelProviderRole:
            return row.modelProvider;
        case Role::ModelIdRole:
            return row.modelId;
    }
    return {};
}

QHash<int, QByteArray> PianoConversationListModel::roleNames() const {
    return {{static_cast<int>(Role::ConversationKeyRole), QByteArrayLiteral("conversationKey")},
            {static_cast<int>(Role::ConversationIdRole), QByteArrayLiteral("conversationId")},
            {static_cast<int>(Role::TitleRole), QByteArrayLiteral("title")},
            {static_cast<int>(Role::CwdRole), QByteArrayLiteral("cwd")},
            {static_cast<int>(Role::BusyRole), QByteArrayLiteral("busy")},
            {static_cast<int>(Role::ModelProviderRole), QByteArrayLiteral("modelProvider")},
            {static_cast<int>(Role::ModelIdRole), QByteArrayLiteral("modelId")}};
}

void PianoConversationListModel::resetFromSummaries(const QVariantList &summaries) {
    beginResetModel();
    m_rows.clear();
    m_rows.reserve(summaries.size());
    for (const QVariant &summaryValue : summaries) {
        const QVariantMap summary = summaryValue.toMap();
        Row row;
        row.conversationKey = summary.value(QStringLiteral("key")).toString();
        row.conversationId = pianoIdToString(summary.value(QStringLiteral("id")).toDouble());
        row.title = summary.value(QStringLiteral("title")).toString();
        row.cwd = summary.value(QStringLiteral("cwd")).toString();
        row.busy = summary.value(QStringLiteral("busy")).toBool();
        const QVariantMap model = summary.value(QStringLiteral("model")).toMap();
        row.modelProvider = model.value(QStringLiteral("provider")).toString();
        row.modelId = model.value(QStringLiteral("modelId")).toString();
        m_rows.append(row);
    }
    endResetModel();
    emit countChanged();
}

int PianoConversationListModel::indexOfConversation(const PianoConversation &conversation) const {
    // 行身份：宿主键优先（无键会话只有诊断 id）；与 piano.meta 同一寻址序。
    const QString key = conversation.key();
    if (!key.isEmpty()) {
        for (qsizetype i = 0; i < m_rows.size(); ++i)
            if (m_rows.at(i).conversationKey == key) return static_cast<int>(i);
    }
    const QString conversationId = conversation.conversationId();
    if (conversationId.isEmpty()) return -1;
    for (qsizetype i = 0; i < m_rows.size(); ++i)
        if (m_rows.at(i).conversationId == conversationId) return static_cast<int>(i);
    return -1;
}

void PianoConversationListModel::applyConversation(const PianoConversation &conversation) {
    const int rowNumber = indexOfConversation(conversation);
    if (rowNumber < 0) return;
    Row &row = m_rows[rowNumber];
    const Row updated{row.conversationKey,
                      conversation.conversationId().isEmpty() ? row.conversationId
                                                              : conversation.conversationId(),
                      conversation.title(),
                      conversation.cwd(),
                      conversation.busy(),
                      conversation.modelProvider(),
                      conversation.modelId()};
    if (row == updated) return;
    m_rows[rowNumber] = updated;
    emit dataChanged(index(rowNumber, 0), index(rowNumber, 0));
}

// ── PianoModelModel ────────────────────────────────────────────────────

PianoModelModel::PianoModelModel(QObject *parent) : QAbstractListModel(parent) {}

int PianoModelModel::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : static_cast<int>(m_rows.size());
}

int PianoModelModel::count() const { return static_cast<int>(m_rows.size()); }

QVariant PianoModelModel::data(const QModelIndex &index, int role) const {
    if (!index.isValid() || index.row() < 0 || index.row() >= m_rows.size()) return {};
    const Row &row = m_rows.at(index.row());
    switch (static_cast<Role>(role)) {
        case Role::ProviderRole:
            return row.provider;
        case Role::ProviderNameRole:
            return row.providerName;
        case Role::ModelIdRole:
            return row.modelId;
        case Role::ModelNameRole:
            return row.modelName;
        case Role::ContextWindowRole:
            return row.contextWindow;
        case Role::MaxTokensRole:
            return row.maxTokens;
        case Role::ReasoningRole:
            return row.reasoning;
        case Role::CredentialTypeRole:
            return row.credentialType;
        case Role::SupportsOauthRole:
            return row.supportsOauth;
    }
    return {};
}

QHash<int, QByteArray> PianoModelModel::roleNames() const {
    return {{static_cast<int>(Role::ProviderRole), QByteArrayLiteral("provider")},
            {static_cast<int>(Role::ProviderNameRole), QByteArrayLiteral("providerName")},
            {static_cast<int>(Role::ModelIdRole), QByteArrayLiteral("modelId")},
            {static_cast<int>(Role::ModelNameRole), QByteArrayLiteral("modelName")},
            {static_cast<int>(Role::ContextWindowRole), QByteArrayLiteral("contextWindow")},
            {static_cast<int>(Role::MaxTokensRole), QByteArrayLiteral("maxTokens")},
            {static_cast<int>(Role::ReasoningRole), QByteArrayLiteral("reasoning")},
            {static_cast<int>(Role::CredentialTypeRole), QByteArrayLiteral("credentialType")},
            {static_cast<int>(Role::SupportsOauthRole), QByteArrayLiteral("supportsOauth")}};
}

void PianoModelModel::resetFromProviders(const QVariantList &providers) {
    beginResetModel();
    m_rows.clear();
    for (const QVariant &providerValue : providers) {
        const QVariantMap provider = providerValue.toMap();
        const QString providerId = provider.value(QStringLiteral("id")).toString();
        const QString providerName = provider.value(QStringLiteral("name")).toString();
        bool supportsOauth = false;
        for (const QVariant &auth : provider.value(QStringLiteral("auth")).toList())
            if (auth.toString() == QLatin1String("oauth")) supportsOauth = true;
        const QString credentialType = provider.value(QStringLiteral("credential"))
                                           .toMap()
                                           .value(QStringLiteral("type"))
                                           .toString();
        for (const QVariant &modelValue : provider.value(QStringLiteral("models")).toList()) {
            const QVariantMap model = modelValue.toMap();
            // type 过滤（四期，models.list 线上带 type）：目录模型只进 chat 条目，
            // classifier 等自建条目留在 report（报告 warnings）不进 picker；键缺失
            // 视作 chat（旧录制/mock 不带 type）。
            const QVariant type = model.value(QStringLiteral("type"));
            if (type.isValid() && type.toString() != QLatin1String("chat")) continue;
            Row row;
            row.provider = providerId;
            row.providerName = providerName;
            row.modelId = model.value(QStringLiteral("id")).toString();
            row.modelName = model.value(QStringLiteral("name")).toString();
            row.contextWindow =
                static_cast<int>(model.value(QStringLiteral("contextWindow")).toDouble());
            row.maxTokens = static_cast<int>(model.value(QStringLiteral("maxTokens")).toDouble());
            row.reasoning = model.value(QStringLiteral("reasoning")).toBool();
            row.credentialType = credentialType;
            row.supportsOauth = supportsOauth;
            m_rows.append(row);
        }
    }
    endResetModel();
    emit countChanged();
}

}  // namespace steer::piano
