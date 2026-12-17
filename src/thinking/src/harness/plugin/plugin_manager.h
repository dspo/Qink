// 第三方插件管理（M7-a，architecture.md §15.3–15.6）：可信核心侧的唯一插件入口。
//
// 信任模型：插件 = 不可信 JS。每个插件跑在独立子进程（harness-plugin-host）中，
// 子进程自身没有任何 fs/net/process 能力；插件所有 engine:* 调用经 Unix socket RPC
// 回到本进程，由本层按 manifest 权限强制放行（路径前缀 / 能力白名单 / 域名），越权
// 直接错误回包、不执行任何 I/O。插件源码加载（禁止字节码）；子进程崩溃只 reject
// 该插件在途调用，核心与其他插件不受影响。
//
// OS 级隔离（M7-b）由宿主进程在启动时对自身施加（rlimits + macOS seatbelt /
// Linux seccomp+landlock），并经 ready 帧自报；本层只做可观测性（SandboxReport），
// 不依赖其存在，也绝不把信任建立在插件进程的自述上——权限策略仍全部在核心侧。
#pragma once

#include <chrono>
#include <cstdint>
#include <expected>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "harness/plugin/sandbox.h"

namespace harness::plugin {

struct PluginError {
    std::string code;     // EINVAL / EPERM / ECRASH / ETIMEDOUT / ...
    std::string message;  // 人类可读（测试按子串断言）
};

// manifest（plugin.json）解析结果。fs_prefixes 已归一化为绝对路径；net_domains
// 小写；capabilities 支持精确名与 "engine:fs.*" 尾缀通配。base_dir 是后续相对
// 路径解析与权限判定的根（manifest 所在目录）。
struct PluginManifest {
    std::string id;
    std::string version;
    std::string entry;  // 原始 entry（相对 base_dir），LoadPlugin 的 entry 参数可覆盖
    std::string base_dir;
    std::vector<std::string> fs_prefixes;
    std::vector<std::string> net_domains;
    std::vector<std::string> capabilities;
    std::uint64_t memory_mb = 128;
    std::uint64_t wall_ms = 30000;
};

// 插件经 engine:runtime.emit 上报的事件（payload 为 JSON 文本）。
struct PluginEvent {
    std::string type;
    std::string payload;
};

struct PluginManagerOptions {
    // harness-plugin-host 可执行文件路径；留空时读 HARNESS_PLUGIN_HOST 环境变量。
    std::string host_path;
    std::chrono::milliseconds load_timeout{10000};  // 等待插件 ready 的上限
    std::chrono::milliseconds call_timeout{10000};  // CallPlugin 缺省超时
    std::chrono::milliseconds stop_grace{2000};     // 卸载时等子进程自行退出的宽限
};

// ---- manifest / 权限策略（纯函数，便于单测）----
[[nodiscard]] std::expected<PluginManifest, PluginError> ParseManifest(std::string_view json,
                                                                       const std::string &base_dir);

[[nodiscard]] bool CapabilityAllowed(const PluginManifest &manifest, std::string_view method);
[[nodiscard]] bool FsPathAllowed(const PluginManifest &manifest, std::string_view canonical_path);
[[nodiscard]] bool DomainAllowed(const PluginManifest &manifest, std::string_view host);

class PluginManager {
public:
    explicit PluginManager(PluginManagerOptions options = {});
    ~PluginManager();
    PluginManager(const PluginManager &) = delete;
    PluginManager &operator=(const PluginManager &) = delete;

    // 加载插件：读 manifest（entry_path 缺省用 manifest.entry），spawn 宿主并等待
    // ready。成功返回插件 id；失败时子进程已被回收（无僵尸/无残留）。
    // 仅接受 JavaScript 源码入口：字节码（.qbc）一律拒绝（不可信代码禁止 JS_ReadObject）。
    [[nodiscard]] std::expected<std::string, PluginError> LoadPlugin(
        const std::string &manifest_path, const std::string &entry_path = {});

    // 卸载：通知 shutdown → 关闭 IPC → 必要时 SIGKILL → waitpid 回收。幂等。
    bool UnloadPlugin(std::string_view id);
    void StopAll();

    // 核心/agent 调用插件导出的函数。args_json 必须是 JSON 数组；返回插件返回值的
    // JSON 文本（stringify）。同一插件同时只允许一个在途调用（host 单线程执行）。
    [[nodiscard]] std::expected<std::string, PluginError> CallPlugin(
        std::string_view id, std::string_view function, std::string_view args_json = "[]",
        std::optional<std::chrono::milliseconds> timeout = std::nullopt);

    // 已加载插件的 id（按 id 升序）。含已崩溃但尚未 Unload 的实例（配合 Alive 判定）。
    [[nodiscard]] std::vector<std::string> PluginIds() const;
    // 插件导出函数名（ready 帧 "exports"；宿主只上报可调用函数）。未知 id → 空表。
    [[nodiscard]] std::vector<std::string> Exports(std::string_view id) const;

    [[nodiscard]] bool Alive(std::string_view id) const;
    [[nodiscard]] std::optional<PluginManifest> ManifestOf(std::string_view id) const;
    [[nodiscard]] int ExitCode(std::string_view id) const;  // 128+signal 约定；未知 -1
    // 子进程 pid（已死也保留原值，便于测试/诊断核验已被回收：kill(pid,0) → ESRCH）。
    [[nodiscard]] int ProcessId(std::string_view id) const;
    [[nodiscard]] std::vector<PluginEvent> Events(std::string_view id) const;
    // 宿主启动时实际施加的 OS 沙箱报表（ready 帧 "sandbox" 字段）；旧宿主/加载
    // 失败时为 nullopt。仅供诊断/测试，不参与安全决策。
    [[nodiscard]] std::optional<PluginSandboxReport> SandboxReport(std::string_view id) const;
    [[nodiscard]] std::size_t size() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace harness::plugin
