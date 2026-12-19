// 导航结果模型（QI-013）：引用 / 文档符号 / 工作区符号 / 层级列表共用。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractListModel>
#include <QString>
#include <QVector>

namespace quickidea {

class LocationModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("LocationModel 由 NavigationController 持有")
    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        NameRole = Qt::UserRole + 1,
        DetailRole,
        KindRole,
        PathRole,
        RelPathRole,
        LineRole,
        ColRole,
        EndLineRole,
        EndColRole,
    };
    Q_ENUM(Role)

    struct Item {
        QString name;
        QString detail;
        QString kind;
        QString path;
        QString relPath;
        int line = 0;
        int col = 0;
        int endLine = 0;
        int endCol = 0;
    };

    explicit LocationModel(QObject *parent = nullptr);

    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;

    void setItems(QVector<Item> items);
    void clear();

    [[nodiscard]] int count() const { return static_cast<int>(m_items.size()); }
    [[nodiscard]] const Item *itemAt(int row) const;
    [[nodiscard]] const QVector<Item> &items() const { return m_items; }

signals:
    void countChanged();

private:
    QVector<Item> m_items;
};

}  // namespace quickidea
