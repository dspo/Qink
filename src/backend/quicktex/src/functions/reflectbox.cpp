#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/reflectbox.ts（MIT，见 LICENSE）：\reflectbox（hbox 参数）
// 与 \mathreflectbox（math 参数——直接按 math 解析，共享 builder 继承外围样式）。
// 两名共用同一 handler。htmlBuilder 不移植。mathmlBuilder 直接返回子组建构
// 结果（无包裹节点）。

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

// 共用 handler（上游 const handler: FunctionHandler<"reflectbox">）。
std::expected<NodePtr, ParseError> reflectboxHandler(FunctionContext &context, NodeList &args,
                                                     std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<ReflectboxNode>();
    group->kind = ReflectboxNode::kKind;
    group->mode = context.parser->mode;
    group->body = std::move(args[0]);
    return group;
}

std::expected<mml::MathmlChild, ParseError> reflectboxMathmlBuilder(const Node &node,
                                                                    const TexOptions &options) {
    const ReflectboxNode &group = *nodeAs<ReflectboxNode>(&node);
    return mml::buildGroup(*group.body, options);
}

}  // namespace

void registerReflectbox(Registry &registry) {
    FunctionSpec reflectSpec;
    reflectSpec.type = NodeKind::Reflectbox;
    reflectSpec.numArgs = 1;
    reflectSpec.argTypes = std::vector<ArgType>{ArgType::Hbox};
    reflectSpec.allowedInText = true;
    reflectSpec.handler = reflectboxHandler;
    registry.defineFunction(std::move(reflectSpec), FunctionBuilders{reflectboxMathmlBuilder},
                            {Text(u"\\reflectbox")});

    // 直接按 math 解析，让共享 builder 继承外围样式（上游注释原意）。
    FunctionSpec mathSpec;
    mathSpec.type = NodeKind::Reflectbox;
    mathSpec.numArgs = 1;
    mathSpec.argTypes = std::vector<ArgType>{ArgType::Math};
    mathSpec.handler = reflectboxHandler;
    registry.defineFunction(std::move(mathSpec), FunctionBuilders{reflectboxMathmlBuilder},
                            {Text(u"\\mathreflectbox")});
}

}  // namespace quicktex
