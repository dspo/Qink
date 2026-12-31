#include "GhosttyTerminal.h"

#include <algorithm>
#include <cstring>
#include <format>

#include "Theme.h"
#include "boundary/ffi.h"

struct GhosttyTerminal::CallbackState {
    GhosttyCallbacks callbacks;
    std::vector<std::string> ptyWrites;
    std::vector<std::string> replyWrites;
    bool inClipboardReply = false;
    bool renderHeld = false;
};

namespace {

std::string ghosttyStringToStd(const GhosttyString &s) {
    if (!s.ptr || s.len == 0) return {};
    return std::string(steer::boundary::ffi::charsOf(s.ptr), s.len);
}

// checkpoint extras 逐字段手写：ghostty-vt bump 改布局时这里编译失败，必须
// 重新核对 GhosttyFormatterTerminalExtra/ScreenExtra 全字段（升级清单见
// third_party/ghostty-vt/README.md 与 docs/dependency-management.md D3）。
static_assert(
    sizeof(GhosttyFormatterTerminalExtra) == 32 && sizeof(GhosttyFormatterScreenExtra) == 16,
    "ghostty-vt formatter extras layout changed: re-check checkpoint extras completeness");

bool terminalRgb(GhosttyTerminalRaw term, GhosttyTerminalData data, GhosttyColorRgb *out) {
    return term && ghostty_terminal_get(term, data, out) == GHOSTTY_SUCCESS;
}

bool sameRgb(const GhosttyColorRgb &a, const GhosttyColorRgb &b) {
    return a.r == b.r && a.g == b.g && a.b == b.b;
}

void appendOverrideOsc(std::string *out, int osc, GhosttyTerminalRaw term,
                       GhosttyTerminalData effective, GhosttyTerminalData defaultData) {
    GhosttyColorRgb eff{};
    if (!terminalRgb(term, effective, &eff)) return;
    GhosttyColorRgb def{};
    // 仅当存在 OSC 10/11/12 override（有效色 ≠ 默认色）时追加：默认色由
    // setColors 随宿主主题同步，写进 checkpoint 会变成本地 OSC override，
    // 后续主题切换时视图会保留陈旧颜色。
    if (terminalRgb(term, defaultData, &def) && sameRgb(eff, def)) return;
    const auto r = static_cast<unsigned int>(eff.r);
    const auto g = static_cast<unsigned int>(eff.g);
    const auto b = static_cast<unsigned int>(eff.b);
    *out += std::format("\x1b]{};rgb:{:02x}{:02x}/{:02x}{:02x}/{:02x}{:02x}\x1b\\", osc, r, r, g, g,
                        b, b);
}

std::string formatTerminalInternal(GhosttyTerminalRaw term, GhosttyFormatterFormat fmt, bool unwrap,
                                   bool trim, bool checkpoint) {
    if (!term) return {};
    GhosttyFormatter formatter = nullptr;
    GhosttyFormatterTerminalOptions opts = GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalOptions);
    opts.emit = fmt;
    opts.unwrap = unwrap;
    opts.trim = trim;
    opts.extra.size = sizeof(opts.extra);
    opts.extra.screen.size = sizeof(opts.extra.screen);
    if (checkpoint) {
        // checkpoint 经 reset + feed 恢复视图终端：必须带全模式（alt screen、
        // 鼠标跟踪、focus 上报、bracketed paste）、kitty 键盘 flags、光标与
        // 索引色板（OSC 4）等，否则 resize 后 opencode 这类只在启动发一次
        // DECSET 的 TUI 会静默丢鼠标交互。
        //
        // 实测预算（Apple clang，1.4.0）：80x24 稀疏 shell 368B→6044B（palette
        // +5522B 占绝大部分，256 条 OSC 4 被刻意接受）；200x60 满屏 TUI
        // 8898B→14710B（×1.7）；单次 34µs→43µs（×1.3）。checkpoint 只在
        // attach 与 canonical resize 产生，无帧级调用点。
        //
        // pwd=true：1.4.0 formatter 输出 ESC]7;<uri><NUL>ESC\（URI 与 ST 间
        // 夹一个裸 NUL）；视图解析器容忍、取回 pwd 无 NUL，留注防后人踩坑。
        opts.extra.palette = true;  // 256 条 OSC 4 是体积大头，刻意接受
        opts.extra.modes = true;
        opts.extra.scrolling_region = true;
        opts.extra.tabstops = true;
        opts.extra.pwd = true;  // 1.4.0 OSC 7 末尾带裸 NUL，视图解析器容忍
        opts.extra.keyboard = true;
        opts.extra.screen.cursor = true;
        opts.extra.screen.style = true;
        opts.extra.screen.hyperlink = true;
        opts.extra.screen.protection = true;
        opts.extra.screen.kitty_keyboard = true;
        opts.extra.screen.charsets = true;
    }
    if (ghostty_formatter_terminal_new(nullptr, &formatter, term, opts) != GHOSTTY_SUCCESS)
        return {};
    uint8_t *buf = nullptr;
    size_t len = 0;
    std::string out;
    if (ghostty_formatter_format_alloc(formatter, nullptr, &buf, &len) == GHOSTTY_SUCCESS && buf) {
        out.assign(steer::boundary::ffi::charsOf(buf), len);
        ghostty_free(nullptr, buf, len);
    }
    ghostty_formatter_free(formatter);
    return out;
}

}  // namespace

GhosttyTerminal::GhosttyTerminal() = default;

GhosttyTerminal::~GhosttyTerminal() {
    if (m_renderState) ghostty_render_state_free(m_renderState);
    m_renderState = nullptr;
    if (m_terminal) ghostty_terminal_free(m_terminal);
    m_terminal = nullptr;
    // callback state 必须在 terminal free 之后释放（回调 userdata 契约）。
    m_state.reset();
}

GhosttyTerminal::CallbackState *GhosttyTerminal::stateOf(void *userdata) {
    return static_cast<CallbackState *>(userdata);
}

bool GhosttyTerminal::init(uint16_t cols, uint16_t rows, GhosttyCallbacks callbacks,
                           std::string *error) {
    if (m_terminal) {
        if (error) *error = "terminal already initialized";
        return false;
    }
    cols = std::max<uint16_t>(cols, 1);
    rows = std::max<uint16_t>(rows, 1);
    GhosttyTerminalRaw term = nullptr;
    const GhosttyResult rc = ghostty_terminal_new(nullptr, &term, cols, rows);
    if (rc != GHOSTTY_SUCCESS || !term) {
        if (error)
            *error = "ghostty_terminal_new failed (" + std::to_string(static_cast<int>(rc)) + ")";
        return false;
    }
    m_terminal = term;
    m_state = std::make_unique<CallbackState>();
    m_state->callbacks = std::move(callbacks);

    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_USERDATA, m_state.get());
    if (m_state->callbacks.writePty) {
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_WRITE_PTY,
                             steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onWritePty));
    }
    if (m_state->callbacks.bell) {
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_BELL,
                             steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onBell));
    }
    if (m_state->callbacks.titleChanged) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_TITLE_CHANGED,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onTitleChanged));
    }
    if (m_state->callbacks.pwdChanged) {
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_PWD_CHANGED,
                             steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onPwdChanged));
    }
    if (m_state->callbacks.colorScheme) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_COLOR_SCHEME,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onColorScheme));
    }
    if (m_state->callbacks.size) {
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_SIZE,
                             steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onSize));
    }
    if (m_state->callbacks.deviceAttributes) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onDeviceAttributes));
    }
    if (m_state->callbacks.renderHold) {
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_RENDER_HOLD,
                             steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onRenderHold));
    }
    if (m_state->callbacks.resizeWindow) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_RESIZE_WINDOW,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onResizeWindow));
    }
    if (m_state->callbacks.reset) {
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_RESET,
                             steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onReset));
    }
    if (m_state->callbacks.semanticPrompt) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_SEMANTIC_PROMPT,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onSemanticPrompt));
    }
    if (m_state->callbacks.notification) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_DESKTOP_NOTIFICATION,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onDesktopNotification));
    }
    if (m_state->callbacks.progress) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_PROGRESS_REPORT,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onProgressReport));
    }
    if (m_state->callbacks.clipboardWrite) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onClipboardWrite));
    }
    if (m_state->callbacks.clipboardRead) {
        ghostty_terminal_set(
            m_terminal, GHOSTTY_TERMINAL_OPT_CLIPBOARD_READ,
            steer::boundary::ffi::callbackPointer(&GhosttyTerminal::onClipboardRead));
    }
    return true;
}

void GhosttyTerminal::reset() {
    if (m_terminal) ghostty_terminal_reset(m_terminal);
}

void GhosttyTerminal::feed(const uint8_t *data, size_t len) {
    if (!m_terminal || !data || len == 0) return;
    ghostty_terminal_vt_write(m_terminal, data, len);
}

void GhosttyTerminal::resize(uint16_t cols, uint16_t rows, uint32_t cellWPx, uint32_t cellHPx) {
    if (!m_terminal) return;
    cols = std::max<uint16_t>(cols, 1);
    rows = std::max<uint16_t>(rows, 1);
    ghostty_terminal_resize(m_terminal, cols, rows, std::max<uint32_t>(cellWPx, 1),
                            std::max<uint32_t>(cellHPx, 1));
}

void GhosttyTerminal::scrollViewport(intptr_t delta) {
    if (!m_terminal) return;
    GhosttyTerminalScrollViewport v{};
    v.tag = GHOSTTY_SCROLL_VIEWPORT_DELTA;
    v.value.delta = delta;
    ghostty_terminal_scroll_viewport(m_terminal, v);
}

void GhosttyTerminal::scrollToTop() {
    if (!m_terminal) return;
    GhosttyTerminalScrollViewport v{};
    v.tag = GHOSTTY_SCROLL_VIEWPORT_TOP;
    ghostty_terminal_scroll_viewport(m_terminal, v);
}

void GhosttyTerminal::scrollToBottom() {
    if (!m_terminal) return;
    GhosttyTerminalScrollViewport v{};
    v.tag = GHOSTTY_SCROLL_VIEWPORT_BOTTOM;
    ghostty_terminal_scroll_viewport(m_terminal, v);
}

void GhosttyTerminal::scrollToRow(size_t row) {
    if (!m_terminal) return;
    GhosttyTerminalScrollViewport v{};
    v.tag = GHOSTTY_SCROLL_VIEWPORT_ROW;
    v.value.row = row;
    ghostty_terminal_scroll_viewport(m_terminal, v);
}

void GhosttyTerminal::scrollByPrompt(intptr_t delta) {
    if (!m_terminal) return;
    GhosttyTerminalScrollViewport v{};
    v.tag = GHOSTTY_SCROLL_VIEWPORT_DELTA_PROMPT;
    v.value.delta_prompt = delta;
    ghostty_terminal_scroll_viewport(m_terminal, v);
}

void GhosttyTerminal::setOption(GhosttyTerminalOption option, const void *value) {
    if (m_terminal) ghostty_terminal_set(m_terminal, option, value);
}

void GhosttyTerminal::setScrollbackMaxBytes(size_t bytes) {
    setOption(GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &bytes);
}

void GhosttyTerminal::setScrollbackMaxLines(size_t lines) {
    setOption(GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &lines);
}

void GhosttyTerminal::setTerminfoName(const std::string &name) {
    GhosttyString s{steer::boundary::ffi::bytesOf(name.data()), name.size()};
    setOption(GHOSTTY_TERMINAL_OPT_TERMINFO_NAME, &s);
}

void GhosttyTerminal::setColors(const TerminalTheme &theme) {
    if (!m_terminal) return;
    const auto palette = terminalFullPalette(theme);
    auto toFfi = [](Rgb c) {
        GhosttyColorRgb out;
        out.r = c.r;
        out.g = c.g;
        out.b = c.b;
        return out;
    };
    const GhosttyColorRgb fg = toFfi(theme.fg);
    const GhosttyColorRgb bg = toFfi(theme.bg);
    const GhosttyColorRgb cursor = toFfi(theme.cursor);
    GhosttyColorRgb ffiPalette[256];
    for (int i = 0; i < 256; ++i) {
        ffiPalette[i].r = palette[static_cast<size_t>(i)].r;
        ffiPalette[i].g = palette[static_cast<size_t>(i)].g;
        ffiPalette[i].b = palette[static_cast<size_t>(i)].b;
    }
    setOption(GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg);
    setOption(GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg);
    setOption(GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &cursor);
    setOption(GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, ffiPalette);
}

void GhosttyTerminal::setDefaultCursor(bool barAndBlink) {
    if (!m_terminal) return;
    const GhosttyTerminalCursorStyle style =
        barAndBlink ? GHOSTTY_TERMINAL_CURSOR_STYLE_BAR : GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK;
    const bool blink = barAndBlink;
    setOption(GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_STYLE, &style);
    setOption(GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_BLINK, &blink);
}

std::vector<std::string> GhosttyTerminal::takePtyWrites() {
    if (!m_state) return {};
    std::vector<std::string> out;
    out.swap(m_state->ptyWrites);
    return out;
}

std::vector<std::string> GhosttyTerminal::takeReplyWrites() {
    if (!m_state) return {};
    std::vector<std::string> out;
    out.swap(m_state->replyWrites);
    return out;
}

bool GhosttyTerminal::renderHoldActive() const { return m_state && m_state->renderHeld; }

bool GhosttyTerminal::modeEnabled(GhosttyMode mode) const {
    if (!m_terminal) return false;
    GhosttyTerminalModeConfig cfg{};
    cfg.mode = mode;
    cfg.value = false;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_MODE, &cfg) != GHOSTTY_SUCCESS)
        return false;
    return cfg.value;
}

uint64_t GhosttyTerminal::compressionActivity() const {
    if (!m_terminal) return 0;
    uint64_t activity = 0;
    ghostty_terminal_compression_activity(m_terminal, &activity);
    return activity;
}

int GhosttyTerminal::compressIncremental() {
    if (!m_terminal) return 0;
    GhosttyTerminalCompressionResult result = GHOSTTY_TERMINAL_COMPRESSION_RESULT_UNSUPPORTED;
    const GhosttyResult rc = ghostty_terminal_compress(
        m_terminal, GHOSTTY_TERMINAL_COMPRESSION_MODE_INCREMENTAL, &result);
    if (rc != GHOSTTY_SUCCESS) return 0;
    if (result == GHOSTTY_TERMINAL_COMPRESSION_RESULT_PENDING) return 1;
    if (result == GHOSTTY_TERMINAL_COMPRESSION_RESULT_COMPLETE) return 2;
    return 0;
}

uint16_t GhosttyTerminal::cols() const {
    if (!m_terminal) return 0;
    uint16_t v = 0;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_COLS, &v) != GHOSTTY_SUCCESS)
        return 0;
    return v;
}

uint16_t GhosttyTerminal::rows() const {
    if (!m_terminal) return 0;
    uint16_t v = 0;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_ROWS, &v) != GHOSTTY_SUCCESS)
        return 0;
    return v;
}

GhosttyTerminalMeta GhosttyTerminal::meta() const {
    GhosttyTerminalMeta m;
    if (!m_terminal) return m;
    m.cols = cols();
    m.rows = rows();
    GhosttyTerminalScrollbar sb{};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &sb) == GHOSTTY_SUCCESS) {
        m.scrollbarTotal = sb.total;
        m.scrollbarOffset = sb.offset;
        m.scrollbarLen = sb.len;
    } else {
        m.scrollbarTotal = m.rows;
        m.scrollbarLen = m.rows;
    }
    uint8_t viewportActive = 1;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_VIEWPORT_ACTIVE, &viewportActive) ==
        GHOSTTY_SUCCESS)
        m.viewportActive = viewportActive != 0;
    int activeScreen = GHOSTTY_TERMINAL_SCREEN_PRIMARY;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &activeScreen) ==
        GHOSTTY_SUCCESS)
        m.altScreen = activeScreen == GHOSTTY_TERMINAL_SCREEN_ALTERNATE;
    uint8_t mouseTracking = 0;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING, &mouseTracking) ==
        GHOSTTY_SUCCESS)
        m.mouseTracking = mouseTracking != 0;
    uint8_t kitty = 0;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS, &kitty) ==
        GHOSTTY_SUCCESS)
        m.kittyFlags = kitty;
    return m;
}

std::string GhosttyTerminal::title() const {
    if (!m_terminal) return {};
    GhosttyString s{};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_TITLE, &s) != GHOSTTY_SUCCESS)
        return {};
    return ghosttyStringToStd(s);
}

std::string GhosttyTerminal::pwd() const {
    if (!m_terminal) return {};
    GhosttyString s{};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_PWD, &s) != GHOSTTY_SUCCESS)
        return {};
    return ghosttyStringToStd(s);
}

bool GhosttyTerminal::gridRef(GhosttyPointTag tag, uint16_t col, uint32_t row,
                              GhosttyGridRef *out) const {
    if (!m_terminal || !out) return false;
    *out = {};
    out->size = sizeof(GhosttyGridRef);
    GhosttyPoint point{};
    point.tag = tag;
    point.value.coordinate.x = col;
    point.value.coordinate.y = row;
    return ghostty_terminal_grid_ref(m_terminal, point, out) == GHOSTTY_SUCCESS &&
           out->node != nullptr;
}

bool GhosttyTerminal::pointFromGridRef(const GhosttyGridRef &ref, GhosttyPointTag tag,
                                       uint16_t *col, uint32_t *row) const {
    if (!m_terminal || !col || !row) return false;
    GhosttyPointCoordinate coord{};
    if (ghostty_terminal_point_from_grid_ref(m_terminal, &ref, tag, &coord) != GHOSTTY_SUCCESS)
        return false;
    *col = coord.x;
    *row = coord.y;
    return true;
}

std::optional<std::string> GhosttyTerminal::hyperlinkAt(uint16_t col, uint32_t row) const {
    if (!m_terminal) return std::nullopt;
    GhosttyGridRef ref{};
    if (!gridRef(GHOSTTY_POINT_TAG_VIEWPORT, col, row, &ref)) return std::nullopt;
    size_t len = 0;
    GhosttyResult rc = ghostty_grid_ref_hyperlink_uri(&ref, nullptr, 0, &len);
    if (rc != GHOSTTY_OUT_OF_SPACE || len == 0) return std::nullopt;
    std::string out(len, '\0');
    rc = ghostty_grid_ref_hyperlink_uri(&ref, steer::boundary::ffi::mutableBytesOf(out.data()),
                                        out.size(), &len);
    if (rc != GHOSTTY_SUCCESS || len == 0) return std::nullopt;
    out.resize(len);
    return out;
}

std::optional<GhosttyRowSemanticPrompt> GhosttyTerminal::rowSemanticPrompt(uint32_t row) const {
    if (!m_terminal) return std::nullopt;
    GhosttyGridRef ref{};
    if (!gridRef(GHOSTTY_POINT_TAG_VIEWPORT, 0, row, &ref)) return std::nullopt;
    GhosttyRow gridRow = 0;
    if (ghostty_grid_ref_row(&ref, &gridRow) != GHOSTTY_SUCCESS) return std::nullopt;
    GhosttyRowSemanticPrompt semantic = GHOSTTY_ROW_SEMANTIC_NONE;
    if (ghostty_row_get(gridRow, GHOSTTY_ROW_DATA_SEMANTIC_PROMPT, &semantic) != GHOSTTY_SUCCESS)
        return std::nullopt;
    return semantic;
}

std::string GhosttyTerminal::formatPlain(bool unwrap, bool trim) const {
    return formatTerminalInternal(m_terminal, GHOSTTY_FORMATTER_FORMAT_PLAIN, unwrap, trim, false);
}

std::string GhosttyTerminal::formatVt() const {
    std::string out =
        formatTerminalInternal(m_terminal, GHOSTTY_FORMATTER_FORMAT_VT, true, true, true);
    // formatter 的 palette extra 只覆盖 OSC 4 索引色板，不含 OSC 10/11/12
    // 默认前景/背景/光标色 override；缺了它 resize/reset 后视图会回落实地主题色。
    appendOverrideOsc(&out, 10, m_terminal, GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND,
                      GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND_DEFAULT);
    appendOverrideOsc(&out, 11, m_terminal, GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND,
                      GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND_DEFAULT);
    appendOverrideOsc(&out, 12, m_terminal, GHOSTTY_TERMINAL_DATA_COLOR_CURSOR,
                      GHOSTTY_TERMINAL_DATA_COLOR_CURSOR_DEFAULT);
    return out;
}

std::vector<uint8_t> GhosttyTerminal::formatVtBytes() const {
    const std::string s = formatVt();
    return std::vector<uint8_t>(s.begin(), s.end());
}

// ---- C callback trampolines ----

void GhosttyTerminal::onWritePty(GhosttyTerminalRaw, void *userdata, const uint8_t *data,
                                 size_t len) {
    auto *st = stateOf(userdata);
    if (!st || !data || len == 0) return;
    // 剪贴板协议回调内部由 reply() 产生的应答单独归类（视图侧经显式
    // reply_to_pty 回写）；其余 VT 查询应答走通用 write_pty 队列（视图
    // 侧丢弃，权威侧写回 PTY）。
    if (st->inClipboardReply)
        st->replyWrites.emplace_back(steer::boundary::ffi::charsOf(data), len);
    else
        st->ptyWrites.emplace_back(steer::boundary::ffi::charsOf(data), len);
}

void GhosttyTerminal::onBell(GhosttyTerminalRaw, void *userdata) {
    auto *st = stateOf(userdata);
    if (st && st->callbacks.bell) st->callbacks.bell();
}

void GhosttyTerminal::onTitleChanged(GhosttyTerminalRaw, void *userdata) {
    auto *st = stateOf(userdata);
    if (st && st->callbacks.titleChanged) st->callbacks.titleChanged();
}

void GhosttyTerminal::onPwdChanged(GhosttyTerminalRaw, void *userdata) {
    auto *st = stateOf(userdata);
    if (st && st->callbacks.pwdChanged) st->callbacks.pwdChanged();
}

bool GhosttyTerminal::onColorScheme(GhosttyTerminalRaw, void *userdata, GhosttyColorScheme *out) {
    auto *st = stateOf(userdata);
    if (!st || !st->callbacks.colorScheme || !out) return false;
    return st->callbacks.colorScheme(out);
}

bool GhosttyTerminal::onSize(GhosttyTerminalRaw, void *userdata, GhosttySizeReportSize *out) {
    auto *st = stateOf(userdata);
    if (!st || !st->callbacks.size || !out) return false;
    return st->callbacks.size(out);
}

bool GhosttyTerminal::onDeviceAttributes(GhosttyTerminalRaw, void *userdata,
                                         GhosttyDeviceAttributes *out) {
    auto *st = stateOf(userdata);
    if (!st || !st->callbacks.deviceAttributes || !out) return false;
    return st->callbacks.deviceAttributes(out);
}

void GhosttyTerminal::onRenderHold(GhosttyTerminalRaw, void *userdata, bool held) {
    auto *st = stateOf(userdata);
    if (!st) return;
    st->renderHeld = held;
    if (st->callbacks.renderHold) st->callbacks.renderHold(held);
}

void GhosttyTerminal::onResizeWindow(GhosttyTerminalRaw, void *userdata,
                                     const GhosttyTerminalResizeWindow *request) {
    auto *st = stateOf(userdata);
    if (st && st->callbacks.resizeWindow) st->callbacks.resizeWindow(request);
}

void GhosttyTerminal::onSemanticPrompt(GhosttyTerminalRaw, void *userdata,
                                       const GhosttyTerminalSemanticPrompt *event) {
    auto *st = stateOf(userdata);
    if (!st || !st->callbacks.semanticPrompt || !event) return;
    st->callbacks.semanticPrompt(event->kind, event->prompt_kind);
}

void GhosttyTerminal::onReset(GhosttyTerminalRaw, void *userdata) {
    auto *st = stateOf(userdata);
    if (st && st->callbacks.reset) st->callbacks.reset();
}

void GhosttyTerminal::onDesktopNotification(
    GhosttyTerminalRaw, void *userdata, const GhosttyTerminalDesktopNotification *notification) {
    auto *st = stateOf(userdata);
    if (!st || !st->callbacks.notification || !notification) return;
    st->callbacks.notification(ghosttyStringToStd(notification->title),
                               ghosttyStringToStd(notification->body));
}

void GhosttyTerminal::onProgressReport(GhosttyTerminalRaw, void *userdata,
                                       const GhosttyTerminalProgressReport *report) {
    auto *st = stateOf(userdata);
    if (!st || !st->callbacks.progress || !report) return;
    st->callbacks.progress(static_cast<int>(report->state), static_cast<int>(report->progress));
}

void GhosttyTerminal::onClipboardWrite(GhosttyTerminalRaw, void *userdata,
                                       const GhosttyClipboardWrite *write) {
    auto *st = stateOf(userdata);
    if (!st || !write || !write->reply) return;
    GhosttyClipboardWriteReply reply{};
    reply.size = sizeof(GhosttyClipboardWriteReply);
    reply.result = GHOSTTY_CLIPBOARD_WRITE_RESULT_UNSUPPORTED;
    reply.remember = false;
    if (st->callbacks.clipboardWrite) {
        std::vector<std::pair<std::string, std::string>> contents;
        contents.reserve(write->contents_len);
        for (size_t i = 0; i < write->contents_len; ++i) {
            const GhosttyClipboardContent &c = write->contents[i];
            contents.emplace_back(ghosttyStringToStd(c.mime), ghosttyStringToStd(c.data));
        }
        const bool clear = write->contents_len == 0;
        reply.result = st->callbacks.clipboardWrite(write->location, clear, contents);
        reply.remember =
            write->can_remember && reply.result == GHOSTTY_CLIPBOARD_WRITE_RESULT_SUCCESS;
    }
    st->inClipboardReply = true;
    write->reply(write, &reply);
    st->inClipboardReply = false;
}

void GhosttyTerminal::onClipboardRead(GhosttyTerminalRaw, void *userdata,
                                      const GhosttyClipboardRead *read) {
    auto *st = stateOf(userdata);
    if (!st || !read || !read->reply) {
        return;
    }
    GhosttyClipboardReadReply reply{};
    reply.size = sizeof(GhosttyClipboardReadReply);
    reply.result = GHOSTTY_CLIPBOARD_READ_RESULT_DENIED;
    reply.remember = false;
    std::string text;
    if (st->callbacks.clipboardRead &&
        st->callbacks.clipboardRead(read->granted, read->location, &text)) {
        reply.result = GHOSTTY_CLIPBOARD_READ_RESULT_SUCCESS;
        const char *mime = "text/plain";
        GhosttyClipboardContent content{};
        content.mime = {steer::boundary::ffi::bytesOf(mime), std::strlen(mime)};
        content.data = {steer::boundary::ffi::bytesOf(text.data()), text.size()};
        reply.contents = &content;
        reply.contents_len = 1;
    }
    st->inClipboardReply = true;
    read->reply(read, &reply);
    st->inClipboardReply = false;
}
