#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QList>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>

// 收件箱模型（Piano 子应用数据层）：行 = pi.inbox.items（排队提交，durable
// InboxItem 原词）。sync 按 id 差分；纯连续块移动发 rowsMoved（durable 的
// InboxEdit.move 就是一类），任意重排保守退化为 layoutChanged，增删走
// rowsRemoved/rowsInserted。

namespace steer::piano {

class PianoInboxModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoInboxModel 由 Piano 频道控制器持有")

    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        SubmissionIdRole = Qt::UserRole + 1,  // SubmissionId（精确十进制字符串）
        ModeRole,                             // "steer" | "followUp" | "write"
        TextRole,                             // content 的文本（串或 text 块拼接；write 为空）
        HasImagesRole,                        // content 里含 image 块
        EntryKindRole,  // write 条目的 entry.kind（pi.reset / pi.compaction；其余空）
        SummaryRole,    // write 条目的人话摘要（pi.reset 的 handoff 文本；其余空）
    };
    Q_ENUM(Role)

    struct Row {
        QString submissionId;
        QString mode;
        QString text;
        bool hasImages = false;
        QString entryKind;
        QString summary;
        QVariantList images;  // 排队内容里的 image 块 → wire ImageInput（{dataBase64, mimeType}）
        bool operator==(const Row &) const = default;
    };

    explicit PianoInboxModel(QObject *parent = nullptr);

    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;

    [[nodiscard]] int count() const;

    // 按 submissionId 取行（队列「取回编辑 / 立即发送 / 清空」用）；无此 id 返回空。
    Q_INVOKABLE QStringList submissionIds() const;
    Q_INVOKABLE QString textOf(const QString &submissionId) const;
    Q_INVOKABLE QString modeOf(const QString &submissionId) const;
    Q_INVOKABLE bool hasImagesOf(const QString &submissionId) const;
    // 暂存行图片（sendNow 立即发送时随文本一起重发；缺省空表）
    Q_INVOKABLE QVariantList imagesOf(const QString &submissionId) const;
    // write 条目（上下文写入）的 kind 与人话摘要（QueuePanel 的 write 泳道用）；
    // 非 write 条目 / 无此 id 返回空串。
    Q_INVOKABLE QString entryKindOf(const QString &submissionId) const;
    Q_INVOKABLE QString summaryOf(const QString &submissionId) const;

    // pi.inbox.items 差分同步（id 身份；重排发 rowsMoved / layoutChanged）。
    void sync(const QVariantList &items);

signals:
    void countChanged();

private:
    [[nodiscard]] static Row rowFromItem(const QVariantMap &item);
    void applyReorder(const QList<Row> &newRows);  // 同一多重集：找连续块移动
    void applyDiff(const QList<Row> &newRows);     // 有增删：LCS 计划保守应用

    QList<Row> m_rows;
};

}  // namespace steer::piano
