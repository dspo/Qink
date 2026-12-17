// Share-Nothing Worker 线程池（architecture.md §2.1 / §2.2 / §15.2 / §7.4）。
// N 个 Worker 各独占 1 条 OS 线程 + 1 个 uv_loop + 1 个 JSRuntime；JS 层面 share-nothing
// （JSValue/JSContext 绝不跨线程）。会话按 SessionID 亲和路由到固定 Worker；
// Worker 回收（§7.4）先 drain 在途会话，再重建 runtime（清空只增不减的模块注册表）。
#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string_view>
#include <vector>

#include "harness/harness.h"

namespace harness {

class WorkerPool {
public:
    static constexpr unsigned kDefaultMaxWorkers = 8;

    // 默认 N = min(hardware_concurrency, 8)（Agent 场景 I/O 密集，CPU 不是瓶颈；§2.2）。
    [[nodiscard]] static unsigned DefaultSize();

    explicit WorkerPool(unsigned worker_count = DefaultSize());
    ~WorkerPool();
    WorkerPool(const WorkerPool &) = delete;
    WorkerPool &operator=(const WorkerPool &) = delete;

    bool Start();  // 启动全部 Worker 的常驻 loop 线程；任一失败返回 false（不部分启动）
    void Stop();   // 停止全部（幂等）

    [[nodiscard]] size_t size() const { return workers_.size(); }
    // 稳定哈希（FNV-1a 64）取模：池大小固定时与一致性哈希等价。
    // 动态扩缩需重建哈希环且已有会话不迁移（§2.2），本里程碑不做扩缩。
    [[nodiscard]] size_t IndexFor(std::string_view session_id) const;
    // 诊断/探测用：返回当前可接受会话的亲和 Worker（drain 期间顺延到下一个可用 Worker）。
    [[nodiscard]] Worker &Route(std::string_view session_id);
    [[nodiscard]] Worker &At(size_t index);
    [[nodiscard]] const Worker &At(size_t index) const;

    // ---- 池会话准入（M6-c）----
    // 为会话登记一个 Worker 槽位（inflight+1），跳过 draining 或代际不足的 Worker；
    // 池已停止返回 nullptr。调用方必须在会话结束后调用 Worker::ReleaseSession()。
    // generation 约束保证热更新后的新会话只落在已重建 runtime 的 Worker 上。
    [[nodiscard]] Worker *AcquireForSession(std::string_view session_id,
                                            std::uint64_t min_generation = 0);

    // ---- Worker 回收（M6-c，§7.4）----
    // 单 Worker：关闭准入 → drain（等待 inflight 归零，超时强制取消）→ Stop →
    // 重建 runtime/loop → Start，runtime 代际置为 target_generation。
    bool RecycleWorker(std::size_t index, std::chrono::milliseconds drain_timeout,
                       std::uint64_t target_generation);
    // 全池：先全部关闭准入（新会话不会落到旧 runtime），再逐个 drain/重建；
    // drain 共享同一个截止时间（不是 N 倍超时）。回收期间新会话路由到已完成的 Worker。
    bool RecycleAll(std::chrono::milliseconds drain_timeout, std::uint64_t target_generation);

private:
    void NotifyRouteWaiters();

    std::vector<std::unique_ptr<Worker>> workers_;
    std::atomic<bool> started_{false};
    // 串行化回收（并发 HotReload / RecycleWorker 不得同时 Stop/Init 同一 Worker）。
    std::mutex recycle_mu_;
    mutable std::mutex route_mu_;
    std::condition_variable route_cv_;
};

}  // namespace harness
