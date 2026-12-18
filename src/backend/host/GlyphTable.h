#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QJSValue>
#include <QObject>
#include <QString>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 图标字形表（原 Steer/GlyphTable.js 数据迁 C++ 单例，JSON 资源随模块分发）。
class GlyphTable : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit GlyphTable(QObject *parent = nullptr);

    Q_INVOKABLE QJSValue entry(const QString &name) const;

private:
    void load();
    QJSEngine *m_engine = nullptr;
    QHash<QString, QVariantMap> m_glyphs;
};
