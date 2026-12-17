// 视图装饰原语（QM-003/QM-005）：范围 mark、行背景、gutter 标记、inlay hint、
// inline/block widget，按 source id 管理（诊断、搜索、diff、inlay hints 等由
// 消费方提供数据，本层只负责测量/绘制/命中与共存）。
#pragma once

#include <QColor>
#include <QRectF>
#include <QString>

#include <functional>
#include <vector>

namespace quickmirror::view {

enum class MarkStyle
{
    Background,    // 范围背景色（半透明）
    Underline,     // 实线下划线
    WavyUnderline, // 波浪线（诊断用）
    Foreground,    // 覆盖文本前景色（外部语法高亮等；不改变布局/文档）
};

struct MarkDecoration
{
    int from = 0; // UTF-16 文档坐标，[from, to)
    int to = 0;
    QColor color;
    MarkStyle style = MarkStyle::Background;
};

struct LineDecoration
{
    int line = 0; // 0-based 文档行
    QColor background;
};

enum class GutterMarkKind
{
    Error,
    Warning,
    Info,
};

struct GutterDecoration
{
    int line = 0; // 0-based 文档行
    QColor color;
    GutterMarkKind kind = GutterMarkKind::Info;
};

// Inlay hint（QM-005）：在文档位置 pos 处插入一段只读文本（不进入文档、
// 不参与光标/选区编辑；布局与命中把它当作只读占位）。padding 用半角空格
// 预留视觉间距；onClick 为点击命中回调（可空）。
struct InlayDecoration
{
    int pos = 0; // UTF-16 文档坐标
    QString text;
    QColor color = QColor(110, 110, 110);
    QColor background; // 无效 = 透明
    bool paddingLeft = false;
    bool paddingRight = false;
    std::function<void()> onClick;
};

// 通用 widget 装饰（QM-005）：inline widget 贴在 pos 处；block widget 占整行
// 宽度并画在所在文档行下方。width/height <= 0 时按文本自然尺寸/行高推导。
// 只读覆盖层：不进入文档与 undo；点击命中时触发 onClick 并消费事件。
struct WidgetDecoration
{
    int pos = 0; // UTF-16 文档坐标
    QString text;
    QColor color = QColor(31, 31, 31);
    QColor background = QColor(240, 240, 240);
    qreal width = 0.0;
    qreal height = 0.0;
    bool block = false;
    std::function<void()> onClick;
};

// 单个 source 的完整装饰集；set*Decorations 只替换对应类别。
struct DecorationSet
{
    std::vector<MarkDecoration> marks;
    std::vector<LineDecoration> lines;
    std::vector<GutterDecoration> gutter;
    std::vector<InlayDecoration> inlays;
    std::vector<WidgetDecoration> widgets;
    // 源间优先级：数值大者后绘制（覆盖在上）；相同优先级按 source id 字典序，
    // 保证合并缓存与渲染顺序跨平台确定（QM-BASE-2）。
    int priority = 0;
};

// 渲染探针用：一条已着色的矩形（视口坐标，与场景几何同源）。
struct ColoredRect
{
    QRectF rect;
    QColor color;
    QString
        kind; // "line" / "mark-background" / "mark-underline" / "gutter" / "inlay" / "widget" / "widget-block"
};

} // namespace quickmirror::view
