#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QVariant>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// mermaid flowchart 分层布局（原 Steer/thinking/mermaid/mermaid-layout.js 迁 C++）。
// 输入 parsed {nodes, edges, direction}、nodeSizes、labelSizes；输出
// {width, height, nodes:[{id,label,shape,x,y,w,h}], edges:[{points,arrowPoints,
//   label,labelX,labelY,labelW,labelH,style}]}。
class MermaidLayout : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MermaidLayout(QObject *parent = nullptr);

    Q_INVOKABLE QVariantMap layout(const QVariant &parsed, const QVariant &nodeSizes,
                                   const QVariant &labelSizes) const;
};
