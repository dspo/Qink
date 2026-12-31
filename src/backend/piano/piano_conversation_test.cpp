// piano_conversation_test：PianoConversation 频道控制器语义锁定（契约 §5–§6）。
// 假传输记录出站帧，入站应答/事件直接 handleFrame（进程内、无事件循环依赖）。
// 覆盖：attach 两种形态（按 conversationId / 按 key+cwd，NotFound 错误面）、
// 五份真实录制（piano-harness/mock）回放的派生状态（busy/streaming/usage/
// 工具槽/收箱重排与改模式/运行失败）、全部命令的出站 JSON 形状（含
// interruptAndSend 的 abort→submit 顺序、queueMove 编辑形状、entries 翻页
// 查询）、ok:false → commandFailed、settled 事件转发、根替换重置翻页位。
// 录制素材经 __FILE__ 相对定位（可给 PIANO_MOCK_DIR 覆盖）。纯控制台。
#include <QCoreApplication>
#include <QFile>
#include <QFileInfo>
#include <QTemporaryFile>
#include <QUrl>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "PianoAskResult.h"
#include "PianoConversation.h"
#include "PianoWire.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

// 录制素材目录：源码相对定位，环境变量可覆盖。
QString mockPath(const QString &name) {
    const QString overrideDir = qEnvironmentVariable("PIANO_MOCK_DIR");
    if (!overrideDir.isEmpty()) return overrideDir + QLatin1Char('/') + name;
    return QFileInfo(QStringLiteral(__FILE__)).absolutePath() +
           QStringLiteral("/../../../piano-harness/mock/") + name;
}

// 出站帧记录器；应答由测试构造后直接 handleFrame。
struct FrameSink : public steer::piano::PianoChannelTransport {
    QVariantList frames;
    void sendChannelRequest(const QByteArray &payload) override {
        const auto parsed = steer::piano::parseJsonPayload(payload);
        frames.append(parsed.has_value() ? *parsed : QVariant());
    }
};

QVariantMap lastFrame(const FrameSink &sink) { return sink.frames.last().toMap(); }

// 应答构造：op + id 原样带回（契约 §3）。
void deliverOk(steer::piano::PianoConversation &conversation, const QVariantMap &request,
               const QVariantMap &result) {
    QVariantMap reply;
    reply.insert(QStringLiteral("op"), request.value(QStringLiteral("op")));
    reply.insert(QStringLiteral("id"), request.value(QStringLiteral("id")));
    reply.insert(QStringLiteral("ok"), true);
    for (auto it = result.begin(); it != result.end(); ++it) reply.insert(it.key(), it.value());
    conversation.handleFrame(reply);
}

void deliverError(steer::piano::PianoConversation &conversation, const QVariantMap &request,
                  const QString &name, const QString &message) {
    conversation.handleFrame(QVariantMap{
        {QStringLiteral("op"), request.value(QStringLiteral("op"))},
        {QStringLiteral("id"), request.value(QStringLiteral("id"))},
        {QStringLiteral("ok"), false},
        {QStringLiteral("error"),
         QVariantMap{{QStringLiteral("name"), name}, {QStringLiteral("message"), message}}}});
}

struct SettledSpy {
    int count = 0;
    QString submissionId;
    QString status;
    QString reason;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::settled, &conversation,
                         [this](const QString &id, const QString &st, const QString &rs) {
                             ++count;
                             submissionId = id;
                             status = st;
                             reason = rs;
                         });
    }
};

struct FailedSpy {
    int count = 0;
    QString op;
    QString errorName;
    QString message;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::commandFailed,
                         &conversation,
                         [this](const QString &o, const QString &n, const QString &m) {
                             ++count;
                             op = o;
                             errorName = n;
                             message = m;
                         });
    }
};

struct QuitSpy {
    int count = 0;
    bool ok = false;
    QString errorName;
    QString message;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::quitFinished,
                         &conversation,
                         [this](bool success, const QString &name, const QString &text) {
                             ++count;
                             ok = success;
                             errorName = name;
                             message = text;
                         });
    }
};

struct FinishedSpy {
    int count = 0;
    QString lastOp;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::commandFinished,
                         &conversation, [this](const QString &op) {
                             ++count;
                             lastOp = op;
                         });
    }
};

QVariantMap userEntry(double id, const QString &text) {
    return QVariantMap{{QStringLiteral("id"), id},
                       {QStringLiteral("kind"), QStringLiteral("pi.user")},
                       {QStringLiteral("model"),
                        QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                                 {QStringLiteral("content"), text}}}}};
}

QVariantMap textBlock(const QString &text) {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                       {QStringLiteral("text"), text}};
}

QVariantMap toolCallBlock(const QString &callId, const QString &name,
                          const QVariantMap &arguments) {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("toolCall")},
                       {QStringLiteral("id"), callId},
                       {QStringLiteral("name"), name},
                       {QStringLiteral("arguments"), arguments}};
}

QVariantMap assistantEntry(double id, const QVariantList &content) {
    return QVariantMap{
        {QStringLiteral("id"), id},
        {QStringLiteral("kind"), QStringLiteral("pi.assistant")},
        {QStringLiteral("model"),
         QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("assistant")},
                                  {QStringLiteral("content"), content},
                                  {QStringLiteral("stopReason"), QStringLiteral("stop")}}}}};
}

QVariantMap assistantEntryWithUsage(double id, const QVariantMap &usage,
                                    const QString &stopReason = QStringLiteral("stop")) {
    return QVariantMap{
        {QStringLiteral("id"), id},
        {QStringLiteral("kind"), QStringLiteral("pi.assistant")},
        {QStringLiteral("model"),
         QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("assistant")},
                                  {QStringLiteral("content"), QVariantList{textBlock("回答")}},
                                  {QStringLiteral("stopReason"), stopReason},
                                  {QStringLiteral("usage"), usage}}}}};
}

QVariantMap toolResultEntry(double id, const QString &callId, const QString &toolName,
                            const QString &text) {
    return QVariantMap{
        {QStringLiteral("id"), id},
        {QStringLiteral("kind"), QStringLiteral("pi.tool-result")},
        {QStringLiteral("model"),
         QVariantList{
             QVariantMap{{QStringLiteral("role"), QStringLiteral("toolResult")},
                         {QStringLiteral("toolCallId"), callId},
                         {QStringLiteral("toolName"), toolName},
                         {QStringLiteral("isError"), false},
                         {QStringLiteral("content"),
                          QVariantList{QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                                                   {QStringLiteral("text"), text}}}}}}}};
}

// pi.reset（reset 条目）：handoff 以 user 消息随 model 携带（durable 写入形状）。
QVariantMap resetEntry(double id, const QString &handoff) {
    return QVariantMap{{QStringLiteral("id"), id},
                       {QStringLiteral("kind"), QStringLiteral("pi.reset")},
                       {QStringLiteral("model"),
                        QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                                 {QStringLiteral("content"), handoff}}}}};
}

// 三轮小会话夹具：user / assistant(+工具调用+结果) / user / assistant / reset / user。
QVariantList exportFixtureEntries() {
    return {
        userEntry(10, QStringLiteral("第一轮问题")),
        assistantEntry(
            11, {textBlock(QStringLiteral("回答一")),
                 toolCallBlock(QStringLiteral("c1"), QStringLiteral("read"),
                               QVariantMap{{QStringLiteral("path"), QStringLiteral("a.txt")}})}),
        toolResultEntry(12, QStringLiteral("c1"), QStringLiteral("read"),
                        QStringLiteral("文件内容")),
        userEntry(13, QStringLiteral("第二轮问题")),
        assistantEntry(14, {textBlock(QStringLiteral("回答二"))}),
        resetEntry(15, QStringLiteral("交接便签")),
        userEntry(16, QStringLiteral("第三轮问题"))};
}

// 附着 + 灌入夹具视图（pi.agent 提供 cwd/model 元数据），返回 attach 请求帧。
QVariantMap attachFixture(steer::piano::PianoConversation &conversation, FrameSink &sink,
                          const QString &title) {
    conversation.setConversationId(QStringLiteral("2"));
    conversation.attach();
    const QVariantMap frame = lastFrame(sink);
    // pi.agent 视图文档：cwd + 模型路由（exportMarkdown 的元数据行取这里）。
    const QVariantMap model{{QStringLiteral("provider"), QStringLiteral("faux")},
                            {QStringLiteral("modelId"), QStringLiteral("faux-1")}};
    const QVariantMap agent{{QStringLiteral("cwd"), QStringLiteral("/tmp/ws")},
                            {QStringLiteral("model"), model}};
    const QVariantMap docs{{QStringLiteral("pi.agent"), agent}};
    const QVariantMap conversationView{{QStringLiteral("id"), 2}};
    const QVariantMap view{{QStringLiteral("conversation"), conversationView},
                           {QStringLiteral("entries"), exportFixtureEntries()},
                           {QStringLiteral("docs"), docs}};
    const QVariantMap summary{{QStringLiteral("title"), title}};
    const QVariantMap reply{{QStringLiteral("conversation"), conversationView},
                            {QStringLiteral("summary"), summary},
                            {QStringLiteral("view"), view}};
    deliverOk(conversation, frame, reply);
    return frame;
}

struct ForkSpy {
    int count = 0;
    QString conversationId;
    QString title;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::forked, &conversation,
                         [this](const QString &id, const QString &t) {
                             ++count;
                             conversationId = id;
                             title = t;
                         });
    }
};

struct RewindListSpy {
    int count = 0;
    QString at;
    QVariantList files;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::rewindListReply,
                         &conversation, [this](const QString &a, const QVariantList &f) {
                             ++count;
                             at = a;
                             files = f;
                         });
    }
};

struct RewindAppliedSpy {
    int count = 0;
    QString at;
    QVariantMap result;
    void connect(steer::piano::PianoConversation &conversation) {
        QObject::connect(&conversation, &steer::piano::PianoConversation::rewindApplied,
                         &conversation, [this](const QString &a, const QVariantMap &r) {
                             ++count;
                             at = a;
                             result = r;
                         });
    }
};

QString inboxCell(steer::piano::PianoConversation &conversation, int row,
                  steer::piano::PianoInboxModel::Role role) {
    return conversation.inbox()->index(row, 0).data(static_cast<int>(role)).toString();
}

// 录制 JSON 原样读出（不经控制器，供应答拼装）。
QVariantMap readRecording(const QString &path) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) return {};
    const auto parsed = steer::piano::parseJsonPayload(file.readAll());
    return parsed.has_value() ? parsed->toMap() : QVariantMap();
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    Q_UNUSED(app)

    // ── attach（按 conversationId）：请求形状 + chat 录制的 attach 应答 ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        SettledSpy settledSpy;
        settledSpy.connect(conversation);
        FinishedSpy finishedSpy;
        finishedSpy.connect(conversation);
        check(!conversation.attached() && !conversation.busy(), "attach: 构造即待附着");
        check(conversation.entries() != nullptr && conversation.toolCalls() != nullptr &&
                  conversation.inbox() != nullptr,
              "attach: 三模型已暴露");

        conversation.setConversationId(QStringLiteral("2"));
        conversation.attach();
        check(sink.frames.size() == 1, "attach: 恰一帧出站");
        const QVariantMap frame = lastFrame(sink);
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("attach") &&
                  frame.value(QStringLiteral("id")).toInt() == 1 &&
                  frame.value(QStringLiteral("conversationId")).toDouble() == 2.0,
              "attach: 请求形状 op/id/conversationId");

        const QVariantMap recording = readRecording(mockPath(QStringLiteral("chat.json")));
        check(!recording.isEmpty(), "attach: chat 录制可读");
        // 标题不在视图里（ConversationRecord 无 title）：来自 attach 应答的 summary
        //（录制在首条输入前附着，摘要标题为空——这里给个非空值验证管线）
        QVariantMap attachBlock = recording.value(QStringLiteral("attach")).toMap();
        // 录制的应答自带 op/id/ok（录制端请求号与本测试不同）：只取结果字段
        for (const char *key : {"op", "id", "ok"}) attachBlock.remove(QLatin1String(key));
        QVariantMap summary = attachBlock.value(QStringLiteral("summary")).toMap();
        summary.insert(QStringLiteral("title"), QStringLiteral("录制标题"));
        attachBlock.insert(QStringLiteral("summary"), summary);
        deliverOk(conversation, frame, attachBlock);
        check(conversation.attached() && conversation.conversationId() == QLatin1String("2"),
              "attach: 应答后 attached 且 id 回填");
        check(finishedSpy.count == 1 && finishedSpy.lastOp == QLatin1String("attach"),
              "attach: commandFinished 发出");
        check(conversation.title() == QStringLiteral("录制标题"), "attach: title 取自应答 summary");
        check(!conversation.busy() && conversation.entries()->count() == 0,
              "attach: chat 录制的首视图空闲且无条目");
        check(conversation.modelProvider() == QLatin1String("faux") &&
                  conversation.modelId() == QLatin1String("faux-1") &&
                  conversation.thinkingLevel() == QLatin1String("off") &&
                  conversation.maxTurns() == 0,
              "attach: pi.agent 派生属性就位（thinkingLevel 缺省 off）");
        check(!conversation.cwd().isEmpty(), "attach: cwd 来自 pi.agent");

        conversation.handleFrame(
            recording.value(QStringLiteral("events")).toList().first().toMap());
        check(conversation.busy() && conversation.entries()->count() == 1,
              "attach: run 在场即 busy，条目入窗");
    }

    // ── attach 前队列：失败必须明确回复，且不能跨断线陈旧补发 ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        FailedSpy failedSpy;
        failedSpy.connect(conversation);
        conversation.setConversationId(QStringLiteral("9"));
        conversation.send(QStringLiteral("早期草稿"), {});
        check(sink.frames.isEmpty(), "未 attach 的提交先排队");
        conversation.attach();
        const QVariantMap attach = lastFrame(sink);
        deliverError(conversation, attach, QStringLiteral("Forbidden"), QStringLiteral("不能附着"));
        check(failedSpy.count == 2 && failedSpy.op == QLatin1String("submit") &&
                  failedSpy.errorName == QLatin1String("NotAttached"),
              "attach 失败对排队提交回报错");
        const qsizetype framesBefore = sink.frames.size();
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 9}}},
                {QStringLiteral("view"), QVariantMap{{QStringLiteral("conversation"),
                                                      QVariantMap{{QStringLiteral("id"), 9}}},
                                                     {QStringLiteral("entries"), QVariantList{}},
                                                     {QStringLiteral("docs"), QVariantMap{}}}}});
        check(conversation.attached() && sink.frames.size() == framesBefore + 1,
              "重连后只完成 attach，不补发陈旧草稿");
    }

    // ── /quit：abort {background:true} 独立请求 id + quitFinished ack/error ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("30"));
        conversation.attach();
        const QVariantMap attachView{
            {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 30}}},
            {QStringLiteral("entries"), QVariantList{}},
            {QStringLiteral("docs"), QVariantMap{}}};
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{{QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 30}}},
                        {QStringLiteral("view"), attachView}});
        QuitSpy quitSpy;
        quitSpy.connect(conversation);

        conversation.abort();
        const QVariantMap stopFrame = lastFrame(sink);
        check(stopFrame.value(QStringLiteral("op")).toString() == QLatin1String("abort") &&
                  !stopFrame.contains(QStringLiteral("background")),
              "abort: Stop 仍为裸 abort（无 background）");
        conversation.quit();
        const QVariantMap quitFrame = lastFrame(sink);
        check(quitFrame.value(QStringLiteral("op")).toString() == QLatin1String("abort") &&
                  quitFrame.value(QStringLiteral("background")).toBool() &&
                  quitFrame.value(QStringLiteral("id")).toInt() !=
                      stopFrame.value(QStringLiteral("id")).toInt(),
              "quit: 发 abort {background:true} 且请求 id 独立");
        // 在途重复 quit 幂等（不覆盖在途请求的 ack 归属）。
        const qsizetype beforeDup = sink.frames.size();
        conversation.quit();
        check(sink.frames.size() == beforeDup, "quit: 在途重复调用幂等");
        // Stop 的 abort 应答先回：不得误触发 quitFinished。
        deliverOk(conversation, stopFrame, QVariantMap{});
        check(quitSpy.count == 0, "quit: Stop abort 应答不触发 quitFinished");
        // quit 的错误应答按自己的请求 id 回报。
        deliverError(conversation, quitFrame, QStringLiteral("ConversationBusy"),
                     QStringLiteral("忙"));
        check(quitSpy.count == 1, "quit: 错误应答 quitFinished 计数");
        check(!quitSpy.ok, "quit: 错误应答 quitFinished(false)");
        check(quitSpy.errorName == QLatin1String("ConversationBusy") &&
                  quitSpy.message == QStringLiteral("忙"),
              "quit: 错误应答 quitFinished errorName/message");
        // 失败后再次 quit：成功应答 → quitFinished(true)。
        conversation.quit();
        const QVariantMap quitAgain = lastFrame(sink);
        check(quitAgain.value(QStringLiteral("background")).toBool(), "quit: 失败后可再次发起");
        deliverOk(conversation, quitAgain,
                  QVariantMap{{QStringLiteral("withdrawn"), QVariantList{}}});
        check(quitSpy.count == 2 && quitSpy.ok, "quit: 成功应答经 quitFinished(true) 回报");
    }

    // ── quit 在 attach 前排队：attach 成功后补发；失败/断线也回报 ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("31"));
        QuitSpy quitSpy;
        quitSpy.connect(conversation);
        conversation.quit();
        check(sink.frames.isEmpty(), "quit 未 attach: 进入 pre-attach 队列");
        conversation.attach();
        const QVariantMap attachFrame = lastFrame(sink);
        const QVariantMap attachView{
            {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 31}}},
            {QStringLiteral("entries"), QVariantList{}},
            {QStringLiteral("docs"), QVariantMap{}}};
        deliverOk(
            conversation, attachFrame,
            QVariantMap{{QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 31}}},
                        {QStringLiteral("view"), attachView}});
        const QVariantMap queuedQuit = lastFrame(sink);
        check(queuedQuit.value(QStringLiteral("op")).toString() == QLatin1String("abort") &&
                  queuedQuit.value(QStringLiteral("background")).toBool(),
              "quit 排队: attach 成功后补发 abort {background:true}");
        deliverOk(conversation, queuedQuit, QVariantMap{});
        check(quitSpy.count == 1 && quitSpy.ok, "quit 排队: 补发成功 ack");
    }
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("32"));
        QuitSpy quitSpy;
        quitSpy.connect(conversation);
        conversation.quit();
        conversation.attach();
        deliverError(conversation, lastFrame(sink), QStringLiteral("Forbidden"),
                     QStringLiteral("不能附着"));
        check(
            quitSpy.count == 1 && !quitSpy.ok && quitSpy.errorName == QLatin1String("NotAttached"),
            "quit 排队: attach 失败回报 NotAttached");
    }
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("33"));
        conversation.attach();
        const QVariantMap attachView{
            {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 33}}},
            {QStringLiteral("entries"), QVariantList{}},
            {QStringLiteral("docs"), QVariantMap{}}};
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{{QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 33}}},
                        {QStringLiteral("view"), attachView}});
        QuitSpy quitSpy;
        quitSpy.connect(conversation);
        conversation.quit();
        conversation.markDetached();
        check(quitSpy.count == 1 && !quitSpy.ok && quitSpy.errorName == QLatin1String("Detached"),
              "quit 在途: markDetached 回报 Detached");
    }

    // ── attach（按 key + cwd）：形状、NotFound 错误面、成功后 key 回存 ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        FailedSpy failedSpy;
        failedSpy.connect(conversation);
        conversation.setKey(QStringLiteral("piano:ctr-1"));
        conversation.setCwd(QStringLiteral("/tmp/piano-ws"));
        conversation.attach();
        const QVariantMap frame = lastFrame(sink);
        check(frame.value(QStringLiteral("key")).toString() == QLatin1String("piano:ctr-1") &&
                  frame.value(QStringLiteral("cwd")).toString() == QLatin1String("/tmp/piano-ws") &&
                  !frame.contains(QStringLiteral("conversationId")),
              "attach(key): 请求携带 key 与 cwd");
        // key + conversationId：绑定宿主键到既有会话（fork 进新 sheet）
        {
            steer::piano::PianoConversation bind;
            FrameSink bindSink;
            bind.setTransport(&bindSink);
            bind.setKey(QStringLiteral("piano:ctr-2"));
            bind.setConversationId(QStringLiteral("77"));
            bind.attach();
            const QVariantMap bindFrame = lastFrame(bindSink);
            check(
                bindFrame.value(QStringLiteral("key")).toString() == QLatin1String("piano:ctr-2") &&
                    bindFrame.value(QStringLiteral("conversationId")).toDouble() == 77.0 &&
                    !bindFrame.contains(QStringLiteral("cwd")),
                "attach(key+id): 请求同时携带 key 与 conversationId");
        }
        deliverError(conversation, frame, QStringLiteral("NotFound"),
                     QStringLiteral("无该 key 的会话且未带 cwd"));
        check(!conversation.attached() && failedSpy.count == 1 &&
                  failedSpy.op == QLatin1String("attach") &&
                  failedSpy.errorName == QLatin1String("NotFound"),
              "attach(key): NotFound → attached 保持 false 且 commandFailed");
        conversation.attach();
        const QVariantMap retry = lastFrame(sink);
        deliverOk(conversation, retry,
                  QVariantMap{{QStringLiteral("conversation"),
                               QVariantMap{{QStringLiteral("id"), 3},
                                           {QStringLiteral("key"), QStringLiteral("piano:ctr-1")}}},
                              {QStringLiteral("view"),
                               QVariantMap{{QStringLiteral("conversation"),
                                            QVariantMap{{QStringLiteral("id"), 3}}},
                                           {QStringLiteral("entries"), QVariantList{}},
                                           {QStringLiteral("docs"), QVariantMap{}}}}});
        check(conversation.attached() && conversation.key() == QLatin1String("piano:ctr-1") &&
                  conversation.conversationId() == QLatin1String("3"),
              "attach(key): 成功后 attached，conversation.key 落回属性");
    }

    // ── chat 录制回放：流式、忙闲、usage、settled 转发 ──────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        SettledSpy settledSpy;
        settledSpy.connect(conversation);
        check(
            conversation.loadRecording(QUrl::fromLocalFile(mockPath(QStringLiteral("chat.json")))),
            "replay(chat): 录制加载成功");
        // 事件数对照素材文件（faux provider 分块随机 + 节流时序，重录会变分块数，
        // 不硬编码；断言的是语义：收尾 3 条转录、busy/streaming 落 false）
        const qsizetype eventCount = readRecording(mockPath(QStringLiteral("chat.json")))
                                         .value(QStringLiteral("events"))
                                         .toList()
                                         .size();
        check(conversation.attached() && conversation.replayRemaining() == eventCount,
              "replay(chat): attach 视图就位，待回放数 = 素材事件数");
        bool sawStreamingText = false;
        bool sawStreamingReasoning = false;
        bool sawAttempt = false;
        while (conversation.replayRemaining() > 0) {
            conversation.replayStep();
            if (conversation.streaming() && !conversation.streamingText().isEmpty())
                sawStreamingText = true;
            if (!conversation.streamingReasoning().isEmpty()) sawStreamingReasoning = true;
            if (conversation.generationAttempt() == 1) sawAttempt = true;
        }
        check(sawStreamingText, "replay(chat): streamingText 流出过");
        check(sawStreamingReasoning, "replay(chat): streamingReasoning 流出过");
        check(sawAttempt, "replay(chat): generationAttempt 出现过 1");
        check(!conversation.busy() && !conversation.streaming(),
              "replay(chat): 收尾忙碌与流式均落 false");
        check(conversation.entries()->count() == 3, "replay(chat): 三条转录条目");
        check(conversation.contextTokens() == 1496,
              "replay(chat): contextTokens 取最近有效 assistant usage totalTokens");
        check(conversation.inputTokens() == 0 && conversation.outputTokens() == 38 &&
                  conversation.cacheReadTokens() == 0 && conversation.cacheWriteTokens() == 1458 &&
                  conversation.reasoningTokens() == 0 && conversation.costUsd() == 0.0,
              "replay(chat): pi.usage.models 桶求和");
        check(settledSpy.count == 1 && settledSpy.submissionId == QLatin1String("10") &&
                  settledSpy.status == QLatin1String("done") && settledSpy.reason.isEmpty(),
              "replay(chat): settled 事件原样转发");
        check(conversation.runFailureReason().isEmpty(), "replay(chat): 无运行失败");
    }

    // ── contextTokens：当前上下文占用派生（reset/compaction 边界与无效 usage）──
    {
        steer::piano::PianoConversation conversation;
        conversation.loadRecording(QUrl::fromLocalFile(mockPath(QStringLiteral("chat.json"))));
        conversation.replayAll();
        const auto appendEntries = [&conversation](const QVariantList &entries) {
            conversation.handleFrame(QVariantMap{
                {QStringLiteral("event"), QStringLiteral("view")},
                {QStringLiteral("ops"),
                 QVariantList{QVariantList{QStringLiteral("p"),
                                           QVariantList{QStringLiteral("entries")},
                                           conversation.entries()->count(), 0, entries}}}});
        };
        appendEntries(QVariantList{QVariantMap{
            {QStringLiteral("id"), 14.0},
            {QStringLiteral("kind"), QStringLiteral("pi.reset")},
            {QStringLiteral("head"), QStringLiteral("self")},
            {QStringLiteral("model"),
             QVariantList{QVariantMap{{QStringLiteral("role"), QStringLiteral("user")},
                                      {QStringLiteral("content"), QStringLiteral("交接")}}}}}});
        check(conversation.contextTokens() == 0, "contextTokens: reset 边界后无新 usage 归零");
        const QVariantMap usage{{QStringLiteral("input"), 100.0},
                                {QStringLiteral("output"), 20.0},
                                {QStringLiteral("cacheRead"), 900.0},
                                {QStringLiteral("cacheWrite"), 80.0},
                                {QStringLiteral("totalTokens"), 1100.0}};
        appendEntries(QVariantList{assistantEntryWithUsage(15.0, usage)});
        check(conversation.contextTokens() == 1100, "contextTokens: 新上下文 assistant usage 派生");
        appendEntries(
            QVariantList{assistantEntryWithUsage(16.0,
                                                 QVariantMap{{QStringLiteral("input"), 0.0},
                                                             {QStringLiteral("output"), 0.0},
                                                             {QStringLiteral("cacheRead"), 0.0},
                                                             {QStringLiteral("cacheWrite"), 0.0},
                                                             {QStringLiteral("totalTokens"), 0.0}},
                                                 QStringLiteral("error"))});
        check(conversation.contextTokens() == 1100,
              "contextTokens: error/全零 usage 跳过，回落到上一条有效 usage");
        appendEntries(
            QVariantList{QVariantMap{{QStringLiteral("id"), 17.0},
                                     {QStringLiteral("kind"), QStringLiteral("pi.compaction")},
                                     {QStringLiteral("head"), 15.0}}});
        check(conversation.contextTokens() == 0, "contextTokens: compaction 边界后尚无回复归零");
        appendEntries(QVariantList{
            assistantEntryWithUsage(18.0, QVariantMap{{QStringLiteral("input"), 100.0},
                                                      {QStringLiteral("output"), 20.0},
                                                      {QStringLiteral("cacheRead"), 900.0},
                                                      {QStringLiteral("cacheWrite"), 80.0}})});
        check(conversation.contextTokens() == 1100,
              "contextTokens: totalTokens 缺失时按 input+output+cacheRead+cacheWrite 求和");
    }

    // ── tools 录制回放：工具槽 pending → done + 结果 ────────────────────
    {
        steer::piano::PianoConversation conversation;
        conversation.loadRecording(QUrl::fromLocalFile(mockPath(QStringLiteral("tools.json"))));
        conversation.replayAll();
        auto *toolCalls = conversation.toolCalls();
        check(toolCalls->count() == 1, "replay(tools): 一行工具调用");
        const QModelIndex row = toolCalls->index(0, 0);
        using Role = steer::piano::PianoToolCallModel::Role;
        check(row.data(static_cast<int>(Role::CallIdRole)).toString() == QLatin1String("t1") &&
                  row.data(static_cast<int>(Role::NameRole)).toString() == QLatin1String("bash"),
              "replay(tools): callId/name 就位");
        check(row.data(static_cast<int>(Role::StatusRole)).toString() == QLatin1String("done") &&
                  row.data(static_cast<int>(Role::HasResultRole)).toBool() &&
                  !row.data(static_cast<int>(Role::IsErrorRole)).toBool(),
              "replay(tools): 状态到 done 且带结果");
        check(row.data(static_cast<int>(Role::ResultTextRole)).toString() ==
                  QLatin1String("hello-from-piano-mock\n"),
              "replay(tools): 结果文本拼接");
        check(row.data(static_cast<int>(Role::ResultEntryIdRole)).toString() == QLatin1String("15"),
              "replay(tools): 结果条目回链");
        check(!conversation.busy(), "replay(tools): 收尾空闲");
    }

    // ── queue 录制回放：收箱 move / setMode 的投影 ──────────────────────
    {
        steer::piano::PianoConversation conversation;
        conversation.loadRecording(QUrl::fromLocalFile(mockPath(QStringLiteral("queue.json"))));
        for (int i = 0; i < 6; ++i) conversation.replayStep();  // 事件 0..5
        using Role = steer::piano::PianoInboxModel::Role;
        check(conversation.inbox()->count() == 4, "replay(queue): 四条排队提交");
        check(inboxCell(conversation, 0, Role::SubmissionIdRole) == QLatin1String("13") &&
                  inboxCell(conversation, 1, Role::SubmissionIdRole) == QLatin1String("14") &&
                  inboxCell(conversation, 2, Role::SubmissionIdRole) == QLatin1String("15") &&
                  inboxCell(conversation, 3, Role::SubmissionIdRole) == QLatin1String("12"),
              "replay(queue): 首条移到队尾的 move 投影");
        check(inboxCell(conversation, 2, Role::ModeRole) == QLatin1String("steer") &&
                  inboxCell(conversation, 1, Role::ModeRole) == QLatin1String("followUp"),
              "replay(queue): setMode 投影");
        conversation.replayAll();
        check(conversation.inbox()->count() == 0, "replay(queue): 队列清空");
    }

    // ── failure 录制回放：runFailure 派生 ───────────────────────────────
    {
        steer::piano::PianoConversation conversation;
        SettledSpy settledSpy;
        settledSpy.connect(conversation);
        conversation.loadRecording(QUrl::fromLocalFile(mockPath(QStringLiteral("failure.json"))));
        conversation.replayAll();
        check(conversation.runFailureReason() == QLatin1String("model_error") &&
                  !conversation.runFailureDetail().isEmpty(),
              "replay(failure): runFailureReason/Detail 派生");
        check(!conversation.busy() && !conversation.streaming(),
              "replay(failure): run/generation 已删，忙碌落 false");
        check(conversation.outputTokens() == 1, "replay(failure): 失败前用量已入账");
        check(settledSpy.count == 1 && settledSpy.status == QLatin1String("unanswered") &&
                  settledSpy.reason == QLatin1String("model_error"),
              "replay(failure): settled(unanswered, model_error) 转发");
    }

    // ── 命令出站 JSON 形状（每命令恰一帧）────────────────────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        FailedSpy failedSpy;
        failedSpy.connect(conversation);
        conversation.setConversationId(QStringLiteral("2"));
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 2}}},
                {QStringLiteral("view"), QVariantMap{{QStringLiteral("conversation"),
                                                      QVariantMap{{QStringLiteral("id"), 2}}},
                                                     {QStringLiteral("entries"), QVariantList{}},
                                                     {QStringLiteral("docs"), QVariantMap{}}}}});
        const qsizetype base = sink.frames.size();

        conversation.send(
            QStringLiteral("你好"),
            QVariantList{QVariantMap{{QStringLiteral("path"), QStringLiteral("/tmp/a.png")},
                                     {QStringLiteral("mimeType"), QStringLiteral("image/png")}}});
        QVariantMap f = lastFrame(sink);
        QVariantMap submission = f.value(QStringLiteral("submission")).toMap();
        check(
            f.value(QStringLiteral("op")).toString() == QLatin1String("submit") &&
                submission.value(QStringLiteral("type")).toString() == QLatin1String("input") &&
                submission.value(QStringLiteral("content")).toString() == QStringLiteral("你好") &&
                !submission.contains(QStringLiteral("whenBusy")),
            "send: submit(input) 默认 whenBusy 缺省");
        check(sink.frames.size() == base + 1, "send: 恰一帧");
        const QString requestId = submission.value(QStringLiteral("requestId")).toString();
        check(requestId.length() == 36 && requestId.contains(QLatin1Char('-')) &&
                  f.value(QStringLiteral("requestId")).toString() == requestId,
              "send: requestId 每次新铸 UUID 且随帧携带");
        check(submission.value(QStringLiteral("images")).toList().size() == 1 &&
                  submission.value(QStringLiteral("images"))
                          .toList()
                          .first()
                          .toMap()
                          .value(QStringLiteral("path"))
                          .toString() == QLatin1String("/tmp/a.png"),
              "send: images 透传");

        conversation.steer(QStringLiteral("引导"), {});
        submission = lastFrame(sink).value(QStringLiteral("submission")).toMap();
        check(submission.value(QStringLiteral("whenBusy")).toString() == QLatin1String("steer"),
              "steer: whenBusy=steer");
        conversation.followUp(QStringLiteral("续跑"), {});
        submission = lastFrame(sink).value(QStringLiteral("submission")).toMap();
        check(submission.value(QStringLiteral("whenBusy")).toString() == QLatin1String("followUp"),
              "followUp: whenBusy=followUp");
        conversation.continueRun();
        submission = lastFrame(sink).value(QStringLiteral("submission")).toMap();
        check(submission.value(QStringLiteral("type")).toString() == QLatin1String("continue"),
              "continueRun: submit(type=continue)");

        conversation.abort();
        f = lastFrame(sink);
        check(f.value(QStringLiteral("op")).toString() == QLatin1String("abort") &&
                  f.size() == 2,  // op + id，无多余字段
              "abort: 裸 abort 帧");

        conversation.compact(QStringLiteral("压缩一下"));
        check(lastFrame(sink).value(QStringLiteral("instructions")).toString() ==
                  QStringLiteral("压缩一下"),
              "compact: instructions 携带");
        conversation.compact();
        check(!lastFrame(sink).contains(QStringLiteral("instructions")),
              "compact: 缺省无 instructions");
        conversation.reset(QStringLiteral("hand-off"));
        check(lastFrame(sink).value(QStringLiteral("handoff")).toString() ==
                  QLatin1String("hand-off"),
              "reset: handoff 携带");
        int forkedCount = 0;
        QString forkedId;
        const QMetaObject::Connection forkConnection =
            QObject::connect(&conversation, &steer::piano::PianoConversation::forked,
                             [&forkedCount, &forkedId](const QString &id, const QString &title) {
                                 forkedCount++;
                                 forkedId = id;
                                 Q_UNUSED(title)
                             });
        conversation.forkFrom(QStringLiteral("13"));
        check(lastFrame(sink).value(QStringLiteral("at")).toDouble() == 13.0,
              "forkFrom: at 为数值条目 id");
        deliverOk(conversation, lastFrame(sink),
                  QVariantMap{{QStringLiteral("conversation"),
                               QVariantMap{{QStringLiteral("id"), 21},
                                           {QStringLiteral("title"), QStringLiteral("分叉")}}}});
        QObject::disconnect(forkConnection);
        check(forkedCount == 1 && forkedId == QLatin1String("21"),
              "forkFrom: 应答的 conversation.id 经 forked 回传");
        conversation.setModel(QStringLiteral("faux"), QStringLiteral("faux-2"));
        f = lastFrame(sink);
        check(f.value(QStringLiteral("op")).toString() == QLatin1String("configure") &&
                  f.value(QStringLiteral("change"))
                          .toMap()
                          .value(QStringLiteral("model"))
                          .toMap()
                          .value(QStringLiteral("provider"))
                          .toString() == QLatin1String("faux") &&
                  f.value(QStringLiteral("change"))
                          .toMap()
                          .value(QStringLiteral("model"))
                          .toMap()
                          .value(QStringLiteral("modelId"))
                          .toString() == QLatin1String("faux-2"),
              "setModel: configure(change.model)");
        conversation.setThinkingLevel(QStringLiteral("high"));
        check(lastFrame(sink)
                      .value(QStringLiteral("change"))
                      .toMap()
                      .value(QStringLiteral("thinkingLevel"))
                      .toString() == QLatin1String("high"),
              "setThinkingLevel: configure(change.thinkingLevel)");
        conversation.setModelAndThinking(QStringLiteral("faux"), QStringLiteral("faux-3"),
                                         QStringLiteral("max"));
        f = lastFrame(sink);
        check(f.value(QStringLiteral("op")).toString() == QLatin1String("configure") &&
                  f.value(QStringLiteral("change"))
                          .toMap()
                          .value(QStringLiteral("model"))
                          .toMap()
                          .value(QStringLiteral("modelId"))
                          .toString() == QLatin1String("faux-3") &&
                  f.value(QStringLiteral("change"))
                          .toMap()
                          .value(QStringLiteral("thinkingLevel"))
                          .toString() == QLatin1String("max") &&
                  f.value(QStringLiteral("change")).toMap().size() == 2,
              "setModelAndThinking: 单次 configure 同写 model + thinkingLevel");
        conversation.setTitle(QStringLiteral("新标题"));
        check(lastFrame(sink).value(QStringLiteral("title")).toString() == QStringLiteral("新标题"),
              "setTitle: title 携带");
        deliverOk(conversation, lastFrame(sink),
                  QVariantMap{{QStringLiteral("summary"),
                               QVariantMap{{QStringLiteral("title"), QStringLiteral("新标题")}}}});
        check(conversation.title() == QStringLiteral("新标题"),
              "setTitle: 应答 summary 更新 title 属性");

        conversation.queueRemove(QStringLiteral("12"));
        QVariantMap edit = lastFrame(sink).value(QStringLiteral("edits")).toList().first().toMap();
        check(edit.value(QStringLiteral("op")).toString() == QLatin1String("remove") &&
                  edit.value(QStringLiteral("id")).toDouble() == 12.0,
              "queueRemove: remove 编辑（数值 id）");
        conversation.queueSetMode(QStringLiteral("12"), QStringLiteral("steer"));
        edit = lastFrame(sink).value(QStringLiteral("edits")).toList().first().toMap();
        check(edit.value(QStringLiteral("op")).toString() == QLatin1String("setMode") &&
                  edit.value(QStringLiteral("id")).toDouble() == 12.0 &&
                  edit.value(QStringLiteral("mode")).toString() == QLatin1String("steer"),
              "queueSetMode: setMode 编辑");
        conversation.queueMove(QStringLiteral("12"), QStringLiteral("14"));
        edit = lastFrame(sink).value(QStringLiteral("edits")).toList().first().toMap();
        check(edit.value(QStringLiteral("op")).toString() == QLatin1String("move") &&
                  edit.value(QStringLiteral("id")).toDouble() == 12.0 &&
                  edit.value(QStringLiteral("beforeId")).toDouble() == 14.0,
              "queueMove: move 编辑形状（id + beforeId）");
        Q_UNUSED(failedSpy)
    }

    // ── reset（/reset 入口）：handoff 透传，空 handoff 不带键 ─────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        attachFixture(conversation, sink, QStringLiteral("重置会话"));
        conversation.reset(QStringLiteral("交接便签"));
        QVariantMap frame = lastFrame(sink);
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("reset") &&
                  frame.value(QStringLiteral("handoff")).toString() == QStringLiteral("交接便签"),
              "reset: op=reset，handoff 原样透传");
        conversation.reset();
        frame = lastFrame(sink);
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("reset") &&
                  !frame.contains(QStringLiteral("handoff")),
              "reset: 空 handoff 不带键");
    }

    // ── retryFrom / editFrom：fork + options（reason / then）线形 ─────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        attachFixture(conversation, sink, QStringLiteral("重试会话"));
        ForkSpy forkSpy;
        forkSpy.connect(conversation);

        FailedSpy thenFailedSpy;
        thenFailedSpy.connect(conversation);

        conversation.retryFrom(QStringLiteral("13"));
        QVariantMap frame = lastFrame(sink);
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("fork") &&
                  frame.value(QStringLiteral("at")).toDouble() == 13.0 &&
                  frame.value(QStringLiteral("options"))
                          .toMap()
                          .value(QStringLiteral("reason"))
                          .toString() == QLatin1String("retry") &&
                  frame.value(QStringLiteral("options"))
                          .toMap()
                          .value(QStringLiteral("then"))
                          .toMap()
                          .value(QStringLiteral("type"))
                          .toString() == QLatin1String("continue"),
              "retryFrom: fork(at, options.reason=retry, then=continue)");
        deliverOk(conversation, frame,
                  QVariantMap{{QStringLiteral("conversation"),
                               QVariantMap{{QStringLiteral("id"), 21},
                                           {QStringLiteral("title"), QStringLiteral("重试")}}}});
        check(forkSpy.count == 1 && forkSpy.conversationId == QLatin1String("21") &&
                  forkSpy.title == QStringLiteral("重试"),
              "retryFrom: 应答经 forked 回传新会话 id 与标题");
        check(thenFailedSpy.count == 0, "fork: then 无错不发 commandFailed");

        // then 提交失败：fork 仍成功（forked 照发），thenError 经 commandFailed 提示
        conversation.retryFrom(QStringLiteral("13"));
        frame = lastFrame(sink);
        deliverOk(conversation, frame,
                  QVariantMap{{QStringLiteral("conversation"),
                               QVariantMap{{QStringLiteral("id"), 22},
                                           {QStringLiteral("title"), QString()}}},
                              {QStringLiteral("thenError"), QStringLiteral("submit rejected")}});
        check(forkSpy.count == 2 && forkSpy.conversationId == QLatin1String("22"),
              "fork thenError: forked 照发（新 sheet 照常开）");
        check(thenFailedSpy.count == 1 && thenFailedSpy.op == QLatin1String("fork-then") &&
                  thenFailedSpy.errorName == QLatin1String("Error") &&
                  thenFailedSpy.message.contains(QStringLiteral("submit rejected")),
              "fork thenError: 经 commandFailed(fork-then) 提示");

        // 编辑重发：at = 本轮首条 pi.user（含；durable 的 at 须是真实条目），sidecar
        // 在新会话上 reset 后 send（then: edit）
        conversation.editFrom(QStringLiteral("10"), QStringLiteral("改写后的问题"));
        frame = lastFrame(sink);
        check(frame.value(QStringLiteral("at")).toDouble() == 10.0 &&
                  frame.value(QStringLiteral("options"))
                          .toMap()
                          .value(QStringLiteral("reason"))
                          .toString() == QLatin1String("edit") &&
                  frame.value(QStringLiteral("options"))
                          .toMap()
                          .value(QStringLiteral("then"))
                          .toMap()
                          .value(QStringLiteral("type"))
                          .toString() == QLatin1String("edit") &&
                  frame.value(QStringLiteral("options"))
                          .toMap()
                          .value(QStringLiteral("then"))
                          .toMap()
                          .value(QStringLiteral("text"))
                          .toString() == QStringLiteral("改写后的问题"),
              "editFrom: fork(at=本轮首条 user, options.reason=edit, then=edit+text)");

        // forkFrom 保持裸形状（无 options 键，reason 由服务端缺省 "fork"）。
        conversation.forkFrom(QStringLiteral("11"));
        check(lastFrame(sink).value(QStringLiteral("at")).toDouble() == 11.0 &&
                  !lastFrame(sink).contains(QStringLiteral("options")),
              "forkFrom: 无 options 键（reason 服务端缺省 fork）");
    }

    // ── rewindList / rewindFiles：线形 + 应答信号 + 错误面 ────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        attachFixture(conversation, sink, QStringLiteral("回卷会话"));
        FailedSpy failedSpy;
        failedSpy.connect(conversation);
        RewindListSpy listSpy;
        listSpy.connect(conversation);
        RewindAppliedSpy appliedSpy;
        appliedSpy.connect(conversation);

        conversation.rewindList(QStringLiteral("13"));
        QVariantMap frame = lastFrame(sink);
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("rewind.list") &&
                  frame.value(QStringLiteral("at")).toDouble() == 13.0,
              "rewindList: rewind.list(at 数值条目 id)");
        deliverOk(
            conversation, frame,
            QVariantMap{{QStringLiteral("files"),
                         QVariantList{QVariantMap{{QStringLiteral("path"), QStringLiteral("a.txt")},
                                                  {QStringLiteral("hasPreImage"), true},
                                                  {QStringLiteral("currentChanged"), false}},
                                      QVariantMap{{QStringLiteral("path"), QStringLiteral("b.txt")},
                                                  {QStringLiteral("hasPreImage"), true},
                                                  {QStringLiteral("currentChanged"), true}}}}});
        check(listSpy.count == 1 && listSpy.at == QLatin1String("13") &&
                  listSpy.files.size() == 2 &&
                  listSpy.files.first().toMap().value(QStringLiteral("path")).toString() ==
                      QLatin1String("a.txt"),
              "rewindList: 应答 files 经 rewindListReply（at 原样带回）");

        conversation.rewindFiles(QStringLiteral("13"), {QStringLiteral("a.txt")}, false);
        frame = lastFrame(sink);
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("rewind.apply") &&
                  frame.value(QStringLiteral("at")).toDouble() == 13.0 &&
                  frame.value(QStringLiteral("paths")).toList().size() == 1 &&
                  frame.value(QStringLiteral("paths")).toList().first().toString() ==
                      QLatin1String("a.txt") &&
                  !frame.value(QStringLiteral("force")).toBool(),
              "rewindFiles: rewind.apply(at, paths, force)");
        deliverOk(
            conversation, frame,
            QVariantMap{{QStringLiteral("restored"), QVariantList{QStringLiteral("a.txt")}},
                        {QStringLiteral("skipped"),
                         QVariantList{QVariantMap{
                             {QStringLiteral("path"), QStringLiteral("b.txt")},
                             {QStringLiteral("reason"), QStringLiteral("changedAfterTurn")}}}}});
        check(appliedSpy.count == 1 && appliedSpy.at == QLatin1String("13") &&
                  appliedSpy.result.value(QStringLiteral("restored")).toList().size() == 1 &&
                  appliedSpy.result.value(QStringLiteral("skipped")).toList().size() == 1 &&
                  !appliedSpy.result.contains(QStringLiteral("op")) &&
                  !appliedSpy.result.contains(QStringLiteral("id")),
              "rewindFiles: 应答 {restored, skipped} 经 rewindApplied（信封键已剥）");

        // 错误面：新发一条 rewind.apply，服务端直接回错误（上一条已 ok 应答，不能复用）
        conversation.rewindFiles(QStringLiteral("13"), {QStringLiteral("a.txt")}, true);
        deliverError(conversation, lastFrame(sink), QStringLiteral("Forbidden"),
                     QStringLiteral("子会话只读"));
        check(failedSpy.count == 1 && failedSpy.op == QLatin1String("rewind.apply") &&
                  failedSpy.errorName == QLatin1String("Forbidden"),
              "rewindFiles: ok:false 走 commandFailed");
        conversation.rewindList(QStringLiteral("13"));
        deliverError(conversation, lastFrame(sink), QStringLiteral("NotFound"),
                     QStringLiteral("无前镜像"));
        check(failedSpy.count == 2 && failedSpy.op == QLatin1String("rewind.list"),
              "rewindList: 错误面同走 commandFailed");
    }

    // ── turnStartUserEntry：本轮边界计算 ─────────────────────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        attachFixture(conversation, sink, QStringLiteral("边界会话"));
        check(conversation.entries()->count() == 7, "边界: 夹具七条目入窗");
        // 第一轮的边界就是它自己（编辑第一轮：at = 该条，sidecar reset 后 send）
        check(conversation.turnStartUserEntry(QStringLiteral("10")) == QLatin1String("10"),
              "turnStartUserEntry: 首轮 pi.user 的本轮首条是自身");
        check(conversation.turnStartUserEntry(QStringLiteral("7")).isEmpty(),
              "turnStartUserEntry: 之前无 pi.user 回空");
        check(conversation.turnStartUserEntry(QStringLiteral("14")) == QLatin1String("13"),
              "turnStartUserEntry: 14 所在轮首条是 13");
        check(conversation.turnStartUserEntry(QStringLiteral("12")) == QLatin1String("10"),
              "turnStartUserEntry: 工具结果条目归属上一轮（10）");
        check(conversation.turnStartUserEntry(QStringLiteral("10")) == QLatin1String("10"),
              "turnStartUserEntry: 自身即 pi.user 时含自身");
        check(conversation.turnStartUserEntry(QStringLiteral("9")).isEmpty(),
              "turnStartUserEntry: 之前无 pi.user 回空");
    }

    // ── exportMarkdown：夹具条目集的导出投影 ─────────────────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        const QString exported = [&] {
            attachFixture(conversation, sink, QStringLiteral("导出会话"));
            return conversation.exportMarkdown();
        }();
        check(exported.startsWith(QStringLiteral("# 导出会话\n\n")),
              "exportMarkdown: 首行标题取 summary");
        check(exported.contains(QStringLiteral("- 模型：faux/faux-1\n")) &&
                  exported.contains(QStringLiteral("- 目录：/tmp/ws\n")) &&
                  exported.contains(QStringLiteral("- 导出时间：")),
              "exportMarkdown: 元数据行（模型/目录/导出时间）");
        check(exported.contains(QStringLiteral("**用户**\n\n第一轮问题")),
              "exportMarkdown: 用户段");
        check(exported.contains(QStringLiteral("**助手**\n\n回答一")), "exportMarkdown: 助手段");
        check(exported.contains(
                  QStringLiteral("```text\n[工具] read {\"path\":\"a.txt\"}\n文件内容\n```")),
              "exportMarkdown: 工具围栏（args JSON + 结果按 callId join）");
        check(exported.contains(QStringLiteral("**用户**\n\n第三轮问题")),
              "exportMarkdown: reset 之后的新轮照常入文");
        check(exported.contains(QStringLiteral("> [系统] pi.reset\n> 交接便签")),
              "exportMarkdown: reset 条目作系统引注（handoff 随注）");
        check(!exported.contains(QStringLiteral("pi.tool-result")),
              "exportMarkdown: tool-result 条目不重复渲染");
    }

    // ── interruptAndSend：abort 应答回来才 submit ────────────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setKey(QStringLiteral("piano:ctr-2"));
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 4}}},
                {QStringLiteral("view"), QVariantMap{{QStringLiteral("conversation"),
                                                      QVariantMap{{QStringLiteral("id"), 4}}},
                                                     {QStringLiteral("entries"), QVariantList{}},
                                                     {QStringLiteral("docs"), QVariantMap{}}}}});
        const qsizetype before = sink.frames.size();
        conversation.interruptAndSend(QStringLiteral("打断后重说"), {});
        check(sink.frames.size() == before + 1 &&
                  lastFrame(sink).value(QStringLiteral("op")).toString() == QLatin1String("abort"),
              "interruptAndSend: 只发 abort，无提前 submit");
        deliverOk(conversation, lastFrame(sink),
                  QVariantMap{{QStringLiteral("withdrawn"), QVariantList{}}});
        check(sink.frames.size() == before + 2 &&
                  lastFrame(sink).value(QStringLiteral("op")).toString() == QLatin1String("submit"),
              "interruptAndSend: abort 应答后补发 submit");
        const QVariantMap submission = lastFrame(sink).value(QStringLiteral("submission")).toMap();
        check(
            submission.value(QStringLiteral("content")).toString() == QStringLiteral("打断后重说"),
            "interruptAndSend: submit 内容正确");
    }

    // ── sendNow：暂存行立即发送——忙碌打断（abort → submit），空闲直发 ──
    {
        const auto attachWithInbox = [](steer::piano::PianoConversation &conversation,
                                        FrameSink &sink, bool busy) {
            conversation.setConversationId(QStringLiteral("6"));
            conversation.attach();
            const QVariantMap inbox{
                {QStringLiteral("items"),
                 QVariantList{
                     QVariantMap{{QStringLiteral("id"), 12.0},
                                 {QStringLiteral("mode"), QStringLiteral("steer")},
                                 {QStringLiteral("content"), QStringLiteral("立即发送这条")}}}}};
            QVariantMap live;
            if (busy)
                live.insert(QStringLiteral("run"), QVariantMap{{QStringLiteral("taskId"), 1.0}});
            const QVariantMap docs{{QStringLiteral("pi.live"), live},
                                   {QStringLiteral("pi.inbox"), inbox}};
            deliverOk(conversation, lastFrame(sink),
                      QVariantMap{
                          {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 6}}},
                          {QStringLiteral("view"),
                           QVariantMap{{QStringLiteral("conversation"),
                                        QVariantMap{{QStringLiteral("id"), 6}}},
                                       {QStringLiteral("entries"), QVariantList{}},
                                       {QStringLiteral("docs"), docs}}}});
        };
        {
            steer::piano::PianoConversation conversation;
            FrameSink sink;
            conversation.setTransport(&sink);
            attachWithInbox(conversation, sink, true);
            check(conversation.busy() && conversation.inbox()->textOf(QStringLiteral("12")) ==
                                             QStringLiteral("立即发送这条"),
                  "sendNow(busy): 前置忙碌与暂存行就位");
            const qsizetype before = sink.frames.size();
            conversation.sendNow(QStringLiteral("12"));
            check(sink.frames.size() == before + 2, "sendNow(busy): 撤回 + abort 两帧");
            const QVariantMap removeFrame = sink.frames.at(before).toMap();
            const QVariantMap edit =
                removeFrame.value(QStringLiteral("edits")).toList().first().toMap();
            check(removeFrame.value(QStringLiteral("op")).toString() == QLatin1String("inbox") &&
                      edit.value(QStringLiteral("op")).toString() == QLatin1String("remove") &&
                      edit.value(QStringLiteral("id")).toDouble() == 12.0,
                  "sendNow(busy): 先撤回暂存条目");
            const QVariantMap abortFrame = sink.frames.at(before + 1).toMap();
            check(abortFrame.value(QStringLiteral("op")).toString() == QLatin1String("abort"),
                  "sendNow(busy): 再发 abort 打断当前轮（不是 steer 排队）");
            deliverOk(conversation, abortFrame,
                      QVariantMap{{QStringLiteral("withdrawn"), QVariantList{}}});
            const QVariantMap submitFrame = lastFrame(sink);
            const QVariantMap submitted = submitFrame.value(QStringLiteral("submission")).toMap();
            check(submitFrame.value(QStringLiteral("op")).toString() == QLatin1String("submit") &&
                      submitted.value(QStringLiteral("content")).toString() ==
                          QStringLiteral("立即发送这条") &&
                      !submitted.contains(QStringLiteral("whenBusy")),
                  "sendNow(busy): abort 应答后 submit 立即发出");
        }
        {
            steer::piano::PianoConversation conversation;
            FrameSink sink;
            conversation.setTransport(&sink);
            attachWithInbox(conversation, sink, false);
            check(!conversation.busy(), "sendNow(idle): 前置空闲");
            const qsizetype before = sink.frames.size();
            conversation.sendNow(QStringLiteral("12"));
            check(sink.frames.size() == before + 2 &&
                      sink.frames.at(before).toMap().value(QStringLiteral("op")).toString() ==
                          QLatin1String("inbox") &&
                      lastFrame(sink).value(QStringLiteral("op")).toString() ==
                          QLatin1String("submit") &&
                      !lastFrame(sink)
                           .value(QStringLiteral("submission"))
                           .toMap()
                           .contains(QStringLiteral("whenBusy")),
                  "sendNow(idle): 撤回后直接 submit（无 abort）");
        }
        {
            steer::piano::PianoConversation conversation;
            FrameSink sink;
            conversation.setTransport(&sink);
            conversation.setConversationId(QStringLiteral("7"));
            conversation.attach();
            const QVariantList content{
                QVariantMap{{QStringLiteral("type"), QStringLiteral("text")},
                            {QStringLiteral("text"), QStringLiteral("带图")}},
                QVariantMap{{QStringLiteral("type"), QStringLiteral("image")},
                            {QStringLiteral("data"), QStringLiteral("aGVsbG8=")},
                            {QStringLiteral("mimeType"), QStringLiteral("image/png")}}};
            const QVariantMap inbox{
                {QStringLiteral("items"),
                 QVariantList{QVariantMap{{QStringLiteral("id"), 14.0},
                                          {QStringLiteral("mode"), QStringLiteral("followUp")},
                                          {QStringLiteral("content"), content}},
                              QVariantMap{{QStringLiteral("id"), 15.0},
                                          {QStringLiteral("mode"), QStringLiteral("followUp")},
                                          {QStringLiteral("content"),
                                           QVariantList{QVariantMap{
                                               {QStringLiteral("type"), QStringLiteral("image")},
                                               {QStringLiteral("data"), QStringLiteral("aGVsbG8=")},
                                               {QStringLiteral("mimeType"),
                                                QStringLiteral("image/png")}}}}}}}};
            const QVariantMap docs{{QStringLiteral("pi.live"), QVariantMap{}},
                                   {QStringLiteral("pi.inbox"), inbox}};
            deliverOk(conversation, lastFrame(sink),
                      QVariantMap{
                          {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 7}}},
                          {QStringLiteral("view"),
                           QVariantMap{{QStringLiteral("conversation"),
                                        QVariantMap{{QStringLiteral("id"), 7}}},
                                       {QStringLiteral("entries"), QVariantList{}},
                                       {QStringLiteral("docs"), docs}}}});
            const QVariantList images = conversation.inbox()->imagesOf(QStringLiteral("14"));
            check(images.size() == 1 &&
                      images.at(0).toMap().value(QStringLiteral("dataBase64")).toString() ==
                          QStringLiteral("aGVsbG8="),
                  "sendNow(images): inbox exposes image wire input");
            const qsizetype before = sink.frames.size();
            conversation.sendNow(QStringLiteral("14"));
            const QVariantMap submission =
                lastFrame(sink).value(QStringLiteral("submission")).toMap();
            check(sink.frames.size() == before + 2 &&
                      submission.value(QStringLiteral("content")).toString() ==
                          QStringLiteral("带图") &&
                      submission.value(QStringLiteral("images")).toList().size() == 1 &&
                      submission.value(QStringLiteral("images"))
                              .toList()
                              .at(0)
                              .toMap()
                              .value(QStringLiteral("dataBase64"))
                              .toString() == QStringLiteral("aGVsbG8="),
                  "sendNow(images): text + image both resubmitted");
            const qsizetype beforeImageOnly = sink.frames.size();
            conversation.sendNow(QStringLiteral("15"));
            const QVariantMap imageOnly =
                lastFrame(sink).value(QStringLiteral("submission")).toMap();
            check(sink.frames.size() == beforeImageOnly + 2 &&
                      imageOnly.value(QStringLiteral("content")).toString().isEmpty() &&
                      imageOnly.value(QStringLiteral("images")).toList().size() == 1,
                  "sendNow(images): pure-image queued row is not dropped");
        }
    }

    // ── inputAccepted：submit 受理应答回传 submission id / text / whenBusy ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("8"));
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 8}}},
                {QStringLiteral("view"),
                 QVariantMap{
                     {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 8}}},
                     {QStringLiteral("entries"), QVariantList{}},
                     {QStringLiteral("docs"),
                      QVariantMap{{QStringLiteral("pi.live"), QVariantMap{}},
                                  {QStringLiteral("pi.inbox"),
                                   QVariantMap{{QStringLiteral("items"), QVariantList{}}}}}}}}});
        QString acceptedId;
        QString acceptedText;
        QString acceptedMode;
        const QMetaObject::Connection conn = QObject::connect(
            &conversation, &steer::piano::PianoConversation::inputAccepted, &conversation,
            [&](const QString &id, const QString &text, const QString &mode) {
                acceptedId = id;
                acceptedText = text;
                acceptedMode = mode;
            });
        conversation.steer(QStringLiteral("排队正文"), {});
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{{QStringLiteral("submission"), QVariantMap{{QStringLiteral("id"), 77.0}}}});
        check(acceptedId == QLatin1String("77") && acceptedText == QStringLiteral("排队正文") &&
                  acceptedMode == QLatin1String("steer"),
              "inputAccepted: submit ack carries submission id/text/whenBusy");
        QObject::disconnect(conn);
    }

    // ── ok:false 应答 → commandFailed；重复应答不重放 ────────────────────
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        FailedSpy failedSpy;
        failedSpy.connect(conversation);
        conversation.setConversationId(QStringLiteral("2"));
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 2}}},
                {QStringLiteral("view"), QVariantMap{{QStringLiteral("conversation"),
                                                      QVariantMap{{QStringLiteral("id"), 2}}},
                                                     {QStringLiteral("entries"), QVariantList{}},
                                                     {QStringLiteral("docs"), QVariantMap{}}}}});
        conversation.send(QStringLiteral("x"), {});
        const QVariantMap request = lastFrame(sink);
        QVariantMap failureReply;
        failureReply.insert(QStringLiteral("op"), request.value(QStringLiteral("op")));
        failureReply.insert(QStringLiteral("id"), request.value(QStringLiteral("id")));
        failureReply.insert(QStringLiteral("ok"), false);
        failureReply.insert(
            QStringLiteral("error"),
            QVariantMap{{QStringLiteral("name"), QStringLiteral("ConversationBusy")},
                        {QStringLiteral("message"), QStringLiteral("busy")}});
        conversation.handleFrame(failureReply);
        check(failedSpy.count == 1 && failedSpy.op == QLatin1String("submit") &&
                  failedSpy.errorName == QLatin1String("ConversationBusy") &&
                  failedSpy.message == QLatin1String("busy"),
              "ok:false → commandFailed(op, name, message)");
        check(conversation.lastError() == QLatin1String("busy"), "ok:false → lastError 记录");
        conversation.handleFrame(failureReply);
        check(failedSpy.count == 1, "重复应答不重放（在途表已清）");
    }

    // ── 实时窗口滑动：离开窗口的条目留在本地历史，翻页游标连续 ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("8"));
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{{QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 8}}},
                        {QStringLiteral("view"),
                         QVariantMap{{QStringLiteral("conversation"),
                                      QVariantMap{{QStringLiteral("id"), 8}}},
                                     {QStringLiteral("entries"),
                                      QVariantList{userEntry(10, QStringLiteral("十")),
                                                   userEntry(11, QStringLiteral("十一")),
                                                   userEntry(12, QStringLiteral("十二"))}},
                                     {QStringLiteral("before"), 9},
                                     {QStringLiteral("docs"), QVariantMap{}}}}});
        conversation.handleFrame(QVariantMap{
            {QStringLiteral("event"), QStringLiteral("view")},
            {QStringLiteral("ops"),
             QVariantList{QVariantList{QStringLiteral("p"), QVariantList{QStringLiteral("entries")},
                                       0, 1, QVariantList{}}}}});
        auto *entries = conversation.entries();
        check(entries->count() == 3 &&
                  entries->index(0, 0)
                          .data(static_cast<int>(steer::piano::PianoEntryModel::Role::EntryIdRole))
                          .toString() == QLatin1String("10"),
              "窗口滑动：被移出的旧条目保留在本地历史");
        conversation.loadEarlier();
        const QVariantMap query = lastFrame(sink).value(QStringLiteral("query")).toMap();
        check(lastFrame(sink).value(QStringLiteral("op")).toString() == QLatin1String("entries") &&
                  query.value(QStringLiteral("maxEntryId")).toDouble() == 9.0,
              "窗口滑动：翻页上界接着本地保留的最老条目");
    }

    // ── loadEarlier：entries 翻页前置 + canLoadEarlier 翻转 + 根替换重置 ──
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        // 未经 attach 请求的应答按协议外帧忽略（id 不在途）；走正规 attach。
        conversation.setConversationId(QStringLiteral("7"));
        conversation.attach();
        deliverOk(
            conversation, lastFrame(sink),
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 7}}},
                {QStringLiteral("view"),
                 QVariantMap{
                     {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 7}}},
                     {QStringLiteral("entries"), QVariantList{userEntry(3, QStringLiteral("三")),
                                                              userEntry(4, QStringLiteral("四")),
                                                              userEntry(5, QStringLiteral("五"))}},
                     {QStringLiteral("before"), 2},
                     {QStringLiteral("docs"), QVariantMap{}}}}});
        check(conversation.canLoadEarlier() && conversation.entries()->count() == 3,
              "entries: 视图 before → canLoadEarlier");
        conversation.loadEarlier();
        const QVariantMap frame = lastFrame(sink);
        const QVariantMap query = frame.value(QStringLiteral("query")).toMap();
        check(frame.value(QStringLiteral("op")).toString() == QLatin1String("entries") &&
                  query.value(QStringLiteral("maxEntryId")).toDouble() == 2.0 &&
                  query.value(QStringLiteral("order")).toString() == QLatin1String("descending") &&
                  frame.value(QStringLiteral("limit")).toInt() == 50,
              "entries: 翻页查询（最老条目上界 + 降序）");
        deliverOk(
            conversation, frame,
            QVariantMap{{QStringLiteral("items"), QVariantList{userEntry(2, QStringLiteral("二")),
                                                               userEntry(1, QStringLiteral("一"))}},
                        {QStringLiteral("next"), QVariantMap{{QStringLiteral("a"), 1}}}});
        auto *entries = conversation.entries();
        check(entries->count() == 5 &&
                  entries->index(0, 0)
                          .data(static_cast<int>(steer::piano::PianoEntryModel::Role::EntryIdRole))
                          .toString() == QLatin1String("1") &&
                  entries->index(1, 0)
                          .data(static_cast<int>(steer::piano::PianoEntryModel::Role::EntryIdRole))
                          .toString() == QLatin1String("2") &&
                  entries->index(2, 0)
                          .data(static_cast<int>(steer::piano::PianoEntryModel::Role::EntryIdRole))
                          .toString() == QLatin1String("3"),
              "entries: 降序页升序前置");
        check(conversation.canLoadEarlier(), "entries: 页带 next → 继续可翻");
        conversation.loadEarlier();
        const QVariantMap second = lastFrame(sink);
        check(second.value(QStringLiteral("query"))
                      .toMap()
                      .value(QStringLiteral("maxEntryId"))
                      .toDouble() == 0.0,
              "entries: 下一页上界推进到前置页最老条目");
        deliverOk(conversation, second, QVariantMap{{QStringLiteral("items"), QVariantList{}}});
        check(!conversation.canLoadEarlier() && entries->count() == 5,
              "entries: 无 next 即到底，行数不变");
        conversation.handleFrame(QVariantMap{
            {QStringLiteral("event"), QStringLiteral("view")},
            {QStringLiteral("value"),
             QVariantMap{{QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 7}}},
                         {QStringLiteral("entries"), QVariantList{}},
                         {QStringLiteral("docs"), QVariantMap{}}}}});
        check(conversation.entries()->count() == 0 && !conversation.canLoadEarlier(),
              "entries: 根替换丢弃前置页并按新视图重置翻页位");
    }

    // ── settled 事件独立转发（unanswered 带 reason）─────────────────────
    {
        steer::piano::PianoConversation conversation;
        SettledSpy settledSpy;
        settledSpy.connect(conversation);
        conversation.handleFrame(
            QVariantMap{{QStringLiteral("event"), QStringLiteral("settled")},
                        {QStringLiteral("submissionId"), 11},
                        {QStringLiteral("status"), QStringLiteral("unanswered")},
                        {QStringLiteral("reason"), QStringLiteral("aborted")}});
        check(settledSpy.count == 1 && settledSpy.submissionId == QLatin1String("11") &&
                  settledSpy.status == QLatin1String("unanswered") &&
                  settledSpy.reason == QLatin1String("aborted"),
              "settled: 事件转发为信号（id 十进制串、reason 透传）");
        // 未知事件忽略，不崩溃不发信号
        conversation.handleFrame(QVariantMap{{QStringLiteral("event"), QStringLiteral("report")}});
        check(settledSpy.count == 1, "settled: 未知事件忽略");
    }

    // ── ask_user_question：待答控制器 + 回执解析 + 频道帧 ──────────────────
    {
        auto question = [](const QString &header, const QString &text, bool multi,
                           const QVariantList &options) {
            return QVariantMap{{QStringLiteral("header"), header},
                               {QStringLiteral("question"), text},
                               {QStringLiteral("multiSelect"), multi},
                               {QStringLiteral("options"), options}};
        };
        auto option = [](const QString &label, const QString &description,
                         const QString &recommended = QString()) {
            QVariantMap out{{QStringLiteral("label"), label},
                            {QStringLiteral("description"), description}};
            if (!recommended.isEmpty())
                out.insert(QStringLiteral("recommendedReason"), recommended);
            return out;
        };
        const QVariantList questions{
            question(QStringLiteral("存储"), QStringLiteral("数据库选哪一个？"), false,
                     QVariantList{option(QStringLiteral("PostgreSQL"), QStringLiteral("事务成熟"),
                                         QStringLiteral("团队已熟悉")),
                                  option(QStringLiteral("SQLite"), QStringLiteral("零运维"))}),
            question(QStringLiteral("迁移"), QStringLiteral("采用哪些迁移方式？"), true,
                     QVariantList{option(QStringLiteral("增量迁移"), QStringLiteral("可回滚")),
                                  option(QStringLiteral("双写切换"), QStringLiteral("并行切换"))})};
        const QVariantMap pending{{QStringLiteral("callId"), QStringLiteral("a1")},
                                  {QStringLiteral("taskId"), 7},
                                  {QStringLiteral("questions"), questions},
                                  {QStringLiteral("createdAt"), 1}};

        steer::piano::PianoAskController ask;
        QString submittedCallId;
        QVariantList submittedAnswers;
        int cancelCount = 0;
        QObject::connect(&ask, &steer::piano::PianoAskController::submitRequested, &ask,
                         [&](const QString &callId, const QVariantList &answers) {
                             submittedCallId = callId;
                             submittedAnswers = answers;
                         });
        QObject::connect(&ask, &steer::piano::PianoAskController::cancelRequested, &ask,
                         [&](const QString &) { ++cancelCount; });

        ask.setPending(pending);
        check(ask.pending() && ask.callId() == QLatin1String("a1") && ask.total() == 2 &&
                  ask.header() == QStringLiteral("存储") &&
                  ask.questionText() == QStringLiteral("数据库选哪一个？") && !ask.multiSelect() &&
                  ask.options().size() == 2 &&
                  ask.options().first().toMap().value(QStringLiteral("hasRecommended")).toBool() &&
                  !ask.canPrev() && !ask.lastQuestion(),
              "ask: pending 快照落控制器（题面/选项/推荐标记）");

        // 单选：点选即推进；末题进预览
        ask.pickOption(0);
        check(!ask.previewMode() && ask.page() == 1 && ask.header() == QStringLiteral("迁移") &&
                  ask.multiSelect() && ask.canPrev() && ask.lastQuestion(),
              "ask: 单选点选自动进下一题");
        ask.pickOption(0);
        ask.pickOption(1);
        check(ask.page() == 1 && ask.selectedAt(0) && ask.selectedAt(1) && ask.answeredCount() == 2,
              "ask: 多选切换勾选不推进，answeredCount 汇总");
        ask.next();
        check(ask.previewMode() && ask.previewItems().size() == 2, "ask: 末题 next 进入预览");
        const QVariantMap previewFirst = ask.previewItems().first().toMap();
        const QVariantMap previewSecond = ask.previewItems().at(1).toMap();
        check(previewFirst.value(QStringLiteral("indexText")).toString() == QLatin1String("01") &&
                  previewFirst.value(QStringLiteral("answered")).toBool() &&
                  previewFirst.value(QStringLiteral("labels")).toList().first().toString() ==
                      QStringLiteral("PostgreSQL") &&
                  previewSecond.value(QStringLiteral("labels")).toList().size() == 2,
              "ask: 预览项投影（逐题答案/标签）");

        // 预览点击任意一项回题修改；草稿保留
        ask.editQuestion(0);
        check(!ask.previewMode() && ask.page() == 0 && ask.selectedAt(0),
              "ask: 预览点击回题且草稿保留");

        // 单选 Other：与选项互斥；再看预览按 custom 呈现
        ask.setOtherText(QStringLiteral("MySQL 也可以"));
        check(ask.otherOn() && !ask.selectedAt(0) &&
                  ask.otherText() == QStringLiteral("MySQL 也可以"),
              "ask: 单选 Other 与选项互斥");
        ask.next();
        ask.next();
        const QVariantMap customPreview = ask.previewItems().first().toMap();
        check(
            ask.previewMode() &&
                customPreview.value(QStringLiteral("kind")).toString() == QLatin1String("custom") &&
                customPreview.value(QStringLiteral("text")).toString() ==
                    QStringLiteral("MySQL 也可以"),
            "ask: Other 仅文字按 custom 进预览");
        ask.submit();
        check(
            ask.submitting() && submittedCallId == QLatin1String("a1") &&
                submittedAnswers.size() == 2 &&
                submittedAnswers.first().toMap().value(QStringLiteral("kind")).toString() ==
                    QLatin1String("custom") &&
                submittedAnswers.at(1).toMap().value(QStringLiteral("kind")).toString() ==
                    QLatin1String("option") &&
                submittedAnswers.at(1).toMap().value(QStringLiteral("labels")).toList().size() == 2,
            "ask: 预览提交构造逐题 AskAnswer payload");
        ask.setPending({});
        check(!ask.pending() && ask.total() == 0, "ask: pending null 清控制器");

        // 翻页/预览/编辑都递增 selectionRevision（QML 选中态绑定依赖它）
        ask.setPending(pending);
        const int revBeforeNext = ask.selectionRevision();
        ask.next();
        check(ask.page() == 1 && ask.selectionRevision() > revBeforeNext,
              "ask: 翻页递增 selectionRevision");
        const int revBeforePreview = ask.selectionRevision();
        ask.next();
        check(ask.previewMode() && ask.selectionRevision() > revBeforePreview,
              "ask: 进预览递增 selectionRevision");
        const int revBeforeEdit = ask.selectionRevision();
        ask.editQuestion(0);
        check(ask.page() == 0 && ask.selectionRevision() > revBeforeEdit,
              "ask: 预览回题递增 selectionRevision");
        ask.setPending({});

        // 键盘语义：↓ 选行、Space 选中、Enter 推进；Esc 首题=忽略；Tab 循环
        ask.setPending(pending);
        ask.handleKey(static_cast<int>(Qt::Key_Down), 0, false, false);
        check(ask.activeRow() == 0, "ask key: ↓ 落到首行");
        ask.handleKey(static_cast<int>(Qt::Key_Down), 0, false, false);
        ask.handleKey(static_cast<int>(Qt::Key_Down), 0, false, false);
        check(ask.activeRow() == 2, "ask key: ↓ 循环到 Other 行");
        ask.handleKey(static_cast<int>(Qt::Key_Up), 0, false, false);
        check(ask.activeRow() == 1, "ask key: ↑ 回到选项行");
        ask.handleKey(static_cast<int>(Qt::Key_Return), 0, false, false);
        check(ask.page() == 1, "ask key: Enter 单选选中并推进");
        ask.handleKey(static_cast<int>(Qt::Key_Escape), 0, false, false);
        check(ask.page() == 0, "ask key: Esc 回上一题");
        ask.handleKey(static_cast<int>(Qt::Key_Escape), 0, false, false);
        check(cancelCount == 1 && ask.submitting(), "ask key: 首题 Esc = 忽略");

        // 回执解析：answers / quiet 终态
        steer::piano::PianoAskResult result;
        const QVariantMap arguments{{QStringLiteral("questions"), questions}};
        const QVariantMap details{
            {QStringLiteral("kind"), QStringLiteral("answers")},
            {QStringLiteral("answers"),
             QVariantList{
                 QVariantMap{{QStringLiteral("kind"), QStringLiteral("option")},
                             {QStringLiteral("labels"), QVariantList{QStringLiteral("PostgreSQL")}},
                             {QStringLiteral("text"), QStringLiteral("沿用 15")}},
                 QVariantMap{
                     {QStringLiteral("kind"), QStringLiteral("option")},
                     {QStringLiteral("labels"),
                      QVariantList{QStringLiteral("增量迁移"), QStringLiteral("双写切换")}}}}}};
        result.setData(arguments, details);
        check(
            !result.quiet() && result.kind() == QLatin1String("answers") &&
                result.statusText() == QStringLiteral("已提交") && result.items().size() == 2 &&
                result.items().first().toMap().value(QStringLiteral("text")).toString() ==
                    QStringLiteral("沿用 15") &&
                result.items().at(1).toMap().value(QStringLiteral("labels")).toList().size() == 2 &&
                result.summary().contains(QStringLiteral("PostgreSQL")) &&
                result.summary().contains(QStringLiteral("等 2 题")),
            "ask result: answers 逐题回执与摘要");
        result.setData(arguments,
                       QVariantMap{{QStringLiteral("kind"), QStringLiteral("cancelled")}});
        check(result.quiet() && result.kind() == QLatin1String("cancelled") &&
                  result.title() == QStringLiteral("提问 · 已跳过") &&
                  result.iconName() == QLatin1String("circle-slash"),
              "ask result: cancelled 安静态");
        result.setData(arguments, QVariantMap{{QStringLiteral("kind"), QStringLiteral("ack")}});
        check(result.quiet() && result.kind() == QLatin1String("ack") &&
                  result.title() == QStringLiteral("提问 · 已让位"),
              "ask result: ack 安静态");
        result.setData(arguments, QVariantMap{});
        check(result.quiet() && result.kind() == QLatin1String("error") &&
                  result.iconName() == QLatin1String("circle-alert"),
              "ask result: 畸形 details 落回未完成态");
        result.setData(arguments, QVariantMap{{QStringLiteral("kind"), QStringLiteral("answers")}});
        check(result.quiet() && result.kind() == QLatin1String("error"),
              "ask result: answers 缺失落回未完成态");
        result.setData(arguments, QVariantMap{{QStringLiteral("kind"), QStringLiteral("answers")},
                                              {QStringLiteral("answers"), QVariantList{}}});
        check(result.quiet() && result.kind() == QLatin1String("error"),
              "ask result: answers 长度不足落回未完成态");
    }
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.setConversationId(QStringLiteral("2"));
        conversation.attach();
        const QVariantMap frame = lastFrame(sink);
        const QVariantList questions{
            QVariantMap{{QStringLiteral("header"), QStringLiteral("存储")},
                        {QStringLiteral("question"), QStringLiteral("数据库选哪一个？")},
                        {QStringLiteral("multiSelect"), false},
                        {QStringLiteral("options"),
                         QVariantList{QVariantMap{
                             {QStringLiteral("label"), QStringLiteral("PostgreSQL")},
                             {QStringLiteral("description"), QStringLiteral("事务成熟")}}}}}};
        const QVariantMap pending{{QStringLiteral("callId"), QStringLiteral("a1")},
                                  {QStringLiteral("taskId"), 7},
                                  {QStringLiteral("questions"), questions},
                                  {QStringLiteral("createdAt"), 1}};
        deliverOk(
            conversation, frame,
            QVariantMap{
                {QStringLiteral("conversation"), QVariantMap{{QStringLiteral("id"), 2}}},
                {QStringLiteral("view"), QVariantMap{{QStringLiteral("conversation"),
                                                      QVariantMap{{QStringLiteral("id"), 2}}},
                                                     {QStringLiteral("entries"), QVariantList{}},
                                                     {QStringLiteral("docs"), QVariantMap{}}}},
                {QStringLiteral("ask"), QVariantMap{{QStringLiteral("pending"), pending}}}});
        auto *ask = conversation.ask();
        check(ask != nullptr && ask->pending() && ask->callId() == QLatin1String("a1"),
              "ask attach: 应答快照落到控制器");
        ask->pickOption(0);
        check(ask->pending() && ask->page() == 0 && ask->previewMode(),
              "ask attach: 单题选中直接进预览");
        ask->submit();
        const QVariantMap answerFrame = lastFrame(sink);
        check(answerFrame.value(QStringLiteral("op")).toString() == QLatin1String("ask.answer") &&
                  answerFrame.value(QStringLiteral("callId")).toString() == QLatin1String("a1") &&
                  answerFrame.value(QStringLiteral("response"))
                          .toMap()
                          .value(QStringLiteral("action"))
                          .toString() == QLatin1String("accept"),
              "ask attach: 提交发 ask.answer op");
        check(ask->submitting(), "ask attach: 提交置 submitting");
        deliverError(conversation, answerFrame, QStringLiteral("Error"), QStringLiteral("bad"));
        check(!ask->submitting(), "ask attach: ask.answer 失败复位 submitting");
        const QVariantMap event{{QStringLiteral("event"), QStringLiteral("ask")},
                                {QStringLiteral("pending"), QVariant()}};
        conversation.handleFrame(event);
        check(!conversation.ask()->pending(), "ask event: pending null 清卡");
    }
    // 录制回放：attach 应答带 ask.pending 时初始快照进入控制器
    {
        QTemporaryFile file;
        check(file.open(), "ask replay: 临时录制文件可写");
        file.write(R"({
          "scenario": "ask",
          "attach": {
            "conversation": {"id": 2},
            "summary": {"title": "录制"},
            "view": {"conversation": {"id": 2}, "entries": [], "docs": {}},
            "ask": {"pending": {
              "callId": "r1", "taskId": 7, "createdAt": 1,
              "questions": [{"header": "存储", "question": "选哪个？", "multiSelect": false,
                "options": [{"label": "PostgreSQL", "description": "事务成熟"}]}]
            }}
          },
          "events": []
        })");
        file.flush();
        steer::piano::PianoConversation conversation;
        check(conversation.loadRecording(QUrl::fromLocalFile(file.fileName())) &&
                  conversation.ask() != nullptr && conversation.ask()->pending() &&
                  conversation.ask()->callId() == QLatin1String("r1"),
              "ask replay: attach.ask 快照落控制器");
    }
    // 未 attach 时提交的 ask.answer 被 attach 失败拒绝：submitting 复位
    {
        steer::piano::PianoConversation conversation;
        FrameSink sink;
        conversation.setTransport(&sink);
        conversation.ask()->setPending(
            QVariantMap{{QStringLiteral("callId"), QStringLiteral("a1")},
                        {QStringLiteral("taskId"), 7},
                        {QStringLiteral("questions"),
                         QVariantList{QVariantMap{
                             {QStringLiteral("header"), QStringLiteral("存储")},
                             {QStringLiteral("question"), QStringLiteral("选哪个？")},
                             {QStringLiteral("multiSelect"), false},
                             {QStringLiteral("options"),
                              QVariantList{QVariantMap{
                                  {QStringLiteral("label"), QStringLiteral("PostgreSQL")},
                                  {QStringLiteral("description"), QStringLiteral("事务成熟")}}}}}}},
                        {QStringLiteral("createdAt"), 1}});
        conversation.ask()->pickOption(0);
        conversation.ask()->submit();
        check(conversation.ask()->submitting(), "ask preAttach: 提交置 submitting");
        conversation.setConversationId(QStringLiteral("9"));
        conversation.attach();
        deliverError(conversation, lastFrame(sink), QStringLiteral("NotFound"),
                     QStringLiteral("no conversation"));
        check(!conversation.ask()->submitting(),
              "ask preAttach: attach 失败拒绝排队请求并复位 submitting");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
