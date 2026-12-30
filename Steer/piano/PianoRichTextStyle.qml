pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Piano 对话面富文本的默认样式表（QTextDocument::setDefaultStyleSheet）。
// 作用：Markdown 的块表现（段落、引用、列表、表格、标题、强调、行内代码）
// 由这里统一给，不再各处散落 Qt 默认值。颜色取 Theme.md*（domain 层令牌，
// 源自 opencode v2 markdown palette，见 theme/src/tokens.ts）；字体族取 PianoTokens。
//
// 视觉语言对齐 opencode TUI markdown：全文单一字号（Theme.uiLg），标题/强调/
// 代码/链接/引用只靠颜色、字重、斜体、下划线、段距区分，不再按级别放大字号。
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

    // 引用：Qt 富文本块级缩进走 margin（padding-left 对 blockquote 不生效）；
    // 正文左缩进 16px（QML 竖线画在 x=7，留约 7px 气口），嵌套引用每级 +12px。
    // 引擎限制：块级格式没有 border 属性，竖线不能用 border-left 画（见文件头）。
    // 颜色/斜体作用于整个引用内容（含嵌套引用与引用里的列表）。
    readonly property string quote:
        "blockquote { color: " + Theme.mdBlockQuote + "; font-style: italic;"
        + " margin-top: 0px; margin-bottom: 0px; margin-left: 16px;"
        + " margin-right: 0px; padding-left: 0px; }"
        + "blockquote blockquote { margin-left: 12px; }"
        + "blockquote ul.sd-l1, blockquote ol.sd-l1 { margin-left: 8px; }"

    // 列表：关掉 Qt 的固定 40px 缩进，改由本表按深度 class 给左距（sd-l1 / sd-l2…）。
    // 左距必须至少容下序号宽度：Qt 把列表标记画在正文左侧，-qt-list-indent:0 且
    // margin-left:0 时序号/圆点会溢到正文列外（思考块里两位数序号会越过左侧竖线）。
    // margin 随嵌套累加：顶层 16px，嵌套每级只加 12px（旧值 20/36/52 会滚成 108px）。
    readonly property string list:
        "ul, ol { -qt-list-indent: 0; margin-top: 2px; margin-bottom: 2px;"
        + " margin-left: 0px; padding-left: 0px; }"
        + "li { margin-top: 0px; margin-bottom: 0px; }"
        + "li.sd-uli { color: " + Theme.mdListItem + "; }"
        + "li.sd-oli { color: " + Theme.mdListEnumeration + "; }"
        + "span.sd-li-text { color: " + Theme.mdText + "; }"
        + "blockquote span.sd-li-text { color: " + Theme.mdBlockQuote + "; }"
        + "ul.sd-l1, ol.sd-l1 { margin-left: 16px; }"
        + "ul.sd-l2, ol.sd-l2 { margin-left: 12px; }"
        + "ul.sd-l3, ol.sd-l3 { margin-left: 12px; }"
        + "ul.sd-l4, ol.sd-l4 { margin-left: 12px; }"
        + "ul.sd-l5, ol.sd-l5 { margin-left: 12px; }"

    // 标题：单字号；opencode 口径——heading 色 + 粗体，仅 H1 加下划线，
    // 段前/段后留白承担节奏。StreamHostText 把 renderer 的 <h1>..<h6> 改写为
    // <p class="sd-h1">..：Qt 富文本对 h 标签强制内置放大字号（CSS font-size
    // 覆盖不了），走段落类才能真正锁死单一字号。
    readonly property string heading:
        "p.sd-h1, p.sd-h2, p.sd-h3, p.sd-h4, p.sd-h5, p.sd-h6 { color: " + Theme.mdHeading + ";"
        + " font-weight: 700; margin-top: 8px; margin-bottom: 2px; }"
        + "p.sd-h1 { text-decoration: underline; }"

    // 表格（与 p4 的 sd-table 结构类配合）：表头底色与粗体、无竖线、仅行分隔线
    readonly property string table:
        "table.sd-table { border-collapse: collapse; border-style: none;"
        + " margin-top: 6px; margin-bottom: 6px; }"
        + "table.sd-table th.sd-th { border-top: none; border-left: none; border-right: none;"
        + " border-bottom: 1px solid " + Theme.line + "; background-color: " + Theme.muted + ";"
        + " font-weight: 600; padding: 6px 10px; }"
        + "table.sd-table td.sd-td { border-top: 1px solid " + Theme.line
        + "; border-left: none; border-right: none; border-bottom: none; padding: 6px 10px; }"

    // 强调：粗体/斜体/删除线只靠颜色 + 字重/字形；链接下划线。
    // opencode 的 strong/emphasis 分别走独立强调色，删除线走 muted 色。
    readonly property string emphasis:
        "i, em { color: " + Theme.mdEmphasis + "; font-style: italic; }"
        + "b, strong { color: " + Theme.mdStrong + "; font-weight: 700; }"
        + "s, del, strike { color: " + Theme.mutedForeground + "; text-decoration: line-through; }"
        + "a { color: " + Theme.mdLinkText + "; text-decoration: underline; }"
        + "span.sd-task-checked { color: " + Theme.up + "; font-weight: 600; }"
        + "span.sd-task-unchecked { color: " + Theme.mutedForeground + "; }"

    // 行内代码：单字号、等宽、代码色；无底色（opencode 同样只靠颜色区分）。
    readonly property string code:
        "code { font-family: \"" + PianoTokens.mono + "\"; color: " + Theme.mdCode + "; }"

    // 水平分隔线
    readonly property string rule:
        "hr { border: none; border-top: 1px solid " + Theme.mdHorizontalRule + "; margin-top: 8px;"
        + " margin-bottom: 8px; }"

    readonly property string styleSheet: [paragraph, quote, list, heading, table, emphasis, code, rule]
        .join(" ")
}
