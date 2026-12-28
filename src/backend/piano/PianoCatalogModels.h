#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QByteArray>
#include <QHash>
#include <QList>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

#include "PianoConversation.h"

// Piano 的两张目录模型（PianoLink 的 conversations / models 属性）。独立成
// 文件：CLI 台架 runner 只需要模型类型做 QML 注册，不背 PianoLink 的进程链。

namespace steer::piano {

// 会话列表行模型（PianoLink 的 conversations 属性）：行源是进程级
// `conversations.list`（契约 §4 的 ConversationSummary，newestEntryId 降序原序），
// 活会话（已附着的 PianoConversation）在自己的 settled / commandFinished("setTitle")
// / 派生属性变化时刷新已登记的行。角色一律 durable 原词。
class PianoConversationListModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoConversationListModel 由 PianoLink 持有")

    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        ConversationKeyRole = Qt::UserRole + 1,  // 宿主会话键（无键会话为空）
        ConversationIdRole,                      // 数值 id 的十进制串
        TitleRole,                               // piano.meta 标题（首输入截断回退）
        CwdRole,                                 // 工作目录
        BusyRole,                                // pi.live.run 在场
        ModelProviderRole,                       // summary.model.provider
        ModelIdRole,                             // summary.model.modelId
    };
    Q_ENUM(Role)

    struct Row {
        QString conversationKey;
        QString conversationId;
        QString title;
        QString cwd;
        bool busy = false;
        QString modelProvider;
        QString modelId;
        bool operator==(const Row &) const = default;
    };

    explicit PianoConversationListModel(QObject *parent = nullptr);

    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int count() const;

    // conversations.list 应答整表重建（列表源是全量快照，不做差分）。
    void resetFromSummaries(const QVariantList &summaries);
    // 从活会话刷新已登记的行（按 key 或 conversationId 找行；找不到不动——
    // 活会话只刷新列表里已有的行，行身份归宿主键）。
    void applyConversation(const PianoConversation &conversation);

signals:
    void countChanged();

private:
    [[nodiscard]] int indexOfConversation(const PianoConversation &conversation) const;

    QList<Row> m_rows;
};

// 模型目录扁平模型（PianoLink 的 models 属性）：行源是进程级 `models.list`
//（契约 §4 的 ProviderSummary），provider × models 展平为一行一模型；
// credentialType / supportsOauth 是 provider 级字段投影到每行。
class PianoModelModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoModelModel 由 PianoLink 持有")

    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        ProviderRole = Qt::UserRole + 1,  // provider.id
        ProviderNameRole,                 // provider.name
        ModelIdRole,                      // model.id
        ModelNameRole,                    // model.name
        ContextWindowRole,                // model.contextWindow（tokens）
        MaxTokensRole,                    // model.maxTokens（tokens）
        ReasoningRole,                    // model.reasoning
        CredentialTypeRole,               // provider.credential.type（无凭据为空串）
        SupportsOauthRole,                // provider.auth 含 "oauth"
    };
    Q_ENUM(Role)

    struct Row {
        QString provider;
        QString providerName;
        QString modelId;
        QString modelName;
        int contextWindow = 0;
        int maxTokens = 0;
        bool reasoning = false;
        QString credentialType;
        bool supportsOauth = false;
        bool operator==(const Row &) const = default;
    };

    explicit PianoModelModel(QObject *parent = nullptr);

    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int count() const;

    // models.list 应答整表重建（providers × models 展平）。
    void resetFromProviders(const QVariantList &providers);

signals:
    void countChanged();

private:
    QList<Row> m_rows;
};

}  // namespace steer::piano
