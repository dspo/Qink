// 默认 ExecutionWorld Provider（M17）：逐个委派既有 fs:: / process:: 机制原语。
// 纯转发、无状态：行为与 M17 之前绑定直连 fs:: / process:: 时逐位一致。
#pragma once

#include <cstddef>
#include <cstdint>
#include <expected>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "harness/exec_world.h"

namespace harness {

class LocalExecutionWorld final : public ExecutionWorld {
public:
    LocalExecutionWorld() = default;

    [[nodiscard]] std::expected<std::string, std::string> ReadFile(const std::string &path,
                                                                   std::int64_t offset = 0,
                                                                   std::int64_t limit = 0) override;

    [[nodiscard]] std::expected<std::vector<std::uint8_t>, std::string> ReadBytes(
        const std::string &path, std::size_t max_bytes = fs::kDefaultMaxReadBytes) override;

    [[nodiscard]] std::expected<void, std::string> WriteFile(const std::string &path,
                                                             std::string_view content) override;

    [[nodiscard]] std::expected<fs::FileInfo, std::string> FileInfoOf(
        const std::string &path) override;

    [[nodiscard]] std::expected<std::vector<fs::DirEntry>, std::string> ListDir(
        const std::string &path) override;

    [[nodiscard]] std::expected<bool, std::string> CreateDir(const std::string &path) override;

    [[nodiscard]] std::expected<void, std::string> Remove(const std::string &path) override;

    [[nodiscard]] std::expected<std::string, std::string> AbsolutePath(
        const std::string &path) override;

    [[nodiscard]] std::expected<process::ExecResult, std::string> Exec(
        const std::string &command, const process::ExecOptions &options = {}) override;

    [[nodiscard]] std::expected<std::shared_ptr<process::SpawnedProcess>, std::string> Spawn(
        const std::string &command, const process::SpawnOptions &options = {}) override;
};

// 默认 provider 的 boot 安装点：仅当 ExecutionWorld seam 尚无 active provider 时安装
// LocalExecutionWorld（幂等；绝不覆盖宿主已装配的 provider）。Engine 构造（进程 boot）
// 与直接使用 Worker 的宿主都应在创建会话前调用。
void EnsureLocalExecutionWorld();

}  // namespace harness