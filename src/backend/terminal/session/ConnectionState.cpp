#include "ConnectionState.h"

namespace session {

bool Held::addInput(std::vector<uint8_t> bytes) {
    if (bytes.empty()) return true;
    if (input.size() >= kMaxDeferredInputItems) return false;
    if (inputBytes + bytes.size() > kMaxDeferredInputBytes) return false;
    inputBytes += bytes.size();
    input.push_back(std::move(bytes));
    return true;
}

ConnectionEvent ConnectionEvent::attached(bool controller, std::optional<Size> size,
                                          std::optional<uint64_t> protocol) {
    ConnectionEvent e;
    e.kind = Kind::Attached;
    e.controller = controller;
    e.size = size;
    e.protocol = protocol;
    return e;
}

ConnectionEvent ConnectionEvent::resized(Size size, std::vector<uint8_t> checkpoint,
                                         bool hasCheckpoint) {
    ConnectionEvent e;
    e.kind = Kind::Resized;
    e.size = size;
    e.checkpoint = std::move(checkpoint);
    e.hasCheckpoint = hasCheckpoint;
    return e;
}

ConnectionEvent ConnectionEvent::replayComplete() {
    ConnectionEvent e;
    e.kind = Kind::ReplayComplete;
    return e;
}

ConnectionEvent ConnectionEvent::controllerChanged(bool ours) {
    ConnectionEvent e;
    e.kind = Kind::ControllerChanged;
    e.ours = ours;
    return e;
}

ConnectionEvent ConnectionEvent::exited(std::optional<int> code) {
    ConnectionEvent e;
    e.kind = Kind::Exited;
    e.exitCode = code;
    return e;
}

ConnectionEvent ConnectionEvent::input(std::vector<uint8_t> bytes) {
    ConnectionEvent e;
    e.kind = Kind::Input;
    e.inputBytes = std::move(bytes);
    return e;
}

ConnectionEvent ConnectionEvent::interacted() {
    ConnectionEvent e;
    e.kind = Kind::Interacted;
    return e;
}

ConnectionEvent ConnectionEvent::sizeChanged(Size size) {
    ConnectionEvent e;
    e.kind = Kind::SizeChanged;
    e.size = size;
    return e;
}

ConnectionEvent ConnectionEvent::socketClosed() {
    ConnectionEvent e;
    e.kind = Kind::SocketClosed;
    return e;
}

ConnectionEvent ConnectionEvent::socketErrored() {
    ConnectionEvent e;
    e.kind = Kind::SocketErrored;
    return e;
}

Connection Connection::initial() { return Connection{}; }

namespace {

std::vector<ConnectionEffect> fail(Connection *state, Failure failure) {
    state->kind = ConnectionKind::Failed;
    state->failure = failure;
    ConnectionEffect e;
    e.kind = ConnectionEffect::Kind::Fail;
    e.failure = failure;
    return {e};
}

std::vector<ConnectionEffect> flush(const Size &size, bool controller, const Held &held) {
    std::vector<ConnectionEffect> effects;
    if (!held.input.empty()) {
        for (const auto &bytes : held.input) {
            ConnectionEffect e;
            e.kind = ConnectionEffect::Kind::Send;
            e.size = size;
            e.input = bytes;
            effects.push_back(std::move(e));
        }
        return effects;
    }
    if (controller || held.wantsControl) {
        ConnectionEffect e;
        e.kind = ConnectionEffect::Kind::Send;
        e.size = size;
        effects.push_back(std::move(e));
    }
    return effects;
}

}  // namespace

std::vector<ConnectionEffect> Connection::step(const ConnectionEvent &event) {
    using K = ConnectionKind;
    using EK = ConnectionEvent::Kind;

    // 终态（Exited/Failed）对 SocketClosed/SocketErrored 保持原状。
    if ((kind == K::Exited || kind == K::Failed) &&
        (event.kind == EK::SocketClosed || event.kind == EK::SocketErrored))
        return {};

    if (event.kind == EK::SocketClosed) return fail(this, Failure::Disconnected);
    if (event.kind == EK::SocketErrored) return fail(this, Failure::Failed);

    switch (kind) {
        case K::Restoring:
            if (event.kind == EK::Attached) {
                if (event.protocol != kProtocolVersion) return fail(this, Failure::Outdated);
                std::vector<ConnectionEffect> effects;
                if (event.size) {
                    desired = *event.size;
                    ConnectionEffect e;
                    e.kind = ConnectionEffect::Kind::Resize;
                    e.size = *event.size;
                    e.reset = false;
                    e.checkpoint = std::nullopt;
                    effects.push_back(std::move(e));
                }
                kind = K::Replaying;
                controller = event.controller;
                // held 保留；desired 同步权威快照尺寸，ReplayComplete 不再回拉旧尺寸
                return effects;
            }
            if (event.kind == EK::Exited) {
                kind = K::Exited;
                exitCode = event.exitCode;
                held = {};
                return {};
            }
            if (event.kind == EK::Input) {
                if (!event.inputBytes.empty()) held.addInput(event.inputBytes);
                return {};
            }
            if (event.kind == EK::Interacted) {
                held.wantsControl = true;
                return {};
            }
            if (event.kind == EK::SizeChanged) {
                desired = event.size;
                return {};
            }
            if (event.kind == EK::Resized && event.size) {
                // Replaying|Live 专属；Restoring 下忽略
                return {};
            }
            return {};

        case K::Replaying:
            if (event.kind == EK::Resized && event.size) {
                // 权威 canonical size 同步到 ReplayComplete 后的初始 pane 尺寸，
                // 避免用旧 desired 回包把 PTY 再拉回旧尺寸。
                desired = *event.size;
                ConnectionEffect e;
                e.kind = ConnectionEffect::Kind::Resize;
                e.size = *event.size;
                e.checkpoint = event.hasCheckpoint
                                   ? std::optional<std::vector<uint8_t>>(event.checkpoint)
                                   : std::nullopt;
                e.reset = true;
                return {std::move(e)};
            }
            if (event.kind == EK::ReplayComplete) {
                kind = K::Live;
                pane = Pane{};
                if (desired) {
                    pane.sized = true;
                    pane.size = *desired;
                    auto effects = flush(*desired, controller, held);
                    held = {};
                    desired.reset();
                    return effects;
                }
                pane.sized = false;
                pane.held = held;
                held = {};
                return {};
            }
            if (event.kind == EK::Exited) {
                kind = K::Exited;
                exitCode = event.exitCode;
                held = {};
                desired.reset();
                return {};
            }
            if (event.kind == EK::ControllerChanged) {
                controller = event.ours;
                return {};
            }
            if (event.kind == EK::Input) {
                if (!event.inputBytes.empty()) held.addInput(event.inputBytes);
                return {};
            }
            if (event.kind == EK::Interacted) {
                held.wantsControl = true;
                return {};
            }
            if (event.kind == EK::SizeChanged) {
                desired = event.size;
                return {};
            }
            return {};

        case K::Live: {
            if (event.kind == EK::Resized && event.size) {
                // 权威 canonical size 才是实际 PTY 尺寸：同步 pane，否则后续
                // Input/Interacted/ControllerChanged 的 Send 帧仍携带旧尺寸，
                // authority 会按帧内尺寸把 PTY 改回去。
                const bool wasSized = pane.sized;
                pane.sized = true;
                pane.size = *event.size;
                std::vector<ConnectionEffect> effects;
                ConnectionEffect e;
                e.kind = ConnectionEffect::Kind::Resize;
                e.size = *event.size;
                e.checkpoint = event.hasCheckpoint
                                   ? std::optional<std::vector<uint8_t>>(event.checkpoint)
                                   : std::nullopt;
                e.reset = true;
                effects.push_back(std::move(e));
                if (!wasSized) {
                    auto flushed = flush(pane.size, controller, pane.held);
                    pane.held = {};
                    effects.insert(effects.end(), flushed.begin(), flushed.end());
                }
                return effects;
            }
            if (event.kind == EK::Exited) {
                kind = K::Exited;
                exitCode = event.exitCode;
                pane = {};
                return {};
            }
            if (event.kind == EK::ControllerChanged) {
                const bool changed = controller != event.ours;
                controller = event.ours;
                if (changed && event.ours && pane.sized) {
                    ConnectionEffect e;
                    e.kind = ConnectionEffect::Kind::Send;
                    e.size = pane.size;
                    return {std::move(e)};
                }
                return {};
            }
            if (event.kind == EK::Input) {
                if (event.inputBytes.empty()) return {};
                if (pane.sized) {
                    ConnectionEffect e;
                    e.kind = ConnectionEffect::Kind::Send;
                    e.size = pane.size;
                    e.input = event.inputBytes;
                    return {std::move(e)};
                }
                pane.held.addInput(event.inputBytes);
                return {};
            }
            if (event.kind == EK::Interacted) {
                if (pane.sized) {
                    ConnectionEffect e;
                    e.kind = ConnectionEffect::Kind::Send;
                    e.size = pane.size;
                    return {std::move(e)};
                }
                pane.held.wantsControl = true;
                return {};
            }
            if (event.kind == EK::SizeChanged && event.size) {
                if (!pane.sized) {
                    pane.sized = true;
                    pane.size = *event.size;
                    auto effects = flush(pane.size, controller, pane.held);
                    pane.held = {};
                    return effects;
                }
                if (pane.size != *event.size) {
                    pane.size = *event.size;
                    if (controller) {
                        ConnectionEffect e;
                        e.kind = ConnectionEffect::Kind::Send;
                        e.size = pane.size;
                        return {std::move(e)};
                    }
                }
                return {};
            }
            return {};
        }

        case K::Exited:
        case K::Failed:
            return {};
    }
    return {};
}

std::optional<Size> PaneSizing::sampled(Size proposed, int64_t nowMs) {
    if (kind == SizingKind::Unmeasured) {
        kind = SizingKind::Sized;
        size = proposed;
        pendingSize.reset();
        pendingSinceMs.reset();
        return proposed;
    }
    if (size == proposed) {
        pendingSize.reset();
        pendingSinceMs.reset();
        return std::nullopt;
    }
    if (pendingSize && *pendingSize == proposed) return std::nullopt;
    pendingSize = proposed;
    pendingSinceMs = nowMs;
    return std::nullopt;
}

std::optional<int64_t> PaneSizing::deadlineMs() const {
    if (kind == SizingKind::Sized && pendingSize && pendingSinceMs)
        return *pendingSinceMs + kSizeDebounceMs;
    return std::nullopt;
}

std::optional<Size> PaneSizing::due(int64_t nowMs) {
    if (kind == SizingKind::Sized && pendingSize && pendingSinceMs &&
        nowMs - *pendingSinceMs >= kSizeDebounceMs) {
        size = *pendingSize;
        pendingSize.reset();
        pendingSinceMs.reset();
        return size;
    }
    return std::nullopt;
}

void PaneSizing::onAuthorityResized(Size authoritySize) {
    kind = SizingKind::Sized;
    size = authoritySize;
    if (pendingSize && *pendingSize == authoritySize) {
        pendingSize.reset();
        pendingSinceMs.reset();
    } else if (!pendingSize) {
        pendingSinceMs.reset();
    }
}

}  // namespace session
