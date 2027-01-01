#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/delimsizing.ts（MIT，见 LICENSE）：\big 系列定界符、
// \left/\right 与 \middle 的 handler 与 mathmlBuilder。htmlBuilder 不移植
// （HTML 路径不在范围）；上游从 delimiter.ts 引入的 sizeToMaxHeight 为本文件
// 单处使用，保留文件局部移植（checkSymbolNodeType 见 src/Nodes.* 共享）。
// MathML 侧类型一律经 mml:: 别名引用。

#include <expected>
#include <memory>
#include <optional>
#include <set>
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
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 delimiter.ts 的 sizeToMaxHeight（\big 系列的 minsize/maxsize）。
constexpr double kSizeToMaxHeight[] = {0.0, 1.2, 1.8, 2.4, 3.0};

// 上游 delimiterSizes 表。
struct DelimiterSizeSpec {
    TextView name;
    TextView mclass;
    DelimiterSize size;
};

constexpr DelimiterSizeSpec kDelimiterSizes[] = {
    {u"\\bigl", u"mopen", 1},   {u"\\Bigl", u"mopen", 2},   {u"\\biggl", u"mopen", 3},
    {u"\\Biggl", u"mopen", 4},  {u"\\bigr", u"mclose", 1},  {u"\\Bigr", u"mclose", 2},
    {u"\\biggr", u"mclose", 3}, {u"\\Biggr", u"mclose", 4}, {u"\\bigm", u"mrel", 1},
    {u"\\Bigm", u"mrel", 2},    {u"\\biggm", u"mrel", 3},   {u"\\Biggm", u"mrel", 4},
    {u"\\big", u"mord", 1},     {u"\\Big", u"mord", 2},     {u"\\bigg", u"mord", 3},
    {u"\\Bigg", u"mord", 4},
};

const DelimiterSizeSpec *delimiterSizeOf(const TextView name) {
    for (const DelimiterSizeSpec &spec : kDelimiterSizes) {
        if (spec.name == name) return &spec;
    }
    return nullptr;
}

// 上游 delimiters 集合（合法定界符）。
const std::set<Text, std::less<>> &delimiters() {
    static const std::set<Text, std::less<>> kDelimiters = {
        u"(",
        u"\\lparen",
        u")",
        u"\\rparen",
        u"[",
        u"\\lbrack",
        u"]",
        u"\\rbrack",
        u"\\{",
        u"\\lbrace",
        u"\\}",
        u"\\rbrace",
        u"\\lfloor",
        u"\\rfloor",
        u"\u230a",
        u"\u230b",
        u"\\lceil",
        u"\\rceil",
        u"\u2308",
        u"\u2309",
        u"<",
        u">",
        u"\\langle",
        u"\u27e8",
        u"\\rangle",
        u"\u27e9",
        u"\\lt",
        u"\\gt",
        u"\\lvert",
        u"\\rvert",
        u"\\lVert",
        u"\\rVert",
        u"\\lgroup",
        u"\\rgroup",
        u"\u27ee",
        u"\u27ef",
        u"\\lmoustache",
        u"\\rmoustache",
        u"\u23b0",
        u"\u23b1",
        u"/",
        u"\\backslash",
        u"|",
        u"\\vert",
        u"\\|",
        u"\\Vert",
        u"\\uparrow",
        u"\\Uparrow",
        u"\\downarrow",
        u"\\Downarrow",
        u"\\updownarrow",
        u"\\Updownarrow",
        u".",
    };
    return kDelimiters;
}

// 上游把解析节点传给 ParseError 的形态：有 loc 才有位置上下文（makeError
// 的 Node 重载在 ParseError.* 共享；调用点保证 delim 非空）。

// 上游 checkDelimiter：合法定界符返回符号节点；非法经 expected 报错。
std::expected<const SymbolNode *, ParseError> checkDelimiter(const Node *delim,
                                                             const FunctionContext &context) {
    const SymbolNode *symDelim = checkSymbolNodeType(delim);
    if (symDelim != nullptr) {
        if (delimiters().contains(symDelim->text)) {
            return symDelim;
        }
        Text message = u"Invalid delimiter '";
        message += symDelim->text;
        message += u"' after '";
        message += context.funcName;
        message += u"'";
        return std::unexpected(makeError(message, *delim));
    }
    Text message = u"Invalid delimiter type '";
    message += kindNameAsText(delim->kind);
    message += u"'";
    return std::unexpected(makeError(message, *delim));
}

std::expected<NodePtr, ParseError> delimsizingHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> &) {
    const DelimiterSizeSpec *sizeSpec = delimiterSizeOf(context.funcName);
    NodePtr delimArg = normalizeArgument(std::move(args.front()));
    auto delim = checkDelimiter(delimArg.get(), context);
    if (!delim.has_value()) return std::unexpected(delim.error());

    auto node = std::make_unique<DelimsizingNode>();
    node->kind = DelimsizingNode::kKind;
    node->mode = context.parser->mode;
    node->size = sizeSpec->size;
    node->mclass = Text(sizeSpec->mclass);
    node->delim = (*delim)->text;
    return node;
}

std::expected<NodePtr, ParseError> leftrightRightHandler(FunctionContext &context, NodeList &args,
                                                         std::vector<NodePtr> &) {
    // 上游先取 \current@color（\color 设置），非字符串体直接报错。
    const auto color = context.parser->gullet.macros.get(u"\\current@color");
    if (color.has_value() && !std::holds_alternative<Text>(*color)) {
        return std::unexpected(makeError(u"\\current@color set to non-string in \\right"));
    }
    auto delim = checkDelimiter(args.front().get(), context);
    if (!delim.has_value()) return std::unexpected(delim.error());

    auto node = std::make_unique<ClosingDelimiterNode>();
    node->kind = ClosingDelimiterNode::kKind;
    node->mode = context.parser->mode;
    node->delim = (*delim)->text;
    if (color.has_value()) node->color = std::get<Text>(*color);
    return node;
}

std::expected<NodePtr, ParseError> leftrightHandler(FunctionContext &context, NodeList &args,
                                                    std::vector<NodePtr> &) {
    auto delim = checkDelimiter(args.front().get(), context);
    if (!delim.has_value()) return std::unexpected(delim.error());

    Parser *parser = context.parser;
    // Parse out the implicit body；parseExpression 失败即上游异常路径，
    // 与上游一致地跳过回退（Parser 随渲染失败一并丢弃）。
    ++parser->leftrightDepth;
    auto body = parser->parseExpression(false);
    --parser->leftrightDepth;
    if (!body.has_value()) return std::unexpected(body.error());
    auto expected = parser->expect(u"\\right", false);
    if (!expected.has_value()) return std::unexpected(expected.error());
    auto right = parser->parseFunction();
    if (!right.has_value()) return std::unexpected(right.error());
    // expect 已确认 lookahead 是 \right，parseFunction 必返回 leftright-right
    // 节点（上游 assertNodeType 语义保证，直接解引用）。
    const ClosingDelimiterNode &rightNode = *nodeAs<ClosingDelimiterNode>(right->get());

    auto node = std::make_unique<LeftrightNode>();
    node->kind = LeftrightNode::kKind;
    node->mode = parser->mode;
    node->body = std::move(*body);
    node->left = (*delim)->text;
    node->right = rightNode.delim;
    if (rightNode.color.has_value()) node->rightColor = rightNode.color;
    return node;
}

std::expected<NodePtr, ParseError> middleHandler(FunctionContext &context, NodeList &args,
                                                 std::vector<NodePtr> &) {
    auto delim = checkDelimiter(args.front().get(), context);
    if (!delim.has_value()) return std::unexpected(delim.error());
    if (context.parser->leftrightDepth == 0) {
        return std::unexpected(makeError(u"\\middle without preceding \\left", **delim));
    }

    auto node = std::make_unique<MiddleNode>();
    node->kind = MiddleNode::kKind;
    node->mode = context.parser->mode;
    node->delim = (*delim)->text;
    return node;
}

std::expected<mml::MathmlChild, ParseError> delimsizingMathmlBuilder(const Node &node,
                                                                     const TexOptions &) {
    const DelimsizingNode &group = *nodeAs<DelimsizingNode>(&node);
    std::vector<mml::MathmlChild> children;

    if (group.delim != u".") {
        children.push_back(mml::makeText(group.delim, group.mode, nullptr));
    }

    mml::MathNode result(mml::MathNodeType::Mo, std::move(children));

    if (group.mclass == u"mopen" || group.mclass == u"mclose") {
        // Only some of the delimsizing functions act as fences, and they
        // return "mopen" or "mclose" mclass.
        result.setAttribute(u"fence", u"true");
    } else {
        // Explicitly disable fencing if it's not a fence, to override the
        // defaults.
        result.setAttribute(u"fence", u"false");
    }

    result.setAttribute(u"stretchy", u"true");
    const Text size = makeEm(kSizeToMaxHeight[static_cast<std::size_t>(group.size)]);
    result.setAttribute(u"minsize", size);
    result.setAttribute(u"maxsize", size);

    return mml::MathmlChild{std::move(result)};
}

std::expected<mml::MathmlChild, ParseError> leftrightMathmlBuilder(const Node &node,
                                                                   const TexOptions &options) {
    const LeftrightNode &group = *nodeAs<LeftrightNode>(&node);
    auto expression = mml::buildExpression(group.body, options);
    if (!expression.has_value()) return std::unexpected(expression.error());
    std::vector<mml::MathmlChild> inner = std::move(expression->children);

    if (group.left != u".") {
        mml::MathNode leftNode(mml::MathNodeType::Mo,
                               {mml::makeText(group.left, group.mode, nullptr)});
        leftNode.setAttribute(u"fence", u"true");
        inner.insert(inner.begin(), mml::MathmlChild{std::move(leftNode)});
    }

    if (group.right != u".") {
        mml::MathNode rightNode(mml::MathNodeType::Mo,
                                {mml::makeText(group.right, group.mode, nullptr)});
        rightNode.setAttribute(u"fence", u"true");
        if (group.rightColor.has_value()) {
            rightNode.setAttribute(u"mathcolor", *group.rightColor);
        }
        inner.push_back(mml::MathmlChild{std::move(rightNode)});
    }

    return mml::makeRow(std::move(inner));
}

std::expected<mml::MathmlChild, ParseError> middleMathmlBuilder(const Node &node,
                                                                const TexOptions &) {
    const MiddleNode &group = *nodeAs<MiddleNode>(&node);
    // A Firefox \middle will stretch a character vertically only if it
    // is in the fence part of the operator dictionary. So we need to
    // avoid U+2223 and use plain "|" instead.
    mml::MathmlChild textNode = (group.delim == u"\\vert" || group.delim == u"|")
                                    ? mml::makeText(u"|", Mode::Textual, nullptr)
                                    : mml::makeText(group.delim, group.mode, nullptr);
    mml::MathNode middleNode(mml::MathNodeType::Mo, {std::move(textNode)});
    middleNode.setAttribute(u"fence", u"true");
    // MathML gives 5/18em spacing to each <mo> element.
    // \middle should get delimiter spacing instead.
    middleNode.setAttribute(u"lspace", u"0.05em");
    middleNode.setAttribute(u"rspace", u"0.05em");
    return mml::MathmlChild{std::move(middleNode)};
}

}  // namespace

void registerDelimsizing(Registry &registry) {
    registry.defineFunction(FunctionSpec{.type = NodeKind::Delimsizing,
                                         .numArgs = 1,
                                         .argTypes = std::vector<ArgType>{ArgType::Primitive},
                                         .handler = Handler{delimsizingHandler}},
                            FunctionBuilders{MathmlBuilder{delimsizingMathmlBuilder}},
                            {Text(u"\\bigl"), Text(u"\\Bigl"), Text(u"\\biggl"), Text(u"\\Biggl"),
                             Text(u"\\bigr"), Text(u"\\Bigr"), Text(u"\\biggr"), Text(u"\\Biggr"),
                             Text(u"\\bigm"), Text(u"\\Bigm"), Text(u"\\biggm"), Text(u"\\Biggm"),
                             Text(u"\\big"), Text(u"\\Big"), Text(u"\\bigg"), Text(u"\\Bigg")});

    registry.defineFunction(
        FunctionSpec{.type = NodeKind::LeftrightRight,
                     .numArgs = 1,
                     .primitive = true,
                     .handler = Handler{leftrightRightHandler}},
        // 上游 leftright-right 只注册 handler（节点由 \left 消费，无 builders）。
        FunctionBuilders{}, {Text(u"\\right")});

    registry.defineFunction(FunctionSpec{.type = NodeKind::Leftright,
                                         .numArgs = 1,
                                         .primitive = true,
                                         .handler = Handler{leftrightHandler}},
                            FunctionBuilders{MathmlBuilder{leftrightMathmlBuilder}},
                            {Text(u"\\left")});

    registry.defineFunction(FunctionSpec{.type = NodeKind::Middle,
                                         .numArgs = 1,
                                         .primitive = true,
                                         .handler = Handler{middleHandler}},
                            FunctionBuilders{MathmlBuilder{middleMathmlBuilder}},
                            {Text(u"\\middle")});
}

}  // namespace quicktex
