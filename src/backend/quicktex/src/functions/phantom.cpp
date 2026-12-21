#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/phantom.ts（MIT，见 LICENSE）：\phantom 与 \vphantom。
// htmlBuilder 不移植（HTML 路径不在范围）；上游文件里的 defineMacro
//（\hphantom → "\smash{\phantom{#1}}"）不在本文件范围（已入生成宏表）。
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
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 vphantom mathmlBuilder 的 mml.buildExpression(ordargument(group.body),
// options) 的只读形态：ordgroup 取 body（单元素直返该节点，无 mrow 包裹）。
// 与上游逐一致：单节点时 buildExpression 走 length === 1 捷径（无合并整理）。
std::expected<mml::DocumentFragment, ParseError> buildOrdargument(const NodePtr &body,
                                                                  const TexOptions &options) {
    if (const OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(body.get())) {
        return mml::buildExpression(ordgroup->body, options);
    }
    std::expected<mml::MathmlChild, ParseError> group = mml::buildGroup(*body, options);
    if (!group.has_value()) return std::unexpected(group.error());
    mml::DocumentFragment fragment;
    fragment.children.push_back(std::move(*group));
    return fragment;
}

// ---- handlers ----

// \phantom（numArgs 1, allowedInText）：body 经 ordargument（brace 组展开）。
std::expected<NodePtr, ParseError> phantomHandler(FunctionContext &context, NodeList &args,
                                                  std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<PhantomNode>();
    group->kind = PhantomNode::kKind;
    group->mode = context.parser->mode;
    group->body = ordargument(std::move(args[0]));
    return group;
}

// \vphantom（numArgs 1, allowedInText）：body 保留整个参数组（ordargument 在
// mathmlBuilder 里做）。
std::expected<NodePtr, ParseError> vphantomHandler(FunctionContext &context, NodeList &args,
                                                   std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<VphantomNode>();
    group->kind = VphantomNode::kKind;
    group->mode = context.parser->mode;
    group->body = std::move(args[0]);
    return group;
}

// ---- mathmlBuilders ----

std::expected<mml::MathmlChild, ParseError> phantomMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const PhantomNode &group = *nodeAs<PhantomNode>(&node);
    std::expected<mml::DocumentFragment, ParseError> inner =
        mml::buildExpression(group.body, options);
    if (!inner.has_value()) return std::unexpected(inner.error());
    return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mphantom, std::move(inner->children))};
}

std::expected<mml::MathmlChild, ParseError> vphantomMathmlBuilder(const Node &node,
                                                                  const TexOptions &options) {
    const VphantomNode &group = *nodeAs<VphantomNode>(&node);
    std::expected<mml::DocumentFragment, ParseError> inner = buildOrdargument(group.body, options);
    if (!inner.has_value()) return std::unexpected(inner.error());
    mml::MathNode phantom(mml::MathNodeType::Mphantom, std::move(inner->children));
    mml::MathNode result(mml::MathNodeType::Mpadded, {mml::MathmlChild{std::move(phantom)}});
    result.setAttribute(u"width", u"0px");
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerPhantom(Registry &registry) {
    FunctionSpec phantomSpec;
    phantomSpec.type = NodeKind::Phantom;
    phantomSpec.numArgs = 1;
    phantomSpec.allowedInText = true;
    phantomSpec.handler = phantomHandler;
    registry.defineFunction(std::move(phantomSpec), FunctionBuilders{phantomMathmlBuilder},
                            {Text(u"\\phantom")});

    FunctionSpec vphantomSpec;
    vphantomSpec.type = NodeKind::Vphantom;
    vphantomSpec.numArgs = 1;
    vphantomSpec.allowedInText = true;
    vphantomSpec.handler = vphantomHandler;
    registry.defineFunction(std::move(vphantomSpec), FunctionBuilders{vphantomMathmlBuilder},
                            {Text(u"\\vphantom")});
}

}  // namespace quicktex
