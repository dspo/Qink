// 默认 ExecutionWorld Provider 实现：纯转发到既有机制原语，不引入任何新语义。
// 每个方法只做一次委派（错误文案由 fs_ops.cpp / process.cpp / spawn.cpp 原样产出）。
#include "harness/exec_world_local.h"

namespace harness {

std::expected<std::string, std::string> LocalExecutionWorld::ReadFile(const std::string& path,
                                                                     std::int64_t offset,
                                                                     std::int64_t limit) {
    return fs::ReadFile(path, offset, limit);
}

std::expected<std::vector<std::uint8_t>, std::string> LocalExecutionWorld::ReadBytes(
    const std::string& path, std::size_t max_bytes) {
    return fs::ReadBytes(path, max_bytes);
}

std::expected<void, std::string> LocalExecutionWorld::WriteFile(const std::string& path,
                                                               std::string_view content) {
    return fs::WriteFile(path, content);
}

std::expected<fs::FileInfo, std::string> LocalExecutionWorld::FileInfoOf(
    const std::string& path) {
    return fs::FileInfoOf(path);
}

std::expected<std::vector<fs::DirEntry>, std::string> LocalExecutionWorld::ListDir(
    const std::string& path) {
    return fs::ListDir(path);
}

std::expected<bool, std::string> LocalExecutionWorld::CreateDir(const std::string& path) {
    return fs::CreateDir(path);
}

std::expected<void, std::string> LocalExecutionWorld::Remove(const std::string& path) {
    return fs::Remove(path);
}

std::expected<std::string, std::string> LocalExecutionWorld::AbsolutePath(
    const std::string& path) {
    return fs::AbsolutePath(path);
}

std::expected<process::ExecResult, std::string> LocalExecutionWorld::Exec(
    const std::string& command, const process::ExecOptions& options) {
    return process::Exec(command, options);
}

std::expected<std::shared_ptr<process::SpawnedProcess>, std::string> LocalExecutionWorld::Spawn(
    const std::string& command, const process::SpawnOptions& options) {
    return process::SpawnedProcess::Spawn(command, options);
}

void EnsureLocalExecutionWorld() {
    // 共享默认实例：InstallIfAbsent 只在首次调用生效，后续 boot 不分配新对象。
    static const std::shared_ptr<ExecutionWorld> kLocal =
        std::make_shared<LocalExecutionWorld>();
    kExecutionWorld.InstallIfAbsent(kLocal);
}

}  // namespace harness