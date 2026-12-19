// 补全候选模型（QI-011）：持有 LSP CompletionItem 原始 JSON + 展示字段，
// 支持按输入前缀过滤、排序、异步 resolve 后的原地更新。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractListModel>
#include <QJsonObject>
#include <QString>
#include <QVector>

namespace quickidea {

class CompletionModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("CompletionModel 由 CompletionController 持有")
    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        LabelRole = Qt::UserRole + 1,
        LabelDetailRole,
        DetailRole,
        KindRole,
        DocumentationRole,
        InsertTextRole,
        DeprecatedRole,
        PreselectRole,
        SortTextRole,
        FilterTextRole,
        IsSnippetRole,
    };
    Q_ENUM(Role)

    struct Item {
        QJsonObject raw;
        QString label;
        QString labelDetail;
        QString detail;
        QString kind;
        QString documentation;
        QString insertText;
        QString sortText;
        QString filterText;
        bool deprecated = false;
        bool preselect = false;
        bool isSnippet = false;
        bool resolved = false;
        bool resolveRequested = false;
    };

    explicit CompletionModel(QObject *parent = nullptr);

    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;

    void setItems(QVector<Item> items);
    void setFilter(const QString &prefix);
    void updateItem(int row, const QJsonObject &item);
    void clear();

    static Item parseItem(const QJsonObject &object);

    [[nodiscard]] const Item *itemAt(int row) const;
    [[nodiscard]] Item *itemAt(int row);
    [[nodiscard]] int count() const { return static_cast<int>(m_visible.size()); }
    [[nodiscard]] const QVector<Item> &items() const { return m_items; }
    [[nodiscard]] QString prefix() const { return m_prefix; }

private:
    [[nodiscard]] bool matches(const Item &item) const;
    void rebuildVisible();

    QVector<Item> m_items;
    QVector<int> m_visible;
    QString m_prefix;

signals:
    void countChanged();
};

}  // namespace quickidea
