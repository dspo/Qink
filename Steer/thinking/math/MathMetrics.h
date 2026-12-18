#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QJSValue>
#include <QObject>
#include <QString>
#include <QVariantList>

class QQmlEngine;
class QJSEngine;

// KaTeX 字体度量查询（原 Steer/thinking/math/vendor/metrics-lookup.js 与生成式
// fontMetrics.js 数据迁 C++）。QML 只调用 glyph/sigma；数据随 qrc
// fontMetrics.json 分发（源数据 KaTeX 0.19.1 MIT，meta.license 保留）。
class MathMetrics : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MathMetrics(QObject *parent = nullptr);

    Q_INVOKABLE QJSValue glyph(const QString &family, const QString &text, bool bold) const;
    Q_INVOKABLE double sigma(const QString &name, int styleIndex) const;

private:
    void load();
    static QString fontKey(const QString &family, bool bold);

    QJSEngine *m_engine = nullptr;
    QHash<QString, QHash<int, QVariantList>> m_fonts;
    QHash<QString, QVariantList> m_sigma;
};
