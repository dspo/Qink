// suggest_sources_test：原 SuggestSources.js 迁入 C++ 后的语义锁定。
// 覆盖触发形状（slash/file）、命令/参数/文件源排序与富文本标注、mock 文件表
// 与上限、跨 query 失配与大小写/前缀加权；参数领地真源入口（modelItemsFrom 以
// 会话真清单 rows 为入参、label 为路由键 / detail 为 provider · name；thinkingItems
// 档位）与 FuzzyMatch.h 共享模糊内核的基本契约。纯控制台。
#include <QCoreApplication>
#include <QPair>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "FuzzyMatch.h"
#include "SuggestSources.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

QStringList labelsOf(const QVariantList &items) {
    QStringList out;
    for (const QVariant &v : items) out.append(v.toMap().value(QStringLiteral("label")).toString());
    return out;
}

QVariantMap mapOf(const QVariant &v) { return v.toMap(); }

QVariantMap model(const QString &provider, const QString &providerName, const QString &id,
                  const QString &name) {
    return QVariantMap{
        {QStringLiteral("provider"), provider},
        {QStringLiteral("providerName"), providerName},
        {QStringLiteral("id"), id},
        {QStringLiteral("name"), name},
    };
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    SuggestSources src;
    src.init(QStringLiteral("#123456"));

    // ---- 命令表与命令补全 ----
    const QVariantList table = src.commands();
    check(table.size() == 11, "commands table has 11 entries");
    check(table.value(0).toMap().value(QStringLiteral("local")).toBool() &&
              !table.value(5).toMap().value(QStringLiteral("label")).toString().isEmpty(),
          "commands table local flags and labels");
    check(labelsOf(table).contains(QStringLiteral("quit")) &&
              labelsOf(table).contains(QStringLiteral("export")) && labelsOf(table).size() == 11,
          "commands table includes quit/export (single source)");
    check(table.value(0).toMap().value(QStringLiteral("args")).toList().size() == 2,
          "model command carries two-segment arg spec");
    check(
        labelsOf(table).first() == QLatin1String("model") &&
            table.last().toMap().value(QStringLiteral("label")).toString() == QLatin1String("quit"),
        "commands table order is stable");
    check(src.thinkingLevels() == QStringList{QStringLiteral("off"), QStringLiteral("minimal"),
                                              QStringLiteral("low"), QStringLiteral("medium"),
                                              QStringLiteral("high"), QStringLiteral("xhigh"),
                                              QStringLiteral("max")},
          "thinkingLevels exposes seven-level ladder in order");
    const QStringList help = src.helpLines();
    check(help.size() == 11 && help.join(QLatin1Char('|')).contains(QStringLiteral("/quit")) &&
              help.join(QLatin1Char('|')).contains(QStringLiteral("xhigh")),
          "helpLines generated from command table");

    const QVariantList modelItems = src.commandItems(QStringLiteral("mod"));
    check(!modelItems.isEmpty() &&
              modelItems.value(0).toMap().value(QStringLiteral("label")).toString() ==
                  QLatin1String("model"),
          "commandItems query mod picks model first");
    const QVariantMap modelItem = mapOf(modelItems.value(0));
    check(modelItem.value(QStringLiteral("applyText")).toString() == QLatin1String("/model "),
          "command item applyText keeps trailing space");
    check(modelItem.value(QStringLiteral("rich")).toString().contains(QStringLiteral("#123456")),
          "init color flows into rich label");
    check(modelItem.value(QStringLiteral("rich")).toString().contains(QStringLiteral("<b>mod</b>")),
          "rich label highlights matched ranges");
    check(!modelItem.value(QStringLiteral("ranges")).toList().isEmpty(),
          "fuzzy match exposes ranges");
    check(src.commandItems(QStringLiteral("zzzz")).isEmpty(), "commandItems mismatch empty");

    const QVariantList sortedModel = src.commandItems(QStringLiteral("model"));
    check(!sortedModel.isEmpty() && labelsOf(sortedModel).first() == QLatin1String("model"),
          "empty-ish prefix ranks model first");

    // 同分 tie-break 保序：空 query 全部命中 score 0 + 长度修正? 空 query score 0
    const QVariantList allCommands = src.commandItems(QString());
    check(allCommands.size() == 11, "empty query matches all commands");
    check(labelsOf(allCommands).first() == QLatin1String("model"),
          "empty query preserves table order tie-break");

    // ---- 参数领地 ----
    const QVariant noSpace = src.argumentItems(QStringLiteral("model"));
    check(!noSpace.isValid(), "argumentItems without space is invalid/null");
    const QVariantList providers = src.argumentItems(QStringLiteral("model glm")).toList();
    check(providers.size() == 2 && labelsOf(providers).contains(QStringLiteral("zhipu/glm-5.3")) &&
              labelsOf(providers).contains(QStringLiteral("zhipu/glm-5.3-air")),
          "argumentItems filters provider table");
    const QVariantList levels = src.argumentItems(QStringLiteral("thinking hi")).toList();
    check(levels.size() == 2 && labelsOf(levels).contains(QStringLiteral("high")) &&
              labelsOf(levels).contains(QStringLiteral("xhigh")),
          "argumentItems filters thinking ladder");
    // 与 SuggestTriggers 同口径：tab 分隔、参数前导多余空白
    check(src.argumentItems(QStringLiteral("model\tglm")).toList().size() == 2,
          "argumentItems splits command/argument on tab");
    check(src.argumentItems(QStringLiteral("model   glm")).toList().size() == 2,
          "argumentItems strips leading whitespace of argument");
    check(src.argumentItems(QStringLiteral("unknown x")).toList().isEmpty(),
          "argumentItems unknown command empty");

    // ---- 文件源：mock 表、上限、排序、富文本 ----
    const QVariantList files = src.fileItems(QStringLiteral("composer"), 200);
    check(!files.isEmpty() && labelsOf(files).contains(QStringLiteral("lab/Composer.qml")),
          "fileItems finds composer files in capped mock table");
    check(files.size() <= 200, "fileItems honors 200 cap");
    bool detailOk = true;
    for (const QVariant &v : files) {
        const QVariantMap m = v.toMap();
        if (m.value(QStringLiteral("detail")).toString() != QStringLiteral("文件"))
            detailOk = false;
    }
    check(detailOk, "file item detail marks files");
    const QVariantList underCore = src.fileItems(QStringLiteral("src/core/"), 200);
    check(!underCore.isEmpty() &&
              labelsOf(underCore).first().startsWith(QStringLiteral("src/core/")) &&
              underCore.value(0).toMap().value(QStringLiteral("detail")).toString() ==
                  QStringLiteral("文件"),
          "src/core query returns leaf file entries with 文件 detail");
    const QVariantList capped = src.fileItems(QString(), 5);
    check(capped.size() == 5, "fileItems limit cap honored");
    const QVariantList all = src.fileItems(QString(), 1000);
    check(all.size() == 258, "mock file table has 18 named + 15*16 leaves");

    // 显式 rows 入口（生产真源 rows 同走 fileItemsFrom）
    const QVariantList rows = {
        QVariantMap{{QStringLiteral("label"), QStringLiteral("src/b.ts")},
                    {QStringLiteral("detail"), QStringLiteral("文件")}},
        QVariantMap{{QStringLiteral("label"), QStringLiteral("src/a.ts")},
                    {QStringLiteral("detail"), QStringLiteral("文件")}},
    };
    const QVariantList tieRows = src.fileItemsFrom(rows, QStringLiteral("src"), 200);
    check(
        labelsOf(tieRows) == QStringList({QStringLiteral("src/a.ts"), QStringLiteral("src/b.ts")}),
        "fileItemsFrom ties sort by label");

    // ---- 触发形状：slash ----
    const QVariant slashCmd = src.matchSlash(QStringLiteral("hi\n/mod"));
    check(slashCmd.isValid(), "matchSlash matches line-start slash");
    const QVariantMap slashCmdMap = mapOf(slashCmd);
    check(slashCmdMap.value(QStringLiteral("tokenStart")).toInt() == 3 &&
              slashCmdMap.value(QStringLiteral("query")).toString() == QLatin1String("mod") &&
              slashCmdMap.value(QStringLiteral("replaceFrom")).toInt() == 3,
          "matchSlash command token shape");
    const QVariantMap slashArg = src.matchSlash(QStringLiteral("/model glm")).toMap();
    check(slashArg.value(QStringLiteral("tokenStart")).toInt() == 0 &&
              slashArg.value(QStringLiteral("query")).toString() == QLatin1String("model glm") &&
              slashArg.value(QStringLiteral("replaceFrom")).toInt() == 7,
          "matchSlash argument territory replaceFrom after command space");
    const QVariantMap slashTab = src.matchSlash(QStringLiteral("x\n/thinking\thi")).toMap();
    check(slashTab.value(QStringLiteral("replaceFrom")).toInt() == 12,
          "matchSlash tab separator still advances one char");
    const QVariantMap slashTrail = src.matchSlash(QStringLiteral("/model ")).toMap();
    check(slashTrail.value(QStringLiteral("command")).toString() == QLatin1String("model") &&
              slashTrail.value(QStringLiteral("segmentIndex")).toInt() == 0 &&
              slashTrail.value(QStringLiteral("segmentQuery")).toString().isEmpty() &&
              slashTrail.value(QStringLiteral("replaceFrom")).toInt() == 7 &&
              slashTrail.value(QStringLiteral("replaceTo")).toInt() == 7,
          "matchSlash trailing space is empty first argument token");
    const QString three = QStringLiteral("/model deepseek/deepseek-v4.1-pro high");
    const QVariantMap slashThree = src.matchSlash(three).toMap();
    check(
        slashThree.value(QStringLiteral("command")).toString() == QLatin1String("model") &&
            slashThree.value(QStringLiteral("segmentIndex")).toInt() == 1 &&
            slashThree.value(QStringLiteral("segmentQuery")).toString() == QLatin1String("high") &&
            slashThree.value(QStringLiteral("replaceFrom")).toInt() == three.size() - 4 &&
            slashThree.value(QStringLiteral("replaceTo")).toInt() == three.size(),
        "matchSlash third segment replaces only current token");
    const QVariantMap slashMid = src.matchSlash(QStringLiteral("/mod")).toMap();
    check(slashMid.value(QStringLiteral("replaceFrom")).toInt() == 0 &&
              slashMid.value(QStringLiteral("replaceTo")).toInt() == 4,
          "matchSlash command token replace range covers slash+command");
    check(!src.matchSlash(QStringLiteral("hello /model")).isValid(),
          "matchSlash rejects slash not at line start");
    check(!src.matchSlash(QStringLiteral("/model\n")).isValid(),
          "matchSlash rejects trailing newline");

    // ---- 触发形状：file ----
    const QVariantMap fileAt = src.matchFile(QStringLiteral("open @src/ui")).toMap();
    check(fileAt.value(QStringLiteral("tokenStart")).toInt() == 5 &&
              fileAt.value(QStringLiteral("query")).toString() == QLatin1String("src/ui"),
          "matchFile captures @ word after whitespace");
    check(src.matchFile(QStringLiteral("@root"))
                  .toMap()
                  .value(QStringLiteral("tokenStart"))
                  .toInt() == 0,
          "matchFile accepts @ at string start");
    check(!src.matchFile(QStringLiteral("email@host")).isValid(),
          "matchFile rejects @ without whitespace prefix");

    // ---- 参数领地真源：modelItemsFrom(rows, query) 以会话真清单为入参 ----
    // rows 形状与 ModelPicker 同一份清单：label = provider/id（/model 消费的路由键），
    // detail = displayLabel 形状（providerName || provider · name || id）
    const QVariantList modelRows = {
        model(QStringLiteral("anthropic"), QStringLiteral("Anthropic"),
              QStringLiteral("claude-opus-4-6"), QStringLiteral("Claude Opus")),
        model(QStringLiteral("deepseek"), QStringLiteral("DeepSeek"),
              QStringLiteral("deepseek-v4.1-flash-1218"), QStringLiteral("DeepSeek V4.1 Flash")),
        model(QStringLiteral("deepseek"), QStringLiteral("DeepSeek"),
              QStringLiteral("deepseek-v4.1-pro"), QStringLiteral("DeepSeek V4.1 Pro")),
        model(QStringLiteral("zhipu"), QStringLiteral("Zhipu"), QStringLiteral("glm-5.3-deep"),
              QStringLiteral("GLM-5.3 Deep")),
        model(QStringLiteral("openai"), QStringLiteral("OpenAI"), QStringLiteral("gpt-5.3"),
              QStringLiteral("GPT-5.3")),
    };
    const QVariantList deep12 = src.modelItemsFrom(modelRows, QStringLiteral("deep12"));
    check(labelsOf(deep12) == QStringList{QStringLiteral("deepseek/deepseek-v4.1-flash-1218")},
          "modelItemsFrom deep12 hits the route key by subsequence");
    const QVariantMap deep12Item = mapOf(deep12.value(0));
    check(deep12Item.value(QStringLiteral("detail")).toString() ==
              QStringLiteral("DeepSeek \u00b7 DeepSeek V4.1 Flash"),
          "modelItemsFrom detail is provider \u00b7 name display shape");
    check(deep12Item.value(QStringLiteral("icon")).toString() == QString(QChar(0x25C6)) &&
              deep12Item.value(QStringLiteral("kind")).toString() == QLatin1String("argument") &&
              !deep12Item.value(QStringLiteral("ranges")).toList().isEmpty() &&
              deep12Item.value(QStringLiteral("rich"))
                  .toString()
                  .contains(QStringLiteral("#123456")) &&
              !deep12Item.contains(QStringLiteral("applyText")),
          "modelItemsFrom item shape matches simpleItems (icon/kind/ranges/rich, no applyText)");
    // 前缀命中排前：deepseek/* 以 deep 起首；glm-5.3-deep 仅词首命中，排末
    const QVariantList deep = src.modelItemsFrom(modelRows, QStringLiteral("deep"));
    check(labelsOf(deep).size() == 3 &&
              labelsOf(deep).at(0).startsWith(QStringLiteral("deepseek/")) &&
              labelsOf(deep).at(1).startsWith(QStringLiteral("deepseek/")) &&
              labelsOf(deep).last() == QLatin1String("zhipu/glm-5.3-deep"),
          "modelItemsFrom prefix matches rank before word-start matches");
    const QVariantList allModels = src.modelItemsFrom(modelRows, QString());
    check(labelsOf(allModels) == QStringList{QStringLiteral("anthropic/claude-opus-4-6"),
                                             QStringLiteral("deepseek/deepseek-v4.1-flash-1218"),
                                             QStringLiteral("deepseek/deepseek-v4.1-pro"),
                                             QStringLiteral("zhipu/glm-5.3-deep"),
                                             QStringLiteral("openai/gpt-5.3")},
          "modelItemsFrom empty query lists full table in catalog order");
    check(src.modelItemsFrom(modelRows, QStringLiteral("zzz")).isEmpty() &&
              src.modelItemsFrom({}, QString()).isEmpty(),
          "modelItemsFrom mismatch and empty rows both yield empty");
    // nullish 回退与 displayLabel 同口径：缺 providerName 用 provider；缺 name 用 id
    const QVariantList fallbackRows = {
        QVariantMap{{QStringLiteral("provider"), QStringLiteral("bailian")},
                    {QStringLiteral("id"), QStringLiteral("glm-5.4")},
                    {QStringLiteral("name"), QStringLiteral("GLM-5.4")}},
        model(QStringLiteral("opencode"), QStringLiteral("OpenCode"), QStringLiteral("glm"),
              QString()),
    };
    const QVariantList fallback = src.modelItemsFrom(fallbackRows, QString());
    const QVariantMap bailian = mapOf(fallback.value(0));
    const QVariantMap openCode = mapOf(fallback.value(1));
    check(bailian.value(QStringLiteral("label")).toString() == QLatin1String("bailian/glm-5.4") &&
              bailian.value(QStringLiteral("detail")).toString() ==
                  QStringLiteral("bailian \u00b7 GLM-5.4"),
          "modelItemsFrom missing providerName falls back to provider id");
    check(openCode.value(QStringLiteral("label")).toString() == QLatin1String("opencode/glm") &&
              openCode.value(QStringLiteral("detail")).toString() ==
                  QStringLiteral("OpenCode \u00b7 glm"),
          "modelItemsFrom empty name falls back to id in detail");

    // ---- 三段补全（slashItems）与本地校验（validateSlashCommand）----
    const QVariantList slashModels = src.slashItems(QStringLiteral("model "), modelRows);
    check(slashModels.size() == 5 &&
              labelsOf(slashModels).first() == QLatin1String("anthropic/claude-opus-4-6") &&
              slashModels.value(0).toMap().value(QStringLiteral("applyText")).toString() ==
                  QLatin1String("anthropic/claude-opus-4-6 "),
          "slashItems: /model  + empty route lists all models and appends trailing space");
    check(src.slashItems(QStringLiteral("model deepseek/deepseek-v4.1-pro"), modelRows).isEmpty(),
          "slashItems: exact model route settles empty");
    check(src.slashItems(QStringLiteral("model deepseek/deepseek-v4.1-pro "), modelRows).isEmpty(),
          "slashItems: optional empty effort segment settles empty");
    const QVariantList slashEfforts =
        src.slashItems(QStringLiteral("model deepseek/deepseek-v4.1-pro h"), modelRows);
    check(labelsOf(slashEfforts) == QStringList{QStringLiteral("high"), QStringLiteral("xhigh")} &&
              slashEfforts.value(0).toMap().value(QStringLiteral("applyText")).toString() ==
                  QLatin1String("high"),
          "slashItems: /model route h filters 7-level effort segment");
    check(src.slashItems(QStringLiteral("model deepseek/deepseek-v4.1-pro high"), modelRows)
                  .isEmpty() &&
              src.slashItems(QStringLiteral("model deepseek/deepseek-v4.1-pro HIGH"), modelRows)
                  .isEmpty(),
          "slashItems: exact effort settles (lowercase canonical, case-insensitive settle)");
    const QVariantList slashThinkAll = src.slashItems(QStringLiteral("thinking "), modelRows);
    check(labelsOf(slashThinkAll) == src.thinkingLevels() &&
              slashThinkAll.value(0).toMap().value(QStringLiteral("applyText")).toString() ==
                  QLatin1String("off"),
          "slashItems: /thinking  lists all seven levels");
    check(src.slashItems(QStringLiteral("thinking high"), modelRows).isEmpty() &&
              src.slashItems(QStringLiteral("thinking HIGH"), modelRows).isEmpty(),
          "slashItems: thinking exact match settles (canonical lowercase)");
    check(src.slashItems(QStringLiteral("model a b c"), modelRows).isEmpty() &&
              src.slashItems(QStringLiteral("help "), modelRows).isEmpty(),
          "slashItems: out-of-range segments settle empty");

    const QVariantMap vModelEmpty =
        src.validateSlashCommand(QStringLiteral("model"), QString(), modelRows);
    check(vModelEmpty.value(QStringLiteral("ok")).toBool() &&
              vModelEmpty.value(QStringLiteral("openPicker")).toBool(),
          "validate: /model without args opens picker");
    const QVariantMap vModelRoute = src.validateSlashCommand(
        QStringLiteral("model"), QStringLiteral("deepseek/deepseek-v4.1-pro"), modelRows);
    check(
        vModelRoute.value(QStringLiteral("ok")).toBool() &&
            vModelRoute.value(QStringLiteral("provider")).toString() == QLatin1String("deepseek") &&
            vModelRoute.value(QStringLiteral("modelId")).toString() ==
                QLatin1String("deepseek-v4.1-pro") &&
            vModelRoute.value(QStringLiteral("thinkingLevel")).toString().isEmpty(),
        "validate: /model route resolves provider/id exactly");
    const QVariantMap vModelEffort = src.validateSlashCommand(
        QStringLiteral("model"), QStringLiteral("deepseek/deepseek-v4.1-pro HIGH"), modelRows);
    check(vModelEffort.value(QStringLiteral("ok")).toBool() &&
              vModelEffort.value(QStringLiteral("thinkingLevel")).toString() ==
                  QLatin1String("high") &&
              vModelEffort.value(QStringLiteral("normalizedArgs")).toString() ==
                  QLatin1String("deepseek/deepseek-v4.1-pro high"),
          "validate: /model effort canonicalizes lowercase");
    check(
        !src.validateSlashCommand(QStringLiteral("model"),
                                  QStringLiteral("deepseek/deepseek-v4.1-pro ultra"), modelRows)
                .value(QStringLiteral("ok"))
                .toBool() &&
            !src.validateSlashCommand(QStringLiteral("model"), QStringLiteral("nope/x"), modelRows)
                 .value(QStringLiteral("ok"))
                 .toBool() &&
            !src.validateSlashCommand(QStringLiteral("model"), QStringLiteral("a b c"), modelRows)
                 .value(QStringLiteral("ok"))
                 .toBool(),
        "validate: invalid effort / unknown model / extra args rejected");
    check(!src.validateSlashCommand(QStringLiteral("model"),
                                    QStringLiteral("deepseek/deepseek-v4.1-pro"), QVariantList{})
               .value(QStringLiteral("ok"))
               .toBool(),
          "validate: empty catalog rejects non-empty /model route");
    check(src.validateSlashCommand(QStringLiteral("thinking"), QStringLiteral("HIGH"), modelRows)
                      .value(QStringLiteral("normalizedArgs"))
                      .toString() == QLatin1String("high") &&
              !src.validateSlashCommand(QStringLiteral("thinking"), QStringLiteral("ultra"),
                                        modelRows)
                   .value(QStringLiteral("ok"))
                   .toBool(),
          "validate: /thinking canonical level and reject invalid");
    check(!src.validateSlashCommand(QStringLiteral("rename"), QStringLiteral("  "), modelRows)
                  .value(QStringLiteral("ok"))
                  .toBool() &&
              src.validateSlashCommand(QStringLiteral("rename"),
                                       QStringLiteral("  \u65b0\u540d\u5b57 "), modelRows)
                      .value(QStringLiteral("normalizedArgs"))
                      .toString() == QStringLiteral("\u65b0\u540d\u5b57"),
          "validate: /rename needs non-empty title");
    check(src.validateSlashCommand(QStringLiteral("quit"), QString(), modelRows)
                  .value(QStringLiteral("ok"))
                  .toBool() &&
              !src.validateSlashCommand(QStringLiteral("quit"), QStringLiteral("now"), modelRows)
                   .value(QStringLiteral("ok"))
                   .toBool() &&
              src.validateSlashCommand(QStringLiteral("export"), QStringLiteral(" /tmp/a.md "),
                                       modelRows)
                      .value(QStringLiteral("normalizedArgs"))
                      .toString() == QLatin1String("/tmp/a.md"),
          "validate: no-arg commands reject args; free-text commands trim");

    // ---- thinking 档位：thinkingItems(query)，与 mock argumentItems 同一代码路径 ----
    check(labelsOf(src.thinkingItems(QStringLiteral("hi"))) ==
              QStringList{QStringLiteral("high"), QStringLiteral("xhigh")},
          "thinkingItems hi hits high then xhigh (prefix first)");
    const QVariantList ladder = src.thinkingItems(QString());
    check(labelsOf(ladder).size() == 7 && labelsOf(ladder).first() == QLatin1String("off") &&
              labelsOf(ladder).last() == QLatin1String("max"),
          "thinkingItems empty query lists ladder in order");
    const QVariantMap levelItem = mapOf(ladder.value(4));
    check(levelItem.value(QStringLiteral("detail")).toString() ==
                  QStringLiteral("thinking \u6863\u4f4d") &&
              !levelItem.contains(QStringLiteral("applyText")),
          "thinkingItems item carries ladder detail and no applyText");

    // ---- FuzzyMatch.h 共享内核（SuggestSources 与 ModelPickerLogic::groups 同源）----
    using steer::suggest::fuzzy;
    const auto prefix = fuzzy(QStringLiteral("model"), QStringLiteral("mo"));
    const auto midWord = fuzzy(QStringLiteral("compact"), QStringLiteral("mp"));
    check(prefix.has_value() && midWord.has_value() && prefix->score > midWord->score,
          "fuzzy prefix match outscores mid-word subsequence");
    check(prefix.has_value() && midWord.has_value() &&
              prefix->ranges == QList<QPair<int, int>>{{0, 2}} &&
              midWord->ranges == QList<QPair<int, int>>{{2, 4}},
          "fuzzy exposes hit ranges in text offsets");
    check(
        !fuzzy(QStringLiteral("deepseek-v4.1-pro"), QStringLiteral("deep12")).has_value() &&
            fuzzy(QStringLiteral("deepseek-v4.1-flash-1218"), QStringLiteral("deep12")).has_value(),
        "fuzzy subsequence hit vs mismatch nullopt");
    const auto empty = fuzzy(QStringLiteral("anything"), QString());
    check(empty.has_value() && empty->score == 0 && empty->ranges.isEmpty(),
          "fuzzy empty query yields zero-score match with no ranges");
    check(fuzzy(QStringLiteral("model"), QStringLiteral("MODEL")).has_value() &&
              !fuzzy(QString(), QStringLiteral("m")).has_value(),
          "fuzzy is case-insensitive and empty text never matches non-empty query");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
