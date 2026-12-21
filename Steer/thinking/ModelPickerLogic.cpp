#include "ModelPickerLogic.h"

#include <QList>
#include <QMetaType>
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

QString ModelPickerLogic::formatContext(double tokens) const {
    if (!std::isfinite(tokens) || tokens <= 0.0) return {};
    const double kilo = std::round(tokens / 1.0e3);
    // K 档四舍五入到 1000K 即并入 M（999999 → 1M，与 1e6 → 1M 不跳档）
    if (tokens >= 1.0e6 || kilo >= 1000.0) {
        // 一位小数，整数值不带小数点（1M / 1.5M）；再大也只用 M，不出更大的单位
        QString mega = QString::number(tokens / 1.0e6, 'f', 1);
        if (mega.endsWith(QStringLiteral(".0"))) mega.chop(2);
        return mega + QLatin1Char('M');
    }
    return QString::number(static_cast<qint64>(kilo)) + QLatin1Char('K');
}

QStringList ModelPickerLogic::capabilityTags(const QVariantMap &model) const {
    QStringList tags;
    if (model.value(QStringLiteral("reasoning")).toBool()) tags.append(QStringLiteral("reasoning"));
    // 输入模态：OpenCode 目录透传 modalities.input（QML 传来是 QVariantList，C++ 夹具
    // 可能是 QStringList，两者都认）；缺失或为空（Pi 源目录无此元数据）视为纯文本 chat
    const QVariant input = model.value(QStringLiteral("input"));
    const QMetaType::Type inputType = static_cast<QMetaType::Type>(input.metaType().id());
    bool text = true;
    bool image = false;
    if ((inputType == QMetaType::QVariantList || inputType == QMetaType::QStringList) &&
        !input.toList().isEmpty()) {
        text = false;
        for (const QVariant &entry : input.toList()) {
            const QString modality = entry.toString();
            if (modality == QLatin1String("text")) text = true;
            if (modality == QLatin1String("image")) image = true;
        }
    }
    if (text) tags.append(QStringLiteral("text"));
    if (image) tags.append(QStringLiteral("image"));
    return tags;
}

QString ModelPickerLogic::metaLine(const QVariantMap &model) const {
    QStringList parts = capabilityTags(model);
    const QString context = formatContext(model.value(QStringLiteral("contextWindow")).toDouble());
    if (!context.isEmpty()) parts.append(context);
    const QVariant hasKey = model.value(QStringLiteral("hasKey"));
    if (hasKey.isValid() && !hasKey.toBool()) parts.append(QStringLiteral("no key"));
    return parts.join(QStringLiteral(" \u00b7 "));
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
