#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/kern.ts（MIT，见 LICENSE）：水平间距命令 \kern \mkern
// \hskip \mskip（primitive，size 参数）。上游 TODO（plus/minus 弹性长度）不
// 支持，随上游原样。htmlBuilder（makeGlue）不移植；strict 检查随上游
// Settings（strict 固定 "ignore"）恒为 no-op，按 README 约定不移植。
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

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
#include "quicktex/src/Units.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// \kern \mkern \hskip \mskip（numArgs 1, argTypes ["size"], primitive,
// allowedInText）。
std::expected<NodePtr, ParseError> kernHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> & /*optArgs*/) {
    const SizeNode *size = nodeAs<SizeNode>(args[0].get());
    if (size == nullptr) {
        // argTypes ["size"] 保证的类型不变量（上游 assertNodeType）。
        return std::unexpected(makeError(u"Expected node of type size, but got node"));
    }
    auto group = std::make_unique<KernNode>();
    group->kind = KernNode::kKind;
    group->mode = context.parser->mode;
    group->dimension = size->value;
    return group;
}

// 尺寸换算成 em 后输出 <mspace>（SpaceNode 能映射 Unicode 空格时为 <mtext>，
// 序列化在 MathMLTree.cpp）。
std::expected<mml::MathmlChild, ParseError> kernMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const KernNode &group = *nodeAs<KernNode>(&node);
    std::expected<double, ParseError> dimension = calculateSize(group.dimension, options);
    if (!dimension.has_value()) return std::unexpected(dimension.error());
    return mml::MathmlChild{mml::SpaceNode(*dimension)};
}

}  // namespace

void registerKern(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Kern;
    spec.numArgs = 1;
    spec.argTypes = std::vector<ArgType>{ArgType::Size};
    spec.primitive = true;
    spec.allowedInText = true;
    spec.handler = kernHandler;
    registry.defineFunction(
        std::move(spec), FunctionBuilders{kernMathmlBuilder},
        {Text(u"\\kern"), Text(u"\\mkern"), Text(u"\\hskip"), Text(u"\\mskip")});
}

}  // namespace quicktex
