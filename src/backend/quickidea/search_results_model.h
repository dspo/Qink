// 全局搜索流式结果模型（QI-006）：按文件分组平铺展示——每文件一行头（kind=file，
// count 为该文件匹配数），其下每个匹配一行（kind=match，line 0-based、UTF-16 列范围）。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QAbstractListModel>
#include <QHash>
#include <QString>
#include <QVariant>
#include <QVector>

namespace quickidea {

class SearchResultsModel : public QAbstractListModel {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("SearchResultsModel 由 QuickIdeaController 持有")

public:
    enum class Role {
        KindRole = Qt::UserRole + 1,
        PathRole,
        RelPathRole,
        LineRole,
        TextRole,
        ColStartRole,
        ColEndRole,
        TextOffsetRole,
        CountRole,
    };
    Q_ENUM(Role)

    struct Match {
        int line = 0;  // 0-based
        int colStart = 0;
        int colEnd = 0;
        int textOffset = 0;
        QString text;
    };

    explicit SearchResultsModel(QObject *parent = nullptr);

    [[nodiscard]] QHash<int, QByteArray> roleNames() const override;
    [[nodiscard]] int rowCount(const QModelIndex &parent = QModelIndex()) const override;
    [[nodiscard]] QVariant data(const QModelIndex &index, int role) const override;

    void beginSearch();
    void addFile(const QString &path, const QString &relPath, const QVector<Match> &matches);
    void clear();
    [[nodiscard]] Q_INVOKABLE bool isMatchRow(int row) const;
    [[nodiscard]] Q_INVOKABLE int nextMatchRow(int from, int delta) const;

private:
    struct Row {
        QString kind;
        QString path;
        QString relPath;
        QString text;
        int line = 0;
        int colStart = 0;
        int colEnd = 0;
        int textOffset = 0;
        int count = 0;
    };

    QVector<Row> m_rows;
};

}  // namespace quickidea
