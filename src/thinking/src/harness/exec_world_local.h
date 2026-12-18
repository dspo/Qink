// 默认 ExecutionWorld Provider（M17）：逐个委派既有 fs:: / process:: 机制原语。
// 纯转发、无状态：行为与 M17 之前绑定直连 fs:: / process:: 时逐位一致。
#pragma once

#include <cstddef>
#include <cstdint>
#include <expected>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "harness/exec_world.h"
#include "harness/granted_store.h"

namespace harness {

// 授予清单入口归一（两个 world 的 SetGrantedFiles 共用前置步骤，见 GrantedFile）：
// 逐项 canonicalize（'~' 展开 + weakly_canonical，与 fs 原语同一套归一）；
// canonicalize 失败项丢弃（少放行，fail-closed）；现存目录路径丢弃（目录不授予——
// 授予面只能是精确文件，防整棵宿主树开进能力面）；同路径多模式并存时 ro 胜出
//（矛盾时 fail-closed）。返回 canonical path → mode 表。
[[nodiscard]] std::map<std::string, GrantedFile::Mode> NormalizeGrantedFiles(
    const std::vector<GrantedFile> &files);

// 授予凭证库入口归一（两个 world 的 SetGrantedStores 共用前置步骤，见 GrantedStore）：
// 逐项 canonicalize path；canonicalize 失败项丢弃（fail-closed）；空 name / 空 path
// 丢弃；同名多授予保留首个（寻址歧义 fail-closed）。返回 name → {canon path, mode}。
struct NormalizedGrantedStore {
    std::string path;
    GrantedStore::Mode mode = GrantedStore::Mode::kReadOnly;
};
[[nodiscard]] std::map<std::string, NormalizedGrantedStore> NormalizeGrantedStores(
    const std::vector<GrantedStore> &stores);

// 宿主授予 rw 文件的落盘（两个 world 共用）：建父目录（与 WriteFile「自动创建父
// 目录」契约对齐）+ jsonl::WriteAtomic（同目录 mkstemp[0600] + fsync + rename(2)
// 原子替换——无半文件观察窗口，落盘权限固定 0600）。canon 为 canonical 目标路径。
[[nodiscard]] std::expected<void, std::string> WriteGrantedFileAtomic(const std::string &canon,
                                                                      std::string_view content);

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

    void SetGrantedFiles(std::vector<GrantedFile> files) override;

    [[nodiscard]] std::expected<std::string, std::string> ReadGrantedFile(
        const std::string &path) override;

    [[nodiscard]] std::expected<void, std::string> WriteGrantedFile(
        const std::string &path, std::string_view content) override;

    void SetGrantedStores(std::vector<GrantedStore> stores) override;

    [[nodiscard]] std::expected<std::string, std::string> ReadGrantedStore(
        const std::string &name, const std::string &key) override;

    [[nodiscard]] std::expected<void, std::string> WriteGrantedStore(
        const std::string &name, const std::string &key, std::string_view value) override;

private:
    // 授予查表结果：table_present = 调用线程有授予表（strict 语义，Steer 世界恒 true）；
    // mode = canonical 路径在表中的模式（未命中 nullopt）。
    struct GrantLookup {
        bool table_present = false;
        std::optional<GrantedFile::Mode> mode;
    };
    [[nodiscard]] GrantLookup LookupGrantForCallingThread(const std::string &canonical_path) const;

    // 会话级授予表（grants_mu_ 保护）：调用线程（= 会话 worker 线程，见
    // ExecutionWorld::SetGrantedFiles）→ {canonical path → mode}；空表清除该线程条目。
    mutable std::mutex grants_mu_;
    std::map<std::thread::id, std::map<std::string, GrantedFile::Mode>> granted_;
    // 授予凭证库表（同拍下发/清除）：调用线程 → {name → {canon path, mode}}。
    mutable std::mutex stores_mu_;
    std::map<std::thread::id, std::map<std::string, NormalizedGrantedStore>> granted_stores_;
    [[nodiscard]] std::optional<NormalizedGrantedStore> GrantedStoreForCallingThread(
        const std::string &name) const;
};

// 默认 provider 的 boot 安装点：仅当 ExecutionWorld seam 尚无 active provider 时安装
// LocalExecutionWorld（幂等；绝不覆盖宿主已装配的 provider）。Engine 构造（进程 boot）
// 与直接使用 Worker 的宿主都应在创建会话前调用。
void EnsureLocalExecutionWorld();

}  // namespace harness