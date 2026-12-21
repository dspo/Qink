#include "quicktex/src/functions/Mclass.h"

// 移植自上游 functions/mclass.ts（MIT，见 LICENSE）：math 类命令（\mathrel、
// \mathbin 等）、\@binrel 与 \stackrel / \overset / \underset，以及 mclass
// 节点的 mathmlBuilder。htmlBuilder 不移植（HTML 路径不在范围）。
//
// 后两个 defineFunction 上游不传 builders（沿用同一 mathmlBuilder）；这里按
// 同一 builder 重复登记，语义与上游的「不覆盖」一致。

#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Utils.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

// ---- 上游 mclass.ts 的 binrelClass ----

MathClass binrelClass(const Node &arg) {
    // \binrel@ spacing varies with (bin|rel|ord) of the atom in the argument.
    const Node *atom = &arg;
    if (const OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(&arg);
        ordgroup != nullptr && !ordgroup->body.empty()) {
        atom = ordgroup->body.front().get();
    }
    if (const AtomNode *atomNode = nodeAs<AtomNode>(atom);
        atomNode != nullptr &&
        (atomNode->family == AtomFamily::Bin || atomNode->family == AtomFamily::Rel)) {
        return atomNode->family == AtomFamily::Bin ? MathClass::Bin : MathClass::Rel;
    }
    return MathClass::Ord;
}

namespace {

namespace mml = quicktex::mathml;

// ---- 本文件 handlers ----

// 上游 `m${funcName.slice(5)}`（\mathord…\mathinner；注册名保证命中）。
MathClass mathClassFromName(const TextView funcName) {
    const TextView suffix = funcName.substr(5);
    if (suffix == u"ord") return MathClass::Ord;
    if (suffix == u"bin") return MathClass::Bin;
    if (suffix == u"rel") return MathClass::Rel;
    if (suffix == u"open") return MathClass::Open;
    if (suffix == u"close") return MathClass::Close;
    if (suffix == u"punct") return MathClass::Punct;
    if (suffix == u"inner") return MathClass::Inner;
    return MathClass::Ord;  // 注册名保证不可达
}

NodePtr makeMclassNode(const Mode mode, const MathClass mclass, NodeList body,
                       const bool isCharacterBox) {
    auto node = std::make_unique<MclassNode>();
    node->kind = MclassNode::kKind;
    node->mode = mode;
    node->mclass = mclass;
    node->body = std::move(body);
    node->isCharacterBox = isCharacterBox;
    return node;
}

// Math class commands except \mathop：numArgs 1、primitive、与 mathmlBuilder。
std::expected<NodePtr, ParseError> mathClassHandler(FunctionContext &context, NodeList &args,
                                                    std::vector<NodePtr> &) {
    const bool characterBox = isCharacterBox(*args[0]);
    return makeMclassNode(context.parser->mode, mathClassFromName(context.funcName),
                          ordargument(std::move(args[0])), characterBox);
}

// \@binrel{x}{y}：renders like y but as mbin/mrel/mord if x is mbin/mrel/mord。
std::expected<NodePtr, ParseError> binrelHandler(FunctionContext &context, NodeList &args,
                                                 std::vector<NodePtr> &) {
    const MathClass mclass = binrelClass(*args[0]);
    const bool characterBox = isCharacterBox(*args[1]);
    return makeMclassNode(context.parser->mode, mclass, ordargument(std::move(args[1])),
                          characterBox);
}

// \stackrel / \overset / \underset：把一个符号叠到另一个之上/之下。
std::expected<NodePtr, ParseError> stackedHandler(FunctionContext &context, NodeList &args,
                                                  std::vector<NodePtr> &) {
    NodePtr &baseArg = args[1];
    NodePtr &shiftedArg = args[0];

    const bool isStackrel = context.funcName == u"\\stackrel";
    // \overset / \underset 沿用 LaTeX \binrel spacing。
    const MathClass mclass = isStackrel ? MathClass::Rel : binrelClass(*baseArg);

    auto baseOp = std::make_unique<OpNode>();
    baseOp->kind = OpNode::kKind;
    baseOp->mode = baseArg->mode;
    baseOp->limits = true;
    baseOp->alwaysHandleSupSub = true;
    baseOp->parentIsSupSub = false;
    baseOp->symbol = false;
    baseOp->suppressBaseShift = !isStackrel;
    baseOp->body = ordargument(std::move(baseArg));

    auto supsub = std::make_unique<SupsubNode>();
    supsub->kind = SupsubNode::kKind;
    supsub->mode = shiftedArg->mode;
    supsub->base = std::move(baseOp);
    if (context.funcName == u"\\underset") {
        supsub->sub = std::move(shiftedArg);
    } else {
        supsub->sup = std::move(shiftedArg);
    }
    const bool characterBox = isCharacterBox(*supsub);

    NodeList body;
    body.push_back(std::move(supsub));
    return makeMclassNode(context.parser->mode, mclass, std::move(body), characterBox);
}

// mclass mathmlBuilder：按 mclass 包 <mi> / <mo> / <mpadded>，并按相邻原子
// 的最可能类型设 <mo> 间距（TeXbook p170）。
void setMoSpacing(mml::MathNode &node, const MathClass mclass) {
    switch (mclass) {
        case MathClass::Bin:
            node.setAttribute(u"lspace", u"0.22em");  // medium space
            node.setAttribute(u"rspace", u"0.22em");
            break;
        case MathClass::Punct:
            node.setAttribute(u"lspace", u"0em");
            node.setAttribute(u"rspace", u"0.17em");  // thinspace
            break;
        case MathClass::Open:
        case MathClass::Close:
            node.setAttribute(u"lspace", u"0em");
            node.setAttribute(u"rspace", u"0em");
            break;
        default:
            // MathML <mo> 默认 5/18 em，mrel 无需动作。
            break;
    }
}

std::expected<mml::MathmlChild, ParseError> mclassMathmlBuilder(const Node &node,
                                                                const TexOptions &options) {
    const MclassNode &group = *nodeAs<MclassNode>(&node);
    auto inner = mml::buildExpression(group.body, options);
    if (!inner.has_value()) return std::unexpected(inner.error());
    std::vector<mml::MathmlChild> children = std::move(inner->children);

    if (group.mclass == MathClass::Inner) {
        return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mpadded, std::move(children))};
    }

    const mml::MathNodeType elementType =
        group.mclass == MathClass::Ord ? mml::MathNodeType::Mi : mml::MathNodeType::Mo;
    if (!group.isCharacterBox) {
        mml::MathNode result(elementType, std::move(children));
        if (elementType == mml::MathNodeType::Mo) setMoSpacing(result, group.mclass);
        return mml::MathmlChild{std::move(result)};
    }

    // 上游 node = inner[0]; node.type = "…"：单字符盒时直接改写首子件的类型。
    // isCharacterBox 为真时首子件必存在；非 MathNode 子件（如 kern 的空白）
    // 上游在 <mo> 分支设属性时才抛 TypeError，mord 分支的惰性属性赋值不改变
    // 输出。
    if (children.empty()) {
        return std::unexpected(makeError(u"Got group of unknown type"));
    }
    if (mml::MathNode *first = std::get_if<mml::MathNode>(&children.front().value);
        first != nullptr) {
        first->type = elementType;
        if (elementType == mml::MathNodeType::Mo) setMoSpacing(*first, group.mclass);
        return std::move(children.front());
    }
    if (elementType == mml::MathNodeType::Mo && group.mclass != MathClass::Rel) {
        // 上游 node.attributes 为 undefined，此处抛 TypeError（非 ParseError）。
        return std::unexpected(makeError(u"mclass mathmlBuilder: first child is not a MathNode"));
    }
    return std::move(children.front());
}

}  // namespace

void registerMclass(Registry &registry) {
    // Math class commands except \mathop。
    FunctionSpec mathClassSpec;
    mathClassSpec.type = NodeKind::Mclass;
    mathClassSpec.numArgs = 1;
    mathClassSpec.primitive = true;
    mathClassSpec.handler = mathClassHandler;
    registry.defineFunction(
        std::move(mathClassSpec), FunctionBuilders{mclassMathmlBuilder},
        {Text(u"\\mathord"), Text(u"\\mathbin"), Text(u"\\mathrel"), Text(u"\\mathopen"),
         Text(u"\\mathclose"), Text(u"\\mathpunct"), Text(u"\\mathinner")});

    // \@binrel（无 builders；沿用同一 mathmlBuilder）。
    FunctionSpec binrelSpec;
    binrelSpec.type = NodeKind::Mclass;
    binrelSpec.numArgs = 2;
    binrelSpec.handler = binrelHandler;
    registry.defineFunction(std::move(binrelSpec), FunctionBuilders{mclassMathmlBuilder},
                            {Text(u"\\@binrel")});

    // \stackrel / \overset / \underset（无 builders；沿用同一 mathmlBuilder）。
    FunctionSpec stackedSpec;
    stackedSpec.type = NodeKind::Mclass;
    stackedSpec.numArgs = 2;
    stackedSpec.handler = stackedHandler;
    registry.defineFunction(std::move(stackedSpec), FunctionBuilders{mclassMathmlBuilder},
                            {Text(u"\\stackrel"), Text(u"\\overset"), Text(u"\\underset")});
}

}  // namespace quicktex
