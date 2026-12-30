#include "streamdown/parser.h"

#include <cmark-gfm.h>

#include <QChar>
#include <QString>
#include <QStringList>
#include <QVector>
#include <algorithm>
#include <cstring>
#include <memory>
#include <utility>
#include <vector>

#include "render_internal.h"
#include "streamdown/renderer.h"

namespace streamdown {
namespace {

struct CmarkNodeDeleter {
    void operator()(cmark_node *node) const {
        if (node != nullptr) cmark_node_free(node);
    }
};

bool sameTypeString(cmark_node *node, const char *name) {
    const char *type = cmark_node_get_type_string(node);
    return type != nullptr && std::strcmp(type, name) == 0;
}

QVector<int> lineStartOffsets(const QString &text) {
    QVector<int> starts;
    starts.append(0);
    for (qsizetype i = 0; i < text.size(); ++i) {
        const QChar ch = text.at(i);
        if (ch == QLatin1Char('\r')) {
            if (i + 1 < text.size() && text.at(i + 1) == QLatin1Char('\n')) ++i;
            starts.append(static_cast<int>(i + 1));
        } else if (ch == QLatin1Char('\n')) {
            starts.append(static_cast<int>(i + 1));
        }
    }
    return starts;
}

qsizetype utf8Size(QStringView text) {
    qsizetype bytes = 0;
    for (qsizetype i = 0; i < text.size(); ++i) {
        const ushort u = text.at(i).unicode();
        if (u < 0x80) {
            ++bytes;
        } else if (u < 0x800) {
            bytes += 2;
        } else if (u >= 0xD800 && u <= 0xDBFF && i + 1 < text.size()) {
            const ushort low = text.at(i + 1).unicode();
            if (low >= 0xDC00 && low <= 0xDFFF) {
                bytes += 4;
                ++i;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

bool astDepthExceeds(cmark_node *node, int maxDepth, int depth) {
    if (depth > maxDepth) return true;
    for (cmark_node *child = cmark_node_first_child(node); child != nullptr;
         child = cmark_node_next(child)) {
        if (astDepthExceeds(child, maxDepth, depth + 1)) return true;
    }
    return false;
}

// Lines not covered by any top-level cmark node (non-blank) are link reference
// definitions / definition resource gaps; cmark drops such definitions from the
// AST, so this is how we detect real definitions without substring heuristics.
void collectCoveredLines(cmark_node *node, QVector<bool> *covered) {
    if (node == nullptr || covered == nullptr) return;
    const cmark_node_type type = cmark_node_get_type(node);
    const bool container = type == CMARK_NODE_DOCUMENT || type == CMARK_NODE_BLOCK_QUOTE ||
                           type == CMARK_NODE_LIST || type == CMARK_NODE_ITEM;
    if (!container) {
        const int startLine = std::max(1, cmark_node_get_start_line(node));
        const int endLine = std::max(startLine, cmark_node_get_end_line(node));
        for (int line = startLine; line <= endLine && line < covered->size(); ++line)
            (*covered)[line] = true;
    }
    for (cmark_node *child = cmark_node_first_child(node); child != nullptr;
         child = cmark_node_next(child))
        collectCoveredLines(child, covered);
}

QString extractDefinitionLines(const QString &text) {
    if (!text.contains(QStringLiteral("]:"))) return {};
    internal::ensureCmarkRegistered();
    std::unique_ptr<cmark_node, CmarkNodeDeleter> root(internal::parseCmark(text));
    if (!root) return {};
    const QStringList lines = text.split(QLatin1Char('\n'));
    QVector<bool> covered(lines.size() + 2, false);
    collectCoveredLines(root.get(), &covered);
    QStringList defs;
    QStringList region;
    bool regionHasDef = false;
    const auto flushRegion = [&]() {
        if (regionHasDef) defs.append(region);
        region.clear();
        regionHasDef = false;
    };
    for (qsizetype i = 0; i < lines.size(); ++i) {
        const QString &line = lines.at(i);
        if (covered.at(static_cast<int>(i) + 1) || line.trimmed().isEmpty()) {
            flushRegion();
            continue;
        }
        region.append(line);
        if (line.contains(QStringLiteral("]:"))) regionHasDef = true;
    }
    flushRegion();
    return defs.join(QLatin1Char('\n'));
}

QString refContextPrefix(const QString &defs) {
    if (defs.isEmpty()) return {};
    QString prefix = defs;
    if (!prefix.endsWith(QLatin1Char('\n'))) prefix += QLatin1Char('\n');
    prefix += QLatin1Char('\n');
    return prefix;
}

int offsetForLine(const QVector<int> &starts, int line) {
    if (line <= 1 || starts.isEmpty()) return 0;
    const int index = line - 1;
    if (index >= starts.size()) return starts.constLast();
    return starts.at(index);
}

bool isFenceOpenLine(const QString &line, QChar *fenceChar, int *fenceLen) {
    int k = 0;
    while (k < line.size() && k < 3 && line.at(k) == QLatin1Char(' ')) ++k;
    if (k >= line.size()) return false;
    const QChar marker = line.at(k);
    if (marker != QLatin1Char('`') && marker != QLatin1Char('~')) return false;
    int run = 0;
    while (k + run < line.size() && line.at(k + run) == marker) ++run;
    if (run < 3) return false;
    if (marker == QLatin1Char('`')) {
        for (qsizetype j = k + run; j < line.size(); ++j) {
            if (line.at(j) == QLatin1Char('`')) return false;
        }
    }
    *fenceChar = marker;
    *fenceLen = run;
    return true;
}

bool isFenceCloseLine(const QString &line, QChar fenceChar, int fenceLen) {
    int k = 0;
    while (k < line.size() && k < 3 && line.at(k) == QLatin1Char(' ')) ++k;
    if (k >= line.size() || line.at(k) != fenceChar) return false;
    int run = 0;
    while (k + run < line.size() && line.at(k + run) == fenceChar) ++run;
    if (run < fenceLen) return false;
    for (qsizetype j = k + run; j < line.size(); ++j) {
        if (!line.at(j).isSpace()) return false;
    }
    return true;
}

void fillMathTokens(Block *block) {
    if (block == nullptr) return;
    block->mathTokens.clear();
    if (block->hasMath) block->mathTokens = internal::scanInlineMathTokens(block->source);
}

bool blockContentEquals(const Block &a, const Block &b) {
    return a.kind == b.kind && a.status == b.status && a.source == b.source && a.html == b.html &&
           a.text == b.text && a.language == b.language && a.tex == b.tex &&
           a.hasMath == b.hasMath && a.streaming == b.streaming &&
           a.plainTextOnly == b.plainTextOnly && a.headingLevel == b.headingLevel;
}

struct LinePart {
    QString source;
    QString content;
    bool hasNewline = false;
};

std::vector<LinePart> splitLineParts(const QString &text) {
    std::vector<LinePart> out;
    qsizetype pos = 0;
    while (pos < text.size()) {
        const qsizetype nl = text.indexOf(QLatin1Char('\n'), pos);
        LinePart part;
        if (nl < 0) {
            part.source = text.mid(pos);
            part.content = part.source;
            part.hasNewline = false;
            out.push_back(std::move(part));
            break;
        }
        part.source = text.mid(pos, nl - pos + 1);
        part.content = text.mid(pos, nl - pos);
        if (part.content.endsWith(QLatin1Char('\r'))) part.content.chop(1);
        part.hasNewline = true;
        out.push_back(std::move(part));
        pos = nl + 1;
    }
    return out;
}

constexpr int kContainerSplitMin = 32;

bool isThematicBreakContent(const QString &content) {
    QChar marker;
    int count = 0;
    for (const QChar ch : content) {
        if (ch == QLatin1Char(' ') || ch == QLatin1Char('\t')) continue;
        if (ch != QLatin1Char('*') && ch != QLatin1Char('-') && ch != QLatin1Char('_'))
            return false;
        if (marker.isNull()) {
            marker = ch;
        } else if (ch != marker) {
            return false;
        }
        ++count;
    }
    return count >= 3;
}

struct SimpleItemLine {
    bool valid = false;
    bool ordered = false;
    QChar bullet;
    QChar orderedDelimiter;
    int number = 0;
    QString body;
};

bool parseSimpleItemLine(const QString &content, SimpleItemLine *out) {
    if (out == nullptr) return false;
    *out = SimpleItemLine{};
    if (content.isEmpty() || content.contains(QLatin1Char('\r'))) return false;
    if (isThematicBreakContent(content)) return false;
    const QChar first = content.at(0);
    if (first == QLatin1Char('-') || first == QLatin1Char('*') || first == QLatin1Char('+')) {
        if (content.size() < 2 || content.at(1) != QLatin1Char(' ')) return false;
        const QString body = content.mid(2);
        if (!body.isEmpty() && (body.at(0) == QLatin1Char(' ') || body.at(0) == QLatin1Char('\t')))
            return false;
        out->valid = true;
        out->ordered = false;
        out->bullet = first;
        out->body = body;
        return true;
    }
    if (!first.isDigit()) return false;
    qsizetype i = 0;
    qint64 number = 0;
    while (i < content.size() && i < 9 && content.at(i).isDigit()) {
        number = number * 10 + static_cast<qint64>(content.at(i).unicode() - '0');
        ++i;
    }
    if (i <= 0 || i >= content.size()) return false;
    const QChar delim = content.at(i);
    if (delim != QLatin1Char('.') && delim != QLatin1Char(')')) return false;
    ++i;
    if (i >= content.size() || content.at(i) != QLatin1Char(' ')) return false;
    const QString body = content.mid(i + 1);
    if (!body.isEmpty() && (body.at(0) == QLatin1Char(' ') || body.at(0) == QLatin1Char('\t')))
        return false;
    out->valid = true;
    out->ordered = true;
    out->orderedDelimiter = delim;
    out->number = static_cast<int>(number);
    out->body = body;
    return true;
}

bool sameListStyle(const SimpleItemLine &a, const SimpleItemLine &b) {
    if (a.ordered != b.ordered) return false;
    if (a.ordered) return a.orderedDelimiter == b.orderedDelimiter;
    return a.bullet == b.bullet;
}

bool listPrefixPossible(const QString &content, const SimpleItemLine &style) {
    if (content.isEmpty()) return true;
    if (content.contains(QLatin1Char('\r'))) return false;
    if (!style.ordered) {
        if (content.at(0) != style.bullet) return false;
        if (content.size() == 1) return true;
        if (content.at(1) != QLatin1Char(' ')) return false;
        if (content.size() == 2) return true;
        return content.at(2) != QLatin1Char(' ') && content.at(2) != QLatin1Char('\t');
    }
    qsizetype i = 0;
    while (i < content.size() && i < 9 && content.at(i).isDigit()) ++i;
    if (i == 0) return false;
    if (i == content.size()) return i <= 9;
    if (i > 9) return false;
    if (content.at(i) != style.orderedDelimiter) return false;
    ++i;
    if (i == content.size()) return true;
    if (content.at(i) != QLatin1Char(' ')) return false;
    ++i;
    if (i == content.size()) return true;
    return content.at(i) != QLatin1Char(' ') && content.at(i) != QLatin1Char('\t');
}

bool makeProvisionalBlock(const QString &source, const RenderOptions &options, bool streaming,
                          Block *out) {
    if (out == nullptr) return false;
    const RenderDocumentResult rendered = renderMarkdownToRichText(source, options);
    out->kind = BlockKind::Markdown;
    out->status = BlockStatus::Normal;
    out->source = source;
    out->html = rendered.html;
    out->text = source;
    out->hasMath = rendered.hasMath;
    out->streaming = streaming;
    fillMathTokens(out);
    return true;
}

bool makeListItemBlock(const LinePart &line, const SimpleItemLine &item, bool ordered, int ordinal,
                       bool streaming, const RenderOptions &options, Block *out) {
    if (out == nullptr) return false;
    const QString snippet = QStringLiteral("- ") + item.body;
    if (!snippet.contains(QLatin1Char('$'))) {
        std::unique_ptr<cmark_node, CmarkNodeDeleter> root(internal::parseCmark(snippet));
        if (!root) return false;
        cmark_node *first = cmark_node_first_child(root.get());
        if (first == nullptr || cmark_node_get_type(first) != CMARK_NODE_LIST) return false;
    }
    internal::RenderResult rendered = internal::renderMarkdownBlockWithMath(snippet, options);
    // 单条「- x」片段恒为顶层列表：开标签与 renderer 的深度 class 同形（<ul class="sd-l1">）
    const QString ulOpen = QStringLiteral("<ul class=\"sd-l1\">");
    if (!rendered.html.startsWith(ulOpen) || !rendered.html.endsWith(QStringLiteral("</ul>")))
        return false;
    QString html = std::move(rendered.html);
    if (ordered) {
        const QString open = ordinal == 1
                                 ? QStringLiteral("<ol class=\"sd-l1\">")
                                 : QStringLiteral("<ol start=\"%1\" class=\"sd-l1\">").arg(ordinal);
        html.replace(0, ulOpen.size(), open);
        html.replace(html.size() - 5, 5, QStringLiteral("</ol>"));
    }
    QString inner = std::move(rendered.plainText);
    if (inner.startsWith(QStringLiteral("- "))) inner = inner.mid(2);
    out->kind = BlockKind::Markdown;
    out->status = BlockStatus::Normal;
    out->source = line.source;
    out->html = std::move(html);
    out->text =
        ordered ? QStringLiteral("%1. ").arg(ordinal) + inner : QStringLiteral("- ") + inner;
    out->hasMath = rendered.hasMath;
    out->plainTextOnly = rendered.hasMath ? false : rendered.plainTextOnly;
    out->headingLevel = rendered.headingLevel;
    out->streaming = streaming;
    if (out->hasMath)
        out->mathTokens = internal::scanInlineMathTokens(line.source);
    else
        out->mathTokens.clear();
    return true;
}

// 与 renderer.cpp 的 renderTable 同形：只发结构类，表现归宿主默认样式表（长表格
// 拆分路径与流式快路径必须与小表格走同一套标签，否则同一文档内样式不一致）
QString tableOpenTag() { return QStringLiteral("<table class=\"sd-table\">"); }

int columnWidthPercent(int index, int columns) {
    if (columns <= 0) return 100;
    const int base = 100 / columns;
    const int remainder = 100 % columns;
    return base + (index < remainder ? 1 : 0);
}

QString injectCellWidths(const QString &rowHtml, int columns) {
    QString out;
    out.reserve(rowHtml.size() + 64);
    int cellIndex = 0;
    qsizetype i = 0;
    while (i < rowHtml.size()) {
        if (i + 4 <= rowHtml.size() && (rowHtml.mid(i, 4) == QStringLiteral("<th>") ||
                                        rowHtml.mid(i, 4) == QStringLiteral("<td>"))) {
            const QString tag = rowHtml.mid(i, 3);
            const int pct = columnWidthPercent(cellIndex % std::max(columns, 1), columns);
            out += tag;
            out += QStringLiteral(" width=\"%1%\">").arg(pct);
            ++cellIndex;
            i += 4;
        } else {
            out += rowHtml.at(i);
            ++i;
        }
    }
    return out;
}

struct TableContext {
    QString headerLine;
    QString delimiterLine;
    int columns = 0;
};

struct FragmentResult {
    bool ok = false;
    QString html;
    QString text;
    bool hasMath = false;
};

bool renderTableHeaderFragment(const QString &headerLine, const QString &delimiterLine,
                               const RenderOptions &options, int maxColumns, TableContext *ctx,
                               FragmentResult *out) {
    if (headerLine.contains(QLatin1Char('\r')) || delimiterLine.contains(QLatin1Char('\r')))
        return false;
    const QString snippet =
        headerLine + QStringLiteral("\n") + delimiterLine + QStringLiteral("\n");
    std::unique_ptr<cmark_node, CmarkNodeDeleter> root(internal::parseCmark(snippet));
    if (!root) return false;
    cmark_node *table = cmark_node_first_child(root.get());
    if (table == nullptr || !sameTypeString(table, "table")) return false;
    cmark_node *headerRow = cmark_node_first_child(table);
    if (headerRow == nullptr) return false;
    int columns = 0;
    for (cmark_node *cell = cmark_node_first_child(headerRow); cell != nullptr;
         cell = cmark_node_next(cell))
        ++columns;
    if (columns <= 0 || (maxColumns > 0 && columns > maxColumns)) return false;
    internal::RenderResult rendered = internal::renderTopLevel(table, options);
    const qsizetype trStart = rendered.html.indexOf(QStringLiteral("<tr>"));
    const qsizetype trEnd = rendered.html.indexOf(QStringLiteral("</tr>"), trStart);
    if (trStart < 0 || trEnd < 0) return false;
    const QString rowHtml = rendered.html.mid(trStart, trEnd + 5 - trStart);
    if (ctx != nullptr) {
        ctx->headerLine = headerLine;
        ctx->delimiterLine = delimiterLine;
        ctx->columns = columns;
    }
    if (out != nullptr) {
        out->ok = true;
        out->html =
            tableOpenTag() + injectCellWidths(rowHtml, columns) + QStringLiteral("</table>");
        out->text = rendered.plainText.trimmed();
        out->hasMath = rendered.hasMath;
    }
    return true;
}

bool renderTableRowFragment(const TableContext &ctx, const QString &rowLine,
                            const RenderOptions &options, FragmentResult *out) {
    if (rowLine.contains(QLatin1Char('\r')) || rowLine.trimmed().isEmpty()) return false;
    const QString snippet = ctx.headerLine + QStringLiteral("\n") + ctx.delimiterLine +
                            QStringLiteral("\n") + rowLine + QStringLiteral("\n");
    std::unique_ptr<cmark_node, CmarkNodeDeleter> root(internal::parseCmark(snippet));
    if (!root) return false;
    cmark_node *table = cmark_node_first_child(root.get());
    if (table == nullptr || !sameTypeString(table, "table")) return false;
    cmark_node *firstRow = cmark_node_first_child(table);
    if (firstRow == nullptr) return false;
    cmark_node *dataRow = cmark_node_next(firstRow);
    if (dataRow == nullptr) return false;
    internal::RenderResult rendered = internal::renderTopLevel(table, options);
    const qsizetype firstEnd = rendered.html.indexOf(QStringLiteral("</tr>"));
    if (firstEnd < 0) return false;
    const qsizetype trStart = rendered.html.indexOf(QStringLiteral("<tr>"), firstEnd + 5);
    const qsizetype trEnd = rendered.html.indexOf(QStringLiteral("</tr>"), trStart);
    if (trStart < 0 || trEnd < 0) return false;
    const QString rowHtml = rendered.html.mid(trStart, trEnd + 5 - trStart);
    if (out != nullptr) {
        out->ok = true;
        out->html =
            tableOpenTag() + injectCellWidths(rowHtml, ctx.columns) + QStringLiteral("</table>");
        out->text = rowLine;
        out->hasMath = rendered.hasMath;
    }
    return true;
}

struct FastBuild {
    bool valid = false;
    std::vector<Block> frozen;
    bool hasPending = false;
    QString pending;
    Block pendingBlock;
    bool ordered = false;
    QChar bullet;
    QChar orderedDelimiter;
    int listStart = 1;
    int nextOrdinal = 1;
    TableContext table;
};

bool buildListFast(const QString &buffer, bool styleKnown, const SimpleItemLine &baseStyle,
                   int nextOrdinal, const RenderOptions &options, bool requireCompleteLine,
                   FastBuild *out) {
    if (out == nullptr) return false;
    const std::vector<LinePart> lines = splitLineParts(buffer);
    if (lines.empty()) return false;
    SimpleItemLine style = baseStyle;
    bool haveStyle = styleKnown;
    int ordinal = nextOrdinal;
    FastBuild result;
    for (const LinePart &line : lines) {
        if (line.hasNewline) {
            SimpleItemLine parsed;
            if (!parseSimpleItemLine(line.content, &parsed)) return false;
            if (!haveStyle) {
                style = parsed;
                haveStyle = true;
                result.ordered = style.ordered;
                result.bullet = style.bullet;
                result.orderedDelimiter = style.orderedDelimiter;
                result.listStart = style.ordered ? style.number : 1;
                ordinal = style.ordered ? style.number : 1;
            } else if (!sameListStyle(style, parsed)) {
                return false;
            }
            Block block;
            if (!makeListItemBlock(line, parsed, style.ordered, ordinal, false, options, &block))
                return false;
            ++ordinal;
            result.frozen.push_back(std::move(block));
        } else if (!line.content.isEmpty()) {
            if (!haveStyle) return false;
            if (!listPrefixPossible(line.content, style)) return false;
            result.hasPending = true;
            result.pending = line.source;
            SimpleItemLine parsed;
            Block pending;
            if (parseSimpleItemLine(line.content, &parsed) && sameListStyle(style, parsed) &&
                makeListItemBlock(line, parsed, style.ordered, ordinal, true, options, &pending)) {
                pending.streaming = true;
            } else {
                if (!makeProvisionalBlock(line.source, options, true, &pending)) return false;
            }
            result.pendingBlock = std::move(pending);
        }
    }
    if (requireCompleteLine && !haveStyle) return false;
    result.valid = true;
    result.nextOrdinal = ordinal;
    if (!haveStyle) {
        result.ordered = baseStyle.ordered;
        result.bullet = baseStyle.bullet;
        result.orderedDelimiter = baseStyle.orderedDelimiter;
    }
    *out = std::move(result);
    return true;
}

bool buildTableActivation(const QString &buffer, const RenderOptions &options, int maxColumns,
                          FastBuild *out) {
    if (out == nullptr) return false;
    const std::vector<LinePart> lines = splitLineParts(buffer);
    if (lines.size() < 2 || !lines[0].hasNewline || !lines[1].hasNewline) return false;
    TableContext ctx;
    FragmentResult headerFrag;
    if (!renderTableHeaderFragment(lines[0].content, lines[1].content, options, maxColumns, &ctx,
                                   &headerFrag))
        return false;
    FastBuild result;
    result.table = ctx;
    Block headerBlock;
    headerBlock.kind = BlockKind::Markdown;
    headerBlock.status = BlockStatus::Normal;
    headerBlock.source = lines[0].source + lines[1].source;
    headerBlock.html = headerFrag.html;
    headerBlock.text = headerFrag.text;
    headerBlock.hasMath = headerFrag.hasMath;
    headerBlock.streaming = false;
    fillMathTokens(&headerBlock);
    result.frozen.push_back(std::move(headerBlock));
    for (size_t i = 2; i < lines.size(); ++i) {
        const LinePart &line = lines[i];
        if (line.hasNewline) {
            if (line.content.trimmed().isEmpty()) return false;
            FragmentResult rowFrag;
            if (!renderTableRowFragment(ctx, line.content, options, &rowFrag)) return false;
            Block rowBlock;
            rowBlock.kind = BlockKind::Markdown;
            rowBlock.status = BlockStatus::Normal;
            rowBlock.source = line.source;
            rowBlock.html = rowFrag.html;
            rowBlock.text = rowFrag.text;
            rowBlock.hasMath = rowFrag.hasMath;
            rowBlock.streaming = false;
            fillMathTokens(&rowBlock);
            result.frozen.push_back(std::move(rowBlock));
        } else if (!line.content.isEmpty()) {
            result.hasPending = true;
            result.pending = line.source;
            FragmentResult rowFrag;
            Block pending;
            if (renderTableRowFragment(ctx, line.content, options, &rowFrag)) {
                pending.kind = BlockKind::Markdown;
                pending.status = BlockStatus::Normal;
                pending.source = line.source;
                pending.html = rowFrag.html;
                pending.text = rowFrag.text;
                pending.hasMath = rowFrag.hasMath;
                pending.streaming = true;
                fillMathTokens(&pending);
            } else if (!makeProvisionalBlock(line.source, options, true, &pending)) {
                return false;
            }
            result.pendingBlock = std::move(pending);
        }
    }
    result.valid = true;
    *out = std::move(result);
    return true;
}

bool buildTableRowsFast(const QString &buffer, const TableContext &ctx,
                        const RenderOptions &options, FastBuild *out) {
    if (out == nullptr) return false;
    const std::vector<LinePart> lines = splitLineParts(buffer);
    FastBuild result;
    for (const LinePart &line : lines) {
        if (line.hasNewline) {
            if (line.content.trimmed().isEmpty()) return false;
            FragmentResult rowFrag;
            if (!renderTableRowFragment(ctx, line.content, options, &rowFrag)) return false;
            Block rowBlock;
            rowBlock.kind = BlockKind::Markdown;
            rowBlock.status = BlockStatus::Normal;
            rowBlock.source = line.source;
            rowBlock.html = rowFrag.html;
            rowBlock.text = rowFrag.text;
            rowBlock.hasMath = rowFrag.hasMath;
            rowBlock.streaming = false;
            fillMathTokens(&rowBlock);
            result.frozen.push_back(std::move(rowBlock));
        } else if (!line.content.isEmpty()) {
            result.hasPending = true;
            result.pending = line.source;
            FragmentResult rowFrag;
            Block pending;
            if (renderTableRowFragment(ctx, line.content, options, &rowFrag)) {
                pending.kind = BlockKind::Markdown;
                pending.status = BlockStatus::Normal;
                pending.source = line.source;
                pending.html = rowFrag.html;
                pending.text = rowFrag.text;
                pending.hasMath = rowFrag.hasMath;
                pending.streaming = true;
                fillMathTokens(&pending);
            } else if (!makeProvisionalBlock(line.source, options, true, &pending)) {
                return false;
            }
            result.pendingBlock = std::move(pending);
        }
    }
    result.valid = true;
    *out = std::move(result);
    return true;
}

bool trySplitSimpleListSource(const QString &source, const RenderOptions &options, bool streaming,
                              bool isLastTop, std::vector<Block> *out) {
    if (source.isEmpty()) return false;
    std::vector<LinePart> lines = splitLineParts(source);
    if (lines.empty()) return false;
    QString trailingBlanks;
    while (!lines.empty() && lines.back().content.trimmed().isEmpty()) {
        if (lines.back().hasNewline || !lines.back().source.isEmpty()) {
            trailingBlanks.prepend(lines.back().source);
        }
        lines.pop_back();
    }
    if (lines.size() < static_cast<size_t>(kContainerSplitMin)) return false;
    SimpleItemLine style;
    bool haveStyle = false;
    int ordinal = 1;
    std::vector<Block> fragments;
    for (const LinePart &line : lines) {
        SimpleItemLine parsed;
        if (!parseSimpleItemLine(line.content, &parsed)) return false;
        if (!haveStyle) {
            style = parsed;
            haveStyle = true;
            ordinal = style.ordered ? style.number : 1;
        } else if (!sameListStyle(style, parsed)) {
            return false;
        }
        Block block;
        if (!makeListItemBlock(line, parsed, style.ordered, ordinal, false, options, &block))
            return false;
        ++ordinal;
        block.streaming = false;
        fragments.push_back(std::move(block));
    }
    if (!trailingBlanks.isEmpty()) fragments.back().source += trailingBlanks;
    if (streaming && isLastTop && !fragments.empty()) fragments.back().streaming = true;
    *out = std::move(fragments);
    return true;
}

bool trySplitSimpleTableSource(const QString &source, const RenderOptions &options, bool streaming,
                               bool isLastTop, int maxColumns, std::vector<Block> *out) {
    if (source.isEmpty()) return false;
    std::vector<LinePart> lines = splitLineParts(source);
    if (lines.size() < 2) return false;
    QString trailingBlanks;
    while (!lines.empty() && lines.back().content.trimmed().isEmpty()) {
        trailingBlanks.prepend(lines.back().source);
        lines.pop_back();
    }
    if (std::cmp_less(lines.size(), kContainerSplitMin + 2)) return false;
    TableContext ctx;
    FragmentResult headerFrag;
    if (!renderTableHeaderFragment(lines[0].content, lines[1].content, options, maxColumns, &ctx,
                                   &headerFrag))
        return false;
    std::vector<Block> fragments;
    Block headerBlock;
    headerBlock.kind = BlockKind::Markdown;
    headerBlock.status = BlockStatus::Normal;
    headerBlock.source = lines[0].source + lines[1].source;
    headerBlock.html = headerFrag.html;
    headerBlock.text = headerFrag.text;
    headerBlock.hasMath = headerFrag.hasMath;
    fillMathTokens(&headerBlock);
    fragments.push_back(std::move(headerBlock));
    for (size_t i = 2; i < lines.size(); ++i) {
        if (lines[i].content.trimmed().isEmpty()) return false;
        FragmentResult rowFrag;
        if (!renderTableRowFragment(ctx, lines[i].content, options, &rowFrag)) return false;
        Block rowBlock;
        rowBlock.kind = BlockKind::Markdown;
        rowBlock.status = BlockStatus::Normal;
        rowBlock.source = lines[i].source;
        rowBlock.html = rowFrag.html;
        rowBlock.text = rowFrag.text;
        rowBlock.hasMath = rowFrag.hasMath;
        fillMathTokens(&rowBlock);
        fragments.push_back(std::move(rowBlock));
    }
    if (!trailingBlanks.isEmpty()) fragments.back().source += trailingBlanks;
    for (Block &block : fragments) block.streaming = false;
    if (streaming && isLastTop && !fragments.empty()) fragments.back().streaming = true;
    *out = std::move(fragments);
    return true;
}

}  // namespace

IncrementalParser::IncrementalParser(ParseLimits limits, RenderOptions options)
    : m_limits(limits), m_options(std::move(options)) {}

IncrementalParser::~IncrementalParser() = default;

quint64 IncrementalParser::nextId() { return m_nextId++; }

void IncrementalParser::resetFastState() { m_fast = FastState{}; }

bool IncrementalParser::unclosedFence(const QString &source) {
    const QStringList lines = source.split(QLatin1Char('\n'));
    bool open = false;
    QChar fenceChar;
    int fenceLen = 0;
    for (const QString &line : lines) {
        if (!open) {
            if (isFenceOpenLine(line, &fenceChar, &fenceLen)) open = true;
        } else if (isFenceCloseLine(line, fenceChar, fenceLen)) {
            open = false;
        }
    }
    return open;
}

bool IncrementalParser::endsWithBlankLine(const QString &source) {
    const QStringList lines = source.split(QLatin1Char('\n'));
    int idx = static_cast<int>(lines.size()) - 1;
    if (idx >= 0 && lines.at(idx).isEmpty()) --idx;
    return idx >= 0 && lines.at(idx).trimmed().isEmpty();
}

void IncrementalParser::applyParsed(const std::vector<Block> &parsed, bool streaming) {
    if (parsed.empty()) return;
    const int oldFrozen = m_frozenCount;
    const int oldCount = static_cast<int>(m_blocks.size());
    const int oldTailCount = std::max(0, oldCount - oldFrozen);
    const int n = static_cast<int>(parsed.size());
    int freezeCount = 0;
    while (freezeCount < n - 1) {
        int groupEnd = freezeCount;
        const int groupId = parsed[static_cast<size_t>(freezeCount)].groupId;
        if (groupId != 0) {
            while (groupEnd + 1 < n && parsed[static_cast<size_t>(groupEnd) + 1].groupId == groupId)
                ++groupEnd;
        }
        if (groupEnd >= n - 1) break;
        if (!endsWithBlankLine(parsed[static_cast<size_t>(groupEnd)].source)) break;
        freezeCount = groupEnd + 1;
    }

    std::vector<Block> tailBlocks;
    tailBlocks.reserve(static_cast<size_t>(n));
    for (int i = 0; i < n; ++i) {
        Block block = parsed[static_cast<size_t>(i)];
        const bool isTail = i >= freezeCount;
        block.streaming = streaming && isTail;
        if (!block.streaming)
            block.status =
                block.status == BlockStatus::Incomplete ? BlockStatus::Normal : block.status;
        if (i < oldTailCount) {
            const Block &old = m_blocks[static_cast<size_t>(oldFrozen) + static_cast<size_t>(i)];
            block.id = old.id;
            block.revision = blockContentEquals(old, block) ? old.revision : old.revision + 1;
        } else {
            block.id = nextId();
            block.revision = 1;
        }
        tailBlocks.push_back(std::move(block));
    }

    const int copyCount = std::min(oldTailCount, n);
    for (int i = 0; i < copyCount; ++i)
        m_blocks[static_cast<size_t>(oldFrozen) + static_cast<size_t>(i)] =
            std::move(tailBlocks[static_cast<size_t>(i)]);
    if (n > oldTailCount) {
        for (int i = oldTailCount; i < n; ++i)
            m_blocks.push_back(std::move(tailBlocks[static_cast<size_t>(i)]));
    } else if (n < oldTailCount) {
        m_blocks.resize(static_cast<size_t>(oldFrozen) + static_cast<size_t>(n));
    }
    m_frozenCount = oldFrozen + freezeCount;

    QString tail;
    for (int i = freezeCount; i < n; ++i) tail += parsed[static_cast<size_t>(i)].source;
    m_tail = std::move(tail);
    m_hasTail = true;
}

bool isDisplayMathParagraph(const QString &source, bool streaming) {
    const QString trimmed = source.trimmed();
    QString close;
    if (trimmed.startsWith(QStringLiteral("$$")))
        close = QStringLiteral("$$");
    else if (trimmed.startsWith(QStringLiteral("\\[")))
        close = QStringLiteral("\\]");
    else
        return false;
    const qsizetype closePos = trimmed.indexOf(close, 2);
    if (closePos >= 0) {
        // 只有整体为 $$…$$ / \[…\] 的段落才是块级数学；闭合后还有尾文则降级 Markdown。
        return closePos == trimmed.size() - close.size();
    }
    // 仅流式未闭合的数学段落先按 Incomplete MathBlock 展示原文。
    return streaming;
}

std::expected<std::vector<Block>, ParseError> IncrementalParser::parseBlocks(
    const QString &text, bool streaming, const QString &refPrefix) {
    std::vector<Block> result;
    if (text.isEmpty()) return result;

    internal::ensureCmarkRegistered();
    const QString combined = refPrefix.isEmpty() ? text : refPrefix + text;
    const qsizetype prefixLen = refPrefix.size();
    std::unique_ptr<cmark_node, CmarkNodeDeleter> root(internal::parseCmark(combined));
    if (!root) {
        return std::unexpected(ParseError{ParseErrorCode::ParserFailure,
                                          QStringLiteral("cmark-gfm failed to parse document")});
    }
    if (m_limits.maxNestingDepth > 0 && astDepthExceeds(root.get(), m_limits.maxNestingDepth, 0)) {
        return std::unexpected(ParseError{ParseErrorCode::NestingTooDeep,
                                          QStringLiteral("nesting depth exceeds limit")});
    }

    const QVector<int> starts = lineStartOffsets(combined);
    std::vector<cmark_node *> tops;
    for (cmark_node *node = cmark_node_first_child(root.get()); node != nullptr;
         node = cmark_node_next(node)) {
        if (prefixLen > 0) {
            const int startLine = std::max(1, cmark_node_get_start_line(node));
            const int nodeOffset = offsetForLine(starts, startLine);
            if (nodeOffset < prefixLen) continue;
        }
        tops.push_back(node);
    }
    if (tops.empty()) {
        if (!text.trimmed().isEmpty()) {
            Block block;
            block.kind = BlockKind::Markdown;
            block.status = BlockStatus::Normal;
            block.source = text;
            block.streaming = streaming;
            result.push_back(std::move(block));
        }
        return result;
    }

    if (tops.size() > static_cast<size_t>(std::max(m_limits.maxBlocks, 0))) {
        return std::unexpected(
            ParseError{ParseErrorCode::TooManyBlocks, QStringLiteral("block count exceeds limit")});
    }
    std::vector<int> offsets;
    offsets.reserve(tops.size());
    for (size_t i = 0; i < tops.size(); ++i) {
        const int startLine = std::max(1, cmark_node_get_start_line(tops[i]));
        int offset = 0;
        if (i > 0) {
            offset = offsetForLine(starts, startLine) - static_cast<int>(prefixLen);
            offset = std::clamp(offset, 0, static_cast<int>(text.size()));
            offset = std::max(offset, offsets.back());
        }
        offsets.push_back(offset);
    }

    int nextGroupId = 1;
    result.reserve(tops.size());
    for (size_t i = 0; i < tops.size(); ++i) {
        cmark_node *node = tops[i];
        const int start = offsets[i];
        const int end = (i + 1 < offsets.size()) ? offsets[i + 1] : static_cast<int>(text.size());
        const QString source = text.mid(start, std::max(0, end - start));
        const bool isLast = i + 1 == tops.size();

        const cmark_node_type type = cmark_node_get_type(node);
        if (type == CMARK_NODE_LIST) {
            std::vector<Block> fragments;
            if (trySplitSimpleListSource(source, m_options, streaming, isLast, &fragments)) {
                if (std::cmp_greater(result.size() + fragments.size(), m_limits.maxBlocks)) {
                    return std::unexpected(ParseError{ParseErrorCode::TooManyBlocks,
                                                      QStringLiteral("block count exceeds limit")});
                }
                const int groupId = nextGroupId++;
                for (size_t f = 0; f < fragments.size(); ++f) {
                    fragments[f].groupId = groupId;
                    fragments[f].groupLast = (f + 1 == fragments.size());
                }
                for (Block &block : fragments) result.push_back(std::move(block));
                continue;
            }
        }
        if (sameTypeString(node, "table")) {
            std::vector<Block> fragments;
            if (trySplitSimpleTableSource(source, m_options, streaming, isLast,
                                          m_limits.maxTableColumns, &fragments)) {
                if (std::cmp_greater(result.size() + fragments.size(), m_limits.maxBlocks)) {
                    return std::unexpected(ParseError{ParseErrorCode::TooManyBlocks,
                                                      QStringLiteral("block count exceeds limit")});
                }
                const int groupId = nextGroupId++;
                for (size_t f = 0; f < fragments.size(); ++f) {
                    fragments[f].groupId = groupId;
                    fragments[f].groupLast = (f + 1 == fragments.size());
                }
                for (Block &block : fragments) result.push_back(std::move(block));
                continue;
            }
            int columns = 0;
            if (cmark_node *headerRow = cmark_node_first_child(node); headerRow != nullptr) {
                for (cmark_node *cell = cmark_node_first_child(headerRow); cell != nullptr;
                     cell = cmark_node_next(cell))
                    ++columns;
            }
            if (columns > m_limits.maxTableColumns) {
                return std::unexpected(ParseError{ParseErrorCode::ParserFailure,
                                                  QStringLiteral("table column limit exceeded")});
            }
        }

        Block block;
        block.source = source;
        block.streaming = streaming && isLast;

        if (type == CMARK_NODE_CODE_BLOCK) {
            if (m_limits.maxFenceBytes > 0 &&
                utf8Size(QStringView(source)) > m_limits.maxFenceBytes) {
                return std::unexpected(ParseError{ParseErrorCode::SourceTooLarge,
                                                  QStringLiteral("fence exceeds size limit")});
            }
            block.kind = BlockKind::CodeBlock;
            block.text = QString::fromUtf8(cmark_node_get_literal(node));
            const QString info = QString::fromUtf8(cmark_node_get_fence_info(node)).trimmed();
            block.language = info.section(QLatin1Char(' '), 0, 0).trimmed();
            if (streaming && unclosedFence(block.source)) block.status = BlockStatus::Incomplete;
        } else if (type == CMARK_NODE_PARAGRAPH &&
                   isDisplayMathParagraph(block.source, streaming)) {
            const QString trimmed = block.source.trimmed();
            block.kind = BlockKind::MathBlock;
            const QString close = trimmed.startsWith(QStringLiteral("\\[")) ? QStringLiteral("\\]")
                                                                            : QStringLiteral("$$");
            const bool closed = trimmed.size() >= 4 && trimmed.endsWith(close) &&
                                trimmed.indexOf(close, 2) == trimmed.size() - close.size();
            if (closed) {
                block.tex = trimmed.mid(2, trimmed.size() - 4).trimmed();
            } else {
                block.tex = trimmed.mid(2).trimmed();
                block.status = BlockStatus::Incomplete;
            }
            block.text = block.tex;
        } else {
            block.kind = BlockKind::Markdown;
            if (streaming && isLast && block.source.size() > m_limits.maxTailRenderBytes) {
                block.status = BlockStatus::Deferred;
                block.text = block.source;
                block.html.clear();
                block.hasMath = false;
            } else {
                const QVector<InlineMathToken> preTokens =
                    internal::scanInlineMathTokens(block.source);
                internal::RenderResult rendered;
                if (!preTokens.isEmpty())
                    rendered = internal::renderMarkdownBlockWithMath(block.source, m_options);
                else
                    rendered = internal::renderTopLevel(node, m_options);
                block.html = std::move(rendered.html);
                block.text = std::move(rendered.plainText);
                block.hasMath = rendered.hasMath;
                block.plainTextOnly = rendered.hasMath ? false : rendered.plainTextOnly;
                block.headingLevel = rendered.headingLevel;
                if (block.hasMath) {
                    block.mathTokens = rendered.mathTokens.isEmpty()
                                           ? internal::scanInlineMathTokens(block.source)
                                           : std::move(rendered.mathTokens);
                }
            }
        }
        result.push_back(std::move(block));
    }
    if (std::cmp_greater(result.size(), m_limits.maxBlocks)) {
        return std::unexpected(
            ParseError{ParseErrorCode::TooManyBlocks, QStringLiteral("block count exceeds limit")});
    }
    return result;
}

bool IncrementalParser::tryActivateFastContainer(const QString &buffer, ParseUpdate *update) {
    if (m_fast.kind != FastContainerKind::None || buffer.isEmpty()) return false;
    FastBuild build;
    FastState state;
    bool ok = false;
    if (buildListFast(buffer, false, SimpleItemLine{}, 1, m_options, true, &build) &&
        static_cast<int>(build.frozen.size()) >= kContainerSplitMin) {
        state.kind = FastContainerKind::List;
        state.ordered = build.ordered;
        state.bullet = build.bullet;
        state.orderedDelimiter = build.orderedDelimiter;
        state.listStart = build.listStart;
        state.nextOrdinal = build.nextOrdinal;
        ok = true;
    } else {
        if (!buildTableActivation(buffer, m_options, m_limits.maxTableColumns, &build) ||
            static_cast<int>(build.frozen.size()) < kContainerSplitMin + 1)
            return false;
        state.kind = FastContainerKind::Table;
        state.tableHeaderLine = build.table.headerLine;
        state.tableDelimiterLine = build.table.delimiterLine;
        state.tableColumns = build.table.columns;
        ok = true;
    }
    if (!ok) return false;
    const int base = m_frozenCount;
    const int total = base + static_cast<int>(build.frozen.size()) + (build.hasPending ? 1 : 0);
    if (total > m_limits.maxBlocks) return false;

    m_blocks.resize(static_cast<size_t>(base));
    for (Block &block : build.frozen) {
        block.id = nextId();
        block.revision = 1;
        block.streaming = false;
        block.groupId = 0;
        block.groupLast = false;
        m_blocks.push_back(std::move(block));
    }
    const int frozenAfter = base + static_cast<int>(build.frozen.size());
    if (build.hasPending) {
        Block pending = std::move(build.pendingBlock);
        pending.id = nextId();
        pending.revision = 1;
        pending.streaming = true;
        pending.groupId = 0;
        pending.groupLast = false;
        m_blocks.push_back(std::move(pending));
    }
    m_frozenCount = frozenAfter;
    state.baseFrozen = base;
    m_fast = state;
    m_tail = build.hasPending ? build.pending : QString();
    m_hasTail = true;
    *update = ParseUpdate{false, base};
    return true;
}

std::expected<ParseUpdate, ParseError> IncrementalParser::appendFastContainer(
    const QString &buffer, const QString &oldPending, int oldLength) {
    Q_UNUSED(oldPending);
    Q_UNUSED(oldLength);
    const int base = m_fast.baseFrozen;
    const int oldFrozenIndex = m_frozenCount;
    const int oldBlocksSize = static_cast<int>(m_blocks.size());
    const bool oldHadTail = oldBlocksSize > oldFrozenIndex;
    const Block oldTail = oldHadTail ? m_blocks[static_cast<size_t>(oldFrozenIndex)] : Block{};

    FastBuild build;
    bool ok = false;
    if (m_fast.kind == FastContainerKind::List) {
        SimpleItemLine style;
        style.valid = true;
        style.ordered = m_fast.ordered;
        style.bullet = m_fast.bullet;
        style.orderedDelimiter = m_fast.orderedDelimiter;
        style.number = m_fast.listStart;
        ok = buildListFast(buffer, true, style, m_fast.nextOrdinal, m_options, false, &build);
    } else if (m_fast.kind == FastContainerKind::Table) {
        TableContext ctx;
        ctx.headerLine = m_fast.tableHeaderLine;
        ctx.delimiterLine = m_fast.tableDelimiterLine;
        ctx.columns = m_fast.tableColumns;
        ok = buildTableRowsFast(buffer, ctx, m_options, &build);
    }
    if (!ok) {
        QString merged;
        for (int i = base; i < oldFrozenIndex; ++i)
            merged += m_blocks[static_cast<size_t>(i)].source;
        merged += buffer;
        auto parsed = parseBlocks(merged, true);
        if (!parsed) return std::unexpected(parsed.error());
        m_blocks.resize(static_cast<size_t>(base));
        m_frozenCount = base;
        m_fast = FastState{};
        m_tail.clear();
        m_hasTail = false;
        applyParsed(parsed.value(), true);
        return ParseUpdate{false, base};
    }
    const int frozenCount = oldFrozenIndex + static_cast<int>(build.frozen.size());
    const int total = frozenCount + (build.hasPending ? 1 : 0);
    if (total > m_limits.maxBlocks) {
        return std::unexpected(
            ParseError{ParseErrorCode::TooManyBlocks, QStringLiteral("block count exceeds limit")});
    }

    if (oldHadTail) m_blocks.resize(static_cast<size_t>(oldFrozenIndex));
    bool firstNew = true;
    for (Block &block : build.frozen) {
        block.streaming = false;
        block.groupId = 0;
        block.groupLast = false;
        if (firstNew && oldHadTail) {
            block.id = oldTail.id;
            block.revision =
                blockContentEquals(oldTail, block) ? oldTail.revision : oldTail.revision + 1;
        } else {
            block.id = nextId();
            block.revision = 1;
        }
        firstNew = false;
        m_blocks.push_back(std::move(block));
    }
    m_frozenCount = frozenCount;
    if (build.hasPending) {
        Block pending = std::move(build.pendingBlock);
        pending.streaming = true;
        pending.groupId = 0;
        pending.groupLast = false;
        if (oldHadTail && build.frozen.empty()) {
            pending.id = oldTail.id;
            pending.revision =
                blockContentEquals(oldTail, pending) ? oldTail.revision : oldTail.revision + 1;
        } else {
            pending.id = nextId();
            pending.revision = 1;
        }
        m_blocks.push_back(std::move(pending));
    }
    if (m_fast.kind == FastContainerKind::List) m_fast.nextOrdinal = build.nextOrdinal;
    m_tail = build.hasPending ? build.pending : QString();
    m_hasTail = true;
    return ParseUpdate{false, oldFrozenIndex};
}

std::expected<ParseUpdate, ParseError> IncrementalParser::finishFastContainer() {
    const int base = m_fast.baseFrozen;
    const int oldFrozenIndex = m_frozenCount;
    const int oldBlocksSize = static_cast<int>(m_blocks.size());
    const bool oldHadTail = oldBlocksSize > oldFrozenIndex;
    const Block oldTail = oldHadTail ? m_blocks[static_cast<size_t>(oldFrozenIndex)] : Block{};
    const QString pendingSource = m_tail;
    if (pendingSource.isEmpty()) {
        for (Block &block : m_blocks) block.streaming = false;
        m_fast = FastState{};
        m_tail.clear();
        m_hasTail = false;
        return ParseUpdate{false, oldFrozenIndex};
    }

    Block finalized;
    bool ok = false;
    if (m_fast.kind == FastContainerKind::List) {
        SimpleItemLine style;
        style.valid = true;
        style.ordered = m_fast.ordered;
        style.bullet = m_fast.bullet;
        style.orderedDelimiter = m_fast.orderedDelimiter;
        style.number = m_fast.listStart;
        SimpleItemLine parsed;
        LinePart line;
        line.source = pendingSource;
        line.content = pendingSource;
        line.hasNewline = false;
        if (parseSimpleItemLine(pendingSource, &parsed) && sameListStyle(style, parsed) &&
            makeListItemBlock(line, parsed, style.ordered, m_fast.nextOrdinal, false, m_options,
                              &finalized)) {
            ok = true;
        }
    } else if (m_fast.kind == FastContainerKind::Table) {
        TableContext ctx;
        ctx.headerLine = m_fast.tableHeaderLine;
        ctx.delimiterLine = m_fast.tableDelimiterLine;
        ctx.columns = m_fast.tableColumns;
        FragmentResult rowFrag;
        if (renderTableRowFragment(ctx, pendingSource, m_options, &rowFrag)) {
            finalized.kind = BlockKind::Markdown;
            finalized.status = BlockStatus::Normal;
            finalized.source = pendingSource;
            finalized.html = rowFrag.html;
            finalized.text = rowFrag.text;
            finalized.hasMath = rowFrag.hasMath;
            fillMathTokens(&finalized);
            ok = true;
        }
    }
    if (!ok) {
        QString merged;
        for (int i = base; i < oldFrozenIndex; ++i)
            merged += m_blocks[static_cast<size_t>(i)].source;
        merged += pendingSource;
        auto parsed = parseBlocks(merged, false);
        m_fast = FastState{};
        m_tail.clear();
        m_hasTail = false;
        if (!parsed) return ParseUpdate{false, base};
        m_blocks.resize(static_cast<size_t>(base));
        m_frozenCount = base;
        applyParsed(parsed.value(), false);
        return ParseUpdate{false, base};
    }
    if (oldHadTail) m_blocks.resize(static_cast<size_t>(oldFrozenIndex));
    finalized.streaming = false;
    finalized.groupId = 0;
    finalized.groupLast = false;
    if (oldHadTail) {
        finalized.id = oldTail.id;
        finalized.revision =
            blockContentEquals(oldTail, finalized) ? oldTail.revision : oldTail.revision + 1;
    } else {
        finalized.id = nextId();
        finalized.revision = 1;
    }
    m_blocks.push_back(std::move(finalized));
    m_frozenCount = oldFrozenIndex + 1;
    m_fast = FastState{};
    m_tail.clear();
    m_hasTail = false;
    return ParseUpdate{false, oldFrozenIndex};
}

std::expected<ParseUpdate, ParseError> IncrementalParser::reset(const QString &markdown) {
    const qsizetype bytes = utf8Size(QStringView(markdown));
    if (bytes > m_limits.maxSourceBytes) {
        return std::unexpected(ParseError{ParseErrorCode::SourceTooLarge,
                                          QStringLiteral("source exceeds size limit")});
    }
    m_blocks.clear();
    m_frozenCount = 0;
    m_hasTail = false;
    m_tail.clear();
    m_totalLength = markdown.size();
    m_totalBytes = bytes;
    m_streaming = false;
    m_refDefContext = extractDefinitionLines(markdown);
    m_lastTailDefs.clear();
    resetFastState();

    auto parsed = parseBlocks(markdown, false);
    if (!parsed) return std::unexpected(parsed.error());
    std::vector<Block> blocks = std::move(parsed.value());
    if (blocks.empty()) {
        m_tail = markdown;
        return ParseUpdate{true, 0};
    }
    applyParsed(blocks, false);
    if (m_tail.contains(QStringLiteral("]:"))) m_lastTailDefs = extractDefinitionLines(m_tail);
    return ParseUpdate{true, 0};
}

std::expected<ParseUpdate, ParseError> IncrementalParser::append(QStringView delta) {
    if (delta.isEmpty()) return ParseUpdate{false, static_cast<int>(m_blocks.size())};
    const qsizetype deltaBytes = utf8Size(delta);
    if (m_totalBytes + deltaBytes > m_limits.maxSourceBytes) {
        return std::unexpected(ParseError{ParseErrorCode::SourceTooLarge,
                                          QStringLiteral("source exceeds size limit")});
    }
    const qsizetype oldTailLength = m_tail.size();
    const QString oldPending = m_fast.kind != FastContainerKind::None ? m_tail : QString();
    m_tail.append(delta);
    m_totalLength += delta.size();
    m_totalBytes += deltaBytes;
    m_streaming = true;

    // Link reference definitions can resolve earlier links. Detect actual
    // definitions via cmark AST gaps; only a changed/new definition triggers a
    // full reparse (one-shot), not sticky for every subsequent delta.
    QString tailDefs;
    if (m_tail.contains(QStringLiteral("]:"))) tailDefs = extractDefinitionLines(m_tail);
    const bool defsChanged = tailDefs != m_lastTailDefs;
    if (defsChanged) m_lastTailDefs = tailDefs;
    if (defsChanged && !tailDefs.isEmpty()) {
        const QString full = fullSource();
        auto parsed = parseBlocks(full, true);
        if (!parsed) {
            m_tail = oldPending.isEmpty() ? m_tail.left(oldTailLength) : oldPending;
            m_totalLength -= delta.size();
            m_totalBytes -= deltaBytes;
            return std::unexpected(parsed.error());
        }
        const QString newContext = extractDefinitionLines(full);
        resetFastState();
        m_blocks.clear();
        m_frozenCount = 0;
        m_tail.clear();
        m_hasTail = false;
        applyParsed(parsed.value(), true);
        m_refDefContext = newContext;
        m_lastTailDefs =
            m_tail.contains(QStringLiteral("]:")) ? extractDefinitionLines(m_tail) : QString();
        return ParseUpdate{true, 0};
    }

    if (m_fast.kind != FastContainerKind::None) {
        auto update = appendFastContainer(m_tail, oldPending, static_cast<int>(oldTailLength));
        if (!update) {
            m_tail = oldPending;
            m_totalLength -= delta.size();
            m_totalBytes -= deltaBytes;
            return std::unexpected(update.error());
        }
        return update;
    }

    if (m_refDefContext.isEmpty()) {
        ParseUpdate fastUpdate;
        if (tryActivateFastContainer(m_tail, &fastUpdate)) return fastUpdate;
    }

    auto parsed = parseBlocks(m_tail, true, refContextPrefix(m_refDefContext));
    if (!parsed) {
        m_tail.truncate(oldTailLength);
        m_totalLength -= delta.size();
        m_totalBytes -= deltaBytes;
        return std::unexpected(parsed.error());
    }
    const std::vector<Block> &blocks = parsed.value();
    if (blocks.empty()) {
        if (m_hasTail && !m_blocks.empty()) m_blocks.back().source = m_tail;
        return ParseUpdate{false, m_frozenCount};
    }

    const int oldFrozen = m_frozenCount;
    applyParsed(blocks, true);
    return ParseUpdate{false, oldFrozen};
}

ParseUpdate IncrementalParser::finish() {
    m_streaming = false;
    if (!m_refDefContext.isEmpty()) {
        const QString full = fullSource();
        auto parsed = parseBlocks(full, false);
        if (parsed && !parsed->empty()) {
            resetFastState();
            m_blocks.clear();
            m_frozenCount = 0;
            m_tail.clear();
            m_hasTail = false;
            applyParsed(parsed.value(), false);
            m_lastTailDefs.clear();
            return ParseUpdate{true, 0};
        }
    }
    if (m_fast.kind != FastContainerKind::None) {
        auto update = finishFastContainer();
        if (update) return update.value();
        return ParseUpdate{false, m_fast.baseFrozen};
    }
    const int firstChanged = m_frozenCount;
    if (m_hasTail && !m_tail.isEmpty()) {
        auto parsed = parseBlocks(m_tail, false);
        if (parsed && !parsed->empty()) applyParsed(parsed.value(), false);
    }
    return ParseUpdate{false, firstChanged};
}

void IncrementalParser::setRenderOptions(const RenderOptions &options) { m_options = options; }

const std::vector<Block> &IncrementalParser::blocks() const { return m_blocks; }

QString IncrementalParser::fullSource() const {
    QString out;
    out.reserve(m_totalLength);
    const size_t limit = std::min(static_cast<size_t>(std::max(m_frozenCount, 0)), m_blocks.size());
    for (size_t i = 0; i < limit; ++i) out += m_blocks[i].source;
    if (m_hasTail || m_blocks.empty()) out += m_tail;
    return out;
}

bool IncrementalParser::hasContent() const { return !m_blocks.empty() || !m_tail.isEmpty(); }

const RenderOptions &IncrementalParser::renderOptions() const { return m_options; }

const ParseLimits &IncrementalParser::limits() const { return m_limits; }

}  // namespace streamdown
