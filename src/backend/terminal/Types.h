#pragma once

// 终端核心公共类型（对齐 OpenCode Rune 终端 `crates/terminal/src/types.rs` +
// `process-daemon` 的权威层数据结构）。本文件保持纯值类型：不依赖 Qt，Qt 桥接
// 在 TerminalSession/TerminalItem 中完成。

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "GhosttyVt.h"

// ---- 主题色 ----

struct Rgb {
    uint8_t r = 0;
    uint8_t g = 0;
    uint8_t b = 0;

    friend constexpr bool operator==(const Rgb &, const Rgb &) = default;
};

struct TerminalTheme {
    bool dark = true;
    Rgb fg{0xd4, 0xd4, 0xd4};
    Rgb bg{0x19, 0x15, 0x15};
    Rgb cursor{0xd4, 0xd4, 0xd4};
    float selectionAlpha = 0.25f;
    Rgb ansiBase[16] = {};

    static TerminalTheme opencodeDark();
    static TerminalTheme opencodeLight();
    static TerminalTheme fromPal(bool dark, Rgb fg, Rgb bg, Rgb cursor, Rgb accent, Rgb success,
                                 Rgb danger);
    // 旧 v1 Paper 主题（仅兼容测试夹具；产品路径由宿主主题生成）。
    static TerminalTheme paper();
};

// ---- 紧凑字素簇句柄（4B，等价 Rust Grapheme） ----

struct Grapheme {
    uint32_t bits = 0;

    static constexpr Grapheme empty() { return {}; }
    static Grapheme fromRowSlice(const std::string &text, size_t start, size_t len);
    bool isEmpty() const { return bits == 0; }
    bool isSlice() const { return (bits & 0x80000000u) != 0; }
    std::optional<uint32_t> singleChar() const {
        if (bits == 0 || isSlice()) return std::nullopt;
        return bits;
    }
    std::optional<std::pair<size_t, size_t>> sliceRange() const {
        if (!isSlice()) return std::nullopt;
        const size_t start = bits & 0xFFFFFu;
        const size_t len = (bits >> 20) & 0x7FFu;
        return std::pair{start, start + len};
    }
    friend constexpr bool operator==(const Grapheme &, const Grapheme &) = default;
};

// ---- 单元格 ----

struct CellFlags {
    uint16_t bits = 0;
    static constexpr uint16_t Bold = 1u << 0;
    static constexpr uint16_t Italic = 1u << 1;
    static constexpr uint16_t Faint = 1u << 2;
    static constexpr uint16_t Blink = 1u << 3;
    static constexpr uint16_t Inverse = 1u << 4;
    static constexpr uint16_t Invisible = 1u << 5;
    static constexpr uint16_t Strikethrough = 1u << 6;
    static constexpr uint16_t Overline = 1u << 7;
    static constexpr uint16_t Wide = 1u << 8;
    static constexpr uint16_t WideSpacerTail = 1u << 9;
    static constexpr uint16_t Hyperlink = 1u << 10;

    bool contains(CellFlags other) const { return (bits & other.bits) == other.bits; }
    bool contains(uint16_t bit) const { return (bits & bit) == bit; }
    void set(uint16_t bit) { bits |= bit; }
    friend constexpr bool operator==(const CellFlags &, const CellFlags &) = default;
};

enum class UnderlineKind : uint8_t {
    None = 0,
    Single = 1,
    Double = 2,
    Curly = 3,
    Dotted = 4,
    Dashed = 5,
};

// 16 字节紧凑单元格（对齐 Rust `RenderedCell` 16B 契约）。
struct RenderedCell {
    Grapheme grapheme;
    std::optional<Rgb> underline_color;
    CellFlags flags;
    Rgb fg;
    uint8_t width = 1;
    UnderlineKind underline = UnderlineKind::None;
    bool selected = false;

    friend bool operator==(const RenderedCell &, const RenderedCell &) = default;
};
static_assert(sizeof(RenderedCell) == 16, "RenderedCell 必须保持 16 字节紧凑布局");

struct BgSpan {
    uint16_t start_col = 0;
    uint16_t end_col = 0;  // exclusive
    std::optional<Rgb> color;
    bool selected = false;

    friend bool operator==(const BgSpan &, const BgSpan &) = default;
};

// 128 位行身份（跨平台；格稳定跨滚动）。
struct RowId {
    uint64_t lo = 0;
    uint64_t hi = 0;

    friend constexpr bool operator==(const RowId &, const RowId &) = default;
    friend constexpr bool operator!=(const RowId &, const RowId &) = default;
    friend constexpr bool operator<(const RowId &a, const RowId &b) {
        return a.hi < b.hi || (a.hi == b.hi && a.lo < b.lo);
    }
};

struct RowIdHash {
    size_t operator()(const RowId &id) const noexcept {
        uint64_t h = id.lo ^ (id.hi + 0x9e3779b97f4a7c15ull + (id.lo << 6) + (id.lo >> 2));
        return static_cast<size_t>(h ^ (h >> 32));
    }
};

struct TerminalRow {
    RowId id;
    uint64_t content_hash = 0;
    bool wrapped = false;
    bool ascii_1to1 = false;
    std::vector<RenderedCell> cells;
    std::vector<BgSpan> bg_spans;
    std::string text;  // 多码点字素簇的 UTF-8 切片源

    // 去掉行尾空格的文本视图（不分配）。
    size_t trimmedSize() const;
    std::string trimmedText() const;
    std::string clusterStr(Grapheme g) const;
    std::string cellString(const RenderedCell &cell) const;
    void pushCellText(const RenderedCell &cell, std::string *out) const;
    size_t estimatedBytes() const;
};

// ---- 光标 / 滚动条 / 视图状态 ----

enum class CursorShape : uint8_t { Bar, Block, Underline, HollowBlock };

struct CursorSnapshot {
    uint16_t col = 0;
    uint16_t row = 0;
    CursorShape shape = CursorShape::Bar;
    bool in_viewport = true;
    bool wide_tail = false;
    bool visible = true;
    bool blinking = true;
    bool password_input = false;
};

struct ScrollbarSnapshot {
    uint64_t total = 0;
    uint64_t offset = 0;
    uint64_t len = 0;
    bool at_bottom = true;
};

struct FindHit {
    uint16_t row = 0;
    uint16_t start = 0;
    uint16_t end = 0;  // inclusive
    bool selected = false;

    friend bool operator==(const FindHit &, const FindHit &) = default;
};

struct FindView {
    size_t total = 0;
    std::optional<size_t> selected;
    std::vector<FindHit> hits;
};

struct CommandMark {
    std::optional<int> exit;
    uint32_t ms = 0;

    friend bool operator==(const CommandMark &, const CommandMark &) = default;
};

struct HyperlinkRun {
    uint16_t row = 0;
    uint16_t startCol = 0;
    uint16_t endCol = 0;  // exclusive
    std::string url;
};

struct TerminalSnapshot {
    uint16_t cols = 0;
    uint16_t rows = 0;
    std::vector<std::shared_ptr<TerminalRow>> screen_rows;
    CursorSnapshot cursor;
    ScrollbarSnapshot scrollbar;
    Rgb fg;
    Rgb bg;
    Rgb cursor_color;
    float selection_alpha = 0.25f;
    bool alt_screen = false;
    bool mouse_tracking = false;
    bool mouse_motion = false;
    bool mouse_sgr_pixels = false;
    bool bracketed_paste = false;
    bool focus_reporting = false;
    uint8_t kitty_keyboard_flags = 0;
    std::string title;
    std::string pwd;
    uint64_t bell_count = 0;
    std::optional<FindView> find;
    std::vector<HyperlinkRun> hyperlinks;  // 视图层 OSC 8 超链接缓存（避免 hover 同步回查 worker）
    std::vector<std::pair<uint16_t, CommandMark>> marks;
    uint64_t written = 0;

    static TerminalSnapshot blank(uint16_t cols, uint16_t rows, const TerminalTheme &theme);
    size_t estimatedBytes() const;
};

// ---- 操作类型 ----

struct ScrollOp {
    enum class Kind { Delta, Top, Bottom, Row, Prompt };
    Kind kind = Kind::Delta;
    intptr_t arg = 0;

    static ScrollOp delta(intptr_t d) { return {Kind::Delta, d}; }
    static ScrollOp top() { return {Kind::Top, 0}; }
    static ScrollOp bottom() { return {Kind::Bottom, 0}; }
    static ScrollOp row(size_t r) { return {Kind::Row, static_cast<intptr_t>(r)}; }
    static ScrollOp prompt(intptr_t d) { return {Kind::Prompt, d}; }
};

struct GridPoint {
    enum class Kind { Viewport, Screen, Active };
    Kind kind = Kind::Viewport;
    uint16_t col = 0;
    uint32_t row = 0;

    static GridPoint viewport(uint16_t c, uint16_t r) { return {Kind::Viewport, c, r}; }
    static GridPoint screen(uint16_t c, uint32_t r) { return {Kind::Screen, c, r}; }
    static GridPoint active(uint16_t c, uint16_t r) { return {Kind::Active, c, r}; }
};

struct SelectionOp {
    enum class Kind { Range, Word, Line, All, Clear, Extend, Nudge };
    Kind kind = Kind::Clear;
    GridPoint start;
    GridPoint end;
    bool rectangular = false;
    int16_t dx = 0;
    int16_t dy = 0;

    static SelectionOp range(GridPoint a, GridPoint b, bool rect = false) {
        SelectionOp op;
        op.kind = Kind::Range;
        op.start = a;
        op.end = b;
        op.rectangular = rect;
        return op;
    }
    static SelectionOp word(GridPoint p) {
        SelectionOp op;
        op.kind = Kind::Word;
        op.start = p;
        op.end = p;
        return op;
    }
    static SelectionOp line(GridPoint p) {
        SelectionOp op;
        op.kind = Kind::Line;
        op.start = p;
        op.end = p;
        return op;
    }
    static SelectionOp all() {
        SelectionOp op;
        op.kind = Kind::All;
        return op;
    }
    static SelectionOp clear() {
        SelectionOp op;
        op.kind = Kind::Clear;
        return op;
    }
    static SelectionOp extend(GridPoint p) {
        SelectionOp op;
        op.kind = Kind::Extend;
        op.end = p;
        return op;
    }
    static SelectionOp nudge(int16_t dx, int16_t dy) {
        SelectionOp op;
        op.kind = Kind::Nudge;
        op.dx = dx;
        op.dy = dy;
        return op;
    }
};

// ---- 输入类型 ----

enum class KeyAction : uint8_t { Release, Press, Repeat };

struct KeyInput {
    std::optional<std::string> text;
    std::optional<uint32_t> unshifted_codepoint;
    GhosttyKey key = GHOSTTY_KEY_UNIDENTIFIED;
    KeyAction action = KeyAction::Press;
    bool shift = false;
    bool ctrl = false;
    bool alt = false;
    bool cmd = false;

    static KeyInput press(GhosttyKey k, std::string t = {});
};

enum class MouseKind : uint8_t { Press, Release, Move };
enum class MouseBtn : uint8_t {
    None,
    Left,
    Right,
    Middle,
    WheelUp,
    WheelDown,
    WheelLeft,
    WheelRight,
    Back,
    Forward
};

struct MouseInput {
    float x_px = 0.0f;
    float y_px = 0.0f;
    MouseKind kind = MouseKind::Move;
    MouseBtn button = MouseBtn::None;
    bool shift = false;
    bool ctrl = false;
    bool alt = false;
    bool cmd = false;
};

enum class VtEventKind : uint8_t {
    Bell,
    TitleChanged,
    PwdChanged,
    RenderHold,
    ClipboardWrite,
    ClipboardRead,
    DesktopNotification,
    ProgressReport,
    Reset
};

struct VtEvent {
    VtEventKind kind = VtEventKind::Bell;
    std::string text;
    std::string aux;
    bool flag = false;
    int value = 0;  // progress state / exit code / clipboard location 等
    int extra = 0;  // progress percent 等

    static VtEvent bell() {
        VtEvent e;
        e.kind = VtEventKind::Bell;
        return e;
    }
    static VtEvent titleChanged(std::string s) {
        VtEvent e;
        e.kind = VtEventKind::TitleChanged;
        e.text = std::move(s);
        return e;
    }
    static VtEvent pwdChanged(std::string s) {
        VtEvent e;
        e.kind = VtEventKind::PwdChanged;
        e.text = std::move(s);
        return e;
    }
    static VtEvent renderHold(bool held) {
        VtEvent e;
        e.kind = VtEventKind::RenderHold;
        e.flag = held;
        return e;
    }
};

// ---- 会话配置 / 状态 / 视图恢复 ----

struct TerminalConfig {
    uint16_t cols = 80;
    uint16_t rows = 24;
    uint32_t cell_w_px = 8;
    uint32_t cell_h_px = 18;
    size_t scrollback_lines = 10000;
    TerminalTheme theme = TerminalTheme::opencodeDark();
};

// 仅用于测试夹具（spawnStream 录制字节流重放）；产品不做画面持久化（D4）。
struct RestoreState {
    std::vector<uint8_t> buffer;
    uint16_t cols = 0;
    uint16_t rows = 0;
    uint64_t scroll_y = 0;
    uint32_t cursor = 0;
};

enum class SessionStatusKind : uint8_t { Connecting, Connected, Exited, Failed };

struct SessionStatus {
    SessionStatusKind kind = SessionStatusKind::Connecting;
    std::optional<int> exitCode;
    std::string reason;
};

// ---- 权威层数据模型 ----

using TerminalId = uint64_t;

enum class Role : uint8_t { Controller, Observer };

struct ProcessSize {
    uint16_t cols = 100;
    uint16_t rows = 30;
    friend constexpr bool operator==(const ProcessSize &, const ProcessSize &) = default;
};

struct ProcessOutputRange {
    uint64_t head = 0;
    uint64_t tail = 0;
};

enum class ProcessStatusKind : uint8_t { Running, Exited, Failed };

struct ProcessInfo {
    TerminalId id = 0;
    int64_t pid = -1;
    std::string command;
    std::vector<std::string> args;
    std::string cwd;
    std::string group_id;  // owner (sheet id)
    std::string title;
    std::optional<std::string> user_title;
    ProcessStatusKind status = ProcessStatusKind::Running;
    std::optional<int> exit_code;
    std::optional<int> signal;
    std::string failed_message;
    ProcessSize size;
    ProcessOutputRange output;
    std::optional<std::string> foreground;
    int64_t started_at_ms = 0;
    std::optional<int64_t> exited_at_ms;
};

struct TerminalCreate {
    std::string owner;
    uint16_t cols = 100;
    uint16_t rows = 30;
    std::string command;
    std::vector<std::string> args;
    std::string cwd;
    std::vector<std::pair<std::string, std::string>> env;
    std::string title;
    uint32_t cell_w_px = 8;
    uint32_t cell_h_px = 18;
    bool loginShell = true;  // 真实终端路径：登录 shell + 登录 env 探针
    // 权威 VT 的默认前景/背景/调色板与颜色方案（OSC 10/11/12、CSI ?996n
    // 等查询应答的事实源）；由视图把宿主主题同步进来。
    TerminalTheme theme = TerminalTheme::opencodeDark();
};

struct TerminalSnapshotInfo {
    ProcessInfo info;
    std::string text;
    std::vector<uint8_t> checkpoint;
    uint32_t cursor_x = 0;
    uint32_t cursor_y = 0;
};

struct ReplayWindow {
    uint64_t requested_offset = 0;
    uint64_t available_offset = 0;
    uint64_t end_offset = 0;
    bool truncated = false;
};

class AuthoritySubscription;

struct AttachResult {
    ProcessInfo info;
    Role role = Role::Observer;
    uint64_t generation = 0;
    ReplayWindow replay;
    bool failed = false;
    std::string error;
    std::shared_ptr<AuthoritySubscription> subscription;
};
