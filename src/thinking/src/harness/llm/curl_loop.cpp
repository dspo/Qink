// 进程级单 curl multi 线程运行器实现。契约与不变量见 curl_loop.h。
#include "harness/llm/curl_loop.h"

#include <chrono>
#include <cstdint>
#include <utility>
#include <vector>

#include "harness/boundary/ffi.h"
#include "harness/boundary/system.h"

namespace harness::llm {

namespace {
// 单例三态显式编码进一个原子（仅 curl_loop.cpp）：nullptr = 未构造；有效指针 = 存活；
// kDead 墓碑 = 已析构（进程退出阶段，永不重建）。Alive() 一次 load 即可判定；析构先写墓碑再
// join，之后任何线程的 Submit/Abort/Resume 都 no-op——不重建、不触碰已析构对象。即便日后有人把
// 函数局部 static 换成可重建的持有方式，墓碑也保证「析构后永不再用」不被静默破坏成 UAF。
CurlLoop *const kDead = boundary::ffi::fromToken<CurlLoop>(1);
std::atomic<CurlLoop *> g_loop{nullptr};
}  // namespace

CurlLoop *CurlLoop::Alive() {
    CurlLoop *p = g_loop.load(std::memory_order_acquire);
    if (p == kDead) return nullptr;
    if (p != nullptr) return p;
    // 未构造：函数局部 static 懒构造（进程不用 llm 则不起线程），退出时按 static 顺序析构。
    static CurlLoop loop;
    p = g_loop.load(std::memory_order_acquire);  // 构造函数已写 this；若此刻已被析构则为墓碑
    return p == kDead ? nullptr : p;
}

CurlLoop::CurlLoop() : multi_(curl_multi_init()) {
    g_loop.store(this, std::memory_order_release);
    auto started = boundary::startThread([this](std::stop_token stop) { Run(stop); });
    if (!started) {
        // 线程创建失败（资源耗尽）：不发布半初始化实例，Submit 走「不可用」错误收束。
        if (multi_ != nullptr) {
            curl_multi_cleanup(multi_);
            multi_ = nullptr;
        }
        g_loop.store(kDead, std::memory_order_release);
        return;
    }
    thread_ = std::move(*started);
    // multi_ 为 nullptr（仅 OOM）：Run 走空转路径，Submit 的传输一律以 CURLE_FAILED_INIT 完成。
}

CurlLoop::~CurlLoop() {
    g_loop.store(kDead, std::memory_order_release);  // 先立墓碑：此后外部调用一律 no-op、永不重建
    thread_.request_stop();
    if (multi_ != nullptr) curl_multi_wakeup(multi_);  // 线程安全：打断 poll 以感知 stop
    if (thread_.joinable()) thread_.join();
    // 残留传输已由 Run 退出前摘除；此处只剩 multi 自身。
    if (multi_ != nullptr) curl_multi_cleanup(multi_);
}

std::uint64_t CurlLoop::Submit(std::shared_ptr<Transfer> t) {
    CurlLoop *p = Alive();
    if (p == nullptr) return 0;  // 已析构（进程退出阶段）：丢弃传输，不回调
    return p->SubmitImpl(std::move(t));
}

void CurlLoop::Abort(std::uint64_t id) {
    CurlLoop *p = Alive();
    if (p != nullptr) p->AbortImpl(id);
}

void CurlLoop::Resume(std::uint64_t id) {
    CurlLoop *p = Alive();
    if (p != nullptr) p->ResumeImpl(id);
}

std::uint64_t CurlLoop::SubmitImpl(std::shared_ptr<Transfer> t) {
    std::uint64_t id = 0;
    {
        std::scoped_lock lk(mu_);
        id = next_id_++;
        commands_.push_back(Command{Command::Kind::kAdd, std::move(t), id});
    }
    if (multi_ != nullptr) curl_multi_wakeup(multi_);
    return id;
}

void CurlLoop::AbortImpl(std::uint64_t id) {
    {
        std::scoped_lock lk(mu_);
        commands_.push_back(Command{Command::Kind::kAbort, nullptr, id});
    }
    if (multi_ != nullptr) curl_multi_wakeup(multi_);
}

void CurlLoop::ResumeImpl(std::uint64_t id) {
    {
        std::scoped_lock lk(mu_);
        commands_.push_back(Command{Command::Kind::kResume, nullptr, id});
    }
    if (multi_ != nullptr) curl_multi_wakeup(multi_);
}

void CurlLoop::Run(std::stop_token stop) {
    for (;;) {
        DrainCommands();
        if (stop.stop_requested()) break;
        if (multi_ != nullptr) {
            int still_running = 0;
            if (curl_multi_perform(multi_, &still_running) != CURLM_OK) {
                // multi 级错误（极罕见）：完成全部在飞传输，让上层按 network 错误收束。
                std::vector<std::uint64_t> ids;
                ids.reserve(transfers_.size());
                for (const auto &[id, entry] : transfers_) ids.push_back(id);
                for (const std::uint64_t id : ids) Complete(transfers_.find(id), CURLE_FAILED_INIT);
                // 防御 busy-spin：multi 持续出错时 poll 可能立即返回；短睡后再试，不占满 CPU。
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
            }
            int queued = 0;
            while (CURLMsg *msg = curl_multi_info_read(multi_, &queued)) {
                if (msg->msg != CURLMSG_DONE) continue;
                const auto it = by_easy_.find(msg->easy_handle);
                if (it == by_easy_.end()) continue;
                const std::uint64_t id = it->second;
                Complete(transfers_.find(id), msg->data.result);
            }
        }
        bool pending = false;
        {
            std::scoped_lock lk(mu_);
            pending = !commands_.empty();
        }
        if (pending) continue;  // perform 期间新到命令（已 wakeup）：立即处理，不等待
        if (multi_ != nullptr) {
            // 有 socket 事件或命令 wakeup 时立即返回；上限 1s 保证 stop 被感知。
            curl_multi_poll(multi_, nullptr, 0, 1000, nullptr);
        } else {
            std::this_thread::sleep_for(std::chrono::milliseconds(200));
        }
    }
    // 停机：残留传输不再回调 OnDone（宿主 Worker 可能已析构），只摘除并释放 easy。
    for (auto &[id, entry] : transfers_) {
        if (multi_ != nullptr) curl_multi_remove_handle(multi_, entry.easy);
        curl_easy_cleanup(entry.easy);
    }
    transfers_.clear();
    by_easy_.clear();
}

void CurlLoop::DrainCommands() {
    std::deque<Command> cmds;
    {
        std::scoped_lock lk(mu_);
        cmds.swap(commands_);
    }
    for (auto &c : cmds) {
        switch (c.kind) {
            case Command::Kind::kAdd: {
                CURL *easy = c.add->Setup();
                if (easy == nullptr) break;  // 放弃：此后不再 OnDone（实现方自行收尾）
                Entry entry{easy, std::move(c.add)};
                CURLMcode mc = CURLM_BAD_HANDLE;
                if (multi_ != nullptr) mc = curl_multi_add_handle(multi_, easy);
                if (mc != CURLM_OK) {
                    curl_easy_cleanup(easy);
                    entry.transfer->OnDone(CURLE_FAILED_INIT, 0);
                    break;
                }
                by_easy_[easy] = c.id;
                transfers_[c.id] = std::move(entry);
                break;
            }
            case Command::Kind::kAbort:
                // 确定性取消（I3）：直接走完成路径——remove + cleanup + OnDone，毫秒级；
                // 已自然完成（不在表）则忽略。ProgressCb 的 cancelled 返回 1 仅作兜底。
                Complete(transfers_.find(c.id), CURLE_ABORTED_BY_CALLBACK);
                break;
            case Command::Kind::kResume: {
                // 暂停/恢复式背压（I2）：在 curl 线程、回调之外 unpause；curl 将 multi 标脏并在
                // 下一次 perform 继续投递（含暂停期间缓存的块），随后重新把 socket 纳入 poll。
                const auto it = transfers_.find(c.id);
                if (it != transfers_.end()) curl_easy_pause(it->second.easy, CURLPAUSE_CONT);
                break;
            }
        }
    }
}

void CurlLoop::Complete(std::unordered_map<std::uint64_t, Entry>::iterator it, CURLcode code) {
    if (it == transfers_.end()) return;
    Entry entry = std::move(it->second);
    transfers_.erase(it);
    by_easy_.erase(entry.easy);
    long http_code = 0;
    curl_easy_getinfo(entry.easy, CURLINFO_RESPONSE_CODE, &http_code);
    curl_multi_remove_handle(multi_, entry.easy);
    curl_easy_cleanup(entry.easy);
    // 在任何 curl 调用之外回调：实现方可自由释放 slist 等资源、投递后续命令。
    entry.transfer->OnDone(code, http_code);
}

}  // namespace harness::llm
