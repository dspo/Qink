#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/smash.ts（MIT，见 LICENSE）：\smash（带可选 [tb]）。
// htmlBuilder 不移植（HTML 路径不在范围）。MathML 侧类型一律经 mml:: 别名
// 引用（quicktex::MathmlChild 等名字已被 QuickTex.h 占用）。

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

// ---- handler ----

// \smash（numArgs 1, numOptionalArgs 1, allowedInText）。
std::expected<NodePtr, ParseError> smashHandler(FunctionContext &context, NodeList &args,
                                                std::vector<NodePtr> &optArgs) {
    bool smashHeight = false;
    bool smashDepth = false;
    Node *tbArgRaw = optArgs.empty() ? nullptr : optArgs[0].get();
    const OrdgroupNode *tbArg = nullptr;
    if (tbArgRaw != nullptr) {
        tbArg = nodeAs<OrdgroupNode>(tbArgRaw);
        if (tbArg == nullptr) {
            return std::unexpected(expectedTypeError(tbArgRaw, u"ordgroup"));
        }
    }
    if (tbArg != nullptr) {
        // 可选 [tb] 参数生效（amsmath 的 \mb@t / \mb@b / \mb@tb 语义）。
        for (const NodePtr &node : tbArg->body) {
            const SymbolNode *symbol = checkSymbolNodeType(node.get());
            if (symbol == nullptr) {
                return std::unexpected(expectedSymbolTypeError(*node));
            }
            const TextView letter = symbol->text;
            if (letter == u"t") {
                smashHeight = true;
            } else if (letter == u"b") {
                smashDepth = true;
            } else {
                smashHeight = false;
                smashDepth = false;
                break;
            }
        }
    } else {
        smashHeight = true;
        smashDepth = true;
    }

    auto group = std::make_unique<SmashNode>();
    group->kind = SmashNode::kKind;
    group->mode = context.parser->mode;
    group->body = std::move(args[0]);
    group->smashHeight = smashHeight;
    group->smashDepth = smashDepth;
    return group;
}

// ---- mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> smashMathmlBuilder(const Node &node,
                                                               const TexOptions &options) {
    const SmashNode &group = *nodeAs<SmashNode>(&node);
    std::expected<mml::MathmlChild, ParseError> body = mml::buildGroup(*group.body, options);
    if (!body.has_value()) return std::unexpected(body.error());
    mml::MathNode result(mml::MathNodeType::Mpadded, {std::move(*body)});

    if (group.smashHeight) {
        result.setAttribute(u"height", u"0px");
    }

    if (group.smashDepth) {
        result.setAttribute(u"depth", u"0px");
    }

    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerSmash(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Smash;
    spec.numArgs = 1;
    spec.numOptionalArgs = 1;
    spec.allowedInText = true;
    spec.handler = smashHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{smashMathmlBuilder},
                            {Text(u"\\smash")});
}

}  // namespace quicktex
