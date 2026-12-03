#pragma once

#include <QString>

#include <functional>

class QObject;

// 终端身份探针（docs/terminal-architecture.md §4.7）：TERM 与 terminfo 自管理。
//
// 动机：TERM=xterm-256color 是「哪里都装了」的保守值，但下游按 TERM 查能力
// 表——Ghostty 的 extended keys（kitty 协议 flag）等新能力在 xterm-256color
// 里查不到，声明出来也没人信。正解是承认身份：TERM=xterm-ghostty（Ghostty
// 上游 Config.zig 的默认值），配套 terminfo 本地自管理——宿主多半没装
// xterm-ghostty 条目，应用自带 vendored 源（third_party/ghostty-vt/terminfo/，
// ncurses 上游提取）以 tic -x 装进用户 terminfo 目录（tic 缺省落 ~/.terminfo）。
//
// 解析序（仅 Unix；Windows 无 Ghostty 先例，恒 xterm-256color）：
//   1. `infocmp -x xterm-ghostty` 成功 → 直接用（本机已装）；
//   2. 失败 → `tic -x` 安装 vendored 源 → 再探；成功 → 用 xterm-ghostty；
//   3. tic 缺失/失败/超时 → 回退 xterm-256color（现状值，保守兜底）。
// 结果进程内缓存；term() 同步读缓存（未解析完时即回退值），异步解析经
// ensureResolved()（真实终端路径在起 shell 前等待它，warmUp() 在应用启动
// 预热）。探针子进程不可信输入为零（tic 输入是 vendored 源），超时一律杀。
namespace TermProfile {

// 保守回退值（探针未完成/失败时的 TERM；§4.7 旧默认）
QString fallbackTerm();

// 当前进程内缓存值。未解析完（或解析失败）= fallbackTerm()；同步、不阻塞，
// Pty::start 每次用它盖写 TERM
QString term();

// 异步确保「已解析完」（进程内仅第一次真正跑探针；已就绪/已失败时下一拍
// 直接回调）。receiver 提供回调上下文：销毁即自动断开。onDone 不带参——
// 完成后用 term() 读结果
void ensureResolved(QObject *receiver, const std::function<void()> &onDone);

// 应用启动预热：发起解析（结果落缓存），不等它。首个终端 start 前多半已就绪
void warmUp();

} // namespace TermProfile
