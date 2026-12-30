#include "streamdown/renderer.h"

#include <cmark-gfm-core-extensions.h>
#include <cmark-gfm.h>

#include <QByteArray>
#include <QString>
#include <QStringView>
#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>
#include <utility>
#include <vector>

#include "render_internal.h"

namespace streamdown {
namespace {

struct CmarkNodeDeleter {
    void operator()(cmark_node *node) const {
        if (node != nullptr) cmark_node_free(node);
    }
};

QString fromUtf8(const char *data) {
    if (data == nullptr) return {};
    return QString::fromUtf8(data);
}

bool isInlineType(cmark_node_type type) {
    return (static_cast<int>(type) & CMARK_NODE_TYPE_MASK) == CMARK_NODE_TYPE_INLINE;
}

bool sameTypeString(cmark_node *node, const char *name) {
    const char *type = cmark_node_get_type_string(node);
    return type != nullptr && std::strcmp(type, name) == 0;
}

bool isRemoteUrl(const QString &url) {
    const QString lower = url.trimmed().toLower();
    return lower.startsWith(QStringLiteral("http://")) ||
           lower.startsWith(QStringLiteral("https://")) || lower.startsWith(QStringLiteral("//"));
}

// Fail-closed link policy: a colon before any path/query/fragment delimiter
// denotes a scheme; malformed or non-whitelisted schemes are rejected, while
// relative URLs without a scheme remain allowed.
bool allowedScheme(const QString &url, const RenderOptions &options) {
    const QString trimmed = url.trimmed();
    qsizetype colon = -1;
    for (qsizetype i = 0; i < trimmed.size(); ++i) {
        const QChar ch = trimmed.at(i);
        if (ch == QLatin1Char(':')) {
            colon = i;
            break;
        }
        if (ch == QLatin1Char('/') || ch == QLatin1Char('?') || ch == QLatin1Char('#')) return true;
    }
    if (colon < 0) return true;
    if (colon == 0) return false;
    const QString scheme = trimmed.left(colon);
    for (qsizetype i = 0; i < scheme.size(); ++i) {
        const ushort code = scheme.at(i).unicode();
        const bool alpha = (code >= 'a' && code <= 'z') || (code >= 'A' && code <= 'Z');
        if (i == 0 && !alpha) return false;
        const bool ok = alpha || (code >= '0' && code <= '9') || scheme.at(i) == QLatin1Char('+') ||
                        scheme.at(i) == QLatin1Char('-') || scheme.at(i) == QLatin1Char('.');
        if (!ok) return false;
    }
    return options.allowedLinkSchemes.contains(scheme.toLower());
}

QString escapeAttr(QStringView text) {
    QString out;
    out.reserve(text.size() + 8);
    for (const QChar ch : text) {
        switch (ch.unicode()) {
            case '&':
                out += QLatin1String("&amp;");
                break;
            case '<':
                out += QLatin1String("&lt;");
                break;
            case '>':
                out += QLatin1String("&gt;");
                break;
            case '"':
                out += QLatin1String("&quot;");
                break;
            default:
                out += ch;
                break;
        }
    }
    return out;
}

QString mathPlaceholder(const QString &tex, bool display) {
    QString out;
    out.reserve(tex.size() + 48);
    out += QStringLiteral("<span data-tex=\"");
    out += escapeAttr(QStringView(tex));
    out += QStringLiteral("\" data-display=\"");
    out += display ? QStringLiteral("true") : QStringLiteral("false");
    out += QStringLiteral("\"></span>");
    return out;
}

bool isEscapedAt(QStringView text, qsizetype index) {
    qsizetype backslashes = 0;
    for (qsizetype i = index - 1; i >= 0 && text.at(i) == QLatin1Char('\\'); --i) ++backslashes;
    return (backslashes % 2) != 0;
}

qsizetype findDoubleDollar(QStringView text, qsizetype from) {
    for (qsizetype i = from; i + 1 < text.size(); ++i) {
        if (text.at(i) == QLatin1Char('$') && text.at(i + 1) == QLatin1Char('$') &&
            !isEscapedAt(text, i))
            return i;
    }
    return -1;
}

QString renderTextWithMath(QStringView text, bool *hasMath) {
    QString out;
    out.reserve(text.size() + 16);
    qsizetype i = 0;
    const qsizetype n = text.size();
    while (i < n) {
        if (text.at(i) != QLatin1Char('$')) {
            qsizetype next = i;
            while (next < n && text.at(next) != QLatin1Char('$')) ++next;
            out += internal::escapeText(text.mid(i, next - i));
            i = next;
            continue;
        }
        const bool display = i + 1 < n && text.at(i + 1) == QLatin1Char('$');
        if (display) {
            const qsizetype close = findDoubleDollar(text, i + 2);
            if (close > i + 2) {
                const QString tex = QString(text.mid(i + 2, close - (i + 2))).trimmed();
                if (!tex.isEmpty()) {
                    out += mathPlaceholder(tex, true);
                    if (hasMath != nullptr) *hasMath = true;
                    i = close + 2;
                    continue;
                }
            }
        } else if (i + 1 < n && !text.at(i + 1).isSpace()) {
            qsizetype j = i + 1;
            qsizetype close = -1;
            while (j < n) {
                if (text.at(j) == QLatin1Char('$') && j > i + 1 && !text.at(j - 1).isSpace() &&
                    !isEscapedAt(text, j)) {
                    close = j;
                    break;
                }
                ++j;
            }
            if (close > i + 1) {
                const QString tex = QString(text.mid(i + 1, close - (i + 1))).trimmed();
                if (!tex.isEmpty()) {
                    out += mathPlaceholder(tex, false);
                    if (hasMath != nullptr) *hasMath = true;
                    i = close + 1;
                    continue;
                }
            }
        }
        out += QLatin1Char('$');
        ++i;
    }
    return out;
}

QString collectPlainText(cmark_node *node);

QString collectPlainChildren(cmark_node *node) {
    QString out;
    for (cmark_node *child = cmark_node_first_child(node); child != nullptr;
         child = cmark_node_next(child)) {
        out += collectPlainText(child);
    }
    return out;
}

QString collectPlainText(cmark_node *node) {
    if (node == nullptr) return {};
    const cmark_node_type type = cmark_node_get_type(node);
    if (type == CMARK_NODE_TEXT || type == CMARK_NODE_CODE || type == CMARK_NODE_HTML_INLINE) {
        return fromUtf8(cmark_node_get_literal(node));
    }
    if (type == CMARK_NODE_SOFTBREAK || type == CMARK_NODE_LINEBREAK) {
        return QStringLiteral(" ");
    }
    return collectPlainChildren(node);
}

QString plainInlineNode(cmark_node *node);

QString plainInlineChildren(cmark_node *parent) {
    QString out;
    for (cmark_node *child = cmark_node_first_child(parent); child != nullptr;
         child = cmark_node_next(child)) {
        out += plainInlineNode(child);
    }
    return out;
}

QString plainInlineNode(cmark_node *node) {
    if (node == nullptr) return {};
    const cmark_node_type type = cmark_node_get_type(node);
    switch (type) {
        case CMARK_NODE_TEXT:
        case CMARK_NODE_CODE:
        case CMARK_NODE_HTML_INLINE:
            return fromUtf8(cmark_node_get_literal(node));
        case CMARK_NODE_SOFTBREAK:
            return QStringLiteral(" ");
        case CMARK_NODE_LINEBREAK:
            return QStringLiteral("\n");
        case CMARK_NODE_IMAGE: {
            return plainInlineChildren(node);
        }
        default:
            break;
    }
    if (cmark_node_first_child(node) != nullptr) return plainInlineChildren(node);
    return fromUtf8(cmark_node_get_literal(node));
}

QString plainBlockNode(cmark_node *node);

QString plainBlocks(cmark_node *parent) {
    QString out;
    for (cmark_node *child = cmark_node_first_child(parent); child != nullptr;
         child = cmark_node_next(child)) {
        if (!out.isEmpty() && !out.endsWith(QLatin1Char('\n'))) out += QLatin1Char('\n');
        out += plainBlockNode(child);
    }
    return out;
}

QString plainBlockNode(cmark_node *node) {
    if (node == nullptr) return {};
    const cmark_node_type type = cmark_node_get_type(node);
    switch (type) {
        case CMARK_NODE_PARAGRAPH:
        case CMARK_NODE_HEADING:
            return plainInlineChildren(node);
        case CMARK_NODE_BLOCK_QUOTE:
        case CMARK_NODE_ITEM:
            return plainBlocks(node);
        case CMARK_NODE_LIST: {
            const bool ordered = cmark_node_get_list_type(node) == CMARK_ORDERED_LIST;
            const int start = ordered ? cmark_node_get_list_start(node) : 1;
            int index = 0;
            QString out;
            for (cmark_node *item = cmark_node_first_child(node); item != nullptr;
                 item = cmark_node_next(item)) {
                if (!out.isEmpty()) out += QLatin1Char('\n');
                out += ordered ? QStringLiteral("%1. ").arg(start + index) : QStringLiteral("• ");
                out += plainBlockNode(item);
                ++index;
            }
            return out;
        }
        case CMARK_NODE_CODE_BLOCK:
        case CMARK_NODE_HTML_BLOCK:
            return fromUtf8(cmark_node_get_literal(node));
        case CMARK_NODE_THEMATIC_BREAK:
            return QStringLiteral("---");
        default:
            break;
    }
    if (sameTypeString(node, "table")) {
        QString out;
        for (cmark_node *row = cmark_node_first_child(node); row != nullptr;
             row = cmark_node_next(row)) {
            bool first = true;
            for (cmark_node *cell = cmark_node_first_child(row); cell != nullptr;
                 cell = cmark_node_next(cell)) {
                if (!first) out += QStringLiteral(" | ");
                out += plainBlocks(cell);
                first = false;
            }
            out += QLatin1Char('\n');
        }
        return out;
    }
    if (cmark_node_first_child(node) != nullptr) return plainBlocks(node);
    return fromUtf8(cmark_node_get_literal(node));
}

QString renderInlineNode(cmark_node *node, bool *hasMath, const RenderOptions &options);

QString renderInlineChildren(cmark_node *parent, bool *hasMath, const RenderOptions &options) {
    QString out;
    for (cmark_node *child = cmark_node_first_child(parent); child != nullptr;
         child = cmark_node_next(child)) {
        out += renderInlineNode(child, hasMath, options);
    }
    return out;
}

QString renderInlineNode(cmark_node *node, bool *hasMath, const RenderOptions &options) {
    const cmark_node_type type = cmark_node_get_type(node);
    switch (type) {
        case CMARK_NODE_TEXT: {
            // 行内数学区间已由 scanInlineMathTokens 在块级预替换为占位符并在
            // renderMarkdownBlockWithMath 还原；此处兜底处理残留 $…$ 文本。
            const QString literal = fromUtf8(cmark_node_get_literal(node));
            return renderTextWithMath(QStringView(literal), hasMath);
        }
        case CMARK_NODE_SOFTBREAK:
            return options.breaks ? QStringLiteral("<br/>") : QStringLiteral(" ");
        case CMARK_NODE_LINEBREAK:
            return QStringLiteral("<br/>");
        case CMARK_NODE_CODE:
            return QStringLiteral("<code>") +
                   internal::escapeText(QStringView(fromUtf8(cmark_node_get_literal(node)))) +
                   QStringLiteral("</code>");
        case CMARK_NODE_HTML_INLINE:
            return internal::escapeText(QStringView(fromUtf8(cmark_node_get_literal(node))));
        case CMARK_NODE_EMPH:
            return QStringLiteral("<i>") + renderInlineChildren(node, hasMath, options) +
                   QStringLiteral("</i>");
        case CMARK_NODE_STRONG:
            return QStringLiteral("<b>") + renderInlineChildren(node, hasMath, options) +
                   QStringLiteral("</b>");
        case CMARK_NODE_LINK: {
            const QString url = fromUtf8(cmark_node_get_url(node));
            QString inner = renderInlineChildren(node, hasMath, options);
            if (!allowedScheme(url, options)) return inner;
            return QStringLiteral("<a href=\"") + escapeAttr(QStringView(url)) +
                   QStringLiteral("\">") + inner + QStringLiteral("</a>");
        }
        case CMARK_NODE_IMAGE: {
            const QString url = fromUtf8(cmark_node_get_url(node));
            const QString alt = collectPlainChildren(node);
            const bool remote = isRemoteUrl(url);
            if (!allowedScheme(url, options) || (remote && !options.allowRemoteImages)) {
                return internal::escapeText(QStringView(alt));
            }
            return QStringLiteral("<img src=\"") + escapeAttr(QStringView(url)) +
                   QStringLiteral("\" alt=\"") + escapeAttr(QStringView(alt)) +
                   QStringLiteral("\"/>");
        }
        default:
            break;
    }
    if (sameTypeString(node, "strikethrough")) {
        return QStringLiteral("<s>") + renderInlineChildren(node, hasMath, options) +
               QStringLiteral("</s>");
    }
    if (cmark_node_first_child(node) != nullptr)
        return renderInlineChildren(node, hasMath, options);
    return internal::escapeText(QStringView(fromUtf8(cmark_node_get_literal(node))));
}

// QTextDocument::setHtml 会丢弃没有任何文本的列表项与空块（空 <li>、<li><pre></pre></li>
// 等），导致整项消失、后续有序列表重新编号。空叶子块与空列表项补一个零宽空格保结构；
// 宿主渲染/复制层（MathDoc、SelectionController）负责把占位从文档文本与选区中剥离。
QString emptyPlaceholder() { return QStringLiteral("\u200B"); }

// 渲染结果是否含 Qt 富文本会保留的内容：标签外字符，或图片/分隔线/换行/公式占位这类
// 可见对象。空链接 <a href="..."></a>、空强调等只有标签，Qt 仍会整块丢弃。
bool htmlHasVisibleContent(const QString &html) {
    qsizetype i = 0;
    while (i < html.size()) {
        if (html.at(i) != QLatin1Char('<')) return true;
        const qsizetype close = html.indexOf(QLatin1Char('>'), i + 1);
        if (close < 0) return true;
        const QString tag = html.mid(i + 1, close - i - 1);
        if (tag.startsWith(QStringLiteral("img")) || tag.startsWith(QStringLiteral("hr")) ||
            tag.startsWith(QStringLiteral("br")) || tag.contains(QStringLiteral("data-tex=")))
            return true;
        i = close + 1;
    }
    return false;
}

// listDepth：当前所在列表的嵌套深度（顶层列表 = 1）。Qt 的列表缩进宽度固定 40px/级
//（CSS 改不了），所以把深度写进 class（sd-l1 / sd-l2…），宿主样式表按深度给缩进。
QString renderBlockNode(cmark_node *node, bool *hasMath, const RenderOptions &options, bool tight,
                        int listDepth = 0);

QString renderBlocks(cmark_node *parent, bool *hasMath, const RenderOptions &options, bool tight,
                     int listDepth = 0) {
    QString out;
    for (cmark_node *child = cmark_node_first_child(parent); child != nullptr;
         child = cmark_node_next(child)) {
        out += renderBlockNode(child, hasMath, options, tight, listDepth);
    }
    return out;
}

QString renderTable(cmark_node *node, bool *hasMath, const RenderOptions &options) {
    // 结构类而非表现属性：宿主经 QTextDocument::setDefaultStyleSheet 按主题给样式
    //（sd-table / sd-th / sd-td；Qt 富文本支持 CSS 2.1 class 选择器）
    QString out = QStringLiteral("<table class=\"sd-table\">");
    for (cmark_node *row = cmark_node_first_child(node); row != nullptr;
         row = cmark_node_next(row)) {
        const bool header = cmark_gfm_extensions_get_table_row_is_header(row) != 0 ||
                            sameTypeString(row, "table_header");
        out += QStringLiteral("<tr>");
        for (cmark_node *cell = cmark_node_first_child(row); cell != nullptr;
             cell = cmark_node_next(cell)) {
            const QString tag = header ? QStringLiteral("th") : QStringLiteral("td");
            const QString cls = header ? QStringLiteral("sd-th") : QStringLiteral("sd-td");
            out += QStringLiteral("<") + tag + QStringLiteral(" class=\"") + cls +
                   QStringLiteral("\">");
            for (cmark_node *child = cmark_node_first_child(cell); child != nullptr;
                 child = cmark_node_next(child)) {
                const cmark_node_type childType = cmark_node_get_type(child);
                if (childType == CMARK_NODE_PARAGRAPH)
                    out += renderInlineChildren(child, hasMath, options);
                else if (isInlineType(childType))
                    out += renderInlineNode(child, hasMath, options);
                else
                    out += renderBlockNode(child, hasMath, options, false);
            }
            out += QStringLiteral("</") + tag + QStringLiteral(">");
        }
        out += QStringLiteral("</tr>");
    }
    out += QStringLiteral("</table>");
    return out;
}

QString renderBlockNode(cmark_node *node, bool *hasMath, const RenderOptions &options, bool tight,
                        int listDepth) {
    const cmark_node_type type = cmark_node_get_type(node);
    switch (type) {
        case CMARK_NODE_PARAGRAPH: {
            QString inner = renderInlineChildren(node, hasMath, options);
            if (!htmlHasVisibleContent(inner)) inner = emptyPlaceholder();
            if (tight) return inner;
            return QStringLiteral("<p>") + inner + QStringLiteral("</p>");
        }
        case CMARK_NODE_HEADING: {
            const int level = std::clamp(cmark_node_get_heading_level(node), 1, 6);
            const QString tag = QStringLiteral("h") + QString::number(level);
            QString inner = renderInlineChildren(node, hasMath, options);
            if (!htmlHasVisibleContent(inner)) inner = emptyPlaceholder();
            return QStringLiteral("<") + tag + QStringLiteral(">") + inner + QStringLiteral("</") +
                   tag + QStringLiteral(">");
        }
        case CMARK_NODE_BLOCK_QUOTE: {
            QString inner = renderBlocks(node, hasMath, options, false);
            if (!htmlHasVisibleContent(inner)) inner = emptyPlaceholder();
            return QStringLiteral("<blockquote>") + inner + QStringLiteral("</blockquote>");
        }
        case CMARK_NODE_LIST: {
            const cmark_list_type listType = cmark_node_get_list_type(node);
            const bool ordered = listType == CMARK_ORDERED_LIST;
            const int start = ordered ? cmark_node_get_list_start(node) : 1;
            const bool listTight = cmark_node_get_list_tight(node) != 0;
            // 深度进 class：顶层 sd-l1、嵌套 sd-l2…（Qt 缩进关掉后由样式表给缩进）
            const QString depthClass = QStringLiteral(" class=\"sd-l") +
                                       QString::number(listDepth + 1) + QStringLiteral("\"");
            QString out =
                ordered ? (start != 1 ? QStringLiteral("<ol start=\"") + QString::number(start) +
                                            QStringLiteral("\"") + depthClass + QStringLiteral(">")
                                      : QStringLiteral("<ol") + depthClass + QStringLiteral(">"))
                        : QStringLiteral("<ul") + depthClass + QStringLiteral(">");
            for (cmark_node *item = cmark_node_first_child(node); item != nullptr;
                 item = cmark_node_next(item)) {
                out += renderBlockNode(item, hasMath, options, listTight, listDepth + 1);
            }
            out += ordered ? QStringLiteral("</ol>") : QStringLiteral("</ul>");
            return out;
        }
        case CMARK_NODE_ITEM: {
            const bool tasklist = sameTypeString(node, "tasklist");
            // 列表标记色与正文色分离：标记色挂在 li.sd-uli / li.sd-oli（宿主样式表），
            // 正文包在 span.sd-li-text 里取正文色；嵌套块（子列表/引用等）照常递归。
            cmark_node *parent = cmark_node_parent(node);
            const bool ordered = parent != nullptr &&
                                 cmark_node_get_type(parent) == CMARK_NODE_LIST &&
                                 cmark_node_get_list_type(parent) == CMARK_ORDERED_LIST;
            QString out = ordered ? QStringLiteral("<li class=\"sd-oli\">")
                                  : QStringLiteral("<li class=\"sd-uli\">");
            if (tasklist) {
                const bool checked = cmark_gfm_extensions_get_tasklist_item_checked(node);
                out += checked
                           ? QStringLiteral("<span class=\"sd-task sd-task-checked\">☑</span> ")
                           : QStringLiteral("<span class=\"sd-task sd-task-unchecked\">☐</span> ");
            }
            QString content;
            for (cmark_node *child = cmark_node_first_child(node); child != nullptr;
                 child = cmark_node_next(child)) {
                if (cmark_node_get_type(child) != CMARK_NODE_PARAGRAPH) {
                    content += renderBlockNode(child, hasMath, options, tight, listDepth);
                    continue;
                }
                QString inner = renderInlineChildren(child, hasMath, options);
                if (!tasklist && !htmlHasVisibleContent(inner)) inner = emptyPlaceholder();
                if (tight) {
                    content += QStringLiteral("<span class=\"sd-li-text\">") + inner +
                               QStringLiteral("</span>");
                } else {
                    content += QStringLiteral("<p><span class=\"sd-li-text\">") + inner +
                               QStringLiteral("</span></p>");
                }
            }
            if (!tasklist && content.isEmpty()) {
                content = QStringLiteral("<span class=\"sd-li-text\">") + emptyPlaceholder() +
                          QStringLiteral("</span>");
            }
            out += content;
            out += QStringLiteral("</li>");
            return out;
        }
        case CMARK_NODE_CODE_BLOCK: {
            const QString literal = fromUtf8(cmark_node_get_literal(node));
            QString escaped = internal::escapeText(QStringView(literal));
            if (!htmlHasVisibleContent(escaped)) escaped = emptyPlaceholder();
            return QStringLiteral("<pre>") + escaped + QStringLiteral("</pre>");
        }
        case CMARK_NODE_HTML_BLOCK: {
            QString literal = fromUtf8(cmark_node_get_literal(node));
            // cmark 的 HTML block 字面量含块尾换行；先去掉再按行切 <br/>，否则块尾
            // 多出一个空行（仅保留行内结构，不保留块终止符）。先转义再切行：
            // 插入的 <br/> 必须是标记而非字面文本。
            if (literal.endsWith(QLatin1Char('\n'))) literal.chop(1);
            QString escaped = internal::escapeText(QStringView(literal));
            if (!htmlHasVisibleContent(escaped)) escaped = emptyPlaceholder();
            escaped.replace(QLatin1Char('\n'), QStringLiteral("<br/>"));
            return QStringLiteral("<p>") + escaped + QStringLiteral("</p>");
        }
        case CMARK_NODE_THEMATIC_BREAK:
            return QStringLiteral("<hr/>");
        default:
            break;
    }
    if (sameTypeString(node, "table")) return renderTable(node, hasMath, options);
    if (cmark_node_first_child(node) != nullptr) return renderBlocks(node, hasMath, options, false);
    return internal::escapeText(QStringView(fromUtf8(cmark_node_get_literal(node))));
}

bool fenceOpenLine(QStringView line, QChar *fenceChar, qsizetype *fenceLen) {
    qsizetype k = 0;
    while (k < line.size() && k < 3 && line.at(k) == QLatin1Char(' ')) ++k;
    if (k >= line.size()) return false;
    const QChar marker = line.at(k);
    if (marker != QLatin1Char('`') && marker != QLatin1Char('~')) return false;
    qsizetype run = 0;
    while (k + run < line.size() && line.at(k + run) == marker) ++run;
    if (run < 3) return false;
    if (marker == QLatin1Char('`')) {
        for (qsizetype j = k + run; j < line.size(); ++j)
            if (line.at(j) == QLatin1Char('`')) return false;
    }
    *fenceChar = marker;
    *fenceLen = run;
    return true;
}

bool fenceCloseLine(QStringView line, QChar fenceChar, qsizetype fenceLen) {
    qsizetype k = 0;
    while (k < line.size() && k < 3 && line.at(k) == QLatin1Char(' ')) ++k;
    if (k >= line.size() || line.at(k) != fenceChar) return false;
    qsizetype run = 0;
    while (k + run < line.size() && line.at(k + run) == fenceChar) ++run;
    if (run < fenceLen) return false;
    for (qsizetype j = k + run; j < line.size(); ++j)
        if (!line.at(j).isSpace()) return false;
    return true;
}

bool startsIndentedCodeLine(QStringView line) {
    if (line.isEmpty()) return false;
    if (line.at(0) == QLatin1Char('\t')) return true;
    return line.size() >= 4 && line.left(4) == QLatin1String("    ");
}

std::vector<std::pair<qsizetype, qsizetype>> codeSkipRanges(const QString &source) {
    std::vector<std::pair<qsizetype, qsizetype>> ranges;
    qsizetype pos = 0;
    bool inFence = false;
    QChar fenceChar;
    qsizetype fenceLen = 0;
    qsizetype fenceStart = 0;
    bool prevBlank = true;
    bool prevIndented = false;
    qsizetype indentStart = -1;
    while (pos < source.size()) {
        const qsizetype eol = source.indexOf(QLatin1Char('\n'), pos);
        const qsizetype lineEnd = eol < 0 ? source.size() : eol;
        const QStringView line = QStringView(source).mid(pos, lineEnd - pos);
        if (inFence) {
            if (fenceCloseLine(line, fenceChar, fenceLen)) {
                ranges.emplace_back(fenceStart, eol < 0 ? source.size() : eol + 1);
                inFence = false;
                prevBlank = true;
                prevIndented = false;
            }
        } else {
            QChar openChar;
            qsizetype openLen = 0;
            if (fenceOpenLine(line, &openChar, &openLen)) {
                if (indentStart >= 0) {
                    ranges.emplace_back(indentStart, pos);
                    indentStart = -1;
                }
                inFence = true;
                fenceChar = openChar;
                fenceLen = openLen;
                fenceStart = pos;
                prevBlank = false;
                prevIndented = false;
            } else if (startsIndentedCodeLine(line) && (prevBlank || prevIndented)) {
                if (indentStart < 0) indentStart = pos;
                prevBlank = false;
                prevIndented = true;
            } else if (line.trimmed().isEmpty()) {
                if (indentStart >= 0) {
                    ranges.emplace_back(indentStart, pos);
                    indentStart = -1;
                }
                prevBlank = true;
                prevIndented = false;
            } else {
                if (indentStart >= 0) {
                    ranges.emplace_back(indentStart, pos);
                    indentStart = -1;
                }
                prevBlank = false;
                prevIndented = false;
            }
        }
        pos = eol < 0 ? source.size() : eol + 1;
    }
    if (inFence) ranges.emplace_back(fenceStart, source.size());
    if (indentStart >= 0) ranges.emplace_back(indentStart, source.size());
    return ranges;
}

QVector<InlineMathToken> scanInlineMathTokensImpl(const QString &source) {
    QVector<InlineMathToken> tokens;
    if (!source.contains(QLatin1Char('$')) && !source.contains(QStringLiteral("\\(")))
        return tokens;
    const QStringView view(source);
    const qsizetype n = source.size();
    const std::vector<std::pair<qsizetype, qsizetype>> skipRanges = codeSkipRanges(source);
    size_t skipIdx = 0;
    qsizetype i = 0;
    while (i < n) {
        while (skipIdx < skipRanges.size() && i >= skipRanges[skipIdx].second) ++skipIdx;
        if (skipIdx < skipRanges.size() && i >= skipRanges[skipIdx].first) {
            i = skipRanges[skipIdx].second;
            continue;
        }
        const QChar ch = source.at(i);
        if (ch == QLatin1Char('\\') && i + 1 < n && source.at(i + 1) == QLatin1Char('(')) {
            // \( ... \) 行内数学：与 $...$ 同形，仅分隔符不同。
            qsizetype close = -1;
            for (qsizetype j = i + 2; j + 1 < n; ++j) {
                if (source.at(j) == QLatin1Char('\\') && source.at(j + 1) == QLatin1Char(')') &&
                    !isEscapedAt(view, j)) {
                    close = j;
                    break;
                }
                if (source.at(j) == QLatin1Char('\n') && j + 1 < n &&
                    source.at(j + 1) == QLatin1Char('\n'))
                    break;
            }
            if (close > i + 2) {
                const QStringView tex = view.mid(i + 2, close - (i + 2)).trimmed();
                if (!tex.isEmpty()) {
                    InlineMathToken token;
                    token.offset = static_cast<int>(i);
                    token.length = static_cast<int>(close + 2 - i);
                    token.texOffset = static_cast<int>(i + 2);
                    token.texLength = static_cast<int>(close - (i + 2));
                    token.display = false;
                    tokens.append(token);
                    i = close + 2;
                    continue;
                }
            }
        }
        if (ch == QLatin1Char('\\')) {
            i += 2;
            continue;
        }
        if (ch == QLatin1Char('`')) {
            qsizetype run = 1;
            while (i + run < n && source.at(i + run) == QLatin1Char('`')) ++run;
            qsizetype search = i + run;
            qsizetype close = -1;
            while (search < n) {
                if (source.at(search) == QLatin1Char('`')) {
                    qsizetype closeRun = 0;
                    while (search + closeRun < n &&
                           source.at(search + closeRun) == QLatin1Char('`'))
                        ++closeRun;
                    if (closeRun == run) {
                        close = search;
                        break;
                    }
                    search += closeRun;
                    continue;
                }
                ++search;
            }
            if (close >= 0) {
                i = close + run;
                continue;
            }
            i += run;
            continue;
        }
        if (ch == QLatin1Char('<') && i + 1 < n) {
            const QChar next = source.at(i + 1);
            if (next.isLetter() || next == QLatin1Char('/') || next == QLatin1Char('!') ||
                next == QLatin1Char('?')) {
                const qsizetype gt = source.indexOf(QLatin1Char('>'), i + 2);
                const qsizetype nl = source.indexOf(QLatin1Char('\n'), i + 1);
                if (gt >= 0 && (nl < 0 || gt < nl)) {
                    i = gt + 1;
                    continue;
                }
            }
            ++i;
            continue;
        }
        if (ch == QLatin1Char(']') && i + 1 < n && source.at(i + 1) == QLatin1Char('(')) {
            int depth = 1;
            qsizetype j = i + 2;
            while (j < n && depth > 0) {
                const QChar c = source.at(j);
                if (c == QLatin1Char('\\')) {
                    j += 2;
                    continue;
                }
                if (c == QLatin1Char('('))
                    ++depth;
                else if (c == QLatin1Char(')'))
                    --depth;
                else if (c == QLatin1Char('\n'))
                    break;
                ++j;
            }
            if (depth == 0) {
                i = j;
                continue;
            }
            ++i;
            continue;
        }
        if (ch != QLatin1Char('$')) {
            ++i;
            continue;
        }
        if (i + 1 < n && source.at(i + 1) == QLatin1Char('$')) {
            qsizetype close = -1;
            for (qsizetype j = i + 2; j + 1 < n; ++j) {
                if (source.at(j) == QLatin1Char('\n')) break;
                if (source.at(j) == QLatin1Char('$') && source.at(j + 1) == QLatin1Char('$') &&
                    !isEscapedAt(view, j)) {
                    close = j;
                    break;
                }
            }
            if (close > i + 2) {
                const QStringView tex = view.mid(i + 2, close - (i + 2)).trimmed();
                if (!tex.isEmpty()) {
                    InlineMathToken token;
                    token.offset = static_cast<int>(i);
                    token.length = static_cast<int>(close + 2 - i);
                    token.texOffset = static_cast<int>(i + 2);
                    token.texLength = static_cast<int>(close - (i + 2));
                    token.display = true;
                    tokens.append(token);
                    i = close + 2;
                    continue;
                }
            }
        } else if (i + 1 < n && !source.at(i + 1).isSpace() &&
                   source.at(i + 1) != QLatin1Char('\n')) {
            qsizetype close = -1;
            for (qsizetype j = i + 1; j < n && source.at(j) != QLatin1Char('\n'); ++j) {
                if (source.at(j) == QLatin1Char('$') && j > i + 1 && !source.at(j - 1).isSpace() &&
                    !isEscapedAt(view, j)) {
                    close = j;
                    break;
                }
            }
            if (close > i + 1) {
                const QStringView tex = view.mid(i + 1, close - (i + 1)).trimmed();
                if (!tex.isEmpty()) {
                    InlineMathToken token;
                    token.offset = static_cast<int>(i);
                    token.length = static_cast<int>(close + 1 - i);
                    token.texOffset = static_cast<int>(i + 1);
                    token.texLength = static_cast<int>(close - (i + 1));
                    token.display = false;
                    tokens.append(token);
                    i = close + 1;
                    continue;
                }
            }
        }
        ++i;
    }
    return tokens;
}

void prepareMathSourceImpl(const QString &source, const QVector<InlineMathToken> &tokens,
                           QString *prepared, QVector<QString> *placeholders) {
    if (prepared == nullptr || placeholders == nullptr) return;
    placeholders->clear();
    placeholders->reserve(tokens.size());
    if (tokens.isEmpty()) {
        *prepared = source;
        return;
    }
    QChar marker(0xE000);
    while (marker.unicode() <= 0xF8FF && source.contains(marker)) ++marker.unicode();
    if (marker.unicode() > 0xF8FF) marker = QChar(0xFDD0);
    QString out;
    out.reserve(source.size() + tokens.size() * 6);
    qsizetype cursor = 0;
    for (int idx = 0; idx < tokens.size(); ++idx) {
        const InlineMathToken &token = tokens.at(idx);
        if (token.offset < cursor || token.offset + token.length > source.size()) continue;
        out += source.mid(cursor, token.offset - cursor);
        const QString ph = QString(marker) + QString::number(idx) + QString(marker);
        placeholders->append(ph);
        out += ph;
        cursor = token.offset + token.length;
    }
    out += source.mid(cursor);
    *prepared = out;
    // tokens whose offsets were invalid leave placeholders misaligned; callers
    // always pass sorted, in-range scan results.
}

QString restoreMathImpl(const QString &input, const QVector<InlineMathToken> &tokens,
                        const QVector<QString> &placeholders, const QString &source,
                        bool htmlMode) {
    if (tokens.isEmpty() || placeholders.isEmpty() || placeholders.size() != tokens.size())
        return input;
    const QChar marker = placeholders.first().at(0);
    QString out;
    out.reserve(input.size() + tokens.size() * 16);
    qsizetype i = 0;
    while (i < input.size()) {
        if (input.at(i) != marker) {
            out += input.at(i);
            ++i;
            continue;
        }
        qsizetype j = i + 1;
        while (j < input.size() && input.at(j).isDigit()) ++j;
        if (j > i + 1 && j < input.size() && input.at(j) == marker) {
            bool ok = false;
            const int idx = QStringView(input).mid(i + 1, j - (i + 1)).toInt(&ok);
            if (ok && idx >= 0 && idx < tokens.size()) {
                const InlineMathToken &token = tokens.at(idx);
                if (htmlMode) {
                    const QString tex = QString(
                        QStringView(source).mid(token.texOffset, token.texLength).trimmed());
                    out += mathPlaceholder(tex, token.display);
                } else {
                    out += source.mid(token.offset, token.length);
                }
                i = j + 1;
                continue;
            }
        }
        out += marker;
        ++i;
    }
    return out;
}

QString restoreMathHtmlImpl(const QString &html, const QVector<InlineMathToken> &tokens,
                            const QVector<QString> &placeholders, const QString &source) {
    return restoreMathImpl(html, tokens, placeholders, source, true);
}

QString restoreMathPlainImpl(const QString &plain, const QVector<InlineMathToken> &tokens,
                             const QVector<QString> &placeholders, const QString &source) {
    return restoreMathImpl(plain, tokens, placeholders, source, false);
}

}  // namespace

namespace internal {

void ensureCmarkRegistered() {
    static std::once_flag once;
    std::call_once(once, []() { cmark_gfm_core_extensions_ensure_registered(); });
}

QString escapeText(QStringView text) {
    QString out;
    out.reserve(text.size() + 8);
    for (const QChar ch : text) {
        switch (ch.unicode()) {
            case '&':
                out += QLatin1String("&amp;");
                break;
            case '<':
                out += QLatin1String("&lt;");
                break;
            case '>':
                out += QLatin1String("&gt;");
                break;
            default:
                out += ch;
                break;
        }
    }
    return out;
}

cmark_node *parseCmark(const QString &text) {
    ensureCmarkRegistered();
    cmark_parser *parser = cmark_parser_new(CMARK_OPT_DEFAULT | CMARK_OPT_SOURCEPOS);
    if (parser == nullptr) return nullptr;
    for (const char *name : {"table", "strikethrough", "autolink", "tasklist"}) {
        cmark_syntax_extension *ext = cmark_find_syntax_extension(name);
        if (ext != nullptr) (void)cmark_parser_attach_syntax_extension(parser, ext);
    }
    const QByteArray bytes = text.toUtf8();
    cmark_parser_feed(parser, bytes.constData(), static_cast<size_t>(bytes.size()));
    cmark_node *root = cmark_parser_finish(parser);
    cmark_parser_free(parser);
    return root;
}

bool plainInlineChildren(cmark_node *parent) {
    if (parent == nullptr) return false;
    bool hasText = false;
    for (cmark_node *child = cmark_node_first_child(parent); child != nullptr;
         child = cmark_node_next(child)) {
        const cmark_node_type type = cmark_node_get_type(child);
        if (type == CMARK_NODE_TEXT) {
            const char *literal = cmark_node_get_literal(child);
            if (literal != nullptr && literal[0] != '\0') hasText = true;
            continue;
        }
        if (type == CMARK_NODE_SOFTBREAK || type == CMARK_NODE_LINEBREAK) continue;
        return false;
    }
    return hasText;
}

bool plainBlockCandidate(cmark_node *node, int *headingLevel) {
    if (node == nullptr) return false;
    const cmark_node_type type = cmark_node_get_type(node);
    if (type == CMARK_NODE_PARAGRAPH) return plainInlineChildren(node);
    if (type == CMARK_NODE_HEADING) {
        if (headingLevel != nullptr)
            *headingLevel = std::clamp(cmark_node_get_heading_level(node), 1, 6);
        return plainInlineChildren(node);
    }
    if (type != CMARK_NODE_LIST) return false;
    int itemCount = 0;
    for (cmark_node *item = cmark_node_first_child(node); item != nullptr;
         item = cmark_node_next(item)) {
        if (sameTypeString(item, "tasklist")) return false;
        cmark_node *only = cmark_node_first_child(item);
        if (only == nullptr || cmark_node_next(only) != nullptr) return false;
        if (cmark_node_get_type(only) != CMARK_NODE_PARAGRAPH) return false;
        if (!plainInlineChildren(only)) return false;
        ++itemCount;
    }
    return itemCount > 0;
}

bool isPlainBlockCandidate(cmark_node *node, int *headingLevel) {
    return plainBlockCandidate(node, headingLevel);
}

QVector<InlineMathToken> scanInlineMathTokens(const QString &source) {
    return scanInlineMathTokensImpl(source);
}

RenderResult renderTopLevel(cmark_node *node, const RenderOptions &options) {
    bool hasMath = false;
    RenderResult result;
    result.html = renderBlockNode(node, &hasMath, options, false);
    result.plainText = plainBlockNode(node);
    result.hasMath = hasMath;
    if (!hasMath) {
        int level = 0;
        if (plainBlockCandidate(node, &level)) {
            result.plainTextOnly = true;
            result.headingLevel = level;
        }
    }
    return result;
}

RenderResult renderMarkdownBlockWithMath(const QString &source, const RenderOptions &options) {
    const QVector<InlineMathToken> tokens = scanInlineMathTokensImpl(source);
    QString prepared;
    QVector<QString> placeholders;
    prepareMathSourceImpl(source, tokens, &prepared, &placeholders);
    std::unique_ptr<cmark_node, CmarkNodeDeleter> root(parseCmark(prepared));
    RenderResult result;
    if (!root) return result;
    cmark_node *first = cmark_node_first_child(root.get());
    if (first == nullptr) return result;
    result = renderTopLevel(first, options);
    if (!tokens.isEmpty() && placeholders.size() == tokens.size()) {
        result.html = restoreMathHtmlImpl(result.html, tokens, placeholders, source);
        result.plainText = restoreMathPlainImpl(result.plainText, tokens, placeholders, source);
        result.hasMath = true;
        result.plainTextOnly = false;
        result.mathTokens = tokens;
    }
    return result;
}

}  // namespace internal

RenderDocumentResult renderMarkdownToRichText(const QString &markdown,
                                              const RenderOptions &options) {
    RenderDocumentResult result;
    internal::ensureCmarkRegistered();
    const QVector<InlineMathToken> tokens = scanInlineMathTokensImpl(markdown);
    QString prepared;
    QVector<QString> placeholders;
    prepareMathSourceImpl(markdown, tokens, &prepared, &placeholders);
    std::unique_ptr<cmark_node, CmarkNodeDeleter> root(internal::parseCmark(prepared));
    if (!root) return result;
    bool hasMath = false;
    result.html = renderBlocks(root.get(), &hasMath, options, false);
    if (!tokens.isEmpty() && placeholders.size() == tokens.size()) {
        result.html = restoreMathHtmlImpl(result.html, tokens, placeholders, markdown);
        result.hasMath = true;
    } else {
        result.hasMath = hasMath;
    }
    return result;
}

}  // namespace streamdown
