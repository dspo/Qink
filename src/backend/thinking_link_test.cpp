// ThinkingLink headless 回归（P0c，方案 §3 多活会话 / §6 恢复 / §7 背压 resync /
// §8.2 双态 / §11 冻结契约）。QCoreApplication 纯控制台（pty_test 同款，绝不打开
// GUI）；fixtures 为确定性回声/洪水/围栏/粘滞入口（thinking_tests/fixtures/，零网
// 络零 LLM），echo.js 经 harness_qbc_compile 产出 .qbc 做双态事件序列对照。
// 验证：ctest -R thinking_link 或 ./build/thinking_link_test。
#include <sqlite3.h>

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSysInfo>
#include <QTemporaryDir>
#include <QThread>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>
#include <algorithm>
#include <cstdio>
#include <functional>
#include <utility>
#include <vector>

#include "ThinkingLink.h"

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
    QString sessionId;                              // 最近一次 snapshotReady 的会话 id

    explicit LinkHarness(QObject *parent = nullptr) : QObject(parent) {
        connect(&link, &ThinkingLink::sessionEvent, this,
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
        connect(
            &link, &ThinkingLink::stateChanged, this, [this](bool busy, bool unread, bool failed) {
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

// quotes 夹具（UI 篇 §10 schema 一条）：供带图/无图命令 JSON 对照。
QVariantMap kQuoteFixture() {
    return QVariantMap{
        {QStringLiteral("text"), QStringLiteral("quoted")},
        {QStringLiteral("source"), QVariantMap{{QStringLiteral("rowId"), QStringLiteral("u1")}}}};
}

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
    return std::ranges::any_of(h.steps, [&](const Step &s) { return s.type == type; });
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

// 环境变量作用域守卫：构造时快照原值，析构还原（STEER_*/OPENCODE_* 测试隔离不泄漏）。
class ScopedEnv {
public:
    explicit ScopedEnv(const char *key) : m_key(key) {
        if (qEnvironmentVariableIsSet(key)) {
            m_hadValue = true;
            m_oldValue = qgetenv(key);
        }
    }
    ~ScopedEnv() {
        if (m_hadValue)
            qputenv(m_key, m_oldValue);
        else
            qunsetenv(m_key);
    }
    ScopedEnv(const ScopedEnv &) = delete;
    ScopedEnv &operator=(const ScopedEnv &) = delete;
    void set(const QString &value) { qputenv(m_key, value.toUtf8()); }
    void unset() { qunsetenv(m_key); }

private:
    const char *m_key;
    bool m_hadValue = false;
    QByteArray m_oldValue;
};

bool WriteTextFile(const QString &path, const QByteArray &data) {
    QDir().mkpath(QFileInfo(path).absolutePath());
    QFile f(path);
    if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
    return f.write(data) == data.size();
}

bool MakeExecutable(const QString &path) {
    return QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner |
                                           QFileDevice::ExeOwner | QFileDevice::ReadGroup |
                                           QFileDevice::ExeGroup | QFileDevice::ReadOther |
                                           QFileDevice::ExeOther);
}

// zu models --json 夹具：两行 NDJSON（alpha/anthropic-messages 命中；beta/未知 api 被过滤）。
bool WriteZuFixture(const QString &path) {
    static const char kScript[] =
        "#!/bin/sh\n"
        "printf '%s\\n' '{\"type\":\"model\",\"provider\":\"alpha\",\"providerName\":\"Alpha\","
        "\"model\":\"a-1\",\"modelName\":\"A1\",\"api\":\"anthropic-messages\","
        "\"badge\":\"api-key\"}'\n"
        "printf '%s\\n' '{\"type\":\"model\",\"provider\":\"beta\",\"providerName\":\"Beta\","
        "\"model\":\"b-1\",\"modelName\":\"B1\",\"api\":\"google-generative-ai\","
        "\"badge\":\"not-logged-in\"}'\n";
    return WriteTextFile(path, QByteArray(kScript)) && MakeExecutable(path);
}

bool WritePiFixture(const QString &piDir) {
    const QByteArray models = R"({
  "providers": {
    "alpha": {
      "name": "Alpha",
      "api": "anthropic-messages",
      "baseUrl": "https://alpha.invalid",
      "models": [
        { "id": "a-1", "name": "A1", "contextWindow": 200000, "reasoning": true }
      ]
    },
    "beta": {
      "name": "Beta",
      "api": "google-generative-ai",
      "baseUrl": "https://beta.invalid",
      "models": [
        { "id": "b-1", "name": "B1", "contextWindow": 128000 }
      ]
    }
  }
})";
    bool ok = WriteTextFile(piDir + QStringLiteral("/models.json"), models);
    ok = WriteTextFile(piDir + QStringLiteral("/auth.json"),
                       R"({"alpha":{"type":"api_key","key":"fixture-key"}})") &&
         ok;
    ok = WriteTextFile(piDir + QStringLiteral("/settings.json"),
                       R"({"defaultProvider":"alpha","defaultModel":"a-1"})") &&
         ok;
    ok = WriteTextFile(piDir + QStringLiteral("/models-store.json"), "{}") && ok;
    return ok;
}

bool WriteOpencodeCacheFixture(const QString &cachePath) {
    static const char kCache[] = R"({
  "version": 1,
  "fetchedAt": "2026-01-01T00:00:00.000Z",
  "items": [
    {"provider":"opencode-go","id":"fixture-model","name":"Fixture Model",
     "contextWindow":128000,"reasoning":false,"hasKey":true,"current":false}
  ],
  "routes": {
    "opencode-go/fixture-model": {
      "model":"fixture-model",
      "baseUrl":"https://opencode.invalid/v1",
      "wire":"anthropic-messages",
      "auth":"bearer",
      "credential":"opencode-go",
      "sessionHeader":true,
      "headers":["user-agent: thinkingjs/1.0"],
      "contextWindow":128000
    }
  }
})";
    return WriteTextFile(cachePath, QByteArray(kCache));
}

// OpenCode 凭证库 fixture（与生产同构：SQLite credential 表 + oauth 行，value 为
// opencode v2 形状）。写路径用 sqlite3 C API（vcpkg 端口，与 harness 同依赖）。
bool WriteOpencodeDbFixture(const QString &dbPath, const QString &integrationId) {
    if (!QDir().mkpath(QFileInfo(dbPath).absolutePath())) return false;
    sqlite3 *raw = nullptr;
    if (sqlite3_open_v2(dbPath.toUtf8().constData(), &raw,
                        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nullptr) != SQLITE_OK) {
        sqlite3_close(raw);
        return false;
    }
    bool ok = true;
    char *err = nullptr;
    ok = ok && sqlite3_exec(raw,
                            "CREATE TABLE IF NOT EXISTS credential ("
                            "id text PRIMARY KEY,"
                            "integration_id text,"
                            "label text NOT NULL,"
                            "value text NOT NULL,"
                            "connector_id text,"
                            "method_id text,"
                            "active integer,"
                            "time_created integer NOT NULL,"
                            "time_updated integer NOT NULL)",
                            nullptr, nullptr, &err) == SQLITE_OK;
    if (ok) {
        sqlite3_stmt *stmt = nullptr;
        ok = sqlite3_prepare_v2(
                 raw,
                 "INSERT INTO credential (id, integration_id, label, value, active,"
                 " time_created, time_updated) VALUES (?1, ?2, 'fixture', ?3, 1, ?4, ?4)",
                 -1, &stmt, nullptr) == SQLITE_OK;
        const QByteArray value =
            (QStringLiteral(
                 R"({"type":"oauth","methodID":"device","refresh":"fixture-refresh","access":"fixture-access",)") +
             QStringLiteral(
                 R"("expires":4102444800000,"metadata":{"email":"fixture@example.com","orgName":"Fixture Org"}})"))
                .toUtf8();
        const QByteArray id = (QStringLiteral("cred_fixture_") + integrationId).toUtf8();
        ok = ok && sqlite3_bind_text(stmt, 1, id.constData(), -1, SQLITE_TRANSIENT) == SQLITE_OK &&
             sqlite3_bind_text(stmt, 2, integrationId.toUtf8().constData(), -1, SQLITE_TRANSIENT) ==
                 SQLITE_OK &&
             sqlite3_bind_text(stmt, 3, value.constData(), -1, SQLITE_TRANSIENT) == SQLITE_OK &&
             sqlite3_bind_int64(stmt, 4, 1700000000000LL) == SQLITE_OK;
        ok = ok && sqlite3_step(stmt) == SQLITE_DONE;
        sqlite3_finalize(stmt);
    }
    sqlite3_free(err);
    sqlite3_close(raw);
    return ok;
}

QString SessionPath(const QString &root, const QString &id) {
    return root + QStringLiteral("/.steer/thinking/sessions/") + id + QStringLiteral(".jsonl");
}

void MakeTree(const QString &root) {
    QDir().mkpath(root + QStringLiteral("/sub"));
    QFile a1(root + QStringLiteral("/a1.txt"));
    if (!a1.open(QIODevice::WriteOnly | QIODevice::Truncate)) qFatal("MakeTree: open a1 failed");
    QFile a2(root + QStringLiteral("/a2.txt"));
    if (!a2.open(QIODevice::WriteOnly | QIODevice::Truncate)) qFatal("MakeTree: open a2 failed");
    QFile b1(root + QStringLiteral("/sub/b1.txt"));
    if (!b1.open(QIODevice::WriteOnly | QIODevice::Truncate)) qFatal("MakeTree: open b1 failed");
}

// ⓪ 会话目录首建（真机审查回归）：root 下无 .steer/thinking/sessions 时 open
// 即建目录——jsonl::Append 只 O_CREAT 不建父目录，缺目录时首条落盘 fatal、
// 转录空挂错误横幅的根因守卫。
void ScenarioSessionsDirCreated(const QString &entry) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    h.link.open(QString(), root);
    Check(QDir(root + QStringLiteral("/.steer/thinking/sessions")).exists(),
          "sessions_dir.autocreated_on_open");
    h.link.sendUser(QStringLiteral("hi"), QVariant());
    Check(WaitFor([&] { return HasStep(h, "agent_end"); }, 10000),
          "sessions_dir.first_turn_settles");
    Check(!HasStep(h, "fatal"), "sessions_dir.no_fatal");

    // 评审 A2：mkpath 必败根下 failed 必须经 stateChanged 可达（入槽/置
    // active 先于失败发射），link_error 在事件步可见，不被静默吞。
    // 五轮评审 minor3：判据改「.steer 预置同名文件占位」——只读权限判据
    // 平台依赖（Linux root 忽略权限、Windows 只读属性不挡 mkdir）
    QTemporaryDir roDir;
    const QString roRoot = roDir.path();
    QFile blocker(roRoot + QStringLiteral("/.steer"));
    Check(blocker.open(QIODevice::WriteOnly), "sessions_dir.blocker_file_created");
    blocker.close();
    LinkHarness h2;
    h2.link.open(QString(), roRoot);
    bool failedSeen = false;
    for (const QVariantMap &st : h2.states)
        if (st.value("failed").toBool()) failedSeen = true;
    Check(failedSeen, "sessions_dir.mkpath_blocked_failed_visible");
    Check(HasStep(h2, "link_error"), "sessions_dir.mkpath_blocked_link_error");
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
    // 事件序列：agent_start / user（fix6 随落盘发行的实时 user 行，与真业务同词汇）/
    // message_start / message_update（两 delta 合帧为一）/ message_end / agent_end。
    // 评审 N-7：该 fixture 只验证链路（事件传输/合帧/落盘/恢复），不验证轮归约
    //——echo 无 turn_start/turn_end（真实业务的轮序与归约见 qmltest production
    // 序用例与 ThinkingChannel 组）。
    QStringList types;
    for (const Step &s : h.steps) types << s.type;
    Check(types.join(',') == "agent_start,user,message_start,message_update,message_end,agent_end",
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
        const QJsonDocument lineDoc = QJsonDocument::fromJson(lines[i].toUtf8());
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

// 端点探针：某张 sheet 的视角——只连自己的端点，记录到达的事件/三态/队列快照。
class EndpointProbe : public QObject {
public:
    QList<Step> steps;
    QList<QVariantMap> states;
    QList<QVariantList> queues;
    QList<QVariantList> snapshots;
    QList<QString> timeline;  // 到达序："snap" / "ev:<type>"（时序断言用）
    int files = 0;

    explicit EndpointProbe(ThinkingSession *session, QObject *parent = nullptr) : QObject(parent) {
        // `event` 与 QObject::event 重载同名：以目标类型初始化成员指针消歧
        void (ThinkingSession::*eventSignal)(const QString &, const QVariant &) =
            &ThinkingSession::event;
        connect(session, eventSignal, this, [this](const QString &type, const QVariant &payload) {
            steps.push_back(Step{type, Serialize(payload)});
            timeline.append(QStringLiteral("ev:") + type);
        });
        connect(
            session, &ThinkingSession::stateChanged, this,
            [this](bool busy, bool unread, bool failed) {
                states.append(QVariantMap{{"busy", busy}, {"unread", unread}, {"failed", failed}});
            });
        connect(session, &ThinkingSession::queueReady, this,
                [this](const QVariantList &list) { queues.append(list); });
        connect(session, &ThinkingSession::snapshotReady, this,
                [this](const QString &, const QVariant &entries) {
                    snapshots.append(entries.toList());
                    timeline.append(QStringLiteral("snap"));
                });
        connect(session, &ThinkingSession::filesReady, this,
                [this](const QString &, const QVariantList &) { ++files; });
    }
    [[nodiscard]] int Count(const QString &type) const {
        return static_cast<int>(
            std::ranges::count_if(steps, [&](const Step &s) { return s.type == type; }));
    }
    [[nodiscard]] bool UnreadSeen() const {
        return std::ranges::any_of(states,
                                   [](const QVariantMap &s) { return s.value("unread").toBool(); });
    }
    [[nodiscard]] bool LastUnread() const {
        return !states.isEmpty() && states.back().value("unread").toBool();
    }
    // 全部 agent_start 的 payload.session 都是指定会话
    [[nodiscard]] bool AllAgentStartFrom(const QString &id) const {
        return std::ranges::all_of(steps, [&](const Step &s) {
            return s.type != "agent_start" || QJsonDocument::fromJson(s.payload.toUtf8())
                                                      .object()
                                                      .value("session")
                                                      .toString() == id;
        });
    }
};

// ④' 每会话端点隔离（thinking 对话串台回归）：两张 sheet 各持一个端点（attach），
// 遗留目标（最后 attach 的会话）在 B，但 A 端点发送 → 落 A 的 JSONL/root，事件与
// 三态只到 A（B 零到达）；B 端点发送亦然。B 不可见时收尾 → B 的三态带 unread，
// 可见后清；A 端点 forceClose 只回收 A（B 仍在途且可收发）；A 端点此后再发送 =
// 同 id 重开续写同一 JSONL；attach 同 id 幂等返回同一端点。
void ScenarioEndpointIsolation(const QString &entry) {
    QTemporaryDir dirA;
    QTemporaryDir dirB;
    const QString rootA = dirA.path();
    const QString rootB = dirB.path();
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    ThinkingSession *a = h.link.attach(QString(), rootA);
    ThinkingSession *b = h.link.attach(QString(), rootB);
    Check(a != nullptr && b != nullptr && a != b, "iso.two_distinct_endpoints");
    const QString idA = a->sessionId();
    const QString idB = b->sessionId();
    Check(!idA.isEmpty() && idA != idB, "iso.minted_distinct_ids");
    Check(a->property("sessionId").toString() == idA, "iso.sessionId_property");
    Check(h.link.activeSessions() == 2, "iso.two_slots");
    Check(h.link.legacyTargetId() == idB, "iso.legacy_target_is_last_attach");
    EndpointProbe pa(a);
    EndpointProbe pb(b);
    // attach 自身不投递（sheet 在下一轮事件循环调 requestSnapshot）：此处同步补一次
    Check(pa.snapshots.isEmpty(), "iso.attach_emits_nothing");
    a->requestSnapshot();
    b->requestSnapshot();
    Check(pa.snapshots.size() == 1 && pa.snapshots.front().isEmpty(), "iso.snapshot_on_request");

    // A 端点发送（遗留目标是 B）：事件/三态只到 A；A 的 JSONL 落盘，B 的不动。
    a->sendUser(QStringLiteral("hello-A"), QVariant());
    Check(WaitFor([&] { return pa.Count("agent_end") == 1; }, 10000), "iso.A_turn_done");
    Check(pa.Count("agent_start") == 1 && pa.AllAgentStartFrom(idA), "iso.A_events_from_A");
    Check(pb.steps.isEmpty(), "iso.B_receives_nothing_of_A");
    Check(JsonlLines(SessionPath(rootA, idA)).size() == 1, "iso.A_jsonl_one_row");
    Check(JsonlLines(SessionPath(rootB, idB)).isEmpty(), "iso.B_jsonl_untouched");
    Check(!QFile::exists(rootB + QStringLiteral("/probe.txt")), "iso.B_root_untouched");
    bool busyA = false;
    bool busyGoneA = false;
    for (const QVariantMap &st : std::as_const(pa.states)) {
        if (st.value("busy").toBool())
            busyA = true;
        else if (busyA)
            busyGoneA = true;
    }
    Check(busyA && busyGoneA, "iso.A_state_busy_true_then_false");
    Check(std::ranges::all_of(pb.states,
                              [](const QVariantMap &st) {
                                  return !st.value("busy").toBool() && !st.value("unread").toBool();
                              }),
          "iso.B_state_untouched_by_A");
    Check(h.link.legacyTargetId() == idB, "iso.legacy_target_unchanged_by_A_send");

    // B 不可见时收尾：B 的三态带 unread；可见后清。
    b->notifyShown(false);
    b->sendUser(QStringLiteral("hello-B"), QVariant());
    Check(WaitFor([&] { return pb.Count("agent_end") == 1; }, 10000), "iso.B_turn_done");
    Check(pb.Count("agent_start") == 1 && pb.AllAgentStartFrom(idB), "iso.B_events_from_B");
    Check(pa.Count("agent_start") == 1, "iso.A_receives_nothing_of_B");
    Check(pb.UnreadSeen(), "iso.B_unread_when_hidden");
    b->notifyShown(true);
    Check(!pb.LastUnread(), "iso.B_unread_cleared_when_shown");

    // A 端点 forceClose 只回收 A：B 仍在途且可继续收发。
    a->forceClose();
    Check(h.link.activeSessions() == 1, "iso.forceClose_A_keeps_B");
    b->sendUser(QStringLiteral("again-B"), QVariant());
    Check(WaitFor([&] { return pb.Count("agent_end") == 2; }, 10000), "iso.B_alive_after_A_forced");

    // A 端点强释后再发送 = 同 id 重开（requireSlot）：快照**同步**投递在命令之前
    //（快照不含新轮的行，新 user 行不会既在快照又以实时事件重复到达），续写同一
    // JSONL，事件仍只到 A。
    a->sendUser(QStringLiteral("reopen-A"), QVariant());
    Check(WaitFor([&] { return pa.Count("agent_end") == 2; }, 10000), "iso.A_reopened");
    const int snap1 = static_cast<int>(pa.timeline.indexOf(QStringLiteral("snap")));
    const int start1 = static_cast<int>(pa.timeline.indexOf(QStringLiteral("ev:agent_start")));
    const int snap2 = static_cast<int>(pa.timeline.indexOf(QStringLiteral("snap"), snap1 + 1));
    const int start2 =
        static_cast<int>(pa.timeline.indexOf(QStringLiteral("ev:agent_start"), start1 + 1));
    Check(snap2 >= 0 && start2 >= 0 && snap2 < start2, "iso.reopen_snapshot_before_live_turn");
    Check(pa.snapshots.size() >= 2 && pa.snapshots[1].size() == 1,
          "iso.reopen_snapshot_excludes_new_turn_rows");
    Check(JsonlLines(SessionPath(rootA, idA)).size() == 2, "iso.A_jsonl_appended_after_reopen");
    Check(pb.Count("agent_start") == 2, "iso.B_still_isolated_after_A_reopen");
    Check(h.link.attach(idA, rootA) == a, "iso.attach_idempotent");
    Check(h.link.attach(idB, rootB) == b, "iso.attach_idempotent_B");
    Check(h.link.activeSessions() == 2, "iso.two_slots_after_reopen");

    // requestFiles 按端点应答（各自 root；无串线）
    a->requestFiles(QStringLiteral(""));
    Check(WaitFor([&] { return pa.files >= 1; }, 5000), "iso.A_files_ready");
    Check(pb.files == 0, "iso.B_no_files_for_A_query");

    a->close();
    b->close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 10000), "iso.all_closed");
}

// ⑰ attach 失败文案（评审 th_RHPJN1）：入口缺失时 attach 自身不发射（sheet 绑定
// 未落定，同步发射会丢）；端点 requestSnapshot 时 link_error 恰一次到达，三态
// failed=true，失败槽随后被 tick 回收（activeSessions 归零）。
void ScenarioAttachFailureText() {
    QTemporaryDir dir;
    LinkHarness h;
    ScopedEnv entry("STEER_THINKING_ENTRY");
    entry.set(dir.path() + QStringLiteral("/missing-entry.js"));
    ThinkingSession *a = h.link.attach(QString(), dir.path());
    EndpointProbe pa(a);
    Settle(100);
    Check(pa.Count("link_error") == 0 && pa.snapshots.isEmpty(), "attachfail.attach_emits_nothing");
    a->requestSnapshot();
    Check(pa.Count("link_error") == 1, "attachfail.link_error_once");
    Check(pa.snapshots.size() == 1 && pa.snapshots.front().isEmpty(), "attachfail.snapshot_once");
    const bool textOk = std::ranges::any_of(pa.steps, [](const Step &st) {
        return st.type == "link_error" && st.payload.contains("thinking entry not found");
    });
    Check(textOk, "attachfail.entry_not_found_text");
    Check(std::ranges::any_of(pa.states,
                              [](const QVariantMap &st) { return st.value("failed").toBool(); }),
          "attachfail.state_failed");
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 10000), "attachfail.slot_swept");
    // 恰一次：文案取走后再次请求快照不重发
    a->requestSnapshot();
    Check(pa.Count("link_error") == 1 && pa.snapshots.size() == 2,
          "attachfail.link_error_once_only");
}

// ⑱ attach 不投递、requestSnapshot 同步投递（评审 th_98N35C）：滴灌在途时重 attach
// 既有会话——attach 自身零发射、窗口内实时帧照常外发（无帧被弃、无快照后到把实时
// 事件清掉）；requestSnapshot 同步给快照，之后实时帧续流直至 agent_end。
void ScenarioAttachSnapshotOnRequest(const QString &entry) {
    QTemporaryDir dir;
    LinkHarness h;
    qputenv("STEER_THINKING_ENTRY", entry.toUtf8());
    ThinkingSession *a = h.link.attach(QString(), dir.path());
    const QString idA = a->sessionId();
    EndpointProbe pa(a);
    a->requestSnapshot();
    a->sendUser(QStringLiteral("drip"), QVariant());
    Check(WaitFor([&] { return pa.Count("agent_start") == 1; }, 10000), "gate.turn_started");
    const qsizetype mark = pa.timeline.size();
    Check(h.link.attach(idA, dir.path()) == a, "gate.reattach_same_endpoint");
    Settle(120);  // 若干拍 delta 在窗口内照常外发，无快照混入
    Check(!pa.timeline.mid(mark).contains(QStringLiteral("snap")) && pa.Count("message_update") > 0,
          "gate.reattach_emits_nothing_frames_flow");
    const qsizetype before = pa.timeline.size();
    a->requestSnapshot();
    Check(pa.timeline.size() == before + 1 && pa.timeline.last() == QStringLiteral("snap"),
          "gate.snapshot_sync_on_request");
    Check(WaitFor([&] { return pa.Count("agent_end") == 1; }, 10000), "gate.live_frames_resume");
    Check(JsonlLines(SessionPath(dir.path(), idA)).size() == 2, "gate.jsonl_two_rows");
    a->close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 10000), "gate.closed");
}

// ⑤ HotReload drain（item 4）：在途会话先 drain（自然落定）再切入口代际；新会话
// 首事件携新代际标记；旧会话事件不串代。强释分支：stubborn 入口永不落定 → 有界强释。
void ScenarioHotReloadDrain(const QString &entryA, const QString &entryV2,
                            const QString &stubborn) {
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
    Check(std::cmp_equal(h.steps.size(), preCount), "reload.no_events_after_drain");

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
        for (const QVariant &c : h.commandLists.back())
            merged << c.toMap().value("name").toString();
        // 合并面 = 本地五条 ∪ 业务广告（compact/model/fork 已在本地 → 去重后补上
        // login（OpenCode 登录入口广告）；业务回执链路 get_commands → commands 事件
        // → 合并去重必须打通）。
        Check(merged.join(',') == "compact,model,fork,rename,export,login",
              "commands.merged_dedup");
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
    Check(WaitFor([&] { return !h.fileLists.empty(); }, 10000), "files.async_reply");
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

// ⑧ queue 面板（契约外运维面）：requestQueue → dispatch queue_list → queue 事件 →
// queueReady。空闲态停靠架空清单照回；空闲态摘除/重排未知 id 被业务拒绝
//（unknown_queue_item），不产生快照；空闲态清空推空快照（停靠架语义）。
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
    Check(WaitFor([&] { return !queueLists.empty(); }, 15000), "queue.idle_snapshot_reply");
    if (!queueLists.isEmpty()) Check(queueLists.back().isEmpty(), "queue.idle_items_empty");
    h.link.queueRemove(QStringLiteral("q1"));
    h.link.queueReorder(QStringLiteral("q1"), QString());
    h.link.queueSendNow(QStringLiteral("q1"));
    Settle(800);
    Check(queueLists.size() == 1, "queue.idle_unknown_mutations_rejected_without_snapshot");
    h.link.queueClear();
    Check(WaitFor([&] { return queueLists.size() >= 2; }, 15000), "queue.idle_clear_reply");
    if (!queueLists.isEmpty())
        Check(queueLists.back().isEmpty(), "queue.idle_clear_empty_snapshot");
    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 15000);
}

// ⑩ 推理力度运行期切换（fix6，三轮评审应修项）：合法档翻转 + 命令发射（业务
// dispatch set_effort 校验写 cfg.reasoningEffort 后 effort_changed 事件回流）；
// 非法档严格 return 不动现值（评审 B1 纪律，不静默归一）；同值幂等不重发命令。
void ScenarioSetEffort(const QString &businessEntry) {
    QTemporaryDir dir;
    const QString root = dir.path();
    LinkHarness h;
    int effortSignals = 0;
    QObject::connect(&h.link, &ThinkingLink::effortChanged, &h, [&] { ++effortSignals; });
    qunsetenv("STEER_THINKING_ENTRY");  // 落到编译期默认 = business/agent.js
    Check(QFile::exists(businessEntry), "effort.business_entry_exists");
    h.link.open(QString(), root);
    Check(h.link.effort() == QStringLiteral("off"), "effort.default_off");

    // 合法档翻转：真源即时翻转 + effortChanged 恰一次 + PostCommand{set_effort}
    // → 业务 effort_changed 回流（命令发射的端到端证据）。
    h.link.setEffort(QStringLiteral("high"));
    Check(h.link.effort() == QStringLiteral("high"), "effort.valid_level_flips");
    Check(effortSignals == 1, "effort.signal_once");
    Check(WaitFor([&] { return HasStep(h, "effort_changed"); }, 15000),
          "effort.command_reaches_business");
    bool payloadHigh = false;
    for (const Step &s : h.steps)
        if (s.type == "effort_changed" && s.payload.contains(QStringLiteral("\"high\"")))
            payloadHigh = true;
    Check(payloadHigh, "effort.changed_payload_high");

    // 非法档（含空串）：严格 return——现值/信号计数/事件步全不动。
    // 基线在首个 effort_changed 之后取：单会话 MPSC 按序 drain，先序启动事件
    //（agent_start/commands 等）已随回流到齐，基线稳定。
    const qsizetype stepsBefore = static_cast<qsizetype>(h.steps.size());
    h.link.setEffort(QStringLiteral("bogus"));
    h.link.setEffort(QString());
    Check(h.link.effort() == QStringLiteral("high"), "effort.invalid_keeps_current");
    Check(effortSignals == 1, "effort.invalid_no_signal");
    Settle(800);  // 迟到回流观测窗：非法档不得产生任何新事件
    Check(std::cmp_equal(h.steps.size(), stepsBefore), "effort.invalid_no_command");

    // 同值幂等：不重发命令（无信号、无新 effort_changed）。
    h.link.setEffort(QStringLiteral("high"));
    Check(effortSignals == 1, "effort.same_value_no_signal");
    Settle(800);
    Check(std::cmp_equal(h.steps.size(), stepsBefore), "effort.same_value_no_resend");

    // 翻回 off：合法档双向（off 是合法档位而非「未设」），命令再次发射。
    h.link.setEffort(QStringLiteral("off"));
    Check(h.link.effort() == QStringLiteral("off") && effortSignals == 2, "effort.flip_back_off");
    Check(WaitFor(
              [&] {
                  int n = 0;
                  for (const Step &s : h.steps)
                      if (s.type == "effort_changed") ++n;
                  return n >= 2;
              },
              15000),
          "effort.off_command_reaches_business");

    h.link.close();
    WaitFor([&] { return h.link.activeSessions() == 0; }, 15000);
}

// ⑪ 三档纪律统一（N-6，评审 B1 裁决）：setApprovalMode/setAccessMode/setEffort
// 非法入参严格 return 保持原值（不静默归一覆盖），同值幂等不重发，合法档翻转 +
// 信号恰一次。无活跃会话路径（pushCommand 空转）即可钉纪律面；命令端到端发射
// 已由 ScenarioSetEffort 覆盖。
void ScenarioModeDiscipline() {
    qunsetenv("STEER_THINKING_APPROVAL");
    qunsetenv("STEER_THINKING_ACCESS");
    LinkHarness h;
    int approvalSignals = 0;
    int accessSignals = 0;
    int effortSignals = 0;
    QObject::connect(&h.link, &ThinkingLink::approvalModeChanged, &h, [&] { ++approvalSignals; });
    QObject::connect(&h.link, &ThinkingLink::accessModeChanged, &h, [&] { ++accessSignals; });
    QObject::connect(&h.link, &ThinkingLink::effortChanged, &h, [&] { ++effortSignals; });

    // 审批模式：缺省 sandbox；合法 ask 翻转，非法（含大小写/空串）严格 return
    Check(h.link.approvalMode() == QStringLiteral("sandbox"), "approval.default_sandbox");
    h.link.setApprovalMode(QStringLiteral("ask"));
    Check(h.link.approvalMode() == QStringLiteral("ask"), "approval.valid_ask_flips");
    Check(approvalSignals == 1, "approval.signal_once");
    h.link.setApprovalMode(QStringLiteral("bogus"));
    h.link.setApprovalMode(QString());
    h.link.setApprovalMode(QStringLiteral("ASK"));
    Check(h.link.approvalMode() == QStringLiteral("ask"), "approval.invalid_keeps_current");
    Check(approvalSignals == 1, "approval.invalid_no_signal");
    h.link.setApprovalMode(QStringLiteral("ask"));
    Check(approvalSignals == 1, "approval.same_value_no_signal");
    h.link.setApprovalMode(QStringLiteral("sandbox"));
    Check(h.link.approvalMode() == QStringLiteral("sandbox") && approvalSignals == 2,
          "approval.flip_back_sandbox");

    // 访问模式：缺省 sandbox；合法 full 翻转，非法严格 return（不归一覆盖现值）
    Check(h.link.accessMode() == QStringLiteral("sandbox"), "access.default_sandbox");
    h.link.setAccessMode(QStringLiteral("full"));
    Check(h.link.accessMode() == QStringLiteral("full"), "access.valid_full_flips");
    Check(accessSignals == 1, "access.signal_once");
    h.link.setAccessMode(QStringLiteral("bogus"));
    h.link.setAccessMode(QString());
    Check(h.link.accessMode() == QStringLiteral("full"), "access.invalid_keeps_current");
    Check(accessSignals == 1, "access.invalid_no_signal");
    h.link.setAccessMode(QStringLiteral("full"));
    Check(accessSignals == 1, "access.same_value_no_signal");
    h.link.setAccessMode(QStringLiteral("sandbox"));
    Check(h.link.accessMode() == QStringLiteral("sandbox") && accessSignals == 2,
          "access.flip_back_sandbox");

    // 推理力度：缺省 off；非法严格 return（与兄弟同口径）
    Check(h.link.effort() == QStringLiteral("off"), "effort.default_off_discipline");
    h.link.setEffort(QStringLiteral("medium"));
    Check(h.link.effort() == QStringLiteral("medium") && effortSignals == 1,
          "effort.valid_medium_flips");
    h.link.setEffort(QStringLiteral("ultra"));
    h.link.setEffort(QStringLiteral(""));
    Check(h.link.effort() == QStringLiteral("medium") && effortSignals == 1,
          "effort.invalid_keeps_current_discipline");
}

// 新场景共用的 env 夹具（全部 STEER_*/OPENCODE_* 作用域守卫，跨用例还原）。
struct FixtureEnv {
    ScopedEnv pi{"STEER_PI_AGENT_DIR"};
    ScopedEnv db{"STEER_OPENCODE_DB_PATH"};
    ScopedEnv cache{"STEER_OPENCODE_MODELS_CACHE"};
    ScopedEnv zu{"STEER_ZU_BIN"};
    ScopedEnv state{"STEER_STATE_ROOT"};
    ScopedEnv entry{"STEER_THINKING_ENTRY"};
    ScopedEnv apiKey{"OPENCODE_API_KEY"};
    ScopedEnv authContent{"OPENCODE_AUTH_CONTENT"};
    // 端点覆盖：把 opencode 目录/用量端点指向本机不可达端口（连接立即被拒），
    // 测试完全不出网（不依赖真实 opencode.ai 的网络时延）。
    ScopedEnv goBase{"STEER_OPENCODE_GO_BASE"};
    ScopedEnv zenBase{"STEER_OPENCODE_ZEN_BASE"};

    void apply(const QString &piDir, const QString &dbPath, const QString &cachePath,
               const QString &zuPath, const QString &stateRoot) {
        pi.set(piDir);
        db.set(dbPath);
        cache.set(cachePath);
        zu.set(zuPath);
        state.set(stateRoot);
        entry.unset();  // 缺省业务入口 business/agent.js
        apiKey.unset();
        authContent.unset();
        localEndpoints();
    }

    // 本机不可达端点（curl 连接被拒 → 业务 refresh 快速失败，不走外网）。
    void localEndpoints() {
        goBase.set(QStringLiteral("http://127.0.0.1:1/inference/go"));
        zenBase.set(QStringLiteral("http://127.0.0.1:1/zen"));
    }
};

bool ModelsHaveItem(const QList<QVariantMap> &events, const QString &source,
                    const std::function<bool(const QVariantMap &)> &match) {
    for (const QVariantMap &e : events) {
        if (e.value("source").toString() != source) continue;
        if (!e.value("ok").toBool()) continue;
        for (const QVariant &v : e.value("items").toList())
            if (match(v.toMap())) return true;
    }
    return false;
}

void DumpModelsEvents(const QList<QVariantMap> &events, const char *tag) {
    std::printf("  models[%s]:", tag);
    for (const QVariantMap &e : events)
        std::printf(" {source=%s ok=%d error=%s items=%d}",
                    e.value("source").toString().toUtf8().constData(),
                    e.value("ok").toBool() ? 1 : 0,
                    e.value("error").toString().toUtf8().constData(),
                    static_cast<int>(e.value("items").toList().size()));
    std::printf("\n");
}

// JS 字符串字面量（经 JSON 编码，含引号/特殊字符转义）。
QString JsStringLiteral(const QString &value) {
    const QByteArray arr = QJsonDocument(QJsonArray{value}).toJson(QJsonDocument::Compact);
    return QString::fromUtf8(arr.mid(1, arr.size() - 2));
}

// ⑫ 宿主 config 键注入 + 授予面 ro/rw 探针（临时 JS 入口，确定性零网络）：
// 四个路径键 + 非空 env 凭证键注入完整、旧 piModelsJson/piAuthJson/piSettingsJson
// 注入退役；engine:granted 下 opencode 凭证库（readStore/writeStore）与 cache 授予 rw
// 可写；pi 配置四文件授予 ro 直读、写入被拒；engine:fs 不因授予而放行 opencode 库
// 路径、也不读 Pi 配置目录（写保护根不再并入读族放行——独立能力面）。
void ScenarioGrantedProbe() {
    QTemporaryDir tmp;
    const QString root = tmp.path();
    const QString piDir = root + QStringLiteral("/pi-agent");
    const QString dbPath = root + QStringLiteral("/opencode/opencode.db");
    const QString cachePath = root + QStringLiteral("/opencode/opencode-models.json");
    const QString zuPath = root + QStringLiteral("/bin/zu");
    const QString stateRoot = root + QStringLiteral("/state");
    const QString entryPath = root + QStringLiteral("/probe.js");
    const QString ws = root + QStringLiteral("/workspace");
    const QString apiKeyValue = QStringLiteral("fixture-api-key");
    const QString authContentValue =
        QStringLiteral(R"({"opencode":{"type":"api","key":"fixture-key"}})");
    FixtureEnv env;
    env.apply(piDir, dbPath, cachePath, zuPath, stateRoot);
    env.entry.set(entryPath);
    env.apiKey.set(apiKeyValue);
    env.authContent.set(authContentValue);
    Check(WriteTextFile(piDir + QStringLiteral("/models.json"), "pi-fixture"),
          "granted_probe.pi_fixture_written");
    Check(WriteZuFixture(zuPath), "granted_probe.zu_fixture_written");
    Check(QDir().mkpath(QFileInfo(dbPath).absolutePath()), "granted_probe.opencode_dir");
    Check(QDir().mkpath(ws), "granted_probe.workspace");

    static const char kProbe[] = R"JS(import { emit, exit } from "engine:runtime";
import { read, write, readStore, writeStore } from "engine:granted";
import { read_file } from "engine:fs";
import { onCommand } from "engine:host";
const cfg = globalThis.__config || {};
const out = {
  cfgAuthStore: cfg.opencodeAuthStore || "",
  cfgCache: cfg.opencodeModelsCachePath || "",
  cfgPiDir: cfg.piAgentDir || "",
  cfgZu: cfg.zuBinaryPath || "",
  apiKeyInjected: cfg.opencodeApiKey === __API_KEY__,
  authContentInjected: cfg.opencodeAuthContent === __AUTH_CONTENT__,
  legacyAbsent: cfg.piModelsJson === undefined && cfg.piAuthJson === undefined && cfg.piSettingsJson === undefined,
  cacheWrite: false,
  authWrite: false,
  piWrite: false,
  storeWrite: false,
  fsGrantDenied: false,
  fsPiReadDenied: false,
};
try { write(cfg.opencodeModelsCachePath, "probe-cache"); out.cacheWrite = true; } catch (e) { out.cacheWriteError = String(e); }
try { writeStore("opencode", "opencode-go", JSON.stringify({ type: "key", key: "probe-key" })); out.storeWrite = true; } catch (e) { out.storeWriteError = String(e); }
try { out.storeRead = JSON.parse(readStore("opencode", "opencode-go")).key; } catch (e) { out.storeReadError = String(e); }
try { writeStore("opencode", "bad key!", "{}"); out.storeKeyGuard = false; } catch (e) { out.storeKeyGuard = true; }
try { writeStore("opencode2", "opencode-go", "{}"); out.storeNameGuard = false; } catch (e) { out.storeNameGuard = true; }
try { out.piRead = read(cfg.piAgentDir + "/models.json"); } catch (e) { out.piReadError = String(e); }
try { write(cfg.piAgentDir + "/models.json", "hacked"); out.piWrite = true; } catch (e) { out.piWriteError = String(e); }
try { write(cfg.piAgentDir + "/models-store.json", "hacked"); out.otherStoreWrite = true; } catch (e) { out.otherStoreWriteError = String(e); }
try { read_file(__DB__); } catch (e) { out.fsGrantDenied = true; }
try { read_file(cfg.piAgentDir + "/models.json"); } catch (e) { out.fsPiReadDenied = true; }
emit("granted_probe", out);
let closeResolve = () => {};
const closed = new Promise((res) => { closeResolve = res; });
onCommand((json) => { const cmd = JSON.parse(json); if (cmd.cmd === "close") closeResolve(); });
await closed;
exit(0);
)JS";
    const QString probeJs =
        QString::fromUtf8(QByteArray(kProbe))
            .replace(QStringLiteral("__API_KEY__"), JsStringLiteral(apiKeyValue))
            .replace(QStringLiteral("__AUTH_CONTENT__"), JsStringLiteral(authContentValue))
            .replace(QStringLiteral("__DB__"), JsStringLiteral(dbPath));
    Check(WriteTextFile(entryPath, probeJs.toUtf8()), "granted_probe.entry_written");

    LinkHarness h;
    QVariantMap probe;
    QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                     [&probe](const QString &type, const QVariant &payload) {
                         if (type == QLatin1String("granted_probe")) probe = payload.toMap();
                         if (qEnvironmentVariableIsSet("PROBE_DEBUG"))
                             std::printf("[probe-event] %s %s\n", type.toUtf8().constData(),
                                         QJsonDocument(QJsonDocument::fromVariant(payload))
                                             .toJson(QJsonDocument::Compact)
                                             .constData());
                     });
    h.link.open(QString(), ws);
    Check(WaitFor([&] { return !probe.isEmpty(); }, 15000), "granted_probe.event_arrived");
    Check(probe.value("cfgAuthStore").toString() == QStringLiteral("opencode"),
          "granted_probe.config_auth_store_name");
    Check(probe.value("cfgCache").toString() == cachePath, "granted_probe.config_cache_path");
    Check(probe.value("cfgPiDir").toString() == piDir, "granted_probe.config_pi_dir");
    Check(probe.value("cfgZu").toString() == zuPath, "granted_probe.config_zu_path");
    Check(probe.value("apiKeyInjected").toBool(), "granted_probe.config_api_key");
    Check(probe.value("authContentInjected").toBool(), "granted_probe.config_auth_content");
    Check(probe.value("legacyAbsent").toBool(), "granted_probe.legacy_pi_keys_retired");
    if (qEnvironmentVariableIsSet("PROBE_DEBUG")) {
        std::printf("[probe-map] %s\n", QJsonDocument(QJsonDocument::fromVariant(probe))
                                            .toJson(QJsonDocument::Compact)
                                            .constData());
    }
    Check(probe.value("cacheWrite").toBool(), "granted_probe.rw_cache_write_ok");
    Check(probe.value("storeWrite").toBool(), "granted_probe.rw_store_write_ok");
    Check(probe.value("storeRead").toString() == QStringLiteral("probe-key"),
          "granted_probe.rw_store_read_back");
    Check(probe.value("storeKeyGuard").toBool(), "granted_probe.store_key_guard");
    Check(probe.value("storeNameGuard").toBool(), "granted_probe.store_name_guard_fail_closed");
    Check(probe.value("piRead").toString() == QStringLiteral("pi-fixture"),
          "granted_probe.ro_pi_read_ok");
    Check(!probe.value("piWrite").toBool(), "granted_probe.ro_pi_write_denied");
    Check(!probe.value("otherStoreWrite").toBool(), "granted_probe.ro_pi_store_write_denied");
    Check(probe.value("fsGrantDenied").toBool(), "granted_probe.fs_does_not_open_granted");
    Check(probe.value("fsPiReadDenied").toBool(), "granted_probe.fs_does_not_open_pi_dir");
    Check(FileBytes(cachePath) == QByteArray("probe-cache"), "granted_probe.rw_cache_file_content");
    Check(FileBytes(piDir + QStringLiteral("/models.json")) == QByteArray("pi-fixture"),
          "granted_probe.ro_pi_file_untouched");
    Check(!QFile::exists(piDir + QStringLiteral("/models-store.json")),
          "granted_probe.ro_store_not_created");
    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000), "granted_probe.closed");
}

// ⑬ 模型清单 fixture 驱动（业务 get_models 链路）：thinking 源读 opencode cache
// 快照；pi 源走 zu fixtures（NDJSON 模型帧，api 过滤）；usage 命令事件回流。
void ScenarioModelsFixture(const QString &businessEntry) {
    QTemporaryDir tmp;
    const QString root = tmp.path();
    const QString piDir = root + QStringLiteral("/pi-agent");
    const QString dbPath = root + QStringLiteral("/opencode/opencode.db");
    const QString cachePath = root + QStringLiteral("/opencode/opencode-models.json");
    const QString zuPath = root + QStringLiteral("/bin/zu");
    const QString stateRoot = root + QStringLiteral("/state");
    const QString ws = root + QStringLiteral("/workspace");
    FixtureEnv env;
    env.apply(piDir, dbPath, cachePath, zuPath, stateRoot);
    Check(WritePiFixture(piDir), "models_fixture.pi_written");
    Check(WriteOpencodeCacheFixture(cachePath), "models_fixture.cache_written");
    Check(WriteOpencodeDbFixture(dbPath, QStringLiteral("opencode-go")),
          "models_fixture.auth_db_written");
    Check(WriteZuFixture(zuPath), "models_fixture.zu_written");
    Check(QDir().mkpath(ws), "models_fixture.workspace");
    Check(QFile::exists(businessEntry), "models_fixture.business_entry_exists");

    LinkHarness h;
    QList<QVariantMap> modelsEvents;
    bool usageEvent = false;
    QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                     [&](const QString &type, const QVariant &payload) {
                         if (type == QLatin1String("models")) modelsEvents.append(payload.toMap());
                         if (type == QLatin1String("opencode_usage")) usageEvent = true;
                     });
    h.link.open(QString(), ws);
    h.link.requestModelsFor(QStringLiteral("thinking"));
    Check(WaitFor(
              [&] {
                  return ModelsHaveItem(
                      modelsEvents, QStringLiteral("thinking"), [](const QVariantMap &m) {
                          return m.value("provider").toString() == QLatin1String("opencode-go") &&
                                 m.value("id").toString() == QLatin1String("fixture-model");
                      });
              },
              15000),
          "models_fixture.thinking_source_items");
    if (modelsEvents.isEmpty()) DumpModelsEvents(modelsEvents, "after_thinking");

    h.link.requestModelsFor(QStringLiteral("pi"));
    Check(WaitFor(
              [&] {
                  return ModelsHaveItem(modelsEvents, QStringLiteral("pi"),
                                        [](const QVariantMap &m) {
                                            return m.value("provider").toString() ==
                                                       QLatin1String("alpha") &&
                                                   m.value("id").toString() == QLatin1String("a-1");
                                        }) &&
                         !ModelsHaveItem(
                             modelsEvents, QStringLiteral("pi"), [](const QVariantMap &m) {
                                 return m.value("provider").toString() == QLatin1String("beta") ||
                                        m.value("id").toString() == QLatin1String("b-1");
                             });
              },
              15000),
          "models_fixture.pi_source_items_filtered");
    if (!ModelsHaveItem(modelsEvents, QStringLiteral("pi"),
                        [](const QVariantMap &) { return true; }))
        DumpModelsEvents(modelsEvents, "after_pi");

    h.link.requestUsage();
    Check(WaitFor([&] { return usageEvent; }, 10000), "models_fixture.usage_event");
    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000), "models_fixture.closed");
}

// ⑭ 授予生效（业务视角）：登录表单读 opencode 凭证库（store 授予）；get_models
// thinking 源读 cache（rw 授予）；pi 源读 pi 配置/zu（ro 授予）出 items。
void ScenarioGrantedBusinessRead(const QString &businessEntry) {
    QTemporaryDir tmp;
    const QString root = tmp.path();
    const QString piDir = root + QStringLiteral("/pi-agent");
    const QString dbPath = root + QStringLiteral("/opencode/opencode.db");
    const QString cachePath = root + QStringLiteral("/opencode/opencode-models.json");
    const QString zuPath = root + QStringLiteral("/bin/zu");
    const QString stateRoot = root + QStringLiteral("/state");
    const QString ws = root + QStringLiteral("/workspace");
    FixtureEnv env;
    env.apply(piDir, dbPath, cachePath, zuPath, stateRoot);
    Check(WritePiFixture(piDir), "granted_business.pi_written");
    Check(WriteOpencodeCacheFixture(cachePath), "granted_business.cache_written");
    Check(WriteOpencodeDbFixture(dbPath, QStringLiteral("opencode-go")),
          "granted_business.auth_db_written");
    Check(WriteZuFixture(zuPath), "granted_business.zu_written");
    Check(QDir().mkpath(ws), "granted_business.workspace");
    Check(QFile::exists(businessEntry), "granted_business.business_entry_exists");

    LinkHarness h;
    QList<QVariantMap> loginEvents;
    QList<QVariantMap> modelsEvents;
    QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                     [&](const QString &type, const QVariant &payload) {
                         if (type == QLatin1String("login")) loginEvents.append(payload.toMap());
                         if (type == QLatin1String("models")) modelsEvents.append(payload.toMap());
                     });
    h.link.open(QString(), ws);
    h.link.requestLogin();
    Check(WaitFor([&] { return !loginEvents.isEmpty(); }, 10000),
          "granted_business.login_form_event");
    bool authFileRead = false;
    for (const QVariantMap &ev : loginEvents) {
        if (ev.value("state").toString() != QLatin1String("form")) continue;
        for (const QVariant &p : ev.value("providers").toList()) {
            const QVariantMap m = p.toMap();
            if (m.value("id").toString() == QLatin1String("opencode-go") &&
                m.value("authed").toBool() &&
                m.value("email").toString() == QLatin1String("fixture@example.com")) {
                authFileRead = true;
            }
        }
    }
    Check(authFileRead, "granted_business.auth_store_read_rw");

    h.link.requestModelsFor(QStringLiteral("thinking"));
    Check(WaitFor(
              [&] {
                  return ModelsHaveItem(
                      modelsEvents, QStringLiteral("thinking"), [](const QVariantMap &m) {
                          return m.value("provider").toString() == QLatin1String("opencode-go") &&
                                 m.value("id").toString() == QLatin1String("fixture-model");
                      });
              },
              15000),
          "granted_business.cache_file_read_rw");

    h.link.requestModelsFor(QStringLiteral("pi"));
    Check(WaitFor(
              [&] {
                  return ModelsHaveItem(modelsEvents, QStringLiteral("pi"),
                                        [](const QVariantMap &m) {
                                            return m.value("provider").toString() ==
                                                       QLatin1String("alpha") &&
                                                   m.value("id").toString() == QLatin1String("a-1");
                                        }) &&
                         !ModelsHaveItem(
                             modelsEvents, QStringLiteral("pi"), [](const QVariantMap &m) {
                                 return m.value("provider").toString() == QLatin1String("beta") ||
                                        m.value("id").toString() == QLatin1String("b-1");
                             });
              },
              15000),
          "granted_business.pi_models_read_ro");
    if (!ModelsHaveItem(modelsEvents, QStringLiteral("pi"),
                        [](const QVariantMap &) { return true; }))
        DumpModelsEvents(modelsEvents, "granted_business_pi");

    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000), "granted_business.closed");
}

// ⑮ `/login` 本地命令拦截：sendUser / sendWithMode 均改发 login 命令（业务回
// login.state=form），不落 user 行、不产生 turn/message 事件。
void ScenarioLoginIntercept(const QString &businessEntry) {
    QTemporaryDir tmp;
    const QString root = tmp.path();
    const QString piDir = root + QStringLiteral("/pi-agent");
    const QString dbPath = root + QStringLiteral("/opencode/opencode.db");
    const QString cachePath = root + QStringLiteral("/opencode/opencode-models.json");
    const QString zuPath = root + QStringLiteral("/bin/zu");
    const QString stateRoot = root + QStringLiteral("/state");
    const QString ws = root + QStringLiteral("/workspace");
    FixtureEnv env;
    env.apply(piDir, dbPath, cachePath, zuPath, stateRoot);
    Check(WriteOpencodeDbFixture(dbPath, QStringLiteral("opencode-go")),
          "login_intercept.auth_db_written");
    Check(WriteZuFixture(zuPath), "login_intercept.zu_written");
    Check(QDir().mkpath(ws), "login_intercept.workspace");
    Check(QFile::exists(businessEntry), "login_intercept.business_entry_exists");

    LinkHarness h;
    QList<QVariantMap> loginEvents;
    QStringList types;  // 发送后出现的事件类型
    QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                     [&](const QString &type, const QVariant &payload) {
                         types.append(type);
                         if (type == QLatin1String("login")) loginEvents.append(payload.toMap());
                     });
    h.link.open(QString(), ws);
    const QString sid = h.sessionId;
    Settle(300);  // 启动事件落定后再取基线
    types.clear();
    loginEvents.clear();

    h.link.sendUser(QStringLiteral("/login"), QVariant());
    Check(WaitFor(
              [&] {
                  return !loginEvents.isEmpty() &&
                         loginEvents.back().value("state").toString() == QLatin1String("form");
              },
              15000),
          "login_intercept.send_user_login_event");
    Settle(300);
    bool noTurn = true;
    for (const QString &t : types) {
        if (t == "user" || t == "agent_start" || t == "turn_start" || t == "message_start" ||
            t == "message_update" || t == "message_end" || t == "agent_end")
            noTurn = false;
    }
    Check(noTurn, "login_intercept.send_user_no_turn_events");
    Check(JsonlLines(SessionPath(ws, sid)).isEmpty(), "login_intercept.send_user_no_user_row");

    const int before = static_cast<int>(loginEvents.size());
    types.clear();
    h.link.sendWithMode(QStringLiteral("  /login  "), QStringLiteral("queue"),
                        QVariant::fromValue(QVariantList{}));
    Check(WaitFor(
              [&] {
                  return loginEvents.size() > before &&
                         loginEvents.back().value("state").toString() == QLatin1String("form");
              },
              15000),
          "login_intercept.send_with_mode_login_event");
    Settle(300);
    bool noTurnMode = true;
    for (const QString &t : types) {
        if (t == "user" || t == "agent_start" || t == "turn_start" || t == "message_start" ||
            t == "message_update" || t == "message_end" || t == "agent_end")
            noTurnMode = false;
    }
    Check(noTurnMode, "login_intercept.send_with_mode_no_turn_events");
    Check(JsonlLines(SessionPath(ws, sid)).isEmpty(), "login_intercept.send_with_mode_no_user_row");
    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000), "login_intercept.closed");
}

}  // namespace

// ⑰ 带图发送面（issues-1222 #3 段一，D-B）：四个 *WithImages 把 images 数组拼进
// PostCommand JSON（形状 {type:"image",data,mimeType} 原样）；无图（空数组）与既有
// 无图方法产出的 JSON **逐字节一致**——无 images 键。探针入口把 onCommand 收到的
// 原始 JSON 回显（cmd_echo），宿主侧按解析后的对象断言键集与形状。
void ScenarioImagesCommandJson() {
    QTemporaryDir tmp;
    const QString root = tmp.path();
    const QString entryPath = root + QStringLiteral("/cmd_echo.js");
    FixtureEnv env;
    env.apply(root + QStringLiteral("/pi"), root + QStringLiteral("/db/opencode.db"),
              root + QStringLiteral("/cache/models.json"), root + QStringLiteral("/bin/zu"),
              root + QStringLiteral("/state"));
    env.entry.set(entryPath);

    static const char kProbe[] = R"JS(import { emit, exit } from "engine:runtime";
import { onCommand } from "engine:host";
let closeResolve = () => {};
const closed = new Promise((res) => { closeResolve = res; });
onCommand((json) => {
  const cmd = JSON.parse(json);
  if (cmd.cmd === "close") closeResolve();
  emit("cmd_echo", { raw: json, keys: Object.keys(cmd).sort() });
});
await closed;
exit(0);
)JS";
    Check(WriteTextFile(entryPath, kProbe), "images_cmd.entry_written");

    const QVariantList kImages = QVariantList{
        QVariantMap{{QStringLiteral("type"), QStringLiteral("image")},
                    {QStringLiteral("data"), QStringLiteral("aW1nLWE=")},
                    {QStringLiteral("mimeType"), QStringLiteral("image/png")}},
        QVariantMap{{QStringLiteral("type"), QStringLiteral("image")},
                    {QStringLiteral("data"), QStringLiteral("aW1nLWI=")},
                    {QStringLiteral("mimeType"), QStringLiteral("image/jpeg")}},
    };
    const QVariantList kNoImages{};

    QList<QVariantMap> echoes;
    LinkHarness h;
    QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                     [&echoes](const QString &type, const QVariant &payload) {
                         if (type == QLatin1String("cmd_echo")) echoes.append(payload.toMap());
                     });
    h.link.open(QString(), root);
    Check(WaitFor([&] { return h.link.activeSessions() == 1; }, 15000), "images_cmd.session_up");
    ThinkingSession *ep = h.link.attach(h.link.legacyTargetId(), root);
    Check(ep != nullptr, "images_cmd.endpoint_attached");

    const auto lastEcho = [&]() -> QVariantMap {
        return echoes.isEmpty() ? QVariantMap{} : echoes.last();
    };
    const auto parsed = [&](const QVariantMap &echo) -> QJsonObject {
        return QJsonDocument::fromJson(echo.value(QStringLiteral("raw")).toString().toUtf8())
            .object();
    };

    // (1) 四个带图方法：JSON 含 images 数组、形状原样、其余键齐全。
    ep->sendUserWithImages(QStringLiteral("hello"), QVariantList{kQuoteFixture()}, kImages);
    Check(WaitFor([&] { return echoes.size() == 1; }, 5000), "images_cmd.sendUser_echo");
    {
        const QJsonObject o = parsed(lastEcho());
        const QJsonArray imgs = o.value("images").toArray();
        Check(
            o.value("cmd").toString() == QLatin1String("user_message") &&
                o.value("text").toString() == QLatin1String("hello") && imgs.size() == 2 &&
                imgs.at(0).isObject() &&
                imgs.at(0).toObject().value("type").toString() == QLatin1String("image") &&
                imgs.at(0).toObject().value("data").toString() == QLatin1String("aW1nLWE=") &&
                imgs.at(0).toObject().value("mimeType").toString() == QLatin1String("image/png") &&
                imgs.at(1).toObject().value("mimeType").toString() == QLatin1String("image/jpeg"),
            "images_cmd.sendUser_json_images_shape");
        Check(o.contains("quotes"), "images_cmd.sendUser_keeps_quotes");
    }
    ep->steerWithImages(QStringLiteral("steer-me"), kImages);
    Check(WaitFor([&] { return echoes.size() == 2; }, 5000), "images_cmd.steer_echo");
    {
        const QJsonObject o = parsed(lastEcho());
        Check(o.value("cmd").toString() == QLatin1String("steer") &&
                  o.value("images").toArray().size() == 2,
              "images_cmd.steer_json_images");
    }
    ep->followUpWithImages(QStringLiteral("later"), kImages);
    Check(WaitFor([&] { return echoes.size() == 3; }, 5000), "images_cmd.followUp_echo");
    {
        const QJsonObject o = parsed(lastEcho());
        Check(o.value("cmd").toString() == QLatin1String("follow_up") &&
                  o.value("images").toArray().size() == 2,
              "images_cmd.followUp_json_images");
    }
    ep->sendWithModeWithImages(QStringLiteral("queued"), QStringLiteral("queue"),
                               QVariantList{kQuoteFixture()}, kImages);
    Check(WaitFor([&] { return echoes.size() == 4; }, 5000), "images_cmd.sendWithMode_echo");
    {
        const QJsonObject o = parsed(lastEcho());
        Check(o.value("cmd").toString() == QLatin1String("send") &&
                  o.value("mode").toString() == QLatin1String("queue") &&
                  o.value("images").toArray().size() == 2 && o.contains("quotes"),
              "images_cmd.sendWithMode_json_images");
    }

    // (2) 无图：既有无图方法 vs *WithImages(空数组) 产出的 raw JSON 逐字节一致，
    //     且都不含 images 键。
    ep->sendUser(QStringLiteral("plain"), QVariantList{kQuoteFixture()});
    Check(WaitFor([&] { return echoes.size() == 5; }, 5000), "images_cmd.plain_sendUser_echo");
    const QString plainUser = lastEcho().value(QStringLiteral("raw")).toString();
    ep->sendUserWithImages(QStringLiteral("plain"), QVariantList{kQuoteFixture()}, kNoImages);
    Check(WaitFor([&] { return echoes.size() == 6; }, 5000), "images_cmd.empty_sendUser_echo");
    const QString emptyUser = lastEcho().value(QStringLiteral("raw")).toString();
    Check(plainUser == emptyUser, "images_cmd.sendUser_empty_images_byte_identical");
    Check(!QJsonDocument::fromJson(plainUser.toUtf8()).object().contains("images"),
          "images_cmd.sendUser_no_images_key");

    ep->sendWithMode(QStringLiteral("plain"), QStringLiteral("queue"),
                     QVariantList{kQuoteFixture()});
    Check(WaitFor([&] { return echoes.size() == 7; }, 5000), "images_cmd.plain_sendWithMode_echo");
    const QString plainMode = lastEcho().value(QStringLiteral("raw")).toString();
    ep->sendWithModeWithImages(QStringLiteral("plain"), QStringLiteral("queue"),
                               QVariantList{kQuoteFixture()}, kNoImages);
    Check(WaitFor([&] { return echoes.size() == 8; }, 5000), "images_cmd.empty_sendWithMode_echo");
    Check(plainMode == lastEcho().value(QStringLiteral("raw")).toString(),
          "images_cmd.sendWithMode_empty_images_byte_identical");
    Check(!QJsonDocument::fromJson(plainMode.toUtf8()).object().contains("images"),
          "images_cmd.sendWithMode_no_images_key");

    ep->steer(QStringLiteral("plain-steer"));
    Check(WaitFor([&] { return echoes.size() == 9; }, 5000), "images_cmd.plain_steer_echo");
    const QString plainSteer = lastEcho().value(QStringLiteral("raw")).toString();
    ep->steerWithImages(QStringLiteral("plain-steer"), kNoImages);
    Check(WaitFor([&] { return echoes.size() == 10; }, 5000), "images_cmd.empty_steer_echo");
    Check(plainSteer == lastEcho().value(QStringLiteral("raw")).toString(),
          "images_cmd.steer_empty_images_byte_identical");
    Check(!QJsonDocument::fromJson(plainSteer.toUtf8()).object().contains("images"),
          "images_cmd.steer_no_images_key");

    ep->followUp(QStringLiteral("plain-follow"));
    Check(WaitFor([&] { return echoes.size() == 11; }, 5000), "images_cmd.plain_followUp_echo");
    const QString plainFollow = lastEcho().value(QStringLiteral("raw")).toString();
    ep->followUpWithImages(QStringLiteral("plain-follow"), kNoImages);
    Check(WaitFor([&] { return echoes.size() == 12; }, 5000), "images_cmd.empty_followUp_echo");
    Check(plainFollow == lastEcho().value(QStringLiteral("raw")).toString(),
          "images_cmd.followUp_empty_images_byte_identical");
    Check(!QJsonDocument::fromJson(plainFollow.toUtf8()).object().contains("images"),
          "images_cmd.followUp_no_images_key");

    h.link.close();
    Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000), "images_cmd.closed");
}

// ⑯ cfg 管道（系统提示专业化 commit 3/3）：platform/shell + 项目元数据（stateRoot 的
// registry.json/projects.json：容器 cwd 匹配 workspaceRoot → membership → 项目 roots，
// primary 归 projectRoot、其余去重为 projectDirs）经 StartEntry config →
// globalThis.__config 到达业务。正例：双根项目全量断言；负例×2：聊天容器（无
// membership）与缺状态根文件 → project 键不注入（cfg_echo 回显空串 = environment 段
// 相应行省略，零行为变化）；platform/shell 恒注入。
void ScenarioCfgPipeline() {
    QTemporaryDir tmp;
    const QString root = tmp.path();
    const QString stateRoot = root + QStringLiteral("/state");
    const QString emptyState = root + QStringLiteral("/empty-state");
    const QString workspaceA = root + QStringLiteral("/proj-a");
    const QString workspaceB = root + QStringLiteral("/proj-b");
    const QString chatRoot = root + QStringLiteral("/__chat__");
    const QString entryPath = root + QStringLiteral("/cfg_echo.js");
    FixtureEnv env;
    env.apply(root + QStringLiteral("/pi"), root + QStringLiteral("/db/opencode.db"),
              root + QStringLiteral("/cache/models.json"), root + QStringLiteral("/bin/zu"),
              stateRoot);
    env.entry.set(entryPath);
    ScopedEnv shell{"SHELL"};
    shell.set(QStringLiteral("/bin/cfg-echo-shell"));

    static const char kProbe[] = R"JS(import { emit, exit } from "engine:runtime";
import { onCommand } from "engine:host";
const cfg = globalThis.__config || {};
emit("cfg_echo", {
  projectRoot: typeof cfg.projectRoot === "string" ? cfg.projectRoot : "",
  projectDirs: typeof cfg.projectDirs === "string" ? cfg.projectDirs : "",
  platform: typeof cfg.platform === "string" ? cfg.platform : "",
  shell: typeof cfg.shell === "string" ? cfg.shell : "",
  cwd: typeof cfg.cwd === "string" ? cfg.cwd : "",
});
let closeResolve = () => {};
const closed = new Promise((res) => { closeResolve = res; });
onCommand((json) => {
  const cmd = JSON.parse(json);
  if (cmd.cmd === "close") closeResolve();
});
await closed;
exit(0);
)JS";
    Check(WriteTextFile(entryPath, kProbe), "cfg_pipeline.entry_written");
    QDir().mkpath(workspaceA);
    QDir().mkpath(workspaceB);
    QDir().mkpath(chatRoot);

    // 状态根夹具：容器 cid_cfg 落在 proj-a；项目双根（primary=proj-a）。
    const QString projectsJson =
        QStringLiteral(R"({"projects":[{"id":"proj_cfg","name":"Cfg","position":0,)"
                       R"("roots":[{"path":"%1","primary":true},{"path":"%2","primary":false}]}],)"
                       R"("membership":{"cid_cfg":"proj_cfg"}})")
            .arg(QDir::cleanPath(workspaceA), QDir::cleanPath(workspaceB));
    const QString registryJson =
        QStringLiteral(R"({"containers":[{"id":"cid_cfg","cwd":"%1","archived":false}]})")
            .arg(QDir::cleanPath(workspaceA));
    Check(WriteTextFile(stateRoot + QStringLiteral("/projects.json"), projectsJson.toUtf8()),
          "cfg_pipeline.projects_json_written");
    Check(WriteTextFile(stateRoot + QStringLiteral("/registry.json"), registryJson.toUtf8()),
          "cfg_pipeline.registry_json_written");

    QVariantMap probe;
    {
        LinkHarness h;
        QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                         [&probe](const QString &type, const QVariant &payload) {
                             if (type == QLatin1String("cfg_echo")) probe = payload.toMap();
                         });
        h.link.open(QString(), workspaceA);
        Check(WaitFor([&] { return !probe.isEmpty(); }, 15000), "cfg_pipeline.event_arrived");
        Check(probe.value("projectRoot").toString() == QDir::cleanPath(workspaceA),
              "cfg_pipeline.project_root_primary");
        Check(probe.value("projectDirs").toString() == QDir::cleanPath(workspaceB),
              "cfg_pipeline.project_dirs_secondary");
        Check(probe.value("platform").toString() ==
                  QSysInfo::productType() + QLatin1Char('-') + QSysInfo::currentCpuArchitecture(),
              "cfg_pipeline.platform");
        Check(probe.value("shell").toString() == QStringLiteral("/bin/cfg-echo-shell"),
              "cfg_pipeline.shell");
        Check(probe.value("cwd").toString() == QDir::cleanPath(workspaceA), "cfg_pipeline.cwd");
        Check(!HasStep(h, "fatal"), "cfg_pipeline.no_fatal");
        h.link.close();
        Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000), "cfg_pipeline.closed");
    }

    // 负例 1：聊天容器（cwd=chatRoot，membership 无匹配）→ project 键不注入。
    {
        probe.clear();
        const QString chatRegistry =
            QStringLiteral(R"({"containers":[{"id":"chat1","cwd":"%1","archived":false}]})")
                .arg(QDir::cleanPath(chatRoot));
        Check(WriteTextFile(stateRoot + QStringLiteral("/registry.json"), chatRegistry.toUtf8()),
              "cfg_pipeline.chat_registry_written");
        LinkHarness h;
        QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                         [&probe](const QString &type, const QVariant &payload) {
                             if (type == QLatin1String("cfg_echo")) probe = payload.toMap();
                         });
        h.link.open(QString(), chatRoot);
        Check(WaitFor([&] { return !probe.isEmpty(); }, 15000), "cfg_pipeline.chat_event_arrived");
        Check(probe.value("projectRoot").toString().isEmpty(), "cfg_pipeline.chat_no_project_root");
        Check(probe.value("projectDirs").toString().isEmpty(), "cfg_pipeline.chat_no_project_dirs");
        Check(!probe.value("platform").toString().isEmpty(),
              "cfg_pipeline.chat_platform_still_injected");
        h.link.close();
        Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000),
              "cfg_pipeline.chat_closed");
    }

    // 负例 2：状态根缺 registry/projects.json → 同样零注入。
    {
        probe.clear();
        QDir().mkpath(emptyState);
        env.state.set(emptyState);
        LinkHarness h;
        QObject::connect(&h.link, &ThinkingLink::sessionEvent, &h,
                         [&probe](const QString &type, const QVariant &payload) {
                             if (type == QLatin1String("cfg_echo")) probe = payload.toMap();
                         });
        h.link.open(QString(), workspaceA);
        Check(WaitFor([&] { return !probe.isEmpty(); }, 15000),
              "cfg_pipeline.no_state_event_arrived");
        Check(probe.value("projectRoot").toString().isEmpty(),
              "cfg_pipeline.no_state_no_project_root");
        Check(probe.value("projectDirs").toString().isEmpty(),
              "cfg_pipeline.no_state_no_project_dirs");
        h.link.close();
        Check(WaitFor([&] { return h.link.activeSessions() == 0; }, 15000),
              "cfg_pipeline.no_state_closed");
    }
}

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
    const QString dripJs = fixtureSrc + QStringLiteral("/drip.js");
    const QString businessEntry = QLatin1String(STEER_THINKING_BUSINESS_ENTRY);

    Check(QFile::exists(echoJs) && QFile::exists(floodJs) && QFile::exists(fenceJs) &&
              QFile::exists(v2Js) && QFile::exists(stubbornJs) && QFile::exists(dripJs),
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
        Check(jsSteps.size() == 6 && qbcSteps.size() == 6, "qbc_parity.both_ran_six_events");
        bool parity = jsSteps.size() == qbcSteps.size() && !qbcSteps.empty();
        if (parity) {
            for (size_t i = 0; i < jsSteps.size(); ++i)
                if (jsSteps[i].type != qbcSteps[i].type ||
                    jsSteps[i].payload != qbcSteps[i].payload)
                    parity = false;
        }
        Check(parity, "qbc_parity.event_sequences_identical");
    }

    // ① echo 一轮 + 恢复演练（append-only）。
    ScenarioEchoAndRecovery(echoJs);
    ScenarioSessionsDirCreated(echoJs);

    // ③ resync（背压 → 断档 → 快照一致）；④ 多活会话 root 围栏；
    // ⑤ HotReload drain（自然 + 强释）；⑥ 命令面对齐。
    ScenarioResync(floodJs);
    ScenarioMultiSessionRootFence(fenceJs);
    ScenarioEndpointIsolation(fenceJs);
    ScenarioAttachSnapshotOnRequest(dripJs);
    ScenarioAttachFailureText();
    ScenarioHotReloadDrain(echoJs, v2Js, stubbornJs);
    ScenarioCommands(businessEntry);

    // ⑧ queue 面板命令回流（queue_list 空闲回环）。
    ScenarioQueue(businessEntry);

    // ⑩ 推理力度运行期切换（合法翻转+命令发射 / 非法严格 return / 同值幂等）。
    ScenarioSetEffort(businessEntry);

    // ⑪ 三档纪律统一（N-6）：approval/access/effort 非法严格 return + 同值幂等。
    ScenarioModeDiscipline();

    // ⑫ 宿主 config 键注入 + 授予文件 ro/rw 探针（确定性临时 JS 入口）。
    ScenarioGrantedProbe();

    // ⑬ 模型清单 fixture 驱动（thinking cache + pi/zu NDJSON + usage）。
    ScenarioModelsFixture(businessEntry);

    // ⑭ 授予生效（业务视角：auth/cache rw 读 + pi ro 读）。
    ScenarioGrantedBusinessRead(businessEntry);

    // ⑮ `/login` 本地命令拦截（login 事件 + 不产生 user 行/turn）。
    ScenarioLoginIntercept(businessEntry);

    // ⑯ cfg 管道（系统提示专业化 commit 3/3）：platform/shell/项目元数据注入 + 零注入负例。
    ScenarioCfgPipeline();

    // ⑰ 带图发送面（issues-1222 #3 段一）：*WithImages 携 images 键、空数组与无图 JSON 逐字节一致。
    ScenarioImagesCommandJson();

    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
