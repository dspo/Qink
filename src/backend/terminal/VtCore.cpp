#include "VtCore.h"

#include <ghostty/vt/paste.h>
#include <ghostty/vt/size_report.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstring>
#include <limits>

#include "Find.h"
#include "InputEncode.h"
#include "Selection.h"
#include "boundary/ffi.h"

const std::vector<uint32_t> &VtCore::wordBoundaryCodepoints() {
    return Selection::wordBoundaryCodepoints();
}

static uint8_t modsFromKey(const KeyInput &input) {
    uint8_t mods = 0;
    if (input.shift) mods |= GHOSTTY_MODS_SHIFT;
    if (input.ctrl) mods |= GHOSTTY_MODS_CTRL;
    if (input.alt) mods |= GHOSTTY_MODS_ALT;
    if (input.cmd) mods |= GHOSTTY_MODS_SUPER;
    return mods;
}

static uint8_t modsFromMouse(const MouseInput &input) {
    uint8_t mods = 0;
    if (input.shift) mods |= GHOSTTY_MODS_SHIFT;
    if (input.ctrl) mods |= GHOSTTY_MODS_CTRL;
    if (input.alt) mods |= GHOSTTY_MODS_ALT;
    if (input.cmd) mods |= GHOSTTY_MODS_SUPER;
    return mods;
}

static bool hasControlChar(const std::string &s) {
    return std::ranges::any_of(s, [](char raw) {
        const auto c = static_cast<unsigned char>(raw);
        return c < 0x20 || c == 0x7f;
    });
}

VtCore::VtCore() = default;

VtCore::~VtCore() {
    if (m_search) ghostty_search_free(m_search);
    m_search = nullptr;
    if (m_keyEvent) ghostty_key_event_free(m_keyEvent);
    m_keyEvent = nullptr;
    if (m_keyEncoder) ghostty_key_encoder_free(m_keyEncoder);
    m_keyEncoder = nullptr;
    if (m_mouseEvent) ghostty_mouse_event_free(m_mouseEvent);
    m_mouseEvent = nullptr;
    if (m_mouseEncoder) ghostty_mouse_encoder_free(m_mouseEncoder);
    m_mouseEncoder = nullptr;
    // m_render 析构于成员销毁阶段、早于 m_term（成员逆序），满足借用生命周期。
}

size_t VtCore::scrollbackMaxBytes(size_t scrollbackLines, uint16_t cols, uint16_t rows) {
    if (scrollbackLines == 0) return 0;
    const size_t clampedCols = std::clamp<size_t>(cols, 80, 240);
    const size_t rowBytes = 8 + 8 * clampedCols;
    const size_t totalRows = scrollbackLines + std::max<size_t>(rows, 1);
    const size_t gridBytes = totalRows * rowBytes;
    return gridBytes + gridBytes / 24 + kGhosttyStdPageBytes * 2;
}

size_t VtCore::scrollbackMaxBytesFor(uint16_t cols, uint16_t rows) const {
    return scrollbackMaxBytes(m_scrollbackLines, cols, rows);
}

bool VtCore::init(uint16_t cols, uint16_t rows, size_t scrollbackLines, TerminalTheme theme,
                  std::string *error) {
    cols = std::max<uint16_t>(cols, 1);
    rows = std::max<uint16_t>(rows, 1);
    m_cols = cols;
    m_rows = rows;
    m_scrollbackLines = scrollbackLines;
    m_theme = theme;

    GhosttyCallbacks callbacks;
    callbacks.writePty = true;
    callbacks.bell = [this]() {
        ++m_bellCount;
        m_events.push_back(VtEvent::bell());
    };
    callbacks.titleChanged = [this]() {
        m_title = m_term.title();
        m_events.push_back(VtEvent::titleChanged(m_title));
    };
    callbacks.pwdChanged = [this]() {
        m_pwd = m_term.pwd();
        m_events.push_back(VtEvent::pwdChanged(m_pwd));
    };
    // 视图侧不接查询应答归属：显式拒绝 DA（库默认会给 VT220 应答，必须用
    // 返回 false 的回调压掉），查询应答只由权威 VT 负责。
    callbacks.deviceAttributes = [](GhosttyDeviceAttributes *) { return false; };
    callbacks.colorScheme = [this](GhosttyColorScheme *out) {
        if (!out) return false;
        *out = m_theme.dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
        return true;
    };
    callbacks.renderHold = [this](bool held) {
        m_renderHeld = held;
        m_events.push_back(VtEvent::renderHold(held));
    };
    callbacks.reset = [this]() {
        m_title = m_term.title();
        m_pwd = m_term.pwd();
        VtEvent e;
        e.kind = VtEventKind::Reset;
        m_events.push_back(e);
    };
    callbacks.notification = [this](std::string title, std::string body) {
        VtEvent e;
        e.kind = VtEventKind::DesktopNotification;
        e.text = std::move(title);
        e.aux = std::move(body);
        m_events.push_back(std::move(e));
    };
    callbacks.progress = [this](int state, int percent) {
        VtEvent e;
        e.kind = VtEventKind::ProgressReport;
        e.value = state;
        e.extra = percent;
        m_events.push_back(e);
    };
    callbacks.clipboardWrite = [this](
                                   GhosttyClipboardLocation location, bool clear,
                                   const std::vector<std::pair<std::string, std::string>> &contents)
        -> GhosttyClipboardWriteResult {
        VtEvent e;
        e.kind = VtEventKind::ClipboardWrite;
        e.value = static_cast<int>(location);
        e.flag = clear;
        for (const auto &[mime, data] : contents) {
            if (mime == "text/plain" || e.aux.empty()) {
                e.aux = mime;
                e.text = data;
                if (mime == "text/plain") break;
            }
        }
        m_events.push_back(std::move(e));
        return GHOSTTY_CLIPBOARD_WRITE_RESULT_SUCCESS;
    };
    callbacks.clipboardRead = [this](bool granted, GhosttyClipboardLocation location,
                                     std::string *outText) {
        if (!m_clipboardReader || !outText) return false;
        const bool primary = location == GHOSTTY_CLIPBOARD_LOCATION_PRIMARY ||
                             location == GHOSTTY_CLIPBOARD_LOCATION_SELECTION;
        return m_clipboardReader(granted, primary, outText);
    };

    if (!m_term.init(cols, rows, std::move(callbacks), error)) return false;

    // 默认选项与 OpenCode configure_defaults 对齐。
    m_scrollbackMaxBytes = scrollbackMaxBytesFor(cols, rows);
    m_term.setScrollbackMaxBytes(m_scrollbackMaxBytes);
    m_term.setColors(m_theme);
    m_term.setDefaultCursor(true);
    // DECSCUSR 0 让初始屏立即取 Bar+blink；再设默认/当前模式 12/2027。
    const char decscusr[] = "\x1b[0 q";
    m_term.feed(steer::boundary::ffi::bytesOf(decscusr), sizeof(decscusr) - 1);
    // 清掉这次内部 feed 可能产生的 pty 写（不应有）。
    m_term.takePtyWrites();
    for (GhosttyMode mode : {GHOSTTY_MODE_CURSOR_BLINKING, GHOSTTY_MODE_GRAPHEME_CLUSTER}) {
        GhosttyTerminalModeConfig cfg{};
        cfg.mode = mode;
        cfg.value = true;
        m_term.setOption(GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &cfg);
        m_term.setOption(GHOSTTY_TERMINAL_OPT_MODE, &cfg);
    }
#if defined(Q_OS_WIN) || defined(_WIN32)
    const bool pullScrollback = false;
    m_term.setOption(GHOSTTY_TERMINAL_OPT_RESIZE_PULL_SCROLLBACK, &pullScrollback);
#endif

    if (!m_render.init(error)) return false;

    if (ghostty_key_encoder_new(nullptr, &m_keyEncoder) != GHOSTTY_SUCCESS ||
        ghostty_key_event_new(nullptr, &m_keyEvent) != GHOSTTY_SUCCESS ||
        ghostty_mouse_encoder_new(nullptr, &m_mouseEncoder) != GHOSTTY_SUCCESS ||
        ghostty_mouse_event_new(nullptr, &m_mouseEvent) != GHOSTTY_SUCCESS) {
        if (error) *error = "ghostty encoder init failed";
        return false;
    }
    const uint8_t trackLastCell = 1;
    ghostty_mouse_encoder_setopt(m_mouseEncoder, GHOSTTY_MOUSE_ENCODER_OPT_TRACK_LAST_CELL,
                                 &trackLastCell);

    m_snapshotDirty = SnapshotDirty::Dirty;
    return true;
}

void VtCore::applyThemeColors() { m_term.setColors(m_theme); }

void VtCore::setTheme(TerminalTheme theme) {
    const bool darkChanged = m_theme.dark != theme.dark;
    m_theme = theme;
    applyThemeColors();
    m_snapshotDirty = SnapshotDirty::Dirty;
    m_render.trimRowCache();
    if (!m_term.valid()) return;
    // 颜色方案查询（CSI ?996n）在 feed 时由 callbacks.colorScheme 按当前主题
    // 应答；主题切换本身不伪造事件（应答经 write_pty 显式通道处理）。
    (void)darkChanged;
}

void VtCore::feedVt(const uint8_t *bytes, size_t len) {
    if (!bytes || len == 0) return;
    // RIS 检测（跨 chunk `ESC c`）
    bool ris = m_pendingEsc && bytes[0] == 'c';
    for (size_t i = 0; !ris && i + 1 < len; ++i) {
        if (bytes[i] == 0x1b && bytes[i + 1] == 'c') {
            ris = true;
            break;
        }
    }
    // 注意 chunk 末尾单 ESC 需在完整序列边界检查；逐字节尾部状态在 feed 层
    // 通过 pendingEsc 追踪（若 chunk 末尾是 ESC 且下块首是 'c'）。
    if (m_pendingEsc && len == 1 && bytes[0] == 'c') ris = true;
    m_pendingEsc = len > 0 && bytes[len - 1] == 0x1b;

    m_term.feed(bytes, len);
    if (ris) {
        resetMouseEncoder();
    }
    m_snapshotDirty = SnapshotDirty::Dirty;
}

void VtCore::feed(const uint8_t *bytes, size_t len) {
    if (!bytes || len == 0 || !m_term.valid()) return;
    m_written += len;
    size_t pos = 0;
    while (pos < len) {
        const auto hit = m_marks.next(bytes + pos, len - pos);
        if (!hit) {
            feedVt(bytes + pos, len - pos);
            break;
        }
        const size_t segEnd = pos + hit->end;
        // 先喂到 OSC 133 末尾（让光标停在 mark 应用前的状态）。
        feedVt(bytes + pos, hit->end);
        // prompt 行 id：若 body 是 'A'，需要 cursor 所在行 RowId。
        std::optional<RowId> promptRow;
        if (!hit->body.empty() && hit->body[0] == 'A') {
            // 更新 render state 以读取当前光标行的 RowId（cold path）。
            // 使用一次轻量 render update 并定位 viewport cursor 行。
            GhosttyRenderState rs = nullptr;
            if (ghostty_render_state_new(nullptr, &rs) == GHOSTTY_SUCCESS && rs) {
                if (ghostty_render_state_update(rs, m_term.raw()) == GHOSTTY_SUCCESS) {
                    GhosttyRenderStateCursor cursor = GHOSTTY_INIT_SIZED(GhosttyRenderStateCursor);
                    ghostty_render_state_get(rs, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor);
                    if (cursor.viewport_has_value) {
                        GhosttyRenderStateRowIterator it = nullptr;
                        if (ghostty_render_state_row_iterator_new(nullptr, &it) ==
                                GHOSTTY_SUCCESS &&
                            it) {
                            GhosttyRenderStateRowIterator itPtr = it;
                            if (ghostty_render_state_get(rs, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
                                                         static_cast<void *>(&itPtr)) ==
                                GHOSTTY_SUCCESS) {
                                uint32_t idx = 0;
                                while (ghostty_render_state_row_iterator_next(it)) {
                                    if (idx == cursor.viewport_y) {
                                        GhosttyRenderStateRowId rid{};
                                        ghostty_render_state_row_get(
                                            it, GHOSTTY_RENDER_STATE_ROW_DATA_ID, &rid);
                                        promptRow = RowId{rid.bits[0], rid.bits[1]};
                                        break;
                                    }
                                    ++idx;
                                }
                            }
                            ghostty_render_state_row_iterator_free(it);
                        }
                    }
                }
                ghostty_render_state_free(rs);
            }
        }
        if (m_marks.step(hit->body, promptRow)) {
            m_snapshotDirty = SnapshotDirty::Dirty;
        }
        pos = segEnd;
    }
    // 视图侧 write_pty 应答走显式 replyToPty 通道（剪贴板读/颜色方案报告等）。
    collectPtyWrites();
    // 若正在查找，保持 search 与终端同步（search_get 前也会 feed）。
    if (m_findActive && m_search) {
        ghostty_search_feed(m_search);
    }
}

void VtCore::resetTerminal() {
    if (!m_term.valid()) return;
    m_term.reset();
    collectPtyWrites();
    m_title = m_term.title();
    m_pwd = m_term.pwd();
    m_hasSelection = false;
    m_render.trimRowCache();
    resetMouseEncoder();
    m_snapshotDirty = SnapshotDirty::Dirty;
    m_pendingEsc = false;
}

void VtCore::resize(uint16_t cols, uint16_t rows, uint32_t cellWPx, uint32_t cellHPx) {
    if (!m_term.valid()) return;
    cols = std::max<uint16_t>(cols, 1);
    rows = std::max<uint16_t>(rows, 1);
    cellWPx = std::max<uint32_t>(cellWPx, 1);
    cellHPx = std::max<uint32_t>(cellHPx, 1);
    m_cols = cols;
    m_rows = rows;
    m_cellWPx = cellWPx;
    m_cellHPx = cellHPx;
    // 单调高水位：只在变大时提高 scrollback byte cap（避免窄屏拖拽误剪枝）。
    const size_t newMax = scrollbackMaxBytesFor(cols, rows);
    if (newMax > m_scrollbackMaxBytes) {
        m_scrollbackMaxBytes = newMax;
        m_term.setScrollbackMaxBytes(newMax);
    }
    m_term.resize(cols, rows, cellWPx, cellHPx);
    collectPtyWrites();
    resetMouseEncoder();
    m_render.trimRowCache();
    m_snapshotDirty = SnapshotDirty::Dirty;
    if (m_findActive && m_search) ghostty_search_feed(m_search);
}

void VtCore::setCellPixelSize(uint32_t cellWPx, uint32_t cellHPx) {
    if (cellWPx > 0) m_cellWPx = cellWPx;
    if (cellHPx > 0) m_cellHPx = cellHPx;
}

bool VtCore::selectionScreenBounds(uint16_t *startCol, uint32_t *startRow, uint16_t *endCol,
                                   uint32_t *endRow, bool *rectangular) const {
    const auto sel = currentSelection();
    if (!sel) return false;
    return selectionScreenPoints(*sel, startCol, startRow, endCol, endRow, rectangular);
}

void VtCore::resetMouseEncoder() {
    m_mouseCfgValid = false;
    m_mouseMoveStateValid = false;
    if (m_mouseEncoder) ghostty_mouse_encoder_reset(m_mouseEncoder);
}

void VtCore::clearScrollback() {
    if (!m_term.valid()) return;
    // ED 3：清 scrollback、保留屏幕。
    const char seq[] = "\x1b[3J";
    feed(steer::boundary::ffi::bytesOf(seq), sizeof(seq) - 1);
    // 清 scrollback 后高水位回落至当前尺寸；marks 仅保留 viewport 行与活动 prompt。
    m_scrollbackMaxBytes = scrollbackMaxBytesFor(m_cols, m_rows);
    m_term.setScrollbackMaxBytes(m_scrollbackMaxBytes);
    if (!m_marks.isEmpty()) {
        // 用一次 snapshot 获取 viewport 行 ids 以裁 marks（避免暴露 render 内部）。
        TerminalSnapshot snap;
        if (buildSnapshot(&snap)) {
            std::vector<RowId> keep;
            keep.reserve(snap.screen_rows.size());
            for (const auto &row : snap.screen_rows)
                if (row) keep.push_back(row->id);
            m_marks.clearHistory(keep);
        }
    }
    m_render.trimRowCache();
    m_snapshotDirty = SnapshotDirty::Dirty;
}

void VtCore::scroll(ScrollOp op) {
    if (!m_term.valid()) return;
    switch (op.kind) {
        case ScrollOp::Kind::Delta:
            m_term.scrollViewport(op.arg);
            break;
        case ScrollOp::Kind::Top:
            m_term.scrollToTop();
            break;
        case ScrollOp::Kind::Bottom:
            m_term.scrollToBottom();
            break;
        case ScrollOp::Kind::Row:
            m_term.scrollToRow(static_cast<size_t>(op.arg));
            break;
        case ScrollOp::Kind::Prompt:
            m_term.scrollByPrompt(op.arg);
            break;
    }
    collectPtyWrites();
    // 滚动只移动 viewport：若内容已 Dirty（有未抽取输出）必须保持 Dirty，
    // 否则 RenderExtract 会以 scrollOnly 复用上一帧陈旧行；原本 Clean 则保持
    // Clean 以便行缓存滚动复用。
}

bool VtCore::buildSnapshot(TerminalSnapshot *out) {
    if (!m_term.valid()) return false;
    return m_render.buildSnapshot(this, out);
}

// ---- selection ----

bool VtCore::makeGridRef(GridPoint point, GhosttyGridRef *out) const {
    if (!out || !m_term.valid()) return false;
    uint16_t col = point.col;
    uint32_t row = point.row;
    GhosttyPointTag tag = GHOSTTY_POINT_TAG_VIEWPORT;
    switch (point.kind) {
        case GridPoint::Kind::Viewport:
            tag = GHOSTTY_POINT_TAG_VIEWPORT;
            col = std::min<uint16_t>(col, m_cols > 0 ? m_cols - 1 : 0);
            row = std::min<uint32_t>(row, m_rows > 0 ? m_rows - 1 : 0);
            break;
        case GridPoint::Kind::Screen:
            tag = GHOSTTY_POINT_TAG_SCREEN;
            break;
        case GridPoint::Kind::Active:
            tag = GHOSTTY_POINT_TAG_ACTIVE;
            break;
    }
    return m_term.gridRef(tag, col, row, out);
}

bool VtCore::pointScreen(GridPoint p, uint16_t *c, uint32_t *r) const {
    GhosttyGridRef ref{};
    if (!makeGridRef(p, &ref)) return false;
    return m_term.pointFromGridRef(ref, GHOSTTY_POINT_TAG_SCREEN, c, r);
}

std::optional<GhosttySelection> VtCore::currentSelection() const {
    if (!m_term.valid() || !m_hasSelection) return std::nullopt;
    GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
    if (ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_SELECTION, &sel) !=
        GHOSTTY_SUCCESS)
        return std::nullopt;
    return sel;
}

bool VtCore::selectionScreenPoints(const GhosttySelection &sel, uint16_t *sc, uint32_t *sr,
                                   uint16_t *ec, uint32_t *er, bool *rect) const {
    if (!m_term.valid()) return false;
    if (!m_term.pointFromGridRef(sel.start, GHOSTTY_POINT_TAG_SCREEN, sc, sr)) return false;
    if (!m_term.pointFromGridRef(sel.end, GHOSTTY_POINT_TAG_SCREEN, ec, er)) return false;
    *rect = sel.rectangle;
    return true;
}

bool VtCore::installSelection(const GhosttySelection &sel) {
    if (!m_term.valid()) return false;
    const GhosttyResult rc =
        ghostty_terminal_set(m_term.raw(), GHOSTTY_TERMINAL_OPT_SELECTION, &sel);
    if (rc == GHOSTTY_SUCCESS) {
        m_hasSelection = true;
        m_snapshotDirty = SnapshotDirty::Dirty;
        return true;
    }
    return false;
}

void VtCore::select(SelectionOp op) {
    if (!m_term.valid()) return;
    m_snapshotDirty = SnapshotDirty::Dirty;
    switch (op.kind) {
        case SelectionOp::Kind::Clear:
            ghostty_terminal_set(m_term.raw(), GHOSTTY_TERMINAL_OPT_SELECTION, nullptr);
            m_hasSelection = false;
            break;
        case SelectionOp::Kind::All: {
            GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
            if (ghostty_terminal_select_all(m_term.raw(), &sel) == GHOSTTY_SUCCESS)
                installSelection(sel);
            break;
        }
        case SelectionOp::Kind::Word: {
            GhosttyGridRef ref{};
            if (!makeGridRef(op.start, &ref)) break;
            GhosttyTerminalSelectWordOptions options =
                GHOSTTY_INIT_SIZED(GhosttyTerminalSelectWordOptions);
            options.ref = ref;
            const auto &boundaries = wordBoundaryCodepoints();
            options.boundary_codepoints = boundaries.data();
            options.boundary_codepoints_len = boundaries.size();
            GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
            if (ghostty_terminal_select_word(m_term.raw(), &options, &sel) == GHOSTTY_SUCCESS)
                installSelection(sel);
            break;
        }
        case SelectionOp::Kind::Line: {
            GhosttyGridRef ref{};
            if (!makeGridRef(op.start, &ref)) break;
            GhosttyTerminalSelectLineOptions options =
                GHOSTTY_INIT_SIZED(GhosttyTerminalSelectLineOptions);
            options.ref = ref;
            GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
            if (ghostty_terminal_select_line(m_term.raw(), &options, &sel) == GHOSTTY_SUCCESS)
                installSelection(sel);
            break;
        }
        case SelectionOp::Kind::Range: {
            GhosttyGridRef a{}, b{};
            if (!makeGridRef(op.start, &a) || !makeGridRef(op.end, &b)) break;
            GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
            sel.start = a;
            sel.end = b;
            sel.rectangle = op.rectangular;
            installSelection(sel);
            break;
        }
        case SelectionOp::Kind::Extend: {
            const auto cur = currentSelection();
            if (!cur) break;
            uint16_t sc = 0, ec = 0;
            uint32_t sr = 0, er = 0;
            bool rect = false;
            if (!selectionScreenPoints(*cur, &sc, &sr, &ec, &er, &rect)) break;
            uint16_t tc = 0;
            uint32_t tr = 0;
            if (!pointScreen(op.end, &tc, &tr)) break;
            auto at = [](uint16_t c, uint32_t r) { return std::pair<uint32_t, uint16_t>(r, c); };
            const bool curForward = at(sc, sr) <= at(ec, er);
            const uint16_t firstC = curForward ? sc : ec;
            const uint32_t firstR = curForward ? sr : er;
            const uint16_t lastC = curForward ? ec : sc;
            const uint32_t lastR = curForward ? er : sr;
            const bool beforeFirst = at(tc, tr) < at(firstC, firstR);
            const uint16_t anchorC = beforeFirst ? lastC : firstC;
            const uint32_t anchorR = beforeFirst ? lastR : firstR;
            SelectionOp range = SelectionOp::range(GridPoint::screen(anchorC, anchorR),
                                                   GridPoint::screen(tc, tr), rect);
            select(range);
            break;
        }
        case SelectionOp::Kind::Nudge: {
            const auto cur = currentSelection();
            if (!cur) break;
            uint16_t sc = 0, ec = 0;
            uint32_t sr = 0, er = 0;
            bool rect = false;
            if (!selectionScreenPoints(*cur, &sc, &sr, &ec, &er, &rect)) break;
            const int64_t cols = std::max<int64_t>(m_cols, 1);
            const auto sb = scrollbar();
            const int64_t total = std::max<int64_t>(static_cast<int64_t>(sb.total), 1);
            const int64_t cell =
                std::clamp<int64_t>(static_cast<int64_t>(er) * cols + static_cast<int64_t>(ec) +
                                        op.dx + static_cast<int64_t>(op.dy) * cols,
                                    0, total * cols - 1);
            const uint16_t newC = static_cast<uint16_t>(cell % cols);
            const uint32_t newR = static_cast<uint32_t>(cell / cols);
            select(
                SelectionOp::range(GridPoint::screen(sc, sr), GridPoint::screen(newC, newR), rect));
            break;
        }
    }
}

std::optional<std::string> VtCore::selectionAs(GhosttyFormatterFormat fmt) const {
    if (!m_term.valid() || !m_hasSelection) return std::nullopt;
    GhosttyTerminalSelectionFormatOptions options =
        GHOSTTY_INIT_SIZED(GhosttyTerminalSelectionFormatOptions);
    options.emit = fmt;
    options.unwrap = true;
    options.trim = true;
    options.selection = nullptr;  // active selection
    uint8_t *buf = nullptr;
    size_t len = 0;
    const GhosttyResult rc =
        ghostty_terminal_selection_format_alloc(m_term.raw(), nullptr, options, &buf, &len);
    if (rc != GHOSTTY_SUCCESS) {
        if (buf) ghostty_free(nullptr, buf, len);
        return std::nullopt;
    }
    std::string out;
    if (buf && len > 0) out.assign(steer::boundary::ffi::charsOf(buf), len);
    if (buf) ghostty_free(nullptr, buf, len);
    if (out.empty()) return std::nullopt;
    return out;
}

std::optional<std::string> VtCore::selectedText() const {
    return selectionAs(GHOSTTY_FORMATTER_FORMAT_PLAIN);
}

std::optional<std::string> VtCore::selectedHtml() const {
    return selectionAs(GHOSTTY_FORMATTER_FORMAT_HTML);
}

// ---- find ----

void VtCore::find(std::optional<std::string> needle) {
    if (!m_term.valid()) return;
    m_snapshotDirty = SnapshotDirty::Dirty;
    if (!m_search && ghostty_search_new(nullptr, &m_search, m_term.raw()) != GHOSTTY_SUCCESS)
        return;
    if (!needle || needle->empty()) {
        ghostty_search_set(m_search, GHOSTTY_SEARCH_OPT_NEEDLE, nullptr);
        m_findActive = false;
        return;
    }
    GhosttyString s{steer::boundary::ffi::bytesOf(needle->data()), needle->size()};
    ghostty_search_set(m_search, GHOSTTY_SEARCH_OPT_NEEDLE, &s);
    m_findActive = true;
    // 最新命中先显示（对齐 opencode find() -> find_step(true)）。
    findStep(true);
}

void VtCore::findStep(bool older) {
    if (!m_search || !m_findActive) return;
    if (ghostty_search_set(m_search, FindUtil::stepOption(older), nullptr) == GHOSTTY_SUCCESS)
        m_snapshotDirty = SnapshotDirty::Dirty;
}

std::optional<FindView> VtCore::findView(uint16_t cols, uint16_t rows) {
    if (!m_search || !m_findActive) return std::nullopt;
    return FindUtil::buildFindView(m_term.raw(), m_search, cols, rows);
}

// ---- encode ----

std::string VtCore::encodeKey(const KeyInput &input) {
    if (!m_term.valid() || !m_keyEncoder || !m_keyEvent) return {};
    if (input.cmd && !input.ctrl && !input.alt && !input.shift &&
        input.key == GHOSTTY_KEY_BACKSPACE && input.action != KeyAction::Release) {
        return std::string(1, '\x15');
    }
    uint8_t consumed = 0;
    const std::string text = input.text.value_or(std::string());
    if (input.shift && !text.empty() && !hasControlChar(text)) consumed |= GHOSTTY_MODS_SHIFT;
    uint32_t unshifted = 0;
    if (input.unshifted_codepoint) {
        unshifted = *input.unshifted_codepoint;
    } else if (!text.empty()) {
        unsigned char c = static_cast<unsigned char>(text[0]);
        if (c < 0x80) {
            unshifted = static_cast<uint32_t>(std::tolower(c));
        } else {
            uint32_t cp = c;
            int extra = 0;
            if ((c & 0xE0) == 0xC0) {
                cp = c & 0x1F;
                extra = 1;
            } else if ((c & 0xF0) == 0xE0) {
                cp = c & 0x0F;
                extra = 2;
            } else if ((c & 0xF8) == 0xF0) {
                cp = c & 0x07;
                extra = 3;
            }
            for (int i = 1; i <= extra && static_cast<size_t>(i) < text.size(); ++i)
                cp = (cp << 6) | (static_cast<unsigned char>(text[static_cast<size_t>(i)]) & 0x3F);
            unshifted = cp;
        }
    }
    return encodeKeyRaw(input.action, input.key, modsFromKey(input), consumed, text, unshifted,
                        true);
}

std::string VtCore::encodeKeyRaw(KeyAction action, GhosttyKey key, uint8_t mods,
                                 uint8_t consumedMods, const std::string &text,
                                 uint32_t unshiftedCodepoint, bool optionAsAlt) {
    if (!m_term.valid() || !m_keyEncoder || !m_keyEvent) return {};
    GhosttyKeyAction gaction = GHOSTTY_KEY_ACTION_PRESS;
    switch (action) {
        case KeyAction::Release:
            gaction = GHOSTTY_KEY_ACTION_RELEASE;
            break;
        case KeyAction::Press:
            gaction = GHOSTTY_KEY_ACTION_PRESS;
            break;
        case KeyAction::Repeat:
            gaction = GHOSTTY_KEY_ACTION_REPEAT;
            break;
    }
    ghostty_key_encoder_setopt_from_terminal(m_keyEncoder, m_term.raw());
    const int optAlt = optionAsAlt ? GHOSTTY_OPTION_AS_ALT_TRUE : GHOSTTY_OPTION_AS_ALT_FALSE;
    ghostty_key_encoder_setopt(m_keyEncoder, GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT, &optAlt);
    ghostty_key_event_set_action(m_keyEvent, gaction);
    ghostty_key_event_set_key(m_keyEvent, key);
    ghostty_key_event_set_mods(m_keyEvent, mods);
    ghostty_key_event_set_consumed_mods(m_keyEvent, consumedMods);
    ghostty_key_event_set_composing(m_keyEvent, false);
    if (text.empty())
        ghostty_key_event_set_utf8(m_keyEvent, nullptr, 0);
    else
        ghostty_key_event_set_utf8(m_keyEvent, text.data(), text.size());
    ghostty_key_event_set_unshifted_codepoint(m_keyEvent, unshiftedCodepoint);
    char buf[128];
    size_t written = 0;
    GhosttyResult rc =
        ghostty_key_encoder_encode(m_keyEncoder, m_keyEvent, buf, sizeof(buf), &written);
    if (rc == GHOSTTY_OUT_OF_SPACE) {
        size_t needed = 0;
        ghostty_key_encoder_encode(m_keyEncoder, m_keyEvent, nullptr, 0, &needed);
        if (needed > 0) {
            std::string heap(needed, '\0');
            rc = ghostty_key_encoder_encode(m_keyEncoder, m_keyEvent, heap.data(), heap.size(),
                                            &written);
            if (rc == GHOSTTY_SUCCESS && written <= heap.size()) return heap.substr(0, written);
        }
        return {};
    }
    if (rc == GHOSTTY_SUCCESS && written > 0 && written <= sizeof(buf))
        return std::string(buf, written);
    return {};
}

std::string VtCore::encodeFocus(bool gained) const {
    if (!m_term.valid() || !modeEnabled(GHOSTTY_MODE_FOCUS_EVENT)) return {};
    char buf[16];
    size_t written = 0;
    if (ghostty_focus_encode(gained ? GHOSTTY_FOCUS_GAINED : GHOSTTY_FOCUS_LOST, buf, sizeof(buf),
                             &written) == GHOSTTY_SUCCESS &&
        written > 0)
        return std::string(buf, written);
    return {};
}

// ---- mouse encode ----

static uint8_t mouseModeMaskFor(const GhosttyTerminal &term) {
    static const GhosttyMode kModes[8] = {
        GHOSTTY_MODE_X10_MOUSE,   GHOSTTY_MODE_NORMAL_MOUSE,     GHOSTTY_MODE_BUTTON_MOUSE,
        GHOSTTY_MODE_ANY_MOUSE,   GHOSTTY_MODE_UTF8_MOUSE,       GHOSTTY_MODE_SGR_MOUSE,
        GHOSTTY_MODE_URXVT_MOUSE, GHOSTTY_MODE_SGR_PIXELS_MOUSE,
    };
    uint8_t mask = 0;
    for (int i = 0; i < 8; ++i) {
        if (term.modeEnabled(kModes[i])) mask |= static_cast<uint8_t>(1u << i);
    }
    return mask;
}

std::string VtCore::encodeMouse(const MouseInput &input) {
    return encodeMouseAt(input, m_cols, m_rows, m_cellWPx, m_cellHPx);
}

std::string VtCore::encodeMouseAt(const MouseInput &input, uint16_t colsIn, uint16_t rowsIn,
                                  uint32_t cellWin, uint32_t cellHin) {
    if (!m_term.valid() || !m_mouseEncoder || !m_mouseEvent) return {};
    const uint32_t cellW = std::max<uint32_t>(cellWin, 1);
    const uint32_t cellH = std::max<uint32_t>(cellHin, 1);
    const uint16_t cols = std::max<uint16_t>(colsIn, 1);
    const uint16_t rows = std::max<uint16_t>(rowsIn, 1);
    const uint8_t mask = mouseModeMaskFor(m_term);
    const bool cfgChanged = !m_mouseCfgValid || m_mouseModeMask != mask || m_mouseCfgCols != cols ||
                            m_mouseCfgRows != rows || m_mouseCfgCellW != cellW ||
                            m_mouseCfgCellH != cellH;

    GhosttyMouseAction action = GHOSTTY_MOUSE_ACTION_MOTION;
    switch (input.kind) {
        case MouseKind::Press:
            action = GHOSTTY_MOUSE_ACTION_PRESS;
            break;
        case MouseKind::Release:
            action = GHOSTTY_MOUSE_ACTION_RELEASE;
            break;
        case MouseKind::Move:
            action = GHOSTTY_MOUSE_ACTION_MOTION;
            break;
    }
    GhosttyMouseButton button = GHOSTTY_MOUSE_BUTTON_UNKNOWN;
    switch (input.button) {
        case MouseBtn::None:
            button = GHOSTTY_MOUSE_BUTTON_UNKNOWN;
            break;
        case MouseBtn::Left:
            button = GHOSTTY_MOUSE_BUTTON_LEFT;
            break;
        case MouseBtn::Right:
            button = GHOSTTY_MOUSE_BUTTON_RIGHT;
            break;
        case MouseBtn::Middle:
            button = GHOSTTY_MOUSE_BUTTON_MIDDLE;
            break;
        case MouseBtn::WheelUp:
            button = GHOSTTY_MOUSE_BUTTON_FOUR;
            break;
        case MouseBtn::WheelDown:
            button = GHOSTTY_MOUSE_BUTTON_FIVE;
            break;
        case MouseBtn::WheelLeft:
            button = GHOSTTY_MOUSE_BUTTON_SIX;
            break;
        case MouseBtn::WheelRight:
            button = GHOSTTY_MOUSE_BUTTON_SEVEN;
            break;
        case MouseBtn::Back:
            button = GHOSTTY_MOUSE_BUTTON_EIGHT;
            break;
        case MouseBtn::Forward:
            button = GHOSTTY_MOUSE_BUTTON_NINE;
            break;
    }
    const bool anyPressed = (input.kind == MouseKind::Press || input.kind == MouseKind::Move) &&
                            (input.button == MouseBtn::Left || input.button == MouseBtn::Right ||
                             input.button == MouseBtn::Middle);
    const uint8_t mods = modsFromMouse(input);
    const int buttonCode = button == GHOSTTY_MOUSE_BUTTON_UNKNOWN ? -1 : static_cast<int>(button);
    const bool resetLastCell = input.kind == MouseKind::Move && m_mouseMoveStateValid &&
                               (m_mouseLastMoveButton != buttonCode || m_mouseLastMoveMods != mods);
    auto sanitize = [](float v) {
        const float maxPx = 2147483520.0f;
        return std::isfinite(v) ? std::clamp(v, 0.0f, maxPx) : 0.0f;
    };
    const GhosttyMousePosition pos{sanitize(input.x_px), sanitize(input.y_px)};

    char buf[64];
    size_t written = 0;
    if (cfgChanged) {
        GhosttyMouseEncoderSize size = GHOSTTY_INIT_SIZED(GhosttyMouseEncoderSize);
        size.screen_width = static_cast<uint32_t>(cols) * cellW;
        size.screen_height = static_cast<uint32_t>(rows) * cellH;
        size.cell_width = cellW;
        size.cell_height = cellH;
        size.padding_left = 0;
        size.padding_right = 0;
        size.padding_top = 0;
        size.padding_bottom = 0;
        ghostty_mouse_encoder_setopt_from_terminal(m_mouseEncoder, m_term.raw());
        ghostty_mouse_encoder_setopt(m_mouseEncoder, GHOSTTY_MOUSE_ENCODER_OPT_SIZE, &size);
    }
    if (resetLastCell) ghostty_mouse_encoder_reset(m_mouseEncoder);
    const uint8_t anyByte = anyPressed ? 1 : 0;
    ghostty_mouse_encoder_setopt(m_mouseEncoder, GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED,
                                 &anyByte);
    ghostty_mouse_event_set_action(m_mouseEvent, action);
    if (button == GHOSTTY_MOUSE_BUTTON_UNKNOWN)
        ghostty_mouse_event_clear_button(m_mouseEvent);
    else
        ghostty_mouse_event_set_button(m_mouseEvent, button);
    ghostty_mouse_event_set_mods(m_mouseEvent, mods);
    ghostty_mouse_event_set_position(m_mouseEvent, pos);
    const GhosttyResult rc =
        ghostty_mouse_encoder_encode(m_mouseEncoder, m_mouseEvent, buf, sizeof(buf), &written);
    if (input.kind == MouseKind::Press || input.kind == MouseKind::Release)
        ghostty_mouse_encoder_reset(m_mouseEncoder);
    if (cfgChanged) {
        m_mouseCfgValid = true;
        m_mouseModeMask = mask;
        m_mouseCfgCols = cols;
        m_mouseCfgRows = rows;
        m_mouseCfgCellW = cellW;
        m_mouseCfgCellH = cellH;
    }
    const bool encoded = rc == GHOSTTY_SUCCESS && written > 0 && written <= sizeof(buf);
    if (input.kind == MouseKind::Move) {
        if (encoded) {
            m_mouseMoveStateValid = true;
            m_mouseLastMoveButton = buttonCode;
            m_mouseLastMoveMods = mods;
        } else if (cfgChanged || resetLastCell) {
            m_mouseMoveStateValid = false;
        }
    } else if (input.kind == MouseKind::Press || input.kind == MouseKind::Release) {
        m_mouseMoveStateValid = false;
    }
    return encoded ? std::string(buf, written) : std::string();
}

std::string VtCore::encodePaste(const std::string &text) const {
    if (text.empty()) return {};
    const bool bracketed = modeEnabled(GHOSTTY_MODE_BRACKETED_PASTE);
    std::string normalized = text;
    if (normalized.contains("\r\n")) {
        std::string tmp;
        tmp.reserve(normalized.size());
        for (size_t i = 0; i < normalized.size(); ++i) {
            if (normalized[i] == '\r' && i + 1 < normalized.size() && normalized[i + 1] == '\n') {
                tmp.push_back('\r');
                ++i;
            } else {
                tmp.push_back(normalized[i]);
            }
        }
        normalized.swap(tmp);
    }
    return InputEncode::encodePaste(bracketed, normalized);
}

bool VtCore::isPasteSafe(const std::string &text) { return InputEncode::isPasteSafe(text); }

std::string VtCore::serializeVtCappedPlaceholder() { return {}; }

bool VtCore::modeEnabled(GhosttyMode mode) const { return m_term.modeEnabled(mode); }

uint8_t VtCore::kittyKeyboardFlags() const { return m_term.meta().kittyFlags; }

uint16_t VtCore::cols() const { return m_cols; }
uint16_t VtCore::rows() const { return m_rows; }

ScrollbarSnapshot VtCore::scrollbar() const {
    const auto meta = m_term.meta();
    return {meta.scrollbarTotal, meta.scrollbarOffset, meta.scrollbarLen, meta.viewportActive};
}

std::optional<std::string> VtCore::hyperlinkAt(uint16_t col, uint16_t row) const {
    if (!m_term.valid()) return std::nullopt;
    return m_term.hyperlinkAt(col, row);
}

std::vector<VtEvent> VtCore::takeEvents() {
    std::vector<VtEvent> out;
    out.swap(m_events);
    return out;
}

void VtCore::collectPtyWrites() {
    // 通用 write_pty 应答（DA/XTWINOPS/checksum 等库内默认回复）视图侧丢弃；
    // 剪贴板读等需上下文应答单独经 replyWrites → reply_to_pty 回写。
    m_discardedPtyWrites += m_term.takePtyWrites().size();
    auto replies = m_term.takeReplyWrites();
    for (auto &w : replies) m_ptyReplies.push_back(std::move(w));
}

std::vector<std::string> VtCore::takePtyWrites() {
    collectPtyWrites();
    std::vector<std::string> out;
    out.swap(m_ptyReplies);
    return out;
}

uint64_t VtCore::compressionActivity() const { return m_term.compressionActivity(); }

int VtCore::compressIncremental() { return m_term.compressIncremental(); }

void VtCore::trimRowCache() { m_render.trimRowCache(); }

bool VtCore::hasCachedRows() const { return m_render.hasCachedRows(); }

size_t VtCore::cachedRowBytes() const { return m_render.cachedRowBytes(); }

size_t VtCore::estimatedBytes() const {
    return sizeof(VtCore) + m_title.capacity() + m_pwd.capacity() + m_marks.estimatedBytes() +
           m_render.cachedRowBytes() + m_events.capacity() * sizeof(VtEvent);
}
