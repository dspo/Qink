// 会话级宿主授予凭证库（host-granted credential store）——独立小头：SessionOptions
//（harness.h）与 ExecutionWorld（exec_world.h）共用 GrantedStore 值类型，拆分理由同
// granted_file.h（exec_world.h 不得拖入 io 层接口）。
#pragma once

#include <cstdint>
#include <string>

namespace harness {

// 授予型 SQLite 凭证库（第一消费方：opencode v2 凭证库 opencode.db，凭证原生互通
// ——读写与 opencode CLI 共享同一 SQLite credential 表，不做旁路文件）。业务凭证
// 模块经 engine:granted 的 readStore(name, key) / writeStore(name, key, value) 读写：
//   key   = 集成 id（opencode：provider 键同形，"opencode-go" / "opencode"）
//   value = 行 value 列的 JSON 文本（上游 union：oauth | key | external；形状翻译
//           归业务 auth_store——机制层不解释 value）
// 行模型（表 credential，上游 v2 事实）：
//   id("cred_"+可排序后缀) integration_id label value connector_id method_id
//   active time_created(ms) time_updated(ms)
// 读 = 该 integration 的 active 行优先（无 active 行取 time_created 最新）行 value；
// 写 = 同 integration 已有行 UPDATE value（保留 label/时间戳首建值，刷 time_updated），
// 否则 INSERT（active=1 并去活同集成其余行）。mode 语义同 GrantedFile。
struct GrantedStore {
    // 授予模式：kReadOnly 只读（写请求一律拒绝——保住「宿主侧只读授予」不变式）；
    // kReadWrite 读 + 行级 upsert（写进 opencode CLI 同款 credential 表）。
    enum class Mode : std::uint8_t { kReadOnly, kReadWrite };
    std::string name;  // 业务寻址名（engine:granted readStore/writeStore 首参）
    std::string path;  // SQLite 数据库文件绝对路径（world 入口 canonicalize）
    Mode mode = Mode::kReadOnly;
};

}  // namespace harness
