// suggest_sources_test：原 SuggestSources.js 迁入 C++ 后的语义锁定。
// 覆盖触发形状（slash/file）、命令/参数/文件源排序与富文本标注、mock 文件表
// 与上限、跨 query 失配与大小写/前缀加权。纯控制台。
#include <QCoreApplication>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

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

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    SuggestSources src;
    src.init(QStringLiteral("#123456"));

    // ---- 命令表与命令补全 ----
    const QVariantList table = src.commands();
    check(table.size() == 10, "commands table has 10 entries");
    check(table.value(0).toMap().value(QStringLiteral("local")).toBool() &&
              !table.value(5).toMap().value(QStringLiteral("label")).toString().isEmpty(),
          "commands table local flags and labels");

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
    check(allCommands.size() == 10, "empty query matches all commands");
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

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
