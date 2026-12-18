// quote_composer_logic_test：QuoteComposer.qml 内嵌 JS 迁入 C++ 后的语义锁定。
// 覆盖 rowFromQuote 校验/锚点序列化、buildQuotes 单/多锚点与坏 JSON 回退、
// canFire 发送守卫。纯控制台。
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "QuoteComposerLogic.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

QVariantMap anchor(int row, int block, int start, int end) {
    return QVariantMap{{QStringLiteral("rowId"), QStringLiteral("r%1").arg(row)},
                       {QStringLiteral("blockId"), QStringLiteral("r%1:%2").arg(row).arg(block)},
                       {QStringLiteral("start"), start},
                       {QStringLiteral("end"), end}};
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    QuoteComposerLogic logic;

    // ---- rowFromQuote ----
    check(!logic.rowFromQuote(QVariantMap{}).isValid(), "rowFromQuote missing text invalid");
    const QVariant row = logic.rowFromQuote(QVariantMap{
        {QStringLiteral("text"), QStringLiteral("段文本")},
        {QStringLiteral("anchors"), QVariantList{anchor(1, 0, 0, 3), anchor(2, 0, 1, 4)}},
    });
    check(row.isValid(), "rowFromQuote with anchors valid");
    const QVariantMap rowMap = row.toMap();
    check(rowMap.value(QStringLiteral("quoteText")).toString() == QStringLiteral("段文本") &&
              rowMap.value(QStringLiteral("comment")).toString().isEmpty(),
          "rowFromQuote text and empty comment");
    const QJsonDocument spansDoc =
        QJsonDocument::fromJson(rowMap.value(QStringLiteral("spansJson")).toString().toUtf8());
    check(spansDoc.isArray() && spansDoc.array().size() == 2,
          "rowFromQuote serializes anchors JSON list");
    const QVariant noAnchors =
        logic.rowFromQuote(QVariantMap{{QStringLiteral("text"), QStringLiteral("x")},
                                       {QStringLiteral("anchors"), QStringLiteral("bad")}});
    check(noAnchors.toMap().value(QStringLiteral("spansJson")).toString() == QStringLiteral("[]"),
          "rowFromQuote non-list anchors becomes empty JSON");
    const QVariant badAnchors =
        logic.rowFromQuote(QVariantMap{{QStringLiteral("text"), QStringLiteral("x")},
                                       {QStringLiteral("source"), anchor(1, 0, 0, 2)}});
    check(badAnchors.toMap().value(QStringLiteral("spansJson")).toString() == QStringLiteral("[]"),
          "rowFromQuote ignores legacy source-only info");

    // ---- buildQuotes ----
    const QVariantList empty = logic.buildQuotes({});
    check(empty.isEmpty(), "buildQuotes empty rows");

    const QJsonDocument oneSpans = QJsonDocument::fromVariant(QVariantList{anchor(1, 0, 0, 2)});
    const QJsonDocument twoSpans =
        QJsonDocument::fromVariant(QVariantList{anchor(1, 0, 0, 2), anchor(2, 0, 5, 8)});
    const QVariantList rows = {
        QVariantMap{{QStringLiteral("quoteText"), QStringLiteral("甲")},
                    {QStringLiteral("comment"), QStringLiteral("批注甲")},
                    {QStringLiteral("spansJson"),
                     QString::fromUtf8(oneSpans.toJson(QJsonDocument::Compact))}},
        QVariantMap{{QStringLiteral("quoteText"), QStringLiteral("乙")},
                    {QStringLiteral("comment"), QString()},
                    {QStringLiteral("spansJson"),
                     QString::fromUtf8(twoSpans.toJson(QJsonDocument::Compact))}},
        QVariantMap{{QStringLiteral("quoteText"), QStringLiteral("坏")},
                    {QStringLiteral("comment"), QStringLiteral("坏批注")},
                    {QStringLiteral("spansJson"), QStringLiteral("{not json")}},
    };
    const QVariantList quotes = logic.buildQuotes(rows);
    check(quotes.size() == 3, "buildQuotes row count");
    const QVariantMap q0 = quotes.at(0).toMap();
    const QVariantMap s0 = q0.value(QStringLiteral("source")).toMap();
    check(q0.value(QStringLiteral("text")).toString() == QStringLiteral("甲") &&
              q0.value(QStringLiteral("comment")).toString() == QStringLiteral("批注甲") &&
              s0.value(QStringLiteral("rowId")).toString() == QStringLiteral("r1") &&
              s0.value(QStringLiteral("blockId")).toString() == QStringLiteral("r1:0") &&
              s0.value(QStringLiteral("start")).toInt() == 0 &&
              s0.value(QStringLiteral("end")).toInt() == 2 &&
              !q0.contains(QStringLiteral("anchors")),
          "buildQuotes single anchor source without anchors field");
    const QVariantMap q1 = quotes.at(1).toMap();
    check(
        q1.value(QStringLiteral("anchors")).toList().size() == 2 &&
            q1.value(QStringLiteral("source")).toMap().value(QStringLiteral("rowId")).toString() ==
                QStringLiteral("r1"),
        "buildQuotes multi anchor keeps all anchors and source first");
    const QVariantMap q2 = quotes.at(2).toMap();
    const QVariantMap s2 = q2.value(QStringLiteral("source")).toMap();
    check(q2.value(QStringLiteral("text")).toString() == QStringLiteral("坏") &&
              s2.value(QStringLiteral("rowId")).toString().isEmpty() &&
              s2.value(QStringLiteral("start")).toInt() == 0 &&
              s2.value(QStringLiteral("end")).toInt() == 0 &&
              !q2.contains(QStringLiteral("anchors")),
          "buildQuotes malformed spansJson falls back empty source");

    // ---- canFire ----
    check(!logic.canFire(QStringLiteral("   "), 0), "canFire blocks blank without quotes");
    check(logic.canFire(QStringLiteral("正文"), 0), "canFire allows text");
    check(logic.canFire(QString(), 1), "canFire allows quotes without message");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
