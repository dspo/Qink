#include "SteerExecutionWorld.h"

#include <algorithm>
#include <format>
#include <utility>

#include "harness/io/granted_store.h"

namespace {

// 入口 canonicalize（weakly_canonical：已存在前缀解析符号链接 + 后缀词法归一，
// 不存在的路径也合法）。失败（如 '~' 展开 HOME 缺失）→ unexpected 原样上抛。
[[nodiscard]] std::expected<std::filesystem::path, std::string> Canonical(
    const std::filesystem::path &path) {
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
    for (const std::filesystem::path &root : roots) {
        if (auto c = Canonical(root)) canon.push_back(std::move(*c));
        // 单个白名单项 canonicalize 失败 → 丢弃该项（少放行，不多放行，fail-closed）。
    }
    const std::scoped_lock lock(mu_);
    whitelist_ = std::move(canon);
}

void SteerExecutionWorld::SetWriteProtectedRoots(std::vector<std::filesystem::path> roots) {
    std::vector<std::filesystem::path> canon;
    canon.reserve(roots.size());
    for (const std::filesystem::path &root : roots) {
        if (auto c = Canonical(root)) canon.push_back(std::move(*c));
        // 单项 canonicalize 失败 → 丢弃（少放行；与 SetWhitelist 同 fail-closed 口径）。
    }
    const std::scoped_lock lock(mu_);
    write_protected_ = std::move(canon);
}

void SteerExecutionWorld::SetFenceEnabled(bool enabled) {
    const std::scoped_lock lock(mu_);
    fence_enabled_ = enabled;
}

bool SteerExecutionWorld::FenceEnabled() const {
    const std::scoped_lock lock(mu_);
    return fence_enabled_;
}

void SteerExecutionWorld::BindThreadRoot(std::thread::id thread, std::filesystem::path root) {
    std::filesystem::path canon = Canonical(root).value_or(std::filesystem::path());
    const std::scoped_lock lock(bind_mu_);
    thread_roots_[thread] = std::move(canon);
}

void SteerExecutionWorld::UnbindThreadRoot(std::thread::id thread) {
    {
        const std::scoped_lock lock(bind_mu_);
        thread_roots_.erase(thread);
    }
    const std::scoped_lock lock(mu_);
    granted_.erase(thread);  // 线程收尾语义：会话级授予随之失效
}

void SteerExecutionWorld::UnbindAllThreadRoots() {
    {
        const std::scoped_lock lock(bind_mu_);
        thread_roots_.clear();
    }
    const std::scoped_lock lock(mu_);
    granted_.clear();
}

std::size_t SteerExecutionWorld::BoundThreadCount() const {
    const std::scoped_lock lock(bind_mu_);
    return thread_roots_.size();
}

std::filesystem::path SteerExecutionWorld::RootForCallingThread() const {
    {
        const std::scoped_lock lock(bind_mu_);
        if (const auto it = thread_roots_.find(std::this_thread::get_id());
            it != thread_roots_.end() && !it->second.empty())
            return it->second;
    }
    const std::scoped_lock lock(mu_);
    return root_;
}

std::filesystem::path SteerExecutionWorld::RootForExecCwd(
    const std::filesystem::path &canon_cwd) const {
    // exec 临时线程无绑定；cwd 锚定（路由策略 2）：canonical cwd 落在哪个绑定 root
    // 内即用该 root。绑定遍历在 bind_mu_ 内做纯内存前缀比较，不触 fs。
    {
        const std::scoped_lock lock(bind_mu_);
        for (const auto &[tid, root] : thread_roots_)
            if (!root.empty() && IsWithin(canon_cwd, root)) return root;
    }
    return RootForCallingThread();
}

bool SteerExecutionWorld::IsWithin(const std::filesystem::path &canon,
                                   const std::filesystem::path &root) {
    auto c = canon.begin();
    for (auto r = root.begin(); r != root.end(); ++r, ++c) {
        if (c == canon.end() || *c != *r) return false;
    }
    return true;
}

std::expected<std::filesystem::path, std::string> SteerExecutionWorld::Confine(
    const std::string &path) const {
    // canonicalization 在锁外（fs I/O 不持锁）；配置面取快照后判定。围栏 root 按调用
    // 线程路由（P0c 多会话策略：worker loop 线程绑定表优先，退 default root_）。
    std::expected<std::filesystem::path, std::string> canon = Canonical(path);
    if (!canon) return canon;
    std::vector<std::filesystem::path> whitelist;
    std::vector<std::filesystem::path> write_protected;
    bool fence_enabled = true;
    {
        const std::scoped_lock lock(mu_);
        whitelist = whitelist_;
        write_protected = write_protected_;
        fence_enabled = fence_enabled_;
    }
    // 写保护根（Pi 配置目录）对写族恒拒（无论 sandbox/full：Pi 配置永不写）。
    for (const std::filesystem::path &wp : write_protected) {
        if (IsWithin(*canon, wp))
            return std::unexpected(std::format(
                "access {}: write-protected root stays write-protected ({})", path, wp.string()));
    }
    if (!fence_enabled) {
        // 访问模式 full：workspace 围栏关（读/写不再 confinement——OS 权限仍为界）。
        return canon;
    }
    const std::filesystem::path root = RootForCallingThread();
    const bool within =
        IsWithin(*canon, root) ||
        std::any_of(whitelist.begin(), whitelist.end(),
                    [&canon](const std::filesystem::path &w) { return IsWithin(*canon, w); });
    if (root.empty() || !within) {
        return std::unexpected(std::format("access {}: outside workspace {}", path,
                                           root.empty() ? std::string("(unset)") : root.string()));
    }
    return canon;
}

std::expected<std::filesystem::path, std::string> SteerExecutionWorld::ConfineRead(
    const std::string &path) const {
    // 读族围栏（P3 泳道 K）：仅 Confine 放行面（workspace/whitelist；full 档不
    // confinement）。写保护根不并入读族放行——Pi 凭证经 engine:granted 独立能力面。
    std::expected<std::filesystem::path, std::string> canon = Canonical(path);
    if (!canon) return canon;
    {
        const std::scoped_lock lock(mu_);
        if (!fence_enabled_) return canon;  // 访问模式 full：读族不再 confinement
    }
    std::vector<std::filesystem::path> whitelist;
    {
        const std::scoped_lock lock(mu_);
        whitelist = whitelist_;
    }
    const std::filesystem::path root = RootForCallingThread();
    const bool within =
        IsWithin(*canon, root) ||
        std::any_of(whitelist.begin(), whitelist.end(),
                    [&canon](const std::filesystem::path &w) { return IsWithin(*canon, w); });
    if (!within) {
        return std::unexpected(std::format("access {}: outside workspace {}", path,
                                           root.empty() ? std::string("(unset)") : root.string()));
    }
    return canon;
}

std::expected<std::string, std::string> SteerExecutionWorld::ReadFile(const std::string &path,
                                                                      std::int64_t offset,
                                                                      std::int64_t limit) {
    std::expected<std::filesystem::path, std::string> fenced = ConfineRead(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.ReadFile(fenced->string(), offset, limit);
}

std::expected<std::vector<std::uint8_t>, std::string> SteerExecutionWorld::ReadBytes(
    const std::string &path, std::size_t max_bytes) {
    std::expected<std::filesystem::path, std::string> fenced = ConfineRead(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.ReadBytes(fenced->string(), max_bytes);
}

std::expected<void, std::string> SteerExecutionWorld::WriteFile(const std::string &path,
                                                                std::string_view content) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.WriteFile(fenced->string(), content);
}

std::expected<harness::fs::FileInfo, std::string> SteerExecutionWorld::FileInfoOf(
    const std::string &path) {
    std::expected<std::filesystem::path, std::string> fenced = ConfineRead(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.FileInfoOf(fenced->string());
}

std::expected<std::vector<harness::fs::DirEntry>, std::string> SteerExecutionWorld::ListDir(
    const std::string &path) {
    std::expected<std::filesystem::path, std::string> fenced = ConfineRead(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.ListDir(fenced->string());
}

std::expected<bool, std::string> SteerExecutionWorld::CreateDir(const std::string &path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.CreateDir(fenced->string());
}

std::expected<void, std::string> SteerExecutionWorld::Remove(const std::string &path) {
    std::expected<std::filesystem::path, std::string> fenced = Confine(path);
    if (!fenced) return std::unexpected(fenced.error());
    return local_.Remove(fenced->string());
}

std::expected<std::string, std::string> SteerExecutionWorld::AbsolutePath(const std::string &path) {
    // 绝对路径化即围栏判定（读族口径：写保护根不放行读——业务经 engine:granted 读取）。
    std::expected<std::filesystem::path, std::string> fenced = ConfineRead(path);
    if (!fenced) return std::unexpected(fenced.error());
    return fenced->string();
}

void SteerExecutionWorld::SetGrantedFiles(std::vector<harness::GrantedFile> files) {
    std::map<std::string, harness::GrantedFile::Mode> norm = harness::NormalizeGrantedFiles(files);
    const std::scoped_lock lock(mu_);
    const std::thread::id tid = std::this_thread::get_id();
    if (norm.empty()) {
        granted_.erase(tid);
    } else {
        granted_[tid] = std::move(norm);
    }
}

std::optional<harness::GrantedFile::Mode> SteerExecutionWorld::GrantedModeForCallingThread(
    const std::string &canonical_path) const {
    const std::scoped_lock lock(mu_);
    const auto it = granted_.find(std::this_thread::get_id());
    if (it == granted_.end()) return std::nullopt;
    const auto mode = it->second.find(canonical_path);
    return mode != it->second.end() ? std::optional<harness::GrantedFile::Mode>(mode->second)
                                    : std::nullopt;
}

std::expected<std::string, std::string> SteerExecutionWorld::ReadGrantedFile(
    const std::string &path) {
    std::expected<std::filesystem::path, std::string> canon = Canonical(path);
    if (!canon) return std::unexpected(canon.error());
    if (!GrantedModeForCallingThread(canon->string())) {
        return std::unexpected(std::format("read_granted {}: not host-granted", path));
    }
    return local_.ReadFile(canon->string());
}

std::expected<void, std::string> SteerExecutionWorld::WriteGrantedFile(const std::string &path,
                                                                       std::string_view content) {
    std::expected<std::filesystem::path, std::string> canon = Canonical(path);
    if (!canon) return std::unexpected(canon.error());
    const std::optional<harness::GrantedFile::Mode> mode =
        GrantedModeForCallingThread(canon->string());
    if (!mode) {
        return std::unexpected(std::format("write_granted {}: not host-granted", path));
    }
    if (*mode == harness::GrantedFile::Mode::kReadOnly) {
        return std::unexpected(std::format("write_granted {}: host-granted read-only file", path));
    }
    return harness::WriteGrantedFileAtomic(canon->string(), content);
}

void SteerExecutionWorld::SetGrantedStores(std::vector<harness::GrantedStore> stores) {
    std::map<std::string, harness::NormalizedGrantedStore> norm =
        harness::NormalizeGrantedStores(stores);
    const std::scoped_lock lock(mu_);
    const std::thread::id tid = std::this_thread::get_id();
    if (norm.empty()) {
        granted_stores_.erase(tid);
    } else {
        granted_stores_[tid] = std::move(norm);
    }
}

std::optional<harness::NormalizedGrantedStore> SteerExecutionWorld::GrantedStoreForCallingThread(
    const std::string &name) const {
    const std::scoped_lock lock(mu_);
    const auto it = granted_stores_.find(std::this_thread::get_id());
    if (it == granted_stores_.end()) return std::nullopt;
    const auto row = it->second.find(name);
    return row != it->second.end() ? std::optional<harness::NormalizedGrantedStore>(row->second)
                                   : std::nullopt;
}

std::expected<std::string, std::string> SteerExecutionWorld::ReadGrantedStore(
    const std::string &name, const std::string &key) {
    const std::optional<harness::NormalizedGrantedStore> store = GrantedStoreForCallingThread(name);
    if (!store) {
        return std::unexpected(std::format("read_granted_store {}: not host-granted", name));
    }
    return harness::store::ReadEntry(store->path, key);
}

std::expected<void, std::string> SteerExecutionWorld::WriteGrantedStore(const std::string &name,
                                                                        const std::string &key,
                                                                        std::string_view value) {
    const std::optional<harness::NormalizedGrantedStore> store = GrantedStoreForCallingThread(name);
    if (!store) {
        return std::unexpected(std::format("write_granted_store {}: not host-granted", name));
    }
    if (store->mode == harness::GrantedStore::Mode::kReadOnly) {
        return std::unexpected(
            std::format("write_granted_store {}: host-granted read-only store", name));
    }
    return harness::store::WriteEntry(store->path, key, value);
}

std::expected<harness::process::ExecResult, std::string> SteerExecutionWorld::Exec(
    const std::string &command, const harness::process::ExecOptions &options) {
    // 本方法跑在 process 模块的临时 exec 线程（无线程身份，P0c 路由策略 2）：cwd 可
    // 锚定会话 root（业务 cwd 恒为 workspaceRoot）；cwd 在全部绑定 root 之外 → 拒绝
    //（fail-closed，绝不静默串 root）。cwd 缺省退 RootForCallingThread（default）。
    // writable_roots 有值时逐项必须在锚定 root 内（越界拒绝——围栏原语按 root 放写
    // 权限，越界 root 等于把写权限开出 workspace）；nullopt 原样透传。
    // 访问模式 full（fence_enabled=false）：cwd 锚定与 writable_roots 越界校验一并
    // 豁免（OS 权限仍为界，非 OS 沙箱开关）；cwd/writable_roots 落写保护根恒拒
    //（Pi 配置永不写——key/凭据面与 accessMode 无涉）。
    harness::process::ExecOptions confined;
    confined.timeout = options.timeout;
    confined.abort_flag = options.abort_flag;
    std::filesystem::path anchor;  // cwd 锚定的会话 root（canonical；空 = 未锚定）
    std::vector<std::filesystem::path> whitelist;
    std::vector<std::filesystem::path> write_protected;
    bool fence_enabled = true;
    {
        const std::scoped_lock lock(mu_);
        whitelist = whitelist_;
        write_protected = write_protected_;
        fence_enabled = fence_enabled_;
    }
    const auto hitsWriteProtected = [&write_protected](const std::filesystem::path &canon) {
        return std::any_of(
            write_protected.begin(), write_protected.end(),
            [&canon](const std::filesystem::path &wp) { return IsWithin(canon, wp); });
    };
    if (!options.cwd.empty()) {
        std::expected<std::filesystem::path, std::string> canon = Canonical(options.cwd);
        if (!canon) return std::unexpected(canon.error());
        if (hitsWriteProtected(*canon))
            return std::unexpected(
                std::format("exec {}: write-protected root stays write-protected", options.cwd));
        if (!fence_enabled) {
            // full：不再锚定/confinement；写保护根已在上方恒拒。
            confined.cwd = canon->string();
        } else {
            anchor = RootForExecCwd(*canon);
            if (anchor.empty() || !IsWithin(*canon, anchor))
                return std::unexpected(std::format(
                    "exec {}: outside workspace (no session root anchor)", options.cwd));
            confined.cwd = canon->string();
        }
    }
    if (options.writable_roots.has_value()) {
        std::vector<std::string> roots;
        roots.reserve(options.writable_roots->size());
        for (const std::string &root : *options.writable_roots) {
            std::expected<std::filesystem::path, std::string> canon = Canonical(root);
            if (!canon) return std::unexpected(canon.error());
            if (hitsWriteProtected(*canon))
                return std::unexpected(std::format(
                    "exec writable root {}: write-protected root stays write-protected", root));
            if (!fence_enabled) {
                // full：越界校验豁免（写围栏策略归调用方）；写保护根已在上方恒拒。
            } else {
                // writable root 必须落在 cwd 锚定的会话围栏内（cwd 缺省时退调用线程路由）；
                // 显式白名单（如临时目录）照旧放行——与 Confine 同一放行面。
                const std::filesystem::path fence =
                    anchor.empty() ? RootForCallingThread() : anchor;
                const bool within = IsWithin(*canon, fence) ||
                                    std::any_of(whitelist.begin(), whitelist.end(),
                                                [&canon](const std::filesystem::path &w) {
                                                    return IsWithin(*canon, w);
                                                });
                if (!within)
                    return std::unexpected(
                        std::format("exec writable root {}: outside workspace", root));
            }
            roots.push_back(canon->string());
        }
        confined.writable_roots = std::move(roots);
    }
    return local_.Exec(command, confined);
}

std::expected<std::shared_ptr<harness::process::SpawnedProcess>, std::string>
SteerExecutionWorld::Spawn(const std::string &command,
                           const harness::process::SpawnOptions &options) {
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
        for (auto &weak : spawns_) {
            if (auto shared = weak.lock()) live.push_back(std::move(shared));
            // 过期条目（调用方 finalizer 已正常收尾）顺带剪除
        }
        spawns_.clear();  // 被杀条目不再记账；此后到达的 kill/收尾与台账无涉
    }
    // Kill 在锁外（进程组 SIGKILL 有系统调用开销；句柄自身线程安全）
    for (auto &proc : live) proc->Kill();
    return live.size();
}

std::size_t SteerExecutionWorld::LiveSpawns() const {
    const std::scoped_lock lock(spawns_mu_);
    std::size_t n = 0;
    for (const auto &weak : spawns_)
        if (!weak.expired()) ++n;
    return n;
}
