// terminal_core_test：新终端核心（Types/Marks/Selection/Find/Compress/Replay/
// ConnectionState/Handoff/Authority/VtCore/Session worker）headless 回归。
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QThread>
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <string>
#include <utility>

#include "Compress.h"
#include "Marks.h"
#include "Selection.h"
#include "Theme.h"
#include "Types.h"
#include "VtCore.h"
#include "authority/ReplayBuffer.h"
#include "authority/TerminalAuthority.h"
#include "session/ConnectionState.h"
#include "session/PublishState.h"
#include "session/TerminalSession.h"

namespace {

int g_failures = 0;
int g_checks = 0;

void check(bool ok, const std::string &what) {
    ++g_checks;
    if (!ok) {
        ++g_failures;
        std::fprintf(stderr, "FAIL: %s\n", what.c_str());
    } else {
        std::printf("PASS: %s\n", what.c_str());
    }
}

void pump(int ms) {
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < ms) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(2);
    }
}

template <typename Pred>
bool waitUntil(Pred pred, int timeoutMs = 5000) {
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        if (pred()) return true;
        QThread::msleep(2);
    }
    return pred();
}

const std::string &rowText(const TerminalSnapshot &snap, size_t row) {
    static std::string empty;
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row]) return empty;
    return snap.screen_rows[row]->text;
}

void testVtCore() {
    VtCore core;
    std::string err;
    check(core.init(40, 10, 1000, TerminalTheme::opencodeDark(), &err), "VtCore init");
    core.feed("hello \x1b[31mred\x1b[0m\r\nworld");
    TerminalSnapshot snap;
    check(core.buildSnapshot(&snap), "VtCore buildSnapshot");
    check(snap.cols == 40 && snap.rows == 10, "snapshot cols/rows");
    check(snap.screen_rows.size() == 10, "snapshot 10 rows");
    check(snap.screen_rows[0] && snap.screen_rows[0]->text.starts_with("hello red"),
          "row0 text hello red");
    check(snap.screen_rows[1] && snap.screen_rows[1]->text.starts_with("world"), "row1 text world");
    const auto &row0 = snap.screen_rows[0];
    bool redFound = false;
    for (size_t i = 6; i < 9 && i < row0->cells.size(); ++i) {
        if (row0->cells[i].fg.r == 0xe0 && row0->cells[i].fg.g == 0x6c) redFound = true;
    }
    check(redFound, "SGR red extracted");
    check(snap.cursor.col == 5 && snap.cursor.row == 1, "cursor position");
    check(snap.written == 25, "written byte counter");

    // KillLine：cmd+Backspace 经 encodeKey 专路映射 0x15（legacy 与 kitty 同口径）
    {
        KeyInput kill;
        kill.key = GHOSTTY_KEY_BACKSPACE;
        kill.cmd = true;
        check(core.encodeKey(kill) == std::string(1, '\x15'),
              "encodeKey cmd+Backspace -> 0x15 (legacy)");
        VtCore kitty;
        std::string kittyErr;
        check(kitty.init(40, 10, 1000, TerminalTheme::opencodeDark(), &kittyErr),
              "kitty VtCore init");
        kitty.feed("\x1b[>1u");
        check(kitty.encodeKey(kill) == std::string(1, '\x15'),
              "encodeKey cmd+Backspace -> 0x15 (kitty protocol on)");
    }

    core.select(SelectionOp::all());
    auto txt = core.selectedText();
    check(txt && txt->contains("hello red") && txt->contains("world"), "select all text");
    auto html = core.selectedHtml();
    check(html && html->contains("<"), "selected html");
    core.select(SelectionOp::clear());
    check(!core.hasSelection(), "clear selection");

    core.select(SelectionOp::range(GridPoint::viewport(0, 0), GridPoint::viewport(4, 0)));
    auto sel = core.selectedText();
    check(sel && *sel == "hello", "range selection text");
    core.select(SelectionOp::clear());

    core.find("wor");
    TerminalSnapshot fs;
    core.buildSnapshot(&fs);
    check(fs.find && fs.find->total == 1 && fs.find->hits.size() == 1 &&
              fs.find->hits[0].row == 1 && fs.find->hits[0].start == 0 && fs.find->hits[0].end == 2,
          "find view hit");
    core.find(std::nullopt);
    core.buildSnapshot(&fs);
    check(!fs.find, "find cleared");

    // OSC 8 hyperlink
    core.feed("\r\n\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\");
    core.buildSnapshot(&fs);
    auto link = core.hyperlinkAt(0, 2);
    check(link && *link == "https://example.com", "OSC8 hyperlink_at");

    // OSC 133 marks + timing
    Marks marks;
    const std::string oscA = "\x1b]133;A\x07";
    marks.next(reinterpret_cast<const uint8_t *>(oscA.data()), oscA.size());
    // 用已解析 body 直接 step
    marks.step("A", RowId{1, 0}, 1000);
    marks.step("C", std::nullopt, 1100);
    marks.step("D;0", std::nullopt, 1340);
    auto mark = marks.onRow(RowId{1, 0}, 42);
    check(mark && mark->exit == 0 && mark->ms == 240, "marks D;0 timing");

    // 续行/secondary/right A 不覆盖当前主 prompt 行
    Marks ps2Marks;
    ps2Marks.step("A", RowId{2, 0}, 1000);
    ps2Marks.step("A;redraw=0;k=c", RowId{9, 0}, 1010);
    ps2Marks.step("A;redraw=0;k=s", RowId{10, 0}, 1020);
    ps2Marks.step("A;redraw=1;k=r", RowId{11, 0}, 1030);
    ps2Marks.step("C", std::nullopt, 1100);
    ps2Marks.step("D;0", std::nullopt, 1200);
    check(ps2Marks.onRow(RowId{2, 0}, 7) && !ps2Marks.onRow(RowId{9, 0}, 7) &&
              !ps2Marks.onRow(RowId{10, 0}, 7) && !ps2Marks.onRow(RowId{11, 0}, 7),
          "marks continuation/secondary/right A keeps primary prompt row");

    // 分块扫描
    Marks scan;
    std::string stream = "xx\x1b]133;D;130\x07yy";
    std::optional<Marks::ScanHit> hit;
    size_t consumed = 0;
    std::string body;
    for (int i = 0; std::cmp_less(i, stream.size()); ++i) {
        const uint8_t b = static_cast<uint8_t>(stream[static_cast<size_t>(i)]);
        auto h = scan.next(&b, 1);
        if (h) {
            hit = h;
            body = h->body;
            consumed = static_cast<size_t>(i) + 1;
            break;
        }
    }
    check(hit && body == "D;130" && consumed == 14, "marks scanner cross-chunk");

    // regex-free: no raw escape in source issue; above used normal strings.
    VtCore mcore;
    mcore.init(40, 5, 100, TerminalTheme::opencodeDark());
    mcore.feed("\x1b]133;A\x07$ \x1b]133;C\x07\r\necho hi\r\nhi\r\n\x1b]133;D;0\x07\n$ ");
    TerminalSnapshot ms;
    mcore.buildSnapshot(&ms);
    check(!ms.marks.empty() && ms.marks.front().second.exit.has_value() &&
              ms.marks.front().second.exit.value_or(-1) == 0,
          "VtCore OSC133 mark in snapshot");

    // checkpoint（formatVt）必须带全终端模式：视图侧经 reset + resize + feed
    // 恢复后，鼠标/focus/bracketed paste/alt screen/kitty flags 不丢。否则
    // resize 一次就丢掉 opencode 启动时发过的 ?1000h/?1006h，鼠标点击失效。
    {
        VtCore authority;
        std::string aerr;
        check(authority.init(80, 24, 1000, TerminalTheme::opencodeDark(), &aerr),
              "checkpoint 夹具：authority init");
        authority.feed(
            "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h"
            "\x1b[?1006h\x1b[?2004h\x1b[>1u\x1b[?25l"
            "\x1b]4;12;#336699\x07\x1b]7;file:///tmp/checkpoint\x07"
            "\x1b]10;#112233\x1b\\\x1b]11;#445566\x1b\\\x1b]12;#778899\x1b\\"
            "checkpoint");
        authority.resize(70, 20, 8, 18);
        TerminalSnapshot authoritySnap;
        check(authority.buildSnapshot(&authoritySnap), "checkpoint 夹具：authority snapshot");
        const std::string checkpoint = authority.terminal().formatVt();
        check(!checkpoint.contains("\x1b[?2026h"),
              "checkpoint：不含瞬时 ?2026h（reset+feed 不卡 render hold）");

        VtCore view;
        std::string verr;
        check(view.init(80, 24, 1000, TerminalTheme::opencodeDark(), &verr),
              "checkpoint 夹具：view init");
        view.feed("stale");
        view.resetTerminal();
        view.resize(70, 20, 8, 18);
        view.feed(checkpoint);
        TerminalSnapshot restored;
        view.buildSnapshot(&restored);
        check(restored.cols == 70 && restored.rows == 20, "checkpoint：resize 后尺寸保持");
        check(restored.alt_screen && restored.mouse_tracking && restored.mouse_motion &&
                  restored.bracketed_paste && restored.focus_reporting &&
                  restored.kitty_keyboard_flags == 1,
              "checkpoint：恢复 alt screen / mouse / bracketed paste / focus / kitty");
        check(restored.fg == authoritySnap.fg && restored.bg == authoritySnap.bg &&
                  restored.cursor_color == authoritySnap.cursor_color,
              "checkpoint：OSC 10/11/12 有效前景/背景/光标色 parity");
        GhosttyColorRgb palette[256]{};
        check(ghostty_terminal_get(view.rawTerminal(), GHOSTTY_TERMINAL_DATA_COLOR_PALETTE,
                                   palette) == GHOSTTY_SUCCESS &&
                  palette[12].r == 0x33 && palette[12].g == 0x66 && palette[12].b == 0x99,
              "checkpoint：OSC 4 索引色板 parity");
        check(!restored.pwd.empty() && restored.pwd == authoritySnap.pwd,
              "checkpoint：pwd extra 复原");
        MouseInput click;
        click.kind = MouseKind::Press;
        click.button = MouseBtn::Left;
        click.x_px = 2 * 8 + 4;
        click.y_px = 3 * 18 + 9;
        check(view.encodeMouseAt(click, 70, 20, 8, 18) == "\x1b[<0;3;4M",
              "checkpoint：恢复后鼠标编码可用（SGR）");
        check(view.encodeFocus(true) == "\x1b[I", "checkpoint：恢复后 focus 上报可用");
    }
}

void testReplayAndState() {
    ReplayBuffer rb(10);
    rb.append(reinterpret_cast<const uint8_t *>("0123456789"), 10);
    check(rb.head() == 0 && rb.tail() == 10, "replay initial offsets");
    rb.append(reinterpret_cast<const uint8_t *>("abcdef"), 6);
    check(rb.head() == 6 && rb.tail() == 16 && rb.size() == 10, "replay drops to cap");
    auto all = rb.readFrom(0);
    check(all.truncated && all.availableOffset == 6 && all.endOffset == 16 &&
              std::string(all.bytes.begin(), all.bytes.end()) == "6789abcdef",
          "replay readFrom truncated");
    auto recent = rb.readFrom(12);
    check(!recent.truncated && std::string(recent.bytes.begin(), recent.bytes.end()) == "cdef",
          "replay readFrom recent");

    using session::Connection;
    using session::ConnectionEffect;
    using session::ConnectionEvent;
    using session::ConnectionKind;
    using session::Failure;
    using session::Handoff;
    using session::paceWindowUs;
    using session::PaneSizing;
    using session::PressureMode;
    using session::Size;
    using session::updatePressureMode;
    Connection c = Connection::initial();
    auto eff = c.step(ConnectionEvent::attached(true, Size{80, 24}));
    check(c.kind == ConnectionKind::Replaying && eff.size() == 1 &&
              eff[0].kind == ConnectionEffect::Kind::Resize && !eff[0].reset,
          "connection Attached -> Replaying + Resize(reset=false)");
    eff = c.step(ConnectionEvent::input({'a'}));
    check(eff.empty(), "input held while replaying");
    eff = c.step(ConnectionEvent::sizeChanged(Size{100, 30}));
    check(eff.empty(), "size desired during replaying");
    eff = c.step(ConnectionEvent::replayComplete());
    check(c.kind == ConnectionKind::Live && c.pane.sized && eff.size() == 1 &&
              eff[0].kind == ConnectionEffect::Kind::Send && eff[0].input &&
              eff[0].input.value_or(std::vector<uint8_t>{}) == std::vector<uint8_t>{'a'} &&
              eff[0].size == (Size{100, 30}),
          "ReplayComplete flushes held input at desired size");
    eff = c.step(ConnectionEvent::sizeChanged(Size{120, 40}));
    check(eff.size() == 1 && eff[0].kind == ConnectionEffect::Kind::Send && !eff[0].input,
          "live SizeChanged -> control Send");
    eff = c.step(ConnectionEvent::resized(Size{90, 20}, {1, 2, 3}, true));
    check(eff.size() == 1 && eff[0].kind == ConnectionEffect::Kind::Resize && eff[0].reset &&
              eff[0].checkpoint && eff[0].checkpoint.value_or(std::vector<uint8_t>{}).size() == 3,
          "Resized -> Resize(reset=true, checkpoint)");
    check(c.pane.sized && c.pane.size == (Size{90, 20}), "Resized syncs live pane size");
    eff = c.step(ConnectionEvent::input({'b'}));
    check(eff.size() == 1 && eff[0].kind == ConnectionEffect::Kind::Send && eff[0].input &&
              eff[0].size == (Size{90, 20}),
          "live Input after Resized sends canonical size");
    Connection cr = Connection::initial();
    eff = cr.step(ConnectionEvent::attached(true, Size{80, 24}));
    eff = cr.step(ConnectionEvent::sizeChanged(Size{70, 20}));
    eff = cr.step(ConnectionEvent::resized(Size{90, 20}, {}, false));
    check(eff.size() == 1 && eff[0].kind == ConnectionEffect::Kind::Resize && eff[0].reset,
          "Replaying Resized -> Resize(reset=true)");
    eff = cr.step(ConnectionEvent::replayComplete());
    check(cr.pane.sized && cr.pane.size == (Size{90, 20}) && eff.size() == 1 &&
              eff[0].kind == ConnectionEffect::Kind::Send && eff[0].size == (Size{90, 20}),
          "Replaying Resized syncs desired for ReplayComplete Send");
    Connection ca = Connection::initial();
    eff = ca.step(ConnectionEvent::sizeChanged(Size{80, 24}));
    eff = ca.step(ConnectionEvent::attached(true, Size{90, 20}));
    eff = ca.step(ConnectionEvent::replayComplete());
    check(ca.pane.sized && ca.pane.size == (Size{90, 20}) && eff.size() == 1 &&
              eff[0].kind == ConnectionEffect::Kind::Send && eff[0].size == (Size{90, 20}),
          "Restoring Attached syncs desired for ReplayComplete Send");
    eff = c.step(ConnectionEvent::controllerChanged(false));
    check(!c.controller, "ControllerChanged observer");
    eff = c.step(ConnectionEvent::attached(false, Size{80, 24}, 2));
    // 对终态无效；重新测 Outdated
    Connection c2 = Connection::initial();
    eff = c2.step(ConnectionEvent::attached(true, Size{80, 24}, 2));
    check(c2.kind == ConnectionKind::Failed && c2.failure == Failure::Outdated,
          "protocol mismatch -> Outdated");
    Connection c3 = Connection::initial();
    eff = c3.step(ConnectionEvent::exited(7));
    check(c3.kind == ConnectionKind::Exited && c3.exitCode == 7, "Exited accepted in Restoring");

    PaneSizing s;
    check(s.sampled(Size{80, 24}, 1000) == Size{80, 24}, "sizing first immediate");
    check(!s.sampled(Size{90, 24}, 1010), "sizing later debounced");
    check(s.deadlineMs() == 1110, "sizing deadline +100ms");
    check(!s.due(1109), "sizing not due yet");
    check(s.due(1110) == Size{90, 24}, "sizing due");

    // 权威 Resized 不得清掉更新的 pending；只有与之相同的 pending 才清
    PaneSizing sa;
    check(sa.sampled(Size{80, 24}, 1000) == Size{80, 24}, "sizing authority first immediate");
    check(!sa.sampled(Size{90, 24}, 1010), "sizing authority later debounced");
    sa.onAuthorityResized(Size{80, 24});
    check(sa.deadlineMs() == 1110, "authority resized keeps newer pending");
    check(sa.due(1110) == Size{90, 24}, "preserved pending still due");
    check(!sa.sampled(Size{100, 24}, 1200), "sizing authority next debounced");
    sa.onAuthorityResized(Size{100, 24});
    check(!sa.deadlineMs() && !sa.due(1300), "authority resized clears matching pending");

    Handoff h;
    check(h.claim() == Handoff::Claim::Publish, "handoff first claim publishes");
    h.notePublished(1000);
    check(h.claim() == Handoff::Claim::Wait, "handoff unread claim waits");
    check(h.read(2000), "handoff read returns wanted");
    check(h.claim() == Handoff::Claim::Publish, "handoff claim publishes after read");

    check(updatePressureMode(PressureMode::Normal, 19000) == PressureMode::Pressured,
          "pressure enter >=18ms");
    check(updatePressureMode(PressureMode::Pressured, 13000) == PressureMode::Pressured &&
              updatePressureMode(PressureMode::Pressured, 11000) == PressureMode::Normal,
          "pressure hysteresis exit <12ms");
    check(paceWindowUs(PressureMode::Pressured, 20000) == 16000 &&
              paceWindowUs(PressureMode::Pressured, 60000) == 33000 &&
              paceWindowUs(PressureMode::Normal, 60000) == 0,
          "pressure window clamp 16..33ms");
}

void testAuthorityAndSession() {
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "owner-test";
    create.command = "/bin/sh";
    create.args = {"-c", "printf 'hello\\r\\nworld'; sleep 0.2"};
    create.cols = 40;
    create.rows = 10;
    auto handle = TerminalService::instance().ensure("owner-test", create);
    check(handle.id != 0 && handle.authority, "service ensure creates authority");
    auto again = TerminalService::instance().ensure("owner-test", create);
    check(again.reused && again.id == handle.id, "service ensure reuses authority");

    auto auth = handle.authority;
    auto attached = auth->attach("att-1", 0, Role::Controller, false);
    check(attached.role == Role::Controller && attached.subscription,
          "authority attach controller");
    bool gotAttached = false, gotOutput = false, gotReplay = false, gotExit = false;
    std::string output;
    int exitCode = -99;
    QElapsedTimer t;
    t.start();
    AuthorityEvent ev;
    while (t.elapsed() < 4000 && !(gotExit && gotReplay)) {
        while (attached.subscription->tryPop(&ev)) {
            if (ev.kind == AuthorityEvent::Kind::Attached) gotAttached = true;
            if (ev.kind == AuthorityEvent::Kind::Output) {
                gotOutput = true;
                output.append(ev.bytes.begin(), ev.bytes.end());
            }
            if (ev.kind == AuthorityEvent::Kind::ReplayComplete) gotReplay = true;
            if (ev.kind == AuthorityEvent::Kind::Exited) {
                gotExit = true;
                exitCode = ev.exitCode.value_or(-1);
            }
        }
        pump(5);
    }
    check(gotAttached && gotOutput && gotReplay, "attach emits Attached/Output/ReplayComplete");
    check(output.contains("hello") && output.contains("world"), "authority output collected");
    check(gotExit && exitCode == 0, "authority exits with code 0");
    auto snap = auth->snapshot();
    check(snap.text.contains("hello") && !snap.checkpoint.empty(),
          "authority snapshot text + checkpoint");
    auto rows = auth->readRows(1);
    check(rows.size() == 1 && rows.back().contains("world"), "authority readRows tail");
    check(TerminalService::instance().remove(handle.id, 0), "service remove idempotent first");
    check(!TerminalService::instance().remove(handle.id, 0), "service remove idempotent second");

    // Session facade through authority/worker
    auto *session = new TerminalSession();
    bool started = false, exited = false;
    int sexit = -1;
    QObject::connect(session, &TerminalSession::started, [&] { started = true; });
    QObject::connect(session, &TerminalSession::exited, [&](int code) {
        exited = true;
        sexit = code;
    });
    QStringList args;
    args << "-c" << "printf 'abc\\r\\ndef'";
    session->start("/bin/sh", "/tmp", {}, 50, 12, args);
    check(waitUntil([&] { return started && exited; }, 5000), "session start/exited via authority");
    check(sexit == 0, "session exit code 0");
    pump(50);
    auto ss = session->snapshot();
    check(ss && ss->cols == 50 && ss->rows == 12, "session snapshot dimensions");
    check(ss && rowText(*ss, 0).starts_with("abc") && rowText(*ss, 1).starts_with("def"),
          "session snapshot screen content");
    check(session->status().kind == SessionStatusKind::Exited, "session status Exited");
    delete session;
}

void testInteractiveSession() {
    TerminalService::instance().resetForTests();
    auto *session = new TerminalSession();
    bool started = false, exited = false;
    QObject::connect(session, &TerminalSession::started, [&] { started = true; });
    QObject::connect(session, &TerminalSession::exited, [&](int) { exited = true; });
    QStringList args;
    args << "-i";
    session->start("/bin/sh", "/tmp", {}, 60, 15, args);
    check(waitUntil([&] { return started; }, 4000), "interactive session started");
    pump(100);
    // type a command; expect echo/output in snapshot
    session->write_bytes({'e', 'c', 'h', 'o', ' ', 'h', 'i', '\r'});
    auto got = waitUntil(
        [&] {
            auto s = session->snapshot();
            if (!s) return false;
            return std::ranges::any_of(
                s->screen_rows, [](const auto &row) { return row && row->text.contains("hi"); });
        },
        4000);
    check(got, "session input reaches PTY and output feeds view VT");
    session->terminate(200);
    check(waitUntil([&] { return exited; }, 5000), "session terminate emits exited");
    delete session;
}

void testResizePreservesInputModes() {
    TerminalService::instance().resetForTests();
    auto *session = new TerminalSession();
    bool started = false, exited = false;
    QObject::connect(session, &TerminalSession::started, [&] { started = true; });
    QObject::connect(session, &TerminalSession::exited, [&](int) { exited = true; });
    QStringList args;
    args << "-c"
         << "printf 'R\\033[?1000h\\033[?1002h\\033[?1003h\\033[?1004h\\033[?1006h"
            "\\033[?2004h\\033[>1u'; stty -echo -icanon; exec cat -v";
    session->start("/bin/sh", "/tmp", {}, 80, 24, args);
    check(waitUntil([&] { return started; }, 4000), "resize 模式夹具启动");
    auto modesReady = [&] {
        auto s = session->snapshot();
        return s && s->cols == 80 && s->mouse_tracking && s->focus_reporting &&
               s->bracketed_paste && s->kitty_keyboard_flags == 1;
    };
    check(waitUntil(modesReady, 4000), "resize 模式夹具：mouse/focus/paste/kitty 就绪");

    // 模拟切换容器/窗口 resize 触发的 canonical resize：authority 回 Resized
    // checkpoint，视图 reset + resize + feed 后模式仍须完整保留。
    session->resize(70, 20);
    std::shared_ptr<const TerminalSnapshot> after;
    const bool resized = waitUntil(
        [&] {
            after = session->snapshot();
            return after && after->cols == 70 && after->rows == 20;
        },
        4000);
    check(resized, "resize 后视图尺寸 70x20");
    check(after && after->mouse_tracking && after->focus_reporting && after->bracketed_paste &&
              after->kitty_keyboard_flags == 1,
          "resize 后 checkpoint 保留终端模式");

    const QSizeF surface(70 * 8, 20 * 18);
    const QSizeF cell(8, 18);
    const QPointF posPx(2 * 8 + 4, 3 * 18 + 9);
    session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, GHOSTTY_MOUSE_BUTTON_LEFT, 0, posPx, surface,
                       cell);
    session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, GHOSTTY_MOUSE_BUTTON_LEFT, 0, posPx, surface,
                       cell);
    const bool clicked = waitUntil(
        [&] {
            auto s = session->snapshot();
            if (!s) return false;
            return std::ranges::any_of(s->screen_rows, [](const auto &row) {
                return row && row->text.contains("^[[<0;3;4M");
            });
        },
        4000);
    check(clicked, "resize 后鼠标点击仍编码为 SGR 并写入 PTY");
    session->terminate(200);
    check(waitUntil([&] { return exited; }, 5000), "resize 模式夹具退出");
    delete session;
    TerminalService::instance().resetForTests();
}

void testVtOpsAndCompress() {
    VtCore core;
    std::string err;
    core.init(40, 5, 100, TerminalTheme::opencodeDark(), &err);
    core.feed("alpha beta gamma\r\nsecond line\r\nthird row");

    // SelectionOp: word/line/range/rect/extend/nudge/all/clear
    core.select(SelectionOp::word(GridPoint::viewport(7, 0)));
    auto wt = core.selectedText();
    check(wt && *wt == "beta", "selection word beta");
    core.select(SelectionOp::line(GridPoint::viewport(2, 1)));
    wt = core.selectedText();
    check(wt && wt->contains("second line"), "selection line second");
    core.select(SelectionOp::range(GridPoint::viewport(0, 0), GridPoint::viewport(4, 0)));
    wt = core.selectedText();
    check(wt && *wt == "alpha", "selection range alpha");
    core.select(SelectionOp::range(GridPoint::viewport(0, 0), GridPoint::viewport(2, 1), true));
    wt = core.selectedText();
    check(wt && wt->contains("alp") && wt->contains("sec"), "selection rectangular spans rows");
    core.select(SelectionOp::word(GridPoint::viewport(0, 0)));
    core.select(SelectionOp::extend(GridPoint::viewport(10, 0)));
    wt = core.selectedText();
    check(wt && wt->contains("alpha beta"), "selection extend");
    core.select(SelectionOp::all());
    check(core.hasSelection() && core.selectedText() && core.selectedHtml(),
          "selection all text/html");
    core.select(SelectionOp::clear());
    check(!core.hasSelection(), "selection clear");

    // nudge（有选区）
    core.select(SelectionOp::range(GridPoint::viewport(0, 0), GridPoint::viewport(4, 0)));
    core.select(SelectionOp::nudge(1, 0));
    auto nt = core.selectedText();
    check(nt && nt->contains("lpha"), "selection nudge extends end by 1");
    core.select(SelectionOp::clear());

    // find 命中/步进/清空
    core.find("a");
    TerminalSnapshot fs;
    core.buildSnapshot(&fs);
    check(fs.find.has_value() && fs.find.value().total >= 4, "find total matches >=4");
    const auto firstHits = fs.find.value_or(FindView{}).hits.size();
    check(firstHits >= 1, "find viewport hits nonempty");
    core.findStep(false);
    core.buildSnapshot(&fs);
    check(fs.find && !fs.find->hits.empty(), "find step newer keeps view");
    core.find(std::nullopt);
    core.buildSnapshot(&fs);
    check(!fs.find, "find cleared");

    // 输出 + scroll：snapshotDirty 不得被 scroll 清掉（handoff 未读推迟场景）
    {
        VtCore stale;
        std::string serr;
        stale.init(30, 5, 100, TerminalTheme::opencodeDark(), &serr);
        stale.feed("first");
        TerminalSnapshot s1;
        stale.buildSnapshot(&s1);
        stale.feed("\r\nLATEST-LINE");
        stale.scroll(ScrollOp::delta(0));
        TerminalSnapshot s2;
        stale.buildSnapshot(&s2);
        bool latest = false;
        for (const auto &row : s2.screen_rows)
            if (row && row->trimmedText().contains("LATEST-LINE")) latest = true;
        check(latest, "feed + scroll keeps Dirty (does not reuse stale rows)");
    }

    // RenderHold mode + prompt marks scroll
    core.feed("\r\n\x1b[?2026h");
    check(core.renderHeld(), "RenderHold ?2026h sets held");
    core.feed("\x1b[?2026l");
    check(!core.renderHeld(), "RenderHold ?2026l clears held");

    // scroll ops
    core.scroll(ScrollOp::top());
    TerminalSnapshot sc;
    core.buildSnapshot(&sc);
    check(sc.scrollbar.offset == 0, "scroll top offset=0");
    core.scroll(ScrollOp::bottom());
    core.buildSnapshot(&sc);
    check(sc.scrollbar.at_bottom, "scroll bottom at_bottom");

    // Compress 状态机：3s 闲置后驱动增量压缩
    VtCore big;
    big.init(80, 24, 10000, TerminalTheme::opencodeDark(), &err);
    std::string many;
    for (int i = 0; i < 300; ++i) many += "line " + std::to_string(i) + " filler text\r\n";
    big.feed(many);
    Compress comp(big.compressionActivity(), 0);
    check(comp.deadlineMs() == std::optional<uint64_t>(3000), "compress idle deadline 3000ms");
    auto d = Compress::runOnce(&big, &comp, 2999);
    check(d == std::optional<uint64_t>(3000), "compress no step before idle");
    d = Compress::runOnce(&big, &comp, 3000);
    bool steppingOrDone = !d.has_value() || *d == 3020;
    check(steppingOrDone, "compress triggers at idle (step interval 20ms or done)");
    uint64_t now = 3000;
    for (int i = 0; i < 8 && comp.deadlineMs(); ++i) {
        now += 20;
        d = Compress::runOnce(&big, &comp, now);
        if (!d) break;
        check(*d == now + 20, "compress step interval 20ms");
    }
}

void testStreamSessionAndAuthorityRoles() {
    // stream fixture: 无 PTY 确定性喂字节
    auto *stream = TerminalSession::spawnStream({}, {}, [] {});
    bool frameReady = false;
    QObject::connect(stream, &TerminalSession::frameReady, stream, [&] { frameReady = true; });
    stream->feedStream(QByteArrayLiteral("hello stream\r\nsecond"));
    check(waitUntil(
              [&] {
                  auto s = stream->snapshot();
                  return s && s->screen_rows.size() >= 2 && s->screen_rows[0] &&
                         s->screen_rows[0]->trimmedText().starts_with("hello stream");
              },
              3000),
          "spawnStream/feedStream snapshot");
    auto ssnap = stream->snapshot();
    check(ssnap && ssnap->cols == 80 && ssnap->rows == 24, "stream config default 80x24");
    check(stream->status().kind == SessionStatusKind::Connected, "stream status Connected");
    const uint64_t gen = stream->generation();
    stream->find("second");
    check(waitUntil(
              [&] {
                  auto s = stream->snapshot();
                  return s && s->find && s->find->total == 1;
              },
              2000) &&
              stream->generation() >= gen,
          "stream find + generation");
    check(!stream->peek() || stream->peek()->cols == 80, "stream peek");
    stream->setTheme(TerminalTheme::opencodeLight());
    check(waitUntil(
              [&] {
                  auto s = stream->snapshot();
                  return s && s->bg.r == 0xfc && s->bg.g == 0xfc;
              },
              2000),
          "stream setTheme light");
    delete stream;

    // Authority: observer 只读 / controller 变更 canonical size / resized checkpoint
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "roles-owner";
    create.command = "/bin/sh";
    create.args = {"-c", "cat"};
    create.cols = 40;
    create.rows = 10;
    auto handle = TerminalService::instance().ensure("roles-owner", create);
    check(handle.id != 0 && handle.authority, "roles ensure");
    auto auth = handle.authority;
    auto ctrl = auth->attach("ctrl", 0, Role::Controller, false);
    auto obs = auth->attach("obs", 0, Role::Observer, false);
    check(ctrl.role == Role::Controller && obs.role == Role::Observer, "roles assigned");
    // observer control/input 不改变 canonical size，不写 PTY
    AuthorityEvent drainEv;
    while (obs.subscription->tryPop(&drainEv)) {
    }
    auth->control("obs", 70, 20);
    pump(60);
    check(auth->info().size.cols == 40 && auth->info().size.rows == 10,
          "observer control ignored (canonical size unchanged)");
    // 先让终端有内容（echo 回显，checkpoint 非空），再测 canonical resize
    auth->input("ctrl", 40, 10, {'h', 'i', '\r'}, 8, 18);
    check(waitUntil([&] { return auth->snapshot().text.contains("hi"); }, 3000),
          "pre-resize input reaches PTY and snapshot");
    // controller control → canonical size + Resized(checkpoint) 广播
    auth->control("ctrl", 70, 20);
    bool gotResized = false;
    AuthorityEvent ev;
    QElapsedTimer rt;
    rt.start();
    while (rt.elapsed() < 2000 && !gotResized) {
        while (ctrl.subscription->tryPop(&ev)) {
            if (ev.kind == AuthorityEvent::Kind::Resized) {
                gotResized = ev.size.cols == 70 && ev.size.rows == 20 && !ev.checkpoint.empty();
            }
        }
        pump(10);
    }
    check(gotResized, "controller control → Resized with checkpoint");
    check(auth->info().size.cols == 70 && auth->info().size.rows == 20, "canonical size updated");
    // 程序输出经由 controller 输入可见（cat 需换行 -> 输入 hello\n 等回显）
    auth->input("ctrl", 70, 20, {'h', 'i', '\r'}, 8, 18);
    check(waitUntil(
              [&] {
                  auto snap2 = auth->snapshot();
                  return snap2.text.contains("hi");
              },
              3000),
          "controller input reaches PTY and authority snapshot");
    // observer 输入无效（不会改变输出）
    auth->input("obs", 70, 20, {'n', 'o', '\r'}, 8, 18);
    pump(100);
    // takeover 通知旧 controller ours=false
    auto ctrl2 = auth->attach("ctrl2", 0, Role::Controller, true);
    check(ctrl2.role == Role::Controller, "takeover new controller");
    bool oldDemoted = false;
    while (ctrl.subscription->tryPop(&ev)) {
        if (ev.kind == AuthorityEvent::Kind::ControllerChanged && !ev.ours) oldDemoted = true;
    }
    check(oldDemoted, "old controller notified ControllerChanged(ours=false)");
    // observer snapshot/readRows 可用
    check(!auth->readRows(5).empty(), "observer/any readRows works");
    check(!auth->snapshot().checkpoint.empty(), "authority checkpoint available");
    // service list/remove/shutdown
    bool listed = false;
    for (const auto &h : TerminalService::instance().list()) {
        if (h.id == handle.id) listed = true;
    }
    check(listed, "service list contains terminal");
    check(TerminalService::instance().remove(handle.id, 0), "service remove role team");
    TerminalService::instance().shutdown();
    // 生命周期：反复创建/移除（含关闭立即释放在任务线程安全收尾）
    for (int i = 0; i < 5; ++i) {
        TerminalCreate c;
        c.owner = "loop-" + std::to_string(i);
        c.command = "/bin/true";
        c.cols = 40;
        c.rows = 10;
        auto h = TerminalService::instance().ensure(c.owner, c);
        if (h.id != 0) TerminalService::instance().remove(h.id, 0);
    }
    pump(100);
    check(TerminalService::instance().activeCount() == 0, "service create/remove loop clean");
}

void testAuthorityViewSnapshotParity() {
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "parity-owner";
    create.command = "/bin/sh";
    create.args = {"-c", "printf 'alpha\\r\\nbeta\\033[3;4H'"};
    create.cols = 20;
    create.rows = 6;
    auto handle = TerminalService::instance().ensure("parity-owner", create);
    auto auth = handle.authority;
    check(handle.id != 0 && auth, "parity authority created");
    if (!auth) return;
    check(waitUntil([&] { return auth->info().status == ProcessStatusKind::Exited; }, 4000),
          "parity authority process exits");
    const auto a = auth->snapshot();
    check(a.text.contains("alpha") && a.text.contains("beta") && !a.checkpoint.empty(),
          "authority snapshot text/checkpoint");
    check(a.cursor_x == 3 && a.cursor_y == 2, "authority snapshot cursor (3,2)");

    auto *view = new TerminalSession();
    view->attachToAuthority(auth, handle.id, {}, true);
    std::shared_ptr<const TerminalSnapshot> v;
    const bool viewReady = waitUntil(
        [&] {
            v = view->snapshot();
            return v && v->cols == 20 && v->rows == 6 && v->cursor.col == 3 && v->cursor.row == 2 &&
                   v->screen_rows.size() >= 2 && v->screen_rows[0] && v->screen_rows[1] &&
                   v->screen_rows[0]->trimmedText().starts_with("alpha") &&
                   v->screen_rows[1]->trimmedText().starts_with("beta");
        },
        3000);
    check(viewReady, "view snapshot matches authority rows/cursor");
    if (viewReady && v) {
        check(v->cols == static_cast<int>(a.info.size.cols) &&
                  v->rows == static_cast<int>(a.info.size.rows),
              "authority/view canonical size parity");
        check(v->cursor.col == static_cast<int>(a.cursor_x) &&
                  v->cursor.row == static_cast<int>(a.cursor_y),
              "authority/view cursor parity");
        check(v->scrollbar.total >= static_cast<uint64_t>(v->rows),
              "view scrollbar reflects history");
    }
    delete view;
    TerminalService::instance().resetForTests();
}

void testProgramResizeOrdering() {
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "prog-resize-order";
    create.command = "/bin/sh";
    create.args = {"-c", "printf 'uniq-token\\033[8;5;30t'; sleep 0.2"};
    create.cols = 40;
    create.rows = 10;
    auto handle = TerminalService::instance().ensure("prog-resize-order", create);
    auto auth = handle.authority;
    check(handle.id != 0 && auth, "prog-resize authority created");
    if (!auth) return;
    auto *view = new TerminalSession();
    view->attachToAuthority(auth, handle.id, {}, true);
    std::shared_ptr<const TerminalSnapshot> v;
    const bool saw30 = waitUntil(
        [&] {
            v = view->snapshot();
            return v && v->cols == 30 && v->rows == 5;
        },
        3000);
    check(saw30, "program CSI 8t resize reaches view (30x5)");
    // 同块尾部文本已含在 Resized checkpoint 中，排在它之前的 Output 不应
    // 在 checkpoint 之后再被喂一次（否则同屏文本重复）。
    pump(300);
    v = view->snapshot();
    int count = 0;
    if (v) {
        std::string text;
        for (const auto &row : v->screen_rows) {
            if (!row) continue;
            text += row->trimmedText();
            text.push_back('\n');
        }
        size_t pos = 0;
        while ((pos = text.find("uniq-token", pos)) != std::string::npos) {
            ++count;
            pos += 10;
        }
    }
    check(count == 1, "program resize output not duplicated across Resized checkpoint");
    delete view;
    TerminalService::instance().resetForTests();
}

void testOsc133PromptRowFreshness() {
    VtCore core;
    std::string err;
    check(core.init(40, 12, 1000, TerminalTheme::opencodeDark(), &err),
          "OSC133 A row freshness init");
    core.setCellPixelSize(8, 18);
    core.resize(40, 12, 8, 18);
    TerminalSnapshot blank;
    check(core.buildSnapshot(&blank), "OSC133 A row freshness blank snapshot");
    const std::string raw = std::string("\x1b]133;A;redraw=1\x07\r\nP>") + std::string(35, ' ') +
                            "\x1b]133;B\x07\x1b]133;A;redraw=0;k=c\x07"
                            "dquote> \x1b]133;B\x07";
    core.feed(reinterpret_cast<const uint8_t *>(raw.data()), raw.size());
    TerminalSnapshot snap;
    check(core.buildSnapshot(&snap), "OSC133 A row freshness snapshot");
    std::string text;
    for (const auto &row : snap.screen_rows) {
        if (!row) continue;
        text += row->trimmedText();
        text.push_back('\n');
    }
    check(text.contains("P>") && text.contains("dquote>"),
          "OSC133 A mid-feed keeps previously written rows fresh");
}

std::string screenText(const TerminalSnapshot &snap) {
    std::string out;
    for (const auto &row : snap.screen_rows) {
        if (row) out += row->trimmedText();
        out.push_back('\n');
    }
    return out;
}

// real zsh 夹具的子进程环境：一次性 HOME/ZDOTDIR 隔离用户配置。Debian/Ubuntu 的
// /etc/zsh/zshrc 在 ID=ubuntu 时每次交互启动都跑 compinit，一次性 HOME 下 .zcompdump
// 每回重建，CI runner 上要好几秒，首个提示符被推出用例的等待预算（ubuntu 首跑 16 红）。
// 用 Debian 约定的开关跳过全局 compinit——这组用例验证的是 Steer 的 ZDOTDIR 链，
// 不是发行版补全。
std::vector<std::pair<std::string, std::string>> realZshEnv(const QString &user, bool zdotdir) {
    std::vector<std::pair<std::string, std::string>> env{{"HOME", user.toStdString()}};
    if (zdotdir) env.emplace_back("ZDOTDIR", user.toStdString());
    env.emplace_back("STEER_TEST", "1");
    env.emplace_back("skip_global_compinit", "1");
    return env;
}

// 失败现场：real zsh 组在 CI 上曾只有裸 FAIL 行，分不清「没就绪」与「布局不对」。
// 布局/标记类断言失败时把屏幕行（trim 后）与 raw 概要打到 stderr。
void dumpScreen(const std::shared_ptr<const TerminalSnapshot> &s) {
    if (!s) {
        std::fprintf(stderr, "  screen: <null>\n");
        return;
    }
    std::fprintf(stderr, "  screen %ux%u cursor=%u,%u\n", static_cast<unsigned>(s->cols),
                 static_cast<unsigned>(s->rows), static_cast<unsigned>(s->cursor.col),
                 static_cast<unsigned>(s->cursor.row));
    for (size_t i = 0; i < s->screen_rows.size(); ++i) {
        const auto &row = s->screen_rows[i];
        std::fprintf(stderr, "  [%2zu] |%s|\n", i, row ? row->trimmedText().c_str() : "<null>");
    }
}

void checkScreen(bool ok, const char *what, const std::shared_ptr<const TerminalSnapshot> &s) {
    check(ok, what);
    if (!ok) dumpScreen(s);
}

void checkMarks(bool ok, const char *what, const QByteArray &raw) {
    check(ok, what);
    if (!ok)
        std::fprintf(stderr, "  raw %lld bytes, first OSC133 A at %lld\n",
                     static_cast<long long>(raw.size()),
                     static_cast<long long>(raw.indexOf("\x1b]133;A")));
}

bool writeFakeZshScript(const QString &path) {
    QDir().mkpath(QFileInfo(path).absolutePath());
    QFile f(path);
    if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
    const char *script = R"SH(#!/bin/sh
cols_now() {
  sz=$(stty size 2>/dev/null)
  cols=${sz##* }
  [ -n "$cols" ] || cols=40
}
fill_line() {
  n=$((cols - 3))
  [ "$n" -lt 0 ] && n=0
  printf 'P>'
  i=0
  while [ "$i" -lt "$n" ]; do printf ' '; i=$((i + 1)); done
}
draw_prompt() {
  cols_now
  printf '\033]133;A;redraw=1\007\r\n'
  fill_line
  printf '\r\n\r\n> \033]133;B\007'
}
redraw_prompt() {
  printf '\r\r\033[3A\033[0m\033[27m\033[24m\033[J'
  draw_prompt
}
case "${FAKE_ZSH_MODE:-prompt}" in
  midseq)
    draw_prompt
    printf '\033]133;C\007'
    printf '\033[38;2'
    sleep 0.6
    printf ';1;2;3mOK\033[0m'
    while :; do sleep 0.05; done
    ;;
  ps2)
    cols_now
    printf '\033]133;A;redraw=1\007\r\n'
    fill_line
    printf '\r\n\r\n> echo "abc\033]133;B\007\r\n'
    printf '\033]133;A;redraw=0;k=c\007dquote> \033]133;B\007'
    trap 'printf "\r\r\033[0m\033[27m\033[24m\033[J\033]133;A;redraw=0;k=c\007dquote> \033]133;B\007"' WINCH
    while :; do sleep 0.05; done
    ;;
  *)
    trap redraw_prompt WINCH
    draw_prompt
    while :; do sleep 0.05; done
    ;;
esac
)SH";
    const bool written = f.write(script) >= 0;
    f.close();
    if (!written) return false;
    QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner |
                                    QFileDevice::ExeOwner | QFileDevice::ReadGroup |
                                    QFileDevice::ExeGroup | QFileDevice::ReadOther |
                                    QFileDevice::ExeOther);
    return true;
}

void testZshPromptRedrawOnResize() {
    QTemporaryDir tmp;
    check(tmp.isValid(), "zsh prompt-redraw temp dir");
    if (!tmp.isValid()) return;
    const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
    qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());

    const QString fakeDir = tmp.filePath(QStringLiteral("bin"));
    QDir().mkpath(fakeDir);
    const QString fakeZsh = QDir(fakeDir).filePath(QStringLiteral("zsh"));
    check(writeFakeZshScript(fakeZsh), "fake zsh script written");

    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "zsh-redraw-owner";
    create.command = fakeZsh.toStdString();
    // 非空 env 跳过 LoginShellEnv 登录探针，但仍走 loginShell + 集成注入路径
    create.env = {{"STEER_TEST", "1"}};
    create.cols = 40;
    create.rows = 12;
    auto handle = TerminalService::instance().ensure("zsh-redraw-owner", create);
    auto auth = handle.authority;
    check(handle.id != 0 && auth, "zsh-redraw authority created");
    if (!auth) {
        if (oldState.isEmpty())
            qunsetenv("STEER_STATE_ROOT");
        else
            qputenv("STEER_STATE_ROOT", oldState.toUtf8());
        return;
    }
    auto *view = new TerminalSession();
    TerminalConfig cfg;
    cfg.cols = 40;
    cfg.rows = 12;
    view->attachToAuthority(auth, handle.id, cfg, false, true);
    std::shared_ptr<const TerminalSnapshot> snap;
    auto layoutOk = [](const std::shared_ptr<const TerminalSnapshot> &s, int cols) {
        if (!s || std::cmp_not_equal(s->cols, cols) || std::cmp_not_equal(s->rows, 12) ||
            s->screen_rows.size() < size_t{4})
            return false;
        const auto &r0 = s->screen_rows[0];
        const auto &r1 = s->screen_rows[1];
        const auto &r2 = s->screen_rows[2];
        const auto &r3 = s->screen_rows[3];
        return r0 && r0->trimmedText().empty() && r1 && r1->trimmedText().starts_with("P>") && r2 &&
               r2->trimmedText().empty() && r3 && r3->trimmedText().starts_with(">");
    };
    const bool ready = waitUntil(
        [&] {
            snap = view->snapshot();
            return layoutOk(snap, 40);
        },
        3000);
    check(ready, "zsh-redraw initial prompt layout");
    // 连续调窄：若未在 reflow 前清 prompt，旧宽行折出额外行会让固定
    // `\e[3A` 重绘逐次下移留白；pre-clear 后 prompt 始终留在 0..3 行。
    for (int target : {30, 25, 20}) {
        view->resize(target, 12);
        const bool resized = waitUntil(
            [&] {
                snap = view->snapshot();
                return layoutOk(snap, target);
            },
            3000);
        check(resized, "zsh prompt redraw keeps layout on resize");
    }
    if (snap) check(snap->cursor.row == 3, "zsh-redraw cursor row preserved");
    delete view;
    TerminalService::instance().resetForTests();
    if (oldState.isEmpty())
        qunsetenv("STEER_STATE_ROOT");
    else
        qputenv("STEER_STATE_ROOT", oldState.toUtf8());
}

void testZshPromptRedrawEdgeCases() {
    auto layoutOk = [](const std::shared_ptr<const TerminalSnapshot> &s, int cols) {
        if (!s || std::cmp_not_equal(s->cols, cols) || std::cmp_not_equal(s->rows, 12) ||
            s->screen_rows.size() < size_t{4})
            return false;
        const auto &r0 = s->screen_rows[0];
        const auto &r1 = s->screen_rows[1];
        const auto &r2 = s->screen_rows[2];
        const auto &r3 = s->screen_rows[3];
        return r0 && r0->trimmedText().empty() && r1 && r1->trimmedText().starts_with("P>") && r2 &&
               r2->trimmedText().empty() && r3 && r3->trimmedText().starts_with(">");
    };

    // 1) VT 解析器停在半个 CSI 时 resize：pre-clear 必须因 VT_GROUND=false 跳过
    {
        QTemporaryDir tmp;
        check(tmp.isValid(), "midseq temp dir");
        if (!tmp.isValid()) return;
        const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
        qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());
        const QString fakeZsh = tmp.filePath(QStringLiteral("bin/zsh"));
        check(writeFakeZshScript(fakeZsh), "midseq fake zsh written");
        TerminalService::instance().resetForTests();
        TerminalCreate create;
        create.owner = "zsh-midseq";
        create.command = fakeZsh.toStdString();
        create.env = {{"STEER_TEST", "1"}, {"FAKE_ZSH_MODE", "midseq"}};
        create.cols = 40;
        create.rows = 12;
        auto handle = TerminalService::instance().ensure("zsh-midseq", create);
        auto *view = new TerminalSession();
        TerminalConfig cfg;
        cfg.cols = 40;
        cfg.rows = 12;
        view->attachToAuthority(handle.authority, handle.id, cfg, false, true);
        std::shared_ptr<const TerminalSnapshot> snap;
        const bool ready = waitUntil(
            [&] {
                snap = view->snapshot();
                return layoutOk(snap, 40);
            },
            3000);
        check(ready, "midseq prompt ready");
        view->resize(30, 12);
        const bool ok = waitUntil(
            [&] {
                snap = view->snapshot();
                return snap && std::cmp_equal(snap->cols, 30) && screenText(*snap).contains("OK");
            },
            3000);
        const std::string all = snap ? screenText(*snap) : std::string();
        check(ok && !all.contains("38;2") && !all.contains("[3") && !all.contains(";") &&
                  !all.contains("\xef\xbf\xbd"),
              "mid-CSI resize defers until ground and keeps VT stream intact");
        delete view;
        TerminalService::instance().resetForTests();
        if (oldState.isEmpty())
            qunsetenv("STEER_STATE_ROOT");
        else
            qputenv("STEER_STATE_ROOT", oldState.toUtf8());
    }

    // 2) PS2 续行编辑中 resize：跳过 pre-clear（续行只重绘当前行），保留主 prompt 与输入
    {
        QTemporaryDir tmp;
        check(tmp.isValid(), "ps2 temp dir");
        if (!tmp.isValid()) return;
        const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
        qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());
        const QString fakeZsh = tmp.filePath(QStringLiteral("bin/zsh"));
        check(writeFakeZshScript(fakeZsh), "ps2 fake zsh written");
        TerminalService::instance().resetForTests();
        TerminalCreate create;
        create.owner = "zsh-ps2";
        create.command = fakeZsh.toStdString();
        create.env = {{"STEER_TEST", "1"}, {"FAKE_ZSH_MODE", "ps2"}};
        create.cols = 40;
        create.rows = 12;
        auto handle = TerminalService::instance().ensure("zsh-ps2", create);
        auto *view = new TerminalSession();
        TerminalConfig cfg;
        cfg.cols = 40;
        cfg.rows = 12;
        view->attachToAuthority(handle.authority, handle.id, cfg, false, true);
        std::shared_ptr<const TerminalSnapshot> snap;
        auto ps2Ok = [&](int cols) {
            if (!snap || std::cmp_not_equal(snap->cols, cols)) return false;
            int pCount = 0;
            int dCount = 0;
            int pRow = -1;
            int inRow = -1;
            int dRow = -1;
            for (size_t i = 0; i < snap->screen_rows.size(); ++i) {
                const auto &row = snap->screen_rows[i];
                if (!row) continue;
                const std::string text = row->trimmedText();
                if (text.starts_with("P>")) {
                    ++pCount;
                    if (pRow < 0) pRow = static_cast<int>(i);
                }
                if (text.contains("> echo \"abc") && inRow < 0) inRow = static_cast<int>(i);
                if (text.contains("dquote>")) {
                    ++dCount;
                    if (dRow < 0) dRow = static_cast<int>(i);
                }
            }
            return pCount == 1 && dCount == 1 && pRow >= 0 && inRow > pRow && dRow > inRow;
        };
        const bool ready = waitUntil(
            [&] {
                snap = view->snapshot();
                return ps2Ok(40);
            },
            3000);
        check(ready, "ps2 initial prompt + continuation");
        view->resize(30, 12);
        const bool resized = waitUntil(
            [&] {
                snap = view->snapshot();
                return ps2Ok(30);
            },
            3000);
        check(resized, "PS2 resize preserves primary prompt/input/continuation");
        delete view;
        TerminalService::instance().resetForTests();
        if (oldState.isEmpty())
            qunsetenv("STEER_STATE_ROOT");
        else
            qputenv("STEER_STATE_ROOT", oldState.toUtf8());
    }
}

void testRealZshZdotdirPropagation(const QString &zsh) {
    QTemporaryDir tmp;
    check(tmp.isValid(), "real zsh zdotdir temp dir");
    if (!tmp.isValid()) return;
    const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
    qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());
    const QByteArray oldZdotdir = qgetenv("ZDOTDIR");
    qunsetenv("ZDOTDIR");
    const QString user = tmp.filePath(QStringLiteral("user"));
    const QString custom = user + QStringLiteral("/.config/zsh");
    QDir().mkpath(custom);
    auto writeFile = [](const QString &path, const QByteArray &bytes) {
        QFile f(path);
        if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
        const bool ok = f.write(bytes) >= 0;
        f.close();
        return ok;
    };
    const bool filesWritten =
        writeFile(user + "/.zshenv",
                  "print -r -- zshenv >> \"$HOME/order\"\n"
                  "ZDOTDIR=\"$HOME/.config/zsh\"\n") &&
        writeFile(custom + "/.zprofile", "print -r -- zprofile >> \"$HOME/order\"\n") &&
        writeFile(custom + "/.zshrc",
                  "print -r -- zshrc >> \"$HOME/order\"\n"
                  "print -r -- \"${(t)ZDOTDIR}\" >> \"$HOME/zdot_type\"\n"
                  "PROMPT='P> '\n"
                  "precmd_functions=()\n");
    check(filesWritten, "real zsh custom ZDOTDIR startup files written");

    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "real-zsh-zdotdir";
    create.command = zsh.toStdString();
    create.env = realZshEnv(user, false);
    create.cols = 40;
    create.rows = 12;
    auto handle = TerminalService::instance().ensure("real-zsh-zdotdir", create);
    auto *view = new TerminalSession();
    TerminalConfig cfg;
    cfg.cols = 40;
    cfg.rows = 12;
    view->attachToAuthority(handle.authority, handle.id, cfg, false, true);
    std::shared_ptr<const TerminalSnapshot> snap;
    const bool ready = waitUntil(
        [&] {
            snap = view->snapshot();
            return snap && screenText(*snap).contains("P>");
        },
        4000);
    checkScreen(ready, "real zsh .zshenv ZDOTDIR prompt ready", snap);
    {
        QFile orderFile(user + "/order");
        const bool opened = orderFile.open(QIODevice::ReadOnly);
        const QString order = opened ? QString::fromUtf8(orderFile.readAll()) : QString();
        const bool chainOk = opened && order.contains("zshenv") && order.contains("zprofile") &&
                             order.contains("zshrc");
        check(chainOk, "real zsh .zshenv ZDOTDIR change propagates to .zprofile/.zshrc");
        if (!chainOk) std::fprintf(stderr, "  order file: %s\n", qPrintable(order));
        QFile typeFile(user + "/zdot_type");
        const bool typeOpened = typeFile.open(QIODevice::ReadOnly);
        const QString type =
            typeOpened ? QString::fromUtf8(typeFile.readAll()).trimmed() : QString();
        const bool typeOk = typeOpened && type == "scalar";
        check(typeOk, "real zsh .zshenv ZDOTDIR keeps non-export attribute");
        if (!typeOk) std::fprintf(stderr, "  zdot_type: %s\n", qPrintable(type));
    }
    view->write(QByteArrayLiteral("exit\r"));
    pump(200);
    delete view;
    TerminalService::instance().resetForTests();
    if (oldState.isEmpty())
        qunsetenv("STEER_STATE_ROOT");
    else
        qputenv("STEER_STATE_ROOT", oldState.toUtf8());
    if (oldZdotdir.isNull())
        qunsetenv("ZDOTDIR");
    else
        qputenv("ZDOTDIR", oldZdotdir);
}

void testRealZshWrappedInputResize(const QString &zsh) {
    QTemporaryDir tmp;
    check(tmp.isValid(), "real zsh wrapped input temp dir");
    if (!tmp.isValid()) return;
    const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
    qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());
    const QString user = tmp.filePath(QStringLiteral("user"));
    QDir().mkpath(user);
    auto writeFile = [](const QString &path, const QByteArray &bytes) {
        QFile f(path);
        if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
        const bool ok = f.write(bytes) >= 0;
        f.close();
        return ok;
    };
    const bool filesWritten = writeFile(user + "/.zshenv", ":\n") &&
                              writeFile(user + "/.zshrc",
                                        "setopt PROMPT_SUBST\n"
                                        "_u_prompt() {\n"
                                        "  local n=$(( COLUMNS - 3 ))\n"
                                        "  [ \"$n\" -lt 0 ] && n=0\n"
                                        "  local pad=$(printf '%*s' \"$n\" '')\n"
                                        "  print -nr -- \"P>${pad}\"$'\\n\\n'\"❯ \"\n"
                                        "}\n"
                                        "_u_precmd() { PROMPT='$(_u_prompt)' }\n"
                                        "precmd_functions=()\n"
                                        "precmd_functions+=(_u_precmd)\n");
    check(filesWritten, "real zsh wrapped input startup files written");

    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "real-zsh-wrap";
    create.command = zsh.toStdString();
    create.env = realZshEnv(user, true);
    create.cols = 40;
    create.rows = 12;
    auto handle = TerminalService::instance().ensure("real-zsh-wrap", create);
    auto *view = new TerminalSession();
    TerminalConfig cfg;
    cfg.cols = 40;
    cfg.rows = 12;
    view->attachToAuthority(handle.authority, handle.id, cfg, false, true);
    std::shared_ptr<const TerminalSnapshot> snap;
    auto layoutOk = [](const std::shared_ptr<const TerminalSnapshot> &s, int cols) {
        if (!s || std::cmp_not_equal(s->cols, cols) || std::cmp_not_equal(s->rows, 12) ||
            s->screen_rows.size() < size_t{3})
            return false;
        int promptRows = 0;
        for (const auto &row : s->screen_rows) {
            if (row && row->trimmedText().starts_with("P>")) ++promptRows;
        }
        const auto &r0 = s->screen_rows[0];
        const auto &r1 = s->screen_rows[1];
        const auto &r2 = s->screen_rows[2];
        return promptRows == 1 && r0 && r0->trimmedText().starts_with("P>") && r1 &&
               r1->trimmedText().empty() && r2 && r2->trimmedText().starts_with("❯");
    };
    const bool ready = waitUntil(
        [&] {
            snap = view->snapshot();
            return layoutOk(snap, 40);
        },
        4000);
    checkScreen(ready, "real zsh wrapped input initial prompt layout", snap);
    auto joined = [](const TerminalSnapshot &s) {
        std::string out;
        for (const auto &row : s.screen_rows) {
            if (row) out += row->trimmedText();
        }
        return out;
    };
    // 40 列单行 33 字符输入（光标列 35）缩到 30：恢复光标列必须钳到新宽度内
    view->write(QByteArrayLiteral("echo 1234567890123456789012345678"));
    const bool singleReady = waitUntil(
        [&] {
            snap = view->snapshot();
            return snap && joined(*snap).contains("123456789012345678");
        },
        3000);
    checkScreen(singleReady, "real zsh single-line input entered", snap);
    view->resize(30, 12);
    const bool shrunk = waitUntil(
        [&] {
            snap = view->snapshot();
            return layoutOk(snap, 30) && joined(*snap).contains("123456789012345678");
        },
        3000);
    checkScreen(shrunk, "real zsh shrink clamps cursor column and keeps prompt layout", snap);
    // 继续输入使其折行，再连续缩窄：主 prompt 仍需按语义行定位
    view->write(QByteArrayLiteral("abcdefghijklmnopqrstuvwxyz"));
    const bool appended = waitUntil(
        [&] {
            snap = view->snapshot();
            return snap && joined(*snap).contains("abcdefghijklmnop");
        },
        3000);
    check(appended, "real zsh wrapped input appended");
    for (int target : {24, 18}) {
        view->resize(target, 12);
        const bool resized = waitUntil(
            [&] {
                snap = view->snapshot();
                return layoutOk(snap, target) && joined(*snap).contains("abcdefghijklmnop");
            },
            3000);
        checkScreen(resized, "real zsh resize after wrapped input keeps prompt layout", snap);
    }
    view->write(QByteArrayLiteral("\x03"));
    pump(150);
    view->write(QByteArrayLiteral("exit\r"));
    pump(200);
    delete view;
    TerminalService::instance().resetForTests();
    if (oldState.isEmpty())
        qunsetenv("STEER_STATE_ROOT");
    else
        qputenv("STEER_STATE_ROOT", oldState.toUtf8());
}

void testRealZshZloginHooks(const QString &zsh) {
    QTemporaryDir tmp;
    check(tmp.isValid(), "real zsh zlogin temp dir");
    if (!tmp.isValid()) return;
    const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
    qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());
    const QString user = tmp.filePath(QStringLiteral("user"));
    QDir().mkpath(user);
    auto writeFile = [](const QString &path, const QByteArray &bytes) {
        QFile f(path);
        if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
        const bool ok = f.write(bytes) >= 0;
        f.close();
        return ok;
    };
    const bool filesWritten = writeFile(user + "/.zshenv", ":\n") &&
                              writeFile(user + "/.zshrc",
                                        "PROMPT='P> '\n"
                                        "precmd_functions=()\n"
                                        "preexec_functions=()\n") &&
                              writeFile(user + "/.zlogin",
                                        "precmd_functions=()\n"
                                        "preexec_functions=()\n");
    check(filesWritten, "real zsh zlogin hook reset fixtures written");
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "real-zsh-zlogin";
    create.command = zsh.toStdString();
    create.env = realZshEnv(user, true);
    create.cols = 40;
    create.rows = 12;
    auto handle = TerminalService::instance().ensure("real-zsh-zlogin", create);
    auto *view = new TerminalSession();
    QByteArray raw;
    QObject::connect(view, &TerminalSession::rawOutput,
                     [&raw](const QByteArray &bytes) { raw += bytes; });
    view->setRawOutputTap(true);
    TerminalConfig cfg;
    cfg.cols = 40;
    cfg.rows = 12;
    view->attachToAuthority(handle.authority, handle.id, cfg, false, true);
    std::shared_ptr<const TerminalSnapshot> snap;
    const bool ready = waitUntil(
        [&] {
            snap = view->snapshot();
            return snap && screenText(*snap).contains("P>");
        },
        4000);
    checkScreen(ready, "real zsh .zlogin reset hooks prompt ready", snap);
    checkMarks(raw.contains("\x1b]133;A;redraw=1") && raw.contains("\x1b]133;B"),
               "real zsh .zlogin hook reset still installs prompt marks", raw);
    raw.clear();
    view->write(QByteArrayLiteral("echo hi\r"));
    const bool preexec = waitUntil([&] { return raw.contains("\x1b]133;C"); }, 3000);
    check(preexec, "real zsh .zlogin hook reset still installs preexec mark");
    view->write(QByteArrayLiteral("exit\r"));
    pump(200);
    delete view;
    TerminalService::instance().resetForTests();
    if (oldState.isEmpty())
        qunsetenv("STEER_STATE_ROOT");
    else
        qputenv("STEER_STATE_ROOT", oldState.toUtf8());
}

void testRealZshIntegration() {
    const QString zsh = QStandardPaths::findExecutable(QStringLiteral("zsh"));
    if (zsh.isEmpty()) {
        std::printf("SKIP: real zsh integration (zsh not found)\n");
        return;
    }
    QTemporaryDir tmp;
    check(tmp.isValid(), "real zsh temp dir");
    if (!tmp.isValid()) return;
    const QString oldState = qEnvironmentVariable("STEER_STATE_ROOT");
    qputenv("STEER_STATE_ROOT", tmp.filePath(QStringLiteral("state")).toUtf8());
    const QString user = tmp.filePath(QStringLiteral("user"));
    QDir().mkpath(user);
    auto writeFile = [](const QString &path, const QByteArray &bytes) {
        QFile f(path);
        if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
        const bool ok = f.write(bytes) >= 0;
        f.close();
        return ok;
    };
    const bool filesWritten =
        writeFile(user + "/.zshenv",
                  "print -r -- \"zshenv:${ZDOTDIR-<unset>}\" >> \"$HOME/order\"\n") &&
        writeFile(user + "/.zprofile",
                  "print -r -- \"zprofile:${ZDOTDIR-<unset>}\" >> \"$HOME/order\"\n") &&
        writeFile(user + "/.zlogin",
                  "print -r -- \"zlogin:${ZDOTDIR-<unset>}\" >> \"$HOME/order\"\n") &&
        writeFile(user + "/.zshrc",
                  "print -r -- \"zshrc:${ZDOTDIR-<unset>}\" >> \"$HOME/order\"\n"
                  "setopt KSH_ARRAYS\n"
                  "setopt PROMPT_SUBST\n"
                  "_u_prompt() {\n"
                  "  local n=$(( COLUMNS - 3 ))\n"
                  "  [ \"$n\" -lt 0 ] && n=0\n"
                  "  local pad=$(printf '%*s' \"$n\" '')\n"
                  "  print -nr -- \"P>${pad}\"$'\\n\\n'\"❯ \"\n"
                  "}\n"
                  "_u_precmd() { PROMPT='$(_u_prompt)' }\n"
                  "_u_hook2() { print -r -- hook2 >> \"$HOME/hook2.log\"; }\n"
                  "precmd_functions=()\n"
                  "precmd_functions+=(_u_precmd _u_hook2)\n");
    check(filesWritten, "real zsh user startup files written");

    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "real-zsh";
    create.command = zsh.toStdString();
    create.env = realZshEnv(user, true);
    create.cols = 40;
    create.rows = 12;
    auto handle = TerminalService::instance().ensure("real-zsh", create);
    auto *view = new TerminalSession();
    QByteArray raw;
    QObject::connect(view, &TerminalSession::rawOutput,
                     [&raw](const QByteArray &bytes) { raw += bytes; });
    view->setRawOutputTap(true);
    TerminalConfig cfg;
    cfg.cols = 40;
    cfg.rows = 12;
    view->attachToAuthority(handle.authority, handle.id, cfg, false, true);
    std::shared_ptr<const TerminalSnapshot> snap;
    auto layoutOk = [](const std::shared_ptr<const TerminalSnapshot> &s, int cols) {
        if (!s || std::cmp_not_equal(s->cols, cols) || std::cmp_not_equal(s->rows, 12) ||
            s->screen_rows.size() < size_t{3})
            return false;
        const auto &r0 = s->screen_rows[0];
        const auto &r1 = s->screen_rows[1];
        const auto &r2 = s->screen_rows[2];
        return r0 && r0->trimmedText().starts_with("P>") && r1 && r1->trimmedText().empty() && r2 &&
               r2->trimmedText().starts_with("❯");
    };
    const bool ready = waitUntil(
        [&] {
            snap = view->snapshot();
            return layoutOk(snap, 40);
        },
        4000);
    checkScreen(ready, "real zsh initial prompt layout (user precmd rebuilds PROMPT)", snap);
    checkMarks(raw.contains("\x1b]133;A;redraw=1") && raw.contains("\x1b]133;B"),
               "real zsh first prompt carries redraw marks (hook ordering)", raw);
    {
        QFile orderFile(user + "/order");
        const bool opened = orderFile.open(QIODevice::ReadOnly);
        const QString order = opened ? QString::fromUtf8(orderFile.readAll()) : QString();
        const bool chainOk = opened && order.contains("zshenv:" + user) &&
                             order.contains("zprofile:" + user) &&
                             order.contains("zshrc:" + user) && order.contains("zlogin:" + user);
        check(chainOk, "real zsh ZDOTDIR chain sources user startup files");
        if (!chainOk) std::fprintf(stderr, "  order file: %s\n", qPrintable(order));
    }
    for (int target : {30, 24}) {
        view->resize(target, 12);
        const bool resized = waitUntil(
            [&] {
                snap = view->snapshot();
                return layoutOk(snap, target);
            },
            3000);
        checkScreen(resized, "real zsh prompt layout preserved on resize", snap);
    }
    raw.clear();
    view->write(QByteArrayLiteral("echo \"abc"));
    pump(200);
    view->write(QByteArrayLiteral("\r"));
    auto ps2LayoutOk = [](const std::shared_ptr<const TerminalSnapshot> &s, int cols) {
        if (!s || std::cmp_not_equal(s->cols, cols) || std::cmp_not_equal(s->rows, 12) ||
            s->screen_rows.size() < size_t{4})
            return false;
        int pCount = 0;
        int ps2Count = 0;
        int pRow = -1;
        int inputRow = -1;
        int ps2Row = -1;
        for (size_t i = 0; i < s->screen_rows.size(); ++i) {
            const auto &row = s->screen_rows[i];
            if (!row) continue;
            const std::string text = row->trimmedText();
            if (text.starts_with("P>")) {
                ++pCount;
                if (pRow < 0) pRow = static_cast<int>(i);
            }
            if (text.starts_with("❯") && text.contains("echo \"abc") && inputRow < 0)
                inputRow = static_cast<int>(i);
            if (text.contains("dquote>")) {
                ++ps2Count;
                if (ps2Row < 0) ps2Row = static_cast<int>(i);
            }
        }
        return pCount == 1 && ps2Count == 1 && inputRow > pRow && ps2Row > inputRow;
    };
    const bool ps2 = waitUntil(
        [&] {
            snap = view->snapshot();
            return ps2LayoutOk(snap, 24);
        },
        3000);
    checkScreen(ps2 && raw.contains("\x1b]133;A;redraw=0;k=c"),
                "real zsh enters PS2 with continuation mark", snap);
    view->resize(18, 12);
    const bool ps2Resized = waitUntil(
        [&] {
            snap = view->snapshot();
            return ps2LayoutOk(snap, 18);
        },
        3000);
    checkScreen(ps2Resized, "real zsh PS2 resize preserves prompt/input/continuation layout", snap);
    view->write(QByteArrayLiteral("\x03"));
    const bool hookSurvives = waitUntil(
        [&] {
            QFile hookFile(user + "/hook2.log");
            if (!hookFile.open(QIODevice::ReadOnly)) return false;
            return QString::fromUtf8(hookFile.readAll()).count(QStringLiteral("hook2")) >= 2;
        },
        3000);
    check(hookSurvives, "real zsh precmd hook survives KSH_ARRAYS reorder");
    view->write(QByteArrayLiteral("exit\r"));
    pump(200);
    delete view;
    TerminalService::instance().resetForTests();
    if (oldState.isEmpty())
        qunsetenv("STEER_STATE_ROOT");
    else
        qputenv("STEER_STATE_ROOT", oldState.toUtf8());
    testRealZshZdotdirPropagation(zsh);
    testRealZshWrappedInputResize(zsh);
    testRealZshZloginHooks(zsh);
}

void testLateAttachExited() {
    TerminalService::instance().resetForTests();
    TerminalCreate create;
    create.owner = "late-owner";
    create.command = "/bin/sh";
    create.args = {"-c", "printf 'late data'"};
    create.cols = 40;
    create.rows = 8;
    auto handle = TerminalService::instance().ensure("late-owner", create);
    auto auth = handle.authority;
    check(waitUntil([&] { return auth->info().status == ProcessStatusKind::Exited; }, 4000),
          "authority process exits");
    const auto snap = auth->snapshot();
    check(snap.text.contains("late data"), "exited snapshot text retained");
    check(!snap.checkpoint.empty(), "exited checkpoint retained");
    auto late = auth->attach("late-view", auth->replayTail(), Role::Observer, false);
    check(late.role == Role::Observer, "late observer attach to exited authority");
    bool attached = false, replayDone = false, exited = false;
    int exitCode = -1;
    AuthorityEvent ev;
    while (late.subscription->tryPop(&ev)) {
        if (ev.kind == AuthorityEvent::Kind::Attached) attached = true;
        if (ev.kind == AuthorityEvent::Kind::ReplayComplete) replayDone = true;
        if (ev.kind == AuthorityEvent::Kind::Exited) {
            exited = true;
            exitCode = ev.exitCode.value_or(-99);
        }
    }
    check(attached && replayDone && exited && exitCode == 0,
          "late attach after exit: Attached+ReplayComplete+Exited(0)");
    // view attachToAuthority on exited authority gets retained snapshot
    auto *view = new TerminalSession();
    view->attachToAuthority(auth, handle.id, {}, true);
    check(waitUntil(
              [&] {
                  auto vs = view->snapshot();
                  return vs && !vs->screen_rows.empty() && vs->screen_rows[0] &&
                         vs->screen_rows[0]->trimmedText().starts_with("late data");
              },
              3000),
          "view attachToAuthority gets exited snapshot");
    delete view;
    TerminalService::instance().resetForTests();
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    testVtCore();
    testReplayAndState();
    testAuthorityAndSession();
    testInteractiveSession();
    testResizePreservesInputModes();
    testVtOpsAndCompress();
    testStreamSessionAndAuthorityRoles();
    testAuthorityViewSnapshotParity();
    testProgramResizeOrdering();
    testOsc133PromptRowFreshness();
    testZshPromptRedrawOnResize();
    testZshPromptRedrawEdgeCases();
    testRealZshIntegration();
    testLateAttachExited();
    std::printf("\n%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
