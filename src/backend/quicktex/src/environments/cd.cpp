#include "quicktex/src/environments/Cd.h"

#include "quicktex/src/functions/Registers.h"

// 移植自上游 environments/cd.ts（MIT，见 LICENSE）：{CD} 交换图环境与仅供其
// 内部使用的 \\cdleft / \\cdright / \\cdparent 函数。htmlBuilder 不移植
// （HTML 路径不在范围）；parseCD 经 src/environments/Cd.h 暴露给 array.cpp。

#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 cdArrowFunctionName：箭头字符 → 函数名（按整串查键，查不到即
// "no arrow"，如 "."）。
Text cdArrowFunctionNameOf(const TextView arrowChar) {
    if (arrowChar == u">") return Text(u"\\\\cdrightarrow");
    if (arrowChar == u"<") return Text(u"\\\\cdleftarrow");
    if (arrowChar == u"=") return Text(u"\\\\cdlongequal");
    if (arrowChar == u"A") return Text(u"\\uparrow");
    if (arrowChar == u"V") return Text(u"\\downarrow");
    if (arrowChar == u"|") return Text(u"\\Vert");
    return Text(u"no arrow");
}

// 上游 newCell()：空 cell。CD 的解析树必须与 parseArray() 同构，空 cell 是
// styling 节点（CD 恒 displaystyle）。
std::unique_ptr<StylingNode> newCell() {
    auto cell = std::make_unique<StylingNode>();
    cell->kind = StylingNode::kKind;
    cell->mode = Mode::Math;
    cell->style = StyleStr::Display;
    cell->resetFont = true;
    return cell;
}

// 上游 isStartOfArrow。
bool isStartOfArrow(const Node *node) {
    const TextOrdNode *textord = nodeAs<TextOrdNode>(node);
    return textord != nullptr && textord->text == u"@";
}

// 上游 isLabelEnd(node, endChar)：mathord 或 atom 且文本与 endChar 全串相等。
bool isLabelEnd(const Node *node, const TextView endChar) {
    if (const MathOrdNode *mathord = nodeAs<MathOrdNode>(node)) {
        return mathord->text == endChar;
    }
    if (const AtomNode *atom = nodeAs<AtomNode>(node)) {
        return atom->text == endChar;
    }
    return false;
}

// 单元素参数列表的小工具（上游以字面量数组 [x] 传入）。
NodeList singleArg(NodePtr node) {
    NodeList args;
    args.push_back(std::move(node));
    return args;
}

// 上游 cdArrow(arrowChar, labels, parser)：箭头及其标签的解析树（行为类似
// 一次宏展开）。
std::expected<NodePtr, ParseError> cdArrow(const TextView arrowChar, std::vector<NodePtr> labels,
                                           Parser &parser) {
    const Text funcName = cdArrowFunctionNameOf(arrowChar);
    if (funcName == u"\\\\cdrightarrow" || funcName == u"\\\\cdleftarrow") {
        std::vector<NodePtr> optArgs;
        optArgs.push_back(std::move(labels[1]));
        return parser.callFunction(funcName, singleArg(std::move(labels[0])), std::move(optArgs));
    }
    if (funcName == u"\\uparrow" || funcName == u"\\downarrow") {
        auto leftLabel = parser.callFunction(u"\\\\cdleft", singleArg(std::move(labels[0])), {});
        if (!leftLabel.has_value()) return leftLabel;
        auto bareArrow = std::make_unique<AtomNode>();
        bareArrow->kind = AtomNode::kKind;
        bareArrow->mode = Mode::Math;
        bareArrow->text = funcName;
        bareArrow->family = AtomFamily::Rel;
        auto sizedArrow = parser.callFunction(u"\\Big", singleArg(std::move(bareArrow)), {});
        if (!sizedArrow.has_value()) return sizedArrow;
        auto rightLabel = parser.callFunction(u"\\\\cdright", singleArg(std::move(labels[1])), {});
        if (!rightLabel.has_value()) return rightLabel;
        auto arrowGroup = std::make_unique<OrdgroupNode>();
        arrowGroup->kind = OrdgroupNode::kKind;
        arrowGroup->mode = Mode::Math;
        arrowGroup->body.push_back(std::move(*leftLabel));
        arrowGroup->body.push_back(std::move(*sizedArrow));
        arrowGroup->body.push_back(std::move(*rightLabel));
        return parser.callFunction(u"\\\\cdparent", singleArg(std::move(arrowGroup)), {});
    }
    if (funcName == u"\\\\cdlongequal") {
        return parser.callFunction(funcName, {}, {});
    }
    if (funcName == u"\\Vert") {
        auto arrow = std::make_unique<TextOrdNode>();
        arrow->kind = TextOrdNode::kKind;
        arrow->mode = Mode::Math;
        arrow->text = u"\\Vert";
        return parser.callFunction(u"\\Big", singleArg(std::move(arrow)), {});
    }
    auto space = std::make_unique<TextOrdNode>();
    space->kind = TextOrdNode::kKind;
    space->mode = Mode::Math;
    space->text = u" ";
    return space;
}

}  // namespace

std::expected<NodePtr, ParseError> parseCD(Parser &parser) {
    // 以 \\ 暂时映射到 \cr 的形态取环境体的解析节点。
    std::vector<NodeList> parsedRows;
    parser.gullet.beginGroup();
    parser.gullet.macros.set(u"\\cr", Text(u"\\\\\\relax"));
    parser.gullet.beginGroup();
    while (true) {
        // 取下一行的解析节点。
        auto expression = parser.parseExpression(false, TextView(u"\\\\"));
        if (!expression.has_value()) return std::unexpected(expression.error());
        parsedRows.push_back(std::move(*expression));
        auto ended = parser.gullet.endGroup();
        if (!ended.has_value()) return std::unexpected(ended.error());
        parser.gullet.beginGroup();
        auto fetched = parser.fetch();
        if (!fetched.has_value()) return std::unexpected(fetched.error());
        if (fetched->text == u"&" || fetched->text == u"\\\\") {
            parser.consume();
        } else if (fetched->text == u"\\end") {
            if (parsedRows.back().empty()) {
                parsedRows.pop_back();  // 末行以 \\ 结束
            }
            break;
        } else {
            return std::unexpected(makeError(u"Expected \\\\ or \\cr or \\end", *fetched));
        }
    }

    // 逐行收集：内容进 cell（styling 节点），@ 引导的箭头单独成节点。
    // body.back() 即上游的当前 row（与 parseArray 同形，用 back() 追踪）。
    std::vector<NodeList> body;
    body.emplace_back();
    for (std::size_t i = 0; i < parsedRows.size(); ++i) {
        NodeList rowNodes = std::move(parsedRows[i]);
        NodeList &row = body[body.size() - 1];
        std::unique_ptr<StylingNode> cell = newCell();

        for (std::size_t j = 0; j < rowNodes.size(); ++j) {
            if (!isStartOfArrow(rowNodes[j].get())) {
                // 箭头之外的解析节点都进 cell。
                cell->body.push_back(std::move(rowNodes[j]));
                continue;
            }
            // j 是 "@"：先把当前 cell 压入 row，再收集箭头。
            row.push_back(std::move(cell));

            // "@" 后一字符决定箭头类型。
            j += 1;
            const SymbolNode *arrowSymbol =
                checkSymbolNodeType(j < rowNodes.size() ? rowNodes[j].get() : nullptr);
            if (arrowSymbol == nullptr) {
                // 上游 assertSymbolNodeType 在此抛普通 Error（非 ParseError，
                // 含 j 越界的 TypeError）；无异常环境按 ParseError 通道返回
                // （金测对非 ParseError 异常只比较「有错误」）。
                return std::unexpected(makeError(
                    j < rowNodes.size()
                        ? Text(u"Expected node of symbol group type, but got node of type ") +
                              kindNameAsText(rowNodes[j]->kind)
                        : Text(u"Cannot read properties of undefined (reading 'type')")));
            }
            const Text &arrowChar = arrowSymbol->text;

            // 两个空 label 节点，可能用不上。
            std::vector<std::unique_ptr<OrdgroupNode>> labels(2);
            for (std::unique_ptr<OrdgroupNode> &label : labels) {
                label = std::make_unique<OrdgroupNode>();
                label->kind = OrdgroupNode::kKind;
                label->mode = Mode::Math;
            }

            // 处理箭头。
            if (Text(u"=|.").contains(arrowChar)) {
                // `@=`、`@|`、`@.` 三个「箭头」不带标签。
            } else if (Text(u"<>AV").contains(arrowChar)) {
                // `@>>>`、`@<<<`、`@AAA`、`@VVV` 各带两个可选标签，如
                // `@>{label}>{label}>`。逐个收集标签内容。
                for (std::size_t labelNum = 0; labelNum < 2; ++labelNum) {
                    bool inLabel = true;
                    for (std::size_t k = j + 1; k < rowNodes.size(); ++k) {
                        if (isLabelEnd(rowNodes[k].get(), arrowChar)) {
                            inLabel = false;
                            j = k;
                            break;
                        }
                        if (isStartOfArrow(rowNodes[k].get())) {
                            Text message = u"Missing a ";
                            message += arrowChar;
                            message += u" character to complete a CD arrow.";
                            return std::unexpected(makeError(message, *rowNodes[k]));
                        }
                        labels[labelNum]->body.push_back(std::move(rowNodes[k]));
                    }
                    if (inLabel) {
                        // isLabelEnd 从未命中。
                        Text message = u"Missing a ";
                        message += arrowChar;
                        message += u" character to complete a CD arrow.";
                        return std::unexpected(makeError(message, *rowNodes[j]));
                    }
                }
            } else {
                return std::unexpected(
                    makeError(u"Expected one of \"<>AV=|.\" after @", *rowNodes[j]));
            }

            // 把箭头与其标签接起来。
            std::vector<NodePtr> labelArgs;
            labelArgs.reserve(labels.size());
            for (std::unique_ptr<OrdgroupNode> &label : labels) {
                labelArgs.push_back(std::move(label));
            }
            auto arrow = cdArrow(arrowChar, std::move(labelArgs), parser);
            if (!arrow.has_value()) return std::unexpected(arrow.error());

            // 包一层 styling 节点（与 parseArray 行为一致；CD 恒 displaystyle）。
            auto wrapped = std::make_unique<StylingNode>();
            wrapped->kind = StylingNode::kKind;
            wrapped->mode = Mode::Math;
            wrapped->style = StyleStr::Display;
            wrapped->resetFont = true;
            wrapped->body.push_back(std::move(*arrow));
            row.push_back(std::move(wrapped));
            // CD 的 cell 是隐式的：非箭头内容都收进 cell，这里再建一个空 cell
            // 收后续内容。
            cell = newCell();
        }
        if (i % 2 == 0) {
            // 偶数行：cell, arrow, cell, …, cell——最后一个 cell 尚未入 row。
            row.push_back(std::move(cell));
        } else if (!row.empty()) {
            // 奇数行：vert arrow, empty cell, …, vert arrow——去掉行首空 cell
            //（上游 row.shift()；空行时 shift 是无操作）。
            row.erase(row.begin());
        }
        body.emplace_back();
    }
    const std::size_t bodySize = body.size();

    // 结束 row 分组；结束定义 \cr 的 array 分组。
    auto endCell = parser.gullet.endGroup();
    if (!endCell.has_value()) return std::unexpected(endCell.error());
    auto endArray = parser.gullet.endGroup();
    if (!endArray.has_value()) return std::unexpected(endArray.error());

    // 列间距定义（CD 包在列间用 \enskip，pre/post 各得半个，即 0.25em）。
    std::vector<AlignSpec> cols;
    for (std::size_t i = 0; i < body.front().size(); ++i) {
        AlignSpec col;
        col.align = u"c";
        col.pregap = 0.25;
        col.postgap = 0.25;
        cols.push_back(col);
    }

    auto node = std::make_unique<ArrayNode>();
    node->kind = ArrayNode::kKind;
    node->mode = Mode::Math;
    node->body = std::move(body);
    node->arraystretch = 1.0;
    node->addJot = true;
    node->rowGaps = std::vector<std::optional<Measurement>>{std::nullopt};
    node->cols = std::move(cols);
    node->colSeparationType = ColSeparationType::Cd;
    node->hLinesBeforeRow = std::vector<std::vector<bool>>(bodySize + 1);
    return node;
}

namespace {

// 上游 defineFunction({type: "cdlabel", names: ["\\\\cdleft", "\\\\cdright"],
// numArgs: 1}) 的 handler。
std::expected<NodePtr, ParseError> cdLabelHandler(FunctionContext &context, NodeList &args,
                                                  std::vector<NodePtr> &) {
    auto node = std::make_unique<CdLabelNode>();
    node->kind = CdLabelNode::kKind;
    node->mode = context.parser->mode;
    // 上游 funcName.slice(4)："\\cdleft" → "left"（前 4 码元是 \\cd）。
    node->side = context.funcName.substr(4) == u"left" ? Side::Left : Side::Right;
    node->label = std::move(args[0]);
    return node;
}

// 上游 cdlabel 的 mathmlBuilder。
std::expected<mml::MathmlChild, ParseError> cdLabelMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const CdLabelNode &group = *nodeAs<CdLabelNode>(&node);
    auto labelGroup = mml::buildGroup(*group.label, options);
    if (!labelGroup.has_value()) return std::unexpected(labelGroup.error());
    mml::MathNode row(mml::MathNodeType::Mrow, {std::move(*labelGroup)});
    mml::MathNode label(mml::MathNodeType::Mpadded, {mml::MathmlChild{std::move(row)}});
    label.setAttribute(u"width", u"0");
    if (group.side == Side::Left) {
        label.setAttribute(u"lspace", u"-1width");
    }
    // 垂直对齐只能估：箭头高 1.8em，但标签的高深未知。
    label.setAttribute(u"voffset", u"0.7em");
    mml::MathNode styled(mml::MathNodeType::Mstyle, {mml::MathmlChild{std::move(label)}});
    styled.setAttribute(u"displaystyle", u"false");
    styled.setAttribute(u"scriptlevel", u"1");
    return mml::MathmlChild{std::move(styled)};
}

// 上游 defineFunction({type: "cdlabelparent", names: ["\\\\cdparent"],
// numArgs: 1}) 的 handler。
std::expected<NodePtr, ParseError> cdLabelParentHandler(FunctionContext &context, NodeList &args,
                                                        std::vector<NodePtr> &) {
    auto node = std::make_unique<CdLabelParentNode>();
    node->kind = CdLabelParentNode::kKind;
    node->mode = context.parser->mode;
    node->fragment = std::move(args[0]);
    return node;
}

// 上游 cdlabelparent 的 mathmlBuilder。
std::expected<mml::MathmlChild, ParseError> cdLabelParentMathmlBuilder(const Node &node,
                                                                       const TexOptions &options) {
    const CdLabelParentNode &group = *nodeAs<CdLabelParentNode>(&node);
    auto fragment = mml::buildGroup(*group.fragment, options);
    if (!fragment.has_value()) return std::unexpected(fragment.error());
    mml::MathNode row(mml::MathNodeType::Mrow, {std::move(*fragment)});
    return mml::MathmlChild{std::move(row)};
}

}  // namespace

void registerCd(Registry &registry) {
    // 以下函数不对一般使用开放：仅供 {CD} 环境把标签放到竖直箭头旁边
    //（水平箭头复用 extensible arrows 的既有函数，见 functions/arrow.ts）。
    // 上游 type: "cdlabel"、names: ["\\\\cdleft", "\\\\cdright"]、numArgs: 1。
    FunctionSpec labelSpec;
    labelSpec.type = NodeKind::CdLabel;
    labelSpec.numArgs = 1;
    labelSpec.handler = cdLabelHandler;
    registry.defineFunction(std::move(labelSpec), FunctionBuilders{cdLabelMathmlBuilder},
                            {Text(u"\\\\cdleft"), Text(u"\\\\cdright")});

    // 上游 type: "cdlabelparent"、names: ["\\\\cdparent"]、numArgs: 1。
    FunctionSpec parentSpec;
    parentSpec.type = NodeKind::CdLabelParent;
    parentSpec.numArgs = 1;
    parentSpec.handler = cdLabelParentHandler;
    registry.defineFunction(std::move(parentSpec), FunctionBuilders{cdLabelParentMathmlBuilder},
                            {Text(u"\\\\cdparent")});
}

}  // namespace quicktex
