// ThinkingLink headless 回归（P0c，方案 §3 多活会话 / §6 恢复 / §7 背压 resync /
// §8.2 双态 / §11 冻结契约）。QCoreApplication 纯控制台（pty_test 同款，绝不打开
// GUI）；fixtures 为确定性回声/洪水/围栏/粘滞入口（thinking_tests/fixtures/，零网
// 络零 LLM），echo.js 经 harness_qbc_compile 产出 .qbc 做双态事件序列对照。
// 验证：ctest -R thinking_link 或 ./build/thinking_link_test。
#include "ThinkingLink.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTemporaryDir>
#include <QThread>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>

#include <cstdio>
#include <functional>
#include <utility>
#include <vector>

#ifndef STEER_THINKING_BUSINESS_ENTRY
#define STEER_THINKING_BUSINESS_ENTRY ""
#endif
#ifndef STEER_SOURCE_DIR
#define STEER_SOURCE_DIR "."
#endif

namespace {

int g_fail = 0;

void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

QString Serialize(const QVariant &v) {
    return QString::fromUtf8(QJsonDocument::fromVariant(v).toJson(QJsonDocument::Compact));
}

// 事件序列条目：type + payload JSON（当前快照 sessionId 以 @ID 占位替换，双态对照
// 跨运行可比较、事件归属断言不泄漏明文 id）。
struct Step {
    QString type;
    QString payload;
};

// 信号捕获（无 Q_OBJECT：context+lambda 连接即可，不做 moc）。
class LinkHarness : public QObject {
public:
    ThinkingLink link;
    std::vector<Step> steps;
    QList<QVariantList> commandLists;               // commandsReady 序列
    QList<QPair<QString, QVariantList>> fileLists;  // filesReady 序列
    QList<QPair<QString, QVariantList>> snapshots;  // snapshotReady 序列
    QList<QVariantMap> states;                      // stateChanged 序列
    QList<QVariantList> modelLists;                 // modelsReady 序列
    QString sessionId;                              // 最近一次 snapshotReady 的会话 id

    explicit LinkHarness(QObject *parent = nullptr) : QObject(parent) {
        connect(&link, &ThinkingLink::event, this,
                [this](const QString &type, const QVariant &payload) {
                    QString pj = Serialize(payload);
                    if (!sessionId.isEmpty()) pj.replace(sessionId, QStringLiteral("@ID"));
                    steps.push_back(Step{type, pj});
                });
        connect(&link, &ThinkingLink::snapshotReady, this,
                [this](const QString &sid, const QVariant &entries) {
                    sessionId = sid;
                    snapshots.append({sid, entries.toList()});
                });
        connect(&link, &ThinkingLink::commandsReady, this,
                [this](const QVariantList &list) { commandLists.append(list); });
        connect(&link, &ThinkingLink::filesReady, this,
                [this](const QString &query, const QVariantList &list) {
                    fileLists.append({query, list});
                });
        connect(&link, &ThinkingLink::modelsReady, this,
                [this](const QVariantList &list) { modelLists.append(list); });
        connect(&link, &ThinkingLink::stateChanged, this,
                [this](bool busy, bool unread, bool failed) {
                    states.append(QVariantMap{{"busy", busy}, {"unread", unread}, {"failed", failed}});
                });
    }
    void Reset() {
        steps.clear();
        commandLists.clear();
        fileLists.clear();
        snapshots.clear();
    }
};

// 失败诊断：当前捕获的事件步（fail 序列定位用）。
void DumpSteps(const LinkHarness &h, const char *tag) {
    std::printf("  steps[%s]:", tag);
    for (const Step &s : h.steps)
        std::printf(" %s%s", s.type.toUtf8().constData(),
                    s.type == "link_error" ? s.payload.toUtf8().constData() : "");
    std::printf("\n");
}

// 事件循环内轮询（合帧 tick 40ms；超时非零退出即场景失败）。
bool WaitFor(const std::function<bool()> &pred, int timeoutMs) {
    QElapsedTimer t;
    t.start();
    while (!pred() && t.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(5);
    }
    return pred();
}

// 纯 settle：再转一会儿事件循环（异步回执到齐/超时到齐），给取消语义留观测窗。
void Settle(int ms) {
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < ms) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(5);
    }
}

bool HasStep(const LinkHarness &h, const QString &type) {
    for (const Step &s : h.steps)
        if (s.type == type) return true;
    return false;
}

QStringList JsonlLines(const QString &path) {
    QFile f(path);
    QStringList lines;
    if (!f.open(QIODevice::ReadOnly | QIODevice::Text)) return lines;
    const QByteArray raw = f.readAll();
    for (const QByteArray &b : raw.split('\n')) {
        const QString line = QString::fromUtf8(b).trimmed();
        if (!line.isEmpty()) lines << line;
    }
    return lines;
}

QByteArray FileBytes(const QString &path) {
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly)) return {};
    return f.readAll();
}

QString SessionPath(const QString &root, const QString &id) {
    return root + QStringLiteral("/.steer/thinking/sessions/") + id + QStringLiteral(".jsonl");
}

void MakeTree(const QString &root) {
    QDir().mkpath(root + QStringLiteral("/sub"));
    QFile a1(root + QStringLiteral("/a1.txt"));
    if (!a1.open(QIODevice::WriteOnly | QIODevice::Truncate))
        qFatal("MakeTree: open a1 failed");
    QFile a2(root + QStringLiteral("/a2.txt"));
    if (!a2.open(QIODevice::WriteOnly | QIODevice::Truncate))
        qFatal("MakeTree: open a2 failed");
    QFile b1(root + QStringLiteral("/sub/b1.txt"));
    if (!b1.open(QIODevice::WriteOnly | QIODevice::Truncate))
        qFatal("MakeTree: open b1 failed");
}

// ① echo 一轮 + 恢复演练（item 6）：close → 同 id 重 open → 快照与 JSONL 逐行一致；
// append-only：重开不重写、续 turn 只追加。
void ScenarioEchoAndRecovery(const QString &entry) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    h.link.open(QString(), root);
    const QString sid = h.sessionId;
    Check(!sid.isEmpty(), "echo.session_id_minted");
    Check(h.snapshots.size() == 1 && h.snapshots.front().second.isEmpty(),
          "echo.new_session_empty_snapshot");
    Check(h.link.activeSessions() == 1, "echo.session_active");

    h.link.sendUser(QStringLiteral("hi1"), QVariant());
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000), "echo.agent_end_seen");
    if (!HasStep(h, "agent_end")) DumpSteps(h, "echo");
    // 事件序列：agent_start / message_start / message_update（两 delta 合帧为一）/
    // message_end / agent_end。
    QStringList types;
    for (const Step &s : h.steps) types << s.type;
    Check(types.join(',') == "agent_start,message_start,message_update,message_end,agent_end",
          "echo.event_sequence");
    const QString path = SessionPath(root, sid);
    const QStringList lines = JsonlLines(path);
    Check(lines.size() == 2, "echo.jsonl_two_rows");

    const QByteArray before = FileBytes(path);
    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 10000), "recovery.slot_swept");
    Check(FileBytes(path) == before, "recovery.append_only_on_close");

    // 重 open 同 id：快照 entries 与落盘 JSONL 逐行一致（rowSeq 连续、内容一致）。
    h.Reset();
    h.link.open(sid, root);
    Check(h.snapshots.size() == 1 && h.snapshots.front().first == sid, "recovery.snapshot_for_id");
    const QVariantList entries = h.snapshots.front().second;
    bool rowsMatch = entries.size() == 2;
    for (qsizetype i = 0; rowsMatch && i < entries.size(); ++i) {
        const QVariantMap e = entries[static_cast<int>(i)].toMap();
        if (e.value("rowSeq").toLongLong() != static_cast<qlonglong>(i)) rowsMatch = false;
        // 语义比较（快照经 QVariant 往返，键序与原始 JSONL 行可能重排）。
        QVariantMap withoutSeq = e;
        withoutSeq.remove(QStringLiteral("rowSeq"));
        const QJsonDocument lineDoc = QJsonDocument::fromJson(
            lines[static_cast<qsizetype>(i)].toUtf8());
        if (lineDoc.object().toVariantMap() != withoutSeq) rowsMatch = false;
    }
    Check(rowsMatch, "recovery.snapshot_matches_jsonl");
    Check(FileBytes(path) == before, "recovery.append_only_on_reopen");

    // 恢复后续 turn：只追加（旧行字节级不变）。
    h.Reset();
    h.link.sendUser(QStringLiteral("hi2"), QVariant());
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000), "recovery.second_turn");
    const QStringList lines2 = JsonlLines(path);
    Check(lines2.size() == 4, "recovery.grew_by_two");
    const QByteArray after = FileBytes(path);
    Check(after.left(before.size()) == before, "recovery.prefix_untouched");
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 10000);
}

// ② 双态对照（item 2）：同一 fixture 的 .js 与 .qbc 入口，事件序列逐条一致。
std::vector<Step> RunEchoScenario(const QString &entry, QTemporaryDir &dir) {
    const QString root = dir.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    h.link.open(QString(), root);
    h.link.sendUser(QStringLiteral("parity"), QVariant());
    WaitFor([&] { return HasStep(h, "agent_end"); }, 10000);
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 10000);
    return h.steps;
}

// ③ resync 演练（item 5）：背压丢 delta → UI 断档 → 重 open 快照与全量归约一致。
void ScenarioResync(const QString &entry) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    h.link.open(QString(), root);
    const QString sid = h.sessionId;
    h.link.sendUser(QStringLiteral("flood"), QVariant());
    // 帽触发确定性：阻塞主线程 drain 2.5s，让 worker 洪泛在無消费下积过 4096。
    // 不阻塞时帽触发依赖 emit 速率 vs 40ms drain 速率（Debug 慢 emit 被 drain
    // 追平 → 帽永不触发）——跨构建配置的速率敏感是原 flake 根因。
    QThread::msleep(2500);
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000), "resync.agent_end_seen");
    // 背压告警到达：5000 delta > 帽 4096，丢增量保状态事件（方案 §7）。
    Check(HasStep(h, "backpressure"), "resync.backpressure_reported");

    // 断档 resync：重 open → 快照 = JSONL 全量（2 行），行序/内容与全量事件归约一致
    //（message_end 携全文，快照 assistant 行 text == 归约文本）。
    h.Reset();
    h.link.open(sid, root);
    Check(h.snapshots.size() == 1, "resync.snapshot_reattached");
    const QVariantList entries = h.snapshots.front().second;
    bool deterministic = entries.size() == 2;
    if (deterministic) {
        const QVariantMap row0 = entries[0].toMap();
        const QVariantMap row1 = entries[1].toMap();
        deterministic = row0.value("rowSeq").toLongLong() == 0 &&
                        row1.value("rowSeq").toLongLong() == 1 &&
                        row0.value("text").toString() == QStringLiteral("flood") &&
                        row1.value("text").toString() == QStringLiteral("flood");
    }
    Check(deterministic, "resync.rows_deterministic");
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 10000);
}

// ④ 多活会话 + root 路由（item 3）：两会话不同 workspaceRoot 并存，写目标各落
// 各自 root（围栏端到端），事件归属不串（agent_start payload.session 占位）。
void ScenarioMultiSessionRootFence(const QString &entry) {
    QTemporaryDir dirA;
    QTemporaryDir dirB;
    const QString rootA = dirA.path();
    const QString rootB = dirB.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    h.link.open(QString(), rootA);
    const QString idA = h.sessionId;
    h.link.open(QString(), rootB);
    const QString idB = h.sessionId;
    Check(h.link.activeSessions() == 2, "multi.two_slots");
    const QString sessionAnon = QStringLiteral("{\"session\":\"@ID\"}");

    // 活跃是 B：写 probe.txt 必须落 B（会话 worker 线程绑定路由），A 的 root 不动。
    h.Reset();
    h.link.sendUser(QStringLiteral("p"), QVariant());
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000), "multi.turn_in_B");
    if (!HasStep(h, "agent_end")) {
        DumpSteps(h, "multi_B");
        Settle(2000);  // 给迟到事件/扫除留窗，再观察槽位状态
        std::printf("  multi_B.sessions=%d\n", h.link.activeSessions());
        DumpSteps(h, "multi_B_settled");
    }
    bool attributionB = true;
    for (const Step &s : h.steps)
        if (s.type == "agent_start" && s.payload != sessionAnon) {
            attributionB = false;
        }
    Check(attributionB, "multi.events_attributed_to_B");
    Check(QFile::exists(rootB + QStringLiteral("/probe.txt")), "multi.fenced_write_in_B");
    Check(!QFile::exists(rootA + QStringLiteral("/probe.txt")), "multi.no_leak_into_A");
    Check(JsonlLines(SessionPath(rootA, idA)).isEmpty(), "multi.A_jsonl_untouched");
    Check(JsonlLines(SessionPath(rootB, idB)).size() == 1, "multi.B_jsonl_written");

    // 切回 A（重绑定 resync）→ 写落 A；B 侧文件字节不动（互不干扰）。
    const QByteArray probeB = FileBytes(rootB + QStringLiteral("/probe.txt"));
    h.Reset();
    h.link.open(idA, rootA);
    Check(h.snapshots.size() == 1 && h.snapshots.front().first == idA, "multi.rebind_A_snapshot");
    h.link.sendUser(QStringLiteral("q"), QVariant());
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000), "multi.turn_in_A");
    bool attributionA = true;
    for (const Step &s : h.steps)
        if (s.type == "agent_start" && s.payload != sessionAnon) attributionA = false;
    Check(attributionA, "multi.events_attributed_to_A");
    Check(QFile::exists(rootA + QStringLiteral("/probe.txt")), "multi.fenced_write_in_A");
    Check(FileBytes(rootB + QStringLiteral("/probe.txt")) == probeB, "multi.B_untouched");

    h.link.close();  // 收尾 active（A）
    Check(WaitFor([&] { return h.link.activeSessions() == 1; }, 10000), "multi.A_closed_B_kept");
    // B 仍在途：重 open B（后台会话重绑定）并收尾。
    h.link.open(idB, rootB);
    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 10000), "multi.all_closed");
}

// ⑤ HotReload drain（item 4）：在途会话先 drain（自然落定）再切入口代际；新会话
// 首事件携新代际标记；旧会话事件不串代。强释分支：stubborn 入口永不落定 → 有界强释。
void ScenarioHotReloadDrain(const QString &entryA, const QString &entryV2, const QString &stubborn) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entryA.toUtf8());
    h.link.open(QString(), root);
    const QString idOld = h.sessionId;
    h.link.sendUser(QStringLiteral("x1"), QVariant());
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000), "reload.pre_drain_turn_done");
    const qsizetype preCount = static_cast<qsizetype>(h.steps.size());

    h.link.reloadEntry(entryV2);
    Check(h.link.activeSessions() == 0, "reload.drained_before_switch");
    Check(static_cast<qsizetype>(h.steps.size()) == preCount, "reload.no_events_after_drain");

    h.Reset();
    h.link.open(QString(), root);
    const QString idNew = h.sessionId;
    Check(idNew != idOld, "reload.new_session_id");
    Check(WaitFor([&] { return HasStep(h, "entry_version"); }, 10000),
          "reload.new_generation_marker");
    bool v2First = !h.steps.empty() && h.steps.front().type == "entry_version" &&
                   h.steps.front().payload.contains(QStringLiteral("\"version\":2"));
    Check(v2First, "reload.generation_first_event");
    bool noOldLeak = true;
    for (const Step &s : h.steps)
        if (s.payload.contains(idOld)) noOldLeak = false;
    Check(noOldLeak, "reload.no_stale_session_leak");
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 10000);

    // 强释分支：stubborn 永不落定，reloadEntry 在宽限内强释（有界阻塞）。
    QElapsedTimer wall;
    wall.start();
    LinkHarness h2;
    qputenv("STEER_THINKING_ENTRY", stubborn.toUtf8());
    h2.link.open(QString(), root);
    h2.link.sendUser(QStringLiteral("go"), QVariant());
    Check(WaitFor([&] { return HasStep(h2, "agent_start"); }, 10000), "reload.stubborn_busy");
    h2.link.reloadEntry(entryV2);
    Check(h2.link.activeSessions() == 0, "reload.forced_cleared");
    Check(wall.elapsed() < 30000, "reload.forced_bounded");
    // 强释后状态归零（stateChanged 最后落 (false,false,false)）。
    Check(!h2.states.isEmpty() && !h2.states.back().value("busy").toBool() &&
              !h2.states.back().value("unread").toBool() &&
              !h2.states.back().value("failed").toBool(),
          "reload.state_reset");
}

// ⑥ requestCommands 对齐业务广告命令面（item 7）：本地五条立即回；业务
// get_commands 应答（agent.ts advertisedCommands）合并去重后补发。
void ScenarioCommands(const QString &businessEntry) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    qunsetenv("STEER_THINKING_ENTRY");  // 落到编译期默认 = business/agent.js
    Check(QFile::exists(businessEntry), "commands.business_entry_exists");
    h.link.open(QString(), root);
    h.link.requestCommands();
    Check(h.commandLists.size() == 1, "commands.local_immediate");
    if (!h.commandLists.isEmpty()) {
        QStringList names;
        for (const QVariant &c : h.commandLists.front())
            names << c.toMap().value("name").toString();
        Check(names.join(',') == "compact,model,fork,rename,export", "commands.local_five");
    }
    Check(WaitFor([&] { return h.commandLists.size() >= 2; }, 15000), "commands.business_reply");
    if (h.commandLists.size() >= 2) {
        QStringList merged;
        for (const QVariant &c : h.commandLists.back()) merged << c.toMap().value("name").toString();
        // 合并面 = 本地五条 ∪ 业务广告（compact/model/fork 已在本地 → 并集仍五条；
        // 业务回执链路 get_commands → commands 事件 → 合并去重必须打通）。
        Check(merged.join(',') == "compact,model,fork,rename,export", "commands.merged_dedup");
    }
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 15000);
}

// ⑦ requestFiles 异步化 + 取消代际（item 1）：无会话空清单照回；池线程遍历、
// queued 回主线程；旧 query 被新 query 取代（同栈连发，旧结果必弃）；递归命中。
void ScenarioFilesAsync(const QString &entry) {
    LinkHarness h;
    h.link.requestFiles(QStringLiteral("x"));
    Check(h.fileLists.size() == 1 && h.fileLists.front().second.isEmpty(), "files.empty_reply");

    QTemporaryDir dir;
    const QString root = dir.path();
    MakeTree(root);
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    h.link.open(QString(), root);
    h.Reset();
    h.link.requestFiles(QStringLiteral("a"));
    h.link.requestFiles(QStringLiteral("b"));  // 同栈连发：旧 query 代际取消
    Check(WaitFor([&] { return h.fileLists.size() >= 1; }, 10000), "files.async_reply");
    Settle(500);  // 给旧 query 的（应被取消的）回执留观测窗
    bool onlyB = true;
    bool hasB1 = false;
    for (const auto &f : h.fileLists) {
        if (f.first == "a") onlyB = false;  // 旧 query 必被取消，不落地
        if (f.first == "b")
            for (const QVariant &item : f.second)
                if (item.toMap().value("path").toString().endsWith(QStringLiteral("b1.txt")))
                    hasB1 = true;
    }
    Check(onlyB, "files.stale_query_canceled");
    Check(hasB1, "files.recursive_hit");
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 10000);
}

// ⑧ queue 面板（P3-H，契约外运维面）：requestQueue → dispatch queue_list →
// queue 事件 → queueReady。空闲态空清单照回（接线端到端打通）；空闲态编辑/摘除
// 被业务拒绝（idle_no_run），不产生快照、不悬空。
void ScenarioQueue(const QString &businessEntry) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    QList<QVariantList> queueLists;
    QObject::connect(&h.link, &ThinkingLink::queueReady, &h,
                     [&](const QVariantList &list) { queueLists.append(list); });
    qunsetenv("STEER_THINKING_ENTRY");  // 落到编译期默认 = business/agent.js
    Check(QFile::exists(businessEntry), "queue.business_entry_exists");
    h.link.open(QString(), root);
    h.link.requestQueue();
    Check(WaitFor([&] { return queueLists.size() >= 1; }, 15000), "queue.idle_snapshot_reply");
    if (!queueLists.isEmpty())
        Check(queueLists.back().isEmpty(), "queue.idle_items_empty");
    h.link.queueEdit(QStringLiteral("q1"), QStringLiteral("x"));
    h.link.queueRemove(QStringLiteral("q1"));
    Settle(800);
    Check(queueLists.size() == 1, "queue.idle_mutations_rejected_without_snapshot");
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 15000);
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);

    const QString srcDir = QLatin1String(STEER_SOURCE_DIR);
    const QString fixtureSrc = srcDir + QStringLiteral("/src/backend/thinking_tests/fixtures");
    const QString appDir = QCoreApplication::applicationDirPath();
    const QString fixtureOut = appDir + QStringLiteral("/thinking_fixtures");
    const QString echoJs = fixtureSrc + QStringLiteral("/echo.js");
    const QString echoQbc = fixtureOut + QStringLiteral("/echo.qbc");
    const QString floodJs = fixtureSrc + QStringLiteral("/flood.js");
    const QString fenceJs = fixtureSrc + QStringLiteral("/fence.js");
    const QString v2Js = fixtureSrc + QStringLiteral("/v2.js");
    const QString stubbornJs = fixtureSrc + QStringLiteral("/stubborn.js");
    const QString businessEntry = QLatin1String(STEER_THINKING_BUSINESS_ENTRY);

    Check(QFile::exists(echoJs) && QFile::exists(floodJs) && QFile::exists(fenceJs) &&
              QFile::exists(v2Js) && QFile::exists(stubbornJs),
          "fixtures_present");
    Check(QFile::exists(echoQbc), "fixture_qbc_compiled");

    // ⑦ requestFiles 异步 + 取消（不依赖 echo fixture 语义）。
    ScenarioFilesAsync(fenceJs);

    // ② 双态对照：.js 与 .qbc 入口事件序列逐条一致。
    {
        QTemporaryDir js;
        QTemporaryDir qbc;
        const auto jsSteps = RunEchoScenario(echoJs, js);
        const auto qbcSteps = RunEchoScenario(echoQbc, qbc);
        Check(jsSteps.size() == 5 && qbcSteps.size() == 5, "qbc_parity.both_ran_five_events");
        bool parity = jsSteps.size() == qbcSteps.size() && !qbcSteps.empty();
        if (parity) {
            for (size_t i = 0; i < jsSteps.size(); ++i)
                if (jsSteps[i].type != qbcSteps[i].type || jsSteps[i].payload != qbcSteps[i].payload)
                    parity = false;
        }
        Check(parity, "qbc_parity.event_sequences_identical");
    }

    // ① echo 一轮 + 恢复演练（append-only）。
    ScenarioEchoAndRecovery(echoJs);

    // ③ resync（背压 → 断档 → 快照一致）；④ 多活会话 root 围栏；
    // ⑤ HotReload drain（自然 + 强释）；⑥ 命令面对齐。
    ScenarioResync(floodJs);
    ScenarioMultiSessionRootFence(fenceJs);
    ScenarioHotReloadDrain(echoJs, v2Js, stubbornJs);
    ScenarioCommands(businessEntry);

    // ⑧ queue 面板命令回流（queue_list 空闲回环）。
    ScenarioQueue(businessEntry);

    // ⑨ 真实 Pi 配置读面（守卫：本机存在 ~/.pi/agent/models.json 才跑；只读）。
    //    真机缺陷收口断言：requestModels 经 read-only 围栏真读非空清单。
    {
        const QString realModels = QDir::homePath() + QStringLiteral("/.pi/agent/models.json");
        if (QFile::exists(realModels)) {
            LinkHarness h;
            h.link.requestModels();
            Check(WaitFor([&] { return !h.modelLists.isEmpty(); }, 5000),
                  "real_pi_models.ready");
            Check(!h.modelLists.isEmpty() && !h.modelLists.front().isEmpty(),
                  "real_pi_models.nonempty");
        } else {
            std::printf("SKIP real_pi_models (no ~/.pi/agent/models.json)\n");
        }
    }

    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
