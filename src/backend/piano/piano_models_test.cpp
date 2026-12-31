// piano_models_test：Piano 三个列表模型的差分/角色语义锁定。
// 覆盖条目模型（追加 / earlier 前置 / 窗口头部裁剪 / 根替换 / 角色内容）、
// 工具调用模型（pending → running+output → done+result、错误结果、槽位差分）、
// 收件箱模型（rowsMoved 重排 / 增删差分 / 角色内容）。纯控制台。
#include <QAbstractListModel>
#include <QCoreApplication>
#include <QModelIndex>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "PianoCatalogModels.h"
#include "PianoDiff.h"
#include "PianoEntryModel.h"
#include "PianoInboxModel.h"
#include "PianoToolCallModel.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

// 信号计数（模型差分保守性的观察面）。
struct SignalCounts {
    int inserts = 0;
    int removes = 0;
    int changed = 0;
    int moved = 0;
    int layout = 0;
    int lastInsertedFirst = -1;
    int lastInsertedLast = -1;
    int lastRemovedFirst = -1;
    int lastRemovedLast = -1;
    int lastMovedFirst = -1;
    int lastMovedLast = -1;
    int lastMovedDest = -1;

    void connect(QAbstractListModel &model) {
        QObject::connect(&model, &QAbstractListModel::rowsInserted, &model,
                         [&](const QModelIndex &, int first, int last) {
                             ++inserts;
                             lastInsertedFirst = first;
                             lastInsertedLast = last;
                         });
        QObject::connect(&model, &QAbstractListModel::rowsRemoved, &model,
                         [&](const QModelIndex &, int first, int last) {
                             ++removes;
                             lastRemovedFirst = first;
                             lastRemovedLast = last;
                         });
        QObject::connect(
            &model, &QAbstractListModel::dataChanged, &model,
            [&](const QModelIndex &, const QModelIndex &, const QList<int> &) { ++changed; });
        QObject::connect(
            &model, &QAbstractListModel::rowsMoved, &model,
            [&](const QModelIndex &, int first, int last, const QModelIndex &, int destination) {
                ++moved;
                lastMovedFirst = first;
                lastMovedLast = last;
                lastMovedDest = destination;
            });
        QObject::connect(&model, &QAbstractListModel::layoutChanged, &model, [&] { ++layout; });
    }

    void reset() { *this = SignalCounts{}; }
};

QVariantMap textBlock(const QString &text) {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                       {QStringLiteral("text"), text}};
}

QVariantMap thinkingBlock(const QString &thinking) {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("thinking")},
                       {QStringLiteral("thinking"), thinking}};
}

QVariantMap toolCallBlock(const QString &callId, const QString &name) {
    return QVariantMap{
        {QStringLiteral("type"), QStringLiteral("toolCall")},
        {QStringLiteral("id"), callId},
        {QStringLiteral("name"), name},
        {QStringLiteral("arguments"), QVariantMap{{QStringLiteral("cmd"), QStringLiteral("ls")}}}};
}

QVariantMap imageBlock() {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("image")},
                       {QStringLiteral("data"), QStringLiteral("base64==")},
                       {QStringLiteral("mimeType"), QStringLiteral("image/png")}};
}

QVariantMap userEntry(double id, const QString &text) {
    return QVariantMap{{QStringLiteral("id"), id},
                       {QStringLiteral("kind"), QStringLiteral("pi.user")},
                       {QStringLiteral("model"),
                        QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                                 {QStringLiteral("content"), text}}}}};
}

QVariantMap assistantEntry(double id, const QVariantList &content) {
    return QVariantMap{
        {QStringLiteral("id"), id},
        {QStringLiteral("kind"), QStringLiteral("pi.assistant")},
        {QStringLiteral("model"),
         QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("assistant")},
                                  {QStringLiteral("content"), content},
                                  {QStringLiteral("stopReason"), QStringLiteral("pending")}}}}};
}

QVariantMap toolResultEntry(double id, const QString &callId, bool isError,
                            const QVariantList &content) {
    return QVariantMap{
        {QStringLiteral("id"), id},
        {QStringLiteral("kind"), QStringLiteral("pi.tool-result")},
        {QStringLiteral("model"),
         QVariantList{
             QVariantMap{{QStringLiteral("role"), QStringLiteral("toolResult")},
                         {QStringLiteral("toolCallId"), callId},
                         {QStringLiteral("toolName"), QStringLiteral("bash")},
                         {QStringLiteral("content"), content},
                         {QStringLiteral("isError"), isError},
                         {QStringLiteral("details"), QVariantMap{{QStringLiteral("exit"), 0}}}}}}};
}

QString roleNameAt(const QAbstractListModel &model, int role) {
    const QHash<int, QByteArray> names = model.roleNames();
    return QString::fromUtf8(names.value(role));
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    Q_UNUSED(app)

    using steer::piano::PianoEntryModel;
    using steer::piano::PianoInboxModel;
    using steer::piano::PianoToolCallModel;
    using steer::piano::PianoToolCallRef;

    // ── PianoDiff：纯函数面 ─────────────────────────────────────
    {
        const auto plan = steer::piano::pianoDiffById({"a", "b", "c"}, {"a", "x", "b", "c"});
        check(plan.removedOld.isEmpty() && plan.insertedNew == QVector<int>{1} &&
                  plan.matched.size() == 3,
              "diff: pure insertion detected");
        check(
            steer::piano::pianoIdToString(9007199254740991.0) == QLatin1String("9007199254740991"),
            "diff: id formatting keeps 2^53-1 precision");
        check(steer::piano::pianoIdToString(42.0) == QLatin1String("42"),
              "diff: id formatting avoids scientific notation");
        const auto replace = steer::piano::pianoDiffById({"a", "b"}, {"c", "d"});
        check(replace.removedOld == QVector<int>{0, 1} && replace.insertedNew == QVector<int>{0, 1},
              "diff: disjoint sequences replace wholesale");
    }

    // ── PianoEntryModel：追加 / 角色内容 ─────────────────────────
    {
        PianoEntryModel model;
        SignalCounts signals_;
        signals_.connect(model);

        QVariantList window;
        window.append(userEntry(1, QStringLiteral("hi")));
        window.append(assistantEntry(2, QVariantList{textBlock(QStringLiteral("hel")),
                                                     thinkingBlock(QStringLiteral("hmm"))}));
        model.sync(window);
        check(model.count() == 2 && signals_.inserts == 1, "entry: initial sync inserts rows");
        check(signals_.lastInsertedFirst == 0 && signals_.lastInsertedLast == 1,
              "entry: initial insert range");

        check(roleNameAt(model, static_cast<int>(PianoEntryModel::Role::EntryIdRole)) ==
                  QLatin1String("entryId"),
              "entry: entryId role name");
        check(roleNameAt(model, static_cast<int>(PianoEntryModel::Role::HasImagesRole)) ==
                  QLatin1String("hasImages"),
              "entry: hasImages role name");
        const int kindRole = static_cast<int>(PianoEntryModel::Role::KindRole);
        check(model.data(model.index(0, 0), kindRole).toString() == QLatin1String("pi.user"),
              "entry: kind role reads durable kind");
        const int textRole = static_cast<int>(PianoEntryModel::Role::TextRole);
        check(model.data(model.index(1, 0), textRole).toString() == QLatin1String("hel"),
              "entry: text role concatenates text blocks");
        const int reasoningRole = static_cast<int>(PianoEntryModel::Role::ReasoningRole);
        check(model.data(model.index(1, 0), reasoningRole).toString() == QLatin1String("hmm"),
              "entry: reasoning role reads thinking blocks");
        const int entryIdRole = static_cast<int>(PianoEntryModel::Role::EntryIdRole);
        check(model.data(model.index(0, 0), entryIdRole).toString() == QLatin1String("1"),
              "entry: id role formats without loss");

        // 流式推进：assistant 行内容经 a-op 转录后由控制器重同步——同 id 行
        // dataChanged，其余行不动（委托稳定）。
        QVariantMap streaming = window.at(1).toMap();
        streaming.insert(
            QStringLiteral("model"),
            QVariantList{QVariantMap{
                {QStringLiteral("role"), QStringLiteral("assistant")},
                {QStringLiteral("content"), QVariantList{textBlock(QStringLiteral("hello"))}},
                {QStringLiteral("stopReason"), QStringLiteral("pending")}}});
        window.replace(1, streaming);
        signals_.reset();
        model.sync(window);
        check(model.count() == 2 && signals_.inserts == 0 && signals_.removes == 0 &&
                  signals_.changed == 1,
              "entry: same-id update is dataChanged only");
        check(model.data(model.index(1, 0), textRole).toString() == QLatin1String("hello"),
              "entry: streamed text visible after sync");

        // 追加：仅尾部插入。
        window.append(
            toolResultEntry(3, QStringLiteral("call-1"), false,
                            QVariantList{textBlock(QStringLiteral("out")), imageBlock()}));
        signals_.reset();
        model.sync(window);
        check(signals_.inserts == 1 && signals_.lastInsertedFirst == 2 && signals_.changed == 0,
              "entry: append inserts one row at the tail");
        const int hasImagesRole = static_cast<int>(PianoEntryModel::Role::HasImagesRole);
        check(model.data(model.index(2, 0), hasImagesRole).toBool(),
              "entry: hasImages reads toolResult image blocks");
        const int toolCallIdRole = static_cast<int>(PianoEntryModel::Role::ToolCallIdRole);
        check(model.data(model.index(2, 0), toolCallIdRole).toString() == QLatin1String("call-1"),
              "entry: toolCallId role reads toolResult");
        const int isErrorRole = static_cast<int>(PianoEntryModel::Role::IsErrorRole);
        check(!model.data(model.index(2, 0), isErrorRole).toBool(), "entry: isError role reads");

        // 带 toolCall 的 assistant 行：toolCalls 角色。
        window.append(assistantEntry(
            4, QVariantList{toolCallBlock(QStringLiteral("call-1"), QStringLiteral("bash"))}));
        model.sync(window);
        const int toolCallsRole = static_cast<int>(PianoEntryModel::Role::ToolCallsRole);
        const QVariantList calls = model.data(model.index(3, 0), toolCallsRole).toList();
        check(calls.size() == 1 &&
                  calls.first().toMap().value(QStringLiteral("callId")).toString() ==
                      QLatin1String("call-1") &&
                  calls.first()
                      .toMap()
                      .value(QStringLiteral("arguments"))
                      .toMap()
                      .contains(QStringLiteral("cmd")),
              "entry: toolCalls role shape");
        const int stopReasonRole = static_cast<int>(PianoEntryModel::Role::StopReasonRole);
        check(model.data(model.index(3, 0), stopReasonRole).toString() == QLatin1String("pending"),
              "entry: stopReason role reads assistant");
    }

    // ── PianoEntryModel：earlier 前置 / 窗口头部裁剪 / 根替换 ────
    {
        PianoEntryModel model;
        SignalCounts signals_;
        signals_.connect(model);

        QVariantList window;
        window.append(userEntry(10, QStringLiteral("w10")));
        window.append(userEntry(11, QStringLiteral("w11")));
        model.sync(window);

        // 翻页：earlier 页（9, 8）前置——只有前插，旧行不动。
        signals_.reset();
        QVariantList earlier;
        earlier.append(userEntry(9, QStringLiteral("e9")));
        earlier.append(userEntry(8, QStringLiteral("e8")));
        model.setEarlier(earlier);
        check(model.count() == 4 && signals_.inserts == 1 && signals_.lastInsertedFirst == 0 &&
                  signals_.lastInsertedLast == 1,
              "entry: earlier page prepends");
        check(model.data(model.index(0, 0), static_cast<int>(PianoEntryModel::Role::EntryIdRole))
                      .toString() == QLatin1String("9"),
              "entry: earlier row visible first");

        // 窗口推进：头部剔除 10、尾部追加 12——earlier 行不动，10 删除、12 插入。
        signals_.reset();
        window.removeFirst();
        window.append(userEntry(12, QStringLiteral("w12")));
        model.sync(window);
        check(signals_.removes == 1 && signals_.lastRemovedFirst == 2 && signals_.inserts == 1 &&
                  signals_.lastInsertedLast == 3,
              "entry: window advance removes inside and appends at tail");
        check(model.count() == 4, "entry: count stable across window advance");
        const int entryIdRole = static_cast<int>(PianoEntryModel::Role::EntryIdRole);
        check(model.data(model.index(2, 0), entryIdRole).toString() == QLatin1String("11"),
              "entry: 11 stays after splice");
        check(model.data(model.index(3, 0), entryIdRole).toString() == QLatin1String("12"),
              "entry: 12 appended last");

        // 根替换：全新窗口（id 全换）→ 窗口段整体替换，earlier 页保留。
        signals_.reset();
        QVariantList freshWindow;
        freshWindow.append(userEntry(90, QStringLiteral("r90")));
        model.sync(freshWindow);
        check(signals_.removes == 1 && signals_.inserts == 1 && model.count() == 3,
              "entry: root replacement keeps earlier, replaces window");
        check(model.data(model.index(2, 0), entryIdRole).toString() == QLatin1String("90"),
              "entry: fresh window visible");
    }

    // ── PianoToolCallModel：pending → running → done / error ────
    {
        PianoToolCallModel model;
        SignalCounts signals_;
        signals_.connect(model);

        const QVariantList entries{
            userEntry(1, QStringLiteral("do it")),
            assistantEntry(
                2, QVariantList{toolCallBlock(QStringLiteral("call-1"), QStringLiteral("bash"))}),
            assistantEntry(
                3, QVariantList{toolCallBlock(QStringLiteral("call-2"), QStringLiteral("read"))})};

        // 第一拍：无 live 槽 → 两行 pending。
        model.rebuild(entries, QVariantMap{});
        check(model.count() == 2, "tool: one row per toolCall block");
        const int statusRole = static_cast<int>(PianoToolCallModel::Role::StatusRole);
        check(model.data(model.index(0, 0), statusRole).toString() == QLatin1String("pending") &&
                  model.data(model.index(1, 0), statusRole).toString() == QLatin1String("pending"),
              "tool: no slot, no result → pending");

        // 第二拍：call-1 running + 保留输出；call-2 不动。
        QVariantMap live;
        live.insert(
            QStringLiteral("tools"),
            QVariantList{QVariantMap{{QStringLiteral("callId"), QStringLiteral("call-1")},
                                     {QStringLiteral("name"), QStringLiteral("bash")},
                                     {QStringLiteral("status"), QStringLiteral("running")},
                                     {QStringLiteral("output"), QStringLiteral("half...")}}});
        signals_.reset();
        model.rebuild(entries, live);
        check(model.count() == 2 && signals_.inserts == 0 && signals_.removes == 0 &&
                  signals_.changed == 1,
              "tool: slot transition is dataChanged on one row");
        check(model.data(model.index(0, 0), statusRole).toString() == QLatin1String("running"),
              "tool: slot status surfaces");
        const int outputRole = static_cast<int>(PianoToolCallModel::Role::OutputRole);
        check(model.data(model.index(0, 0), outputRole).toString() == QLatin1String("half..."),
              "tool: retained output surfaces");
        check(model.data(model.index(1, 0), statusRole).toString() == QLatin1String("pending"),
              "tool: untouched row stays pending");

        // 第三拍：结果落地（isError=false）→ done；call-2 仍无槽位。
        QVariantList withResult = entries;
        withResult.append(toolResultEntry(4, QStringLiteral("call-1"), false,
                                          QVariantList{textBlock(QStringLiteral("done out"))}));
        signals_.reset();
        model.rebuild(withResult, live);
        check(model.count() == 2, "tool: result does not add a row");
        const int hasResultRole = static_cast<int>(PianoToolCallModel::Role::HasResultRole);
        check(model.data(model.index(0, 0), hasResultRole).toBool(), "tool: hasResult set");
        check(model.data(model.index(0, 0), statusRole).toString() == QLatin1String("done"),
              "tool: result makes status done");
        const int resultTextRole = static_cast<int>(PianoToolCallModel::Role::ResultTextRole);
        check(model.data(model.index(0, 0), resultTextRole).toString() == QLatin1String("done out"),
              "tool: result text surfaces");
        const int resultEntryIdRole = static_cast<int>(PianoToolCallModel::Role::ResultEntryIdRole);
        check(model.data(model.index(0, 0), resultEntryIdRole).toString() == QLatin1String("4"),
              "tool: resultEntryId surfaces");
        const int detailsRole = static_cast<int>(PianoToolCallModel::Role::DetailsRole);
        check(model.data(model.index(0, 0), detailsRole)
                      .toMap()
                      .value(QStringLiteral("exit"))
                      .toInt() == 0,
              "tool: result details surfaces");
        const int entryIdRole = static_cast<int>(PianoToolCallModel::Role::EntryIdRole);
        check(model.data(model.index(0, 0), entryIdRole).toString() == QLatin1String("2"),
              "tool: entryId points at the calling assistant");

        // 第四拍：call-2 错误结果（含图）→ done + isError。
        withResult.append(
            toolResultEntry(5, QStringLiteral("call-2"), true, QVariantList{imageBlock()}));
        model.rebuild(withResult, live);
        const int isErrorRole = static_cast<int>(PianoToolCallModel::Role::IsErrorRole);
        check(model.data(model.index(1, 0), isErrorRole).toBool(), "tool: error result flags");
        const int imagesRole = static_cast<int>(PianoToolCallModel::Role::ResultImagesRole);
        const QVariantList images = model.data(model.index(1, 0), imagesRole).toList();
        check(images.size() == 1 &&
                  images.first().toMap().value(QStringLiteral("mimeType")).toString() ==
                      QLatin1String("image/png"),
              "tool: result images pass through");
        const int nameRole = static_cast<int>(PianoToolCallModel::Role::NameRole);
        const int argumentsRole = static_cast<int>(PianoToolCallModel::Role::ArgumentsRole);
        check(model.data(model.index(1, 0), nameRole).toString() == QLatin1String("read") &&
                  model.data(model.index(1, 0), argumentsRole)
                      .toMap()
                      .contains(QStringLiteral("cmd")),
              "tool: name/arguments roles surface");

        // 孤立结果不造行。
        QVariantList orphan = withResult;
        orphan.append(toolResultEntry(6, QStringLiteral("ghost"), false,
                                      QVariantList{textBlock(QStringLiteral("x"))}));
        model.rebuild(orphan, live);
        check(model.count() == 2, "tool: orphan result adds no row");

        // 流式半成品（live.generation.message）里的 toolCall 块造行，entryId 空；
        // 槽位按 callId 增强（status running）。
        QVariantMap streaming;
        streaming.insert(
            QStringLiteral("generation"),
            QVariantMap{{QStringLiteral("message"),
                         QVariantMap{{QStringLiteral("role"), QStringLiteral("assistant")},
                                     {QStringLiteral("content"),
                                      QVariantList{toolCallBlock(QStringLiteral("call-3"),
                                                                 QStringLiteral("write"))}}}}});
        streaming.insert(
            QStringLiteral("tools"),
            QVariantList{QVariantMap{{QStringLiteral("callId"), QStringLiteral("call-3")},
                                     {QStringLiteral("status"), QStringLiteral("running")}}});
        signals_.reset();
        model.rebuild(withResult, streaming);
        check(model.count() == 3 && signals_.inserts == 1,
              "tool: streaming toolCall block makes a live row");
        check(
            model.data(model.index(2, 0), nameRole).toString() == QLatin1String("write") &&
                model.data(model.index(2, 0), statusRole).toString() == QLatin1String("running") &&
                model.data(model.index(2, 0), entryIdRole).toString().isEmpty(),
            "tool: live row carries slot status and empty entryId");
        // 提交：assistant 条目落地、live 清空——同 callId 原位匹配，不增删
        QVariantList committed = withResult;
        committed.append(assistantEntry(
            7, QVariantList{toolCallBlock(QStringLiteral("call-3"), QStringLiteral("write"))}));
        signals_.reset();
        model.rebuild(committed, QVariantMap{});
        check(model.count() == 3 && signals_.inserts == 0 && signals_.removes == 0,
              "tool: committed toolCall matches the live row in place");
        check(model.data(model.index(2, 0), entryIdRole).toString() == QLatin1String("7"),
              "tool: entryId now points at the committed assistant");

        // PianoToolCallRef：按 callId 指行，随模型变化重读并按字段通知。
        PianoToolCallRef ref;
        ref.setModel(&model);
        ref.setCallId(QStringLiteral("call-3"));
        check(ref.found() && ref.name() == QLatin1String("write") &&
                  ref.status() == QLatin1String("pending"),
              "ref: resolves the row by callId");
        int statusChanges = 0;
        const QMetaObject::Connection refConnection = QObject::connect(
            &ref, &PianoToolCallRef::statusChanged, [&statusChanges]() { statusChanges++; });
        committed.append(toolResultEntry(8, QStringLiteral("call-3"), false,
                                         QVariantList{textBlock(QStringLiteral("ok"))}));
        model.rebuild(committed, QVariantMap{});
        check(ref.hasResult() && ref.status() == QLatin1String("done") &&
                  ref.resultText() == QLatin1String("ok") && statusChanges == 1,
              "ref: result landing re-reads and notifies status once");
        QObject::disconnect(refConnection);
        ref.setCallId(QStringLiteral("ghost"));
        check(!ref.found() && ref.name().isEmpty(), "ref: unknown callId → not found");
    }

    // ── PianoToolCallModel：输出截断留下的 argumentsError 不算运行中 ──
    {
        PianoToolCallModel model;
        QVariantMap malformed = toolCallBlock(QStringLiteral("call-bad"), QStringLiteral("write"));
        malformed.insert(QStringLiteral("arguments"), QVariantMap{});
        malformed.insert(QStringLiteral("argumentsError"),
                         QStringLiteral("JSON Parse error: Unterminated string"));
        const QVariantList entries{assistantEntry(10, QVariantList{malformed})};
        model.rebuild(entries, QVariantMap{});
        const int statusRole = static_cast<int>(PianoToolCallModel::Role::StatusRole);
        const int isErrorRole = static_cast<int>(PianoToolCallModel::Role::IsErrorRole);
        const int hasResultRole = static_cast<int>(PianoToolCallModel::Role::HasResultRole);
        const int errorRole = static_cast<int>(PianoToolCallModel::Role::ArgumentsErrorRole);
        check(model.count() == 1, "tool: malformed toolCall still makes one row");
        check(model.data(model.index(0, 0), statusRole).toString() == QLatin1String("invalid"),
              "tool: argumentsError marks terminal invalid");
        check(model.data(model.index(0, 0), isErrorRole).toBool() &&
                  !model.data(model.index(0, 0), hasResultRole).toBool(),
              "tool: argumentsError flags error without fabricating a result");
        check(model.data(model.index(0, 0), errorRole).toString() ==
                  QLatin1String("JSON Parse error: Unterminated string"),
              "tool: argumentsError surfaces");
        check(roleNameAt(model, errorRole) == QLatin1String("argumentsError"),
              "tool: argumentsError role name");

        PianoToolCallRef ref;
        ref.setModel(&model);
        ref.setCallId(QStringLiteral("call-bad"));
        check(ref.status() == QLatin1String("invalid") && ref.isError() &&
                  ref.argumentsError() == QLatin1String("JSON Parse error: Unterminated string"),
              "ref: argumentsError fields surface");
        // 若后续确有结果落地，结果仍覆盖 invalid（不把真实结果挡掉）。
        QVariantList settled = entries;
        settled.append(toolResultEntry(11, QStringLiteral("call-bad"), true,
                                       QVariantList{textBlock(QStringLiteral("invalid args"))}));
        model.rebuild(settled, QVariantMap{});
        check(ref.hasResult() && ref.status() == QLatin1String("done") && ref.isError(),
              "ref: real result overrides invalid state");
    }

    // ── PianoInboxModel：图片块 → sendNow 重发用的 wire images ──
    {
        PianoInboxModel model;
        const QVariantList content{
            QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                        {QStringLiteral("text"), QStringLiteral("看图")}},
            QVariantMap{{QStringLiteral("type"), QStringLiteral("image")},
                        {QStringLiteral("data"), QStringLiteral("aGVsbG8=")},
                        {QStringLiteral("mimeType"), QStringLiteral("image/png")}}};
        model.sync(QVariantList{QVariantMap{{QStringLiteral("id"), 1.0},
                                            {QStringLiteral("mode"), QStringLiteral("followUp")},
                                            {QStringLiteral("content"), content}}});
        const QVariantList images = model.imagesOf(QStringLiteral("1"));
        check(model.hasImagesOf(QStringLiteral("1")) && images.size() == 1 &&
                  images.at(0).toMap().value(QStringLiteral("dataBase64")).toString() ==
                      QStringLiteral("aGVsbG8=") &&
                  images.at(0).toMap().value(QStringLiteral("mimeType")).toString() ==
                      QStringLiteral("image/png"),
              "inbox: imagesOf projects image blocks to wire ImageInput");
        check(model.imagesOf(QStringLiteral("ghost")).isEmpty(),
              "inbox: imagesOf unknown id empty");
    }

    // ── PianoInboxModel：rowsMoved / 增删差分 ────────────────────
    {
        PianoInboxModel model;
        SignalCounts signals_;
        signals_.connect(model);

        const auto item = [](double id, const QString &text) {
            return QVariantMap{{QStringLiteral("id"), id},
                               {QStringLiteral("mode"), QStringLiteral("followUp")},
                               {QStringLiteral("content"), text}};
        };
        QVariantList items;
        items.append(item(1, QStringLiteral("first")));
        items.append(item(2, QStringLiteral("second")));
        items.append(item(3, QStringLiteral("third")));
        model.sync(items);
        check(model.count() == 3, "inbox: initial sync");
        check(model.submissionIds() == QStringList{"1", "2", "3"} &&
                  model.textOf(QStringLiteral("2")) == QLatin1String("second") &&
                  model.textOf(QStringLiteral("ghost")).isEmpty(),
              "inbox: submissionIds / textOf by id");
        check(model.modeOf(QStringLiteral("1")) == QLatin1String("followUp") &&
                  !model.hasImagesOf(QStringLiteral("1")),
              "inbox: modeOf / hasImagesOf by id");
        const int textRole = static_cast<int>(PianoInboxModel::Role::TextRole);
        check(model.data(model.index(0, 0), textRole).toString() == QLatin1String("first"),
              "inbox: string content surfaces as text");

        // 同序内容/模式变更：dataChanged 驱动绑定行刷新（不能只发 layoutChanged）。
        signals_.reset();
        QVariantList modeChanged;
        modeChanged.append(QVariantMap{{QStringLiteral("id"), 1.0},
                                       {QStringLiteral("mode"), QStringLiteral("steer")},
                                       {QStringLiteral("content"), QStringLiteral("first")}});
        modeChanged.append(item(2, QStringLiteral("second")));
        modeChanged.append(item(3, QStringLiteral("third")));
        model.sync(modeChanged);
        check(signals_.changed == 1 && signals_.layout == 0 &&
                  model.modeOf(QStringLiteral("1")) == QLatin1String("steer"),
              "inbox: same-order mode update emits dataChanged");
        signals_.reset();
        model.sync(items);
        check(
            signals_.changed == 1 && model.modeOf(QStringLiteral("1")) == QLatin1String("followUp"),
            "inbox: mode reset restores dataChanged");

        // 重排（move 第三项到最前）：rowsMoved。
        signals_.reset();
        QVariantList reordered;
        reordered.append(item(3, QStringLiteral("third")));
        reordered.append(item(1, QStringLiteral("first")));
        reordered.append(item(2, QStringLiteral("second")));
        model.sync(reordered);
        check(signals_.moved == 1 && signals_.layout == 0 && signals_.inserts == 0 &&
                  signals_.removes == 0,
              "inbox: reorder emits rowsMoved");
        check(signals_.lastMovedFirst == 2 && signals_.lastMovedLast == 2 &&
                  signals_.lastMovedDest == 0,
              "inbox: move range and destination");
        check(model.data(model.index(0, 0), textRole).toString() == QLatin1String("third"),
              "inbox: moved row content correct");

        // 下移（[third,first,second] 把首项挪到末尾）：beginMoveRows 的
        // destinationChild 是原序列坐标（下移须加块长），Qt 按它改挂持久索引——
        // 少一位时旧 row 0 的持久索引会错挂到被越过的行上
        {
            const QPersistentModelIndex moved = model.index(0, 0);
            signals_.reset();
            QVariantList down;
            down.append(item(1, QStringLiteral("first")));
            down.append(item(2, QStringLiteral("second")));
            down.append(item(3, QStringLiteral("third")));
            model.sync(down);
            check(signals_.moved == 1 && signals_.layout == 0 && signals_.inserts == 0 &&
                      signals_.removes == 0,
                  "inbox: single-row move down emits rowsMoved");
            check(signals_.lastMovedFirst == 0 && signals_.lastMovedLast == 0 &&
                      signals_.lastMovedDest == 3,
                  "inbox: downward move destination is in original coordinates");
            check(moved.isValid() && moved.row() == 2 &&
                      model.data(moved, textRole).toString() == QLatin1String("third"),
                  "inbox: persistent index follows the moved row on a downward move");
            check(model.submissionIds() == QStringList{"1", "2", "3"},
                  "inbox: downward move order");
        }

        // 多行下移（[1,2,3,4] 把 [1,2] 挪到末尾 → [3,4,1,2]）：同样走 rowsMoved，
        // 不再退化为 layoutChanged
        {
            QVariantList four;
            four.append(item(1, QStringLiteral("first")));
            four.append(item(2, QStringLiteral("second")));
            four.append(item(3, QStringLiteral("third")));
            four.append(item(4, QStringLiteral("fourth")));
            model.sync(four);
            check(model.count() == 4, "inbox: fourth row inserted");
            const QPersistentModelIndex movedHead = model.index(0, 0);
            signals_.reset();
            QVariantList blockDown;
            blockDown.append(item(3, QStringLiteral("third")));
            blockDown.append(item(4, QStringLiteral("fourth")));
            blockDown.append(item(1, QStringLiteral("first")));
            blockDown.append(item(2, QStringLiteral("second")));
            model.sync(blockDown);
            check(signals_.moved == 1 && signals_.layout == 0,
                  "inbox: multi-row move down emits rowsMoved");
            check(signals_.lastMovedFirst == 0 && signals_.lastMovedLast == 1 &&
                      signals_.lastMovedDest == 4,
                  "inbox: multi-row downward move range and destination");
            check(movedHead.isValid() && movedHead.row() == 2 &&
                      model.data(movedHead, textRole).toString() == QLatin1String("first") &&
                      model.submissionIds() == QStringList{"3", "4", "1", "2"},
                  "inbox: multi-row downward move order and persistent index");
        }

        // mode / hasImages 角色。
        QVariantList rich;
        rich.append(QVariantMap{{QStringLiteral("id"), 7.0},
                                {QStringLiteral("mode"), QStringLiteral("steer")},
                                {QStringLiteral("content"),
                                 QVariantList{textBlock(QStringLiteral("pic")), imageBlock()}}});
        model.sync(rich);
        check(model.count() == 1, "inbox: full replace when multiset changes");
        const int modeRole = static_cast<int>(PianoInboxModel::Role::ModeRole);
        const int hasImagesRole = static_cast<int>(PianoInboxModel::Role::HasImagesRole);
        const int submissionIdRole = static_cast<int>(PianoInboxModel::Role::SubmissionIdRole);
        check(model.data(model.index(0, 0), modeRole).toString() == QLatin1String("steer") &&
                  model.data(model.index(0, 0), hasImagesRole).toBool() &&
                  model.data(model.index(0, 0), submissionIdRole).toString() == QLatin1String("7"),
              "inbox: mode/hasImages/submissionId roles");

        // 增删：追加 + 删除走 rowsInserted/rowsRemoved。
        signals_.reset();
        QVariantList grown = rich;
        grown.append(item(8, QStringLiteral("more")));
        grown.removeFirst();
        model.sync(grown);
        check(signals_.moved == 0 && signals_.inserts == 1 && signals_.removes == 1,
              "inbox: add/remove path avoids move signals");
        check(model.count() == 1 &&
                  model.data(model.index(0, 0), submissionIdRole).toString() == QLatin1String("8"),
              "inbox: final row correct");

        // write 条目（上下文写入）：entry.kind 进 EntryKindRole；pi.reset 的
        // handoff（entry.model 的 user 消息）作 SummaryRole / summaryOf；
        // steer/followUp 条目两角色恒空。
        const int entryKindRole = static_cast<int>(PianoInboxModel::Role::EntryKindRole);
        const int summaryRole = static_cast<int>(PianoInboxModel::Role::SummaryRole);
        QVariantList writes;
        writes.append(QVariantMap{
            {QStringLiteral("id"), 9.0},
            {QStringLiteral("mode"), QStringLiteral("write")},
            {QStringLiteral("entry"),
             QVariantMap{{QStringLiteral("kind"), QStringLiteral("pi.reset")},
                         {QStringLiteral("head"), QStringLiteral("self")},
                         {QStringLiteral("model"),
                          QVariantList{QVariantMap{
                              {QStringLiteral("role"), QStringLiteral("user")},
                              {QStringLiteral("content"), QStringLiteral("收尾便签")}}}}}}});
        writes.append(
            QVariantMap{{QStringLiteral("id"), 10.0},
                        {QStringLiteral("mode"), QStringLiteral("write")},
                        {QStringLiteral("entry"),
                         QVariantMap{{QStringLiteral("kind"), QStringLiteral("pi.compaction")}}}});
        writes.append(item(11, QStringLiteral("normal input")));
        model.sync(writes);
        check(model.count() == 3, "inbox: write rows synced");
        check(
            model.data(model.index(0, 0), entryKindRole).toString() == QLatin1String("pi.reset") &&
                model.data(model.index(0, 0), summaryRole).toString() == QStringLiteral("收尾便签"),
            "inbox: pi.reset write row carries entryKind + handoff summary");
        check(model.data(model.index(1, 0), entryKindRole).toString() ==
                      QLatin1String("pi.compaction") &&
                  model.data(model.index(1, 0), summaryRole).toString().isEmpty(),
              "inbox: pi.compaction write row has kind but empty summary");
        check(model.data(model.index(2, 0), entryKindRole).toString().isEmpty() &&
                  model.data(model.index(2, 0), summaryRole).toString().isEmpty(),
              "inbox: non-write row leaves both roles empty");
        check(model.entryKindOf(QStringLiteral("9")) == QLatin1String("pi.reset") &&
                  model.summaryOf(QStringLiteral("9")) == QStringLiteral("收尾便签"),
              "inbox: entryKindOf / summaryOf by id");
        check(model.entryKindOf(QStringLiteral("11")).isEmpty() &&
                  model.summaryOf(QStringLiteral("ghost")).isEmpty(),
              "inbox: invokables fall back to empty");
    }

    // ── PianoModelModel：type 过滤（四期 models.list 带 type）────────────
    {
        using steer::piano::PianoModelModel;
        PianoModelModel model;
        const auto providerWith = [](const QVariantList &models) {
            return QVariantMap{{QStringLiteral("id"), QStringLiteral("faux")},
                               {QStringLiteral("name"), QStringLiteral("Faux")},
                               {QStringLiteral("auth"), QVariantList{QStringLiteral("api_key")}},
                               {QStringLiteral("credential"),
                                QVariantMap{{QStringLiteral("type"), QStringLiteral("api_key")}}},
                               {QStringLiteral("models"), models}};
        };
        const auto modelRow = [](const QString &id, const QString &name, const QVariant &type) {
            QVariantMap row{{QStringLiteral("id"), id},
                            {QStringLiteral("name"), name},
                            {QStringLiteral("contextWindow"), 128000.0},
                            {QStringLiteral("maxTokens"), 8192.0},
                            {QStringLiteral("reasoning"), true}};
            if (type.isValid()) row.insert(QStringLiteral("type"), type);
            return row;
        };
        model.resetFromProviders(QVariantList{providerWith(QVariantList{
            modelRow(QStringLiteral("faux-1"), QStringLiteral("Faux One"), QVariant()),
            modelRow(QStringLiteral("faux-chat"), QStringLiteral("Chat"), QStringLiteral("chat")),
            modelRow(QStringLiteral("faux-classifier"), QStringLiteral("Classifier"),
                     QStringLiteral("classifier")),
            modelRow(QStringLiteral("faux-image"), QStringLiteral("Image"),
                     QStringLiteral("image")),
        })});
        const int modelIdRole = static_cast<int>(PianoModelModel::Role::ModelIdRole);
        check(model.count() == 2, "models: non-chat types filtered out");
        check(
            model.data(model.index(0, 0), modelIdRole).toString() == QLatin1String("faux-1") &&
                model.data(model.index(1, 0), modelIdRole).toString() == QLatin1String("faux-chat"),
            "models: missing type treated as chat, explicit chat kept");
        check(model.data(model.index(0, 0),
                         static_cast<int>(PianoModelModel::Role::CredentialTypeRole))
                      .toString() == QLatin1String("api_key"),
              "models: provider-level fields still projected");
    }

    // ── pianoExportSlug：/export 缺省文件名的标题 slug（四期）──────────────
    {
        using steer::piano::pianoExportSlug;
        check(
            pianoExportSlug(QStringLiteral("Fix: parser bug!")) == QStringLiteral("Fix-parser-bug"),
            "slug: 标点归一为 -，首尾去 -");
        check(
            pianoExportSlug(QStringLiteral("修复 解析器 bug")) == QStringLiteral("修复-解析器-bug"),
            "slug: CJK 保留，空白归一");
        check(pianoExportSlug(QStringLiteral("   ")) == QStringLiteral("无标题"),
              "slug: 全空回落无标题");
        check(pianoExportSlug(QStringLiteral("---a---")).size() == 1 &&
                  pianoExportSlug(QStringLiteral("---a---")) == QStringLiteral("a"),
              "slug: 首尾分隔符去除");
        const QString longTitle(60, QLatin1Char('x'));
        check(pianoExportSlug(longTitle).size() == 40, "slug: 40 字截断");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
