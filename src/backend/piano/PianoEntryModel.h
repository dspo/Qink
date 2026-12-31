#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QList>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

// 转录条目模型（Piano 子应用数据层，docs/piano-protocol.md §6）：视图树
// `view.entries` 窗口 + 控制器翻页前置的 earlier 页。行由控制器在每批 op 后
// 按 id 身份重差分同步（PianoDiffPlan），不解释 op 位置；条目不可变、只在
// 窗口两端增删，QML ListView 委托保持稳定。行角色一律 durable 原词。

namespace steer::piano {

class PianoEntryModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoEntryModel 由 Piano 频道控制器持有")

    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        EntryIdRole = Qt::UserRole + 1,  // 条目 id（2^53 内精确十进制字符串）
        KindRole,                        // durable EntryRecord.kind 原词
        MessageRole,                     // model[0]（pi-ai 消息 JSON，无则空 map）
        RoleRole,                        // message.role（user / assistant / toolResult）
        TextRole,                        // text 块拼接（user/assistant；toolResult 为空）
        ReasoningRole,                   // thinking 块拼接
        ToolCallsRole,                   // [{callId, name, arguments}]（assistant）
        ToolCallIdRole,                  // toolResult.toolCallId
        ToolNameRole,                    // toolResult.toolName
        IsErrorRole,                     // toolResult.isError
        StopReasonRole,                  // assistant.stopReason
        HasImagesRole,                   // content 里含 image 块
    };
    Q_ENUM(Role)

    struct Row {
        QString entryId;
        QString kind;
        QVariantMap message;
        QString role;
        QString text;
        QString reasoning;
        QVariantList toolCalls;
        QString toolCallId;
        QString toolName;
        bool isError = false;
        QString stopReason;
        bool hasImages = false;
        // 上下文边界（条目带 head / edits，或 pi.reset / pi.compaction）：该条目
        // 起进入新上下文，此前 assistant usage 不再描述当前上下文。
        bool contextBoundary = false;
        bool operator==(const Row &) const = default;
    };

    explicit PianoEntryModel(QObject *parent = nullptr);

    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;

    [[nodiscard]] int count() const;
    [[nodiscard]] const QList<Row> &rows() const { return m_rows; }
    [[nodiscard]] quint64 revision() const { return m_revision; }
    [[nodiscard]] const QVariantList &window() const { return m_window; }

    // 窗口差分同步：以当前 earlier + window 重排全序列，按 id 差分发信号。
    // 窗口推进（头部剔除最老 + 尾部追加）即发保守的 rowsRemoved/rowsInserted。
    void sync(const QVariantList &window);
    void sync(const QVariantList &window, const QVariantList &earlier);

    // 控制器翻页：整体替换前置页（此前已取到的旧页由调用方拼好一并传入），
    // 与当前 window 拼接后重差分。earlier 页不得与 window 重叠（含重复 id）。
    void setEarlier(const QVariantList &earlier);

signals:
    void countChanged();

private:
    [[nodiscard]] static Row rowFromEntry(const QVariantMap &entry);
    void resync();  // m_earlier + m_window → 差分应用

    QList<Row> m_rows;
    quint64 m_revision = 1;
    QVariantList m_earlier;
    QVariantList m_window;
};

}  // namespace steer::piano
