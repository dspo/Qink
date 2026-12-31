#pragma once

// libghostty-vt 1.4.0 RAII 封装（clean-room）。
//
// 设计要点：
//   * 句柄 + callback state 的析构顺序固定：调用方持有 RenderState / Search
//     等借用对象时先释放它们，再析构本类；callback state 在 terminal free 之
//     后才释放（terminal.h 契约：回调 userdata 生命周期覆盖 terminal）。
//   * 所有 C 回调只做「拷贝数据 / 调用 std::function」，绝不在回调里再次
//     vt_write 同一 terminal（不可重入）。
//   * WRITE_PTY 应答统一收集到 ptyWrites 队列，由调用方在 vt_write/resize
//     返回后消费：权威层写回 PTY，视图层直接丢弃（对齐 opencode 双 VT）。
//   * 回调/选项面由 GhosttyCallbacks 显式选择：权威层接
//     WRITE_PTY/DA/SIZE/XT checksum/RESIZE_WINDOW/SEMANTIC_PROMPT/TITLE/PWD/RESET；
//     视图层接 WRITE_PTY(丢)/BELL/TITLE/PWD/RENDER_HOLD/COLOR_SCHEME/
//     CLIPBOARD/NOTIFICATION/PROGRESS/RESET。视图不接 DA/SIZE/checksum/
//     resize_window，避免与权威双应答。

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "GhosttyVt.h"
#include "Types.h"
#include "boundary/ffi.h"

struct GhosttyCallbacks {
    bool writePty = true;

    std::function<void()> bell;
    std::function<void()> titleChanged;
    std::function<void()> pwdChanged;
    std::function<bool(GhosttyColorScheme *out)> colorScheme;
    std::function<bool(GhosttySizeReportSize *out)> size;
    std::function<bool(GhosttyDeviceAttributes *out)> deviceAttributes;
    std::function<void(bool held)> renderHold;
    std::function<void(const GhosttyTerminalResizeWindow *request)> resizeWindow;
    std::function<void(GhosttySemanticPromptKind kind, GhosttySemanticPromptPromptKind promptKind)>
        semanticPrompt;
    std::function<void()> reset;
    std::function<void(std::string title, std::string body)> notification;
    std::function<void(int state, int percent)> progress;
    // 返回结果码并填充已解码内容；wrapper 负责在回调内 reply。
    std::function<GhosttyClipboardWriteResult(
        GhosttyClipboardLocation location, bool clear,
        const std::vector<std::pair<std::string, std::string>> &contents)>
        clipboardWrite;
    // 返回 true 并填充文本则 SUCCESS，否则 DENIED（fail-closed）。
    std::function<bool(bool granted, GhosttyClipboardLocation location, std::string *outText)>
        clipboardRead;
};

struct GhosttyTerminalMeta {
    uint16_t cols = 0;
    uint16_t rows = 0;
    uint64_t scrollbarTotal = 0;
    uint64_t scrollbarOffset = 0;
    uint64_t scrollbarLen = 0;
    bool viewportActive = true;
    bool altScreen = false;
    bool mouseTracking = false;
    uint8_t kittyFlags = 0;
};

class GhosttyTerminal {
public:
    GhosttyTerminal();
    ~GhosttyTerminal();

    GhosttyTerminal(const GhosttyTerminal &) = delete;
    GhosttyTerminal &operator=(const GhosttyTerminal &) = delete;

    bool init(uint16_t cols, uint16_t rows, GhosttyCallbacks callbacks = {},
              std::string *error = nullptr);
    bool valid() const { return m_terminal != nullptr; }
    GhosttyTerminalRaw raw() const { return m_terminal; }

    void reset();
    void feed(const uint8_t *data, size_t len);
    void feed(const std::string &bytes) {
        feed(steer::boundary::ffi::bytesOf(bytes.data()), bytes.size());
    }
    void resize(uint16_t cols, uint16_t rows, uint32_t cellWPx = 0, uint32_t cellHPx = 0);
    void scrollViewport(intptr_t delta);
    void scrollToTop();
    void scrollToBottom();
    void scrollToRow(size_t row);
    void scrollByPrompt(intptr_t delta);

    void setOption(GhosttyTerminalOption option, const void *value);
    void setScrollbackMaxBytes(size_t bytes);
    void setScrollbackMaxLines(size_t lines);
    void setTerminfoName(const std::string &name);
    void setColors(const TerminalTheme &theme);
    void setDefaultCursor(bool barAndBlink);

    std::vector<std::string> takePtyWrites();
    std::vector<std::string> takeReplyWrites();
    bool renderHoldActive() const;

    bool modeEnabled(GhosttyMode mode) const;
    uint64_t compressionActivity() const;
    // 0 = unsupported, 1 = pending, 2 = complete
    int compressIncremental();

    GhosttyTerminalMeta meta() const;
    std::string title() const;
    std::string pwd() const;
    uint16_t cols() const;
    uint16_t rows() const;

    std::optional<std::string> hyperlinkAt(uint16_t col, uint32_t row) const;
    // 视口行语义提示（OSC 133 A 标记）：PROMPT / PROMPT_CONTINUATION / NONE。
    std::optional<GhosttyRowSemanticPrompt> rowSemanticPrompt(uint32_t row) const;
    bool gridRef(GhosttyPointTag tag, uint16_t col, uint32_t row, GhosttyGridRef *out) const;
    bool pointFromGridRef(const GhosttyGridRef &ref, GhosttyPointTag tag, uint16_t *col,
                          uint32_t *row) const;

    // 终端状态串（用于 checkpoint / snapshot text）：
    // formatVt 是完整 checkpoint（活动屏幕 + modes/键盘/光标/索引色板等 extras
    // + OSC 10/11/12 颜色 override），供 reset+feed 复原权威 VT 状态；不含 scrollback
    std::string formatPlain(bool unwrap = true, bool trim = true) const;
    std::string formatVt() const;
    std::vector<uint8_t> formatVtBytes() const;

private:
    struct CallbackState;
    static CallbackState *stateOf(void *userdata);
    static void onWritePty(GhosttyTerminalRaw terminal, void *userdata, const uint8_t *data,
                           size_t len);
    static void onBell(GhosttyTerminalRaw terminal, void *userdata);
    static void onTitleChanged(GhosttyTerminalRaw terminal, void *userdata);
    static void onPwdChanged(GhosttyTerminalRaw terminal, void *userdata);
    static bool onColorScheme(GhosttyTerminalRaw terminal, void *userdata, GhosttyColorScheme *out);
    static bool onSize(GhosttyTerminalRaw terminal, void *userdata, GhosttySizeReportSize *out);
    static bool onDeviceAttributes(GhosttyTerminalRaw terminal, void *userdata,
                                   GhosttyDeviceAttributes *out);
    static void onRenderHold(GhosttyTerminalRaw terminal, void *userdata, bool held);
    static void onResizeWindow(GhosttyTerminalRaw terminal, void *userdata,
                               const GhosttyTerminalResizeWindow *request);
    static void onSemanticPrompt(GhosttyTerminalRaw terminal, void *userdata,
                                 const GhosttyTerminalSemanticPrompt *event);
    static void onReset(GhosttyTerminalRaw terminal, void *userdata);
    static void onDesktopNotification(GhosttyTerminalRaw terminal, void *userdata,
                                      const GhosttyTerminalDesktopNotification *notification);
    static void onProgressReport(GhosttyTerminalRaw terminal, void *userdata,
                                 const GhosttyTerminalProgressReport *report);
    static void onClipboardWrite(GhosttyTerminalRaw terminal, void *userdata,
                                 const GhosttyClipboardWrite *write);
    static void onClipboardRead(GhosttyTerminalRaw terminal, void *userdata,
                                const GhosttyClipboardRead *read);

    GhosttyTerminalRaw m_terminal = nullptr;
    std::unique_ptr<CallbackState> m_state;
    GhosttyRenderState m_renderState = nullptr;

    friend struct CallbackState;
};
