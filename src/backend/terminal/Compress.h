#pragma once

// 空闲 scrollback 压缩（对齐 OpenCode `crates/terminal/src/compress.rs`）：
// 3s 静默后裁剪行缓存并驱动 libghostty-vt 增量 LZ4 压缩，每 20ms 一步，
// 单轮最多 1024 步；deadline 为 nullopt 时 worker 无需周期唤醒。

#include <cstdint>
#include <optional>

class VtCore;

class Compress
{
public:
    static constexpr uint64_t kIdleDelayMs = 3000;
    static constexpr uint64_t kStepIntervalMs = 20;
    static constexpr size_t kMaxStepsPerPass = 1024;

    enum class StepOutcome : uint8_t { Pending, Complete, Unsupported };
    enum class Action : uint8_t { Nothing, TrimOnly, TrimAndStep, Step };

    enum class EventKind : uint8_t { Tick, Decompressed, Stepped };
    struct Event
    {
        EventKind kind = EventKind::Tick;
        uint64_t activity = 0;
        bool cacheWarm = false;
        StepOutcome outcome = StepOutcome::Pending;
        uint64_t nowMs = 0;

        static Event tick(uint64_t activity, bool cacheWarm, uint64_t now)
        {
            Event e;
            e.kind = EventKind::Tick;
            e.activity = activity;
            e.cacheWarm = cacheWarm;
            e.nowMs = now;
            return e;
        }
        static Event decompressed(uint64_t now)
        {
            Event e;
            e.kind = EventKind::Decompressed;
            e.nowMs = now;
            return e;
        }
        static Event stepped(StepOutcome outcome, uint64_t activity, uint64_t now)
        {
            Event e;
            e.kind = EventKind::Stepped;
            e.activity = activity;
            e.outcome = outcome;
            e.nowMs = now;
            return e;
        }
    };

    explicit Compress(uint64_t activity = 0, uint64_t nowMs = 0);

    Action step(const Event &event);
    std::optional<uint64_t> deadlineMs() const;
    uint64_t activity() const { return m_activity; }
    bool stepping() const { return m_state == State::Stepping; }
    uint32_t stepsInPass() const { return m_steps; }

    // 驱动一拍：从 VtCore 读取 activity/cache_warm，执行相应动作并返回下次
    // 唤醒时间（无则 nullopt）。
    static std::optional<uint64_t> runOnce(VtCore *core, Compress *state, uint64_t nowMs);

private:
    enum class State : uint8_t { Quiet, Waiting, Stepping, CacheOnlyQuiet, CacheOnlyWaiting };

    State m_state = State::Quiet;
    uint64_t m_activity = 0;
    uint64_t m_atMs = 0;
    uint32_t m_steps = 0;
};
