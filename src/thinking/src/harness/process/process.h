// 通用 shell 执行原语（M2-c）：ExecutionEnv 机制层的进程面（seam 形状移植自自有仓库
//  -harness core/env.rs exec_at）。纯机制，无业务语义。
// 契约：/bin/sh -c 运行命令；子进程 setsid 成独立进程组（pgid == pid，整组可杀）；
// 父侧 poll 并发排空 stdout/stderr 双管道（防写端满缓冲死锁）；deadline 到点
// kill(-pgid, SIGKILL) 整组（含后台孙进程）并 reap（无僵尸）。
// M8-b Sandbox 访问模式：ExecOptions::writable_roots 有值时，子进程在 exec 前被套上
// 平台写围栏（macOS seatbelt profile：file-write* 只放行 roots 子树；Linux landlock：
// 只 handle 写类权利并给 roots 建规则）。读/执行面不约束；Full Access（无值）不施加。
// 平台围栏不可用 → 返回错误（fail-closed，由业务层报为工具错误），绝不静默放行。
// M13-a 取消：ExecOptions::abort_flag（共享 AbortState）置位后整组 SIGKILL（与超时同
// 路径）并 reap，结果 aborted=true（JS 层 reject AbortError）。
// 接口：std::expected；RAII（Fd / TreeKillGuard）杜绝 fd 泄漏、失控进程组与僵尸。
#pragma once

#include "harness/abort.h"

#include <chrono>
#include <cstddef>
#include <expected>
#include <optional>
#include <string>
#include <vector>

namespace harness::process {

// 单流输出上限（bound memory：超限继续排空管道防子进程写阻塞，但不再积累）。
inline constexpr std::size_t kMaxOutputBytes = 10 * 1024 * 1024;

// 单次 shell 执行结果（ CommandResult 形状 + timedOut）。
// 字段名避开 stdout/stderr 宏（<cstdio>）；JS 绑定层映射为 stdout/stderr/exitCode/timedOut。
struct ExecResult {
    std::string out;
    std::string err;
    int exit_code = 0;  // WEXITSTATUS；信号终止 → 128+signum（shell 惯例）；无法判定 → -1
    bool timed_out = false;
    // 被取消（AbortSignal 置位，M13-a）而整组 SIGKILL：true（exit_code 通常 128+SIGKILL）。
    bool aborted = false;
};

// 执行选项。cwd 空 = 继承进程 cwd；timeout 缺省 120000ms（与  bash 默认一致）。
struct ExecOptions {
    std::string cwd;
    std::chrono::milliseconds timeout{120000};
    // Sandbox 写围栏（M8-b）：有值 = 子进程写权限只放行这些根（含子树），
    // 空表 = 全盘禁写（fail-closed）；无值 = Full Access 不约束（既有行为）。
    std::optional<std::vector<std::string>> writable_roots;
    // 取消标志（M13-a）：非空且置位 → 整组 SIGKILL（与超时同路径，进程组一并回收），
    // 结果 aborted=true。多个 exec 可共享同一 AbortState（同一信号取消全部在途工作）。
    AbortStatePtr abort_flag;
};

// 运行 /bin/sh -c <command>：fork + setsid + dup2 管道；父侧 poll 双管道并发排空 +
// deadline kill 整组 + waitpid reap。spawn 失败（cwd 不是目录 / pipe / fork）→ 错误；
// exec(2) 失败 → 子进程向 stderr 写 errno 诊断并以 127 退出（shell 语义）。
// writable_roots 有值而平台 confinement 不可用时 → 错误（不产子进程）。
// abort_flag 已置位 → 不产子进程直接返回 aborted=true；等待期间置位 → 整组 SIGKILL +
// reap 后返回 aborted=true（与 timeout 同路径，二者互斥标记）。
[[nodiscard]] std::expected<ExecResult, std::string> Exec(const std::string& command,
                                                          const ExecOptions& options = {});

// 平台写围栏是否可用：macOS = /usr/bin/sandbox-exec 可执行；Linux = landlock ABI >= 1。
// 其他平台恒 false（Sandbox 模式的带 roots exec 会 fail-closed）。
[[nodiscard]] bool SandboxConfinementAvailable();

}  // namespace harness::process
