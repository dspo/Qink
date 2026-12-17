// 进程级单 curl multi 线程运行器（architecture.md §15.7「ADR：传输核单线程化」）。
// 通用传输核，不依赖 LlmStream；engine:llm 经 Transfer 接口接入。
#pragma once

#include <curl/curl.h>

#include <atomic>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <stop_token>
#include <thread>
#include <unordered_map>

namespace harness::llm {

// 不变量 I1：进程内唯一 CURLM 与唯一 curl 线程（首次 Instance() 懒启动，常驻）；所有
// curl_multi_* / curl_easy_* 只在该线程执行。其他线程只能 Submit / Abort / Resume——
// 命令进互斥队列后 curl_multi_wakeup 即时唤醒 poll。连接缓存随 multi 常驻 → 跨请求复用
// TCP+TLS 连接（旧实现每请求独立 multi、结束即 cleanup，无复用）。
//
// Transfer 的回调均在 curl 线程执行：
//   - Setup：构造 easy（全部 setopt 在此）；返回 nullptr 表示放弃，此后不会再有 OnDone。
//     返回的 easy 由 CurlLoop 独占拥有并负责 cleanup。
//   - OnDone：恰好一次——自然 DONE / Abort 命令 / add_handle 失败 / Setup 后的任何失败。
// 进程退出时按 static 析构顺序销毁：join curl 线程、清理残留 easy、不再回调 OnDone（宿主 Worker
// 可能已析构）。析构后 Submit/Abort/Resume 一律 no-op（经三态路由，绝不触碰已析构对象、也不重建）——
// 任何晚于 CurlLoop 析构才触发 finalizer 的 static 持有者都安全。
class CurlLoop {
public:
    struct Transfer {
        virtual ~Transfer() = default;
        [[nodiscard]] virtual CURL *Setup() = 0;
        // code 为 easy 结果码（Abort 命令完成时 CURLE_ABORTED_BY_CALLBACK）；http_code 为
        // 响应码（0 = 尚无响应）。
        virtual void OnDone(CURLcode code, long http_code) = 0;
    };

    // 任意线程。返回单调递增、进程内永不复用的 transfer id（Abort/Resume 的 key——
    // 不用 CURL* 做 key：easy cleanup 后地址可被新 handle 复用，迟到的 Abort 会误杀新传输）。
    // 首次调用懒构造单例；单例已析构（进程退出阶段）则丢弃传输并返回 0。
    [[nodiscard]] static std::uint64_t Submit(std::shared_ptr<Transfer> t);
    static void Abort(
        std::uint64_t
            id);  // 任意线程；在飞则毫秒级完成（OnDone(ABORTED_BY_CALLBACK)）；已完成/已析构忽略
    static void Resume(
        std::uint64_t id);  // 任意线程；在飞则 curl_easy_pause(CONT)；已完成/已析构忽略

    CurlLoop(const CurlLoop &) = delete;
    CurlLoop &operator=(const CurlLoop &) = delete;

private:
    CurlLoop();
    ~CurlLoop();
    [[nodiscard]] static CurlLoop *Alive();  // 存活实例指针；未构造则构造；已析构返回 nullptr

    struct Command {
        enum class Kind { kAdd, kAbort, kResume } kind;
        std::shared_ptr<Transfer> add;  // kAdd
        std::uint64_t id = 0;           // kAbort / kResume
    };
    struct Entry {
        CURL *easy = nullptr;  // 本线程拥有；Complete 时 remove + cleanup
        std::shared_ptr<Transfer> transfer;
    };

    [[nodiscard]] std::uint64_t SubmitImpl(std::shared_ptr<Transfer> t);
    void AbortImpl(std::uint64_t id);
    void ResumeImpl(std::uint64_t id);
    void Run(std::stop_token stop);
    void DrainCommands();  // curl 线程
    void Complete(std::unordered_map<std::uint64_t, Entry>::iterator it,
                  CURLcode code);  // curl 线程
    void Enqueue(Command cmd);     // 任意线程：入队 + curl_multi_wakeup

    std::mutex mu_;  // 保护 commands_ / next_id_
    std::deque<Command> commands_;
    std::uint64_t next_id_ = 1;

    CURLM *multi_ = nullptr;  // 仅 curl 线程
    std::jthread thread_;
    std::unordered_map<std::uint64_t, Entry> transfers_;  // 仅 curl 线程：在飞传输
    std::unordered_map<CURL *, std::uint64_t> by_easy_;   // 仅 curl 线程：DONE 消息反查 id
};

}  // namespace harness::llm
