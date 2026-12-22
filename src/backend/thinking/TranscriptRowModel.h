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
#include <vector>

#include "streamdown/document.h"

// 转录行模型（原 TranscriptStore.js 使用的 QML ListModel 迁入 C++）。
//
// 保持 QML ListModel 消费面：Q_PROPERTY count、Q_INVOKABLE get(index) /
// set(index, patch) / setProperty(index, name, value) / append(row) / remove(index) /
// clear()；delegate role 面由 roleNames() 静态暴露（role: "kind" 等）。
//
// Streaming Markdown：assistant 行在 C++ 侧持有两个 StreamDocument（text /
// thoughts）；流式 delta 走 appendText() 直接增量 append，不构造/拷贝整串
// QML role。text/thoughts role 与 get()/rowAt() 按需从文档 materialize，仅供
// 复制/查找/快照消费。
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
    // 流式 assistant 行持有的 StreamDocument；field = "thoughts" | "text"。
    Q_INVOKABLE streamdown::StreamDocument *streamDocument(int index, const QString &field) const;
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
    // 原始行存储（不 materialize assistant 文本）；供视图模型读取行字段。
    [[nodiscard]] QVariantMap rawRowAt(int index) const;
    void setRowValue(int index, const QString &key, const QVariant &value);
    // 流式主路径：直接向行的 StreamDocument 追加 delta，不发整串拷贝。
    void appendText(int index, const QString &field, const QString &delta);
    // 可见性门控：隐藏时只缓冲 delta，显示时一次解析 flush。
    Q_INVOKABLE void setStreamActive(bool active);
    [[nodiscard]] int lastDraftAssistantIndex() const;
    static const QStringList &rowKeys();

signals:
    void countChanged();

private:
    struct RowDocs {
        streamdown::StreamDocument *thoughts = nullptr;
        streamdown::StreamDocument *text = nullptr;
    };

    static int roleFor(const QString &key);
    [[nodiscard]] bool isAssistantRow(int index) const;
    [[nodiscard]] streamdown::StreamDocument *docFor(int index, const QString &field) const;
    [[nodiscard]] streamdown::StreamDocument *ensureDoc(int index, const QString &field);
    [[nodiscard]] QVariantMap materializedRow(int index) const;
    [[nodiscard]] QVariant rowFieldValue(int index, const QString &key) const;
    void releaseDocs(int index);
    void attachDocsForRow(int index, const QVariantMap &row);
    void wireDocSignals(streamdown::StreamDocument *doc, const QString &field);

    QList<QVariantMap> m_rows;
    QList<RowDocs> m_docs;
    QHash<streamdown::StreamDocument *, int> m_docRows;
    bool m_streamActive = true;
};
