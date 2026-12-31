#pragma once

// 视图侧 VT 核心（对齐 OpenCode `crates/terminal/src/core.rs`）：每视图一个
// 实例，持有 libghostty-vt terminal + render extract + 编码器 + search +
// marks；不碰 PTY（权威层负责），不依赖 Qt（worker 线程独占）。

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "GhosttyTerminal.h"
#include "Marks.h"
#include "RenderExtract.h"
#include "Theme.h"
#include "Types.h"
#include "boundary/ffi.h"

class VtCore {
public:
    static constexpr size_t kDefaultScrollbackLines = 10000;
    static constexpr size_t kMaxPersistScrollback = 2000;
    static constexpr size_t kGhosttyStdPageBytes = size_t{392} * 1024;

    VtCore();
    ~VtCore();

    VtCore(const VtCore &) = delete;
    VtCore &operator=(const VtCore &) = delete;

    bool init(uint16_t cols, uint16_t rows, size_t scrollbackLines, TerminalTheme theme,
              std::string *error = nullptr);

    static size_t scrollbackMaxBytes(size_t scrollbackLines, uint16_t cols, uint16_t rows);

    // ---- VT feed / resize / scroll ----
    void feed(const uint8_t *bytes, size_t len);
    void feed(const std::string &bytes) {
        feed(steer::boundary::ffi::bytesOf(bytes.data()), bytes.size());
    }
    void resetTerminal();  // hard reset（保留尺寸）+ 清空视图侧缓存/标记
    void resize(uint16_t cols, uint16_t rows, uint32_t cellWPx, uint32_t cellHPx);
    void setCellPixelSize(uint32_t cellWPx, uint32_t cellHPx);
    void scroll(ScrollOp op);
    void clearScrollback();
    void setTheme(TerminalTheme theme);
    const TerminalTheme &theme() const { return m_theme; }

    // ---- snapshot（由 worker 在需要发布时调用）----
    bool buildSnapshot(TerminalSnapshot *out);

    // ---- selection / clipboard ----
    void select(SelectionOp op);
    bool hasSelection() const { return m_hasSelection; }
    void clearSelection() { select(SelectionOp::clear()); }
    std::optional<std::string> selectedText() const;
    std::optional<std::string> selectedHtml() const;
    bool selectionScreenBounds(uint16_t *startCol, uint32_t *startRow, uint16_t *endCol,
                               uint32_t *endRow, bool *rectangular) const;

    // ---- find ----
    void find(std::optional<std::string> needle);
    void findStep(bool older);
    bool finding() const { return m_findActive; }

    // ---- marks / hyperlink ----
    const Marks &marks() const { return m_marks; }
    std::optional<std::string> hyperlinkAt(uint16_t col, uint16_t row) const;

    // ---- input encode ----
    std::string encodeKey(const KeyInput &input);
    std::string encodeKeyRaw(KeyAction action, GhosttyKey key, uint8_t mods, uint8_t consumedMods,
                             const std::string &text, uint32_t unshiftedCodepoint,
                             bool optionAsAlt = true);
    std::string encodeMouse(const MouseInput &input);
    std::string encodeMouseAt(const MouseInput &input, uint16_t colsIn, uint16_t rowsIn,
                              uint32_t cellWin, uint32_t cellHin);
    std::string encodePaste(const std::string &text) const;
    std::string encodeFocus(bool gained) const;
    static bool isPasteSafe(const std::string &text);
    static std::string serializeVtCappedPlaceholder();

    // ---- state queries ----
    bool modeEnabled(GhosttyMode mode) const;
    uint8_t kittyKeyboardFlags() const;
    uint16_t cols() const;
    uint16_t rows() const;
    std::string title() const { return m_title; }
    std::string pwd() const { return m_pwd; }
    uint64_t written() const { return m_written; }
    bool renderHeld() const { return m_renderHeld; }
    uint64_t bellCount() const { return m_bellCount; }
    ScrollbarSnapshot scrollbar() const;

    // ---- events / pty writes / clipboard reader ----
    std::vector<VtEvent> takeEvents();
    std::vector<std::string> takePtyWrites();  // 需经 authority.replyToPty 显式写回的应答
    void collectPtyWrites();
    size_t discardedPtyWrites() const { return m_discardedPtyWrites; }
    void setClipboardReader(
        std::function<bool(bool granted, bool primary, std::string *out)> reader) {
        m_clipboardReader = std::move(reader);
    }

    // ---- compression ----
    uint64_t compressionActivity() const;
    int compressIncremental();  // 0 unsupported / 1 pending / 2 complete
    void trimRowCache();
    bool hasCachedRows() const;
    size_t cachedRowBytes() const;
    size_t estimatedBytes() const;

    // 视图 VT 的直接句柄/状态（编码器与测试需要）
    GhosttyTerminalRaw rawTerminal() const { return m_term.raw(); }
    GhosttyTerminal &terminal() { return m_term; }
    RenderExtract &renderExtract() { return m_render; }

    // 词边界码点表（Steer CJK 友好表 + opencode 标点表合并；严格递增）。
    static const std::vector<uint32_t> &wordBoundaryCodepoints();

private:
    friend class RenderExtract;

    enum class SnapshotDirty { Clean, Dirty };

    void applyThemeColors();
    void feedVt(const uint8_t *bytes, size_t len);
    void syncTitlePwdFromCallbacks();
    void resetMouseEncoder();
    std::optional<FindView> findView(uint16_t cols, uint16_t rows);
    bool makeGridRef(GridPoint point, GhosttyGridRef *out) const;
    bool installSelection(const GhosttySelection &sel);
    std::optional<GhosttySelection> currentSelection() const;
    bool selectionScreenPoints(const GhosttySelection &sel, uint16_t *sc, uint32_t *sr,
                               uint16_t *ec, uint32_t *er, bool *rect) const;
    bool pointScreen(GridPoint p, uint16_t *c, uint32_t *r) const;
    std::optional<std::string> selectionAs(GhosttyFormatterFormat fmt) const;
    size_t scrollbackMaxBytesFor(uint16_t cols, uint16_t rows) const;

    // 声明顺序即析构顺序：term 最后释放（search/render/encoder 先于它）。
    GhosttyTerminal m_term;
    RenderExtract m_render;
    GhosttyKeyEncoder m_keyEncoder = nullptr;
    GhosttyKeyEvent m_keyEvent = nullptr;
    GhosttyMouseEncoder m_mouseEncoder = nullptr;
    GhosttyMouseEvent m_mouseEvent = nullptr;
    GhosttySearch m_search = nullptr;

    TerminalTheme m_theme = TerminalTheme::opencodeDark();
    std::string m_title;
    std::string m_pwd;
    bool m_hasSelection = false;
    SnapshotDirty m_snapshotDirty = SnapshotDirty::Dirty;
    // OSC 133 A 的 promptRow 冷路径会临时调用 ghostty_render_state_update，
    // 可能清掉终端行脏位；置位后下一次 buildSnapshot 全量重抽本帧行，
    // 避免 RenderExtract 按 rowDirty 复用到旧行（prompt/PS2 重绘后丢内容）。
    bool m_forceRowRefresh = false;
    Marks m_marks;
    size_t m_scrollbackLines = kDefaultScrollbackLines;
    size_t m_scrollbackMaxBytes = 0;
    uint64_t m_written = 0;
    uint64_t m_bellCount = 0;
    bool m_renderHeld = false;
    bool m_pendingEsc = false;
    bool m_findActive = false;

    uint16_t m_cols = 80;
    uint16_t m_rows = 24;
    uint32_t m_cellWPx = 8;
    uint32_t m_cellHPx = 18;

    std::vector<VtEvent> m_events;
    std::vector<std::string> m_ptyReplies;
    size_t m_discardedPtyWrites = 0;

    // 鼠标编码器缓存（对齐 Rust MouseEncoder last_cfg/last_move_state）
    bool m_mouseCfgValid = false;
    uint8_t m_mouseModeMask = 0;
    uint16_t m_mouseCfgCols = 0;
    uint16_t m_mouseCfgRows = 0;
    uint32_t m_mouseCfgCellW = 0;
    uint32_t m_mouseCfgCellH = 0;
    bool m_mouseMoveStateValid = false;
    int m_mouseLastMoveButton = -1;
    uint8_t m_mouseLastMoveMods = 0;

    std::function<bool(bool granted, bool primary, std::string *out)> m_clipboardReader;
};
