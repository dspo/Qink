#include "ModelPickerLogic.h"

#include <QList>
#include <QVariantMap>
#include <algorithm>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace {

QString nullishString(const QVariantMap &map, const QString &key, const QString &fallback) {
    const QVariant value = map.value(key);
    if (!value.isValid() || value.isNull()) return fallback;
    return value.toString();
}

}  // namespace

QObject *ModelPickerLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<ModelPickerLogic>();
}

ModelPickerLogic::ModelPickerLogic(QObject *parent) : QObject(parent) {}

QString ModelPickerLogic::formatTokens(double n) const {
    if (std::isnan(n)) return QStringLiteral("NaN");
    if (std::isinf(n) && n > 0.0) return QStringLiteral("Infinity");
    const double floored = std::max(0.0, std::floor(n));
    const QString raw = QString::number(floored, 'f', 0);
    const qsizetype firstGroup = raw.size() % 3;
    QString out;
    out.reserve(raw.size() + raw.size() / 3);
    for (qsizetype i = 0; i < raw.size(); ++i) {
        if (i > 0 && (i - firstGroup) % 3 == 0) out += QLatin1Char(',');
        out += raw.at(i);
    }
    return out;
}

QVariantList ModelPickerLogic::groups(const QVariantList &models, const QString &filter) const {
    struct Group {
        QString provider;
        QString label;
        QVariantList items;
    };

    const QString needle = filter.toLower();
    QList<Group> grouped;
    QString currentProvider;
    bool hasProvider = false;
    for (const QVariant &entry : models) {
        const QVariantMap model = entry.toMap();
        const QString providerId = nullishString(model, QStringLiteral("provider"), QString());
        const QString providerName =
            nullishString(model, QStringLiteral("providerName"), providerId);
        const QString modelId = nullishString(model, QStringLiteral("id"), QString());
        const QString modelName = nullishString(model, QStringLiteral("name"), QString());
        const QString haystack = (providerName + QLatin1Char(' ') + providerId + QLatin1Char(' ') +
                                  modelId + QLatin1Char(' ') + modelName)
                                     .toLower();
        if (!needle.isEmpty() && !haystack.contains(needle)) continue;
        if (!hasProvider || providerId != currentProvider) {
            hasProvider = true;
            currentProvider = providerId;
            grouped.append(Group{providerId, providerName, {}});
        }
        grouped.last().items.append(model);
    }

    QVariantList out;
    out.reserve(grouped.size());
    for (const Group &group : grouped) {
        out.append(QVariantMap{
            {QStringLiteral("provider"), group.provider},
            {QStringLiteral("label"), group.label},
            {QStringLiteral("items"), group.items},
        });
    }
    return out;
}
