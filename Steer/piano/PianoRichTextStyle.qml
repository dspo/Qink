pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Piano 对话面富文本的默认样式表（QTextDocument::setDefaultStyleSheet）。
// 作用：Markdown 的块表现（段落、引用、列表、表格、标题）由这里统一给，
// 不再各处散落 Qt 默认值。所有取值来自 Theme 令牌。
//
// 引擎能力边界（Qt 6.12 实测，见 .pi/artifacts 的探针记录）：
// - 块级格式没有边框属性：引用左侧竖线无法用 border-left 画，由宿主在引用块
//   背后单独画一条。
// - 列表缩进宽度固定 40px/级且 CSS 改不了：这里用 -qt-list-indent: 0 关掉，
//   再按 renderer 输出的深度 class（sd-l1 / sd-l2…）用 margin 给缩进——
//   顶层不缩进，嵌套每级缩两个等宽字符。
// - font-style: italic 对中文走仿射倾斜（伪斜体），字形本身无斜体面。
QtObject {
    // 段落：自身 margin 归零；段距由块间距（StreamMarkdown.blockSpacing）统一给
    readonly property string paragraph:
        "p { margin-top: 0px; margin-bottom: 0px; }"

    // 引用：左缩进 12px + 内边距 8px（给宿主画的竖线留位）；嵌套引用 Qt 自动再缩 12px。
    // 引擎限制：块级格式没有 border 属性，竖线不能用 border-left 画（见文件头）。
    readonly property string quote:
        "blockquote { margin-top: 0px; margin-bottom: 0px; margin-left: 12px;"
        + " margin-right: 0px; padding-left: 8px; }"

    // 列表：关掉 Qt 的固定 40px 缩进，改由本表按深度 class 给左距（sd-l1 / sd-l2…）。
    // 左距必须至少容下序号宽度：Qt 把列表标记画在正文左侧，-qt-list-indent:0 且
    // margin-left:0 时序号/圆点会溢到正文列外（思考块里两位数序号会越过左侧竖线）。
    // 顶层 20px（≈ pi-app 的 1.45em padding-inline-start），嵌套每级 +16px。
    readonly property string list:
        "ul, ol { -qt-list-indent: 0; margin-top: 2px; margin-bottom: 2px;"
        + " margin-left: 0px; padding-left: 0px; }"
        + "li { margin-top: 0px; margin-bottom: 0px; }"
        + "ul.sd-l1, ol.sd-l1 { margin-left: 20px; }"
        + "ul.sd-l2, ol.sd-l2 { margin-left: 36px; }"
        + "ul.sd-l3, ol.sd-l3 { margin-left: 52px; }"
        + "ul.sd-l4, ol.sd-l4 { margin-left: 68px; }"
        + "ul.sd-l5, ol.sd-l5 { margin-left: 84px; }"

    // 标题：紧凑字号与字重阶梯，上下留白
    readonly property string heading:
        "h1 { font-size: " + (Theme.uiLg + 4) + "px; font-weight: 600; margin: 8px 0 4px; }"
        + "h2 { font-size: " + (Theme.uiLg + 2) + "px; font-weight: 600; margin: 6px 0 3px; }"
        + "h3, h4, h5, h6 { font-size: " + Theme.uiLg + "px; font-weight: 600; margin: 5px 0 2px; }"

    // 表格（与 p4 的 sd-table 结构类配合）：表头底色与粗体、无竖线、仅行分隔线
    readonly property string table:
        "table.sd-table { border-collapse: collapse; border-style: none;"
        + " margin-top: 6px; margin-bottom: 6px; }"
        + "table.sd-table th.sd-th { border-top: none; border-left: none; border-right: none;"
        + " border-bottom: 1px solid " + Theme.line + "; background-color: " + Theme.muted + ";"
        + " font-weight: 600; padding: 6px 10px; }"
        + "table.sd-table td.sd-td { border-top: 1px solid " + Theme.line
        + "; border-left: none; border-right: none; border-bottom: none; padding: 6px 10px; }"

    // 强调：斜体走引擎仿射倾斜；删除线由 text-decoration 实现
    readonly property string emphasis:
        "i, em { font-style: italic; }"
        + "s, del, strike { text-decoration: line-through; }"

    // 行内代码：等宽、略小、带底色
    readonly property string code:
        "code { font-family: \"" + PianoTokens.mono + "\"; font-size: small;"
        + " background-color: " + Theme.inset + "; }"

    // 水平分隔线
    readonly property string rule:
        "hr { border: none; border-top: 1px solid " + Theme.line + "; margin-top: 8px;"
        + " margin-bottom: 8px; }"

    readonly property string styleSheet: [paragraph, quote, list, heading, table, emphasis, code, rule]
        .join(" ")
}
