#pragma once

// 终端交互长尾的纯逻辑（对齐 OpenCode terminal-surface）：
// PasteGuard / FindBar 辅助 / ContextMenu 模型 / ScrollBar 几何 / CursorBlink 相位 /
// mark 文案。全部无 Qt 依赖、headless 单测直接断言。

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "../Types.h"

namespace TerminalUx {

inline constexpr uint32_t kScrollbarThumbWidth = 4;
inline constexpr uint32_t kScrollbarTrackWidth = 8;
inline constexpr double kScrollbarMinThumb = 20.0;
inline constexpr double kScrollbarHoverThumbWidth = 4.0;
inline constexpr uint32_t kScrollbarHoverThumbWidthRounded = 4;

struct RgbColor {
    uint8_t r = 0, g = 0, b = 0;
};

// ---- PasteGuard ----

struct PasteJudge {
    enum class Decision { Send, Ask };
    Decision decision = Decision::Send;
    std::string text;  // Send：直接发送文本；Ask：确认后应发送 withoutLastBreak(原文本)
};

struct PastePreview {
    std::vector<std::string> lines;  // 最多 8 行，逐行截断 120 字符
    size_t totalLines = 0;
    bool moreLines = false;      // totalLines > 8
    bool truncatedLine = false;  // 任一行超过 120 字符
    std::string codePointEnd;    // U+2026
};

class PasteGuard {
public:
    static constexpr size_t kShownLines = 8;
    static constexpr size_t kShownChars = 120;

    static bool containsPasteEnd(const std::string &text);
    static std::string withoutLastBreak(const std::string &text);
    static PasteJudge judge(const std::string &text, bool bracketed);
    static PastePreview preview(const std::string &text);
};

// ---- FindBar 辅助 ----

struct FindBar {
    // 打开 find 时：单行且 ≤200 字符选区预填为查询；否则不预填
    static std::optional<std::string> prefillQuery(const std::optional<std::string> &selected);
    static std::string countText(const FindView *find);  // "2/5" / "0/0"
    // ⌘/Ctrl+F 打开；alt screen 下普通 F 留给程序，需 Ctrl+Shift+F（shift=true）
    static bool openAllowed(bool altScreen, bool shift, bool primaryModifier);
};

// ---- ContextMenu ----

enum class ContextAction { Copy, Paste, SelectAll, Find, ClearScrollback };

struct ContextMenuItem {
    ContextAction action = ContextAction::Copy;
    std::string id;
    std::string label;
    bool enabled = true;
    bool separatorBefore = false;
};

// 右键菜单：Copy(有选区才 enabled) / Paste / SelectAll / — / Find / — / Clear scrollback
// （不搬 Quote；不适用项不出现）。
std::vector<ContextMenuItem> buildContextMenu(bool hasSelection);

// 程序读鼠标（tracking）且未按 Shift 时右键交给程序，不弹本地菜单。
bool shouldShowContextMenu(bool mouseTracking, bool shift);

// ---- ScrollBar ----

struct ScrollbarGeometry {
    bool visible = false;
    double trackX = 0;
    double trackY = 0;
    double trackWidth = 8;
    double trackHeight = 0;
    double thumbX = 0;
    double thumbY = 0;
    double thumbWidth = 4;
    double thumbHeight = 0;
    double maxRow = 0;
};

ScrollbarGeometry scrollbarGeometry(const ScrollbarSnapshot &sb, double trackX, double trackY,
                                    double trackWidth, double trackHeight);
double scrollRowForPointer(const ScrollbarGeometry &geom, double pointerY);
double scrollbarThumbY(const ScrollbarGeometry &geom, double offset, double y);

// ---- CursorBlink（相位锁定，60s 闲置后常亮） ----

class CursorBlink {
public:
    static constexpr uint64_t kHalfPeriodMs = 500;
    static constexpr uint64_t kIdleMs = 60000;

    void restart(uint64_t nowMs);
    bool isLit(uint64_t nowMs) const;
    bool resting(uint64_t nowMs) const;  // 闲置 >= 60s：常亮
    std::optional<uint64_t> nextEdgeMs(uint64_t nowMs) const;
    // 测试缝：自定义闲置阈值（0 恢复默认 60s）；生产路径不调用
    void setIdleMs(uint64_t idleMs);
    uint64_t epochMs() const { return m_epochMs; }
    uint64_t lastInputMs() const { return m_lastInputMs; }

private:
    uint64_t m_epochMs = 0;
    uint64_t m_lastInputMs = 0;
    uint64_t m_idleMs = kIdleMs;
    bool m_anchored = false;
};

// ---- Marks 文案 / 颜色 ----

std::string took(uint32_t ms);  // "340 ms" / "2.4 s" / "3 min 5 s"
std::string markLabel(const CommandMark &mark);
RgbColor markColor(const CommandMark &mark);

}  // namespace TerminalUx
