#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>

class QQmlEngine;
class QJSEngine;

// MathML 布局树的间距/文本工具（原 Steer/thinking/math/mathml-parse.js 迁 C++）。
// 树由 QuickTex 单例产出（TeX → {tag, attrs, children} 节点树，QVariantMap/
// QVariantList 形态，规范化见 MathTree.h）；本类只在布局期做只读查询。
class MathMl : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MathMl(QObject *parent = nullptr);

    Q_INVOKABLE QString textOf(const QVariant &node) const;
    Q_INVOKABLE bool isLargeOp(const QString &text) const;
    Q_INVOKABLE bool isIntegral(const QString &text) const;
    Q_INVOKABLE double lengthToPx(const QVariant &value, double fontSize) const;
    Q_INVOKABLE double spacingBetween(const QVariant &previous, const QVariant &current,
                                      double fontSize) const;
};
