#pragma once

// 视图连接状态机 + Pane 尺寸防抖（对齐 OpenCode `crates/terminal/src/connection.rs`
// 与 `pane-machine.ts`；纯逻辑、不依赖 Qt/Ghostty，可独立单测）。

#include <cstdint>
#include <optional>
#include <vector>

namespace session {

inline constexpr int64_t kSizeDebounceMs = 100;
inline constexpr size_t kMaxDeferredInputBytes = size_t{64} * 1024;
inline constexpr size_t kMaxDeferredInputItems = 256;
inline constexpr uint64_t kProtocolVersion = 1;

struct Size {
    uint16_t cols = 0;
    uint16_t rows = 0;
    friend constexpr bool operator==(const Size &, const Size &) = default;
    friend constexpr bool operator!=(const Size &, const Size &) = default;
};

enum class Failure { Disconnected, Failed, Outdated };

struct Held {
    bool wantsControl = false;
    std::vector<std::vector<uint8_t>> input;
    size_t inputBytes = 0;

    bool addInput(std::vector<uint8_t> bytes);
};

struct Pane {
    bool sized = false;
    Size size;
    Held held;
};

enum class ConnectionKind { Restoring, Replaying, Live, Exited, Failed };

struct ConnectionEvent {
    enum class Kind {
        Attached,
        Resized,
        ReplayComplete,
        ControllerChanged,
        Exited,
        Input,
        Interacted,
        SizeChanged,
        SocketClosed,
        SocketErrored,
    };
    Kind kind = Kind::ReplayComplete;
    bool controller = false;
    std::optional<uint64_t> protocol = 1;
    std::optional<Size> size;
    std::vector<uint8_t> checkpoint;
    bool hasCheckpoint = false;
    bool ours = false;
    std::optional<int> exitCode;
    std::vector<uint8_t> inputBytes;

    static ConnectionEvent attached(bool controller, std::optional<Size> size = std::nullopt,
                                    std::optional<uint64_t> protocol = kProtocolVersion);
    static ConnectionEvent resized(Size size, std::vector<uint8_t> checkpoint = {},
                                   bool hasCheckpoint = false);
    static ConnectionEvent replayComplete();
    static ConnectionEvent controllerChanged(bool ours);
    static ConnectionEvent exited(std::optional<int> code);
    static ConnectionEvent input(std::vector<uint8_t> bytes);
    static ConnectionEvent interacted();
    static ConnectionEvent sizeChanged(Size size);
    static ConnectionEvent socketClosed();
    static ConnectionEvent socketErrored();
};

struct ConnectionEffect {
    enum class Kind { Resize, Send, Fail };
    Kind kind = Kind::Fail;
    Size size;
    std::optional<std::vector<uint8_t>> checkpoint;
    bool reset = false;
    std::optional<std::vector<uint8_t>> input;
    Failure failure = Failure::Failed;
};

struct Connection {
    ConnectionKind kind = ConnectionKind::Restoring;
    bool controller = false;            // Replaying / Live
    std::optional<Size> desired;        // Restoring / Replaying
    Held held;                          // Restoring / Replaying
    Pane pane;                          // Live
    std::optional<int> exitCode;        // Exited
    Failure failure = Failure::Failed;  // Failed

    static Connection initial();
    bool acceptsOutput() const { return kind != ConnectionKind::Failed; }
    std::vector<ConnectionEffect> step(const ConnectionEvent &event);
};

enum class SizingKind { Unmeasured, Sized };

struct PaneSizing {
    SizingKind kind = SizingKind::Unmeasured;
    Size size;
    std::optional<Size> pendingSize;
    std::optional<int64_t> pendingSinceMs;

    std::optional<Size> sampled(Size proposed, int64_t nowMs);
    std::optional<int64_t> deadlineMs() const;
    std::optional<Size> due(int64_t nowMs);
    // 权威 canonical size 变化（Resized 回包）后同步基线；不得丢掉已经
    // sampled 但尚未到防抖期限的更新本地尺寸（只有与之相同的 pending 才清）。
    void onAuthorityResized(Size size);
};

}  // namespace session
