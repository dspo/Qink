// model_picker_logic_test：ModelPicker.qml 内嵌 JS 迁入 C++ 后的语义锁定。
// 覆盖千分位格式化、provider 保序分组、大小写不敏感过滤四字段并集与 nullish
// 回退。纯控制台。
#include <QCoreApplication>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>
#include <limits>

#include "ModelPickerLogic.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

QVariantMap model(const QString &provider, const QString &providerName, const QString &id,
                  const QString &name) {
    return QVariantMap{
        {QStringLiteral("provider"), provider},
        {QStringLiteral("providerName"), providerName},
        {QStringLiteral("id"), id},
        {QStringLiteral("name"), name},
    };
}

QStringList labelsOf(const QVariantList &groups) {
    QStringList out;
    for (const QVariant &group : groups)
        out.append(group.toMap().value(QStringLiteral("label")).toString());
    return out;
}

int itemsCount(const QVariantList &groups) {
    int total = 0;
    for (const QVariant &group : groups)
        total += static_cast<int>(group.toMap().value(QStringLiteral("items")).toList().size());
    return total;
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    ModelPickerLogic logic;

    // ---- formatTokens ----
    check(logic.formatTokens(0) == QStringLiteral("0"), "formatTokens zero");
    check(logic.formatTokens(999) == QStringLiteral("999"), "formatTokens three digits");
    check(logic.formatTokens(1000) == QStringLiteral("1,000"), "formatTokens thousands");
    check(logic.formatTokens(128000.9) == QStringLiteral("128,000"), "formatTokens floors");
    check(logic.formatTokens(1234567) == QStringLiteral("1,234,567"), "formatTokens millions");
    check(logic.formatTokens(-42) == QStringLiteral("0"), "formatTokens clamps negative");
    check(logic.formatTokens(std::numeric_limits<double>::quiet_NaN()) == QStringLiteral("NaN"),
          "formatTokens NaN");

    // ---- groups：保序分组 + 原项透传 ----
    const QVariantList models = {
        model(QStringLiteral("anthropic"), QStringLiteral("Anthropic"), QStringLiteral("opus"),
              QStringLiteral("Claude Opus")),
        model(QStringLiteral("anthropic"), QStringLiteral("Anthropic"), QStringLiteral("sonnet"),
              QStringLiteral("Claude Sonnet")),
        model(QStringLiteral("openai"), QStringLiteral("OpenAI"), QStringLiteral("gpt"),
              QStringLiteral("GPT-5")),
    };
    const QVariantList all = logic.groups(models, QString());
    check(labelsOf(all) == QStringList({QStringLiteral("Anthropic"), QStringLiteral("OpenAI")}),
          "groups preserve provider first-seen order");
    check(itemsCount(all) == 3, "groups keep all items");
    const QVariantList anthropicItems =
        all.value(0).toMap().value(QStringLiteral("items")).toList();
    check(anthropicItems.value(0).toMap().value(QStringLiteral("id")).toString() ==
                  QLatin1String("opus") &&
              anthropicItems.value(1).toMap().value(QStringLiteral("id")).toString() ==
                  QLatin1String("sonnet"),
          "groups preserve model order within provider");

    // ---- 过滤：provider 展示名 / provider id / model id / model name 并集 ----
    const QVariantList byProviderName = logic.groups(models, QStringLiteral("anthrop"));
    check(labelsOf(byProviderName) == QStringList({QStringLiteral("Anthropic")}) &&
              itemsCount(byProviderName) == 2,
          "filter matches providerName case-insensitively");
    const QVariantList byModelId = logic.groups(models, QStringLiteral("GPT"));
    check(labelsOf(byModelId) == QStringList({QStringLiteral("OpenAI")}) &&
              itemsCount(byModelId) == 1,
          "filter matches model id case-insensitively");
    const QVariantList byModelName = logic.groups(models, QStringLiteral("sonnet"));
    check(byModelName.size() == 1 && itemsCount(byModelName) == 1 &&
              byModelName.value(0).toMap().value(QStringLiteral("label")).toString() ==
                  QLatin1String("Anthropic"),
          "filter matches model name and keeps provider group");
    check(logic.groups(models, QStringLiteral("zzz")).isEmpty(), "filter miss returns empty");

    // ---- nullish 回退：缺 providerName 用 providerId，空串保留 ----
    const QVariantList fallback =
        logic.groups({QVariantMap{{QStringLiteral("provider"), QStringLiteral("p1")},
                                  {QStringLiteral("id"), QStringLiteral("m1")}}},
                     QString());
    check(fallback.size() == 1 &&
              fallback.value(0).toMap().value(QStringLiteral("label")).toString() ==
                  QLatin1String("p1"),
          "missing providerName falls back to provider id");
    const QVariantList emptyName = logic.groups(
        {model(QStringLiteral("p1"), QString(), QStringLiteral("m1"), QStringLiteral("M"))},
        QString());
    check(emptyName.value(0).toMap().value(QStringLiteral("label")).toString().isEmpty(),
          "explicit empty providerName is preserved (not fallback)");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
