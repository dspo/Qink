// ExecutionWorld（M17）：fs + process（含 Sandbox 写围栏）执行世界的 Service Definition。
//
// Consumer（engine:fs / engine:process 绑定，以及未来工具）只依赖本抽象接口；Provider
// 可整体替换——默认 LocalExecutionWorld 直接委派既有 fs:: / process:: 机制原语
//（行为与 M17 前逐位一致），未来远程 Provider（Steer 集成）可把读写/枚举/执行统一切到
// 远端，而无需改动任何绑定或工具代码。
//
// 方法签名与既有机制原语一一对应（std::expected 错误面）；所有方法须线程安全：
// 同一个 provider 实例会被多个 Worker 与后台 exec 线程并发调用。Confinement 不单独
// 暴露方法，Sandbox 写围栏属于 Exec 的 ExecOptions::writable_roots（与现行为一致）。
#pragma once

#include <cstddef>
#include <cstdint>
#include <expected>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "harness/granted_file.h"
#include "harness/granted_store.h"
#include "harness/io/fs_ops.h"
#include "harness/process/process.h"
#include "harness/process/spawn.h"
#include "harness/seam.h"

namespace harness {

class ExecutionWorld {
public:
    ExecutionWorld() = default;
    virtual ~ExecutionWorld() = default;
    ExecutionWorld(const ExecutionWorld &) = delete;
    ExecutionWorld &operator=(const ExecutionWorld &) = delete;
    ExecutionWorld(ExecutionWorld &&) = delete;
    ExecutionWorld &operator=(ExecutionWorld &&) = delete;

    // ---- fs（语义/错误文案见 fs_ops.h）----
    [[nodiscard]] virtual std::expected<std::string, std::string> ReadFile(
        const std::string &path, std::int64_t offset = 0, std::int64_t limit = 0) = 0;

    [[nodiscard]] virtual std::expected<std::vector<std::uint8_t>, std::string> ReadBytes(
        const std::string &path, std::size_t max_bytes = fs::kDefaultMaxReadBytes) = 0;

    [[nodiscard]] virtual std::expected<void, std::string> WriteFile(const std::string &path,
                                                                     std::string_view content) = 0;

    [[nodiscard]] virtual std::expected<fs::FileInfo, std::string> FileInfoOf(
        const std::string &path) = 0;

    [[nodiscard]] virtual std::expected<std::vector<fs::DirEntry>, std::string> ListDir(
        const std::string &path) = 0;

    [[nodiscard]] virtual std::expected<bool, std::string> CreateDir(const std::string &path) = 0;

    [[nodiscard]] virtual std::expected<void, std::string> Remove(const std::string &path) = 0;

    [[nodiscard]] virtual std::expected<std::string, std::string> AbsolutePath(
        const std::string &path) = 0;

    // ---- 会话级宿主授予文件（独立能力面 engine:granted，不并入 engine:fs 围栏）----
    // 授予为会话级、线程键：调用线程 = 会话 worker 线程（与 P0c 线程路由键相同）。
    // SetGrantedFiles 整体替换该线程清单；空表 = 清除。入口归一（两个 world 共用
    // NormalizeGrantedFiles）：canonicalize（fs::AbsolutePath）、canonicalize 失败
    // 项丢弃、现存目录路径丢弃、同路径矛盾时 ro 胜出。
    // ReadGrantedFile：canonical 后须在授予表（ro/rw 均可）→ 读文本（fs::ReadFile
    // 全量）；未授予 fail-closed（不能读未授予路径）。
    // WriteGrantedFile：须在授予表且为 rw；ro → 拒绝；rw → 自动建父目录 + 原子写
    // 0600（jsonl::WriteAtomic）；未授予 → 拒绝。
    // 工具进程隔离：Exec/Spawn 不消费本清单（writable_roots 不因 granted 放行）。
    // granted 不并入 Confine/ConfineRead/WriteFile：模型工具经 engine:fs 读 granted
    // 路径必须被拒（SteerExecutionWorld 下表现为 outside workspace）。
    virtual void SetGrantedFiles(std::vector<GrantedFile> files) = 0;

    [[nodiscard]] virtual std::expected<std::string, std::string> ReadGrantedFile(
        const std::string &path) = 0;

    [[nodiscard]] virtual std::expected<void, std::string> WriteGrantedFile(
        const std::string &path, std::string_view content) = 0;

    // ---- 会话级宿主授予凭证库（独立能力面 engine:granted 的 readStore/writeStore）----
    // 授予为会话级、线程键（与文件授予同拍下发/清除）；key = 集成 id（如
    // "opencode-go"/"opencode"），value = 行 value 列的 JSON 文本（形状翻译归业务
    // auth_store）。SQLite 行模型与读写语义见 granted_store.h / io/granted_store.h。
    // ReadGrantedStore：须在授予表（ro/rw 均可）→ 读 key 当前选中行 value（无行
    // 空串）；未授予 fail-closed。WriteGrantedStore：须授予且 rw；ro → 拒绝；
    // rw → 行级 upsert（新行 active=1 其余去活）。工具进程隔离与文件授予同口径。
    virtual void SetGrantedStores(std::vector<GrantedStore> stores) = 0;

    [[nodiscard]] virtual std::expected<std::string, std::string> ReadGrantedStore(
        const std::string &name, const std::string &key) = 0;

    [[nodiscard]] virtual std::expected<void, std::string> WriteGrantedStore(
        const std::string &name, const std::string &key, std::string_view value) = 0;

    // ---- process（语义/错误文案见 process.h / spawn.h）----
    // 阻塞执行 /bin/sh -c；返回结果含 timed_out / aborted 语义。
    [[nodiscard]] virtual std::expected<process::ExecResult, std::string> Exec(
        const std::string &command, const process::ExecOptions &options = {}) = 0;

    // 长活子进程（stdin/stdout 管道 + 独立进程组）；句柄所有权交由调用方 shared_ptr。
    [[nodiscard]] virtual std::expected<std::shared_ptr<process::SpawnedProcess>, std::string>
    Spawn(const std::string &command, const process::SpawnOptions &options = {}) = 0;
};

// Seam 句柄：ExecutionWorld 的进程级身份 + 诊断名（见 seam.h 的三元组说明）。
inline constexpr seam::Seam<ExecutionWorld> kExecutionWorld{"execution-world"};

}  // namespace harness