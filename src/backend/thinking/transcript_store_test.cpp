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

#include "TranscriptRowModel.h"
#include "TranscriptStore.h"

namespace {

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
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("tool_execution_end")},
                 {QStringLiteral("toolCallId"), QStringLiteral("t1")},
                 {QStringLiteral("status"), QStringLiteral("failed")},
                 {QStringLiteral("output"), QStringLiteral("done")},
                 {QStringLiteral("diffText"), QStringLiteral("d")},
                 {QStringLiteral("meta"),
                  QVariantMap{{QStringLiteral("todos"),
                               QVariantList{QVariantMap{
                                   {QStringLiteral("content"), QStringLiteral("a")},
                                   {QStringLiteral("status"), QStringLiteral("pending")}}}}}}});
        const QJsonDocument todoMeta =
            parseDoc(model.get(toolRow).value(QStringLiteral("metaJson")).toString());
        check(model.get(toolRow).value(QStringLiteral("toolStatus")).toString() ==
                      QLatin1String("failed") &&
                  !model.get(toolRow).value(QStringLiteral("streaming")).toBool() &&
                  model.get(toolRow).value(QStringLiteral("output")).toString() ==
                      QStringLiteral("done") &&
                  todoMeta.isObject() &&
                  todoMeta.object().value(QStringLiteral("todos")).toArray().size() == 1,
              "tool_execution_end settles status/meta todos");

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

        QVariantMap todoArgs;
        todoArgs.insert(
            QStringLiteral("todos"),
            QVariantList{QVariantMap{{QStringLiteral("content"), QStringLiteral("任务")},
                                     {QStringLiteral("status"), QStringLiteral("pending")}}});
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_start")},
                         {QStringLiteral("toolCallId"), QStringLiteral("real-todo")},
                         {QStringLiteral("toolName"), QStringLiteral("todo_write")},
                         {QStringLiteral("args"), todoArgs}});
        const int realTodo = lastRow(model);
        QVariantMap todoDetails;
        todoDetails.insert(
            QStringLiteral("todos"),
            QVariantList{QVariantMap{{QStringLiteral("content"), QStringLiteral("任务")},
                                     {QStringLiteral("status"), QStringLiteral("pending")}}});
        QVariantMap todoResult;
        todoResult.insert(QStringLiteral("output"), QStringLiteral("updated todo list (1 items)"));
        todoResult.insert(QStringLiteral("details"), todoDetails);
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("tool_execution_end")},
                         {QStringLiteral("toolCallId"), QStringLiteral("real-todo")},
                         {QStringLiteral("toolName"), QStringLiteral("todo_write")},
                         {QStringLiteral("result"), todoResult},
                         {QStringLiteral("isError"), false}});
        const QJsonDocument realTodoMeta =
            parseDoc(model.get(realTodo).value(QStringLiteral("metaJson")).toString());
        check(model.get(realTodo).value(QStringLiteral("toolKind")).toString() ==
                      QStringLiteral("todo") &&
                  model.get(realTodo)
                      .value(QStringLiteral("text"))
                      .toString()
                      .contains(QStringLiteral("1 项待办")) &&
                  realTodoMeta.object().value(QStringLiteral("todos")).toArray().size() == 1,
              "real todo_write carries preview and details.todos");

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

    // ---- 子代理配对 / workflow / todo 快照恢复 / 未闭合轮认领 ----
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

        feed(store, model,
             QVariantMap{
                 {QStringLiteral("type"), QStringLiteral("custom")},
                 {QStringLiteral("customType"), QStringLiteral("todo")},
                 {QStringLiteral("data"),
                  QVariantMap{{QStringLiteral("items"),
                               QVariantList{QVariantMap{
                                   {QStringLiteral("content"), QStringLiteral("任务")},
                                   {QStringLiteral("status"), QStringLiteral("pending")}}}}}}});
        const int todoIdx = lastRow(model);
        feed(store, model,
             QVariantMap{{QStringLiteral("type"), QStringLiteral("custom")},
                         {QStringLiteral("customType"), QStringLiteral("todo")},
                         {QStringLiteral("data"), QStringLiteral("bad")}});
        check(rowKind(model, todoIdx) == QLatin1String("todo") &&
                  model.get(todoIdx).value(QStringLiteral("rowId")).toString() ==
                      QLatin1String("todo:latest") &&
                  model.get(todoIdx).value(QStringLiteral("childrenJson")).toString() ==
                      QStringLiteral("[]"),
              "custom todo upserts single row and bad data falls back []");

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

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
