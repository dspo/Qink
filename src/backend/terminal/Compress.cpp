#include "Compress.h"

#include "VtCore.h"

Compress::Compress(uint64_t activity, uint64_t nowMs) : m_activity(activity) {
    if (activity == 0) {
        m_state = State::Quiet;
    } else {
        m_state = State::Waiting;
        m_atMs = nowMs + kIdleDelayMs;
    }
}

std::optional<uint64_t> Compress::deadlineMs() const {
    switch (m_state) {
        case State::Waiting:
        case State::Stepping:
        case State::CacheOnlyWaiting:
            return m_atMs;
        case State::Quiet:
        case State::CacheOnlyQuiet:
            return std::nullopt;
    }
    return std::nullopt;
}

Compress::Action Compress::step(const Event &event) {
    if (event.kind == EventKind::Decompressed) {
        if (m_state == State::Quiet || m_state == State::Waiting || m_state == State::Stepping) {
            m_state = State::Waiting;
            m_atMs = event.nowMs + kIdleDelayMs;
        }
        return Action::Nothing;
    }

    if (event.kind == EventKind::Stepped) {
        if (m_state != State::Stepping) return Action::Nothing;
        if (event.outcome == StepOutcome::Pending && m_steps + 1 < kMaxStepsPerPass) {
            m_state = State::Stepping;
            m_atMs = event.nowMs + kStepIntervalMs;
            ++m_steps;
        } else if (event.outcome == StepOutcome::Unsupported) {
            m_state = State::CacheOnlyQuiet;
            m_activity = event.activity;
        } else {
            m_state = State::Quiet;
            m_activity = event.activity;
        }
        return Action::Nothing;
    }

    // Tick
    switch (m_state) {
        case State::Quiet:
            if (event.activity != m_activity || event.cacheWarm) {
                m_activity = event.activity;
                m_state = State::Waiting;
                m_atMs = event.nowMs + kIdleDelayMs;
            }
            break;
        case State::Waiting:
            if (event.activity != m_activity) {
                m_activity = event.activity;
                m_atMs = event.nowMs + kIdleDelayMs;
            } else if (event.nowMs >= m_atMs) {
                m_state = State::Stepping;
                m_atMs = event.nowMs;
                m_steps = 0;
                return Action::TrimAndStep;
            }
            break;
        case State::Stepping:
            if (event.activity != m_activity) {
                m_activity = event.activity;
                m_state = State::Waiting;
                m_atMs = event.nowMs + kIdleDelayMs;
            } else if (event.nowMs >= m_atMs) {
                return Action::Step;
            }
            break;
        case State::CacheOnlyQuiet:
            if (event.activity != m_activity || event.cacheWarm) {
                m_activity = event.activity;
                m_state = State::CacheOnlyWaiting;
                m_atMs = event.nowMs + kIdleDelayMs;
            }
            break;
        case State::CacheOnlyWaiting:
            if (event.activity != m_activity) {
                m_activity = event.activity;
                m_atMs = event.nowMs + kIdleDelayMs;
            } else if (event.nowMs >= m_atMs) {
                m_state = State::CacheOnlyQuiet;
                return Action::TrimOnly;
            }
            break;
    }
    return Action::Nothing;
}

std::optional<uint64_t> Compress::runOnce(VtCore *core, Compress *state, uint64_t nowMs) {
    const uint64_t activity = core->compressionActivity();
    const bool cacheWarm = core->hasCachedRows();
    const Action action = state->step(Event::tick(activity, cacheWarm, nowMs));
    if (action == Action::TrimOnly) {
        core->trimRowCache();
    } else if (action == Action::TrimAndStep || action == Action::Step) {
        if (action == Action::TrimAndStep) core->trimRowCache();
        const int result = core->compressIncremental();
        StepOutcome outcome = StepOutcome::Unsupported;
        if (result == 1)
            outcome = StepOutcome::Pending;
        else if (result == 2)
            outcome = StepOutcome::Complete;
        state->step(Event::stepped(outcome, core->compressionActivity(), nowMs));
    }
    return state->deadlineMs();
}
