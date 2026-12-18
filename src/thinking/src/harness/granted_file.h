// 会话级宿主授予文件（host-granted files）——独立小头：SessionOptions（harness.h）
// 与 ExecutionWorld（exec_world.h）共用 GrantedFile，但 harness.h 不应拖入 world
// 接口（exec_world.h → io/fs_ops.h 的 harness::fs 会与消费方的全局 fs 别名/using
// namespace harness 撞名）。故本头只含值类型，两侧各自 include。
#pragma once

#include <cstdint>
#include <string>

namespace harness {

// 宿主在开会话时声明一份精确文件清单（绝对路径 + ro/rw 模式），业务凭证模块经
// 独立能力面 engine:granted 读写这些文件（与 engine:fs 分离：模型工具不 import
// engine:granted，经 engine:fs 读 granted 路径仍须被围栏拒绝）。第一消费方：
// provider 凭证文件（rw）与只读外部配置（ro）。
// 授予是「精确文件」而非目录：不适用逐分量前缀，canonical 后整路径相等才放行；
// 目录路径拒绝授予（防把整棵宿主树开进能力面）。
struct GrantedFile {
    // 授予模式：kReadOnly 只读（写请求一律拒绝——保住「宿主配置永不写」不变式）；
    // kReadWrite 读 + 原子写（同目录 temp+rename 替换，落盘权限 0600）。
    enum class Mode : std::uint8_t { kReadOnly, kReadWrite };
    std::string path;  // 精确文件绝对路径（world 在入口 canonicalize 后比对）
    Mode mode = Mode::kReadOnly;
};

}  // namespace harness