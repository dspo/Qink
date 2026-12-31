#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QList>
#include <QMetaObject>
#include <QPointer>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

// 工具调用模型（Piano 子应用数据层）：一行一个工具调用，转录顺序。三源 join——
// assistant 条目的 toolCall 块（callId/name/arguments/entryId）、pi.tool-result
// 条目（按 toolCallId：isError/text/images/details/resultEntryId）、pi.live.tools
// 槽（按 callId：status/output/details）。rebuild 整体重算后按 callId 差分。

namespace steer::piano {

class PianoToolCallModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoToolCallModel 由 Piano 频道控制器持有")

    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        CallIdRole = Qt::UserRole + 1,
        NameRole,
        ArgumentsRole,  // toolCall.arguments（无则空 map）
        StatusRole,     // 有结果 "done"；参数解析失败 "invalid"；否则槽 status，否则 "pending"
        OutputRole,     // 槽保留的运行中输出（缺省空串）
        IsErrorRole,    // 结果 isError 或参数解析失败（否则 false）
        HasResultRole,
        ResultTextRole,      // 结果 text 块拼接
        ResultImagesRole,    // 结果 image 块原样（{ dataBase64?, mimeType, … } 不转译）
        DetailsRole,         // 结果 details 优先，否则槽 details，否则空 map
        EntryIdRole,         // 发起调用的 assistant 条目
        ResultEntryIdRole,   // 结果条目（未到则空）
        ArgumentsErrorRole,  // toolCall.argumentsError（模型输出截断/参数 JSON 解析失败）
    };
    Q_ENUM(Role)

    struct Row {
        QString callId;
        QString name;
        QVariantMap arguments;
        QString status;
        QString output;
        bool isError = false;
        bool hasResult = false;
        QString resultText;
        QVariantList resultImages;
        QVariantMap details;
        QString entryId;
        QString resultEntryId;
        QString argumentsError;
        bool operator==(const Row &) const = default;
    };

    explicit PianoToolCallModel(QObject *parent = nullptr);

    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;
    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;

    [[nodiscard]] int count() const;

    // callId → 行下标（无则 -1）；行访问（越界返回共享空行）。PianoToolCallRef 用。
    [[nodiscard]] int rowOf(const QString &callId) const;
    [[nodiscard]] const Row &rowAt(int row) const;

    // 条目窗口（或全量）+ pi.live 文档整体重算行序，按 callId 差分发信号。
    // live.generation.message 里尚未提交的 toolCall 块也造行（entryId 空 = 流式中），
    // pi.live.tools 槽位再按 callId 增强——流式尾巴与转录同一张表。
    void rebuild(const QVariantList &entries, const QVariantMap &live);

signals:
    void countChanged();

private:
    QList<Row> m_rows;
    QVariantList m_entries;
    QVariantList m_liveCalls;
    QVariantList m_slots;
};

// 工具调用的类型化引用：按 callId 指进 PianoToolCallModel 的一行，随模型任何变化
// （插入/删除/dataChanged）重读并按字段发 NOTIFY。转录 delegate 的 toolCall 块与
// 流式尾巴经它绑到调用行的状态/结果上——QML 里按主键找模型行没有声明式写法。
class PianoToolCallRef : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(
        steer::piano::PianoToolCallModel *model READ model WRITE setModel NOTIFY modelChanged)
    Q_PROPERTY(QString callId READ callId WRITE setCallId NOTIFY callIdChanged)
    Q_PROPERTY(bool found READ found NOTIFY foundChanged)
    Q_PROPERTY(QString name READ name NOTIFY nameChanged)
    Q_PROPERTY(QVariantMap arguments READ arguments NOTIFY argumentsChanged)
    Q_PROPERTY(QString status READ status NOTIFY statusChanged)
    Q_PROPERTY(QString output READ output NOTIFY outputChanged)
    Q_PROPERTY(bool isError READ isError NOTIFY isErrorChanged)
    Q_PROPERTY(bool hasResult READ hasResult NOTIFY hasResultChanged)
    Q_PROPERTY(QString resultText READ resultText NOTIFY resultTextChanged)
    Q_PROPERTY(QVariantList resultImages READ resultImages NOTIFY resultImagesChanged)
    Q_PROPERTY(QVariantMap details READ details NOTIFY detailsChanged)
    Q_PROPERTY(QString argumentsError READ argumentsError NOTIFY argumentsErrorChanged)

public:
    explicit PianoToolCallRef(QObject *parent = nullptr);

    [[nodiscard]] PianoToolCallModel *model() const;
    void setModel(PianoToolCallModel *model);
    [[nodiscard]] QString callId() const;
    void setCallId(const QString &callId);
    [[nodiscard]] bool found() const;
    [[nodiscard]] QString name() const;
    [[nodiscard]] QVariantMap arguments() const;
    [[nodiscard]] QString status() const;
    [[nodiscard]] QString output() const;
    [[nodiscard]] bool isError() const;
    [[nodiscard]] bool hasResult() const;
    [[nodiscard]] QString resultText() const;
    [[nodiscard]] QVariantList resultImages() const;
    [[nodiscard]] QVariantMap details() const;
    [[nodiscard]] QString argumentsError() const;

signals:
    void modelChanged();
    void callIdChanged();
    void foundChanged();
    void nameChanged();
    void argumentsChanged();
    void statusChanged();
    void outputChanged();
    void isErrorChanged();
    void hasResultChanged();
    void resultTextChanged();
    void resultImagesChanged();
    void detailsChanged();
    void argumentsErrorChanged();

private slots:
    void refresh();

private:
    QPointer<PianoToolCallModel> m_model;
    QString m_callId;
    PianoToolCallModel::Row m_row;
    bool m_found = false;
    QList<QMetaObject::Connection> m_modelConnections;
};

}  // namespace steer::piano
