#pragma once

// SteerExecutionWorld（G3，P0b-1）：thinking harness ExecutionWorld seam 的 Steer
// workspace Provider。组合委派 harness::LocalExecutionWorld（fs/process 原语不重造，
// 错误文案由原语原样产出），路径类方法先围栏后委派。
//
// 围栏：路径先 canonicalize（harness::fs::AbsolutePath——'~' 展开 + absolute +
// weakly_canonical，与 fs 原语同一套归一），再与 workspace root / 显式白名单做
// 逐分量前缀比较（"/tmp/ws" 不放行 "/tmp/ws-evil"）。越界 → std::unexpected，
// 文案风格对齐 fs_ops.h（"<op> <path>: <detail>"）。
//
// Exec/Spawn 语义透传（阻塞 /bin/sh -c、timed_out/aborted、SpawnedProcess 句柄
// shared_ptr 所有权交调用方）；围栏经既有字段注入、不另造机制：
//   - cwd 非空 → 必须在围栏内（委派前替换为 canonical 形态）；
//   - ExecOptions::writable_roots 有值 → 逐项必须在围栏内（越界拒绝 fail-closed：
//     seatbelt/landlock 会按 root 放写权限，越界 root 等于把写围栏开出 workspace）；
//     nullopt（Full Access）原样透传——写围栏策略归调用方（方案 §4）。
//
// 线程安全：同一实例被多 Worker + exec 线程并发调用。root/白名单配置面由 mutex
// 保护，调用方取快照后做围栏判定，canonicalization（fs I/O）在锁外。委派对象
// LocalExecutionWorld 无状态纯转发，天然可并发共享。
//
// 不做 seam Install（P0b-2 ThinkingLink 的事）；Provider 独立可测。

#include "harness/exec_world.h"
#include "harness/exec_world_local.h"

#include <chrono>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

class SteerExecutionWorld final : public harness::ExecutionWorld {
public:
    // root 与白名单根在入口处 canonicalize（weakly_canonical：不存在后缀也合法）。
    // root 不可为空路径——空 root 会放行一切。
    SteerExecutionWorld(std::filesystem::path workspace_root,
                        std::vector<std::filesystem::path> whitelist = {});

    // 配置面（mutex 保护）：后续 ThinkingLink（P0b-2）可按会话重定向 workspace。
    // 传入路径在入口 canonicalize 后整体替换。
    void SetWorkspaceRoot(std::filesystem::path root);
    void SetWhitelist(std::vector<std::filesystem::path> roots);

    // 围栏判定：canonicalize 后落在 root 或任一白名单根内 → canonical 路径；
    // 越界 → unexpected（"access <path>: outside workspace <root>"）。
    [[nodiscard]] std::expected<std::filesystem::path, std::string> Confine(
        const std::string& path) const;

    // ---- Spawn 台账（P0b-2，方案 §4/§5）----
    // 每次 Spawn 成功记 weak_ptr（句柄所有权仍归调用方）；TerminateSpawns 对仍活的
    // 子进程整组 Kill（SpawnedProcess::Kill 幂等，Kill/reap 串行化兜住 pid 复用），
    // 已过期条目顺带剪除。sheet 终止 forceHook 由 ThinkingLink 调用。
    // 返回本次实际 kill 的进程数（测试观测面）。
    std::size_t TerminateSpawns();
    [[nodiscard]] std::size_t LiveSpawns() const;

    // ---- harness::ExecutionWorld 全接口（先围栏后委派）----

    [[nodiscard]] std::expected<std::string, std::string> ReadFile(
        const std::string& path, std::int64_t offset = 0, std::int64_t limit = 0) override;

    [[nodiscard]] std::expected<std::vector<std::uint8_t>, std::string> ReadBytes(
        const std::string& path, std::size_t max_bytes = harness::fs::kDefaultMaxReadBytes) override;

    [[nodiscard]] std::expected<void, std::string> WriteFile(const std::string& path,
                                                             std::string_view content) override;

    [[nodiscard]] std::expected<harness::fs::FileInfo, std::string> FileInfoOf(
        const std::string& path) override;

    [[nodiscard]] std::expected<std::vector<harness::fs::DirEntry>, std::string> ListDir(
        const std::string& path) override;

    [[nodiscard]] std::expected<bool, std::string> CreateDir(const std::string& path) override;

    [[nodiscard]] std::expected<void, std::string> Remove(const std::string& path) override;

    // 绝对路径化即围栏判定本身：canonical 后必须落围栏内，返回 canonical 路径。
    [[nodiscard]] std::expected<std::string, std::string> AbsolutePath(
        const std::string& path) override;

    [[nodiscard]] std::expected<harness::process::ExecResult, std::string> Exec(
        const std::string& command,
        const harness::process::ExecOptions& options = {}) override;

    [[nodiscard]] std::expected<std::shared_ptr<harness::process::SpawnedProcess>, std::string>
    Spawn(const std::string& command,
          const harness::process::SpawnOptions& options = {}) override;

private:
    // 逐分量前缀比较：canon 与 root 均为 canonical 形态；canon == root 或 root 是
    // canon 的完整前缀（按 path 分量，非字符串前缀）→ true。
    static bool IsWithin(const std::filesystem::path& canon, const std::filesystem::path& root);

    mutable std::mutex mu_;
    std::filesystem::path root_;                     // canonical（mu_ 保护）
    std::vector<std::filesystem::path> whitelist_;   // canonical（mu_ 保护）
    // Spawn 台账（spawns_mu_ 保护）：weak 观察不延长句柄寿命；调用方（JS finalizer）
    // 正常收尾后条目自然过期，force 时只剩仍活的。
    mutable std::mutex spawns_mu_;
    std::vector<std::weak_ptr<harness::process::SpawnedProcess>> spawns_;
    harness::LocalExecutionWorld local_;             // 无状态纯转发，可并发共享
};
