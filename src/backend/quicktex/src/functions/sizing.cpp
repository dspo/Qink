#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/sizing.ts（MIT，见 LICENSE）：\tiny … \Huge 字号命令。
// htmlBuilder 不移植（HTML 路径不在范围；上游 sizingGroup / htmlBuilder 只
// 服务 HTML 侧）。

#include <array>
#include <cstddef>
#include <expected>
#include <memory>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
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

// 上游 sizeFuncs（顺序即字号级：index + 1）。
constexpr std::array<TextView, 11> kSizeFuncs{
    u"\\tiny",  u"\\sixptsize", u"\\scriptsize", u"\\footnotesize", u"\\small", u"\\normalsize",
    u"\\large", u"\\Large",     u"\\LARGE",      u"\\huge",         u"\\Huge",
};

// numArgs 0、allowedInText、handler 与 mathmlBuilder。
std::expected<NodePtr, ParseError> sizingHandler(FunctionContext &context, NodeList &args,
                                                 std::vector<NodePtr> &) {
    static_cast<void>(args);
    Parser *parser = context.parser;
    auto body = parser->parseExpression(false, context.breakOnTokenText);
    if (!body.has_value()) return std::unexpected(body.error());

    // 上游 size = sizeFuncs.indexOf(funcName) + 1；注册名保证命中。
    int size = 0;
    for (std::size_t i = 0; i < kSizeFuncs.size(); ++i) {
        if (kSizeFuncs[i] == context.funcName) {
            size = static_cast<int>(i) + 1;
            break;
        }
    }
    if (size == 0) {
        return std::unexpected(makeError(u"Unknown size"));  // 不可达分支
    }

    auto node = std::make_unique<SizingNode>();
    node->kind = SizingNode::kKind;
    node->mode = parser->mode;
    node->size = size;
    node->body = std::move(*body);
    return node;
}

std::expected<mml::MathmlChild, ParseError> sizingMathmlBuilder(const Node &node,
                                                                const TexOptions &options) {
    const SizingNode &group = *nodeAs<SizingNode>(&node);
    const TexOptions newOptions = options.havingSize(group.size);
    auto inner = mml::buildExpression(group.body, newOptions);
    if (!inner.has_value()) return std::unexpected(inner.error());

    mml::MathNode result(mml::MathNodeType::Mstyle, std::move(inner->children));
    result.setAttribute(u"mathsize", makeEm(newOptions.sizeMultiplier));
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerSizing(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Sizing;
    spec.numArgs = 0;
    spec.allowedInText = true;
    spec.handler = sizingHandler;
    registry.defineFunction(
        std::move(spec), FunctionBuilders{sizingMathmlBuilder},
        {Text(kSizeFuncs[0]), Text(kSizeFuncs[1]), Text(kSizeFuncs[2]), Text(kSizeFuncs[3]),
         Text(kSizeFuncs[4]), Text(kSizeFuncs[5]), Text(kSizeFuncs[6]), Text(kSizeFuncs[7]),
         Text(kSizeFuncs[8]), Text(kSizeFuncs[9]), Text(kSizeFuncs[10])});
}

}  // namespace quicktex
