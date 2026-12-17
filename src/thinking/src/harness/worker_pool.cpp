// WorkerPool 实现。architecture.md §2.1 / §7.4。
#include "harness/worker_pool.h"

#include <algorithm>
#include <cstdint>

namespace harness {

unsigned WorkerPool::DefaultSize() {
    const unsigned hw = std::thread::hardware_concurrency();
    return std::min(hw == 0 ? 1u : hw, kDefaultMaxWorkers);
}

WorkerPool::WorkerPool(unsigned worker_count) {
    const std::size_t count = std::max(1u, worker_count);  // 0 视作 1，避免取模除零
    workers_.reserve(count);
    for (std::size_t i = 0; i < count; ++i) workers_.push_back(std::make_unique<Worker>());
}

WorkerPool::~WorkerPool() { Stop(); }

bool WorkerPool::Start() {
    bool expected = false;
    if (!started_.compare_exchange_strong(expected, true)) return true;  // 幂等
    for (auto& w : workers_) {
        if (!w->Start()) {
            started_.store(false);
            Stop();  // 回滚已启动的线程/运行时；池不再可用
            return false;
        }
        w->SetAccepting(true);
    }
    return true;
}

void WorkerPool::Stop() {
    {
        // 先关闭准入并唤醒可能在等待可用 Worker 的会话提交方（AcquireForSession）。
        std::scoped_lock lk(route_mu_);
        started_.store(false);
        for (auto& w : workers_) w->SetAccepting(false);
    }
    route_cv_.notify_all();
    // Worker::Stop 自带已停止守卫；即使从未 Start 也需释放 runtime/loop。
    for (auto& w : workers_) w->Stop();
}

std::size_t WorkerPool::IndexFor(std::string_view session_id) const {
    // FNV-1a 64：实现无关的稳定哈希（std::hash<string> 不保证跨实现/跨版本稳定）。
    std::uint64_t h = 14695981039346656037ULL;
    for (const char ch : session_id) {
        h ^= static_cast<unsigned char>(ch);
        h *= 1099511628211ULL;
    }
    return static_cast<std::size_t>(h % workers_.size());
}

Worker& WorkerPool::Route(std::string_view session_id) {
    std::scoped_lock lk(route_mu_);
    const std::size_t count = workers_.size();
    const std::size_t base = IndexFor(session_id);
    // drain/回收期间顺延到下一个可接受会话的 Worker（§7.4：回收期间新会话路由到其他 Worker）。
    for (std::size_t k = 0; k < count; ++k) {
        Worker& w = *workers_[(base + k) % count];
        if (w.accepting_sessions()) return w;
    }
    return *workers_[base];  // 全部 drain（或内联诊断）：保持亲和返回基准
}

Worker& WorkerPool::At(std::size_t index) { return *workers_.at(index); }

const Worker& WorkerPool::At(std::size_t index) const { return *workers_.at(index); }

Worker* WorkerPool::AcquireForSession(std::string_view session_id,
                                      std::uint64_t min_generation) {
    std::unique_lock lk(route_mu_);
    const std::size_t count = workers_.size();
    const std::size_t base = IndexFor(session_id);
    for (;;) {
        if (!started_.load()) return nullptr;
        // 从亲和位置开始探测：可用 = accepting && generation >= min_generation。
        // 探测保证 drain/回收期间不把新会话送到旧 runtime，且不破坏未 drain 时的亲和性。
        for (std::size_t k = 0; k < count; ++k) {
            Worker* w = workers_[(base + k) % count].get();
            if (w->TryAcquireSession(min_generation)) return w;
        }
        // 全部 Worker 正在 drain/重建：等回收完成（Recycle* 会 NotifyRouteWaiters）。
        route_cv_.wait(lk);
    }
}

void WorkerPool::NotifyRouteWaiters() { route_cv_.notify_all(); }

bool WorkerPool::RecycleWorker(std::size_t index, std::chrono::milliseconds drain_timeout,
                               std::uint64_t target_generation) {
    std::scoped_lock recycle_lk(recycle_mu_);
    {
        std::scoped_lock lk(route_mu_);
        if (!started_.load()) return false;
        workers_.at(index)->SetAccepting(false);  // 新会话不再路由到该 Worker
    }
    route_cv_.notify_all();
    const bool ok = workers_.at(index)->Recycle(drain_timeout, target_generation);
    NotifyRouteWaiters();  // 单 Worker 回收完成：等待方重新探测
    if (!ok) Stop();       // 重建失败：池不可用，避免等待方永久阻塞
    return ok;
}

bool WorkerPool::RecycleAll(std::chrono::milliseconds drain_timeout,
                            std::uint64_t target_generation) {
    std::scoped_lock recycle_lk(recycle_mu_);
    {
        std::scoped_lock lk(route_mu_);
        if (!started_.load()) return false;
        // 双缓冲切换点：先全部关闭准入，任何新会话都不会再落到旧 runtime（旧会话继续 drain）。
        for (auto& w : workers_) w->SetAccepting(false);
    }
    route_cv_.notify_all();

    // 全部 Worker 共享一个 drain 截止时间：串行回收不会把总等待放大成 N 倍超时。
    const auto deadline = std::chrono::steady_clock::now() + drain_timeout;
    bool ok = true;
    for (auto& w : workers_) {
        if (!w->RecycleUntil(deadline, target_generation)) ok = false;
        NotifyRouteWaiters();  // 每个 Worker 重建完成后立即恢复接客（其余仍在 drain）
    }
    if (!ok) Stop();
    return ok;
}

}  // namespace harness
