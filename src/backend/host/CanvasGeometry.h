#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 画布布局/拖拽/投影纯几何（原 Steer/CanvasView.qml 内嵌几何函数迁 C++）。
// 所有方法以 CanvasView QObject 为上下文读取 layout/sizeOverrides/sepDragging/
// dpr/snapUnit/drag 等状态，经引擎单例访问 ShellStore/Theme 查询。
class CanvasGeometry : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit CanvasGeometry(QObject *parent = nullptr);

    Q_INVOKABLE qreal snap(QObject *canvas, qreal value) const;
    Q_INVOKABLE QVariantMap buildFlat(QObject *canvas) const;
    Q_INVOKABLE QVariantMap nodeGeom(QObject *canvas, const QString &nid) const;
    Q_INVOKABLE QVariantMap childGeom(QObject *canvas, const QVariant &node, int index, qreal nx,
                                      qreal ny, qreal nw, qreal nh, const QVariant &sizes) const;
    Q_INVOKABLE QVariantList sizesFor(QObject *canvas, const QVariant &node) const;
    Q_INVOKABLE void setSizeOverride(QObject *canvas, const QString &nid,
                                     const QVariant &arr) const;
    Q_INVOKABLE void commitSizeOverride(QObject *canvas, const QString &nid) const;
    Q_INVOKABLE qreal tabWidthFor(QObject *canvas, qreal trackW, int n) const;
    Q_INVOKABLE QVariant computeDrop(QObject *canvas, qreal px, qreal py) const;
    Q_INVOKABLE void performDrop(QObject *canvas) const;
    Q_INVOKABLE QVariantMap projectionFor(QObject *canvas, const QString &sheetId) const;
};
