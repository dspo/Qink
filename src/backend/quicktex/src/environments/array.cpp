#include "quicktex/src/functions/Registers.h"

// 移植自上游 environments/array.ts（MIT，见 LICENSE）：array / matrix /
// aligned / alignat / gathered / equation 等表列环境族（LaTeX lttab.dtx、
// amsmath、mathtools 语义）。htmlBuilder 不移植（HTML 路径不在范围）。
// defineMacro("\\nonumber"/"\\notag") 不属本文件（已在生成宏表）。
//
// {CD} 环境 handler 调 environments/cd.ts 的 parseCD（见 src/environments/
// Cd.h，定义在 cd.cpp）。

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <expected>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/environments/Cd.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 /[sd]/.test(s)：任一码元为 's' 或 'd' 即真。
bool containsSOrD(const TextView text) {
    return std::ranges::any_of(text,
                               [](const char16_t unit) { return unit == u's' || unit == u'd'; });
}

// ---- 上游 array.ts 的 parseArray 选项 ----

// 上游 autoTag: boolean | null | undefined 三态（undefined = 不加 tag 行）。
enum class AutoTag : std::uint8_t { Undefined, True, False };

struct ArrayOpts {
    std::optional<bool> hskipBeforeAndAfter;
    std::optional<bool> addJot;
    std::optional<std::vector<AlignSpec>> cols;
    double arraystretch = 0.0;  // 0 = 上游 undefined（未由环境设置）
    std::optional<ColSeparationType> colSeparationType;
    AutoTag autoTag = AutoTag::Undefined;
    bool singleRow = false;
    bool emptySingleRow = false;
    int maxNumCols = 0;  // 0 = 上游 undefined（不限列数）
    bool leqno = false;
};

// 上游 getHLines(parser)：返回行分隔线信息数组（元素 = 是否虚线）。
std::expected<std::vector<bool>, ParseError> getHLines(Parser &parser) {
    std::vector<bool> hlineInfo;
    auto spaces = parser.consumeSpaces();
    if (!spaces.has_value()) return std::unexpected(spaces.error());
    auto fetched = parser.fetch();
    if (!fetched.has_value()) return std::unexpected(fetched.error());
    Text next = fetched->text;
    if (next == u"\\relax") {  // \cr 宏展开的尾巴
        parser.consume();
        auto moreSpaces = parser.consumeSpaces();
        if (!moreSpaces.has_value()) return std::unexpected(moreSpaces.error());
        auto again = parser.fetch();
        if (!again.has_value()) return std::unexpected(again.error());
        next = again->text;
    }
    while (next == u"\\hline" || next == u"\\hdashline") {
        parser.consume();
        hlineInfo.push_back(next == u"\\hdashline");
        auto moreSpaces = parser.consumeSpaces();
        if (!moreSpaces.has_value()) return std::unexpected(moreSpaces.error());
        auto again = parser.fetch();
        if (!again.has_value()) return std::unexpected(again.error());
        next = again->text;
    }
    return hlineInfo;
}

// 上游 validateAmsEnvironmentContext：{gather} 等仅 display 模式可用。
std::expected<void, ParseError> validateAmsEnvironmentContext(EnvironmentContext &context) {
    if (!context.parser->settings.displayMode) {
        Text message = u"{";
        message += context.envName;
        message += u"} can be used only in display mode.";
        return std::unexpected(makeError(message));
    }
    return {};
}

// 上游 gatherEnvironments = new Set(["gather", "gather*"])。
bool isGatherEnvironment(const TextView envName) {
    return envName == u"gather" || envName == u"gather*";
}

// 上游 getAutoTag(name)：
// * undefined：普通（非顶层）数组，行不加 tag；
// * true：自动编号，\tag 可覆盖；
// * false：行可带 tag，但不自动编号。
// 注意对 "split"（不含 "ed"）返回 true，但调用方按 isSplit 传 undefined。
AutoTag getAutoTag(const TextView name) {
    if (!name.contains(u"ed")) {
        return !name.contains(u'*') ? AutoTag::True : AutoTag::False;
    }
    return AutoTag::Undefined;  // 上游：含 "ed" 的名字（aligned 等）不加 tag
}

// 上游 dCellStyle(envName)：环境名以 'd' 开头则 display 单元格样式。
StyleStr dCellStyle(const TextView envName) {
    return !envName.empty() && envName.front() == u'd' ? StyleStr::Display : StyleStr::Textual;
}

// 上游 ArrayRowTag（AnyParseNode[] | boolean）的真值：数组恒真（空数组亦真）。
bool tagTruthy(const ArrayRowTag &tag) {
    if (const bool *flag = std::get_if<bool>(&tag)) return *flag;
    return true;
}

/**
 * 上游 parseArray：解析环境体（\\ 分行、& 分列），行主序一格一 group。
 * 可选 style 参数把每格套进对应 styling 节点。
 */
std::expected<NodePtr, ParseError> parseArray(Parser &parser, const ArrayOpts &opts,
                                              const StyleStr style) {
    parser.gullet.beginGroup();
    if (!opts.singleRow) {
        // 环境内 \cr 等价于不带可选尺寸参数的 \\（上游 TODO：报错提示）。
        parser.gullet.macros.set(u"\\cr", Text(u"\\\\\\relax"));
    }

    // 环境未设置时取当前 \arraystretch（lttab.dtx 缺省 1）。
    double arraystretch = opts.arraystretch;
    if (arraystretch == 0.0) {
        auto stretch = parser.gullet.expandMacroAsText(u"\\arraystretch");
        if (!stretch.has_value()) return std::unexpected(stretch.error());
        if (!stretch->has_value()) {
            arraystretch = 1.0;
        } else {
            const std::optional<double> parsed = jsParseFloat(**stretch);
            if (!parsed.has_value() || *parsed == 0.0 || *parsed < 0.0) {
                Text message = u"Invalid \\arraystretch: ";
                message += **stretch;
                return std::unexpected(makeError(message));
            }
            arraystretch = *parsed;
        }
    }

    // 第一格的分组
    parser.gullet.beginGroup();

    // 上游 let row = []; const body = [row]：row 恒为 body.back()。
    std::vector<NodeList> body;
    body.emplace_back();
    std::vector<std::optional<Measurement>> rowGaps;
    std::vector<std::vector<bool>> hLinesBeforeRow;
    // autoTag 非 undefined 时行末记 tag（NodeList = 手工 \tag，bool = 是否
    // 自动编号）。
    std::optional<std::vector<ArrayRowTag>> tags;
    if (opts.autoTag != AutoTag::Undefined) {
        tags = std::vector<ArrayRowTag>{};
    }

    // amsmath 用 \global\@eqnswtrue/false 表示本行是否编号，这里以 \@eqnsw
    // 宏置 "1"/"0" 模拟。
    const auto beginRow = [&]() {
        if (opts.autoTag == AutoTag::True) {
            parser.gullet.macros.set(u"\\@eqnsw", Text(u"1"), true);
        }
    };
    const auto endRow = [&]() -> std::expected<void, ParseError> {
        if (tags.has_value()) {
            const std::optional<MacroDefinition> dfTag = parser.gullet.macros.get(u"\\df@tag");
            const bool hasTag = dfTag.has_value() && (!std::holds_alternative<Text>(*dfTag) ||
                                                      !std::get<Text>(*dfTag).empty());
            if (hasTag) {
                auto tag =
                    parser.subparse(std::vector<Token>{Token(Text(u"\\df@tag"), std::nullopt)});
                if (!tag.has_value()) return std::unexpected(tag.error());
                tags->push_back(ArrayRowTag{std::move(*tag)});
                parser.gullet.macros.set(u"\\df@tag", std::nullopt, true);
            } else {
                const std::optional<MacroDefinition> eqnsw = parser.gullet.macros.get(u"\\@eqnsw");
                const bool eqnswIsOne = eqnsw.has_value() && std::holds_alternative<Text>(*eqnsw) &&
                                        std::get<Text>(*eqnsw) == u"1";
                tags->push_back(ArrayRowTag{opts.autoTag == AutoTag::True && eqnswIsOne});
            }
        }
        return {};
    };
    beginRow();

    // 检查数组顶部的 \hline。
    auto topHLines = getHLines(parser);
    if (!topHLines.has_value()) return std::unexpected(topHLines.error());
    hLinesBeforeRow.push_back(std::move(*topHLines));

    while (true) {
        // 每格在自己的分组（名字空间）里解析。
        auto cellBody =
            parser.parseExpression(false, opts.singleRow ? std::optional<TextView>(u"\\end")
                                                         : std::optional<TextView>(u"\\\\"));
        if (!cellBody.has_value()) return std::unexpected(cellBody.error());
        auto ended = parser.gullet.endGroup();
        if (!ended.has_value()) return std::unexpected(ended.error());
        parser.gullet.beginGroup();
        auto cell = std::make_unique<OrdgroupNode>();
        cell->kind = OrdgroupNode::kKind;
        cell->mode = parser.mode;
        cell->body = std::move(*cellBody);
        // 上游 if (style)：调用方恒传合法样式串，恒包裹。
        auto styling = std::make_unique<StylingNode>();
        styling->kind = StylingNode::kKind;
        styling->mode = parser.mode;
        styling->style = style;
        styling->resetFont = true;
        styling->body.push_back(std::move(cell));
        body.back().push_back(std::move(styling));
        auto fetched = parser.fetch();
        if (!fetched.has_value()) return std::unexpected(fetched.error());
        if (fetched->text == u"&") {
            if (opts.maxNumCols > 0 &&
                std::cmp_equal(body.back().size(), static_cast<std::size_t>(opts.maxNumCols))) {
                if (opts.singleRow || opts.colSeparationType.has_value()) {
                    // {equation} 或 {split}
                    return std::unexpected(makeError(u"Too many tab characters: &", *fetched));
                }
                // {array} 环境：handleStrict 在 strict:"ignore" 下无副作用
                //（README「错误与位置」），不移植。
            }
            parser.consume();
        } else if (fetched->text == u"\\end") {
            auto rowEnded = endRow();
            if (!rowEnded.has_value()) return std::unexpected(rowEnded.error());
            // LaTeX 数组以 \crcr 收尾会吞掉空末行的 \cr；AMS 环境在「仅此一
            // 行 / 有手工 tag / 自动编号行以 \\ 显式结束」时保留空行。此刻
            // cell 是 row 的最后一个元素。
            const NodeList &currentRow = body.back();
            bool isEmptyCell = false;
            if (currentRow.size() == 1) {
                if (const StylingNode *cellStyling =
                        nodeAs<StylingNode>(currentRow.front().get())) {
                    if (cellStyling->body.size() == 1) {
                        if (const OrdgroupNode *group =
                                nodeAs<OrdgroupNode>(cellStyling->body.front().get())) {
                            isEmptyCell = group->body.empty();
                        }
                    }
                }
            }
            // !Array.isArray(tags?.[tags.length - 1])：无 tags 或行末是 bool
            // 均视为无手工 tag。
            const bool noManualTag =
                !tags.has_value() || !std::holds_alternative<NodeList>(tags->back());
            const bool notAutoTrue =
                !(opts.autoTag == AutoTag::True && tags.has_value() &&
                  std::holds_alternative<bool>(tags->back()) && std::get<bool>(tags->back()));
            if (isEmptyCell && (body.size() > 1 || !opts.emptySingleRow) && noManualTag &&
                notAutoTrue) {
                body.pop_back();
            }
            if (static_cast<int>(hLinesBeforeRow.size()) < static_cast<int>(body.size()) + 1) {
                hLinesBeforeRow.emplace_back();
            }
            break;
        } else if (fetched->text == u"\\\\") {
            parser.consume();
            std::optional<Measurement> size;
            // \def\math@cr@{\new@ifnextchar[\math@cr@@{\math@cr@@[\z@]}}：
            // 后随非空格才取可选尺寸参数。
            auto future = parser.gullet.future();
            if (!future.has_value()) return std::unexpected(future.error());
            if (future->text != u" ") {
                auto sizeNode = parser.parseSizeGroup(true);
                if (!sizeNode.has_value()) return std::unexpected(sizeNode.error());
                if (*sizeNode != nullptr) {
                    size = nodeAs<SizeNode>(sizeNode->get())->value;
                }
            }
            rowGaps.push_back(size);
            auto rowEnded = endRow();
            if (!rowEnded.has_value()) return std::unexpected(rowEnded.error());

            // 行分隔符之后的 \hline(s)。
            auto rowHLines = getHLines(parser);
            if (!rowHLines.has_value()) return std::unexpected(rowHLines.error());
            hLinesBeforeRow.push_back(std::move(*rowHLines));

            body.emplace_back();
            beginRow();
        } else {
            return std::unexpected(makeError(u"Expected & or \\\\ or \\cr or \\end", *fetched));
        }
    }

    // 结束 cell 分组；结束定义 \cr 的 array 分组。
    auto endCell = parser.gullet.endGroup();
    if (!endCell.has_value()) return std::unexpected(endCell.error());
    auto endArray = parser.gullet.endGroup();
    if (!endArray.has_value()) return std::unexpected(endArray.error());

    auto node = std::make_unique<ArrayNode>();
    node->kind = ArrayNode::kKind;
    node->mode = parser.mode;
    node->addJot = opts.addJot;
    node->arraystretch = arraystretch;
    node->body = std::move(body);
    node->cols = opts.cols;
    node->rowGaps = std::move(rowGaps);
    node->hskipBeforeAndAfter = opts.hskipBeforeAndAfter;
    node->hLinesBeforeRow = std::move(hLinesBeforeRow);
    node->colSeparationType = opts.colSeparationType;
    node->tags = std::move(tags);
    node->leqno = opts.leqno;
    return node;
}

// 上游 alignMap。
Text alignMapOf(const TextView align) {
    if (align == u"c") return Text(u"center ");
    if (align == u"l") return Text(u"left ");
    if (align == u"r") return Text(u"right ");
    return Text();
}

// ---- 上游 array 的 mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> arrayMathmlBuilder(const Node &node,
                                                               const TexOptions &options) {
    const ArrayNode &group = *nodeAs<ArrayNode>(&node);
    std::vector<mml::MathmlChild> tbl;
    // glue / tag 节点复用同一内容（上游按引用共享，值语义下逐处拷贝等价）。
    const mml::MathNode glue(mml::MathNodeType::Mtd, {}, {Text(u"mtr-glue")});
    const mml::MathNode tag(mml::MathNodeType::Mtd, {}, {Text(u"mml-eqn-num")});
    for (std::size_t i = 0; i < group.body.size(); ++i) {
        const NodeList &rowCells = group.body[i];
        std::vector<mml::MathmlChild> row;
        for (const NodePtr &cellNode : rowCells) {
            auto built = mml::buildGroup(*cellNode, options);
            if (!built.has_value()) return std::unexpected(built.error());
            row.push_back(
                mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mtd, {std::move(*built)})});
        }
        if (group.tags.has_value() && i < group.tags->size() && tagTruthy((*group.tags)[i])) {
            row.insert(row.begin(), mml::MathmlChild{glue});
            row.push_back(mml::MathmlChild{glue});
            if (group.leqno.has_value() && *group.leqno) {
                row.insert(row.begin(), mml::MathmlChild{tag});
            } else {
                row.push_back(mml::MathmlChild{tag});
            }
        }
        tbl.push_back(mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mtr, std::move(row))});
    }
    mml::MathNode table(mml::MathNodeType::Mtable, std::move(tbl));

    // 行距：LaTeX \arraystretch 乘行基线距，这里在 gap 上加 (stretch-1)em
    // 模拟。0.16 / 0.09 为经验值。
    const double gap = (group.arraystretch == 0.5)
                           ? 0.1  // {smallmatrix}, {subarray}
                           : 0.16 + group.arraystretch - 1.0 +
                                 (group.addJot.has_value() && *group.addJot ? 0.09 : 0.0);
    table.setAttribute(u"rowspacing", makeEm(gap));

    // 列对齐 / 列线（MathML 线只在格间，边上用 <menclose>）。
    Text menclose;
    Text align;
    static const std::vector<AlignSpec> kNoCols;
    const std::vector<AlignSpec> &cols = group.cols.has_value() ? *group.cols : kNoCols;
    if (!cols.empty()) {
        Text columnLines;
        bool previousWasAlign = false;
        std::size_t iStart = 0;
        std::size_t iEnd = cols.size();
        if (cols.front().separator) {
            menclose += u"top ";
            iStart = 1;
        }
        if (cols.back().separator) {
            menclose += u"bottom ";
            iEnd -= 1;
        }
        for (std::size_t i = iStart; i < iEnd; ++i) {
            const AlignSpec &col = cols[i];
            if (!col.separator) {
                align += alignMapOf(col.align);
                if (previousWasAlign) {
                    columnLines += u"none ";
                }
                previousWasAlign = true;
            } else {
                // MathML 格间只接受单线：连续分隔线只读第一条。
                if (previousWasAlign) {
                    columnLines += col.separatorChar == u"|" ? u"solid " : u"dashed ";
                    previousWasAlign = false;
                }
            }
        }
        table.setAttribute(u"columnalign", jsTrim(align));
        if (containsSOrD(columnLines)) {
            table.setAttribute(u"columnlines", jsTrim(columnLines));
        }
    }

    // 列间距。
    if (group.colSeparationType == ColSeparationType::Align) {
        Text spacing;
        for (std::size_t i = 1; i < cols.size(); ++i) {
            spacing += i % 2 == 1 ? u"0em " : u"1em ";
        }
        table.setAttribute(u"columnspacing", jsTrim(spacing));
    } else if (group.colSeparationType == ColSeparationType::Alignat ||
               group.colSeparationType == ColSeparationType::Gather) {
        table.setAttribute(u"columnspacing", u"0em");
    } else if (group.colSeparationType == ColSeparationType::Small) {
        table.setAttribute(u"columnspacing", u"0.2778em");
    } else if (group.colSeparationType == ColSeparationType::Cd) {
        table.setAttribute(u"columnspacing", u"0.5em");
    } else {
        table.setAttribute(u"columnspacing", u"1em");
    }

    // \hline / \hdashline。
    Text rowLines;
    const std::vector<std::vector<bool>> &hlines = group.hLinesBeforeRow;
    if (!hlines.empty()) {
        if (!hlines.front().empty()) {
            menclose += u"left ";
        }
        if (!hlines.back().empty()) {
            menclose += u"right ";
        }
    }
    for (std::size_t i = 1; i + 1 < hlines.size(); ++i) {
        rowLines +=
            hlines[i].empty() ? u"none " : (hlines[i].front() ? Text(u"dashed ") : Text(u"solid "));
    }
    if (containsSOrD(rowLines)) {
        table.setAttribute(u"rowlines", jsTrim(rowLines));
    }

    if (!menclose.empty()) {
        mml::MathNode wrapper(mml::MathNodeType::Menclose, {mml::MathmlChild{std::move(table)}});
        wrapper.setAttribute(u"notation", jsTrim(menclose));
        table = std::move(wrapper);
    }

    if (group.arraystretch != 0.0 && group.arraystretch < 1.0) {
        // 小数组：包一层 scriptstyle 以免行距过大。
        mml::MathNode styleNode(mml::MathNodeType::Mstyle, {mml::MathmlChild{std::move(table)}});
        styleNode.setAttribute(u"scriptlevel", u"1");
        table = std::move(styleNode);
    }

    return mml::MathmlChild{std::move(table)};
}

// 上游 alignedHandler：align / align* / aligned / alignat / alignat* /
// alignedat 共用。
std::expected<NodePtr, ParseError> alignedHandler(EnvironmentContext &context, NodeList &args,
                                                  std::vector<NodePtr> &) {
    if (!context.envName.contains(u"ed")) {
        auto validated = validateAmsEnvironmentContext(context);
        if (!validated.has_value()) return std::unexpected(validated.error());
    }
    std::vector<AlignSpec> cols;
    const bool isSplit = context.envName == u"split";
    ArrayOpts opts;
    opts.cols = cols;
    opts.addJot = true;
    opts.autoTag = isSplit ? AutoTag::Undefined : getAutoTag(context.envName);
    opts.emptySingleRow = true;
    opts.colSeparationType =
        context.envName.contains(u"at") ? ColSeparationType::Alignat : ColSeparationType::Align;
    opts.maxNumCols = isSplit ? 2 : 0;
    opts.leqno = context.parser->settings.leqno;
    auto parsed = parseArray(*context.parser, opts, StyleStr::Display);
    if (!parsed.has_value()) return std::unexpected(parsed.error());
    ArrayNode &res = *nodeAs<ArrayNode>(parsed->get());

    // 列数的确定：给首参则用其为列数并检查每行不越界；否则取各行最多格数
    //（aligned 形态）。同时给每行第二个 cell 起的奇数格前置空 ordgroup，让
    // 算子变二元（amsmath \start@aligned 的行为）。
    double numMaths = 0;
    double numCols = 0;
    if (!args.empty() && args[0] != nullptr && isNode<OrdgroupNode>(args[0].get())) {
        const Text message = u"Number of columns should be a positive integer";
        auto numColumnsText = assertCharacterGroup(*args[0], message, false);
        if (!numColumnsText.has_value()) return std::unexpected(numColumnsText.error());
        bool allDigits = !numColumnsText->empty();
        double numColumns = 0;
        for (const char16_t unit : *numColumnsText) {
            if (unit < u'0' || unit > u'9') {
                allDigits = false;
                break;
            }
            numColumns = numColumns * 10.0 + static_cast<double>(unit - u'0');
        }
        if (!allDigits || numColumns < 1.0) {
            return std::unexpected(makeError(message, *args[0]));
        }
        numMaths = numColumns;
        numCols = numMaths * 2.0;
    }
    const bool isAligned = numCols == 0;
    for (NodeList &row : res.body) {
        for (std::size_t i = 1; i < row.size(); i += 2) {
            // 改动 styling 节点内的 ordgroup（parseArray 保证此结构，上游
            // assertNodeType 属类型语义保证，这里按规约直接解引用）。
            const StylingNode *styling = nodeAs<StylingNode>(row[i].get());
            OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(styling->body.front().get());
            auto emptyGroup = std::make_unique<OrdgroupNode>();
            emptyGroup->kind = OrdgroupNode::kKind;
            emptyGroup->mode = context.mode;
            ordgroup->body.insert(ordgroup->body.begin(), std::move(emptyGroup));
        }
        if (!isAligned) {  // 情形 1
            const double curMaths = static_cast<double>(row.size()) / 2.0;
            if (numMaths < curMaths) {
                Text message = u"Too many math in a row: expected ";
                message += jsNumberToText(numMaths);
                message += u", but got ";
                message += jsNumberToText(curMaths);
                return std::unexpected(makeError(message, *row.front()));
            }
        } else if (static_cast<double>(row.size()) > numCols) {  // 情形 2
            numCols = static_cast<double>(row.size());
        }
    }

    // 对齐调整：aligned 模式列间加一个 \qquad，否则不加。
    const int numColsInt = numCols > 2147483647.0 ? 2147483647 : static_cast<int>(numCols);
    for (int i = 0; i < numColsInt; ++i) {
        Text alignChar = u"r";
        double pregap = 0.0;
        if (i % 2 == 1) {
            alignChar = u"l";
        } else if (i > 0 && isAligned) {  // "aligned" 形态
            pregap = 1.0;                 // 一个 \quad
        }
        AlignSpec spec;
        spec.align = alignChar;
        spec.pregap = pregap;
        spec.postgap = 0.0;
        cols.push_back(spec);
    }
    res.colSeparationType = isAligned ? ColSeparationType::Align : ColSeparationType::Alignat;
    res.cols = std::move(cols);
    return parsed;
}

// ---- 各环境的 handler ----

// {array} / {darray}（lttab.dtx；{darray} 是 nccmath.sty 的 display 版）。
std::expected<NodePtr, ParseError> arrayHandler(EnvironmentContext &context, NodeList &args,
                                                std::vector<NodePtr> &) {
    // 未指定 argTypes：参数要么是 {} 包裹的 ordgroup，要么是裸符号节点。
    const SymbolNode *symNode = checkSymbolNodeType(args[0].get());
    NodeList colalign;
    if (symNode != nullptr) {
        colalign.push_back(std::move(args[0]));
    } else {
        // 上游 assertNodeType(args[0], "ordgroup")：parser 保证的类型。
        colalign = std::move(nodeAs<OrdgroupNode>(args[0].get())->body);
    }
    std::vector<AlignSpec> cols;
    for (const NodePtr &nde : colalign) {
        const SymbolNode *node = checkSymbolNodeType(nde.get());
        if (node == nullptr) {
            // 上游 assertSymbolNodeType 抛普通 Error（非 ParseError）；无异常
            // 环境按 ParseError 通道返回（金测对非 ParseError 只比较「有错」）。
            return std::unexpected(
                makeError(Text(u"Expected node of symbol group type, but got node of type ") +
                          kindNameAsText(nde->kind)));
        }
        const Text &ca = node->text;
        if (Text(u"lcr").contains(ca)) {
            AlignSpec spec;
            spec.align = ca;
            cols.push_back(spec);
        } else if (ca == u"|") {
            AlignSpec spec;
            spec.separator = true;
            spec.separatorChar = u"|";
            cols.push_back(spec);
        } else if (ca == u":") {
            AlignSpec spec;
            spec.separator = true;
            spec.separatorChar = u":";
            cols.push_back(spec);
        } else {
            return std::unexpected(makeError(Text(u"Unknown column alignment: ") + ca, *nde));
        }
    }
    ArrayOpts opts;
    opts.cols = std::move(cols);
    opts.hskipBeforeAndAfter = true;  // lttab.dtx 的 \@preamble
    opts.maxNumCols = static_cast<int>(opts.cols->size());
    return parseArray(*context.parser, opts, dCellStyle(context.envName));
}

// amsmath 的 matrix 族；mathtools 加了带可选对齐参数的星号版本。
std::expected<NodePtr, ParseError> matrixHandler(EnvironmentContext &context, NodeList &,
                                                 std::vector<NodePtr> &) {
    TextView base = context.envName;
    if (!base.empty() && base.back() == u'*') base = base.substr(0, base.size() - 1);
    std::optional<std::array<Text, 2>> delimiters;
    if (base == u"pmatrix") {
        delimiters = std::array<Text, 2>{Text(u"("), Text(u")")};
    } else if (base == u"bmatrix") {
        delimiters = std::array<Text, 2>{Text(u"["), Text(u"]")};
    } else if (base == u"Bmatrix") {
        delimiters = std::array<Text, 2>{Text(u"\\{"), Text(u"\\}")};
    } else if (base == u"vmatrix") {
        delimiters = std::array<Text, 2>{Text(u"|"), Text(u"|")};
    } else if (base == u"Vmatrix") {
        delimiters = std::array<Text, 2>{Text(u"\\Vert"), Text(u"\\Vert")};
    }
    // amsmath 的 \hskip -\arraycolsep
    Text colAlign = u"c";
    AlignSpec initialCol;
    initialCol.align = colAlign;
    ArrayOpts opts;
    opts.hskipBeforeAndAfter = false;
    opts.cols = std::vector<AlignSpec>{initialCol};
    if (!context.envName.empty() && context.envName.back() == u'*') {
        // mathtools 星号函数：解析可选对齐参数。
        Parser &parser = *context.parser;
        auto spaces = parser.consumeSpaces();
        if (!spaces.has_value()) return std::unexpected(spaces.error());
        auto fetched = parser.fetch();
        if (!fetched.has_value()) return std::unexpected(fetched.error());
        if (fetched->text == u"[") {
            parser.consume();
            auto spaces2 = parser.consumeSpaces();
            if (!spaces2.has_value()) return std::unexpected(spaces2.error());
            auto alignToken = parser.fetch();
            if (!alignToken.has_value()) return std::unexpected(alignToken.error());
            colAlign = alignToken->text;
            if (!Text(u"lcr").contains(colAlign)) {
                return std::unexpected(makeError(u"Expected l or c or r", *alignToken));
            }
            parser.consume();
            auto spaces3 = parser.consumeSpaces();
            if (!spaces3.has_value()) return std::unexpected(spaces3.error());
            auto expected = parser.expect(u"]");
            if (!expected.has_value()) return std::unexpected(expected.error());
            parser.consume();
            AlignSpec alignCol;
            alignCol.align = colAlign;
            opts.cols = std::vector<AlignSpec>{alignCol};
        }
    }
    auto parsed = parseArray(*context.parser, opts, dCellStyle(context.envName));
    if (!parsed.has_value()) return std::unexpected(parsed.error());
    ArrayNode &res = *nodeAs<ArrayNode>(parsed->get());
    // 按实际列数填齐列对齐表。
    std::size_t numCols = 0;
    for (const NodeList &row : res.body) {
        numCols = std::max(numCols, row.size());
    }
    std::vector<AlignSpec> filled;
    for (std::size_t i = 0; i < numCols; ++i) {
        AlignSpec spec;
        spec.align = colAlign;
        filled.push_back(spec);
    }
    res.cols = std::move(filled);
    if (delimiters.has_value()) {
        auto leftright = std::make_unique<LeftrightNode>();
        leftright->kind = LeftrightNode::kKind;
        leftright->mode = context.mode;
        leftright->body.push_back(std::move(*parsed));
        leftright->left = (*delimiters)[0];
        leftright->right = (*delimiters)[1];
        leftright->rightColor = std::nullopt;  // \right 不受环境内 \color 影响
        return leftright;
    }
    return parsed;
}

// {smallmatrix}（amsmath）。
std::expected<NodePtr, ParseError> smallmatrixHandler(EnvironmentContext &context, NodeList &,
                                                      std::vector<NodePtr> &) {
    ArrayOpts opts;
    opts.arraystretch = 0.5;
    auto parsed = parseArray(*context.parser, opts, StyleStr::Script);
    if (!parsed.has_value()) return std::unexpected(parsed.error());
    nodeAs<ArrayNode>(parsed->get())->colSeparationType = ColSeparationType::Small;
    return parsed;
}

// {subarray}（amsmath）：解析同 {array}，但只认 l/c 且仅一列。
std::expected<NodePtr, ParseError> subarrayHandler(EnvironmentContext &context, NodeList &args,
                                                   std::vector<NodePtr> &) {
    const SymbolNode *symNode = checkSymbolNodeType(args[0].get());
    NodeList colalign;
    if (symNode != nullptr) {
        colalign.push_back(std::move(args[0]));
    } else {
        colalign = std::move(nodeAs<OrdgroupNode>(args[0].get())->body);
    }
    std::vector<AlignSpec> cols;
    for (const NodePtr &nde : colalign) {
        const SymbolNode *node = checkSymbolNodeType(nde.get());
        if (node == nullptr) {
            return std::unexpected(
                makeError(Text(u"Expected node of symbol group type, but got node of type ") +
                          kindNameAsText(nde->kind)));
        }
        const Text &ca = node->text;
        // {subarray} 只认 "l" 与 "c"。
        if (Text(u"lc").contains(ca)) {
            AlignSpec spec;
            spec.align = ca;
            cols.push_back(spec);
        } else {
            return std::unexpected(makeError(Text(u"Unknown column alignment: ") + ca, *nde));
        }
    }
    if (cols.size() > 1) {
        return std::unexpected(makeError(u"{subarray} can contain only one column"));
    }
    ArrayOpts opts;
    opts.cols = std::move(cols);
    opts.hskipBeforeAndAfter = false;
    opts.arraystretch = 0.5;
    auto parsed = parseArray(*context.parser, opts, StyleStr::Script);
    if (!parsed.has_value()) return std::unexpected(parsed.error());
    const ArrayNode &res = *nodeAs<ArrayNode>(parsed->get());
    if (!res.body.empty() && res.body.front().size() > 1) {
        return std::unexpected(makeError(u"{subarray} can contain only one column"));
    }
    return parsed;
}

// {cases} / {dcases} / {rcases} / {drcases}：≈
// \def\arraystretch{1.2}\left\{\begin{array}{@{}l@{\quad}l@{}} …
std::expected<NodePtr, ParseError> casesHandler(EnvironmentContext &context, NodeList &,
                                                std::vector<NodePtr> &) {
    AlignSpec firstCol;
    firstCol.align = u"l";
    firstCol.pregap = 0.0;
    firstCol.postgap = 1.0;  // 1em quad
    AlignSpec secondCol;
    secondCol.align = u"l";
    secondCol.pregap = 0.0;
    secondCol.postgap = 0.0;
    ArrayOpts opts;
    opts.arraystretch = 1.2;
    opts.cols = std::vector<AlignSpec>{firstCol, secondCol};
    auto parsed = parseArray(*context.parser, opts, dCellStyle(context.envName));
    if (!parsed.has_value()) return std::unexpected(parsed.error());
    const bool rightBrace = context.envName.contains(u'r');
    auto leftright = std::make_unique<LeftrightNode>();
    leftright->kind = LeftrightNode::kKind;
    leftright->mode = context.mode;
    leftright->body.push_back(std::move(*parsed));
    leftright->left = rightBrace ? Text(u".") : Text(u"\\{");
    leftright->right = rightBrace ? Text(u"\\}") : Text(u".");
    leftright->rightColor = std::nullopt;
    return leftright;
}

// {gathered} / {gather} / {gather*}：单居中列的数组，行按带 \jot 的行距取
// displaystyle。
std::expected<NodePtr, ParseError> gatheredHandler(EnvironmentContext &context, NodeList &,
                                                   std::vector<NodePtr> &) {
    if (isGatherEnvironment(context.envName)) {
        auto validated = validateAmsEnvironmentContext(context);
        if (!validated.has_value()) return std::unexpected(validated.error());
    }
    AlignSpec column;
    column.align = u"c";
    ArrayOpts opts;
    opts.cols = std::vector<AlignSpec>{column};
    opts.addJot = true;
    opts.colSeparationType = ColSeparationType::Gather;
    opts.autoTag = getAutoTag(context.envName);
    opts.emptySingleRow = true;
    opts.leqno = context.parser->settings.leqno;
    return parseArray(*context.parser, opts, StyleStr::Display);
}

// {equation} / {equation*}：单行、单列。
std::expected<NodePtr, ParseError> equationHandler(EnvironmentContext &context, NodeList &,
                                                   std::vector<NodePtr> &) {
    auto validated = validateAmsEnvironmentContext(context);
    if (!validated.has_value()) return std::unexpected(validated.error());
    ArrayOpts opts;
    opts.autoTag = getAutoTag(context.envName);
    opts.emptySingleRow = true;
    opts.singleRow = true;
    opts.maxNumCols = 1;
    opts.leqno = context.parser->settings.leqno;
    return parseArray(*context.parser, opts, StyleStr::Display);
}

// {CD}：交换图（amscd），体解析在 environments/cd.ts。
std::expected<NodePtr, ParseError> cdHandler(EnvironmentContext &context, NodeList &,
                                             std::vector<NodePtr> &) {
    auto validated = validateAmsEnvironmentContext(context);
    if (!validated.has_value()) return std::unexpected(validated.error());
    return parseCD(*context.parser);
}

// 捕获环境外的 \hline / \hdashline。
std::expected<NodePtr, ParseError> hlineHandler(FunctionContext &context, NodeList &,
                                                std::vector<NodePtr> &) {
    Text message = context.funcName;
    message += u" valid only within array environment";
    return std::unexpected(makeError(message));
}

}  // namespace

void registerArray(Registry &registry) {
    // 上游 type: "array"、names: ["array", "darray"]、numArgs: 1。
    EnvironmentSpec arraySpec;
    arraySpec.type = NodeKind::Array;
    arraySpec.numArgs = 1;
    arraySpec.handler = arrayHandler;
    registry.defineEnvironment(std::move(arraySpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"array"), Text(u"darray")});

    // 上游 type: "array"、names: matrix 族 12 个（含 mathtools 星号版）、
    // numArgs: 0。
    EnvironmentSpec matrixSpec;
    matrixSpec.type = NodeKind::Array;
    matrixSpec.numArgs = 0;
    matrixSpec.handler = matrixHandler;
    registry.defineEnvironment(
        std::move(matrixSpec), MathmlBuilder{arrayMathmlBuilder},
        {Text(u"matrix"), Text(u"pmatrix"), Text(u"bmatrix"), Text(u"Bmatrix"), Text(u"vmatrix"),
         Text(u"Vmatrix"), Text(u"matrix*"), Text(u"pmatrix*"), Text(u"bmatrix*"),
         Text(u"Bmatrix*"), Text(u"vmatrix*"), Text(u"Vmatrix*")});

    // 上游 type: "array"、names: ["smallmatrix"]、numArgs: 0。
    EnvironmentSpec smallmatrixSpec;
    smallmatrixSpec.type = NodeKind::Array;
    smallmatrixSpec.numArgs = 0;
    smallmatrixSpec.handler = smallmatrixHandler;
    registry.defineEnvironment(std::move(smallmatrixSpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"smallmatrix")});

    // 上游 type: "array"、names: ["subarray"]、numArgs: 1。
    EnvironmentSpec subarraySpec;
    subarraySpec.type = NodeKind::Array;
    subarraySpec.numArgs = 1;
    subarraySpec.handler = subarrayHandler;
    registry.defineEnvironment(std::move(subarraySpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"subarray")});

    // 上游 type: "array"、names: ["cases", "dcases", "rcases", "drcases"]、
    // numArgs: 0。
    EnvironmentSpec casesSpec;
    casesSpec.type = NodeKind::Array;
    casesSpec.numArgs = 0;
    casesSpec.handler = casesHandler;
    registry.defineEnvironment(
        std::move(casesSpec), MathmlBuilder{arrayMathmlBuilder},
        {Text(u"cases"), Text(u"dcases"), Text(u"rcases"), Text(u"drcases")});

    // 上游 type: "array"、names: ["align", "align*", "aligned", "split"]、
    // numArgs: 0。
    EnvironmentSpec alignSpec;
    alignSpec.type = NodeKind::Array;
    alignSpec.numArgs = 0;
    alignSpec.handler = alignedHandler;
    registry.defineEnvironment(std::move(alignSpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"align"), Text(u"align*"), Text(u"aligned"), Text(u"split")});

    // 上游 type: "array"、names: ["gathered", "gather", "gather*"]、
    // numArgs: 0。
    EnvironmentSpec gatheredSpec;
    gatheredSpec.type = NodeKind::Array;
    gatheredSpec.numArgs = 0;
    gatheredSpec.handler = gatheredHandler;
    registry.defineEnvironment(std::move(gatheredSpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"gathered"), Text(u"gather"), Text(u"gather*")});

    // 上游 type: "array"、names: ["alignat", "alignat*", "alignedat"]、
    // numArgs: 1。
    EnvironmentSpec alignatSpec;
    alignatSpec.type = NodeKind::Array;
    alignatSpec.numArgs = 1;
    alignatSpec.handler = alignedHandler;
    registry.defineEnvironment(std::move(alignatSpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"alignat"), Text(u"alignat*"), Text(u"alignedat")});

    // 上游 type: "array"、names: ["equation", "equation*"]、numArgs: 0。
    EnvironmentSpec equationSpec;
    equationSpec.type = NodeKind::Array;
    equationSpec.numArgs = 0;
    equationSpec.handler = equationHandler;
    registry.defineEnvironment(std::move(equationSpec), MathmlBuilder{arrayMathmlBuilder},
                               {Text(u"equation"), Text(u"equation*")});

    // 上游 type: "array"、names: ["CD"]、numArgs: 0。
    EnvironmentSpec cdSpec;
    cdSpec.type = NodeKind::Array;
    cdSpec.numArgs = 0;
    cdSpec.handler = cdHandler;
    registry.defineEnvironment(std::move(cdSpec), MathmlBuilder{arrayMathmlBuilder}, {Text(u"CD")});

    // 捕获环境外的 \hline / \hdashline。上游 type: "text"（注释言明「无所谓」）
    // 且无 builders：Registry 只在给出 builder 时登记，不会覆盖 text 节点的
    // 既有 builder。
    FunctionSpec hlineSpec;
    hlineSpec.type = NodeKind::Textual;
    hlineSpec.numArgs = 0;
    hlineSpec.allowedInText = true;
    hlineSpec.allowedInMath = true;
    hlineSpec.handler = hlineHandler;
    registry.defineFunction(std::move(hlineSpec), FunctionBuilders{},
                            {Text(u"\\hline"), Text(u"\\hdashline")});
}

}  // namespace quicktex
