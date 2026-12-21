#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/cr.ts（MIT，见 LICENSE）：`\\` —— 顶层换行（环境内的
// 行分隔由 array 等环境的行解析直接消费 `\\` token，不经本 handler）。
// htmlBuilder 不移植（HTML 路径不在范围）。

#include <expected>
#include <memory>
#include <optional>
#include <utility>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

std::expected<NodePtr, ParseError> crHandler(FunctionContext &context, NodeList &,
                                             std::vector<NodePtr> &) {
    Parser &parser = *context.parser;
    std::optional<Measurement> size;
    auto futureRes = parser.gullet.future();
    if (!futureRes.has_value()) return std::unexpected(futureRes.error());
    if (futureRes->text == u"[") {
        auto sizeRes = parser.parseSizeGroup(true);
        if (!sizeRes.has_value()) return std::unexpected(sizeRes.error());
        // 上游 assertNodeType(size, "size")：future 为 "[" 时 parseSizeGroup
        // 必返回 size 节点，类型语义上保证，直接解引用。
        size = nodeAs<SizeNode>(sizeRes->get())->value;
    }
    // 上游：!parser.settings.displayMode || !handleStrict({…report:false})。
    // 本库 strict 固定 "ignore"，handleStrict(report:false) 恒返回 false，
    // 故 newLine 恒真（README「错误与位置」：不移植 strict 告警分支）。
    const bool newLine = true;

    auto node = std::make_unique<CrNode>();
    node->kind = CrNode::kKind;
    node->mode = parser.mode;
    node->newLine = newLine;
    node->size = std::move(size);
    return node;
}

// 上游 mathmlBuilder：仅顶层调用（环境内不经此）。
std::expected<mml::MathmlChild, ParseError> crMathmlBuilder(const Node &node,
                                                            const TexOptions &options) {
    const CrNode &group = *nodeAs<CrNode>(&node);
    mml::MathNode result(mml::MathNodeType::Mspace, {});
    if (group.newLine) {
        result.setAttribute(u"linebreak", u"newline");
        if (group.size.has_value()) {
            auto sizeRes = calculateSize(*group.size, options);
            if (!sizeRes.has_value()) return std::unexpected(sizeRes.error());
            result.setAttribute(u"height", makeEm(*sizeRes));
        }
    }
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerCr(Registry &registry) {
    // 上游 type: "cr"、names: ["\\"]、numArgs: 0、numOptionalArgs: 0、
    // allowedInText: true。
    FunctionSpec spec;
    spec.type = NodeKind::Cr;
    spec.numArgs = 0;
    spec.numOptionalArgs = 0;
    spec.allowedInText = true;
    spec.handler = crHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{crMathmlBuilder}, {Text(u"\\\\")});
}

}  // namespace quicktex
