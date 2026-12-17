// 交付态字节码容器（.qbc）。architecture.md §7.3 / §8.2。
//
// 布局（小端，固定 16 字节头 + QuickJS 原始字节码）：
//   offset 0  : magic "QBC1"（4 字节）
//   offset 4  : abi_version（uint32，quickjs-ng 版本 major<<16 | minor<<8 | patch）
//   offset 8  : payload_len（uint32，JS_WriteObject 输出的字节数）
//   offset 12 : payload_checksum（uint32，FNV-1a；仅损坏检测，非安全校验）
//   offset 16 : payload（JS_WriteObject 输出，直接喂 JS_ReadObject）
//
// 版本绑定：QuickJS 字节码格式不跨版本兼容（internal BC_VERSION + atom 常量表），
// 因此头里显式记录构建时 quickjs-ng 版本；引擎加载时先比 ABI 再 JS_ReadObject
// （后者自身还会校验 BC_VERSION / 内部 checksum，失败抛可捕获 SyntaxError）。
// 引擎升级（quickjs-ng tag 变更）必须重编全部业务字节码，CI 联合发布（§7.3）。
//
// 安全边界：JS_ReadObject 不校验恶意字节码，加载 .qbc 等同执行任意代码。
// 本容器只允许**可信第一方**交付物；第三方插件必须源码加载并走沙箱（§15）。
#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "quickjs.h"

namespace harness::qbc {

inline constexpr std::string_view kMagic = "QBC1";
inline constexpr std::size_t kHeaderSize = 16;

// 构建时引擎字节码 ABI（quickjs-ng 版本号）。helper 与引擎共用此值。
constexpr std::uint32_t AbiVersion() {
    return (static_cast<std::uint32_t>(QJS_VERSION_MAJOR) << 16) |
           (static_cast<std::uint32_t>(QJS_VERSION_MINOR) << 8) |
           static_cast<std::uint32_t>(QJS_VERSION_PATCH);
}

inline std::string AbiString() {
    return std::to_string(QJS_VERSION_MAJOR) + "." + std::to_string(QJS_VERSION_MINOR) + "." +
           std::to_string(QJS_VERSION_PATCH);
}

// 交付态入口/模块约定：以 .qbc 结尾即字节码文件，否则为 .js 源码。
inline bool IsBytecodePath(std::string_view path) { return path.ends_with(".qbc"); }
inline bool IsSourcePath(std::string_view path) { return path.ends_with(".js"); }

// "../../a.js" → "../../a.qbc"（交付态按模块名映射同目录字节码，模块身份仍是 .js 名）。
inline std::string BytecodePathFor(std::string_view source_path) {
    std::string out{source_path};
    out.replace(out.size() - 3, 3, ".qbc");
    return out;
}

// FNV-1a 32-bit：可信第一方字节码的损坏检测，不承担防篡改职责。
inline std::uint32_t Checksum(std::span<const std::uint8_t> data) {
    std::uint32_t h = 2166136261u;
    for (std::uint8_t b : data) {
        h ^= b;
        h *= 16777619u;
    }
    return h;
}

namespace detail {

inline std::uint32_t ReadU32(std::span<const std::uint8_t> data, std::size_t off) {
    return static_cast<std::uint32_t>(data[off]) |
           (static_cast<std::uint32_t>(data[off + 1]) << 8) |
           (static_cast<std::uint32_t>(data[off + 2]) << 16) |
           (static_cast<std::uint32_t>(data[off + 3]) << 24);
}

inline void WriteU32(std::span<std::uint8_t> data, std::size_t off, std::uint32_t v) {
    data[off] = static_cast<std::uint8_t>(v);
    data[off + 1] = static_cast<std::uint8_t>(v >> 8);
    data[off + 2] = static_cast<std::uint8_t>(v >> 16);
    data[off + 3] = static_cast<std::uint8_t>(v >> 24);
}

inline std::string AbiDisplay(std::uint32_t abi) {
    return std::to_string((abi >> 16) & 0xFFFF) + "." + std::to_string((abi >> 8) & 0xFF) + "." +
           std::to_string(abi & 0xFF);
}

}  // namespace detail

// payload → 完整 .qbc 文件字节（构建期 helper 使用）。
[[nodiscard]] inline std::vector<std::uint8_t> Wrap(std::span<const std::uint8_t> payload) {
    std::vector<std::uint8_t> out(kHeaderSize + payload.size());
    std::copy(kMagic.begin(), kMagic.end(), out.begin());
    detail::WriteU32(out, 4, AbiVersion());
    detail::WriteU32(out, 8, static_cast<std::uint32_t>(payload.size()));
    detail::WriteU32(out, 12, Checksum(payload));
    std::copy(payload.begin(), payload.end(),
              out.begin() + static_cast<std::ptrdiff_t>(kHeaderSize));
    return out;
}

// .qbc 文件字节 → 原始字节码 payload（引擎加载期使用）。
// 失败返回可读错误（调用方转成可捕获 JS 异常）：容器/ABI/长度/checksum 任一不符即拒绝。
[[nodiscard]] inline std::expected<std::span<const std::uint8_t>, std::string> Unwrap(
    std::span<const std::uint8_t> file_bytes) {
    if (file_bytes.size() < kHeaderSize) {
        return std::unexpected("not a harness bytecode file: truncated header (" +
                               std::to_string(file_bytes.size()) + " bytes)");
    }
    if (!std::equal(kMagic.begin(), kMagic.end(), file_bytes.begin())) {
        return std::unexpected("not a harness bytecode file: bad magic (expected QBC1)");
    }
    const std::uint32_t abi = detail::ReadU32(file_bytes, 4);
    const std::uint32_t payload_len = detail::ReadU32(file_bytes, 8);
    const std::uint32_t checksum = detail::ReadU32(file_bytes, 12);
    if (abi != AbiVersion()) {
        return std::unexpected("bytecode ABI mismatch: file built for quickjs-ng " +
                               detail::AbiDisplay(abi) + ", engine is " + AbiString() +
                               " (rebuild the .qbc bundle with the current engine; "
                               "quickjs bytecode is not forward/backward compatible)");
    }
    if (payload_len != file_bytes.size() - kHeaderSize) {
        return std::unexpected("corrupt bytecode: payload length mismatch (header " +
                               std::to_string(payload_len) + ", actual " +
                               std::to_string(file_bytes.size() - kHeaderSize) + ")");
    }
    auto payload = file_bytes.subspan(kHeaderSize);
    if (Checksum(payload) != checksum) {
        return std::unexpected("corrupt bytecode: checksum mismatch");
    }
    return payload;
}

}  // namespace harness::qbc
