#pragma once

#include <QString>

namespace quickmirror {

// 编译期版本号，唯一来源是根 CMakeLists 的 project(VERSION)（编译定义注入）
[[nodiscard]] QString versionString();

// 运行时实际加载的 Qt 版本（qVersion()），可能与编译期链接的版本不同
[[nodiscard]] QString qtRuntimeVersionString();

} // namespace quickmirror
