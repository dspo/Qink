#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/relax.ts（MIT，见 LICENSE）：\relax —— 返回 internal
// 节点，阻断展开。htmlBuilder 不移植（HTML 路径不在范围；上游本就只有
// handler，无 builders）。

#include <expected>
#include <memory>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"

namespace quicktex {

namespace {

std::expected<NodePtr, ParseError> relaxHandler(FunctionContext &context, NodeList &,
                                                std::vector<NodePtr> &) {
    auto node = std::make_unique<InternalNode>();
    node->kind = InternalNode::kKind;
    node->mode = context.parser->mode;
    return node;
}

}  // namespace

void registerRelax(Registry &registry) {
    // 上游 type: "internal"、names: ["\relax"]、numArgs: 0、allowedInText: true、
    // allowedInArgument: true（allowedInMath 缺省 true）。
    FunctionSpec spec;
    spec.type = NodeKind::Internal;
    spec.numArgs = 0;
    spec.allowedInArgument = true;
    spec.allowedInText = true;
    spec.handler = relaxHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{}, {Text(u"\\relax")});
}

}  // namespace quicktex
