// mock_agent_test：MockAgent.js 迁入 C++ 后的语义锁定。纯控制台。
// 覆盖各 mock 场景事件数/类型序列/文本与工具输出哈希、快照 entries 特例与
// replyTurn 动态应答结构。
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "MockAgent.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

QString fnv(const QString &s) {
    quint32 h = 0x811c9dc5u;
    for (QChar ch : s) {
        h ^= ch.unicode();
        h *= 0x01000193u;
    }
    return QString::number(h, 16);
}

struct Agg {
    QString text;
    QString think;
    QString tools;
    QStringList types;
};

QVariantMap evOf(const QVariant &item) { return item.toMap().value(QStringLiteral("ev")).toMap(); }

Agg aggregate(const QVariantList &timeline) {
    Agg agg;
    for (const QVariant &item : timeline) {
        const QVariantMap ev = evOf(item);
        const QString type = ev.value(QStringLiteral("type")).toString();
        agg.types.append(type);
        if (type == QLatin1String("message_update")) {
            const QVariantMap a = ev.value(QStringLiteral("assistantMessageEvent")).toMap();
            const QString at = a.value(QStringLiteral("type")).toString();
            if (at == QLatin1String("text_delta"))
                agg.text += a.value(QStringLiteral("delta")).toString();
            else if (at == QLatin1String("thinking_delta"))
                agg.think += a.value(QStringLiteral("delta")).toString();
        } else if (type == QLatin1String("tool_execution_update")) {
            agg.tools += ev.value(QStringLiteral("delta")).toString();
        } else if (type == QLatin1String("tool_execution_end")) {
            agg.tools += ev.value(QStringLiteral("output")).toString();
        }
    }
    return agg;
}

void checkScenario(MockAgent &agent, const char *name, int expectedCount, const char *textHash,
                   const char *thinkHash, const char *toolsHash, const char *typesHash) {
    const QVariantList tl = agent.timeline(QString::fromLatin1(name));
    const Agg agg = aggregate(tl);
    const QString label = QString::fromLatin1(name);
    check(tl.size() == expectedCount, qPrintable(label + QStringLiteral(" count")));
    check(fnv(agg.text) == QString::fromLatin1(textHash),
          qPrintable(label + QStringLiteral(" text hash")));
    check(fnv(agg.think) == QString::fromLatin1(thinkHash),
          qPrintable(label + QStringLiteral(" think hash")));
    check(fnv(agg.tools) == QString::fromLatin1(toolsHash),
          qPrintable(label + QStringLiteral(" tools hash")));
    check(fnv(agg.types.join(QLatin1Char(','))) == QString::fromLatin1(typesHash),
          qPrintable(label + QStringLiteral(" type sequence hash")));
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    MockAgent agent;

    checkScenario(agent, "tour", 167, "7a6deb68", "9629815b", "6ced6e54", "f5176e12");
    checkScenario(agent, "stream", 562, "f2c7350e", "811c9dc5", "811c9dc5", "d64bcb79");
    checkScenario(agent, "stress", 480, "747d1f7b", "811c9dc5", "bede238", "40571d43");
    checkScenario(agent, "long", 6, "eb3db8ed", "811c9dc5", "811c9dc5", "9eb37e4d");
    checkScenario(agent, "wave3h", 20, "81a35f88", "811c9dc5", "8419d466", "3f3bebaa");

    const QVariantList unknown = agent.timeline(QStringLiteral("unknown"));
    check(unknown.isEmpty(), "unknown scenario yields empty timeline");
    check(agent.entries(QStringLiteral("unknown")).isEmpty(),
          "unknown scenario yields empty entries");

    // ---- tour 关键结构 ----
    const QVariantList tour = agent.timeline(QStringLiteral("tour"));
    const QVariantMap tourUser = evOf(tour.value(1));
    check(tourUser.value(QStringLiteral("type")).toString() == QLatin1String("user") &&
              tourUser.value(QStringLiteral("quotesJson")).toString() ==
                  QStringLiteral("[{\"text\":\"flush() 与 measure() 的调用顺序决定了滚动是否抖动\","
                                 "\"comment\":\"出处？\",\"source\":{\"rowId\":\"a0\","
                                 "\"blockId\":\"a0:3\",\"start\":0,\"end\":24}}]"),
          "tour user carries exact quotesJson");
    const QJsonDocument quotesDoc =
        QJsonDocument::fromJson(tourUser.value(QStringLiteral("quotesJson")).toString().toUtf8());
    check(quotesDoc.isArray() && quotesDoc.array().size() == 1,
          "tour quotesJson parses to one quote");
    const QVariantMap t1End = evOf(tour.value(158));
    check(
        t1End.value(QStringLiteral("type")).toString() == QLatin1String("tool_execution_end") &&
            t1End.value(QStringLiteral("meta")).toMap().value(QStringLiteral("exitCode")).toInt() ==
                1,
        "tour t1 failed tool meta exitCode");
    const QVariantMap subagent = evOf(tour.value(163));
    check(subagent.value(QStringLiteral("type")).toString() == QLatin1String("subagent") &&
              subagent.value(QStringLiteral("children")).toList().size() == 3,
          "tour subagent children preserved");
    const QVariantMap workflow = evOf(tour.value(164));
    check(workflow.value(QStringLiteral("type")).toString() == QLatin1String("workflow") &&
              workflow.value(QStringLiteral("nodes")).toList().size() == 5,
          "tour workflow nodes preserved");
    const QVariantMap tourLast = tour.value(166).toMap();
    check(tourLast.value(QStringLiteral("at")).toDouble() == 7170.0 &&
              evOf(tour.value(166)).value(QStringLiteral("type")).toString() ==
                  QLatin1String("turn_end"),
          "tour final at and turn_end");

    // ---- stress 抽样 ----
    const QVariantList stress = agent.timeline(QStringLiteral("stress"));
    check(evOf(stress.value(0)).value(QStringLiteral("id")).toString() == QLatin1String("T0") &&
              evOf(stress.value(7)).value(QStringLiteral("id")).toString() == QLatin1String("T0") &&
              evOf(stress.value(6)).value(QStringLiteral("status")).toString() ==
                  QLatin1String("failed") &&
              evOf(stress.value(14)).value(QStringLiteral("status")).toString() ==
                  QLatin1String("completed"),
          "stress turn ids and tool statuses");

    // ---- entries：快照与去 at 重放 ----
    const QVariantList tourEntries = agent.entries(QStringLiteral("tour"));
    check(tourEntries.size() == 167 &&
              tourEntries.value(0).toMap().value(QStringLiteral("type")).toString() ==
                  QLatin1String("turn_start") &&
              tourEntries.value(0).toMap().value(QStringLiteral("at")).toDouble() == 0.0,
          "entries strips timeline envelope and keeps at");
    const QVariantList todoEntries = agent.entries(QStringLiteral("todo-restore"));
    check(todoEntries.size() == 4, "todo-restore entries count");
    const QVariantMap custom = todoEntries.value(3).toMap();
    check(custom.value(QStringLiteral("type")).toString() == QLatin1String("custom") &&
              custom.value(QStringLiteral("customType")).toString() == QLatin1String("todo") &&
              custom.value(QStringLiteral("data"))
                      .toMap()
                      .value(QStringLiteral("items"))
                      .toList()
                      .size() == 3,
          "todo-restore custom todo entry shape");

    // ---- replyTurn ----
    const QVariantList reply = agent.replyTurn(QStringLiteral("hello"));
    const Agg replyAgg = aggregate(reply);
    check(reply.size() == 18 && fnv(replyAgg.text) == QStringLiteral("86492820") &&
              fnv(replyAgg.think) == QStringLiteral("35352b85") &&
              fnv(replyAgg.types.join(QLatin1Char(','))) == QStringLiteral("d0a8d3e") &&
              reply.last().toMap().value(QStringLiteral("at")).toDouble() == 568.0,
          "replyTurn hashes and final at");
    check(evOf(reply.value(0)).value(QStringLiteral("type")).toString() ==
                  QLatin1String("message_start") &&
              evOf(reply.value(0))
                  .value(QStringLiteral("id"))
                  .toString()
                  .startsWith(QLatin1Char('r')),
          "replyTurn message_start id");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
