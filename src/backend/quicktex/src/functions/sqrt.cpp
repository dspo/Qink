#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/sqrt.ts（MIT，见 LICENSE）：\sqrt 的 handler 与
// mathmlBuilder。htmlBuilder 不移植（HTML 路径不在范围）。MathML 侧类型
// 一律经 mml:: 别名引用。

#include <expected>
#include <memory>
#include <utility>
#include <vector>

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

std::expected<NodePtr, ParseError> sqrtHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &optArgs) {
    auto node = std::make_unique<SqrtNode>();
    node->kind = SqrtNode::kKind;
    node->mode = context.parser->mode;
    node->body = std::move(args.front());
    node->index = std::move(optArgs.front());  // 缺省可选项是空指针（上游 null）
    return node;
}

std::expected<mml::MathmlChild, ParseError> sqrtMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const SqrtNode &group = *nodeAs<SqrtNode>(&node);
    if (group.index != nullptr) {
        auto body = mml::buildGroup(group.body.get(), options);
        if (!body.has_value()) return std::unexpected(body.error());
        auto index = mml::buildGroup(group.index.get(), options);
        if (!index.has_value()) return std::unexpected(index.error());
        return mml::MathmlChild{
            mml::MathNode(mml::MathNodeType::Mroot, {std::move(*body), std::move(*index)})};
    }
    auto body = mml::buildGroup(group.body.get(), options);
    if (!body.has_value()) return std::unexpected(body.error());
    return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Msqrt, {std::move(*body)})};
}

}  // namespace

void registerSqrt(Registry &registry) {
    registry.defineFunction(FunctionSpec{.type = NodeKind::Sqrt,
                                         .numArgs = 1,
                                         .numOptionalArgs = 1,
                                         .handler = Handler{sqrtHandler}},
                            FunctionBuilders{MathmlBuilder{sqrtMathmlBuilder}}, {Text(u"\\sqrt")});
}

}  // namespace quicktex
