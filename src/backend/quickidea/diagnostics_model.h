// 问题面板数据模型（QI-010）：后端 Diagnostics 事件按 (path, source) 整体替换后
// 合并为平铺列表；点击行经 InsightController 跳转到对应文件位置。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QString>
#include <QVariant>
#include <QVector>

namespace quickidea {

class DiagnosticsModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("DiagnosticsModel 由 InsightController 持有")

public:
    enum class Role {
        PathRole = Qt::UserRole + 1,
        RelPathRole,
        LineRole,
        ColRole,
        EndLineRole,
        EndColRole,
        SeverityRole,
        MessageRole,
        SourceRole,
        CodeRole,
    };
    Q_ENUM(Role)

    struct Item {
        QString path;
        QString relPath;
        QString severity;  // error / warning / info / hint
        QString message;
        QString source;
        QString code;
        int line = 0;
        int col = 0;
        int endLine = 0;
        int endCol = 0;
    };

    explicit DiagnosticsModel(QObject *parent = nullptr);

    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;

    void setItems(QVector<Item> items);
    [[nodiscard]] const QVector<Item> &items() const { return m_items; }
    [[nodiscard]] const Item *itemAt(int row) const;

private:
    QVector<Item> m_items;
};

}  // namespace quickidea
