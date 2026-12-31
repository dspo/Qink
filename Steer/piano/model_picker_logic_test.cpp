// model_picker_logic_test：ModelPicker.qml 内嵌 JS 迁入 C++ 后的语义锁定。
// 覆盖千分位格式化、上下文窗口 K / M 缩写、第二行能力标签拼装、provider 保序分组、
// 过滤与 suggest 同源模糊内核（子序列命中 / 前缀优先 / 组按组内最高分降序 / 组内降序 /
// 空 filter 原序）、四字段并集与 nullish 回退。纯控制台。
#include <QCoreApplication>
#include <QDateTime>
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

    // ---- formatTokens（用量气泡的千分位）----
    check(logic.formatTokens(0) == QStringLiteral("0"), "formatTokens zero");
    check(logic.formatTokens(128000.9) == QStringLiteral("128,000"), "formatTokens floors");
    check(logic.formatTokens(1234567) == QStringLiteral("1,234,567"), "formatTokens millions");

    // ---- formatContext：只用 K / M 两档 ----
    check(logic.formatContext(128000) == QStringLiteral("128K"), "formatContext K");
    check(logic.formatContext(999400) == QStringLiteral("999K"), "formatContext K rounds down");
    check(logic.formatContext(999999) == QStringLiteral("1M"),
          "formatContext K carry merges into M");
    check(logic.formatContext(1.0e6) == QStringLiteral("1M"), "formatContext 1M no decimals");
    check(logic.formatContext(1.5e6) == QStringLiteral("1.5M"), "formatContext 1.5M");
    check(logic.formatContext(1.26e6) == QStringLiteral("1.3M"), "formatContext one decimal");
    check(logic.formatContext(1.0e9) == QStringLiteral("1000M"), "formatContext never leaves M");
    check(logic.formatContext(0).isEmpty() && logic.formatContext(-5).isEmpty(),
          "formatContext drops unknown window");
    check(logic.formatContext(std::numeric_limits<double>::quiet_NaN()).isEmpty(),
          "formatContext NaN");

    // ---- contextUsageReadout：Composer 底部右侧用量读数 ----
    check(logic.contextUsageReadout(100000, 1000000, 0, 99000, 1000) ==
              QStringLiteral("100K/1M 10% \u00b7 99% cache"),
          "contextUsageReadout format + cache hit rate");
    check(logic.contextUsageReadout(1496, 128000, 0, 0, 1458) ==
              QStringLiteral("1K/128K 1% \u00b7 0% cache"),
          "contextUsageReadout cacheWrite denominator keeps first turn at 0%");
    check(logic.contextUsageReadout(8000, 100000, 1000, 8000, 1000) ==
              QStringLiteral("8K/100K 8% \u00b7 80% cache"),
          "contextUsageReadout cache rate divides input+cacheRead+cacheWrite");
    check(logic.contextUsageReadout(2000000, 1000000, 1000, 0, 0) ==
              QStringLiteral("2M/1M 100% \u00b7 0% cache"),
          "contextUsageReadout clamps percent at 100");
    check(logic.contextUsageReadout(500, 128000, 0, 0, 0) ==
              QStringLiteral("500/128K 0% \u00b7 0% cache"),
          "contextUsageReadout keeps sub-1K usage exact");
    check(logic.contextUsageReadout(0, 1000000, 0, 0, 0).isEmpty() &&
              logic.contextUsageReadout(100000, 0, 0, 0, 0).isEmpty(),
          "contextUsageReadout drops missing usage/window");

    // ---- capabilityTags / metaLine：能力标签 · 上下文（缺的属性不出）----
    QVariantMap full = model(QStringLiteral("opencode-go"), QStringLiteral("OpenCode Go"),
                             QStringLiteral("glm"), QStringLiteral("GLM"));
    full.insert(QStringLiteral("reasoning"), true);
    full.insert(QStringLiteral("contextWindow"), 200000.0);
    full.insert(QStringLiteral("input"),
                QVariantList{QStringLiteral("text"), QStringLiteral("image")});
    full.insert(QStringLiteral("hasKey"), true);
    check(
        logic.capabilityTags(full) == QStringList{QStringLiteral("reasoning"),
                                                  QStringLiteral("text"), QStringLiteral("image")},
        "capabilityTags full");
    check(logic.metaLine(full) == QStringLiteral("reasoning \u00b7 text \u00b7 image \u00b7 200K"),
          "metaLine full");
    QVariantMap plain = model(QStringLiteral("bailian"), QStringLiteral("Bailian"),
                              QStringLiteral("glm"), QStringLiteral("GLM"));
    plain.insert(QStringLiteral("contextWindow"), 1000000.0);
    plain.insert(QStringLiteral("hasKey"), false);
    check(logic.metaLine(plain) == QStringLiteral("text \u00b7 1M \u00b7 no key"),
          "metaLine default text + no key suffix");
    plain.insert(QStringLiteral("input"), QVariantList{QStringLiteral("text")});
    check(logic.capabilityTags(plain) == QStringList{QStringLiteral("text")},
          "capabilityTags text only");
    plain.insert(QStringLiteral("input"), QVariantList{});
    check(logic.capabilityTags(plain) == QStringList{QStringLiteral("text")},
          "empty input list treated as text");
    plain.insert(QStringLiteral("input"),
                 QStringList{QStringLiteral("text"), QStringLiteral("image")});
    check(
        logic.capabilityTags(plain) == QStringList{QStringLiteral("text"), QStringLiteral("image")},
        "QStringList input accepted like QVariantList");
    plain.insert(QStringLiteral("input"), QVariantList{QStringLiteral("audio")});
    check(logic.capabilityTags(plain).isEmpty(), "unknown modality yields no tags");
    QVariantMap noWindow = model(QStringLiteral("openai"), QStringLiteral("OpenAI"),
                                 QStringLiteral("gpt"), QStringLiteral("GPT"));
    noWindow.insert(QStringLiteral("reasoning"), true);
    check(logic.metaLine(noWindow) == QStringLiteral("reasoning \u00b7 text"),
          "metaLine drops missing window and key state");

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

    // ---- 过滤：provider 展示名 / provider id / model id / model name 并集，
    // 与 suggest 同一模糊内核（FuzzyMatch.h）：子序列命中即入选，大小写不敏感 ----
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

    // ---- 模糊语义：deep12 命中 deepseek-v4.1-flash-1218（非前缀的子序列）----
    const QVariantList mixed = {
        model(QStringLiteral("anthropic"), QStringLiteral("Anthropic"), QStringLiteral("opus"),
              QStringLiteral("Claude Opus")),
        model(QStringLiteral("anthropic"), QStringLiteral("Anthropic"), QStringLiteral("sonnet"),
              QStringLiteral("Claude Sonnet")),
        model(QStringLiteral("openai"), QStringLiteral("OpenAI"), QStringLiteral("gpt-5.3"),
              QStringLiteral("GPT-5.3")),
        model(QStringLiteral("deepseek"), QStringLiteral("DeepSeek"),
              QStringLiteral("deepseek-v4.1-flash-1218"), QStringLiteral("DeepSeek V4.1 Flash")),
        model(QStringLiteral("deepseek"), QStringLiteral("DeepSeek"),
              QStringLiteral("deepseek-v4.1-pro"), QStringLiteral("DeepSeek V4.1 Pro")),
    };
    const QVariantList hitDeep12 = logic.groups(mixed, QStringLiteral("deep12"));
    check(labelsOf(hitDeep12) == QStringList({QStringLiteral("DeepSeek")}) &&
              hitDeep12.value(0)
                      .toMap()
                      .value(QStringLiteral("items"))
                      .toList()
                      .value(0)
                      .toMap()
                      .value(QStringLiteral("id"))
                      .toString() == QLatin1String("deepseek-v4.1-flash-1218"),
          "fuzzy filter deep12 hits deepseek-v4.1-flash-1218 inside its provider group");
    // 组内按分降序：两条 deepseek 前缀命中，短 haystack 罚轻者（pro）先
    const QVariantList hitDeep = logic.groups(mixed, QStringLiteral("deep"));
    const QVariantList deepItems = hitDeep.value(0).toMap().value(QStringLiteral("items")).toList();
    check(labelsOf(hitDeep) == QStringList({QStringLiteral("DeepSeek")}) && deepItems.size() == 2 &&
              deepItems.value(0).toMap().value(QStringLiteral("id")).toString() ==
                  QLatin1String("deepseek-v4.1-pro") &&
              deepItems.value(1).toMap().value(QStringLiteral("id")).toString() ==
                  QLatin1String("deepseek-v4.1-flash-1218"),
          "items within a group sort by score descending");
    // 组按组内最高分降序：op 在 OpenAI 为前缀命中（+42），Anthropic / DeepSeek 仅子序列命中
    //（anthropic 的 o-p、pro…pro 的 o…p）→ 组序由目录序 [Anthropic, OpenAI, DeepSeek] 翻转
    const QVariantList hitOp = logic.groups(mixed, QStringLiteral("op"));
    check(labelsOf(hitOp) == QStringList({QStringLiteral("OpenAI"), QStringLiteral("Anthropic"),
                                          QStringLiteral("DeepSeek")}) &&
              itemsCount(hitOp) == 4,
          "groups sort by their best item score (prefix match group outranks subsequence)");
    // 空 filter：全零分 → 目录原序（组序与组内序均不变）
    const QVariantList mixedAll = logic.groups(mixed, QString());
    check(labelsOf(mixedAll) == QStringList({QStringLiteral("Anthropic"), QStringLiteral("OpenAI"),
                                             QStringLiteral("DeepSeek")}) &&
              itemsCount(mixedAll) == 5 &&
              mixedAll.value(2)
                      .toMap()
                      .value(QStringLiteral("items"))
                      .toList()
                      .value(0)
                      .toMap()
                      .value(QStringLiteral("id"))
                      .toString() == QLatin1String("deepseek-v4.1-flash-1218"),
          "empty filter keeps catalog order for groups and items");
    // 分组语义不变：按 providerId 连续段成组（同 provider 被他组隔开时各自成组，不合并）
    const QVariantList split = {
        model(QStringLiteral("a"), QStringLiteral("A"), QStringLiteral("one"),
              QStringLiteral("One")),
        model(QStringLiteral("b"), QStringLiteral("B"), QStringLiteral("two"),
              QStringLiteral("Two")),
        model(QStringLiteral("a"), QStringLiteral("A"), QStringLiteral("three"),
              QStringLiteral("Three")),
    };
    const QVariantList splitAll = logic.groups(split, QString());
    check(labelsOf(splitAll) ==
                  QStringList({QStringLiteral("A"), QStringLiteral("B"), QStringLiteral("A")}) &&
              itemsCount(splitAll) == 3,
          "grouping stays contiguous-run based (non-adjacent same-provider rows not merged)");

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

    // ---- goUsageLines：OpenCode Go 用量面文案（四期）----
    {
        // 未拉取（空 map）：提示打开气泡拉取
        check(logic.goUsageLines({}).size() == 1, "goUsage: empty -> single hint line");
        // 不可用：按 reason 出一行
        const QVariantMap noCred{{QStringLiteral("available"), false},
                                 {QStringLiteral("reason"), QStringLiteral("no-credential")}};
        check(logic.goUsageLines(noCred).size() == 1 &&
                  logic.goUsageLines(noCred).first().contains(QStringLiteral("凭据")),
              "goUsage: no-credential reason line");
        const QVariantMap noGo{{QStringLiteral("available"), false},
                               {QStringLiteral("reason"), QStringLiteral("no-go")}};
        check(logic.goUsageLines(noGo).first().contains(QStringLiteral("Go")),
              "goUsage: no-go reason line");
        // 可用：三窗各一行，含「% 已用」；resetsAt 过去 → 「即将」
        const QVariantMap win{{QStringLiteral("percent"), 42},
                              {QStringLiteral("limited"), false},
                              {QStringLiteral("resetsAt"),
                               QDateTime::currentDateTime().addSecs(90).toString(Qt::ISODate)}};
        const QVariantMap usage{{QStringLiteral("available"), true},
                                {QStringLiteral("rolling"), win},
                                {QStringLiteral("weekly"), win},
                                {QStringLiteral("monthly"), win}};
        const QStringList lines = logic.goUsageLines(usage);
        check(lines.size() == 3, "goUsage: three windows -> three lines");
        check(lines.first().contains(QStringLiteral("42%")) &&
                  lines.first().contains(QStringLiteral("1 分钟后")),
              "goUsage: percent + relative reset");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
