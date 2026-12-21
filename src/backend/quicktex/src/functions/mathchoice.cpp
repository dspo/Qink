#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/mathchoice.ts（MIT，见 LICENSE）：\mathchoice（按当前
// 字号级四选一）。htmlBuilder（makeFragment）不移植。MathML 侧类型一律经
// mml:: 别名引用（quicktex::MathmlChild 等名字已被 QuickTex.h 占用）。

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

// 上游 chooseMathStyle：按 options.style.size 取 display/text/script/
// scriptscript 四组之一（default 分支取 text，实际不可达）。
const NodeList &chooseMathStyle(const MathchoiceNode &group, const TexOptions &options) {
    switch (styleSize(options.style)) {
        case 0:
            return group.display;
        case 1:
            return group.text;
        case 2:
            return group.script;
        case 3:
            return group.scriptscript;
        default:
            return group.text;  // 上游 default 分支（style.size 恒 0..3，不可达）
    }
}

// \mathchoice（numArgs 4, primitive）。
std::expected<NodePtr, ParseError> mathchoiceHandler(FunctionContext &context, NodeList &args,
                                                     std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<MathchoiceNode>();
    group->kind = MathchoiceNode::kKind;
    group->mode = context.parser->mode;
    group->display = ordargument(std::move(args[0]));
    group->text = ordargument(std::move(args[1]));
    group->script = ordargument(std::move(args[2]));
    group->scriptscript = ordargument(std::move(args[3]));
    return group;
}

std::expected<mml::MathmlChild, ParseError> mathchoiceMathmlBuilder(const Node &node,
                                                                    const TexOptions &options) {
    const MathchoiceNode &group = *nodeAs<MathchoiceNode>(&node);
    return mml::buildExpressionRow(chooseMathStyle(group, options), options);
}

}  // namespace

void registerMathchoice(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Mathchoice;
    spec.numArgs = 4;
    spec.primitive = true;
    spec.handler = mathchoiceHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{mathchoiceMathmlBuilder},
                            {Text(u"\\mathchoice")});
}

}  // namespace quicktex
