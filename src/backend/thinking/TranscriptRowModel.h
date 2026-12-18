#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QByteArray>
#include <QHash>
#include <QList>
#include <QString>
#include <QStringList>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

// 转录行模型（原 TranscriptStore.js 使用的 QML ListModel 迁入 C++）。
//
// 保持 QML ListModel 消费面：Q_PROPERTY count、Q_INVOKABLE get(index) /
// set(index, patch) / setProperty(index, name, value) / append(row) / remove(index) /
// clear()；delegate role 面由 roleNames() 静态暴露（role: "kind" 等）。
class TranscriptRowModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    explicit TranscriptRowModel(QObject *parent = nullptr);

    int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    QVariant data(const QModelIndex &index, int role) const override;
    QHash<int, QByteArray> roleNames() const override;

    int count() const;

    Q_INVOKABLE QVariantMap get(int index) const;
    // 左侧 user message rail 快照：[{rowIndex,rowId,userText,assistantText,running}]
    Q_INVOKABLE QVariantList railItems() const;
    // 轻量结构快照（不含预览正文，流式期每事件比较不拷贝累积文本）：
    // [{rowIndex,rowId,running,assistantReady}]
    Q_INVOKABLE QVariantList railStructure() const;
    Q_INVOKABLE void set(int index, const QVariantMap &patch);
    Q_INVOKABLE void setProperty(int index, const QString &property, const QVariant &value);
    Q_INVOKABLE void append(const QVariantMap &row);
    Q_INVOKABLE void remove(int index);
    Q_INVOKABLE void clear();

    QVariantMap rowAt(int index) const;
    void setRowValue(int index, const QString &key, const QVariant &value);

signals:
    void countChanged();

private:
    static const QStringList &rowKeys();
    static int roleFor(const QString &key);

    QList<QVariantMap> m_rows;
};
