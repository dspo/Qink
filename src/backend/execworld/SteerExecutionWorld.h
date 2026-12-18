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
//   - SetFenceEnabled(false)（访问模式 full）→ cwd 锚定与 writable_roots 越界校验
//     一并豁免（OS 权限仍为界）；cwd/writable_roots 落写保护根仍拒绝（Pi 配置永不写）。
//
// 线程安全：同一实例被多 Worker + exec 线程并发调用。root/白名单配置面由 mutex
// 保护，调用方取快照后做围栏判定，canonicalization（fs I/O）在锁外。委派对象
// LocalExecutionWorld 无状态纯转发，天然可并发共享。
//
// 多会话 root 路由（P0c，接线方案 §3「多活会话」）：kExecutionWorld 是进程级 seam
//（seam.h：一个 seam 同时刻只有一个 active provider，契约要求 provider 无会话
// 状态）。多会话不同 workspaceRoot 并存时，provider 内部按如下策略路由，绝不静默
// 串 root：
//  1. fs 路径原语 / Spawn / AbsolutePath——thinking 在会话专属 Worker loop 线程调用
//    （一会话一线程，线程身份稳定）：按「调用线程 → root」绑定表路由。宿主在
//     StartEntry 返回后 BindThreadRoot 登记，会话收尾 UnbindThreadRoot 解除。
//  2. Exec——process 模块把 provider 快照交给临时 exec 线程跑（无线程身份）：按
//     options.cwd 锚定会话——canonical cwd 落在哪个绑定 root 内即按该 root 围栏
//    （业务 cwd 恒为会话 workspaceRoot，cwd 是 Exec 的天然会话锚）。cwd 在全部
//     root 之外 → 拒绝（fail-closed）。
//  3. 无任何依据（未绑定线程且 cwd 缺省）→ default root_（最近一次 SetWorkspaceRoot；
//     单会话场景与 P0b-2 行为一致）。
//
// 不做 seam Install（P0b-2 ThinkingLink 的事）；Provider 独立可测。

#include <chrono>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "harness/exec_world.h"
#include "harness/exec_world_local.h"

class SteerExecutionWorld final : public harness::ExecutionWorld {
public:
    // root 与白名单根在入口处 canonicalize（weakly_canonical：不存在后缀也合法）。
    // root 不可为空路径——空 root 会放行一切。
    explicit SteerExecutionWorld(std::filesystem::path workspace_root,
                                 std::vector<std::filesystem::path> whitelist = {});

    // 配置面（mutex 保护）：default root（路由策略第 3 条的兜底；单会话场景即会话
    // root）。传入路径在入口 canonicalize 后整体替换。
    void SetWorkspaceRoot(std::filesystem::path root);
    void SetWhitelist(std::vector<std::filesystem::path> roots);
    // 写保护围栏根（P3 泳道 K，模型来源）：如 ~/.pi/agent。写族（WriteFile/Remove/
    // CreateDir）与 Exec/Spawn cwd 恒拒（不论 SetFenceEnabled 档位——Pi 配置目录
    // 永不写，OAuth refresh 等写面如实拒绝；写越围栏 fail-closed）。读族不再经
    // ConfineRead 放行（Pi 凭证隔离由 engine:granted 独立能力面承担；sandbox 下
    // engine:fs 读该根仍按 workspace 围栏拒绝，full 下读族不再 confinement）。
    // canonicalize 失败项丢弃。
    void SetWriteProtectedRoots(std::vector<std::filesystem::path> roots);

    // 访问模式二档（sendWithMode 面，方案 §4）：true = sandbox（缺省，现状——
    // workspace 围栏开）；false = full access——读/写/Exec cwd 不再 workspace
    // confinement（**OS 权限仍为界**：这不是 OS 沙箱的替代/开关，越界读写受真实
    // 文件系统权限约束；文档化非 OS 沙箱）。唯一例外：写保护根（Pi 配置目录）对
    // 写族/Exec/Spawn cwd 恒拒（见 SetWriteProtectedRoots）。线程安全（mu_ 保护）。
    void SetFenceEnabled(bool enabled);
    [[nodiscard]] bool FenceEnabled() const;

    // ---- 多会话 root 路由（P0c，见文件头路由策略）----
    // 绑定表（bind_mu_ 保护）：调用线程 → canonical root。root 在入口 canonicalize。
    void BindThreadRoot(std::thread::id thread, std::filesystem::path root);
    void UnbindThreadRoot(std::thread::id thread);
    // 全表解除（Engine 级停机回收后调用：worker 线程已全部退出，绑定键不再有意义）。
    void UnbindAllThreadRoots();
    // 诊断/测试观测面：当前绑定表条数。
    [[nodiscard]] std::size_t BoundThreadCount() const;

    // 围栏判定：canonicalize 后落在 root 或任一白名单根内 → canonical 路径；
    // 越界 → unexpected（"access <path>: outside workspace <root>"）。
    [[nodiscard]] std::expected<std::filesystem::path, std::string> Confine(
        const std::string &path) const;

    // 读族围栏判定（P3）：仅 Confine 放行面（workspace/whitelist；full 档全放行）。
    // 写保护根不并入读族放行（见 SetWriteProtectedRoots）。
    [[nodiscard]] std::expected<std::filesystem::path, std::string> ConfineRead(
        const std::string &path) const;

    // ---- Spawn 台账（P0b-2，方案 §4/§5）----
    // 每次 Spawn 成功记 weak_ptr（句柄所有权仍归调用方）；TerminateSpawns 对仍活的
    // 子进程整组 Kill（SpawnedProcess::Kill 幂等，Kill/reap 串行化兜住 pid 复用），
    // 已过期条目顺带剪除。sheet 终止 forceHook 由 ThinkingLink 调用。
    // 返回本次实际 kill 的进程数（测试观测面）。
    std::size_t TerminateSpawns();
    [[nodiscard]] std::size_t LiveSpawns() const;

    // ---- harness::ExecutionWorld 全接口（先围栏后委派）----

    [[nodiscard]] std::expected<std::string, std::string> ReadFile(const std::string &path,
                                                                   std::int64_t offset = 0,
                                                                   std::int64_t limit = 0) override;

    [[nodiscard]] std::expected<std::vector<std::uint8_t>, std::string> ReadBytes(
        const std::string &path,
        std::size_t max_bytes = harness::fs::kDefaultMaxReadBytes) override;

    [[nodiscard]] std::expected<void, std::string> WriteFile(const std::string &path,
                                                             std::string_view content) override;

    [[nodiscard]] std::expected<harness::fs::FileInfo, std::string> FileInfoOf(
        const std::string &path) override;

    [[nodiscard]] std::expected<std::vector<harness::fs::DirEntry>, std::string> ListDir(
        const std::string &path) override;

    [[nodiscard]] std::expected<bool, std::string> CreateDir(const std::string &path) override;

    [[nodiscard]] std::expected<void, std::string> Remove(const std::string &path) override;

    // 绝对路径化即围栏判定本身：canonical 后必须落围栏内，返回 canonical 路径。
    [[nodiscard]] std::expected<std::string, std::string> AbsolutePath(
        const std::string &path) override;

    // ---- 会话级宿主授予文件（独立能力面 engine:granted，不并入 engine:fs 围栏）----
    // 授予表按调用线程（= 会话 worker 线程）键控，mu_ 保护；整体替换该线程清单，
    // 空表 = 清除该线程条目。ReadGrantedFile/WriteGrantedFile 只消费授予表：
    // canonical 路径整路径命中才放行（ro/rw 均可读，rw 可原子写 0600，ro 写拒绝，
    // 未授予 fail-closed）。不修改 Confine/ConfineRead/WriteFile/Exec/Spawn——模型
    // 工具经 engine:fs 读 granted 路径仍被围栏拒绝（outside workspace）。
    void SetGrantedFiles(std::vector<harness::GrantedFile> files) override;

    [[nodiscard]] std::expected<std::string, std::string> ReadGrantedFile(
        const std::string &path) override;

    [[nodiscard]] std::expected<void, std::string> WriteGrantedFile(
        const std::string &path, std::string_view content) override;

    // 会话级授予凭证库（与文件授予同口径，恒 fail-closed）：授予表按调用线程键控。
    void SetGrantedStores(std::vector<harness::GrantedStore> stores) override;

    [[nodiscard]] std::expected<std::string, std::string> ReadGrantedStore(
        const std::string &name, const std::string &key) override;

    [[nodiscard]] std::expected<void, std::string> WriteGrantedStore(
        const std::string &name, const std::string &key, std::string_view value) override;

    [[nodiscard]] std::expected<harness::process::ExecResult, std::string> Exec(
        const std::string &command, const harness::process::ExecOptions &options = {}) override;

    [[nodiscard]] std::expected<std::shared_ptr<harness::process::SpawnedProcess>, std::string>
    Spawn(const std::string &command, const harness::process::SpawnOptions &options = {}) override;

private:
    // 逐分量前缀比较：canon 与 root 均为 canonical 形态；canon == root 或 root 是
    // canon 的完整前缀（按 path 分量，非字符串前缀）→ true。
    static bool IsWithin(const std::filesystem::path &canon, const std::filesystem::path &root);

    // 本调用的围栏 root（路由策略 1/3）：绑定表按调用线程命中优先，退 default root_。
    [[nodiscard]] std::filesystem::path RootForCallingThread() const;
    // Exec/Spawn 围栏 root（路由策略 2）：cwd 可锚定（落在某绑定 root 内）→ 该 root；
    // 否则退 RootForCallingThread()。
    [[nodiscard]] std::filesystem::path RootForExecCwd(
        const std::filesystem::path &canon_cwd) const;
    // 调用线程授予表中 canonical 路径的模式；无授予/未命中 → nullopt。
    [[nodiscard]] std::optional<harness::GrantedFile::Mode> GrantedModeForCallingThread(
        const std::string &canonical_path) const;

    mutable std::mutex mu_;
    std::filesystem::path root_;                          // canonical（mu_ 保护）
    std::vector<std::filesystem::path> whitelist_;        // canonical（mu_ 保护）
    std::vector<std::filesystem::path> write_protected_;  // canonical（mu_ 保护，写保护根）
    bool fence_enabled_ = true;                           // 访问二档（mu_ 保护；缺省 sandbox）
    // 会话级授予表（mu_ 保护）：调用线程（= 会话 worker 线程）→ {canonical path → mode}。
    std::map<std::thread::id, std::map<std::string, harness::GrantedFile::Mode>> granted_;
    // 授予凭证库表（mu_ 保护，同拍下发/清除）：调用线程 → {name → {canon path, mode}}。
    std::map<std::thread::id, std::map<std::string, harness::NormalizedGrantedStore>>
        granted_stores_;
    // 调用线程授予凭证库表中的 name 条目；无授予/未命中 → nullopt（fail-closed）。
    [[nodiscard]] std::optional<harness::NormalizedGrantedStore> GrantedStoreForCallingThread(
        const std::string &name) const;
    mutable std::mutex bind_mu_;                                     // 绑定表（路由策略 1）
    std::map<std::thread::id, std::filesystem::path> thread_roots_;  // canonical 值
    // Spawn 台账（spawns_mu_ 保护）：weak 观察不延长句柄寿命；调用方（JS finalizer）
    // 正常收尾后条目自然过期，force 时只剩仍活的。
    mutable std::mutex spawns_mu_;
    std::vector<std::weak_ptr<harness::process::SpawnedProcess>> spawns_;
    harness::LocalExecutionWorld local_;  // 无状态纯转发，可并发共享
};
