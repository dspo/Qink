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
// commandItemsFrom / fileItemsFrom / modelItemsFrom 与生产真源共用同一模糊排序内核
//（FuzzyMatch.h，ModelPickerLogic::groups 同源）；mock 表仅 bench 与 mock 模式使用。
// 参数领地（"/cmd arg" 形状）：modelItemsFrom 无状态——QML 每次传会话真清单 rows
//（Composer.thinkingModels / piModels 同一份），每行 label = provider/id（/model 消费
// 的路由键）、detail = provider · name（ModelRowLabel.h，与 ModelPickerLogic::displayLabel
// 同源）；thinkingItems 列七档。空 query 列全表（目录序）。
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
    // 参数领地真源（无状态：rows 由 QML 每次传入，同 fileItemsFrom 范式）
    Q_INVOKABLE QVariantList modelItemsFrom(const QVariantList &rows, const QString &query) const;
    Q_INVOKABLE QVariantList thinkingItems(const QString &query) const;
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
