#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 引用批注载荷纯逻辑（原 Steer/piano/annotate/QuoteComposer.qml 内嵌 JS 迁入 C++）。
//
// rowFromQuote：把 addQuote(info) 归一为行 {quoteText, comment, spansJson}；
//   info.text 缺失/undefined 视为无效（invalid QVariant）；兼容恢复载荷的
//   source / anchors 两种锚点形状。
// buildQuotes：把 rows 投影为冻结 payload 数组，解析 spansJson 得 source 首锚点
//   与多锚点 anchors；坏 JSON/非数组回落空锚点，不抛异常。
// canFire：发送守卫（trim 后正文空且无引用则不发送）。
// appendRow / updateComment / removeRow / insertRow / restoreRows：作用域列表的
//   不可变增删改（同段重复更新、条数/总长/单条上限校验、撤销恢复）。
// markSentRows / markItems：发送 ACK 后把现批注记入已发送表，并合成正文标记源
//   （现批注优先、已发送独立编号、同段多次发送只留最新）。
class QuoteComposerLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit QuoteComposerLogic(QObject *parent = nullptr);

    Q_INVOKABLE QVariant rowFromQuote(const QVariantMap &info) const;
    Q_INVOKABLE QVariantList buildQuotes(const QVariantList &rows) const;
    Q_INVOKABLE bool canFire(const QString &text, int quoteCount) const;
    // 组装发送正文：每条引用为 markdown blockquote（可带 comment 批注行）。
    Q_INVOKABLE QString composeMessage(const QString &text, const QVariantList &quotes) const;

    Q_INVOKABLE QVariantMap appendRow(const QVariantList &rows, const QVariantMap &info,
                                      const QString &comment, const QString &id) const;
    Q_INVOKABLE QVariantList updateComment(const QVariantList &rows, const QString &id,
                                           const QString &comment) const;
    Q_INVOKABLE QVariantMap removeRow(const QVariantList &rows, const QString &id) const;
    Q_INVOKABLE QVariantList insertRow(const QVariantList &rows, const QVariantMap &item,
                                       int index) const;
    Q_INVOKABLE QVariantMap restoreRows(const QVariantList &rows, const QVariantList &items,
                                        int nextId) const;
    // 选区是否命中作用域里已有的同段批注；命中返回 {found, index, id, ...}。
    Q_INVOKABLE QVariantMap duplicateInfo(const QVariantList &rows, const QVariantMap &info) const;
    Q_INVOKABLE QVariantList markSentRows(const QVariantList &liveRows,
                                          const QVariantList &sentRows) const;
    Q_INVOKABLE QVariantList markItems(const QVariantList &liveRows,
                                       const QVariantList &sentRows) const;
};
