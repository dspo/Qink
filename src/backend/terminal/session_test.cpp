// session_test：权威层（TerminalAuthority）+ 视图会话（TerminalSession）核心回归。
// 纯 QCoreApplication（offscreen 无需 GUI）。覆盖：VT/快照契约、权威 replay/
// checkpoint/attach/roles/observer/takeover/canonical size/查询应答、session
// 状态机/输入/滚动/选区/find/marks、程序化 resize、退出保留与 remove 幂等。
#include <QCoreApplication>
#include <QElapsedTimer>
#include <QThread>
#include <cstdio>
#include <string>

#include "TerminalSession.h"
#include "Theme.h"
#include "VtCore.h"
#include "authority/ReplayBuffer.h"
#include "authority/TerminalAuthority.h"
#include "session/ConnectionState.h"
#include "session/PublishState.h"

namespace {

int g_checks = 0;
int g_fail = 0;
void check(bool ok, const char *what) {
    ++g_checks;
    if (!ok) {
        ++g_fail;
        std::fprintf(stderr, "FAIL: %s\n", what);
    } else {
        std::printf("PASS: %s\n", what);
    }
}

void pump(int ms) {
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < ms) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        QThread::msleep(2);
    }
}

template <typename Pred>
bool waitUntil(Pred pred, int timeoutMs = 6000) {
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        if (pred()) return true;
        QThread::msleep(2);
    }
    return pred();
}

std::string snapshotText(const TerminalSnapshot &snap) {
    std::string out;
    for (const auto &row : snap.screen_rows) {
        if (!row) continue;
        out += row->trimmedText();
        out.push_back('\n');
    }
    return out;
}

void testVtSnapshotAndTheme() {
    VtCore core;
    std::string err;
    check(core.init(40, 10, 1000, TerminalTheme::opencodeDark(), &err), "VtCore init");
    core.feed(
        "\x1b]2;MyTitle\x07\x1b]7;file:///tmp/steer-test\x07hello \x1b[31mred\x1b[0m\r\nworld\r\n");
    TerminalSnapshot s;
    check(core.buildSnapshot(&s), "VtCore snapshot");
    check(s.cols == 40 && s.rows == 10, "snapshot dims");
    check(s.screen_rows.size() == 10, "10 rows");
    check(s.screen_rows[0] && s.screen_rows[0]->text.starts_with("hello red"), "row0 text");
    check(s.screen_rows[1] && s.screen_rows[1]->text.starts_with("world"), "row1 text");
    check(s.title == "MyTitle", "title callback");
    check(s.pwd == "file:///tmp/steer-test", "pwd callback");
    bool red = false;
    for (size_t i = 6; i < 9 && i < s.screen_rows[0]->cells.size(); ++i) {
        const Rgb c = s.screen_rows[0]->cells[i].fg;
        if (c.r == 0xe0 && c.g == 0x6c && c.b == 0x75) red = true;
    }
    check(red, "SGR red extracted");
    check(s.written == 66, "written byte count");
    check(s.scrollbar.total == 10 && s.scrollbar.at_bottom, "scrollbar default");

    // 主题切换：暗/亮 alpha 与颜色进入 snapshot
    TerminalTheme light = TerminalTheme::opencodeLight();
    core.setTheme(light);
    TerminalSnapshot ls;
    core.buildSnapshot(&ls);
    check(ls.bg.r == 0xfc && ls.fg.r == 0x21 && ls.selection_alpha == 0.20f,
          "light theme snapshot");
    check(ls.screen_rows[0] && ls.screen_rows[0]->text.starts_with("hello"), "theme keeps content");

    // 选区 / find / hyperlink / marks
    core.select(SelectionOp::range(GridPoint::viewport(0, 0), GridPoint::viewport(4, 0)));
    auto sel = core.selectedText();
    check(sel && *sel == "hello", "range selection");
    auto html = core.selectedHtml();
    check(html && html->contains("<"), "selected html");
    core.find("WORLD");
    core.buildSnapshot(&s);
    check(s.find && s.find->total == 1 && s.find->hits.size() == 1 && s.find->hits[0].row == 1,
          "find case-insensitive hit");
    core.findStep(true);
    core.findStep(false);
    core.find(std::nullopt);
    core.feed("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\r\n");
    check(core.hyperlinkAt(0, 2) == std::optional<std::string>("https://example.com"),
          "OSC8 hyperlink");

    VtCore marked;
    marked.init(40, 5, 100, TerminalTheme::opencodeDark());
    marked.feed("\x1b]133;A\x07$ \x1b]133;C\x07\r\necho hi\r\nhi\r\n\x1b]133;D;0\x07\n$ ");
    TerminalSnapshot ms;
    marked.buildSnapshot(&ms);
    check(!ms.marks.empty() && ms.marks.front().second.exit == 0, "OSC133 marks in snapshot");
}

void testAuthorityLifecycleAndRoles() {
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "auth-owner";
    create.command = "/bin/sh";
    create.args = {"-c", "printf 'hello\\r\\nworld'; sleep 0.15"};
    create.cols = 40;
    create.rows = 10;
    auto handle = TerminalService::instance().ensure("auth-owner", create);
    check(handle.id != 0 && handle.authority, "ensure authority");
    auto again = TerminalService::instance().ensure("auth-owner", create);
    check(again.reused && again.id == handle.id, "ensure reuses by owner");

    auto auth = handle.authority;
    auto c1 = auth->attach("ctrl-1", 0, Role::Controller, false);
    check(c1.role == Role::Controller, "first controller attach");
    auto obs = auth->attach("obs-1", 0, Role::Observer, false);
    check(obs.role == Role::Observer, "observer attach");
    auto c2 = auth->attach("ctrl-2", 0, Role::Controller, false);
    check(c2.role == Role::Observer, "second controller without takeover -> observer");
    // observer 输入/控制无效（不崩溃）
    auth->input("obs-1", 40, 10, {'x'});
    auth->replyToPty("obs-1", {'y'});

    // takeover：旧 controller 收 ControllerChanged ours=false
    auto c3 = auth->attach("ctrl-3", 0, Role::Controller, true);
    check(c3.role == Role::Controller, "takeover controller");
    bool oldChanged = false;
    AuthorityEvent ev;
    while (c1.subscription->tryPop(&ev)) {
        if (ev.kind == AuthorityEvent::Kind::ControllerChanged && !ev.ours) oldChanged = true;
    }
    check(oldChanged, "takeover notifies old controller ControllerChanged(ours=false)");

    // replay：从 0 读全量（head==0），带 offset 单调
    bool gotAttached = false, gotReplay = false, gotExit = false;
    std::string output;
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < 4000 && !(gotExit && gotReplay)) {
        while (obs.subscription->tryPop(&ev)) {
            if (ev.kind == AuthorityEvent::Kind::Attached) gotAttached = true;
            if (ev.kind == AuthorityEvent::Kind::Output) {
                output.append(ev.bytes.begin(), ev.bytes.end());
            }
            if (ev.kind == AuthorityEvent::Kind::ReplayComplete) gotReplay = true;
            if (ev.kind == AuthorityEvent::Kind::Exited) gotExit = true;
        }
        pump(5);
    }
    // obs may have attached before process exit; read remaining replay/exit via fresh attach at tail
    auto late = auth->attach("late-observer", auth->replayTail(), Role::Observer, false);
    bool lateExit = false;
    while (late.subscription->tryPop(&ev)) {
        if (ev.kind == AuthorityEvent::Kind::Exited) lateExit = true;
    }
    check(lateExit, "attach after exit still delivers Exited with final state retained");
    auto snap = auth->snapshot();
    check(snap.info.status == ProcessStatusKind::Exited && snap.info.exit_code == 0,
          "process info retained Exited(0)");
    check(snap.text.contains("hello") && snap.text.contains("world"),
          "snapshot plain text retained");
    check(!snap.checkpoint.empty(), "checkpoint VT bytes present");
    auto rows = auth->readRows(1);
    check(!rows.empty() && rows.back().contains("world"), "readRows tail");
    check(auth->replayHead() == 0 && auth->replayTail() != 0, "replay offsets head/tail");
    check(gotAttached || late.info.status == ProcessStatusKind::Exited, "attach emits events");

    // rename / title
    auth->rename("Custom");
    check(waitUntil([&] { return auth->info().title == "Custom"; }, 1000), "rename sets title");
    auth->rename(std::nullopt);
    pump(50);
    check(auth->info().title != "Custom", "rename(None) falls back to OSC/cwd/foreground title");

    check(TerminalService::instance().remove(handle.id, 0), "remove idempotent first");
    check(!TerminalService::instance().remove(handle.id, 0), "remove idempotent second");
}

// attach 落定在线批（回归：osc_wiring 的 bell 偶发 bells=2）：readyRead 时字节已进
// replay 缓冲，在线 Output 却延后批量广播（queueOutput 的 kOutputBatchDelayMs）。
// 窗口内 attach 的附件若直接取快照，会先从缓冲回放这批字节，再收到延迟广播的
// 同一区间——双投递。小写连续输出让 pending 几乎恒非空，流中反复 attach 观察者，
// 断言每个订阅收到的 Output 区间首尾相接、无重叠。
void testAuthorityAttachDrainsPendingBatch() {
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "auth-pending";
    create.command = "/bin/sh";
    // 流按时间而不是次数限界：macOS 的 /bin/sh 是 bash，循环慢，按次数的流几秒就
    // 流尽、attach 轮次还没跑完（Linux 的 dash 快得多）。计时用 date +%s 每 5 万行
    // 比一次（dash 没有 SECONDS；fork 开销可忽略），30s 自停、次数上限兜底（快 sh
    // 30s 也流不到 2000 万行）；失败路径由 remove 终止，不会挂着不退
    create.args = {
        "-c",
        "i=0; start=$(date +%s); while [ $i -lt 20000000 ]; do printf 'p%d\\n' $i; "
        "i=$((i+1));"
        " [ $((i % 50000)) -eq 0 ] && [ $(($(date +%s) - start)) -ge 30 ] && break; done"};
    create.cols = 40;
    create.rows = 10;
    auto handle = TerminalService::instance().ensure("auth-pending", create);
    check(handle.id != 0 && handle.authority, "ensure authority (pending batch)");
    auto auth = handle.authority;
    check(waitUntil([&] { return auth->replayTail() > 0; }, 4000), "stream started");

    constexpr int kRounds = 40;
    int rounds = 0;
    int overlaps = 0;
    int liveSeen = 0;
    QElapsedTimer total;
    total.start();
    for (int round = 0; round < kRounds && total.elapsed() < 15000; ++round) {
        const std::string id = "pending-obs-" + std::to_string(round);
        auto res = auth->attach(id, 0, Role::Observer, false);
        auto sub = res.subscription;
        uint64_t lastEnd = 0;
        bool replayDone = false;
        int liveBatches = 0;
        QElapsedTimer wait;
        wait.start();
        while (wait.elapsed() < 1000 && (liveBatches < 3 || !replayDone)) {
            AuthorityEvent ev;
            while (sub->tryPop(&ev)) {
                if (ev.kind == AuthorityEvent::Kind::ReplayComplete) replayDone = true;
                if (ev.kind != AuthorityEvent::Kind::Output) continue;
                if (ev.start < lastEnd) ++overlaps;
                lastEnd = ev.end;
                if (replayDone) ++liveBatches;
            }
            pump(1);
        }
        liveSeen += liveBatches;
        ++rounds;
        auth->detach(id);
    }
    check(TerminalService::instance().remove(handle.id, 0), "remove pending-batch authority");
    check(rounds == kRounds && liveSeen >= 3 * kRounds,
          "pending-batch: stream alive across attach rounds");
    std::printf("INFO: pending-batch overlaps=%d\n", overlaps);
    check(overlaps == 0, "attach drains pending output batch: no overlapping Output ranges");
}

void testSessionViewFlow() {
    TerminalService::instance().resetForTests();
    auto *s = new TerminalSession();
    bool started = false, exited = false;
    int code = -1;
    QObject::connect(s, &TerminalSession::started, [&] { started = true; });
    QObject::connect(s, &TerminalSession::exited, [&](int c) {
        exited = true;
        code = c;
    });
    s->setOwnerKey("view-owner");
    QStringList args;
    args << "-c" << "printf 'abc\\r\\ndef'; sleep 0.2";
    s->start("/bin/sh", "/tmp", {}, 50, 12, args);
    check(waitUntil([&] { return started; }, 4000), "session started signal");
    check(waitUntil(
              [&] {
                  auto snap = s->snapshot();
                  return snap && snapshotText(*snap).contains("abc") &&
                         snapshotText(*snap).contains("def");
              },
              4000),
          "view snapshot receives replay output");
    auto snap = s->snapshot();
    check(snap && snap->cols == 50 && snap->rows == 12, "snapshot canonical dims");
    // selection/find on view
    s->select(SelectionOp::range(GridPoint::viewport(0, 0), GridPoint::viewport(2, 0)));
    check(s->selected_text() == std::optional<std::string>("abc"), "view selection text");
    check(s->hasSelection(), "view hasSelection");
    s->clearSelection();
    check(!s->hasSelection(), "view clearSelection");
    // keyboard/mouse encode via view (PTY echo) tested in input_test; here ensure methods safe
    s->sendFocus(true);
    s->sendMouse(GHOSTTY_MOUSE_ACTION_MOTION, GHOSTTY_MOUSE_BUTTON_UNKNOWN, 0, QPointF(4, 4),
                 QSizeF(400, 240), QSizeF(8, 18));
    check(!s->sendMouseWheel(true, 0, QPointF(4, 4), QSizeF(400, 240), QSizeF(8, 18)),
          "wheel without tracking returns false");
    check(waitUntil([&] { return exited; }, 5000), "session exited signal");
    check(code == 0, "exit code 0");
    check(s->status().kind == SessionStatusKind::Exited, "session status Exited");
    auto finalSnap = s->snapshot();
    check(finalSnap && snapshotText(*finalSnap).contains("abc"),
          "final snapshot available after exited");
    delete s;
}

void testSessionInteractiveAndResize() {
    TerminalService::instance().resetForTests();
    auto *s = new TerminalSession();
    bool started = false, exited = false;
    QObject::connect(s, &TerminalSession::started, [&] { started = true; });
    QObject::connect(s, &TerminalSession::exited, [&](int) { exited = true; });
    QStringList args;
    args << "-i";
    s->start("/bin/sh", "/tmp", {}, 60, 15, args);
    check(waitUntil([&] { return started; }, 4000), "interactive started");
    pump(100);
    s->write(QByteArrayLiteral("printf '\\033[31mcolor\\033[0m'\r"));
    check(waitUntil(
              [&] {
                  auto snap = s->snapshot();
                  return snap && snapshotText(*snap).contains("color");
              },
              4000),
          "interactive input/output");
    // programmatic resize CSI 8 ; rows ; cols t → canonical size
    s->write(QByteArrayLiteral("printf '\\033[8;20;70t'\r"));
    check(waitUntil(
              [&] {
                  auto snap = s->snapshot();
                  return snap && snap->cols == 70 && snap->rows == 20;
              },
              4000),
          "CSI 8t canonical resize reflected in view snapshot");
    // 程序化 canonical resize 后继续输入：输入帧必须携带新尺寸；若仍带旧
    // pane.size，authority input() 会把 canonical size/PTY 改回旧值。
    s->write(QByteArrayLiteral("echo AFTER-CSI\r"));
    check(waitUntil(
              [&] {
                  auto snap = s->snapshot();
                  return snap && snapshotText(*snap).contains("AFTER-CSI") && snap->cols == 70 &&
                         snap->rows == 20;
              },
              4000),
          "input after CSI 8t resize keeps canonical size");

    // authority query ownership: DA VT520 answered once by authority
    // 程序输出查询并由 sleep 占住前台（避免交互 shell 的 line editor 吃掉
    // reply）；应答经权威 VT → write_pty → Pty.write 回写后在 tty 回显可见。
    s->write(QByteArrayLiteral("printf '\\033[c'; sleep 0.5\r"));
    bool daOk = false;
    {
        QElapsedTimer dt;
        dt.start();
        while (dt.elapsed() < 2500) {
            if (auto snap = s->snapshot()) {
                if (snapshotText(*snap).contains("?65;22c")) {
                    daOk = true;
                    break;
                }
            }
            pump(20);
        }
    }
    check(daOk, "DA VT520 reply written back to PTY");
    // ensure no duplicate reply (view write_pty dropped / authority only once)
    pump(150);
    const std::string after = snapshotText(*s->snapshot());
    size_t first = after.find("?65;22c");
    size_t second =
        first == std::string::npos ? std::string::npos : after.find("?65;22c", first + 1);
    check(first != std::string::npos && second == std::string::npos,
          "DA reply not duplicated by view VT");
    s->write(QByteArrayLiteral("\x04"));
    s->terminate(300);
    check(waitUntil([&] { return exited; }, 5000), "interactive terminate -> exited");
    delete s;
}

void testThemeColorQueries() {
    auto occurrences = [](const QByteArray &hay, const QByteArray &needle) {
        qsizetype n = 0;
        qsizetype pos = 0;
        while ((pos = hay.indexOf(needle, pos)) != -1) {
            ++n;
            pos += needle.size();
        }
        return n;
    };
    TerminalService::instance().resetForTests();
    {
        auto *s = new TerminalSession();
        QByteArray raw;
        QObject::connect(s, &TerminalSession::rawOutput,
                         [&raw](const QByteArray &bytes) { raw.append(bytes); });
        s->setRawOutputTap(true);
        bool exited = false;
        QObject::connect(s, &TerminalSession::exited, [&exited](int) { exited = true; });
        // 初始亮色主题：start 前 setTheme 进入 pendingTheme，应同步到新 authority。
        s->setTheme(TerminalTheme::opencodeLight());
        QStringList args;
        args << "-c"
             << "sleep 0.2; printf "
                "'\\033]11;?\\007\\033]10;?\\007\\033]12;?\\007\\033[?996n'; sleep 0.4";
        s->start("/bin/sh", "/tmp", {}, 60, 12, args);
        const bool themed = waitUntil(
            [&] {
                return raw.contains("]11;rgb:fcfc/fcfc/fcfc") &&
                       raw.contains("]10;rgb:2121/1e1e/1e1e") &&
                       raw.contains("]12;rgb:2121/1e1e/1e1e") && raw.contains("[?997;2n");
            },
            4000);
        check(themed, "authority answers OSC 10/11/12 + CSI ?996n with initial host theme");
        check(occurrences(raw, "]11;rgb:fcfc/fcfc/fcfc") == 1 &&
                  occurrences(raw, "]10;rgb:2121/1e1e/1e1e") == 1 &&
                  occurrences(raw, "]12;rgb:2121/1e1e/1e1e") == 1 &&
                  occurrences(raw, "[?997;2n") == 1,
              "color query replies written once (view replies discarded)");
        check(waitUntil([&] { return exited; }, 4000), "initial theme query session exited");
        delete s;
    }
    {
        TerminalService::instance().resetForTests();
        auto *s = new TerminalSession();
        QByteArray raw;
        QObject::connect(s, &TerminalSession::rawOutput,
                         [&raw](const QByteArray &bytes) { raw.append(bytes); });
        s->setRawOutputTap(true);
        bool exited = false;
        QObject::connect(s, &TerminalSession::exited, [&exited](int) { exited = true; });
        QStringList args;
        args << "-c"
             << "printf '\\033[?2031hREADY'; sleep 0.5; "
                "printf '\\033]11;?\\007'; sleep 0.4";
        s->start("/bin/sh", "/tmp", {}, 60, 12, args);
        check(waitUntil([&] { return raw.contains("READY") && raw.contains("[?997;1n"); }, 4000),
              "mode 2031 enable immediately reports current dark scheme");
        check(occurrences(raw, "[?997;1n") == 1, "mode 2031 initial report sent once");
        raw.clear();
        // 运行中切亮色：只有暗→亮翻转才补发 mode 2031 报告。
        s->setTheme(TerminalTheme::opencodeLight());
        check(waitUntil([&] { return raw.contains("[?997;2n"); }, 4000),
              "authority pushes mode 2031 update on dark->light flip");
        check(occurrences(raw, "[?997;2n") == 1, "theme flip report sent once");
        raw.clear();
        s->setTheme(TerminalTheme::opencodeLight());
        pump(200);
        check(!raw.contains("[?997;2n") && !raw.contains("[?997;1n"),
              "same-scheme setTheme sends no spurious 2031 report");
        check(waitUntil([&] { return raw.contains("]11;rgb:fcfc/fcfc/fcfc"); }, 4000),
              "authority answers OSC 11 with light theme after runtime switch");
        check(waitUntil([&] { return exited; }, 5000), "theme switch session terminated");
        delete s;
    }
    {
        TerminalService::instance().resetForTests();
        auto *s = new TerminalSession();
        QByteArray raw;
        QObject::connect(s, &TerminalSession::rawOutput,
                         [&raw](const QByteArray &bytes) { raw.append(bytes); });
        s->setRawOutputTap(true);
        bool exited = false;
        QObject::connect(s, &TerminalSession::exited, [&exited](int) { exited = true; });
        QStringList args;
        args << "-c"
             << "printf '\\033]11;#112233\\007READY'; sleep 0.5; "
                "printf '\\033]11;?\\007\\033[?996n'; sleep 0.4";
        s->start("/bin/sh", "/tmp", {}, 60, 12, args);
        check(waitUntil([&] { return raw.contains("READY"); }, 4000), "override session started");
        raw.clear();
        s->setTheme(TerminalTheme::opencodeLight());
        check(
            waitUntil(
                [&] { return raw.contains("]11;rgb:1111/2222/3333") && raw.contains("[?997;2n"); },
                4000),
            "application OSC 11 override stays effective after host theme flip");
        check(occurrences(raw, "]11;rgb:1111/2222/3333") == 1,
              "overridden OSC 11 query reply written once");
        check(waitUntil([&] { return exited; }, 5000), "override session terminated");
        delete s;
    }
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    testVtSnapshotAndTheme();
    testAuthorityLifecycleAndRoles();
    testAuthorityAttachDrainsPendingBatch();
    testSessionViewFlow();
    testSessionInteractiveAndResize();
    testThemeColorQueries();
    std::printf("\n%d checks, %d failures\n", g_checks, g_fail);
    return g_fail == 0 ? 0 : 1;
}
