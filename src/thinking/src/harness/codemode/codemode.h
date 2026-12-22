// codemode 沙箱执行器核心（M4-a 沙箱 + M4-b 工具桥接）。接口与契约见本头文件；
// 实现移植自自有仓库  -tools-pipe（bridge.rs / lib.rs / source.rs / types.rs /
// store.rs / sandbox.rs / prelude.js），直接移植不受 clean-room 约束（AGENTS.md 技术红线
// 例外条款）。
//
// Codemode = 模型写一段 JS（async function body），在**每次执行全新**的 QuickJS
// runtime + context 中运行；脚本唯一能离开 VM 的能力 tools.<name>(args) 经 ToolBridge
// 跨线程调用宿主派发面（engine:codemode.execute 的 toolCallback，M4-b）——嵌套调用的
// hooks/锁/校验全部在宿主层生效；只有 text()/console/image 产出与 return 值回到宿主
// —— 嵌套工具结果永不进入模型上下文。
//
// 纯机制层：无 JS 绑定、无 Worker 依赖（主循环唤醒经 on_call_enqueued 注入），VM 侧
// 阻塞语义（须在专用后台线程上调用 RunVm，纯计算的脚本绝不能跑在宿主事件循环线程上）。
// 错误一律 std::expected / ExecResult（失败是结果不是异常， 语义：execute 永不
// Err，partial output 保留）。
#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <expected>
#include <functional>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

namespace harness::codemode {

// ---- 预算与护栏 ----
inline constexpr std::size_t kDefaultMaxOutputTokens = 10000;  // @options 缺省软预算
// 缺省硬截止（ms）：@options / execute options 都未给 timeout_ms 时的兜底 deadline——
// 脚本等待嵌套工具期间（在途调用永不落定）没有 hang 检测，宿主取消面之外还须有界；
// 10 分钟对编排脚本足够宽松，显式预算可放宽到 24h。缺省截止不算「显式预算」：
// burst SLA 熔断（kInterruptSlaMs）对缺省截止照常生效，与无 deadline 时一致。
inline constexpr uint64_t kDefaultTimeoutMs = 10ULL * 60 * 1000;
inline constexpr std::size_t kCharsPerToken = 4;  // token 估算：chars/4
inline constexpr std::size_t kMaxOutputChars = std::size_t{16} * 1024 * 1024;  // 硬上限：输出字符
inline constexpr std::size_t kMaxOutputItems = 100000;                         // 硬上限：输出项数
inline constexpr std::size_t kMaxStoreValueChars = std::size_t{256} * 1024;    // store 单值 256 Ki
inline constexpr std::size_t kMaxStoreTotalChars = std::size_t{1024} * 1024;   // store 总量 1 Mi
inline constexpr std::size_t kMemoryLimitBytes = std::size_t{256} * 1024 * 1024;  // VM 堆上限
inline constexpr std::size_t kStackLimitBytes = std::size_t{1024} * 1024;         // VM 栈上限
// 单次连续 VM 活动（drain 相位）上限：无 @options deadline 时的兜底熔断——
// while(true){} 与 while(true) await null 都必须死（与 Worker::interrupt_sla_ms
// 同 posture）。设了 deadline 时熔断只看 deadline（显式预算即契约）。
inline constexpr int kInterruptSlaMs = 200;
// per-script 在途工具调用上限（port types.rs MAX_IN_FLIGHT_CALLS）：溢出调用即刻拒绝
// 不排队——fan-out 脚本应 await 一批再发下一批。
inline constexpr std::size_t kMaxInFlightCalls = 32;
// 结果携带的调用记录条数上限（port types.rs MAX_RECORDED_CALLS）：total_calls 恒为
// 真实总数，calls 只保留发射序前 100 条。
inline constexpr std::size_t kMaxRecordedCalls = 100;
// 进程级并发执行上限与排队超时（port lib.rs MAX_CONCURRENT_EXECUTIONS /
// EXECUTION_QUEUE_TIMEOUT）：一次执行占一个全新 VM 的内存预算，槽位上限约束堆叠；
// 排队超 60s 以 Sandbox 收尾（宿主资源失败，非脚本错误）。
inline constexpr std::size_t kMaxConcurrentExecutions = 2;
inline constexpr std::chrono::seconds kExecutionQueueTimeout{60};

// ---- @options 源指令（port source.rs）----
// 首行 `// @options: {"max_output_tokens":N,"timeout_ms":N}`；仅检查第一行，
// 其余行永远是普通代码。解析产出的 code 将该行置空（保留前导 \n），栈行号
// 与模型所写源码对齐。缺省 ~10000 tokens / 无 deadline（execute 入口再套 kDefaultTimeoutMs）。
struct SourceOptions {
    std::size_t max_output_tokens = kDefaultMaxOutputTokens;
    std::optional<uint64_t> timeout_ms;  // 整个执行的硬截止（ms）；nullopt = 无
    // timeout_ms 来自 @options / options 参数（显式预算即契约：熔断只看 deadline）；
    // 缺省截止为 false——burst SLA 照常兜底。
    bool timeout_explicit = false;
};
struct ParsedSource {
    std::string code;  // options 行已置空；行号与源码一致
    SourceOptions options;
};

// 源级拒绝（脚本根本不跑）：空输入 / options-only / 非法 options。
[[nodiscard]] std::expected<ParsedSource, std::string> ParseSource(std::string_view input);

// ---- 结果面（port types.rs）----
enum class ErrorKind { Script, Timeout, Aborted, Sandbox };
[[nodiscard]] const char *ErrorKindName(ErrorKind kind);  // "Script"/"Timeout"/"Aborted"/"Sandbox"

// 为什么失败。Script=脚本自身（语法/抛错/输出超限）；Timeout=@options deadline；
// Aborted=宿主取消；Sandbox=VM/护栏层（hang、熔断、槽位排队超时、VM 内部破损），
// 永不因脚本逻辑。
struct ExecError {
    ErrorKind kind = ErrorKind::Script;
    std::string message;
    std::string stack;  // 空 = 无
};

// 输出流的 text 变体（text() / console.*）。
struct TextItem {
    std::string text;
};
// 输出流的 image 变体（image() 校验通过的 base64 数据；不进渲染文本，独立携带）。
struct ImageItem {
    std::string data;  // base64（已剥空白换行）
    std::string mime;  // 签名探测：image/png|jpeg|gif|webp
};
// 输出流的一项。M4-a 仅 Text；image 变体随 M4-b 落地（port types.rs OutputItem）。
struct OutputItem {
    std::variant<TextItem, ImageItem> body;
    bool console = false;  // 仅 TextItem 有意义：console 项渲染进尾部 <console_output> 块
};

// 一次嵌套工具调用的状态（port types.rs CallStatus/CallRecord）。
enum class CallStatus { Ok, Error, Cancelled };
[[nodiscard]] const char *CallStatusName(CallStatus status);  // "ok"/"error"/"cancelled"
// 按发射序记录（与完成序无关）；终态未落定的调用按构造保持 Cancelled。
struct CallRecord {
    std::string name;
    CallStatus status = CallStatus::Cancelled;
    double duration_ms = 0.0;
    std::optional<std::string> error;  // status=Error 时的失败文本
};

// store 变更（成功执行才有；失败执行零写入）。值保持序列化 JSON 文本端到端。
struct StoreWrites {
    std::vector<std::pair<std::string, std::string>> set;  // (key, json) 按写入序
    std::vector<std::string> del;                          // store(key, undefined) 删除的键
};

// 一次执行的完整结果（失败也是结果：error 置位，失败前的 partial output 保留）。
struct ExecResult {
    std::vector<OutputItem> output;  // 发射序全量项
    std::string text;                // 渲染文本（body + console 块），软截断后
    std::string full_output;         // 非空 = text 被软截断前的全文
    bool truncated = false;
    std::optional<std::string> value;  // return 值的 JSON 文本；nullopt = 无返回/失败
    std::optional<ExecError> error;    // nullopt = 成功
    StoreWrites store_writes;
    // 嵌套工具调用记录：calls 截到发射序前 kMaxRecordedCalls 条，total_calls 恒为真实
    // 总数（宿主派发面填入；无桥接执行两者恒空/零）。
    std::vector<CallRecord> calls;
    std::size_t total_calls = 0;
    double wall_time_ms = 0.0;  // RunVm 墙钟（不含排队/解析；槽位排队不计入）
};

// 输出项 → 到达模型的文本：body 项 '\n' 连接（image 项不贡献文本），console 项聚成
// 尾部 <console_output> 块；超过 max_output_tokens（估算 chars/4）时保留头尾、
// 中间置 omission marker，全文经 truncated/full_output 带出。
[[nodiscard]] std::string RenderOutput(std::span<const OutputItem> items,
                                       std::size_t max_output_tokens, bool *truncated = nullptr,
                                       std::string *full_output = nullptr);

// prelude store 写入 payload 解码：`[["k","json"]]`（set）/ `[["k"]]`（delete）。
// 形状非法 = VM 内 JSON.stringify 被篡改 → 错误（宿主不可信任此类流量）。
[[nodiscard]] std::expected<StoreWrites, std::string> ParseWrites(std::string_view payload);

// ---- 工具桥接（M4-b，port bridge.rs 的消息通道半边）----
// 一次沙箱 → 宿主的工具调用（prelude hostCall 发出；call_id 配对回结果）。
struct ToolCallItem {
    uint64_t call_id = 0;
    std::string name;
    std::string args_json;
};

// 一次宿主 → 沙箱的工具结果（ok=true: payload 为结果 JSON；ok=false: payload 为错误
// 文本，沙箱侧 reject(new Error(payload))）。
struct ToolResultItem {
    uint64_t call_id = 0;
    bool ok = false;
    std::string payload;
};

// 沙箱线程 ↔ 宿主主循环的双队列（mutex + cv）。CallQueue：沙箱线程 PushCall（推送后
// 经 on_call_enqueued 注入的钩子唤醒主循环排空）；ResultQueue：主循环 PushResult（cv
// 唤醒），沙箱泵循环 DrainResults 消费、无结果时 WaitResult 阻塞等待（步进超时仅供
// 查中断，非 busy-spin）。生命周期：shared_ptr 由宿主作业持有；RunVm 只借 raw 指针
// （VM 线程存续期 ⊂ 作业存续期）。两队列双向独立，结果乱序到达由 call_id 配对。
class ToolBridge {
public:
    // call 入队后的主循环唤醒钩子（宿主注入 Worker::post 包装；须在 VM 线程启动前
    // 设置，此后只读；锁外调用——回调里可能再经宿主路径入队/落定）。
    std::function<void()> on_call_enqueued;

    void PushCall(ToolCallItem call) {
        {
            std::scoped_lock lk(mu_);
            calls_.push_back(std::move(call));
        }
        if (on_call_enqueued) on_call_enqueued();
    }
    [[nodiscard]] std::optional<ToolCallItem> PopCall() {
        std::scoped_lock lk(mu_);
        if (calls_.empty()) return std::nullopt;
        ToolCallItem c = std::move(calls_.front());
        calls_.pop_front();
        return c;
    }
    void PushResult(ToolResultItem r) {
        {
            std::scoped_lock lk(mu_);
            results_.push_back(std::move(r));
        }
        cv_.notify_all();
    }
    // 取走全部已到达结果（非阻塞；泵循环每轮 poll）。
    [[nodiscard]] std::vector<ToolResultItem> DrainResults() {
        std::scoped_lock lk(mu_);
        std::vector<ToolResultItem> out(std::make_move_iterator(results_.begin()),
                                        std::make_move_iterator(results_.end()));
        results_.clear();
        return out;
    }
    // 阻塞等待至少一个结果，最多 step；谓词驱动无丢唤，超时仅用于步进中断检查。
    bool WaitResult(std::chrono::milliseconds step) {
        std::unique_lock<std::mutex> lk(mu_);
        cv_.wait_for(lk, step, [&] { return !results_.empty(); });
        return !results_.empty();
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    std::deque<ToolCallItem> calls_;
    std::deque<ToolResultItem> results_;
};

// ---- VM 执行（port sandbox.rs）----
struct VmParams {
    std::string code;       // ParseSource 产出的 code（options 行已置空）
    SourceOptions options;  // max_output_tokens / timeout_ms
};

// 在**调用线程**上运行一个 VM 到完成：全新 JSRuntime + JSContext（raw + 白名单
// intrinsic，无任何 engine:* 能力 / fetch / fs / process / timers / require /
// modules），256 MiB 堆上限 + 1 MiB 栈上限 + 中断处理器（abort 标志 / deadline /
// burst SLA 熔断）；job 队列排空且脚本未落定且无在途工具调用（结果已排空）→ Hang
// 错误。bridge 非空时进入工具桥接模式（prelude hostCall 经其推调用、泵循环经其等
// 结果）；空 = M4-a stub 语义（tools 即刻 reject）。执行须先取得进程级槽位（≤
// kMaxConcurrentExecutions 并发，排队超 kExecutionQueueTimeout → Sandbox）。
// 阻塞语义：专用后台线程调用；abort 标志可空（宿主取消面）。
// 永不抛出、永不 Err：一切失败收敛为 ExecResult.error。
[[nodiscard]] ExecResult RunVm(const VmParams &params, std::atomic<bool> *abort = nullptr,
                               ToolBridge *bridge = nullptr);

}  // namespace harness::codemode
