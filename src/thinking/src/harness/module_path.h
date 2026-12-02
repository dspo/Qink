// 文件模块路径归一（引擎 loader 与构建期 .qbc 编译器共用，保证编译期/运行期
// 归一结果逐字一致：字节码里内嵌的模块名要能被运行期模块缓存命中）。
//
// 约定与既有 Normalize 一致：绝对路径只做词法归一；相对说明符拼到 base 的目录后
// 词法归一（collapse `.` / `..`）。`engine:*` 由调用方先行处理。
#pragma once

#include <filesystem>
#include <string>
#include <string_view>

namespace harness {

inline std::string NormalizeModulePath(std::string_view base, std::string_view name) {
    namespace fs = std::filesystem;
    std::string n{name};
    if (!n.empty() && n.front() == '/') return fs::path(n).lexically_normal().string();
    std::string b{base};
    auto slash = b.find_last_of('/');
    std::string dir = (slash == std::string::npos) ? "." : b.substr(0, slash);
    return (fs::path(dir) / n).lexically_normal().string();
}

}  // namespace harness
