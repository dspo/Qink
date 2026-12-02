// 取消原语（M13-a）的跨线程共享状态。engine:runtime 的 AbortSignal（JS 面）与可取消
// 的引擎原语（engine:process.exec 等）共享同一 AbortState 实例：JS 侧 abort() 置位，
// 原语在等待循环中轮询该原子标志，二者之间无需锁。
// 本头只含 std 依赖（无 QuickJS），供纯机制层（process.h）引用；JS 绑定面（信号句柄/
// 监听器）在 capabilities.cpp，仅在 loop 线程访问。
#pragma once

#include <atomic>
#include <memory>

namespace harness {

// aborted 单向置位（幂等，不可复位）。多个原语可同时共享同一状态（同一 signal 取消
// 全部在途工作）。
struct AbortState {
    std::atomic<bool> aborted{false};
};

using AbortStatePtr = std::shared_ptr<AbortState>;

}  // namespace harness
