#include "PublishState.h"

#include <algorithm>

namespace session {

Handoff::Claim Handoff::claim() {
    for (;;) {
        uint8_t expected = READ;
        if (m_state.compare_exchange_strong(expected, UNREAD, std::memory_order_acq_rel,
                                            std::memory_order_acquire))
            return Claim::Publish;
        if (expected == WANTED) return Claim::Wait;
        if (expected == UNREAD) {
            uint8_t exp2 = UNREAD;
            if (m_state.compare_exchange_strong(exp2, WANTED, std::memory_order_acq_rel,
                                                std::memory_order_acquire))
                return Claim::Wait;
            if (exp2 == WANTED) return Claim::Wait;
            // UI 并发读走（UNREAD→READ）：回到循环重试 READ→UNREAD
        }
    }
}

bool Handoff::markWantedIfUnread() {
    uint8_t state = m_state.load(std::memory_order_acquire);
    while (true) {
        if (state == READ) return false;
        if (state == WANTED) return true;
        if (m_state.compare_exchange_weak(state, WANTED, std::memory_order_acq_rel,
                                          std::memory_order_acquire))
            return true;
    }
}

void Handoff::published() { m_state.store(UNREAD, std::memory_order_release); }

void Handoff::notePublished(uint64_t nowNs) {
    m_publishedNs.store(nowNs, std::memory_order_release);
}

bool Handoff::read(uint64_t nowNs) {
    const uint8_t prev = m_state.exchange(READ, std::memory_order_acq_rel);
    m_readNs.store(nowNs, std::memory_order_release);
    if (prev != READ) {
        const uint64_t pub = m_publishedNs.load(std::memory_order_acquire);
        if (pub != 0 && nowNs >= pub) {
            const uint64_t lag = (nowNs - pub) / 1000;
            const uint32_t lagUs = static_cast<uint32_t>(std::min<uint64_t>(lag, UINT32_MAX));
            if (lagUs <= kMaxActiveLagUs) {
                const uint32_t prevEma = m_lagEmaUs.load(std::memory_order_acquire);
                uint32_t next = 0;
                if (prev == WANTED) {
                    next = prevEma == 0 ? lagUs
                                        : static_cast<uint32_t>(
                                              (static_cast<uint64_t>(prevEma) * 3 + lagUs) / 4);
                } else if (prevEma > 0) {
                    const uint32_t sample = std::min(lagUs, prevEma);
                    next = static_cast<uint32_t>((static_cast<uint64_t>(prevEma) * 3 + sample) / 4);
                }
                m_lagEmaUs.store(next, std::memory_order_release);
            }
        }
    }
    return prev == WANTED;
}

bool Handoff::consumeShown(uint64_t nowNs) {
    m_readNs.store(nowNs, std::memory_order_release);
    return m_state.exchange(READ, std::memory_order_acq_rel) == WANTED;
}

PressureMode updatePressureMode(PressureMode mode, uint32_t lagEmaUs) {
    switch (mode) {
        case PressureMode::Normal:
            return lagEmaUs >= kPressureEnterUs ? PressureMode::Pressured : PressureMode::Normal;
        case PressureMode::Pressured:
            return lagEmaUs < kPressureExitUs ? PressureMode::Normal : PressureMode::Pressured;
    }
    return PressureMode::Normal;
}

uint64_t paceWindowUs(PressureMode mode, uint32_t lagEmaUs) {
    if (mode == PressureMode::Normal) return 0;
    const uint64_t target = (static_cast<uint64_t>(lagEmaUs) * 3) / 4;
    return std::clamp(target, kMinCoalesceWindowUs, kMaxCoalesceWindowUs);
}

}  // namespace session
