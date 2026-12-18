#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 引用批注载荷纯逻辑（原 Steer/thinking/annotate/QuoteComposer.qml 内嵌 JS 迁入 C++）。
//
// rowFromQuote：把 addQuote(info) 归一为 ListModel 行 {quoteText, comment, spansJson}；
//   info.text 缺失/undefined 视为无效（invalid QVariant）。
// buildQuotes：把 rows 投影为冻结 payload 数组，解析 spansJson 得 source 首锚点
//   与多锚点 anchors；坏 JSON/非数组回落空锚点，不抛异常。
// canFire：发送守卫（trim 后正文空且无引用则不发送）。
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
};
