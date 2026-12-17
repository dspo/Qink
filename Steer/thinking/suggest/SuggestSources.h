#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantList>

class QQmlEngine;
class QJSEngine;

// Suggest 触发形状 + 模糊排序内核 + mock 源（原 Steer/thinking/suggest/
// SuggestSources.js 迁入 C++，QML API 语义保持）。
//
// 每个触发符暴露「触发形状」与数据；matchSlash/matchFile 返回 {tokenStart,
// query[, replaceFrom]}，失配返回无效 QVariant（QML 侧 null/undefined 均可判空）。
// commandItemsFrom / fileItemsFrom 与生产真源共用同一模糊排序内核；mock 表仅
// bench 与 mock 模式使用。
class SuggestSources : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit SuggestSources(QObject *parent = nullptr);

    // 匹配高亮色随主题注入（Theme.info 等），供 richLabel 现取。
    Q_INVOKABLE void init(const QString &highlightColor);

    Q_INVOKABLE QVariantList commands() const;
    Q_INVOKABLE QVariantList commandItemsFrom(const QVariantList &table,
                                              const QString &query) const;
    Q_INVOKABLE QVariantList commandItems(const QString &query) const;
    Q_INVOKABLE QVariant argumentItems(const QString &query) const;
    Q_INVOKABLE QVariantList fileItemsFrom(const QVariantList &rows, const QString &query,
                                           int cap) const;
    Q_INVOKABLE QVariantList fileItems(const QString &query, int limit) const;

    // 触发形状：match(before) -> {tokenStart, query, replaceFrom?} | 无效
    Q_INVOKABLE QVariant matchSlash(const QString &before) const;
    Q_INVOKABLE QVariant matchFile(const QString &before) const;

private:
    QString m_hlOpen;
    QString m_hlClose;
};
