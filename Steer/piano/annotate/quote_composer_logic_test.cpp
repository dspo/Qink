// quote_composer_logic_test：QuoteComposer.qml 内嵌 JS 迁入 C++ 后的语义锁定。
// 覆盖 rowFromQuote 校验/锚点序列化、buildQuotes 单/多锚点与坏 JSON 回退、
// canFire 发送守卫。纯控制台。
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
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
    const QVariant sourceOnly =
        logic.rowFromQuote(QVariantMap{{QStringLiteral("text"), QStringLiteral("x")},
                                       {QStringLiteral("source"), anchor(1, 0, 0, 2)}});
    const QJsonDocument sourceSpans = QJsonDocument::fromJson(
        sourceOnly.toMap().value(QStringLiteral("spansJson")).toString().toUtf8());
    check(sourceSpans.isArray() && sourceSpans.array().size() == 1 &&
              sourceSpans.array().at(0).toObject().value(QStringLiteral("rowId")).toString() ==
                  QStringLiteral("r1"),
          "rowFromQuote restores source-only anchor");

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

    // ---- appendRow / updateComment / removeRow / insertRow / restoreRows ----
    {
        QVariantList scopeRows;
        const QVariantMap info1{{QStringLiteral("text"), QStringLiteral("段一")},
                                {QStringLiteral("anchors"), QVariantList{anchor(1, 0, 0, 2)}}};
        QVariantMap res =
            logic.appendRow(scopeRows, info1, QStringLiteral("评一"), QStringLiteral("q1"));
        scopeRows = res.value(QStringLiteral("rows")).toList();
        check(res.value(QStringLiteral("ok")).toBool() && scopeRows.size() == 1 &&
                  scopeRows.at(0).toMap().value(QStringLiteral("id")).toString() ==
                      QStringLiteral("q1") &&
                  scopeRows.at(0).toMap().value(QStringLiteral("comment")).toString() ==
                      QStringLiteral("评一"),
              "appendRow adds a new annotated row");
        res = logic.appendRow(scopeRows, info1, QStringLiteral("新评"), QStringLiteral("q2"));
        scopeRows = res.value(QStringLiteral("rows")).toList();
        check(res.value(QStringLiteral("duplicate")).toBool() && scopeRows.size() == 1 &&
                  scopeRows.at(0).toMap().value(QStringLiteral("id")).toString() ==
                      QStringLiteral("q1") &&
                  scopeRows.at(0).toMap().value(QStringLiteral("comment")).toString() ==
                      QStringLiteral("新评"),
              "appendRow duplicate updates comment in place");
        res = logic.appendRow(scopeRows, info1, QString(), QStringLiteral("q3"));
        scopeRows = res.value(QStringLiteral("rows")).toList();
        check(scopeRows.size() == 1 &&
                  scopeRows.at(0).toMap().value(QStringLiteral("comment")).toString() ==
                      QStringLiteral("新评"),
              "appendRow duplicate without comment keeps comment");
        scopeRows = logic.updateComment(scopeRows, QStringLiteral("q1"), QStringLiteral("改评"));
        check(scopeRows.at(0).toMap().value(QStringLiteral("comment")).toString() ==
                  QStringLiteral("改评"),
              "updateComment rewrites comment");
        scopeRows = logic.updateComment(scopeRows, QStringLiteral("q1"), QString());
        check(scopeRows.at(0).toMap().value(QStringLiteral("comment")).toString().isEmpty(),
              "updateComment empty clears to quote-only");
        res = logic.removeRow(scopeRows, QStringLiteral("q1"));
        check(res.value(QStringLiteral("ok")).toBool() &&
                  res.value(QStringLiteral("rows")).toList().isEmpty() &&
                  res.value(QStringLiteral("item"))
                          .toMap()
                          .value(QStringLiteral("quoteText"))
                          .toString() == QStringLiteral("段一"),
              "removeRow returns removed item and index");
        scopeRows = logic.insertRow(res.value(QStringLiteral("rows")).toList(),
                                    res.value(QStringLiteral("item")).toMap(), 0);
        check(scopeRows.size() == 1 &&
                  scopeRows.at(0).toMap().value(QStringLiteral("quoteText")).toString() ==
                      QStringLiteral("段一"),
              "insertRow restores removed row");
        const QVariantMap restored = logic.restoreRows(
            QVariantList{},
            QVariantList{QVariantMap{{QStringLiteral("text"), QStringLiteral("恢复")},
                                     {QStringLiteral("comment"), QStringLiteral("旧评")},
                                     {QStringLiteral("source"), anchor(2, 0, 1, 4)}}},
            5);
        const QVariantList restoredRows = restored.value(QStringLiteral("rows")).toList();
        check(restored.value(QStringLiteral("nextId")).toInt() == 6 && restoredRows.size() == 1 &&
                  restoredRows.at(0).toMap().value(QStringLiteral("id")).toString() ==
                      QStringLiteral("q5") &&
                  restoredRows.at(0).toMap().value(QStringLiteral("comment")).toString() ==
                      QStringLiteral("旧评"),
              "restoreRows restores comment/source with fresh id");

        const QVariantMap tooLong = logic.appendRow(
            {}, QVariantMap{{QStringLiteral("text"), QStringLiteral("长").repeated(8001)}},
            QString(), QStringLiteral("q9"));
        check(!tooLong.value(QStringLiteral("ok")).toBool() &&
                  tooLong.value(QStringLiteral("reason")).toString() == QStringLiteral("single"),
              "appendRow rejects single text over limit");

        QVariantList full;
        for (int i = 0; i < 8; ++i) {
            const QVariantMap appended = logic.appendRow(
                full,
                QVariantMap{{QStringLiteral("text"), QStringLiteral("段%1").arg(i)},
                            {QStringLiteral("anchors"), QVariantList{anchor(i, 0, 0, 1)}}},
                QString(), QStringLiteral("full%1").arg(i));
            full = appended.value(QStringLiteral("rows")).toList();
        }
        const QVariantMap ninth = logic.appendRow(
            full,
            QVariantMap{{QStringLiteral("text"), QStringLiteral("九")},
                        {QStringLiteral("anchors"), QVariantList{anchor(9, 0, 0, 1)}}},
            QString(), QStringLiteral("full9"));
        check(full.size() == 8 && !ninth.value(QStringLiteral("ok")).toBool() &&
                  ninth.value(QStringLiteral("reason")).toString() == QStringLiteral("count"),
              "appendRow rejects count over limit");

        QVariantList totalRows;
        const QVariantMap t1 = logic.appendRow(
            totalRows,
            QVariantMap{{QStringLiteral("text"), QStringLiteral("甲").repeated(8000)},
                        {QStringLiteral("anchors"), QVariantList{anchor(1, 0, 0, 1)}}},
            QString(), QStringLiteral("t1"));
        totalRows = t1.value(QStringLiteral("rows")).toList();
        const QVariantMap t2 = logic.appendRow(
            totalRows,
            QVariantMap{{QStringLiteral("text"), QStringLiteral("乙").repeated(8000)},
                        {QStringLiteral("anchors"), QVariantList{anchor(2, 0, 0, 1)}}},
            QString(), QStringLiteral("t2"));
        totalRows = t2.value(QStringLiteral("rows")).toList();
        const QVariantMap t3 = logic.appendRow(
            totalRows,
            QVariantMap{{QStringLiteral("text"), QStringLiteral("丙")},
                        {QStringLiteral("anchors"), QVariantList{anchor(3, 0, 0, 1)}}},
            QString(), QStringLiteral("t3"));
        check(!t3.value(QStringLiteral("ok")).toBool() &&
                  t3.value(QStringLiteral("reason")).toString() == QStringLiteral("total"),
              "appendRow rejects total length over limit");
    }

    // ---- markSentRows / markItems ----
    {
        const QVariantMap liveInfo{{QStringLiteral("text"), QStringLiteral("现段")},
                                   {QStringLiteral("anchors"), QVariantList{anchor(1, 0, 0, 2)}}};
        const QVariantList live =
            logic.appendRow({}, liveInfo, QStringLiteral("现评"), QStringLiteral("l1"))
                .value(QStringLiteral("rows"))
                .toList();
        const QVariantMap sentInfo{{QStringLiteral("text"), QStringLiteral("旧段")},
                                   {QStringLiteral("anchors"), QVariantList{anchor(2, 0, 0, 2)}}};
        const QVariantList sent =
            logic.appendRow({}, sentInfo, QStringLiteral("旧评"), QStringLiteral("s1"))
                .value(QStringLiteral("rows"))
                .toList();
        const QVariantList marks = logic.markItems(live, sent);
        check(marks.size() == 2, "markItems combines live and sent marks");
        const QVariantMap sentMark = marks.at(0).toMap();
        const QVariantMap liveMark = marks.at(1).toMap();
        check(sentMark.value(QStringLiteral("sent")).toBool() &&
                  sentMark.value(QStringLiteral("variant")).toString() ==
                      QStringLiteral("sent-comment") &&
                  sentMark.value(QStringLiteral("number")).toInt() == 1,
              "markItems sent numbering independent");
        check(
            !liveMark.value(QStringLiteral("sent")).toBool() &&
                liveMark.value(QStringLiteral("variant")).toString() == QStringLiteral("comment") &&
                liveMark.value(QStringLiteral("number")).toInt() == 1,
            "markItems live numbering/cariant");
        QVariantList sentTwice = logic.markSentRows(live, sent);
        check(sentTwice.size() == 2, "markSentRows appends new key");
        sentTwice = logic.markSentRows(live, sentTwice);
        check(sentTwice.size() == 2, "markSentRows replaces same key");
        QVariantList duplicateSent = sentTwice;
        duplicateSent.append(live.at(0));
        check(logic.markItems({}, duplicateSent).size() == 2,
              "markItems dedupes sent same key to latest");
        const QVariantList overridden = logic.markItems(live, sentTwice);
        int liveVisible = 0;
        int sentVisible = 0;
        for (const QVariant &entry : overridden) {
            if (entry.toMap().value(QStringLiteral("sent")).toBool())
                sentVisible += 1;
            else
                liveVisible += 1;
        }
        check(liveVisible == 1 && sentVisible == 1, "markItems live overrides sent same segment");
    }

    // ---- composeMessage / duplicateInfo / restoreRows 校验 / markItems 锚点 ----
    {
        const QVariantList noQuotes;
        check(logic.composeMessage(QStringLiteral("正文"), noQuotes) == QStringLiteral("正文"),
              "composeMessage no quotes returns text");
        const QVariantList quoteOnly{QVariantMap{{QStringLiteral("text"), QStringLiteral("引文")}}};
        check(logic.composeMessage(QStringLiteral("正文"), quoteOnly) ==
                  QStringLiteral("> 引文\n\n正文"),
              "composeMessage quote-only stays blockquote");
        const QVariantList commented{
            QVariantMap{{QStringLiteral("text"), QStringLiteral("引文")},
                        {QStringLiteral("comment"), QStringLiteral("批注")}}};
        check(logic.composeMessage(QStringLiteral("正文"), commented) ==
                  QStringLiteral("> 引文\n>\n> 批注：批注\n\n正文"),
              "composeMessage includes comment");
        const QVariantList multiline{
            QVariantMap{{QStringLiteral("text"), QStringLiteral("第一行\n第二行")},
                        {QStringLiteral("comment"), QStringLiteral("评论一\n评论二")}}};
        check(logic.composeMessage(QStringLiteral("正文"), multiline) ==
                  QStringLiteral("> 第一行\n> 第二行\n>\n> 批注：评论一\n> 评论二\n\n正文"),
              "composeMessage prefixes multiline quote/comment");

        const QVariantMap info1{{QStringLiteral("text"), QStringLiteral("甲段")},
                                {QStringLiteral("anchors"), QVariantList{anchor(1, 0, 0, 2)}}};
        const QVariantList scopeRows =
            logic.appendRow({}, info1, QStringLiteral("旧评"), QStringLiteral("q1"))
                .value(QStringLiteral("rows"))
                .toList();
        const QVariantMap dup = logic.duplicateInfo(scopeRows, info1);
        check(dup.value(QStringLiteral("found")).toBool() &&
                  dup.value(QStringLiteral("index")).toInt() == 0 &&
                  dup.value(QStringLiteral("id")).toString() == QStringLiteral("q1") &&
                  dup.value(QStringLiteral("comment")).toString() == QStringLiteral("旧评"),
              "duplicateInfo finds same segment and returns existing row");
        const QVariantMap freshInfo{{QStringLiteral("text"), QStringLiteral("乙段")},
                                    {QStringLiteral("anchors"), QVariantList{anchor(2, 0, 0, 2)}}};
        check(!logic.duplicateInfo(scopeRows, freshInfo).value(QStringLiteral("found")).toBool(),
              "duplicateInfo empty for new segment");

        const QString spans1 =
            QString::fromUtf8(QJsonDocument::fromVariant(QVariantList{anchor(1, 0, 0, 2)})
                                  .toJson(QJsonDocument::Compact));
        const QVariantList restoreItems{
            QVariantMap{{QStringLiteral("quoteText"), QStringLiteral("甲段")},
                        {QStringLiteral("comment"), QStringLiteral("恢复评")},
                        {QStringLiteral("spansJson"), spans1}},
            QVariantMap{{QStringLiteral("quoteText"), QStringLiteral("长").repeated(8001)},
                        {QStringLiteral("spansJson"), QStringLiteral("[]")}},
            QVariantMap{{QStringLiteral("text"), QStringLiteral("乙段")},
                        {QStringLiteral("source"), anchor(2, 0, 0, 2)}},
        };
        const QVariantMap restored = logic.restoreRows(scopeRows, restoreItems, 5);
        const QVariantList restoredRows = restored.value(QStringLiteral("rows")).toList();
        check(restoredRows.size() == 2 &&
                  restoredRows.at(0).toMap().value(QStringLiteral("comment")).toString() ==
                      QStringLiteral("恢复评") &&
                  restoredRows.at(1).toMap().value(QStringLiteral("quoteText")).toString() ==
                      QStringLiteral("乙段") &&
                  restored.value(QStringLiteral("nextId")).toInt() == 6,
              "restoreRows accepts row/info shapes, updates duplicate, skips overlong");
        QVariantList full;
        for (int i = 0; i < 8; ++i) {
            const QVariantMap info{
                {QStringLiteral("text"), QStringLiteral("满%1").arg(i)},
                {QStringLiteral("anchors"), QVariantList{anchor(i + 20, 0, 0, 1)}}};
            full = logic.appendRow(full, info, QString(), QStringLiteral("f%1").arg(i))
                       .value(QStringLiteral("rows"))
                       .toList();
        }
        const QVariantMap restoreFull = logic.restoreRows(full, {freshInfo}, 100);
        check(restoreFull.value(QStringLiteral("rows")).toList().size() == 8 &&
                  restoreFull.value(QStringLiteral("nextId")).toInt() == 100,
              "restoreRows respects count limit");

        const QVariantList sentMarks{
            QVariantMap{{QStringLiteral("id"), QStringLiteral("noaddr")},
                        {QStringLiteral("quoteText"), QStringLiteral("无锚")},
                        {QStringLiteral("comment"), QStringLiteral("评")},
                        {QStringLiteral("spansJson"), QStringLiteral("[]")}},
            QVariantMap{{QStringLiteral("id"), QStringLiteral("hasaddr")},
                        {QStringLiteral("quoteText"), QStringLiteral("有锚")},
                        {QStringLiteral("comment"), QStringLiteral("评")},
                        {QStringLiteral("spansJson"), spans1}},
        };
        const QVariantList marks = logic.markItems({}, sentMarks);
        check(marks.size() == 1 &&
                  marks.at(0).toMap().value(QStringLiteral("id")).toString() ==
                      QStringLiteral("hasaddr") &&
                  marks.at(0).toMap().value(QStringLiteral("number")).toInt() == 1,
              "markItems skips sent rows without anchors and keeps numbering dense");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
