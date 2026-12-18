// 默认 ExecutionWorld Provider 实现：纯转发到既有机制原语，不引入任何新语义。
// 每个方法只做一次委派（错误文案由 fs_ops.cpp / process.cpp / spawn.cpp 原样产出）。
// 唯一有状态面是会话级授予表（granted_，线程键）：空表时既有方法与纯转发逐位一致。
#include "harness/exec_world_local.h"

#include <filesystem>
#include <format>
#include <span>
#include <system_error>
#include <utility>

#include "harness/io/granted_store.h"
#include "harness/io/jsonl.h"

namespace harness {

std::map<std::string, GrantedFile::Mode> NormalizeGrantedFiles(
    const std::vector<GrantedFile> &files) {
    std::map<std::string, GrantedFile::Mode> norm;
    for (const GrantedFile &file : files) {
        std::expected<std::string, std::string> canon = fs::AbsolutePath(file.path);
        if (!canon) continue;  // 归一失败 → 丢弃（少放行，fail-closed）
        std::error_code ec;
        if (std::filesystem::status(*canon, ec).type() == std::filesystem::file_type::directory)
            continue;  // 目录不授予
        const auto [it, inserted] = norm.emplace(*canon, file.mode);
        // 同路径首项建立，后项覆盖；但 ro 永不被 rw 覆盖（矛盾时 fail-closed）。
        if (!inserted && it->second == GrantedFile::Mode::kReadWrite) it->second = file.mode;
    }
    return norm;
}

std::map<std::string, NormalizedGrantedStore> NormalizeGrantedStores(
    const std::vector<GrantedStore> &stores) {
    std::map<std::string, NormalizedGrantedStore> norm;
    for (const GrantedStore &store : stores) {
        if (store.name.empty()) continue;  // 寻址名缺失 → 丢弃（fail-closed）
        std::expected<std::string, std::string> canon = fs::AbsolutePath(store.path);
        if (!canon || canon->empty()) continue;
        std::error_code ec;
        if (std::filesystem::status(*canon, ec).type() == std::filesystem::file_type::directory)
            continue;  // 现存目录不是库文件
        // 同名首项胜出（后续同名丢弃，寻址歧义 fail-closed）。
        norm.emplace(store.name, NormalizedGrantedStore{*canon, store.mode});
    }
    return norm;
}

std::expected<void, std::string> WriteGrantedFileAtomic(const std::string &canon,
                                                        std::string_view content) {
    const std::filesystem::path target{canon};
    if (target.has_parent_path()) {
        std::expected<bool, std::string> parent = fs::CreateDir(target.parent_path().string());
        if (!parent) return std::unexpected(parent.error());  // 已存在 → 成功（返回 false）
    }
    return jsonl::WriteAtomic(canon, std::span<const char>(content.data(), content.size()));
}

std::expected<std::string, std::string> LocalExecutionWorld::ReadFile(const std::string &path,
                                                                      std::int64_t offset,
                                                                      std::int64_t limit) {
    return fs::ReadFile(path, offset, limit);
}

std::expected<std::vector<std::uint8_t>, std::string> LocalExecutionWorld::ReadBytes(
    const std::string &path, std::size_t max_bytes) {
    return fs::ReadBytes(path, max_bytes);
}

std::expected<void, std::string> LocalExecutionWorld::WriteFile(const std::string &path,
                                                                std::string_view content) {
    return fs::WriteFile(path, content);
}

std::expected<fs::FileInfo, std::string> LocalExecutionWorld::FileInfoOf(const std::string &path) {
    return fs::FileInfoOf(path);
}

std::expected<std::vector<fs::DirEntry>, std::string> LocalExecutionWorld::ListDir(
    const std::string &path) {
    return fs::ListDir(path);
}

std::expected<bool, std::string> LocalExecutionWorld::CreateDir(const std::string &path) {
    return fs::CreateDir(path);
}

std::expected<void, std::string> LocalExecutionWorld::Remove(const std::string &path) {
    return fs::Remove(path);
}

std::expected<std::string, std::string> LocalExecutionWorld::AbsolutePath(const std::string &path) {
    return fs::AbsolutePath(path);
}

std::expected<process::ExecResult, std::string> LocalExecutionWorld::Exec(
    const std::string &command, const process::ExecOptions &options) {
    return process::Exec(command, options);
}

std::expected<std::shared_ptr<process::SpawnedProcess>, std::string> LocalExecutionWorld::Spawn(
    const std::string &command, const process::SpawnOptions &options) {
    return process::SpawnedProcess::Spawn(command, options);
}

void LocalExecutionWorld::SetGrantedFiles(std::vector<GrantedFile> files) {
    std::map<std::string, GrantedFile::Mode> norm = NormalizeGrantedFiles(files);
    const std::scoped_lock lock(grants_mu_);
    const std::thread::id tid = std::this_thread::get_id();
    if (norm.empty()) {
        granted_.erase(tid);
    } else {
        granted_[tid] = std::move(norm);
    }
}

LocalExecutionWorld::GrantLookup LocalExecutionWorld::LookupGrantForCallingThread(
    const std::string &canonical_path) const {
    const std::scoped_lock lock(grants_mu_);
    const auto it = granted_.find(std::this_thread::get_id());
    if (it == granted_.end()) return GrantLookup{};  // 无授予表
    GrantLookup out;
    out.table_present = true;
    const auto mode = it->second.find(canonical_path);
    if (mode != it->second.end()) out.mode = mode->second;
    return out;
}

// LocalExecutionWorld 是默认（无围栏）世界：engine:fs 本就直通，因此 engine:granted 在
// 调用线程**没有授予表**时同样直通（与 engine:fs 一致；Local world 不是安全边界——
// 生产围栏是 SteerExecutionWorld，那里恒 fail-closed）。一旦有授予表（测试用，或把
// Local world 装上授予清单），则严格按授予语义：未授予拒绝、ro 拒写。
std::expected<std::string, std::string> LocalExecutionWorld::ReadGrantedFile(
    const std::string &path) {
    std::expected<std::string, std::string> canon = fs::AbsolutePath(path);
    if (!canon) return std::unexpected(canon.error());
    const GrantLookup lookup = LookupGrantForCallingThread(*canon);
    if (lookup.table_present && !lookup.mode) {
        return std::unexpected(std::format("read_granted {}: not host-granted", path));
    }
    return fs::ReadFile(*canon);
}

std::expected<void, std::string> LocalExecutionWorld::WriteGrantedFile(const std::string &path,
                                                                       std::string_view content) {
    std::expected<std::string, std::string> canon = fs::AbsolutePath(path);
    if (!canon) return std::unexpected(canon.error());
    const GrantLookup lookup = LookupGrantForCallingThread(*canon);
    if (lookup.table_present) {
        if (!lookup.mode) {
            return std::unexpected(std::format("write_granted {}: not host-granted", path));
        }
        if (*lookup.mode == GrantedFile::Mode::kReadOnly) {
            return std::unexpected(
                std::format("write_granted {}: host-granted read-only file", path));
        }
    }
    return WriteGrantedFileAtomic(*canon, content);
}

void LocalExecutionWorld::SetGrantedStores(std::vector<GrantedStore> stores) {
    std::map<std::string, NormalizedGrantedStore> norm = NormalizeGrantedStores(stores);
    const std::scoped_lock lock(stores_mu_);
    const std::thread::id tid = std::this_thread::get_id();
    if (norm.empty()) {
        granted_stores_.erase(tid);
    } else {
        granted_stores_[tid] = std::move(norm);
    }
}

std::optional<NormalizedGrantedStore> LocalExecutionWorld::GrantedStoreForCallingThread(
    const std::string &name) const {
    const std::scoped_lock lock(stores_mu_);
    const auto it = granted_stores_.find(std::this_thread::get_id());
    if (it == granted_stores_.end()) return std::nullopt;
    const auto row = it->second.find(name);
    return row != it->second.end() ? std::optional<NormalizedGrantedStore>(row->second)
                                   : std::nullopt;
}

// store 授予语义：按寻址名严格查授予表（与文件不同——store 无 path 参数可寻，
// Local world 无表时也不直通；未授予名一律拒绝）。ro 授予可读，rw 授予可读可写。
std::expected<std::string, std::string> LocalExecutionWorld::ReadGrantedStore(
    const std::string &name, const std::string &key) {
    const std::optional<NormalizedGrantedStore> store = GrantedStoreForCallingThread(name);
    if (!store) {
        return std::unexpected(std::format("read_granted_store {}: not host-granted", name));
    }
    return store::ReadEntry(store->path, key);
}

std::expected<void, std::string> LocalExecutionWorld::WriteGrantedStore(const std::string &name,
                                                                        const std::string &key,
                                                                        std::string_view value) {
    const std::optional<NormalizedGrantedStore> store = GrantedStoreForCallingThread(name);
    if (!store || store->mode == GrantedStore::Mode::kReadOnly) {
        return std::unexpected(
            std::format("write_granted_store {}: not host-granted for write", name));
    }
    return store::WriteEntry(store->path, key, value);
}

void EnsureLocalExecutionWorld() {
    // 共享默认实例：InstallIfAbsent 只在首次调用生效，后续 boot 不分配新对象。
    static const std::shared_ptr<ExecutionWorld> kLocal = std::make_shared<LocalExecutionWorld>();
    kExecutionWorld.InstallIfAbsent(kLocal);
}

}  // namespace harness