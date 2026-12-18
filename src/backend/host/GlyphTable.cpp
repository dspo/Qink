#include "GlyphTable.h"

#include <qqml.h>

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QJSEngine>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlEngine>

#include "boundary/qt_ownership.h"

namespace {

constexpr const char *kGlyphResource = ":/qt/qml/Steer/Steer/GlyphTable.json";

}  // namespace

QObject *GlyphTable::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    GlyphTable *table = steer::boundary::qt::createQt<GlyphTable>();
    table->m_engine = jsEngine;
    return table;
}

GlyphTable::GlyphTable(QObject *parent) : QObject(parent) { load(); }

void GlyphTable::load() {
    QFile file(QString::fromLatin1(kGlyphResource));
    if (!file.exists()) {
        file.setFileName(QDir(QCoreApplication::applicationDirPath())
                             .filePath(QStringLiteral("../Steer/GlyphTable.json")));
    }
    if (!file.open(QIODevice::ReadOnly)) return;
    const QJsonDocument doc = QJsonDocument::fromJson(file.readAll());
    if (!doc.isObject()) return;
    const QJsonObject glyphs = doc.object();
    for (auto it = glyphs.constBegin(); it != glyphs.constEnd(); ++it)
        m_glyphs.insert(it.key(), it.value().toObject().toVariantMap());
}

QJSValue GlyphTable::entry(const QString &name) const {
    if (!m_engine) return QJSValue(QJSValue::NullValue);
    QVariantMap found = m_glyphs.value(name);
    if (found.isEmpty()) found = m_glyphs.value(QStringLiteral("file"));
    if (found.isEmpty()) return QJSValue(QJSValue::NullValue);
    return m_engine->toScriptValue(found);
}
