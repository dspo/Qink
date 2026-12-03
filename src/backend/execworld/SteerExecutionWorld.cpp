#include "SteerExecutionWorld.h"

#include <algorithm>
#include <format>
#include <utility>

namespace {

// 入口 canonicalize（weakly_canonical：已存在前缀解析符号链接 + 后缀词法归一，
// 不存在的路径也合法）。失败（如 '~' 展开 HOME 缺失）→ unexpected 原样上抛。
[[nodiscard]] std::expected<std::filesystem::path, std::string> Canonical(
    const std::filesystem::path& path) {
    std::expected<std::string, std::string> canon = harness::fs::AbsolutePath(path.string());
    if (!canon) return std::unexpected(canon.error());
    return std::filesystem::path(*canon);
}

}  // namespace

SteerExecutionWorld::SteerExecutionWorld(std::filesystem::path workspace_root,
                                         std::vector<std::filesystem::path> whitelist) {
    SetWorkspaceRoot(std::move(workspace_root));
    SetWhitelist(std::move(whitelist));
}

void SteerExecutionWorld::SetWorkspaceRoot(std::filesystem::path root) {
    std::filesystem::path canon = Canonical(root).value_or(std::filesystem::path());
    // 空 canonical 结果（HOME 缺失等）回退空路径：围栏按「无 root」拒绝一切路径，
    // 绝不静默放行（fail-closed）。
    const std::scoped_lock lock(mu_);
    root_ = std::move(canon);
}

void SteerExecutionWorld::SetWhitelist(std::vector<std::filesystem::path> roots) {
    std::vector<std::filesystem::path> canon;
    canon.reserve(roots.size());
    for (const std::filesystem::path& root : roots) {
        if (auto c = Canonical(root)) canon.push_back(std::move(*c));
        // 单个白名单项 canonicalize 失败 → 丢弃该项（少放行，不多放行，fail-closed）。
    }
    const std::scoped_lock lock(mu_);
    whitelist_ = std::move(canon);
}

bool SteerExecutionWorld::IsWithin(const std::filesystem::path& canon,
                                   const std::filesystem::path& root) {
    auto c = canon.begin();
    for (auto r = root.begin(); r != root.end(); ++r, ++c) {
        if (c == canon.end() || *c != *r) return false;
    }
    return true;
}

std::expected<std::filesystem::path, std::string> SteerExecutionWorld::Confine(
    const std::string& path) const {
    // canonicalization 在锁外（fs I/O 不持锁）；配置面取快照后判定。
    std::expected<std::filesystem::path, std::string> canon = Canonical(path);
    if (!canon) return canon;
    std::filesystem::path root;
    std::vector<std::filesystem::path> whitelist;
    {
        const std::scoped_lock lock(mu_);
        root = root_;
        whitelist = whitelist_;
    }
    const bool within = IsWithin(*canon, root) ||
                        std::any_of(whitelist.begin(), whitelist.end(),
                                    [&canon](const std::filesystem::path& w) {
                                        return IsWithin(*canon, w);
                                    });
    if (root.empty() || !within) {
        return std::unexpected(std::format("access {}: outside workspace {}", path,
                                           root.empty() ? std::string("(unset)") : root.string()));
    }
    return canon;
}

std::expected<std::string, std::string> SteerExecutionWorld::ReadFile(const std::string& path,
                                                                      std::int64_t offset,
                                                                      std::int64_t limit) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.ReadFile(fenced->string(), offset, limit);
}

std::expected<std::vector<std::uint8_t>, std::string> SteerExecutionWorld::ReadBytes(
    const std::string& path, std::size_t max_bytes) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.ReadBytes(fenced->string(), max_bytes);
}

std::expected<void, std::string> SteerExecutionWorld::WriteFile(const std::string& path,
                                                                std::string_view content) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.WriteFile(fenced->string(), content);
}

std::expected<harness::fs::FileInfo, std::string> SteerExecutionWorld::FileInfoOf(
    const std::string& path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.FileInfoOf(fenced->string());
}

std::expected<std::vector<harness::fs::DirEntry>, std::string> SteerExecutionWorld::ListDir(
    const std::string& path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.ListDir(fenced->string());
}

std::expected<bool, std::string> SteerExecutionWorld::CreateDir(const std::string& path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.CreateDir(fenced->string());
}

std::expected<void, std::string> SteerExecutionWorld::Remove(const std::string& path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.Remove(fenced->string());
}

std::expected<std::string, std::string> SteerExecutionWorld::AbsolutePath(
    const std::string& path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return fenced->string();
}

std::expected<harness::process::ExecResult, std::string> SteerExecutionWorld::Exec(
    const std::string& command, const harness::process::ExecOptions& options) {
    // 围栏经既有字段注入：cwd 必须在围栏内（替换为 canonical 形态）；
    // writable_roots 有值时逐项必须在围栏内（越界拒绝，fail-closed——围栏原语按
    // root 放写权限，越界 root 等于把写权限开出 workspace）；nullopt 原样透传。
    harness::process::ExecOptions confined;
    confined.timeout = options.timeout;
    confined.abort_flag = options.abort_flag;
    if (!options.cwd.empty()) {
        std::expected<std::filesystem::path, std::string> fenced = Confine(options.cwd);
        if (!fenced) return std::unexpected(fenced.error());
        confined.cwd = fenced->string();
    }
    if (options.writable_roots.has_value()) {
        std::vector<std::string> roots;
        roots.reserve(options.writable_roots->size());
        for (const std::string& root : *options.writable_roots) {
            std::expected<std::filesystem::path, std::string> fenced = Confine(root);
            if (!fenced) return std::unexpected(fenced.error());
            roots.push_back(fenced->string());
        }
        confined.writable_roots = std::move(roots);
    }
    return local_.Exec(command, confined);
}

std::expected<std::shared_ptr<harness::process::SpawnedProcess>, std::string>
SteerExecutionWorld::Spawn(const std::string& command,
                           const harness::process::SpawnOptions& options) {
    harness::process::SpawnOptions confined;
    if (!options.cwd.empty()) {
        std::expected<std::filesystem::path, std::string> fenced = Confine(options.cwd);
        if (!fenced) return std::unexpected(fenced.error());
        confined.cwd = fenced->string();
    }
    // 句柄所有权透传调用方（shared_ptr）；台账记 weak 观察供 force 统一 kill 进程组。
    auto spawned = local_.Spawn(command, confined);
    if (spawned.has_value()) {
        const std::scoped_lock lock(spawns_mu_);
        spawns_.emplace_back(spawned.value());
    }
    return spawned;
}

std::size_t SteerExecutionWorld::TerminateSpawns() {
    std::vector<std::shared_ptr<harness::process::SpawnedProcess>> live;
    {
        const std::scoped_lock lock(spawns_mu_);
        live.reserve(spawns_.size());
        for (auto& weak : spawns_) {
            if (auto shared = weak.lock()) live.push_back(std::move(shared));
            // 过期条目（调用方 finalizer 已正常收尾）顺带剪除
        }
        spawns_.clear();  // 被杀条目不再记账；此后到达的 kill/收尾与台账无涉
    }
    // Kill 在锁外（进程组 SIGKILL 有系统调用开销；句柄自身线程安全）
    for (auto& proc : live) proc->Kill();
    return live.size();
}

std::size_t SteerExecutionWorld::LiveSpawns() const {
    const std::scoped_lock lock(spawns_mu_);
    std::size_t n = 0;
    for (const auto& weak : spawns_)
        if (!weak.expired()) ++n;
    return n;
}
