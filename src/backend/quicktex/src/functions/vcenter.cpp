#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/vcenter.ts（MIT，见 LICENSE）：\vcenter——参数组沿数学
// 轴垂直居中。MathML 无法表达该调整，按上游打 "vcenter" class 作后处理标记；
// htmlBuilder（makeVList）不移植。MathML 侧类型一律经 mml:: 别名引用
//（quicktex::MathmlChild 等名字已被 QuickTex.h 占用）。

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

// \vcenter（numArgs 1, argTypes ["original"], allowedInText false）。
// LaTeX 里 \vcenter 只作用于盒子；上游注明这一点但解析不限制。
std::expected<NodePtr, ParseError> vcenterHandler(FunctionContext &context, NodeList &args,
                                                  std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<VcenterNode>();
    group->kind = VcenterNode::kKind;
    group->mode = context.parser->mode;
    group->body = std::move(args[0]);
    return group;
}

// 包一层 mrow 以保证放进 <mo>（如 \mathrel）时 MathML 仍合法。
std::expected<mml::MathmlChild, ParseError> vcenterMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const VcenterNode &group = *nodeAs<VcenterNode>(&node);
    std::expected<mml::MathmlChild, ParseError> body = mml::buildGroup(*group.body, options);
    if (!body.has_value()) return std::unexpected(body.error());
    mml::MathNode mpadded(mml::MathNodeType::Mpadded, {std::move(*body)}, {Text(u"vcenter")});
    return mml::MathmlChild{
        mml::MathNode(mml::MathNodeType::Mrow, {mml::MathmlChild{std::move(mpadded)}})};
}

}  // namespace

void registerVcenter(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Vcenter;
    spec.numArgs = 1;
    spec.argTypes = std::vector<ArgType>{ArgType::Original};
    spec.allowedInText = false;
    spec.handler = vcenterHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{vcenterMathmlBuilder},
                            {Text(u"\\vcenter")});
}

}  // namespace quicktex
