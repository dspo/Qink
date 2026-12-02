// OS 级插件宿主沙箱（M7-b，architecture.md §15.4）：宿主进程在加载任何不可信
// 源码之前对自身施加的硬防线。
//
// 分层：
//  - rlimits 是保证层：内存（RLIMIT_AS）、CPU（RLIMIT_CPU）、fd（RLIMIT_NOFILE）、
//    文件大小（RLIMIT_FSIZE）、子进程（RLIMIT_NPROC）、core dump（RLIMIT_CORE）。
//    单项不被平台支持时记录原因并继续（best-effort，绝不因此拒绝启动宿主）。
//  - 平台沙箱是增强层：macOS seatbelt（sandbox_init，deny default）、Linux
//    seccomp-bpf 系统调用白名单 + landlock 只读文件系统。失败同样不致命。
//
// 报告（PluginSandboxReport）经宿主 ready 帧的 "sandbox" 字段自报给可信核心，
// 核心只做可观测性（PluginManager::SandboxReport），不依赖沙箱存在。
#pragma once

#include <cstdint>
#include <string>

#include "harness/plugin/json_wire.h"

namespace harness::plugin {

// 单项 rlimit 的落地结果。applied=true 时 target 是 setrlimit 之后回读确认的生效值；
// applied=false 时 target 仍是期望值，error 记录原因（如 Darwin 不支持 finite
// RLIMIT_AS：setrlimit 直接 EINVAL）。
struct SandboxLimitStatus {
    std::uint64_t target = 0;
    bool applied = false;
    std::string error;
};

// 宿主自报的 OS 沙箱状态（JSON 形状见 sandbox.cpp ToJsonValue）。
struct PluginSandboxReport {
    std::uint64_t memory_mb = 0;
    std::uint64_t wall_ms = 0;
    SandboxLimitStatus address_space;  // RLIMIT_AS（字节）
    SandboxLimitStatus cpu;            // RLIMIT_CPU（秒）
    SandboxLimitStatus nofile;         // RLIMIT_NOFILE（个数）
    SandboxLimitStatus file_size;      // RLIMIT_FSIZE（字节）
    SandboxLimitStatus processes;      // RLIMIT_NPROC（个数）
    SandboxLimitStatus core_dump;      // RLIMIT_CORE（字节）
    std::string platform;              // "macos-seatbelt" / "linux-seccomp+landlock" / "none"
    bool platform_applied = false;
    std::string platform_error;  // 平台沙箱失败/降级原因（空 = 全部成功）

    // 序列化为 ready 帧的 "sandbox" 对象。
    [[nodiscard]] JsonValue ToJsonValue() const;
};

// 对当前进程施加 OS 沙箱。必须在加载/求值不可信源码之前调用；不得抛异常、不得因
// 单项失败退出进程。失败原因写 stderr（宿主诊断）并同时记录在返回值。
[[nodiscard]] PluginSandboxReport ApplySandbox(std::uint64_t memory_mb, std::uint64_t wall_ms);

}  // namespace harness::plugin
