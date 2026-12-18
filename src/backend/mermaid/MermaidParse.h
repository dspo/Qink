#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QObject>
#include <QString>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 纯 mermaid flowchart 子集解析器（原 Steer/thinking/mermaid/mermaid-parse.js
// 迁 C++）。输出与渲染无关的图结构 QVariantMap，经 QJSValue 返回 QML。
class MermaidParse : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MermaidParse(QObject *parent = nullptr);

    Q_INVOKABLE QJSValue parse(const QString &src) const;

private:
    QJSEngine *engine() const;
    QJSEngine *m_engine = nullptr;
};
