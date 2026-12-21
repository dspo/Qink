#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/ordgroup.ts（MIT，见 LICENSE）：ordgroup 节点的
// builders。htmlBuilder 不移植（HTML 路径不在范围）；上游文件本就无 handler。
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

#include <expected>
#include <utility>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

std::expected<mml::MathmlChild, ParseError> ordgroupMathmlBuilder(const Node &node,
                                                                  const TexOptions &options) {
    const OrdgroupNode &group = *nodeAs<OrdgroupNode>(&node);
    return mml::buildExpressionRow(group.body, options, true);
}

}  // namespace

void registerOrdgroup(Registry &registry) {
    registry.defineFunctionBuilders(NodeKind::Ordgroup, MathmlBuilder{ordgroupMathmlBuilder});
}

}  // namespace quicktex
