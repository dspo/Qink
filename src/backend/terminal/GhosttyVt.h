#pragma once

// libghostty-vt C 头统一入口。
//
// 1.4.0 的 C 句柄 typedef 叫 `GhosttyTerminal`，而本仓库按设计文档提供同名
// C++ RAII 封装类 `GhosttyTerminal` 与 `VtCore` 等。C 头没有命名空间，二者
// 会在全局作用域冲突。这里仅在包含 C 头期间把该 typedef 改名为
// `GhosttyTerminalRaw`（预处理器按 token 替换，不影响 `GhosttyTerminalModeConfig`
// / `GhosttyTerminalResizeWindow` / `ghostty_terminal_*` 等名字），随后还原
// `GhosttyTerminal` 留给我们的 C++ 类。所有终端代码必须经本头包含 ghostty
// 头（不要直接 include <ghostty/vt/terminal.h>），以保证 typedef 改名一致。

#pragma push_macro("emit")
#undef emit
#define GhosttyTerminal GhosttyTerminalRaw
extern "C" {
#include <ghostty/vt/allocator.h>
#include <ghostty/vt/color.h>
#include <ghostty/vt/color_scheme.h>
#include <ghostty/vt/device.h>
#include <ghostty/vt/focus.h>
#include <ghostty/vt/formatter.h>
#include <ghostty/vt/grid_ref.h>
#include <ghostty/vt/grid_ref_tracked.h>
#include <ghostty/vt/io.h>
#include <ghostty/vt/key.h>
#include <ghostty/vt/modes.h>
#include <ghostty/vt/mouse.h>
#include <ghostty/vt/osc.h>
#include <ghostty/vt/paste.h>
#include <ghostty/vt/point.h>
#include <ghostty/vt/render.h>
#include <ghostty/vt/screen.h>
#include <ghostty/vt/search.h>
#include <ghostty/vt/selection.h>
#include <ghostty/vt/sgr.h>
#include <ghostty/vt/size_report.h>
#include <ghostty/vt/snapshot.h>
#include <ghostty/vt/style.h>
#include <ghostty/vt/terminal.h>
}  // extern "C"
#undef GhosttyTerminal
#pragma pop_macro("emit")
