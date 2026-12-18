// GrantedStore 的 SQLite 机制层（两个 ExecutionWorld 共用；exec_world_local.cpp 与
// src/backend 的 SteerExecutionWorld 都经此实现 granted store 三方法）：
//   - 库打开：SQLITE_OPEN_READONLY/READWRITE|CREATE + busy_timeout 500ms（与
//     opencode CLI 的常驻连接共享库文件，等锁让步而非硬失败）；日志模式沿用库
//     首建者（上游 CLI 建 WAL 即 WAL），本层不改写 journal_mode。
//   - 行模型 = opencode v2 credential 表（上游事实，见 harness/granted_store.h 头注）。
//   - 库/表缺失：读 → 空条目（""，非错误——机器上没有 opencode 登录即无凭证）；
//     写 → 自动建库建表（INSERT 首行；v2 上游 drizzle 迁移对已存在的同构表幂等）。
#pragma once

#include <expected>
#include <string>
#include <string_view>

#include "harness/granted_store.h"

namespace harness::store {

/** key 字符集（integration id 形状：字母/数字/下划线/点/连字符）；非法 → 拒绝。 */
[[nodiscard]] bool ValidKey(std::string_view key);

/**
 * 读 key（integration_id）当前选中行的 value JSON 文本；库/表缺失或无行 → ""
 *（空条目，非错误）。选中行 = active 行优先（并列按 time_created 最新），否则
 * time_created 最新行。
 */
[[nodiscard]] std::expected<std::string, std::string> ReadEntry(const std::string &dbPath,
                                                                const std::string &key);

/**
 * 写 key 行：同 integration_id 已有行 → UPDATE value + 刷 time_updated（保留
 * label/active/时间戳首建值）；无行 → INSERT（id 新铸、label "default"、active=1
 * 并 UPDATE 同集成其余行 active=0）。valueJson 必须是 JSON 对象文本（形状翻译与
 * 校验归调用方；此处只做非空 + 顶层对象守卫）。
 */
[[nodiscard]] std::expected<void, std::string> WriteEntry(const std::string &dbPath,
                                                          const std::string &key,
                                                          std::string_view valueJson);

}  // namespace harness::store
