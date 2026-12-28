#pragma once

#include <QByteArray>
#include <QList>
#include <QVariant>
#include <expected>

// Piano sidecar 线协议的 op 应用器（docs/piano-protocol.md §6，Chord op 原样）。
//
// 纯 C++ 无 QObject：把换行 JSON 帧里的 `{ "event": "view", "ops": [...] }`
// 增量应用到宿主持有的 QVariant 视图树上（QVariantMap/QVariantList，数字保持
// double——条目 id 最大 2^53，从不当数组下标用；路径里的数字段才按下标解释）。
//
// 语义基准是 chord 1.12.0 的 apply（@earendil-works/chord，pi-durable 同版）：
//  - ["r", value]                      整体替换
//  - ["s", path, value]                赋值（缺失中间对象造空 map；数组下标越界报错）
//  - ["d", path]                       删除（缺失键 no-op；数组下标越界报错）
//  - ["a", path, string]               字符串追加（缺失视作空串再设；现值非串报错）
//  - ["t", path, number]               双模：现值是字符串按 chord 截断（丢前 n 个
//                                      UTF-16 单元）；现值是数字按累加；缺失按 0
//                                      累加再设。n 须为非负整数（chord 校验同款）。
//                                      注意：docs/piano-protocol.md 把 t 记作「数值
//                                      累加」，与 chord 1.12.0 实际发出的字符串截断
//                                      不一致，这里两种现值都覆盖（见 piano_wire_test）。
//  - ["p", path, index, removeCount, values[]]
//                                      数组拼接：index 可等于长度（追加），
//                                      removeCount 超出部分按 JS splice 钳制
//  - ["m", path, permutation[]]        重排：new[i] = old[permutation[i]]，
//                                      permutation 须为 0..n-1 的双射
//
// 严格性：tag / 元数 / 载荷类型不对一律报错，绝不崩溃；未知 tag 报错（chord 同款
// ——静默跳过会让新生产者的 op 无声消失）。

namespace steer::piano {

// 短码错误（枚举值与 PianoWireFailure.path 一起给出失败定位）。
enum class PianoWireError {
    BadOp,     // op 不是非空数组（或 tag 不是字符串）
    BadTag,    // 未知动词
    BadArity,  // 动词元数不对
    BadPayload,  // 载荷类型不对：path 不是数组 / a 值不是串 / p 的 items 不是数组 / t 的 n 不是非负整数
    BadPath,          // 路径不可解析：中间节点是标量 / 目标容器类型不符 / s·d·a·t 空路径
    IndexOutOfRange,  // 数组下标越界：写入超过「末尾后一位」/ 删除越界 / 中间下标无元素
    BadPermutation,   // m 的 permutation 不是 0..n-1 的双射（或长度不符）
    JsonParse,        // payload JSON 解析失败（仅 parseJsonPayload 使用）
};

// 失败明细：短码 + 出错时的完整路径（r / tag / 元数 / 解析类错误没有路径，为空）；
// opIndex 是批内出错 op 的下标（单条 applyOp / 解析类失败为 -1）。
struct PianoWireFailure {
    PianoWireError code = PianoWireError::BadOp;
    QVariantList path;
    int opIndex = -1;
};

// 错误码的稳定名字（日志 / 诊断用；与枚举同名）。
[[nodiscard]] const char *pianoWireErrorName(PianoWireError code) noexcept;

// 应用一条 op 到视图树。root 为输入输出（指针形式：仓库规约禁止非 const 引用参数）。
[[nodiscard]] std::expected<void, PianoWireFailure> applyOp(QVariant *root, const QVariantList &op);

// 顺序应用一批 ops；首条出错即短路，树保持出错前的状态（失败明细带该 op 的下标）。
[[nodiscard]] std::expected<void, PianoWireFailure> applyOps(QVariant *root,
                                                             const QVariantList &ops);

// payload JSON → QVariant 树：QJsonDocument → QVariantMap / QVariantList，
// 数字保持 double（2^53 内整数无精度损失）。空载荷 / 坏 JSON 返回 JsonParse。
[[nodiscard]] std::expected<QVariant, PianoWireError> parseJsonPayload(const QByteArray &payload);

}  // namespace steer::piano
