#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QObject>
#include <QString>
#include <QVariant>

class QQmlEngine;
class QJSEngine;

// MathML 迷你解析/间距/文本工具（原 Steer/thinking/math/mathml-parse.js 迁 C++）。
// parseMathML 输出的节点树为普通 QVariantMap/QVariantList，经 QJSValue 返回 QML。
class MathMl : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MathMl(QObject *parent = nullptr);

    Q_INVOKABLE QJSValue parseMathML(const QVariant &html) const;
    Q_INVOKABLE QString textOf(const QVariant &node) const;
    Q_INVOKABLE bool isLargeOp(const QString &text) const;
    Q_INVOKABLE bool isIntegral(const QString &text) const;
    Q_INVOKABLE double lengthToPx(const QVariant &value, double fontSize) const;
    Q_INVOKABLE double spacingBetween(const QVariant &previous, const QVariant &current,
                                      double fontSize) const;

private:
    QJSEngine *m_engine = nullptr;
};
