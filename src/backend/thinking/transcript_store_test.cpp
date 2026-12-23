// transcript_store_test：TranscriptStore.js 迁入 C++ 后的归约/模型回归。
// 覆盖模型 ListModel 消费面、轮头/流式消息/工具/审批/子代理/workflow/快照恢复
// 与坏载荷回退。纯控制台。
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "ImageCache.h"
#include "TranscriptRowModel.h"
#include "TranscriptStore.h"
#include "TranscriptViewportModel.h"

namespace {

using steer::thinking::ImageCache;

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

void feed(TranscriptStore &store, TranscriptRowModel &model, QVariantMap ev) {
    store.reduce(&model, ev);
}

QString rowKind(const TranscriptRowModel &model, int i) {
    return model.get(i).value(QStringLiteral("kind")).toString();
}

// 行级「轮末」记账读取（issues-1222 #6）。
bool turnFinalAt(const TranscriptRowModel &model, int i) {
    return model.get(i).value(QStringLiteral("turnFinal")).toBool();
}

// 回放快照条目（JSONL message 行）构造。
QVariantMap replayMessage(int rowSeq, const QString &role, const QString &text) {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                       {QStringLiteral("rowSeq"), rowSeq},
                       {QStringLiteral("message"), QVariantMap{{QStringLiteral("role"), role},
                                                               {QStringLiteral("content"), text}}}};
}

// 视口模型里某行某类项的个数（entryKind 名称 = roleNames 里的 entryKind 字符串）。
int entryCount(const TranscriptViewportModel &vp, int rowIndex, const QString &entryKind) {
    int n = 0;
    for (int i = 0; i < vp.count(); ++i) {
        if (vp.rowIndexForItem(i) != rowIndex) continue;
        const QString kind =
            vp.data(vp.index(i, 0),
                    static_cast<int>(TranscriptViewportModel::ExtraRole::EntryKindRole))
                .toString();
        if (kind == entryKind) ++n;
    }
    return n;
}

int lastRow(const TranscriptRowModel &model) { return model.count() - 1; }

QJsonDocument parseDoc(const QString &text) { return QJsonDocument::fromJson(text.toUtf8()); }

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    TranscriptStore store;

    // ---- 模型：ListModel 消费面 ----
    {
        TranscriptRowModel model;
        model.append(QVariantMap{{QStringLiteral("kind"), QStringLiteral("user")},
                                 {QStringLiteral("rowId"), QStringLiteral("u1")},
                                 {QStringLiteral("text"), QStringLiteral("hello")},
                                 {QStringLiteral("streaming"), false},
                                 {QStringLiteral("hitSeq"), -1}});
        model.append(QVariantMap{{QStringLiteral("kind"), QStringLiteral("assistant")},
                                 {QStringLiteral("rowId"), QStringLiteral("a1")}});
        check(model.count() == 2 &&
                  model.get(0).value(QStringLiteral("text")).toString() == QLatin1String("hello"),
              "model append/get/count");
        model.setProperty(0, QStringLiteral("text"), QStringLiteral("edited"));
        model.set(1, QVariantMap{{QStringLiteral("text"), QStringLiteral("reply")},
                                 {QStringLiteral("streaming"), true}});
        check(model.get(0).value(QStringLiteral("text")).toString() == QLatin1String("edited") &&
                  model.get(1).value(QStringLiteral("text")).toString() == QLatin1String("reply") &&
                  model.get(1).value(QStringLiteral("streaming")).toBool(),
              "model setProperty/set patch update get");
        check(model.roleNames().values().contains(QByteArrayLiteral("kind")) &&
                  model.roleNames().values().contains(QByteArrayLiteral("durationMs")),
              "model exposes delegate roles");
        model.remove(0);
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("rowId")).toString() == QLatin1String("a1"),
              "model remove shifts rows");
        model.clear();
        check(model.count() == 0, "model clear");
    }

    // ---- streamDocument/appendText field 白名单 ----
    {
        TranscriptRowModel model;
        model.append(QVariantMap{{QStringLiteral("kind"), QStringLiteral("assistant")},
                                 {QStringLiteral("rowId"), QStringLiteral("a1")},
                                 {QStringLiteral("streaming"), true}});
        check(model.streamDocument(0, QStringLiteral("bogus")) == nullptr,
              "unknown streamDocument field returns nullptr");
        model.streamDocument(0, QStringLiteral("text"))->append(QStringLiteral("x"));
        model.appendText(0, QStringLiteral("bogus"), QStringLiteral("ignored"));
        check(model.get(0).value(QStringLiteral("text")).toString() == QStringLiteral("x"),
              "unknown appendText field is ignored");
    }

    // ---- user message rail 快照 ----
    {
        TranscriptRowModel model;
        TranscriptStore railStore;
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("第一问")}});
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")}});
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_update")},
                         {QStringLiteral("delta"), QStringLiteral("回答一")}});
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")}});
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u2")},
                         {QStringLiteral("text"), QStringLiteral("第二问")}});
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a2")}});
        feed(railStore, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_update")},
                         {QStringLiteral("delta"), QStringLiteral("流式中")}});
        const QVariantList rail = model.railItems();
        check(rail.size() == 2 &&
                  rail.at(0).toMap().value(QStringLiteral("userText")).toString() ==
                      QStringLiteral("第一问") &&
                  rail.at(0).toMap().value(QStringLiteral("assistantText")).toString() ==
                      QStringLiteral("回答一") &&
                  !rail.at(0).toMap().value(QStringLiteral("running")).toBool() &&
                  rail.at(1).toMap().value(QStringLiteral("running")).toBool() &&
                  rail.at(1).toMap().value(QStringLiteral("assistantText")).toString() ==
                      QStringLiteral("流式中"),
              "railItems summarizes user turns and streaming flag");
        const QVariantList shape = model.railStructure();
        check(shape.size() == 2 &&
                  shape.at(0).toMap().value(QStringLiteral("assistantReady")).toBool() &&
                  !shape.at(0).toMap().value(QStringLiteral("running")).toBool() &&
                  shape.at(1).toMap().value(QStringLiteral("running")).toBool() &&
                  shape.at(1).toMap().value(QStringLiteral("assistantReady")).toBool() &&
                  !shape.at(0).toMap().contains(QStringLiteral("assistantText")),
              "railStructure exposes lightweight shape without preview text");
    }

    // ---- 轮头、用户、流式消息、回放与工具 ----
    {
        TranscriptRowModel model;
        // turn_start / user
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("label"), QStringLiteral("审查")},
                         {QStringLiteral("at"), 0}});
        check(rowKind(model, 0) == QLatin1String("turnHeader") &&
                  model.get(0).value(QStringLiteral("rowId")).toString() ==
                      QLatin1String("turn:T1") &&
                  model.get(0).value(QStringLiteral("open")).toBool() &&
                  model.get(0).value(QStringLiteral("latest")).toBool() &&
                  model.get(0).value(QStringLiteral("durationMs")).toDouble() < 0,
              "turn_start opens latest header");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("问")},
                         {QStringLiteral("at"), 10}});
        check(rowKind(model, 1) == QLatin1String("user") &&
                  model.get(1).value(QStringLiteral("rowId")).toString() == QLatin1String("u1") &&
                  model.get(1).value(QStringLiteral("turnId")).toString() == QLatin1String("T1"),
              "user row inherits open turn");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("uq")},
                         {QStringLiteral("text"), QStringLiteral("引用问")},
                         {QStringLiteral("quotesJson"), QStringLiteral("[{\"text\":\"q\"}]")},
                         {QStringLiteral("at"), 20}});
        check(rowKind(model, 2) == QLatin1String("userQuoted") &&
                  !model.get(2).value(QStringLiteral("metaJson")).toString().isEmpty(),
              "quoted user row keeps quotesJson");

        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")},
                         {QStringLiteral("at"), 100}});
        feed(store, model,
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("message_update")},
                 {QStringLiteral("at"), 110},
                 {QStringLiteral("assistantMessageEvent"),
                  QVariantMap{{QStringLiteral("type"), QStringLiteral("text_delta")},
                              {QStringLiteral("delta"), QStringLiteral("你")}}},
             });
        feed(store, model,
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("message_update")},
                 {QStringLiteral("at"), 120},
                 {QStringLiteral("assistantMessageEvent"),
                  QVariantMap{{QStringLiteral("type"), QStringLiteral("text_delta")},
                              {QStringLiteral("delta"), QStringLiteral("好")},
                              {QStringLiteral("thinkingDelta"), QStringLiteral("想")}}},
             });
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("reasoning_update")},
                         {QStringLiteral("at"), 130},
                         {QStringLiteral("delta"), QStringLiteral("法")}});
        check(model.get(3).value(QStringLiteral("text")).toString() == QStringLiteral("你好") &&
                  model.get(3).value(QStringLiteral("thoughts")).toString() ==
                      QStringLiteral("想法") &&
                  model.get(3).value(QStringLiteral("streaming")).toBool(),
              "streaming deltas merge text/thinking in one draft row");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("entryId"), QStringLiteral("ec-1")},
                         {QStringLiteral("at"), 140}});
        check(!model.get(3).value(QStringLiteral("streaming")).toBool() &&
                  model.get(3).value(QStringLiteral("rowId")).toString() == QLatin1String("ec-1"),
              "message_end settles streaming and backfills entryId");

        // 嵌套 v3 回放 + toolResult
        feed(store, model,
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("message")},
                 {QStringLiteral("rowSeq"), 7},
                 {QStringLiteral("message"),
                  QVariantMap{
                      {QStringLiteral("role"), QStringLiteral("assistant")},
                      {QStringLiteral("content"),
                       QVariantList{QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                                                {QStringLiteral("text"), QStringLiteral("回放")}}}},
                  }}});
        check(rowKind(model, 4) == QLatin1String("assistant") &&
                  model.get(4).value(QStringLiteral("rowId")).toString() == QLatin1String("a7") &&
                  model.get(4).value(QStringLiteral("text")).toString() == QStringLiteral("回放"),
              "v3 message replay maps content blocks to text");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                         {QStringLiteral("rowSeq"), 8},
                         {QStringLiteral("message"),
                          QVariantMap{
                              {QStringLiteral("role"), QStringLiteral("toolResult")},
                              {QStringLiteral("toolName"), QStringLiteral("Bash")},
                              {QStringLiteral("isError"), false},
                              {QStringLiteral("content"), QStringLiteral("total 64")},
                          }}});
        check(rowKind(model, 5) == QLatin1String("tool") &&
                  model.get(5).value(QStringLiteral("toolName")).toString() ==
                      QLatin1String("Bash") &&
                  model.get(5).value(QStringLiteral("toolStatus")).toString() ==
                      QLatin1String("completed") &&
                  model.get(5).value(QStringLiteral("output")).toString() ==
                      QStringLiteral("total 64"),
              "v3 toolResult replay creates completed tool row");

        // 工具生命周期 + 审批
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                         {QStringLiteral("toolCallId"), QStringLiteral("t1")},
                         {QStringLiteral("name"), QStringLiteral("bash")},
                         {QStringLiteral("title"), QStringLiteral("run")}});
        const int toolRow = model.count() - 1;
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_update")},
                         {QStringLiteral("toolCallId"), QStringLiteral("t1")},
                         {QStringLiteral("delta"), QStringLiteral("lo")}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_update")},
                         {QStringLiteral("toolCallId"), QStringLiteral("t1")},
                         {QStringLiteral("delta"), QStringLiteral("g")}});
        check(model.get(toolRow).value(QStringLiteral("toolStatus")).toString() ==
                      QLatin1String("in_progress") &&
                  model.get(toolRow).value(QStringLiteral("output")).toString() ==
                      QLatin1String("log"),
              "tool start/update accumulates output");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_end")},
                         {QStringLiteral("toolCallId"), QStringLiteral("t1")},
                         {QStringLiteral("status"), QStringLiteral("failed")},
                         {QStringLiteral("output"), QStringLiteral("done")},
                         {QStringLiteral("diffText"), QStringLiteral("d")},
                         {QStringLiteral("meta"), QVariantMap{{QStringLiteral("exitCode"), 0}}}});
        const QJsonDocument toolMeta =
            parseDoc(model.get(toolRow).value(QStringLiteral("metaJson")).toString());
        check(model.get(toolRow).value(QStringLiteral("toolStatus")).toString() ==
                      QLatin1String("failed") &&
                  !model.get(toolRow).value(QStringLiteral("streaming")).toBool() &&
                  model.get(toolRow).value(QStringLiteral("output")).toString() ==
                      QStringLiteral("done") &&
                  toolMeta.isObject() &&
                  toolMeta.object().value(QStringLiteral("exitCode")).toInt() == 0,
              "tool_execution_end settles status and stores meta");

        // 真实业务事件形状（agent.ts）：toolName / args / result.{output,details}
        feed(store, model,
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                 {QStringLiteral("toolCallId"), QStringLiteral("real-bash")},
                 {QStringLiteral("toolName"), QStringLiteral("Bash")},
                 {QStringLiteral("args"), QVariantMap{{QStringLiteral("command"),
                                                       QStringLiteral("echo hi\necho second")}}}});
        const int realBash = lastRow(model);
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_end")},
                         {QStringLiteral("toolCallId"), QStringLiteral("real-bash")},
                         {QStringLiteral("toolName"), QStringLiteral("Bash")},
                         {QStringLiteral("result"),
                          QVariantMap{{QStringLiteral("output"), QStringLiteral("hi\n")}}},
                         {QStringLiteral("isError"), false}});
        check(model.get(realBash).value(QStringLiteral("toolName")).toString() ==
                      QStringLiteral("Bash") &&
                  model.get(realBash).value(QStringLiteral("toolKind")).toString() ==
                      QStringLiteral("execute") &&
                  model.get(realBash).value(QStringLiteral("text")).toString() ==
                      QStringLiteral("echo hi") &&
                  model.get(realBash).value(QStringLiteral("output")).toString() ==
                      QStringLiteral("hi\n") &&
                  model.get(realBash).value(QStringLiteral("toolStatus")).toString() ==
                      QStringLiteral("completed"),
              "real tool events map toolName/args/result");

        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("control_request")},
                         {QStringLiteral("kind"), QStringLiteral("permission")},
                         {QStringLiteral("id"), QStringLiteral("t2")},
                         {QStringLiteral("tool"), QStringLiteral("edit")},
                         {QStringLiteral("summary"), QStringLiteral("改文件")}});
        check(rowKind(model, lastRow(model)) == QLatin1String("tool") &&
                  model.get(lastRow(model)).value(QStringLiteral("pendingApproval")).toBool() &&
                  model.get(lastRow(model)).value(QStringLiteral("approvalId")).toString() ==
                      QLatin1String("t2") &&
                  model.get(lastRow(model)).value(QStringLiteral("text")).toString() ==
                      QStringLiteral("改文件"),
              "control_request creates pending approval tool row");
        const int beforeStart = model.count();
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                         {QStringLiteral("toolCallId"), QStringLiteral("t2")},
                         {QStringLiteral("name"), QStringLiteral("edit")}});
        check(model.count() == beforeStart &&
                  !model.get(lastRow(model)).value(QStringLiteral("pendingApproval")).toBool(),
              "tool_execution_start converges existing approval row");

        // turn_end + error/aborted notes
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("at"), 500}});
        check(model.get(0).value(QStringLiteral("durationMs")).toDouble() == 500.0 &&
                  !model.get(0).value(QStringLiteral("latest")).toBool(),
              "turn_end fills duration and clears latest");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("error")},
                         {QStringLiteral("at"), 600},
                         {QStringLiteral("message"), QStringLiteral("boom")}});
        check(rowKind(model, lastRow(model)) == QLatin1String("note") &&
                  model.get(lastRow(model)).value(QStringLiteral("severity")).toString() ==
                      QLatin1String("error") &&
                  model.get(lastRow(model)).value(QStringLiteral("text")).toString() ==
                      QStringLiteral("boom"),
              "error emits error note");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T2")},
                         {QStringLiteral("label"), QStringLiteral("第二轮")},
                         {QStringLiteral("at"), 700}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("aborted")},
                         {QStringLiteral("reason"), QStringLiteral("interrupt")},
                         {QStringLiteral("at"), 900}});
        check(rowKind(model, lastRow(model)) == QLatin1String("note") &&
                  model.get(lastRow(model)).value(QStringLiteral("severity")).toString() ==
                      QLatin1String("warn") &&
                  model.get(lastRow(model)).value(QStringLiteral("text")).toString() ==
                      QStringLiteral("已中止：interrupt"),
              "aborted closes turn and emits warn note");
    }

    // ---- 子代理配对 / workflow / 未闭合轮认领 ----
    {
        TranscriptRowModel model;
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                         {QStringLiteral("toolCallId"), QStringLiteral("tk")},
                         {QStringLiteral("name"), QStringLiteral("task")},
                         {QStringLiteral("title"), QStringLiteral("委派")}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("subagent_start")},
                         {QStringLiteral("childSessionId"), QStringLiteral("c1")},
                         {QStringLiteral("subagentType"), QStringLiteral("explore")},
                         {QStringLiteral("promptExcerpt"), QStringLiteral("探索")}});
        const QJsonDocument taskMeta =
            parseDoc(model.get(1).value(QStringLiteral("metaJson")).toString());
        check(taskMeta.isObject() &&
                  taskMeta.object().value(QStringLiteral("subagentId")).toString() ==
                      QLatin1String("c1"),
              "subagent_start pairs recent task tool row");
        check(rowKind(model, 2) == QLatin1String("subagent") &&
                  model.get(2).value(QStringLiteral("rowId")).toString() == QLatin1String("c1") &&
                  model.get(2)
                      .value(QStringLiteral("metaJson"))
                      .toString()
                      .contains(QStringLiteral("pairToolCallId")),
              "subagent row remembers pairToolCallId");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("subagent_progress")},
                         {QStringLiteral("childSessionId"), QStringLiteral("c1")},
                         {QStringLiteral("turn"), 1},
                         {QStringLiteral("tools"), QVariantList{QStringLiteral("grep")}},
                         {QStringLiteral("textExcerpt"), QStringLiteral("找到")}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("subagent_end")},
                         {QStringLiteral("childSessionId"), QStringLiteral("c1")},
                         {QStringLiteral("turns"), 2},
                         {QStringLiteral("isError"), false},
                         {QStringLiteral("summary"), QStringLiteral("完成")}});
        const QJsonDocument steps =
            parseDoc(model.get(2).value(QStringLiteral("childrenJson")).toString());
        const QJsonArray stepArr = steps.array();
        check(model.get(2).value(QStringLiteral("toolStatus")).toString() ==
                      QLatin1String("completed") &&
                  stepArr.size() == 2 &&
                  stepArr.at(1).toObject().value(QStringLiteral("final")).toBool(),
              "subagent_end appends final step and completes subagent");
        const QJsonDocument pairedTask =
            parseDoc(model.get(1).value(QStringLiteral("metaJson")).toString());
        check(pairedTask.object().value(QStringLiteral("pairSteps")).toArray().size() == 2,
              "subagent_end syncs pairSteps back to task tool row");

        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("workflow")},
                         {QStringLiteral("id"), QStringLiteral("w1")},
                         {QStringLiteral("name"), QStringLiteral("流水线")},
                         {QStringLiteral("nodes"),
                          QVariantList{QVariantMap{
                              {QStringLiteral("label"), QStringLiteral("解析")},
                              {QStringLiteral("status"), QStringLiteral("completed")}}}}});
        check(
            rowKind(model, lastRow(model)) == QLatin1String("workflow") &&
                parseDoc(model.get(lastRow(model)).value(QStringLiteral("childrenJson")).toString())
                    .isArray(),
            "workflow stores nodes JSON");

        // 隐式开轮 + 待定头被显式 turn_start 认领
        TranscriptRowModel claimModel;
        feed(store, claimModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("首问")},
                         {QStringLiteral("at"), 100}});
        check(
            rowKind(claimModel, 0) == QLatin1String("turnHeader") &&
                claimModel.get(0).value(QStringLiteral("pending")).toBool() &&
                rowKind(claimModel, 1) == QLatin1String("user") &&
                claimModel.get(1).value(QStringLiteral("turnId")).toString() == QLatin1String("T1"),
            "user without open turn opens pending implicit head");
        feed(store, claimModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("1")},
                         {QStringLiteral("label"), QStringLiteral("业务轮")},
                         {QStringLiteral("at"), 120}});
        check(
            claimModel.get(0).value(QStringLiteral("turnId")).toString() == QLatin1String("1") &&
                claimModel.get(0).value(QStringLiteral("rowId")).toString() ==
                    QLatin1String("turn:1") &&
                !claimModel.get(0).value(QStringLiteral("pending")).toBool() &&
                claimModel.get(0).value(QStringLiteral("text")).toString() ==
                    QStringLiteral("业务轮") &&
                claimModel.get(1).value(QStringLiteral("turnId")).toString() == QLatin1String("1"),
            "turn_start claims pending head and retags rows");
    }

    // ---- login 单行 upsert（form → code → error → success → cancelled）----
    {
        TranscriptRowModel model;
        feed(store, model,
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("login")},
                 {QStringLiteral("state"), QStringLiteral("form")},
                 {QStringLiteral("providers"),
                  QVariantList{QVariantMap{{QStringLiteral("id"), QStringLiteral("opencode-go")},
                                           {QStringLiteral("label"), QStringLiteral("OpenCode Go")},
                                           {QStringLiteral("authed"), false}}}}});
        check(
            model.count() == 1 && rowKind(model, 0) == QLatin1String("login") &&
                model.get(0).value(QStringLiteral("rowId")).toString() == QLatin1String("login") &&
                model.get(0).value(QStringLiteral("loginState")).toString() ==
                    QLatin1String("form") &&
                model.get(0)
                    .value(QStringLiteral("loginProvidersJson"))
                    .toString()
                    .contains(QStringLiteral("opencode-go")),
            "login form appends single login row with providers JSON");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("code")},
                         {QStringLiteral("provider"), QStringLiteral("opencode-go")},
                         {QStringLiteral("userCode"), QStringLiteral("ABCD-1234")},
                         {QStringLiteral("verificationUri"),
                          QStringLiteral("https://console.opencode.ai/device")},
                         {QStringLiteral("expiresAt"), 123456}});
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("loginState")).toString() ==
                      QLatin1String("code") &&
                  model.get(0).value(QStringLiteral("loginProvider")).toString() ==
                      QLatin1String("opencode-go") &&
                  model.get(0).value(QStringLiteral("loginUserCode")).toString() ==
                      QLatin1String("ABCD-1234") &&
                  model.get(0).value(QStringLiteral("loginUri")).toString() ==
                      QLatin1String("https://console.opencode.ai/device") &&
                  model.get(0).value(QStringLiteral("loginExpiresAt")).toDouble() == 123456.0 &&
                  model.get(0)
                      .value(QStringLiteral("loginProvidersJson"))
                      .toString()
                      .contains(QStringLiteral("opencode-go")),
              "login code upserts same row and preserves providers JSON");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("error")},
                         {QStringLiteral("provider"), QStringLiteral("opencode-go")},
                         {QStringLiteral("error"), QStringLiteral("boom")}});
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("loginState")).toString() ==
                      QLatin1String("error") &&
                  model.get(0).value(QStringLiteral("loginError")).toString() ==
                      QLatin1String("boom") &&
                  model.get(0).value(QStringLiteral("loginUserCode")).toString().isEmpty(),
              "login error upserts error text and clears code");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("success")},
                         {QStringLiteral("provider"), QStringLiteral("opencode-go")},
                         {QStringLiteral("email"), QStringLiteral("dev@example.com")},
                         {QStringLiteral("orgName"), QStringLiteral("Example Org")}});
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("loginState")).toString() ==
                      QLatin1String("success") &&
                  model.get(0).value(QStringLiteral("loginEmail")).toString() ==
                      QLatin1String("dev@example.com") &&
                  model.get(0).value(QStringLiteral("loginOrgName")).toString() ==
                      QLatin1String("Example Org") &&
                  model.get(0).value(QStringLiteral("loginError")).toString().isEmpty(),
              "login success upserts email/orgName");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("code")},
                         {QStringLiteral("provider"), QStringLiteral("opencode-go")},
                         {QStringLiteral("userCode"), QStringLiteral("WXYZ-9999")},
                         {QStringLiteral("verificationUri"),
                          QStringLiteral("https://console.opencode.ai/device")},
                         {QStringLiteral("expiresAt"), 999}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("expired")}});
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("loginState")).toString() ==
                      QLatin1String("expired") &&
                  model.get(0).value(QStringLiteral("loginProvider")).toString() ==
                      QLatin1String("opencode-go") &&
                  model.get(0).value(QStringLiteral("loginError")).toString() ==
                      QStringLiteral("登录态已失效，请重新登录") &&
                  model.get(0).value(QStringLiteral("loginUserCode")).toString().isEmpty() &&
                  model.get(0).value(QStringLiteral("loginUri")).toString().isEmpty() &&
                  model.get(0).value(QStringLiteral("loginExpiresAt")).toDouble() == 0.0,
              "login expired upserts default text and clears code fields");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("expired")},
                         {QStringLiteral("provider"), QStringLiteral("opencode")},
                         {QStringLiteral("error"), QStringLiteral("token_revoked")}});
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("loginState")).toString() ==
                      QLatin1String("expired") &&
                  model.get(0).value(QStringLiteral("loginProvider")).toString() ==
                      QLatin1String("opencode") &&
                  model.get(0).value(QStringLiteral("loginError")).toString() ==
                      QLatin1String("token_revoked"),
              "login expired honors provider and error payload");
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("login")},
                         {QStringLiteral("state"), QStringLiteral("cancelled")},
                         {QStringLiteral("provider"), QStringLiteral("opencode-go")}});
        check(model.count() == 1 &&
                  model.get(0).value(QStringLiteral("loginState")).toString() ==
                      QLatin1String("cancelled") &&
                  model.get(0).value(QStringLiteral("loginProvider")).toString() ==
                      QLatin1String("opencode-go"),
              "login cancelled upserts state");
        check(model.roleNames().values().contains(QByteArrayLiteral("loginState")) &&
                  model.roleNames().values().contains(QByteArrayLiteral("loginError")),
              "row model exposes login roles");
    }

    // ---- 快照回放：无 turn_start 时 user 行落轮身份，后续行继承（retry/rewind 锚点）----
    {
        TranscriptRowModel model;
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                         {QStringLiteral("rowSeq"), 0},
                         {QStringLiteral("message"),
                          QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                      {QStringLiteral("content"), QStringLiteral("首问")}}}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                         {QStringLiteral("rowSeq"), 1},
                         {QStringLiteral("message"),
                          QVariantMap{{QStringLiteral("role"), QStringLiteral("assistant")},
                                      {QStringLiteral("content"), QStringLiteral("回答")}}}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                         {QStringLiteral("rowSeq"), 2},
                         {QStringLiteral("message"),
                          QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                      {QStringLiteral("content"), QStringLiteral("追问")}}}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                         {QStringLiteral("rowSeq"), 3},
                         {QStringLiteral("message"),
                          QVariantMap{{QStringLiteral("role"), QStringLiteral("assistant")},
                                      {QStringLiteral("content"), QStringLiteral("再答")}}}});
        check(model.count() == 4 &&
                  model.get(0).value(QStringLiteral("rowId")).toString() == QStringLiteral("u0") &&
                  model.get(0).value(QStringLiteral("turnId")).toString() == QStringLiteral("u0") &&
                  model.get(1).value(QStringLiteral("turnId")).toString() == QStringLiteral("u0") &&
                  model.get(2).value(QStringLiteral("rowId")).toString() == QStringLiteral("u2") &&
                  model.get(2).value(QStringLiteral("turnId")).toString() == QStringLiteral("u2") &&
                  model.get(3).value(QStringLiteral("turnId")).toString() == QStringLiteral("u2"),
              "snapshot replay tags user rowId as turn identity and inherits downstream");
    }

    // ---- 坏载荷/未知事件幂等 ----
    {
        TranscriptRowModel model;
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                         {QStringLiteral("rowSeq"), 1},
                         {QStringLiteral("message"),
                          QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                      {QStringLiteral("content"), 42}}}});
        feed(store, model, QVariantMap{{QStringLiteral("type"), QStringLiteral("unknown_event")}});
        check(model.count() == 1 && model.get(0).value(QStringLiteral("text")).toString().isEmpty(),
              "non-array content and unknown event tolerated");
    }

    // ---- 轮末记账 turnFinal（issues-1222 #6）：控件行只跟每轮最后一条 assistant 行 ----
    {
        // ① live：同轮两次 LLM 消息（工具循环），仅第二条 turnFinal
        TranscriptRowModel live;
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("at"), 0}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("问")},
                         {QStringLiteral("at"), 1}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")},
                         {QStringLiteral("at"), 2}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_update")},
                         {QStringLiteral("delta"), QStringLiteral("先查")},
                         {QStringLiteral("at"), 3}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 4}});
        // turnFinal 写入幂等性（评审 th_TAYEG0）：只计 turnFinal role 的 dataChanged。
        // 追加第二条 assistant 应只引起「上一条让位」1 次（首条落模即 true，自身不翻）；
        // turn_end 收尾「再确认」不改变任何值 → 0 次。
        int turnFinalChanges = 0;
        const int turnFinalRole =
            static_cast<int>(Qt::UserRole) +
            static_cast<int>(TranscriptRowModel::rowKeys().indexOf(QStringLiteral("turnFinal")));
        check(turnFinalRole >= static_cast<int>(Qt::UserRole), "turnFinal role key is exposed");
        QObject::connect(&live, &QAbstractItemModel::dataChanged, &live,
                         [&turnFinalChanges, turnFinalRole](
                             const QModelIndex &, const QModelIndex &, const QList<int> &roles) {
                             if (roles.isEmpty() || roles.contains(turnFinalRole))
                                 ++turnFinalChanges;
                         });
        // 轮中首条 assistant 行在轮未收尾时即是「当前轮末」——落模即让位；
        // 下一轮内 message_start 到来后它必须让位
        const bool firstIsFinalMidTurn = turnFinalAt(live, 2);
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                         {QStringLiteral("toolCallId"), QStringLiteral("tk")},
                         {QStringLiteral("name"), QStringLiteral("bash")},
                         {QStringLiteral("at"), 5}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_end")},
                         {QStringLiteral("toolCallId"), QStringLiteral("tk")},
                         {QStringLiteral("at"), 6}});
        const int changesBeforeSecondAppend = turnFinalChanges;
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a2")},
                         {QStringLiteral("at"), 7}});
        const int changesFromSecondAppend = turnFinalChanges - changesBeforeSecondAppend;
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 8}});
        const bool secondFinalBeforeEnd = turnFinalAt(live, 4) && !turnFinalAt(live, 2);
        const int changesBeforeTurnEnd = turnFinalChanges;
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("at"), 9}});
        const int changesFromTurnEnd = turnFinalChanges - changesBeforeTurnEnd;
        check(firstIsFinalMidTurn && secondFinalBeforeEnd && turnFinalAt(live, 4) &&
                  !turnFinalAt(live, 2) && !turnFinalAt(live, 0) && !turnFinalAt(live, 1) &&
                  !turnFinalAt(live, 3),
              "turnFinal: live two-message turn marks only the last assistant row");
        check(changesFromSecondAppend == 1,
              "turnFinal: appending the next assistant row emits exactly one turnFinal dataChanged "
              "(previous yields)");
        check(changesFromTurnEnd == 0,
              "turnFinal: turn_end re-assert emits no turnFinal dataChanged when nothing changes");

        // ④ 迟到补行：轮已关闭后又来一条同 turnId 的 message_start → 上一条让位
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a3")},
                         {QStringLiteral("at"), 10}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 11}});
        check(!turnFinalAt(live, 4) && turnFinalAt(live, 5) &&
                  live.get(5).value(QStringLiteral("turnId")).toString() == QLatin1String("T1"),
              "turnFinal: late message_start in closed turn clears the previous final row");

        // ⑤ 多轮：各自末行 turnFinal，互不干扰
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T2")},
                         {QStringLiteral("at"), 20}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u2")},
                         {QStringLiteral("text"), QStringLiteral("再问")},
                         {QStringLiteral("at"), 21}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a4")},
                         {QStringLiteral("at"), 22}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 23}});
        feed(store, live,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_end")},
                         {QStringLiteral("id"), QStringLiteral("T2")},
                         {QStringLiteral("at"), 24}});
        check(turnFinalAt(live, 5) && turnFinalAt(live, 8) && !turnFinalAt(live, 7) &&
                  !turnFinalAt(live, 6),
              "turnFinal: multiple turns each keep exactly one final assistant row");
    }
    {
        // ② 回放：JSONL 快照只有 message 条目，无 turn_start/turn_end；换轮 = 下一条 user
        TranscriptRowModel replay;
        feed(store, replay, replayMessage(0, QStringLiteral("user"), QStringLiteral("首问")));
        feed(store, replay,
             replayMessage(1, QStringLiteral("assistant"), QStringLiteral("工具前")));
        feed(store, replay, replayMessage(2, QStringLiteral("toolResult"), QStringLiteral("输出")));
        feed(store, replay, replayMessage(3, QStringLiteral("assistant"), QStringLiteral("回答")));
        feed(store, replay, replayMessage(4, QStringLiteral("user"), QStringLiteral("追问")));
        feed(store, replay, replayMessage(5, QStringLiteral("assistant"), QStringLiteral("再答")));
        // 回放流末尾无任何收尾事件：末轮最后一条 assistant 必须已是 turnFinal
        check(!turnFinalAt(replay, 1) && turnFinalAt(replay, 3) && turnFinalAt(replay, 5) &&
                  !turnFinalAt(replay, 0) && !turnFinalAt(replay, 2) && !turnFinalAt(replay, 4),
              "turnFinal: snapshot replay (no turn_end) marks each turn's last assistant row");
    }
    {
        // ③ aborted / error 收尾：失败轮末同样标（用户得能在失败轮末重试）
        TranscriptRowModel abortModel;
        feed(store, abortModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("at"), 0}});
        feed(store, abortModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("问")},
                         {QStringLiteral("at"), 1}});
        feed(store, abortModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")},
                         {QStringLiteral("at"), 2}});
        feed(store, abortModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("aborted")},
                         {QStringLiteral("reason"), QStringLiteral("stop")},
                         {QStringLiteral("at"), 3}});
        check(turnFinalAt(abortModel, 2),
              "turnFinal: aborted turn keeps final assistant row marked");

        TranscriptRowModel errModel;
        feed(store, errModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("at"), 0}});
        feed(store, errModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("问")},
                         {QStringLiteral("at"), 1}});
        feed(store, errModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")},
                         {QStringLiteral("at"), 2}});
        feed(store, errModel,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("error")},
                         {QStringLiteral("message"), QStringLiteral("boom")},
                         {QStringLiteral("at"), 3}});
        check(turnFinalAt(errModel, 2),
              "turnFinal: error-closed turn keeps final assistant row marked");
    }

    // ---- 视口模型：控件行仅轮末行产出 + 截断提示独立成项（issues-1222 #6）----
    {
        TranscriptRowModel rows;
        TranscriptViewportModel vp;
        vp.setRowsModel(&rows);
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("T1")},
                         {QStringLiteral("at"), 0}});
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("u1")},
                         {QStringLiteral("text"), QStringLiteral("问")},
                         {QStringLiteral("at"), 1}});
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a1")},
                         {QStringLiteral("at"), 2}});
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 3}});
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                         {QStringLiteral("toolCallId"), QStringLiteral("tk")},
                         {QStringLiteral("name"), QStringLiteral("bash")},
                         {QStringLiteral("at"), 4}});
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a2")},
                         {QStringLiteral("at"), 5}});
        feed(store, rows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 6}});
        // 行序：0 turnHeader / 1 user / 2 assistant(a1) / 3 tool / 4 assistant(a2)
        const bool actionsOnlyLast = entryCount(vp, 2, QStringLiteral("assistantActions")) == 0 &&
                                     entryCount(vp, 4, QStringLiteral("assistantActions")) == 1;
        // 两行都无截断（短文本）
        const bool noTrunc = entryCount(vp, 2, QStringLiteral("assistantTruncated")) == 0 &&
                             entryCount(vp, 4, QStringLiteral("assistantTruncated")) == 0;
        // 轮末项的 itemIndexForRowEntry 仍可定位；中途行返回 -1
        const int lastActions = vp.itemIndexForRowEntry(4, QStringLiteral("assistantActions"));
        const int midActions = vp.itemIndexForRowEntry(2, QStringLiteral("assistantActions"));
        check(actionsOnlyLast && noTrunc && lastActions >= 0 && midActions < 0,
              "viewport: assistantActions entry only for the turn-final row");

        // 截断提示独立：用超长文本触发 StreamDocument 截断——两行都截断则都有提示
        const QString huge = [&] {
            QString s;
            for (int i = 0; i < 20000; ++i) s += QStringLiteral("段落填充文本。\n\n");
            return s;
        }();
        rows.setProperty(2, QStringLiteral("text"), huge);
        rows.setProperty(4, QStringLiteral("text"), huge);
        // 大文档走线程池异步解析，截断态经 QueuedConnection 回主线程——泵事件直到
        // 两行 doc 都报截断（有界等待，超时即红）
        bool docsTruncated = false;
        for (int spin = 0; spin < 400 && !docsTruncated; ++spin) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            docsTruncated = rows.streamDocument(2, QStringLiteral("text"))->truncated() &&
                            rows.streamDocument(4, QStringLiteral("text"))->truncated();
        }
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        const bool truncBoth = docsTruncated &&
                               entryCount(vp, 2, QStringLiteral("assistantTruncated")) == 1 &&
                               entryCount(vp, 4, QStringLiteral("assistantTruncated")) == 1;
        // 截断不改变 actions 的轮末约束（中途行截断也不得冒出 actions）
        const bool actionsStillOnlyLast =
            entryCount(vp, 2, QStringLiteral("assistantActions")) == 0 &&
            entryCount(vp, 4, QStringLiteral("assistantActions")) == 1;
        // 截断提示排在 actions 之前（截断插入提示项后 actions 索引后移，须重取）
        const int lastTrunc = vp.itemIndexForRowEntry(4, QStringLiteral("assistantTruncated"));
        const int lastActionsAfterTrunc =
            vp.itemIndexForRowEntry(4, QStringLiteral("assistantActions"));
        check(truncBoth && actionsStillOnlyLast && lastTrunc >= 0 &&
                  lastActionsAfterTrunc > lastTrunc,
              "viewport: truncated notice is its own entry on every truncated row, before actions");

        // truncatedChanged 边沿语义（防流式期反复重建行形状）：直接计
        // StreamDocument::truncatedChanged 的发射次数——流式期（未截断）每次
        // delta 都调 clearError()，但它只在值翻转时 emit，故 N 次 append 必须
        // 0 次；首次截断必须恰好 1 次；截断后再 append（append 在 truncated
        // 态直接 return）仍为 1 次。视口侧行形状重建由该信号驱动，因此同口径。
        // 注：流式期 Markdown 解析器可能因段落中途重排而 rebuildAll（既有
        // 行为，与截断无关），所以不以 rowsRemoved 计数，以免把既有重排误判。
        TranscriptRowModel streamRows;
        TranscriptViewportModel streamVp;
        streamVp.setRowsModel(&streamRows);
        feed(store, streamRows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                         {QStringLiteral("id"), QStringLiteral("S1")},
                         {QStringLiteral("at"), 0}});
        feed(store, streamRows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                         {QStringLiteral("id"), QStringLiteral("su")},
                         {QStringLiteral("text"), QStringLiteral("流式问")},
                         {QStringLiteral("at"), 1}});
        feed(store, streamRows,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("sa")},
                         {QStringLiteral("at"), 2}});
        streamdown::StreamDocument *const streamDoc =
            streamRows.streamDocument(2, QStringLiteral("text"));
        int truncSignals = 0;
        QObject::connect(streamDoc, &streamdown::StreamDocument::truncatedChanged, &streamVp,
                         [&truncSignals]() { ++truncSignals; });
        constexpr int kStreamDeltas = 12;
        for (int i = 0; i < kStreamDeltas; ++i)
            feed(store, streamRows,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("message_update")},
                             {QStringLiteral("delta"), QStringLiteral("段落")},
                             {QStringLiteral("at"), 3 + i}});
        const int signalsAfterStream = truncSignals;
        const bool noTruncEntryDuringStream =
            entryCount(streamVp, 2, QStringLiteral("assistantTruncated")) == 0;
        // 首次截断：单次 append 推过 4 MiB 源上限（append 路径的 maxSourceBytes）
        QString over = streamDoc->source();
        while (over.size() < 4 * 1024 * 1024 + 16) over += QStringLiteral("段落\n\n");
        streamDoc->append(over);
        bool streamTruncated = false;
        for (int spin = 0; spin < 400 && !streamTruncated; ++spin) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            streamTruncated = streamDoc->truncated();
        }
        const int signalsAfterEdge = truncSignals;
        // 截断后再 append：不得再翻转（append 在 truncated 态直接 return）
        streamDoc->append(QStringLiteral("再补一段"));
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        const bool truncEntryAfterEdge =
            streamTruncated && signalsAfterEdge == 1 && truncSignals == 1 &&
            entryCount(streamVp, 2, QStringLiteral("assistantTruncated")) == 1;
        check(signalsAfterStream == 0 && noTruncEntryDuringStream && truncEntryAfterEdge,
              "viewport: truncatedChanged is edge-triggered; streaming appends never rebuild row "
              "shape");
    }

    // ---- 孤儿 assistant 行（空 turnId：流首即 assistant）不属于任何轮，不记轮末（复审 nit）----
    {
        TranscriptRowModel orphan;
        feed(store, orphan,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_start")},
                         {QStringLiteral("id"), QStringLiteral("a0")},
                         {QStringLiteral("at"), 0}});
        feed(store, orphan,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_update")},
                         {QStringLiteral("delta"), QStringLiteral("孤儿")},
                         {QStringLiteral("at"), 1}});
        feed(store, orphan,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("message_end")},
                         {QStringLiteral("at"), 2}});
        feed(store, orphan,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("agent_end")},
                         {QStringLiteral("at"), 3}});
        check(rowKind(orphan, 0) == QLatin1String("assistant") && !turnFinalAt(orphan, 0),
              "orphan assistant row (empty turnId) is never turnFinal, even after agent_end");
    }

    // ---- 图片引用化（issues-1222 #3 段一，D-C）：live user 事件 / 回放 content 块数组
    //      → ImageCache 登记 → 行快照 imagesJson 引用数组；去重；无图路径逐键不变 ----
    {
        // 1x1 PNG（合法 base64，头部可解析尺寸 1x1）
        const QString png1x1 = QStringLiteral(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU"
            "5ErkJggg==");
        // 最小合法 JPEG 帧头（SOI + APP0/JFIF + SOF0 高 2 宽 3 + EOI）：probeSize 扫 SOF0 取尺寸
        const QString jpegHead =
            QStringLiteral("/9j/4AAQSkZJRgABAQAAAAAAAAAAAP/AAAsIAAIAAwEBEQAA/9k=");
        auto img = [](const QString &data, const QString &mime) {
            return QVariantMap{{QStringLiteral("type"), QStringLiteral("image")},
                               {QStringLiteral("data"), data},
                               {QStringLiteral("mimeType"), mime}};
        };
        const QVariantList twoImages{img(png1x1, QStringLiteral("image/png")),
                                     img(jpegHead, QStringLiteral("image/jpeg"))};
        const QVariantList samePng{img(png1x1, QStringLiteral("image/png"))};

        // (a) ImageCache：登记 → 引用形状；同图同 id（去重）；不同 mime 同字节不同 id；
        //     反解字节逐字节一致；非法 base64 拒绝；LRU 逐出后 resolve 为空。
        {
            ImageCache cache;
            const auto r1 = cache.registerImage(png1x1, QStringLiteral("image/png"));
            check(r1.has_value() && r1->id.startsWith(QLatin1String("img:")) &&
                      r1->mimeType == QLatin1String("image/png") && r1->width == 1 &&
                      r1->height == 1 &&
                      r1->byteLength == QByteArray::fromBase64(png1x1.toUtf8()).size(),
                  "imagecache: register yields ref with probed size and byte length");
            const auto r2 = cache.registerImage(png1x1, QStringLiteral("image/png"));
            check(r2.has_value() && r2->id == r1->id && cache.count() == 1,
                  "imagecache: same bytes+mime dedup to same id");
            const auto r3 = cache.registerImage(png1x1, QStringLiteral("image/webp"));
            check(r3.has_value() && r3->id != r1->id && cache.count() == 2,
                  "imagecache: same bytes different mime is a distinct ref");
            const auto bytes = cache.resolve(r1->id);
            check(bytes.has_value() && bytes->bytes == QByteArray::fromBase64(png1x1.toUtf8()) &&
                      bytes->mimeType == QLatin1String("image/png"),
                  "imagecache: resolve returns identical bytes");
            check(!cache.registerImage(QStringLiteral("not base64!!"), QStringLiteral("image/png"))
                       .has_value(),
                  "imagecache: invalid base64 rejected");
            // VP8X 截断头（评审 th_FXQMHE）：RIFF..WEBPVP8X + flags 共 24 字节，宽在 24..26、
            // 高在 27..29；29 字节伪造数据在旧实现经 b.at(29) 越界返回 '\0' 算出假高 1，
            // 现应按约定 {0,0}。同长度 VP8L / VP8 分支已有 size 检查，此处对齐。
            QByteArray vp8x29("RIFF\x11\x00\x00\x00WEBPVP8X\x00\x00\x00\x00\x00\x00\x00\x00", 29);
            vp8x29[24] = '\x07';  // 宽最低字节：完整头读出 7+1 = 8
            check(vp8x29.size() == 29, "imagecache: vp8x truncated fixture is 29 bytes");
            const auto rVp8x = cache.registerImage(QString::fromLatin1(vp8x29.toBase64()),
                                                   QStringLiteral("image/webp"));
            check(rVp8x.has_value() && rVp8x->width == 0 && rVp8x->height == 0,
                  "imagecache: 29-byte VP8X header probes to {0,0} not fake size");
            // 完整 30 字节 VP8X：高最高字节补齐 → 真尺寸 {8,1} 可读出
            QByteArray vp8x30(vp8x29);
            vp8x30.append('\x00');
            const auto rVp8x30 = cache.registerImage(QString::fromLatin1(vp8x30.toBase64()),
                                                     QStringLiteral("image/webp"));
            check(rVp8x30.has_value() && rVp8x30->width == 8 && rVp8x30->height == 1,
                  "imagecache: 30-byte VP8X header probes real size");
            check(!cache.resolve(QStringLiteral("img:missing")).has_value(),
                  "imagecache: unknown id resolves empty");
            // LRU：第 kMaxEntries+1 张逐出最久未访问者（r1 最早、之后未被 resolve 刷新过）
            QString evictedId = r1->id;
            for (qlonglong i = 0; i < static_cast<qlonglong>(ImageCache::kMaxEntries) + 1; ++i) {
                const QString fresh = QString::fromLatin1(QByteArray::number(i * 7 + 3).toBase64());
                check(cache.registerImage(fresh, QStringLiteral("image/png")).has_value(),
                      "imagecache: lru fill registers");
            }
            check(cache.count() == ImageCache::kMaxEntries, "imagecache: entry cap enforced");
            check(!cache.resolve(evictedId).has_value(),
                  "imagecache: lru evicts least-recently used");
            // refsToJson / refsFromJson 往返；空 → 空串
            const QString json = ImageCache::refsToJson(
                QVariantList{QVariantMap{{QStringLiteral("id"), r3->id},
                                         {QStringLiteral("mimeType"), QStringLiteral("image/webp")},
                                         {QStringLiteral("width"), 1},
                                         {QStringLiteral("height"), 1},
                                         {QStringLiteral("byteLength"), r3->byteLength}}});
            const QVariantList back = ImageCache::refsFromJson(json);
            check(!json.isEmpty() && back.size() == 1 &&
                      back.first().toMap().value(QStringLiteral("id")).toString() == r3->id &&
                      back.first().toMap().value(QStringLiteral("width")).toInt() == 1,
                  "imagecache: refs json round-trips");
            check(ImageCache::refsToJson(QVariantList{}).isEmpty() &&
                      ImageCache::refsFromJson(QString()).isEmpty(),
                  "imagecache: empty refs ↔ empty string");
        }

        // (b) live user 事件带 images → 行 imagesJson 为引用数组；同图两次发送 id 相同；
        //     text 为纯文本（块数组不混入 text）；引用可反解出同字节。
        {
            TranscriptRowModel model;
            feed(store, model,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("turn_start")},
                             {QStringLiteral("id"), QStringLiteral("T1")},
                             {QStringLiteral("at"), 0}});
            feed(store, model,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                             {QStringLiteral("id"), QStringLiteral("u1")},
                             {QStringLiteral("text"), QStringLiteral("看图")},
                             {QStringLiteral("images"), twoImages},
                             {QStringLiteral("at"), 10}});
            feed(store, model,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                             {QStringLiteral("id"), QStringLiteral("u2")},
                             {QStringLiteral("text"), QString()},
                             {QStringLiteral("images"), samePng},
                             {QStringLiteral("at"), 20}});
            const QString j1 = model.get(1).value(QStringLiteral("imagesJson")).toString();
            const QString j2 = model.get(2).value(QStringLiteral("imagesJson")).toString();
            const QJsonArray a1 = QJsonDocument::fromJson(j1.toUtf8()).array();
            const QJsonArray a2 = QJsonDocument::fromJson(j2.toUtf8()).array();
            check(a1.size() == 2 && a2.size() == 1, "images: live user row carries ref array");
            check(
                a1.first().toObject().value("mimeType").toString() == QLatin1String("image/png") &&
                    a1.first().toObject().value("width").toInt() == 1 &&
                    a1.at(1).toObject().value("mimeType").toString() == QLatin1String("image/jpeg"),
                "images: refs carry mime and probed size");
            check(a1.first().toObject().value("id").toString() ==
                      a2.first().toObject().value("id").toString(),
                  "images: same image sent twice shares one ref id (dedup)");
            check(model.get(1).value(QStringLiteral("text")).toString() == QStringLiteral("看图") &&
                      model.get(2).value(QStringLiteral("text")).toString().isEmpty(),
                  "images: row text stays plain text (blocks never leak into text)");
            const QString refId = a1.at(1).toObject().value("id").toString();
            const auto resolved = steer::thinking::transcriptImageCache().resolve(refId);
            check(resolved.has_value() &&
                      resolved->bytes == QByteArray::fromBase64(jpegHead.toUtf8()),
                  "images: registered ref resolves back to identical bytes");
            check(rowKind(model, 2) == QLatin1String("user"),
                  "images: pure-image user row still lands as a user row");
        }

        // (c) 回放面：message.content 块数组里的 image 块 → imagesJson；无图回放行无变化。
        {
            TranscriptRowModel model;
            const QVariantMap contentBlocks{
                {QStringLiteral("role"), QStringLiteral("user")},
                {QStringLiteral("content"),
                 QVariantList{QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                                          {QStringLiteral("text"), QStringLiteral("回放看图")}},
                              img(png1x1, QStringLiteral("image/png"))}}};
            feed(store, model,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                             {QStringLiteral("rowSeq"), 0},
                             {QStringLiteral("message"), contentBlocks}});
            const QString j = model.get(0).value(QStringLiteral("imagesJson")).toString();
            const QJsonArray a = QJsonDocument::fromJson(j.toUtf8()).array();
            check(a.size() == 1 && a.first().toObject().value("mimeType").toString() ==
                                       QLatin1String("image/png"),
                  "images: replay user row extracts image blocks from content");
            check(
                model.get(0).value(QStringLiteral("text")).toString() == QStringLiteral("回放看图"),
                "images: replay text joins text blocks only");
            // 纯图回放：text 为空串但行仍落，imagesJson 仍带引用
            TranscriptRowModel pure;
            feed(store, pure,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("message")},
                             {QStringLiteral("rowSeq"), 0},
                             {QStringLiteral("message"),
                              QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                          {QStringLiteral("content"), samePng}}}});
            check(pure.count() == 1 && rowKind(pure, 0) == QLatin1String("user") &&
                      pure.get(0).value(QStringLiteral("text")).toString().isEmpty() &&
                      !pure.get(0).value(QStringLiteral("imagesJson")).toString().isEmpty(),
                  "images: pure-image replay row lands with empty text and refs");
        }

        // (d) 无图路径逐键一致：user 行 imagesJson 恒为空串（既有断言不受影响）；
        //     有图行也只多 imagesJson 一个非空键——其余键与同形状无图行逐键相同。
        {
            TranscriptRowModel plain;
            feed(store, plain,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                             {QStringLiteral("id"), QStringLiteral("u1")},
                             {QStringLiteral("text"), QStringLiteral("plain")},
                             {QStringLiteral("at"), 0}});
            // 无 turn_start 的 user 事件隐式开轮头（既有语义）：user 行在 index 1
            const QVariantMap plainRow = plain.get(1);
            check(plainRow.value(QStringLiteral("imagesJson")).toString().isEmpty(),
                  "images: plain user row imagesJson is empty string");
            TranscriptRowModel withImg;
            feed(store, withImg,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                             {QStringLiteral("id"), QStringLiteral("u1")},
                             {QStringLiteral("text"), QStringLiteral("plain")},
                             {QStringLiteral("images"), samePng},
                             {QStringLiteral("at"), 0}});
            const QVariantMap imgRow = withImg.get(1);
            bool sameExceptImages = plainRow.size() == imgRow.size();
            for (auto it = plainRow.constBegin(); it != plainRow.constEnd(); ++it) {
                if (it.key() == QLatin1String("imagesJson")) continue;
                if (it.value() != imgRow.value(it.key())) sameExceptImages = false;
            }
            check(sameExceptImages &&
                      !imgRow.value(QStringLiteral("imagesJson")).toString().isEmpty(),
                  "images: image row differs from plain row only in imagesJson");
        }

        // (e) role 白名单锁定（评审 th_8WQNRD）：上面 (b)(c)(d) 全走 model.get() 直读行
        //     map，绕过了 data()/roleNames() 的 role 过滤——键漏进 kKeys 的盲区正在这里。
        //     经 roleNames() 反查 imagesJson 的 role，用 data(index, role) 读值与 get()
        //     一致；并断言 rowKeys() 每个键都在 roleNames() 里（下次新增 role 漏白名单
        //     即红）。
        {
            TranscriptRowModel model;
            feed(store, model,
                 QVariantMap{{QStringLiteral("type"), QStringLiteral("user")},
                             {QStringLiteral("id"), QStringLiteral("u1")},
                             {QStringLiteral("text"), QStringLiteral("看图")},
                             {QStringLiteral("images"), samePng},
                             {QStringLiteral("at"), 10}});
            const QHash<int, QByteArray> roles = model.roleNames();
            const QList<QByteArray> roleValues = roles.values();
            int imagesJsonRole = -1;
            for (auto it = roles.cbegin(); it != roles.cend(); ++it) {
                if (it.value() == QByteArrayLiteral("imagesJson")) imagesJsonRole = it.key();
            }
            check(imagesJsonRole >= 0, "roles: imagesJson has a role");
            // 无 turn_start 的 user 事件隐式开轮头：user 行在 index 1（同 (d)）
            const QVariant viaData = model.data(model.index(1, 0), imagesJsonRole);
            const QVariant viaGet = model.get(1).value(QStringLiteral("imagesJson"));
            check(viaData.isValid() && !viaData.toString().isEmpty() && viaData == viaGet,
                  "roles: data(index, imagesJsonRole) equals get()");
            // 每个白名单键都有对应 role（双向锁：roleNames 不会多出 kKeys 之外的键）
            bool allKeysAreRoles = true;
            for (const QString &key : TranscriptRowModel::rowKeys()) {
                if (!roleValues.contains(key.toUtf8())) allKeysAreRoles = false;
            }
            check(allKeysAreRoles && roles.size() == TranscriptRowModel::rowKeys().size(),
                  "roles: every rowKeys() key has exactly one role");
        }
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
