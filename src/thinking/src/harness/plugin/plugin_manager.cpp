// 插件管理实现（M7-a/M7-b）：manifest 解析 + 权限策略 + 子进程 spawn + RPC 服务端 +
// 崩溃遏制 + 宿主 OS 沙箱报表（宿主自缚，见 sandbox.h）。architecture.md §15.3–15.6。
//
// 线程模型：
//  - 每个插件一个 reader 线程（std::jthread）：读 IPC 帧；插件发来的能力请求在本线程
//    按 manifest 放行/拒绝并回包；核心发出的 CallPlugin 响应也由本线程唤醒等待者。
//  - CallPlugin 可在任意调用线程执行：与 reader 通过 per-call PendingCall 同步；
//    同一插件用 timed_mutex 串行化（宿主是单线程 JS，不承接并发调用）。
//  - 子进程退出（socket EOF）→ reader 立刻 reject 全部在途调用，再 waitpid 回收；
//    核心线程绝不 join 在途 RPC，因此插件崩溃不会传染核心。
#include "harness/plugin/plugin_manager.h"

#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <format>
#include <fstream>
#include <map>
#include <mutex>
#include <thread>

#include "harness/boundary/system.h"
#include "harness/io/fs_ops.h"
#include "harness/plugin/ipc.h"
#include "harness/plugin/json_wire.h"

extern char **environ;

namespace harness::plugin {

namespace {

namespace fs = std::filesystem;

constexpr std::size_t kMaxManifestBytes = 4 * 1024 * 1024;
// 子进程 IPC fd：posix_spawn 时 dup2 到固定编号（宿主 argv 只传数字）。
constexpr int kChildIpcFd = 3;

PluginError Error(std::string code, std::string message) {
    return PluginError{std::move(code), std::move(message)};
}

PluginError ManifestError(std::string message) {
    return Error("EINVAL", "manifest: " + std::move(message));
}

std::string LowerAscii(std::string text) {
    for (char &c : text)
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    return text;
}

std::string StripTrailingSlashes(std::string path) {
    while (path.size() > 1 && path.back() == '/') path.pop_back();
    return path;
}

bool ValidIdChar(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' ||
           c == '_' || c == '-';
}

bool ValidDomainChar(char c) {
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
}

std::expected<std::string, PluginError> ReadTextFile(const std::string &path,
                                                     std::size_t max_bytes) {
    std::ifstream file(path, std::ios::binary);
    if (!file) {
        return std::unexpected(
            Error("EINVAL", std::format("cannot open {}: {}", path, std::strerror(errno))));
    }
    std::string data(max_bytes + 1, '\0');
    file.read(data.data(), static_cast<std::streamsize>(data.size()));
    const auto got = static_cast<std::size_t>(file.gcount());
    if (!file.eof() && file.fail()) {
        return std::unexpected(Error("EINVAL", std::format("read {} failed", path)));
    }
    if (got > max_bytes) {
        return std::unexpected(
            Error("EINVAL", std::format("{} exceeds {} bytes", path, max_bytes)));
    }
    data.resize(got);
    return data;
}

// 字符串数组解析：present=false 时保持默认；类型不符/元素非字符串 → manifest 错误。
std::expected<void, PluginError> ParseStringArray(const JsonValue &object, std::string_view key,
                                                  std::vector<std::string> *out) {
    const JsonValue *value = object.Find(key);
    if (value == nullptr || value->is_null()) return {};
    const auto *array = value->as_array();
    if (array == nullptr)
        return std::unexpected(ManifestError(std::format("permissions.{} must be an array", key)));
    for (const auto &item : *array) {
        const std::string *text = item.as_string();
        if (text == nullptr || text->empty())
            return std::unexpected(ManifestError(
                std::format("permissions.{} entries must be non-empty strings", key)));
        out->push_back(*text);
    }
    return {};
}

// 权限判定后的实际路径解析：相对 manifest base_dir 归一（weakly_canonical 解析已存在
// 前缀的符号链接——data/link -> ../secret 会被解析到前缀之外并拒绝），再做前缀校验。
// 注意：这是进程内策略检查；符号链接 TOCTOU 的硬兜底属 OS 沙箱（M7-b）。
std::expected<std::string, std::string> AuthorizePath(const PluginManifest &manifest,
                                                      const std::string &raw) {
    if (raw.empty()) return std::unexpected("empty path");
    fs::path path(raw);
    if (path.is_relative()) path = fs::path(manifest.base_dir) / path;
    std::error_code ec;
    const fs::path canonical = fs::weakly_canonical(path, ec);
    if (ec) return std::unexpected(std::format("cannot resolve {}: {}", raw, ec.message()));
    std::string resolved = canonical.string();
    if (!FsPathAllowed(manifest, resolved))
        return std::unexpected(
            std::format("permission denied: fs path outside allowlist: {}", raw));
    return resolved;
}

std::optional<std::string> StringParam(const JsonValue &params, std::string_view key) {
    const JsonValue *value = params.Find(key);
    if (value == nullptr) return std::nullopt;
    const std::string *text = value->as_string();
    return text != nullptr ? std::optional<std::string>(*text) : std::nullopt;
}

// ready 帧 "sandbox" 对象 → 类型化报表。字段缺失/类型不符一律按未生效处理：
// 这是可观测性数据，不参与任何安全判定。
SandboxLimitStatus ParseSandboxLimit(const JsonValue *value) {
    SandboxLimitStatus limit;
    if (value == nullptr || !value->is_object()) return limit;
    limit.target = static_cast<std::uint64_t>(value->GetInt64("target", 0));
    limit.applied = value->GetBool("applied", false);
    limit.error = value->GetString("error");
    return limit;
}

PluginSandboxReport ParseSandboxReport(const JsonValue &value) {
    PluginSandboxReport report;
    report.memory_mb = static_cast<std::uint64_t>(value.GetInt64("memoryMB", 0));
    report.wall_ms = static_cast<std::uint64_t>(value.GetInt64("wallMs", 0));
    if (const JsonValue *rlimits = value.Find("rlimits");
        rlimits != nullptr && rlimits->is_object()) {
        report.address_space = ParseSandboxLimit(rlimits->Find("addressSpace"));
        report.cpu = ParseSandboxLimit(rlimits->Find("cpuSeconds"));
        report.nofile = ParseSandboxLimit(rlimits->Find("nofile"));
        report.file_size = ParseSandboxLimit(rlimits->Find("fileSize"));
        report.processes = ParseSandboxLimit(rlimits->Find("nproc"));
        report.core_dump = ParseSandboxLimit(rlimits->Find("coreDump"));
    }
    if (const JsonValue *platform = value.Find("platform");
        platform != nullptr && platform->is_object()) {
        report.platform = platform->GetString("name");
        report.platform_applied = platform->GetBool("applied", false);
        report.platform_error = platform->GetString("error");
    }
    return report;
}

// ---- 子进程 spawn ----
struct SpawnedChild {
    pid_t pid = -1;
    int fd = -1;  // 父侧 socketpair 端
};

std::expected<SpawnedChild, PluginError> SpawnHost(const std::string &host_path,
                                                   const PluginManifest &manifest,
                                                   const std::string &entry_path) {
    int sv[2] = {-1, -1};
    if (::socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) {
        return std::unexpected(
            Error("ESPAWN", std::format("socketpair: {}", std::strerror(errno))));
    }
    std::string socket_error;
    if (!ConfigureIpcSocket(sv[0], &socket_error) || !ConfigureIpcSocket(sv[1], &socket_error)) {
        ::close(sv[0]);
        ::close(sv[1]);
        return std::unexpected(Error("ESPAWN", socket_error));
    }
    // 子端 sv[0] 将 dup2 到 fd 3 跨 exec 存活；清除其 CLOEXEC（macOS posix_spawn dup2
    // 继承源 fd 的 CLOEXEC，否则 fd 3 在 exec 后关闭 → 宿主 EBADF 早退 ELOAD）。
    {
        const int fl = ::fcntl(sv[0], F_GETFD);
        if (fl >= 0) ::fcntl(sv[0], F_SETFD, fl & ~FD_CLOEXEC);
    }

    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0) {
        ::close(sv[0]);
        ::close(sv[1]);
        return std::unexpected(Error("ESPAWN", "posix_spawn_file_actions_init failed"));
    }
    const int child_fd = sv[0];
    const int parent_fd = sv[1];
    int rc = 0;
    // 执行顺序敏感：先关 parent 端（可能与目标 fd 冲突），再 dup2 child → 3，
    // 最后关掉 child 原 fd（dup2 已清除新 fd 的 CLOEXEC）。
    if (parent_fd != kChildIpcFd) rc = posix_spawn_file_actions_addclose(&actions, parent_fd);
    if (rc == 0 && child_fd != kChildIpcFd)
        rc = posix_spawn_file_actions_adddup2(&actions, child_fd, kChildIpcFd);
    if (rc == 0 && child_fd != kChildIpcFd)
        rc = posix_spawn_file_actions_addclose(&actions, child_fd);
#ifdef POSIX_SPAWN_CLOEXEC_DEFAULT
    // macOS：除显式列出的 fd 外全部关闭，避免核心的会话/网络 fd 泄漏进不可信进程。
    // stderr 显式保留（宿主诊断输出）；插件的能力出口只有 IPC fd。
    if (rc == 0) rc = posix_spawn_file_actions_adddup2(&actions, STDERR_FILENO, STDERR_FILENO);
#endif

    posix_spawnattr_t attr;
    posix_spawnattr_init(&attr);
    // 不用 POSIX_SPAWN_CLOEXEC_DEFAULT：它会把 dup2 出的 IPC fd(3) 标记 close-on-exec，
    // exec 后宿主 fd 3 失效 → IPC EOF → 宿主早退（ELOAD）。IPC fd 须跨 exec 存活。

    std::vector<std::string> args;
    args.push_back(host_path);
    args.push_back(std::to_string(kChildIpcFd));
    args.push_back(entry_path);
    args.push_back("--memory-mb");
    args.push_back(std::to_string(manifest.memory_mb));
    args.push_back("--wall-ms");
    args.push_back(std::to_string(manifest.wall_ms));
    args.push_back("--plugin-id");
    args.push_back(manifest.id);
    std::vector<char *> argv;
    argv.reserve(args.size() + 1);
    for (auto &arg : args) argv.push_back(arg.data());
    argv.push_back(nullptr);

    pid_t pid = -1;
    if (rc == 0) rc = posix_spawn(&pid, host_path.c_str(), &actions, &attr, argv.data(), environ);
    posix_spawnattr_destroy(&attr);
    posix_spawn_file_actions_destroy(&actions);
    ::close(child_fd);  // 父进程不再需要子端

    if (rc != 0) {
        ::close(parent_fd);
        return std::unexpected(
            Error("ESPAWN", std::format("posix_spawn {}: {}", host_path, std::strerror(rc))));
    }
    return SpawnedChild{pid, parent_fd};
}

// ---- 在途核心 → 插件调用 ----
struct PendingCall {
    std::mutex mu;
    std::condition_variable cv;
    bool done = false;
    bool ok = false;
    std::string result_json = "null";
    std::string error;
};

// 单个插件宿主进程的句柄：IPC 服务端 + 生命周期 + 崩溃遏制。
class PluginInstance {
public:
    PluginInstance(PluginManifest manifest, pid_t pid, int fd, std::chrono::milliseconds stop_grace)
        : manifest_(std::move(manifest)), pid_(pid), fd_(fd), stop_grace_(stop_grace) {}

    ~PluginInstance() { Stop(); }
    PluginInstance(const PluginInstance &) = delete;
    PluginInstance &operator=(const PluginInstance &) = delete;

    [[nodiscard]] bool StartReader() {
        auto started = boundary::startThread([this](std::stop_token) { ReaderLoop(); });
        if (!started) return false;
        reader_ = std::move(*started);
        reader_started_.store(true, std::memory_order_relaxed);
        return true;
    }

    // 幂等停止：通知 shutdown → 关闭读端 →（reader）waitpid/SIGKILL 回收。
    void Stop() {
        std::scoped_lock stop_lock(stop_mu_);
        stopping_.store(true, std::memory_order_relaxed);
        if (alive_.load()) SendNotification("shutdown");
        {
            std::scoped_lock fd_lock(fd_mu_);
            if (fd_ >= 0) ::shutdown(fd_, SHUT_RDWR);
        }
        if (reader_.joinable()) {
            reader_.join();
        } else {
            ReapChild();  // reader 未启动（极端的线程创建失败）兜底回收
        }
        {
            std::scoped_lock fd_lock(fd_mu_);
            if (fd_ >= 0) {
                ::close(fd_);
                fd_ = -1;
            }
        }
        MarkDead("plugin unloaded");
    }

    [[nodiscard]] bool WaitReady(std::chrono::milliseconds timeout, std::string *error) {
        std::unique_lock lk(state_mu_);
        state_cv_.wait_for(lk, timeout, [this] { return ready_ || !alive_.load(); });
        if (ready_) return true;
        if (!alive_.load()) {
            *error = !load_error_.empty()
                         ? load_error_
                         : (!death_reason_.empty() ? death_reason_ : "plugin process exited");
            return false;
        }
        *error = "plugin load timed out";
        return false;
    }

    [[nodiscard]] bool alive() const { return alive_.load(std::memory_order_acquire); }

    [[nodiscard]] int exit_code() const {
        std::scoped_lock lk(state_mu_);
        return exit_code_;
    }

    [[nodiscard]] pid_t pid() const { return pid_; }
    [[nodiscard]] const PluginManifest &manifest() const { return manifest_; }

    [[nodiscard]] std::vector<PluginEvent> Events() const {
        std::scoped_lock lk(events_mu_);
        return events_;
    }

    // ready 帧上报的导出函数名（HandleNotification 填充；状态锁保护）。
    [[nodiscard]] std::vector<std::string> Exports() const {
        std::scoped_lock lk(state_mu_);
        return exports_;
    }

    [[nodiscard]] std::optional<PluginSandboxReport> sandbox_report() const {
        std::scoped_lock lk(state_mu_);
        return sandbox_report_;
    }

    [[nodiscard]] std::expected<std::string, PluginError> Call(std::string_view function,
                                                               std::string_view args_json,
                                                               std::chrono::milliseconds timeout) {
        if (function.empty())
            return std::unexpected(Error("EINVAL", "plugin call: empty function name"));
        if (!alive_.load()) return std::unexpected(Error("ECRASH", DeathReason()));
        auto args = JsonValue::Parse(args_json.empty() ? "[]" : args_json);
        if (!args || !args->is_array())
            return std::unexpected(Error("EINVAL", "plugin call: args must be a JSON array"));

        std::unique_lock call_lock(call_mu_, std::defer_lock);
        if (!call_lock.try_lock_for(timeout))
            return std::unexpected(Error("EBUSY", "plugin busy: another call is in flight"));
        if (!alive_.load()) return std::unexpected(Error("ECRASH", DeathReason()));

        auto pending = std::make_shared<PendingCall>();
        const auto call_id = static_cast<std::uint64_t>(next_id_.fetch_add(1));
        {
            std::scoped_lock lk(pending_mu_);
            pending_[call_id] = pending;
        }
        // 插入后复检：与 MarkDead 的 reject-all 竞争时，要么已被 reject，要么在此拒绝。
        if (!alive_.load()) {
            RemovePending(call_id);
            return std::unexpected(Error("ECRASH", DeathReason()));
        }

        JsonValue call_params;
        call_params.Set("name", JsonValue(std::string(function)));
        call_params.Set("args", std::move(*args));
        JsonValue frame;
        frame.Set("id", JsonValue(static_cast<double>(call_id)));
        frame.Set("method", JsonValue("call"));
        frame.Set("params", std::move(call_params));
        if (!WriteLocked(frame.Dump())) {
            RemovePending(call_id);
            return std::unexpected(Error("EIO", "plugin ipc write failed"));
        }

        std::unique_lock lk(pending->mu);
        const auto deadline = std::chrono::steady_clock::now() + timeout;
        if (!pending->cv.wait_until(lk, deadline, [&] { return pending->done; })) {
            lk.unlock();
            RemovePending(call_id);
            return std::unexpected(
                Error("ETIMEDOUT", std::format("plugin call timed out: {}", function)));
        }
        if (!pending->ok) return std::unexpected(Error("EPLUGIN", pending->error));
        return pending->result_json;
    }

private:
    // ---- reader 线程：IPC 帧入口 ----
    void ReaderLoop() {
        std::string frame;
        std::string error;
        for (;;) {
            const FrameStatus status = ReadFrame(fd_, &frame, &error);
            if (status != FrameStatus::Ok) {
                if (status == FrameStatus::Error && !error.empty()) {
                    std::scoped_lock lk(state_mu_);
                    if (!ready_ && load_error_.empty()) load_error_ = "plugin ipc error: " + error;
                }
                break;
            }
            if (!HandleFrame(frame)) {
                MarkDead("plugin protocol violation");
                break;
            }
            if (stopping_.load(std::memory_order_relaxed)) break;
        }
        // 无论正常卸载还是崩溃：先在途调用全部失败，再回收子进程（核心不等插件）。
        MarkDead(stopping_.load() ? "plugin stopped" : "plugin process exited");
        ReapChild();
    }

    bool HandleFrame(std::string_view text) {
        auto parsed = JsonValue::Parse(text);
        if (!parsed) {
            std::scoped_lock lk(state_mu_);
            if (load_error_.empty()) load_error_ = "plugin protocol error: " + parsed.error();
            state_cv_.notify_all();
            return false;
        }
        const JsonValue &frame = *parsed;
        if (!frame.is_object()) return false;
        const JsonValue *method = frame.Find("method");
        const JsonValue *id = frame.Find("id");
        if (method != nullptr && method->is_string()) {
            if (id != nullptr) {
                if (!id->is_number()) return false;
                ExecuteRequest(static_cast<std::uint64_t>(id->as_int64()), *method->as_string(),
                               frame.At("params"));
            } else {
                HandleNotification(*method->as_string(), frame.At("params"));
            }
            return true;
        }
        if (id != nullptr && id->is_number()) {
            const auto call_id = static_cast<std::uint64_t>(id->as_int64());
            if (const JsonValue *failure = frame.Find("error")) {
                CompletePending(call_id, false, "null",
                                failure->is_string() ? *failure->as_string() : failure->Dump());
            } else {
                const JsonValue *result = frame.Find("result");
                CompletePending(call_id, true, result != nullptr ? result->Dump() : "null", {});
            }
            return true;
        }
        return false;
    }

    void HandleNotification(std::string_view method, const JsonValue &params) {
        if (method == "ready") {
            {
                std::scoped_lock lk(state_mu_);
                ready_ = true;
                exports_.clear();
                if (const JsonValue *list = params.Find("exports");
                    list != nullptr && list->is_array()) {
                    for (const auto &item : *list->as_array()) {
                        if (const std::string *name = item.as_string()) exports_.push_back(*name);
                    }
                }
                sandbox_report_.reset();
                if (const JsonValue *sandbox = params.Find("sandbox");
                    sandbox != nullptr && sandbox->is_object()) {
                    sandbox_report_ = ParseSandboxReport(*sandbox);
                }
            }
            state_cv_.notify_all();
        } else if (method == "load_error") {
            {
                std::scoped_lock lk(state_mu_);
                load_error_ = params.GetString("message", "plugin load failed");
            }
            state_cv_.notify_all();
        }
        // 未知通知忽略：协议向前兼容。
    }

    // 插件能力请求：manifest 校验在可信核心侧执行，越权直接错误回包，不触碰 I/O。
    void ExecuteRequest(std::uint64_t id, std::string_view method, const JsonValue &params) {
        JsonValue result;
        std::string error;
        Dispatch(method, params, &result, &error);
        JsonValue response;
        response.Set("id", JsonValue(static_cast<double>(id)));
        if (error.empty()) {
            response.Set("result", std::move(result));
        } else {
            response.Set("error", JsonValue(std::move(error)));
        }
        if (!WriteLocked(response.Dump())) MarkDead("plugin ipc write failed");
    }

    void Dispatch(std::string_view method, const JsonValue &params, JsonValue *result,
                  std::string *error) {
        if (!CapabilityAllowed(manifest_, method)) {
            *error = std::format("permission denied: capability not allowed: {}", method);
            return;
        }

        if (method == "engine:fs.read_file") {
            const auto raw = StringParam(params, "path");
            if (!raw) {
                *error = "engine:fs.read_file: path (string) required";
                return;
            }
            const auto resolved = AuthorizePath(manifest_, *raw);
            if (!resolved) {
                *error = "engine:fs.read_file: " + resolved.error();
                return;
            }
            auto content = harness::fs::ReadFile(*resolved, params.GetInt64("offset", 0),
                                                 params.GetInt64("limit", 0));
            if (!content) {
                *error = "engine:fs.read_file: " + content.error();
                return;
            }
            *result = JsonValue(std::move(*content));
            return;
        }
        if (method == "engine:fs.write_file") {
            const auto raw = StringParam(params, "path");
            const auto content = StringParam(params, "content");
            if (!raw || !content) {
                *error = "engine:fs.write_file: path and content (strings) required";
                return;
            }
            const auto resolved = AuthorizePath(manifest_, *raw);
            if (!resolved) {
                *error = "engine:fs.write_file: " + resolved.error();
                return;
            }
            auto written = harness::fs::WriteFile(*resolved, *content);
            if (!written) {
                *error = "engine:fs.write_file: " + written.error();
                return;
            }
            *result = JsonValue(nullptr);
            return;
        }
        if (method == "engine:fs.exists") {
            const auto raw = StringParam(params, "path");
            if (!raw) {
                *error = "engine:fs.exists: path (string) required";
                return;
            }
            const auto resolved = AuthorizePath(manifest_, *raw);
            if (!resolved) {
                *error = "engine:fs.exists: " + resolved.error();
                return;
            }
            auto exists = harness::fs::Exists(*resolved);
            if (!exists) {
                *error = "engine:fs.exists: " + exists.error();
                return;
            }
            *result = JsonValue(*exists);
            return;
        }
        if (method == "engine:fs.list_dir") {
            const auto raw = StringParam(params, "path");
            if (!raw) {
                *error = "engine:fs.list_dir: path (string) required";
                return;
            }
            const auto resolved = AuthorizePath(manifest_, *raw);
            if (!resolved) {
                *error = "engine:fs.list_dir: " + resolved.error();
                return;
            }
            auto entries = harness::fs::ListDir(*resolved);
            if (!entries) {
                *error = "engine:fs.list_dir: " + entries.error();
                return;
            }
            JsonValue::Array array;
            array.reserve(entries->size());
            for (const auto &entry : *entries) {
                JsonValue item;
                item.Set("name", JsonValue(entry.name));
                item.Set("size", JsonValue(static_cast<double>(entry.info.size)));
                item.Set("mtimeMs", JsonValue(static_cast<double>(entry.info.mtime_ms)));
                item.Set("isDir", JsonValue(entry.info.is_dir));
                item.Set("isFile", JsonValue(entry.info.is_file));
                array.push_back(std::move(item));
            }
            *result = JsonValue(std::move(array));
            return;
        }
        if (method == "engine:runtime.log") {
            const std::string level = StringParam(params, "level").value_or("info");
            const std::string message = StringParam(params, "message").value_or("");
            std::fprintf(stderr, "[plugin:%s] %s: %s\n", manifest_.id.c_str(), level.c_str(),
                         message.c_str());
            *result = JsonValue(nullptr);
            return;
        }
        if (method == "engine:runtime.emit") {
            const auto type = StringParam(params, "type");
            if (!type || type->empty()) {
                *error = "engine:runtime.emit: type (string) required";
                return;
            }
            const JsonValue *payload = params.Find("payload");
            std::string payload_json = payload != nullptr ? payload->Dump() : "null";
            {
                std::scoped_lock lk(events_mu_);
                events_.push_back(PluginEvent{*type, std::move(payload_json)});
            }
            *result = JsonValue(nullptr);
            return;
        }
        // 网络能力（M7-c 落地 transport）先走同一策略闸门：域名不在 manifest 白名单
        // 直接拒绝；其余先明确未实现，避免插件把控制面错误误当成功。
        if (method.starts_with("engine:net.")) {
            std::string host = StringParam(params, "host").value_or("");
            if (host.empty()) host = StringParam(params, "domain").value_or("");
            if (host.empty() || !DomainAllowed(manifest_, host)) {
                *error = std::format("permission denied: net host not allowed: {}", host);
            } else {
                *error = std::format("capability not available: {}", method);
            }
            return;
        }
        *error = std::format("unknown capability: {}", method);
    }

    // ---- 写出 / pending 管理 ----
    [[nodiscard]] bool WriteLocked(std::string_view payload) {
        std::scoped_lock write_lock(write_mu_);
        std::scoped_lock fd_lock(fd_mu_);
        if (fd_ < 0) return false;
        std::string error;
        return WriteFrame(fd_, payload, &error);
    }

    void SendNotification(std::string_view method, JsonValue params = JsonValue(nullptr)) {
        JsonValue frame;
        frame.Set("method", JsonValue(std::string(method)));
        if (!params.is_null()) frame.Set("params", std::move(params));
        (void)WriteLocked(frame.Dump());
    }

    void CompletePending(std::uint64_t call_id, bool ok, std::string result_json,
                         std::string error) {
        std::shared_ptr<PendingCall> pending;
        {
            std::scoped_lock lk(pending_mu_);
            const auto it = pending_.find(call_id);
            if (it == pending_.end()) return;  // 迟到回包（调用已超时/丢弃）忽略
            pending = it->second;
            pending_.erase(it);
        }
        {
            std::scoped_lock lk(pending->mu);
            pending->done = true;
            pending->ok = ok;
            if (ok) {
                pending->result_json = std::move(result_json);
            } else {
                pending->error = std::move(error);
            }
        }
        pending->cv.notify_all();
    }

    void RemovePending(std::uint64_t call_id) {
        std::scoped_lock lk(pending_mu_);
        pending_.erase(call_id);
    }

    void RejectAllPending(const std::string &message) {
        std::vector<std::shared_ptr<PendingCall>> pending;
        {
            std::scoped_lock lk(pending_mu_);
            pending.reserve(pending_.size());
            for (auto &[id, call] : pending_) pending.push_back(std::move(call));
            pending_.clear();
        }
        for (auto &call : pending) {
            {
                std::scoped_lock lk(call->mu);
                call->done = true;
                call->ok = false;
                call->error = message;
            }
            call->cv.notify_all();
        }
    }

    void MarkDead(const std::string &message) {
        if (!alive_.exchange(false)) return;
        {
            std::scoped_lock lk(state_mu_);
            if (death_reason_.empty()) death_reason_ = message;
        }
        RejectAllPending(message);
        state_cv_.notify_all();
    }

    [[nodiscard]] std::string DeathReason() const {
        std::scoped_lock lk(state_mu_);
        if (!death_reason_.empty()) return death_reason_;
        if (!load_error_.empty()) return load_error_;
        return "plugin not running";
    }

    // 回收子进程：EOF 后给一段自行退出宽限，超时 SIGKILL；waitpid 立即 reap（无僵尸）。
    void ReapChild() {
        if (pid_ <= 0) return;
        if (reaped_.exchange(true)) return;
        int status = 0;
        bool reaped = false;
        const auto deadline = std::chrono::steady_clock::now() + stop_grace_;
        for (;;) {
            const pid_t result = ::waitpid(pid_, &status, WNOHANG);
            if (result == pid_) {
                reaped = true;
                break;
            }
            if (result < 0) {
                if (errno == EINTR) continue;
                reaped = (errno == ECHILD);
                break;
            }
            if (std::chrono::steady_clock::now() >= deadline) break;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        if (!reaped) {
            ::kill(pid_, SIGKILL);
            while (::waitpid(pid_, &status, 0) < 0 && errno == EINTR) {
            }
        }
        int code = -1;
        if (WIFEXITED(status)) {
            code = WEXITSTATUS(status);
        } else if (WIFSIGNALED(status)) {
            code = 128 + WTERMSIG(status);
        }
        {
            std::scoped_lock lk(state_mu_);
            exit_code_ = code;
        }
    }

    PluginManifest manifest_;
    pid_t pid_ = -1;
    int fd_ = -1;  // fd_mu_ 保护
    std::chrono::milliseconds stop_grace_;

    std::jthread reader_;
    std::atomic<bool> reader_started_{false};
    std::atomic<bool> reaped_{false};
    std::atomic<bool> stopping_{false};
    std::atomic<bool> alive_{true};
    std::mutex stop_mu_;
    std::mutex fd_mu_;
    std::mutex write_mu_;

    mutable std::mutex state_mu_;
    std::condition_variable state_cv_;
    bool ready_ = false;
    std::string load_error_;
    std::string death_reason_;
    int exit_code_ = -1;
    std::vector<std::string> exports_;
    std::optional<PluginSandboxReport> sandbox_report_;

    std::mutex pending_mu_;
    std::map<std::uint64_t, std::shared_ptr<PendingCall>> pending_;
    std::atomic<std::uint64_t> next_id_{1};

    std::timed_mutex call_mu_;

    mutable std::mutex events_mu_;
    std::vector<PluginEvent> events_;
};

}  // namespace

// ---- manifest / 策略 ----
std::expected<PluginManifest, PluginError> ParseManifest(std::string_view json,
                                                         const std::string &base_dir) {
    auto parsed = JsonValue::Parse(json);
    if (!parsed) return std::unexpected(ManifestError("invalid JSON: " + parsed.error()));
    const JsonValue &root = *parsed;
    if (!root.is_object()) return std::unexpected(ManifestError("root must be an object"));

    std::error_code ec;
    const fs::path canonical_base = fs::weakly_canonical(fs::path(base_dir), ec);
    if (ec)
        return std::unexpected(
            ManifestError(std::format("cannot resolve base dir {}: {}", base_dir, ec.message())));

    PluginManifest manifest;
    manifest.base_dir = StripTrailingSlashes(canonical_base.string());

    const JsonValue *id = root.Find("id");
    if (id == nullptr || !id->is_string() || id->as_string()->empty())
        return std::unexpected(ManifestError("id must be a non-empty string"));
    manifest.id = *id->as_string();
    if (manifest.id.size() > 128 ||
        !std::all_of(manifest.id.begin(), manifest.id.end(), ValidIdChar))
        return std::unexpected(ManifestError("id may only contain [A-Za-z0-9._-] (max 128 chars)"));

    if (const JsonValue *version = root.Find("version")) {
        if (!version->is_string())
            return std::unexpected(ManifestError("version must be a string"));
        manifest.version = *version->as_string();
    }
    if (const JsonValue *entry = root.Find("entry")) {
        if (!entry->is_string() || entry->as_string()->empty())
            return std::unexpected(ManifestError("entry must be a non-empty string"));
        manifest.entry = *entry->as_string();
    } else {
        manifest.entry = "index.js";
    }

    if (const JsonValue *permissions = root.Find("permissions")) {
        if (!permissions->is_object())
            return std::unexpected(ManifestError("permissions must be an object"));

        std::vector<std::string> fs_entries;
        auto fs_parsed = ParseStringArray(*permissions, "fs", &fs_entries);
        if (!fs_parsed) return std::unexpected(fs_parsed.error());
        for (const auto &raw : fs_entries) {
            fs::path path(raw);
            if (path.is_relative()) path = canonical_base / path;
            const fs::path canonical = fs::weakly_canonical(path, ec);
            if (ec)
                return std::unexpected(ManifestError(
                    std::format("permissions.fs: cannot resolve {}: {}", raw, ec.message())));
            std::string prefix = StripTrailingSlashes(canonical.string());
            if (prefix.empty())
                return std::unexpected(ManifestError("permissions.fs: empty prefix"));
            manifest.fs_prefixes.push_back(std::move(prefix));
        }

        std::vector<std::string> net_entries;
        auto net_parsed = ParseStringArray(*permissions, "net", &net_entries);
        if (!net_parsed) return std::unexpected(net_parsed.error());
        for (const auto &raw : net_entries) {
            std::string domain = LowerAscii(raw);
            while (!domain.empty() && domain.back() == '.') domain.pop_back();
            if (domain.empty() || !std::all_of(domain.begin(), domain.end(), ValidDomainChar))
                return std::unexpected(
                    ManifestError(std::format("permissions.net: invalid domain: {}", raw)));
            manifest.net_domains.push_back(std::move(domain));
        }

        std::vector<std::string> capabilities;
        auto caps_parsed = ParseStringArray(*permissions, "capabilities", &capabilities);
        if (!caps_parsed) return std::unexpected(caps_parsed.error());
        for (const auto &capability : capabilities) {
            if (!capability.starts_with("engine:") ||
                capability.find_first_of(" \t\r\n") != std::string::npos)
                return std::unexpected(ManifestError(
                    std::format("permissions.capabilities: invalid capability: {}", capability)));
            manifest.capabilities.push_back(capability);
        }
    }

    if (const JsonValue *quotas = root.Find("quotas")) {
        if (!quotas->is_object()) return std::unexpected(ManifestError("quotas must be an object"));
        if (const JsonValue *memory = quotas->Find("memoryMB")) {
            if (!memory->is_number())
                return std::unexpected(ManifestError("quotas.memoryMB must be a number"));
            const auto value = memory->as_int64(-1);
            if (value < 8 || value > 4096)
                return std::unexpected(ManifestError("quotas.memoryMB must be within [8, 4096]"));
            manifest.memory_mb = static_cast<std::uint64_t>(value);
        }
        if (const JsonValue *wall = quotas->Find("wallMs")) {
            if (!wall->is_number())
                return std::unexpected(ManifestError("quotas.wallMs must be a number"));
            const auto value = wall->as_int64(-1);
            if (value < 50 || value > 3600000)
                return std::unexpected(ManifestError("quotas.wallMs must be within [50, 3600000]"));
            manifest.wall_ms = static_cast<std::uint64_t>(value);
        }
    }
    return manifest;
}

bool CapabilityAllowed(const PluginManifest &manifest, std::string_view method) {
    for (const auto &capability : manifest.capabilities) {
        if (capability == method) return true;
        // 前缀通配：engine:fs.* 匹配 engine:fs. 下的所有方法。
        if (capability.size() > 2 && capability.ends_with(".*")) {
            const std::string_view prefix(capability.data(), capability.size() - 1);
            if (method.starts_with(prefix)) return true;
        }
    }
    return false;
}

bool FsPathAllowed(const PluginManifest &manifest, std::string_view canonical_path) {
    for (const auto &prefix : manifest.fs_prefixes) {
        if (prefix == "/") {
            if (!canonical_path.empty() && canonical_path.front() == '/') return true;
            continue;
        }
        if (canonical_path == prefix) return true;
        // 边界必须是路径分隔符：/data2 不得被 /data 前缀放行。
        if (canonical_path.size() > prefix.size() && canonical_path.starts_with(prefix) &&
            canonical_path[prefix.size()] == '/')
            return true;
    }
    return false;
}

bool DomainAllowed(const PluginManifest &manifest, std::string_view host) {
    std::string normalized = LowerAscii(std::string(host));
    while (!normalized.empty() && normalized.back() == '.') normalized.pop_back();
    for (const auto &domain : manifest.net_domains) {
        if (normalized == domain) return true;
        if (normalized.size() > domain.size() && normalized.ends_with(domain) &&
            normalized[normalized.size() - domain.size() - 1] == '.')
            return true;
    }
    return false;
}

// ---- PluginManager ----
struct PluginManager::Impl {
    explicit Impl(PluginManagerOptions opts) : options(std::move(opts)) {}

    [[nodiscard]] std::shared_ptr<PluginInstance> Find(std::string_view id) const {
        std::scoped_lock lk(mu);
        const auto it = plugins.find(id);
        return it == plugins.end() ? nullptr : it->second;
    }

    PluginManagerOptions options;
    mutable std::mutex mu;
    std::map<std::string, std::shared_ptr<PluginInstance>, std::less<>> plugins;
};

PluginManager::PluginManager(PluginManagerOptions options)
    : impl_(std::make_unique<Impl>(std::move(options))) {}

PluginManager::~PluginManager() { StopAll(); }

std::expected<std::string, PluginError> PluginManager::LoadPlugin(const std::string &manifest_path,
                                                                  const std::string &entry_path) {
    std::error_code ec;
    const fs::path manifest_abs = fs::weakly_canonical(fs::path(manifest_path), ec);
    if (ec)
        return std::unexpected(Error(
            "EINVAL", std::format("cannot resolve manifest {}: {}", manifest_path, ec.message())));
    auto text = ReadTextFile(manifest_abs.string(), kMaxManifestBytes);
    if (!text) return std::unexpected(text.error());
    auto manifest = ParseManifest(*text, manifest_abs.parent_path().string());
    if (!manifest) return std::unexpected(manifest.error());

    // 宿主可执行文件：选项优先，环境变量兜底（测试/嵌入方显式传路径）。
    std::string host_path = impl_->options.host_path;
    if (host_path.empty()) {
        if (const char *env = std::getenv("HARNESS_PLUGIN_HOST"); env != nullptr) host_path = env;
    }
    if (host_path.empty())
        return std::unexpected(Error(
            "EINVAL", "plugin host path not configured (options.host_path / HARNESS_PLUGIN_HOST)"));
    fs::path host_abs(host_path);
    if (host_abs.is_relative()) host_abs = fs::absolute(host_abs, ec);
    if (ec)
        return std::unexpected(Error(
            "ESPAWN", std::format("cannot resolve host path {}: {}", host_path, ec.message())));
    if (!fs::is_regular_file(host_abs, ec))
        return std::unexpected(Error("ESPAWN", "plugin host not found: " + host_abs.string()));

    // 入口：显式参数覆盖 manifest.entry；相对路径以 manifest 目录为根。
    std::string entry = entry_path.empty() ? manifest->entry : entry_path;
    if (entry.empty()) return std::unexpected(Error("EBADENTRY", "plugin entry not specified"));
    fs::path entry_path_abs(entry);
    if (entry_path_abs.is_relative())
        entry_path_abs = fs::path(manifest->base_dir) / entry_path_abs;
    // 源码加载硬约束（§15.6）：不可信插件禁止字节码（JS_ReadObject 等同执行任意代码）。
    if (LowerAscii(entry_path_abs.extension().string()) == ".qbc") {
        return std::unexpected(
            Error("EBADENTRY",
                  std::format("plugin entry must be JavaScript source; bytecode is rejected for "
                              "untrusted plugins: {}",
                              entry_path_abs.string())));
    }
    const fs::path entry_canonical = fs::weakly_canonical(entry_path_abs, ec);
    if (ec)
        return std::unexpected(Error(
            "EBADENTRY",
            std::format("cannot resolve entry {}: {}", entry_path_abs.string(), ec.message())));
    if (LowerAscii(entry_canonical.extension().string()) == ".qbc") {
        return std::unexpected(
            Error("EBADENTRY",
                  std::format("plugin entry must be JavaScript source; bytecode is rejected for "
                              "untrusted plugins: {}",
                              entry_canonical.string())));
    }
    if (!fs::is_regular_file(entry_canonical, ec))
        return std::unexpected(
            Error("EBADENTRY", "plugin entry not found: " + entry_canonical.string()));

    {
        std::scoped_lock lk(impl_->mu);
        if (impl_->plugins.contains(manifest->id))
            return std::unexpected(Error("EDUP", "plugin already loaded: " + manifest->id));
    }

    auto spawned = SpawnHost(host_abs.string(), *manifest, entry_canonical.string());
    if (!spawned) return std::unexpected(spawned.error());

    const std::string plugin_id = manifest->id;
    auto instance = std::make_shared<PluginInstance>(std::move(*manifest), spawned->pid,
                                                     spawned->fd, impl_->options.stop_grace);
    if (!instance->StartReader()) {
        instance->Stop();
        return std::unexpected(Error("ESPAWN", "cannot start plugin reader thread"));
    }
    std::string load_error;
    if (!instance->WaitReady(impl_->options.load_timeout, &load_error)) {
        instance->Stop();  // 失败路径：关闭 IPC + SIGKILL（如卡死）+ waitpid，无僵尸
        return std::unexpected(Error("ELOAD", load_error));
    }
    {
        std::scoped_lock lk(impl_->mu);
        if (impl_->plugins.contains(plugin_id)) {  // 并发加载同 id：保留先到者
            instance->Stop();
            return std::unexpected(Error("EDUP", "plugin already loaded: " + plugin_id));
        }
        impl_->plugins.emplace(plugin_id, std::move(instance));
    }
    return plugin_id;
}

bool PluginManager::UnloadPlugin(std::string_view id) {
    std::shared_ptr<PluginInstance> instance;
    {
        std::scoped_lock lk(impl_->mu);
        const auto it = impl_->plugins.find(id);
        if (it == impl_->plugins.end()) return false;
        instance = std::move(it->second);
        impl_->plugins.erase(it);
    }
    instance->Stop();
    return true;
}

void PluginManager::StopAll() {
    std::map<std::string, std::shared_ptr<PluginInstance>, std::less<>> local;
    {
        std::scoped_lock lk(impl_->mu);
        local.swap(impl_->plugins);
    }
    for (auto &[id, instance] : local) instance->Stop();
}

std::expected<std::string, PluginError> PluginManager::CallPlugin(
    std::string_view id, std::string_view function, std::string_view args_json,
    std::optional<std::chrono::milliseconds> timeout) {
    auto instance = impl_->Find(id);
    if (!instance) return std::unexpected(Error("ENOENT", "plugin not loaded: " + std::string(id)));
    return instance->Call(function, args_json, timeout.value_or(impl_->options.call_timeout));
}

bool PluginManager::Alive(std::string_view id) const {
    auto instance = impl_->Find(id);
    return instance != nullptr && instance->alive();
}

std::vector<std::string> PluginManager::PluginIds() const {
    std::scoped_lock lk(impl_->mu);
    std::vector<std::string> ids;
    ids.reserve(impl_->plugins.size());
    for (const auto &entry : impl_->plugins) ids.push_back(entry.first);
    return ids;
}

std::vector<std::string> PluginManager::Exports(std::string_view id) const {
    auto instance = impl_->Find(id);
    return instance ? instance->Exports() : std::vector<std::string>{};
}

std::optional<PluginManifest> PluginManager::ManifestOf(std::string_view id) const {
    auto instance = impl_->Find(id);
    if (!instance) return std::nullopt;
    return instance->manifest();
}

int PluginManager::ExitCode(std::string_view id) const {
    auto instance = impl_->Find(id);
    return instance ? instance->exit_code() : -1;
}

int PluginManager::ProcessId(std::string_view id) const {
    auto instance = impl_->Find(id);
    return instance ? static_cast<int>(instance->pid()) : -1;
}

std::vector<PluginEvent> PluginManager::Events(std::string_view id) const {
    auto instance = impl_->Find(id);
    return instance ? instance->Events() : std::vector<PluginEvent>{};
}

std::optional<PluginSandboxReport> PluginManager::SandboxReport(std::string_view id) const {
    auto instance = impl_->Find(id);
    return instance ? instance->sandbox_report() : std::nullopt;
}

std::size_t PluginManager::size() const {
    std::scoped_lock lk(impl_->mu);
    return impl_->plugins.size();
}

}  // namespace harness::plugin
