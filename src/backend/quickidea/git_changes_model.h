// Git 变更文件模型（QI-016）：按目录/状态展示暂存与未暂存变更。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractListModel>
#include <QJsonArray>
#include <QString>
#include <QVector>

namespace quickidea {

class GitChangesModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("GitChangesModel 由 GitController 持有")
    Q_PROPERTY(int count READ count NOTIFY countChanged)

public:
    enum class Role {
        PathRole = Qt::UserRole + 1,
        RelPathRole,
        StagedRole,
        UnstagedRole,
        RenamedFromRole,
        StatusTextRole,
        StagedTextRole,
        UnstagedTextRole,
    };
    Q_ENUM(Role)

    struct Item {
        QString path;
        QString relPath;
        QString staged;
        QString unstaged;
        QString renamedFrom;
    };

    explicit GitChangesModel(QObject *parent = nullptr);

    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;

    void setFromJson(const QJsonArray &array);
    void clear();
    [[nodiscard]] int count() const { return static_cast<int>(m_items.size()); }
    [[nodiscard]] const Item *itemAt(int row) const;
    [[nodiscard]] static QString kindLetter(const QString &kind);

signals:
    void countChanged();

private:
    QVector<Item> m_items;
};

}  // namespace quickidea
