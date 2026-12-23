#include "ModelPickerLogic.h"

#include <QFontMetricsF>
#include <QList>
#include <QMetaType>
#include <QVariantMap>
#include <algorithm>
#include <cmath>

#include "ModelRowLabel.h"
#include "boundary/qt_ownership.h"
#include "suggest/FuzzyMatch.h"

namespace {

using steer::models::modelLabel;
using steer::models::nullishString;
using steer::models::providerLabel;
using steer::suggest::fuzzy;

// 当前行判定：current 标记，或路由键（provider/id）命中（routeKey 空则不命中）
bool isCurrentRow(const QVariantMap &model) {
    return model.value(QStringLiteral("current")).toBool();
}

bool matchesRouteKey(const QVariantMap &model, const QString &routeKey) {
    return routeKey == steer::models::routeKey(model);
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

bool ModelPickerLogic::modelAcceptsImages(const QVariantList &thinking, const QVariantList &pi,
                                          const QString &source, const QString &routeKey) const {
    const std::optional<QVariantMap> row = findCurrentModel(thinking, pi, source, routeKey);
    if (!row.has_value()) return true;  // 定位不到当前模型：不拦（目录未给信息同口径）
    const QVariant input = row->value(QStringLiteral("input"));
    const QMetaType::Type inputType = static_cast<QMetaType::Type>(input.metaType().id());
    if (inputType != QMetaType::QVariantList && inputType != QMetaType::QStringList) return true;
    if (input.toList().isEmpty()) return true;  // 定义了但为空：视为纯文本目录未给模态
    return capabilityTags(*row).contains(QStringLiteral("image"));
}

QString ModelPickerLogic::metaLine(const QVariantMap &model) const {
    QStringList parts = capabilityTags(model);
    const QString context = formatContext(model.value(QStringLiteral("contextWindow")).toDouble());
    if (!context.isEmpty()) parts.append(context);
    const QVariant hasKey = model.value(QStringLiteral("hasKey"));
    if (hasKey.isValid() && !hasKey.toBool()) parts.append(QStringLiteral("no key"));
    return parts.join(QStringLiteral(" \u00b7 "));
}

QString ModelPickerLogic::displayLabel(const QVariantMap &model) const {
    return steer::models::displayLabel(model);
}

qreal ModelPickerLogic::widestLabelWidth(const QVariantList &models, const QFont &font) const {
    const QFontMetricsF metrics(font);
    qreal widest = 0.0;
    for (const QVariant &entry : models) {
        const qreal width = metrics.horizontalAdvance(displayLabel(entry.toMap()));
        widest = std::max(width, widest);
    }
    return widest;
}

std::optional<QVariantMap> ModelPickerLogic::findCurrentModel(const QVariantList &thinking,
                                                              const QVariantList &pi,
                                                              const QString &source,
                                                              const QString &routeKey) const {
    const bool piSource = source == QLatin1String("pi");
    const QVariantList &current = piSource ? pi : thinking;
    const QVariantList &other = piSource ? thinking : pi;
    for (const QVariant &entry : current) {
        QVariantMap row = entry.toMap();
        if (isCurrentRow(row)) return row;
    }
    for (const QVariant &entry : current) {
        QVariantMap row = entry.toMap();
        if (matchesRouteKey(row, routeKey)) return row;
    }
    for (const QVariant &entry : other) {
        QVariantMap row = entry.toMap();
        if (isCurrentRow(row) || matchesRouteKey(row, routeKey)) return row;
    }
    return std::nullopt;
}

QString ModelPickerLogic::currentModelLabel(const QVariantList &thinking, const QVariantList &pi,
                                            const QString &source, const QString &routeKey) const {
    const std::optional<QVariantMap> row = findCurrentModel(thinking, pi, source, routeKey);
    return row.has_value() ? displayLabel(*row) : routeKey;
}

QString ModelPickerLogic::currentModelName(const QVariantList &thinking, const QVariantList &pi,
                                           const QString &source, const QString &routeKey) const {
    const std::optional<QVariantMap> row = findCurrentModel(thinking, pi, source, routeKey);
    return row.has_value() ? modelLabel(*row) : routeKey;
}

QVariantList ModelPickerLogic::groups(const QVariantList &models, const QString &filter) const {
    struct Scored {
        QVariantMap model;
        int score = 0;
    };
    struct Group {
        QString provider;
        QString label;
        QList<Scored> items;
        int bestScore = 0;
    };

    // 目录序扫描：按 providerId 连续段成组，组内记命中项与得分。筛选走 suggest 同一
    // 模糊内核（provider 展示名 / provider id / model id / model name 四字段并集 haystack
    // 子序列命中）；空 filter 全零分。
    QList<Group> grouped;
    for (const QVariant &entry : models) {
        const QVariantMap model = entry.toMap();
        const QString providerId = nullishString(model, QStringLiteral("provider"), QString());
        const QString providerName = providerLabel(model);
        const QString modelId = nullishString(model, QStringLiteral("id"), QString());
        const QString modelName = nullishString(model, QStringLiteral("name"), QString());
        const QString haystack = providerName + QLatin1Char(' ') + providerId + QLatin1Char(' ') +
                                 modelId + QLatin1Char(' ') + modelName;
        const auto match = fuzzy(haystack, filter);
        if (!match) continue;
        if (grouped.isEmpty() || grouped.last().provider != providerId) {
            Group group{.provider = providerId,
                        .label = providerName,
                        .items = {},
                        .bestScore = match->score};
            grouped.append(group);
        }
        grouped.last().items.append(Scored{.model = model, .score = match->score});
        grouped.last().bestScore = std::max(grouped.last().bestScore, match->score);
    }

    // 组按组内最高分降序、组内项按分降序；同分稳定（目录序 / 首见序）
    std::stable_sort(grouped.begin(), grouped.end(),
                     [](const Group &a, const Group &b) { return a.bestScore > b.bestScore; });
    QVariantList out;
    out.reserve(grouped.size());
    for (Group &group : grouped) {
        std::stable_sort(group.items.begin(), group.items.end(),
                         [](const Scored &a, const Scored &b) { return a.score > b.score; });
        QVariantList items;
        items.reserve(group.items.size());
        for (const Scored &item : group.items) items.append(item.model);
        out.append(QVariantMap{
            {QStringLiteral("provider"), group.provider},
            {QStringLiteral("label"), group.label},
            {QStringLiteral("items"), items},
        });
    }
    return out;
}
