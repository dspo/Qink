#pragma once

// 快照发布 handoff / 压力合并 / 节奏常量（对齐 OpenCode `crates/terminal/src/publish.rs`
// 与 pty.rs 的合并常量；纯逻辑、无 Qt 依赖，可独立单测）。

#include <atomic>
#include <cstdint>

namespace session {

inline constexpr int64_t kRenderHoldTimeoutMs = 1000;
inline constexpr int64_t kForegroundEchoWindowMs = 150;
inline constexpr int64_t kShownAgainMs = 50;
inline constexpr int64_t kShowWaitMs = 16;
inline constexpr int64_t kCoalesceBudgetMs = 2;
inline constexpr size_t kCoalesceMaxBytes = size_t{256} * 1024;
inline constexpr uint32_t kPressureEnterUs = 18'000;
inline constexpr uint32_t kPressureExitUs = 12'000;
inline constexpr uint32_t kMaxActiveLagUs = 250'000;
inline constexpr uint64_t kMinCoalesceWindowUs = 16'000;
inline constexpr uint64_t kMaxCoalesceWindowUs = 33'000;

// 快照槽位三态：READ / UNREAD / WANTED。
class Handoff {
public:
    enum class Claim { Publish, Wait };

    Handoff() = default;
    Handoff(const Handoff &) = delete;
    Handoff &operator=(const Handoff &) = delete;

    // worker 有变化要发布：READ->UNREAD 成功可发布；UNREAD->WANTED 或 WANTED 表示等 UI 读走。
    Claim claim();

    // 若上一张未读则标记 WANTED 并返回 true（worker 保持 Behind）。
    bool markWantedIfUnread();

    // worker 强制发布（结束前）。
    void published();

    void notePublished(uint64_t nowNs);

    // UI 读走快照；返回 worker 是否在等这次读取（WANTED）。
    bool read(uint64_t nowNs);

    // 同步 Show 快照消费（不扰动 lag EMA）。
    bool consumeShown(uint64_t nowNs);

    uint64_t lastReadNs() const { return m_readNs.load(std::memory_order_acquire); }
    uint32_t lagEmaUs() const { return m_lagEmaUs.load(std::memory_order_acquire); }
    uint8_t state() const { return m_state.load(std::memory_order_acquire); }

private:
    static constexpr uint8_t READ = 0;
    static constexpr uint8_t UNREAD = 1;
    static constexpr uint8_t WANTED = 2;

    std::atomic<uint8_t> m_state{READ};
    std::atomic<uint64_t> m_publishedNs{0};
    std::atomic<uint64_t> m_readNs{0};
    std::atomic<uint32_t> m_lagEmaUs{0};
};

enum class PressureMode { Normal, Pressured };

// 压力合并迟滞：lag >= 18ms 进入 Pressured，< 12ms 退出；窗口 = clamp(lag*3/4, 16..33ms)。
PressureMode updatePressureMode(PressureMode mode, uint32_t lagEmaUs);
uint64_t paceWindowUs(PressureMode mode, uint32_t lagEmaUs);

enum class Urgency { Immediate, Replaceable };
constexpr Urgency mergeUrgency(Urgency a, Urgency b) {
    return (a == Urgency::Immediate || b == Urgency::Immediate) ? Urgency::Immediate
                                                                : Urgency::Replaceable;
}

}  // namespace session
