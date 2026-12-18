#include "MathMetrics.h"

#include <qqml.h>

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QJSEngine>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlEngine>
#include <algorithm>

#include "boundary/qt_ownership.h"

namespace {

constexpr const char *kMetricsResource =
    ":/qt/qml/Steer/Steer/thinking/math/vendor/fontMetrics.json";

}  // namespace

QObject *MathMetrics::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    MathMetrics *metrics = steer::boundary::qt::createQt<MathMetrics>();
    metrics->m_engine = jsEngine;
    return metrics;
}

MathMetrics::MathMetrics(QObject *parent) : QObject(parent) { load(); }

void MathMetrics::load() {
    QFile file(QString::fromLatin1(kMetricsResource));
    if (!file.exists()) {
        const QString fallback =
            QDir(QCoreApplication::applicationDirPath())
                .filePath(QStringLiteral("../Steer/thinking/math/vendor/fontMetrics.json"));
        file.setFileName(fallback);
    }
    if (!file.open(QIODevice::ReadOnly)) return;
    const QJsonDocument doc = QJsonDocument::fromJson(file.readAll());
    if (!doc.isObject()) return;
    const QJsonObject root = doc.object();
    const QJsonObject fonts = root.value(QStringLiteral("fonts")).toObject();
    for (auto it = fonts.constBegin(); it != fonts.constEnd(); ++it) {
        const QJsonObject table = it.value().toObject();
        QHash<int, QVariantList> entries;
        entries.reserve(table.size());
        for (auto row = table.constBegin(); row != table.constEnd(); ++row) {
            bool ok = false;
            const int codepoint = row.key().toInt(&ok);
            if (!ok) continue;
            entries.insert(codepoint, row.value().toArray().toVariantList());
        }
        m_fonts.insert(it.key(), entries);
    }
    const QJsonObject sigmas = root.value(QStringLiteral("sigma")).toObject();
    for (auto it = sigmas.constBegin(); it != sigmas.constEnd(); ++it)
        m_sigma.insert(it.key(), it.value().toArray().toVariantList());
}

QString MathMetrics::fontKey(const QString &family, bool bold) {
    static const QHash<QString, QString> kKeys = {
        {QStringLiteral("KaTeX_Main"), QStringLiteral("Main-Regular")},
        {QStringLiteral("KaTeX_Math"), QStringLiteral("Math-Italic")},
        {QStringLiteral("KaTeX_AMS"), QStringLiteral("AMS-Regular")},
        {QStringLiteral("KaTeX_Main_Bold"), QStringLiteral("Main-Bold")},
        {QStringLiteral("KaTeX_Math_BoldItalic"), QStringLiteral("Math-BoldItalic")},
        {QStringLiteral("KaTeX_Size1"), QStringLiteral("Size1-Regular")},
        {QStringLiteral("KaTeX_Size2"), QStringLiteral("Size2-Regular")},
        {QStringLiteral("KaTeX_Size3"), QStringLiteral("Size3-Regular")},
        {QStringLiteral("KaTeX_Size4"), QStringLiteral("Size4-Regular")},
    };
    if (bold && family == QLatin1String("KaTeX_Main")) return QStringLiteral("Main-Bold");
    const auto it = kKeys.constFind(family);
    return it == kKeys.constEnd() ? QString() : it.value();
}

QJSValue MathMetrics::glyph(const QString &family, const QString &text, bool bold) const {
    QJSEngine *eng = m_engine ? m_engine : qmlEngine(this);
    if (!eng || text.isEmpty()) return QJSValue(QJSValue::NullValue);
    const QString key = fontKey(family, bold);
    if (key.isEmpty()) return QJSValue(QJSValue::NullValue);
    const QHash<int, QVariantList> table = m_fonts.value(key);
    if (table.isEmpty()) return QJSValue(QJSValue::NullValue);
    const QList<uint> codePoints = text.toUcs4();
    if (codePoints.isEmpty()) return QJSValue(QJSValue::NullValue);
    const auto it = table.constFind(static_cast<int>(codePoints.first()));
    if (it == table.constEnd()) return QJSValue(QJSValue::NullValue);
    return eng->toScriptValue(it.value());
}

double MathMetrics::sigma(const QString &name, int styleIndex) const {
    const QVariantList values = m_sigma.value(name);
    if (values.isEmpty()) return 0.0;
    const int index = std::clamp(styleIndex, 0, static_cast<int>(values.size()) - 1);
    return values.at(index).toDouble();
}
