#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QByteArray>
#include <QHash>
#include <QList>
#include <QMetaObject>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariant>
#include <QVariantMap>
#include <vector>

#include "TranscriptRowModel.h"

namespace streamdown {
class StreamDocument;
}

// 扁平 row×block 视口模型（评审 §C-1）：
// - 非 assistant 行原样透传（角色面与 TranscriptRowModel 对齐）；
// - assistant 行展开为 thinkingHead + thoughts 块 + 正文块 + assistantCaret +
//   assistantTruncated（仅行被截断）+ assistantActions（仅轮末行，issues-1222 #6）
//   的视口项；块粒度由外层 ListView 虚拟化；
// - 监听 StreamDocument 增量信号，只更新对应视口项（不重建已完成块）。
class TranscriptViewportModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(
        TranscriptRowModel *rowsModel READ rowsModel WRITE setRowsModel NOTIFY rowsModelChanged)
    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class ExtraRole : int {
        RowIndexRole = Qt::UserRole + 512,
        HeadTitleRole,
        HeadVisibleRole,
        ThoughtsOpenRole,
        BlockKindRole,
        BlockHtmlRole,
        BlockTextRole,
        BlockLanguageRole,
        BlockHasMathRole,
        BlockStatusRole,
        BlockStreamingRole,
        BlockIdRole,
        BlockIsThoughtsRole,
        EntryKindRole,
        BlockPlainTextRole,
        BlockHeadingLevelRole,
    };
    Q_ENUM(ExtraRole)

    explicit TranscriptViewportModel(QObject *parent = nullptr);
    ~TranscriptViewportModel() override;

    int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    QVariant data(const QModelIndex &index, int role) const override;
    QHash<int, QByteArray> roleNames() const override;

    TranscriptRowModel *rowsModel() const;
    void setRowsModel(TranscriptRowModel *model);
    int count() const;

    Q_INVOKABLE void toggleThinking(int rowIndex);
    Q_INVOKABLE void setProperty(int rowIndex, const QString &property, const QVariant &value);
    Q_INVOKABLE int itemIndexForRow(int rowIndex) const;
    Q_INVOKABLE int anchorIndexForRow(int rowIndex) const;
    Q_INVOKABLE int itemIndexForRowEntry(int rowIndex, const QString &entryKind) const;
    Q_INVOKABLE int blockIndexForRow(int rowIndex, bool thoughts, int block = 0) const;
    Q_INVOKABLE int rowIndexForItem(int viewportIndex) const;

signals:
    void rowsModelChanged();
    void countChanged();

private:
    enum class EntryKind : int {
        Row = 0,
        ThinkingHead,
        AssistantBlock,
        AssistantCaret,
        AssistantTruncated,
        AssistantActions,
    };

    struct Entry {
        EntryKind entryKind = EntryKind::Row;
        QString kind;
        int sourceRow = -1;
        QVariantMap rowValues;
        QString rowId;
        QString turnId;
        bool streaming = false;
        bool hit = false;
        int hitSeq = -1;
        QString headTitle;
        bool headVisible = false;
        bool thoughtsOpen = false;
        bool isThoughts = false;
        int docRow = -1;
        int blockKind = 0;
        QString blockId;
        QString blockHtml;
        QString blockText;
        QString blockLanguage;
        bool blockHasMath = false;
        int blockStatus = 0;
        bool blockStreaming = false;
        bool blockPlainText = false;
        int blockHeadingLevel = 0;
    };

    struct RowInfo {
        bool assistant = false;
        int firstEntry = 0;
        bool thoughtsOpen = false;
        bool userToggled = false;
        streamdown::StreamDocument *thoughtsDoc = nullptr;
        streamdown::StreamDocument *textDoc = nullptr;
        std::vector<int> thoughtEntries;
        std::vector<int> textEntries;
        std::vector<QMetaObject::Connection> conns;
    };

    void rebuildAll();
    void appendRowsIncremental(int first, int last);
    void clearInfos();
    void adjustIndicesFrom(int pos, int delta);
    [[nodiscard]] Entry makeRowEntry(int rowIndex, const QVariantMap &raw) const;
    [[nodiscard]] Entry makeBlockEntry(int rowIndex, const QVariantMap &raw, bool thoughts,
                                       streamdown::StreamDocument *doc, int docRow) const;
    [[nodiscard]] std::vector<Entry> buildAssistantEntries(int rowIndex, const QVariantMap &raw,
                                                           streamdown::StreamDocument *thoughtsDoc,
                                                           streamdown::StreamDocument *textDoc,
                                                           bool thoughtsOpen) const;
    void appendAssistantEntries(int rowIndex, const QVariantMap &raw, RowInfo *info);
    void shiftIndicesForLaterRows(int rowIndex, int pos, int delta);
    void refreshAssistantEntries(int rowIndex);
    void connectDocSignals(int rowIndex, RowInfo *info);
    void applyThoughtsOpen(int rowIndex, bool open, bool userToggle);
    void updateBlockEntry(Entry *entry, streamdown::StreamDocument *doc, int docRow) const;
    void emitHeadChanged(int rowIndex, const QVector<int> &roles);
    void handleSourceDataChanged(const QModelIndex &topLeft, const QModelIndex &bottomRight,
                                 const QList<int> &roles);
    void handleDocDataChanged(int rowIndex, bool thoughts, const QModelIndex &topLeft,
                              const QModelIndex &bottomRight, const QList<int> &roles);
    void handleDocRowsInserted(int rowIndex, bool thoughts, int first, int last);
    void handleDocResetOrRemoved(int rowIndex);
    void handleFirstBlockTextChanged(int rowIndex, bool thoughts);
    void handleDocTruncatedChanged(int rowIndex);

    QPointer<TranscriptRowModel> m_rowsModel;
    std::vector<Entry> m_entries;
    std::vector<RowInfo> m_infos;
    std::vector<QMetaObject::Connection> m_sourceConns;
    bool m_rebuilding = false;
};
