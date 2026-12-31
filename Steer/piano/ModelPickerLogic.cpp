#include "ModelPickerLogic.h"

#include <QCoreApplication>
#include <QDateTime>
#include <QList>
#include <QMetaType>
#include <QVariantMap>
#include <algorithm>
#include <cmath>

#include "ModelRowLabel.h"
#include "boundary/qt_ownership.h"
#include "suggest/FuzzyMatch.h"

namespace {

using steer::models::nullishString;
using steer::models::providerLabel;
using steer::suggest::fuzzy;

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

QString ModelPickerLogic::contextUsageReadout(double contextTokens, double contextWindow,
                                              double inputTokens, double cacheReadTokens,
                                              double cacheWriteTokens) const {
    if (!std::isfinite(contextTokens) || contextTokens <= 0.0) return {};
    if (!std::isfinite(contextWindow) || contextWindow <= 0.0) return {};
    const auto compact = [this](double tokens) {
        return tokens < 1000.0 ? formatTokens(tokens) : formatContext(tokens);
    };
    const QString used = compact(contextTokens);
    const QString limit = compact(contextWindow);
    if (used.isEmpty() || limit.isEmpty()) return {};
    const auto nonNegative = [](double value) {
        return std::isfinite(value) && value > 0.0 ? value : 0.0;
    };
    const double promptTokens =
        nonNegative(inputTokens) + nonNegative(cacheReadTokens) + nonNegative(cacheWriteTokens);
    const auto percent = [](double part, double whole) {
        return static_cast<int>(std::min(100.0, std::max(0.0, std::round(part * 100.0 / whole))));
    };
    const int usedPercent = percent(contextTokens, contextWindow);
    const int cachePercent =
        promptTokens > 0.0 ? percent(nonNegative(cacheReadTokens), promptTokens) : 0;
    return used + QLatin1Char('/') + limit + QLatin1Char(' ') + QString::number(usedPercent) +
           QStringLiteral("% \u00b7 ") + QString::number(cachePercent) + QStringLiteral("% cache");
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

QString ModelPickerLogic::displayLabel(const QVariantMap &model) const {
    return steer::models::displayLabel(model);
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

namespace {

QString trLine(const char *text) { return QCoreApplication::translate("ModelPickerLogic", text); }

// 相对时间的粗档文案（本地时区；缺失 / 已过回空或「即将」）
QString relativeReset(const QString &resetsAt) {
    const QDateTime at = QDateTime::fromString(resetsAt, Qt::ISODate);
    if (!at.isValid()) return {};
    const qint64 secs = QDateTime::currentDateTime().secsTo(at);
    if (secs <= 0) return trLine("即将");
    if (secs < 3600) return trLine("%1 分钟后").arg(qMax<qint64>(1, secs / 60));
    if (secs < 86400) return trLine("%1 小时后").arg(secs / 3600);
    return trLine("%1 天后").arg(secs / 86400);
}

QString windowLine(const QString &label, const QVariantMap &window) {
    if (window.isEmpty()) return {};
    const int percent = window.value(QStringLiteral("percent")).toInt();
    const QString resets = relativeReset(window.value(QStringLiteral("resetsAt")).toString());
    QString line = label + QStringLiteral("：") + trLine("%1% 已用").arg(percent);
    if (!resets.isEmpty()) line += QStringLiteral(" · ") + trLine("Resets %1").arg(resets);
    return line;
}

}  // namespace

QStringList ModelPickerLogic::goUsageLines(const QVariantMap &goUsage) const {
    if (goUsage.isEmpty()) return {tr("OpenCode Go：打开气泡时拉取用量")};
    if (!goUsage.value(QStringLiteral("available")).toBool()) {
        const QString reason = goUsage.value(QStringLiteral("reason")).toString();
        if (reason == QLatin1String("no-credential"))
            return {tr("OpenCode Go：未配置 opencode 凭据")};
        if (reason == QLatin1String("no-go")) return {tr("OpenCode Go：当前账号无 Go 套餐")};
        if (reason == QLatin1String("invalid-response"))
            return {tr("OpenCode Go：用量响应无法解析")};
        return {
            tr("OpenCode Go：用量暂不可用（%1）").arg(reason.isEmpty() ? tr("未知原因") : reason)};
    }
    QStringList out;
    const QString rolling =
        windowLine(tr("5 小时滚动"), goUsage.value(QStringLiteral("rolling")).toMap());
    const QString weekly = windowLine(tr("本周"), goUsage.value(QStringLiteral("weekly")).toMap());
    const QString monthly =
        windowLine(tr("本月"), goUsage.value(QStringLiteral("monthly")).toMap());
    for (const QString &line : {rolling, weekly, monthly})
        if (!line.isEmpty()) out.append(line);
    if (out.isEmpty()) out.append(tr("OpenCode Go：用量暂不可用"));
    return out;
}
