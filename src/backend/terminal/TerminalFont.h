#pragma once

#include <QFont>

// 集成终端字体（docs/terminal-architecture.md §6.2，#8）：Otty Paper 的有效
// 终端字体事实是 JetBrains Mono（回退 Menlo / monospace）、13 逻辑像素、
// regular 400 / bold 700 / italic 由 Italic 实例。字体文件从 JetBrains 官方
// 发布随包内嵌（theme/assets/fonts/jetbrains-mono，OFL-1.1），运行期经
// QFontDatabase::addApplicationFont 注册一次；注册失败（资源缺失/平台拒绝）
// 时 family 回退链自然落到 Menlo / monospace，终端仍可用。
namespace TerminalFont {

// Paper 有效字号（逻辑像素，无配置入口——#8 定案）。注意不是点制：渲染层
// 按 devicePixelRatio 折算设备像素，13 在 1× / 2× 屏上观感一致。
inline constexpr qreal kDefaultPixelSize = 13.0;

// 注册内嵌四静态字面（Regular / Bold / Italic / BoldItalic）。线程安全、
// 幂等；GUI 线程的任意调用点（TerminalItem 初始化/重配）触发即可。
void ensureRegistered();

// 内嵌字面是否注册成功（诊断/测试断言；false 表示已回落系统等宽字体）。
bool bundledRegistered();

// 终端基础字体：family 链 JetBrains Mono → Menlo → monospace，字号按逻辑
// 像素（kDefaultPixelSize = Paper 有效值）。返回的 QFont 带 pixelSize，
// GlyphAtlas 据此按 DPR 换算设备像素后定字形变体。
QFont create(qreal logicalPixelSize);

}  // namespace TerminalFont
