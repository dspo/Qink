#pragma once

#include <QString>
#include <QVariant>
#include <QVariantMap>

// 模型清单行的标签投影（原 ModelPickerLogic.cpp 匿名助手，抽为共享头）。清单行形状
// {provider, providerName, id, name, ...}（Composer.thinkingModels / piModels，
// ModelPicker 与 /model 参数候选消费同一份）。五条规则：
//   nullishString：缺键 / null 回落 fallback，显式空串保留；
//   providerLabel：provider 段 = providerName（nullish）|| provider id；
//   modelLabel：模型段 = name（非空）|| id；
//   displayLabel：「provider · name」，缺一段只显另一段（模型触发钮标签、分组标、
//     /model 候选 detail 同形）；
//   routeKey：路由键 provider/id（/model 真正消费的参数、当前模型定位键）。
// ModelPickerLogic 与 SuggestSources::modelItemsFrom 同源，两处不得各留副本。
namespace steer::models {

inline QString nullishString(const QVariantMap &map, const QString &key, const QString &fallback) {
    const QVariant value = map.value(key);
    if (!value.isValid() || value.isNull()) return fallback;
    return value.toString();
}

inline QString providerLabel(const QVariantMap &model) {
    return nullishString(model, QStringLiteral("providerName"),
                         nullishString(model, QStringLiteral("provider"), QString()));
}

inline QString modelLabel(const QVariantMap &model) {
    const QString name = nullishString(model, QStringLiteral("name"), QString());
    return !name.isEmpty() ? name : nullishString(model, QStringLiteral("id"), QString());
}

inline QString displayLabel(const QVariantMap &model) {
    QString provider = providerLabel(model);
    QString name = modelLabel(model);
    if (provider.isEmpty()) return name;
    if (name.isEmpty()) return provider;
    return provider + QStringLiteral(" \u00b7 ") + name;
}

inline QString routeKey(const QVariantMap &model) {
    return nullishString(model, QStringLiteral("provider"), QString()) + QLatin1Char('/') +
           nullishString(model, QStringLiteral("id"), QString());
}

}  // namespace steer::models
