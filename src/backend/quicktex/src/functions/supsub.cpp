#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/supsub.ts（MIT，见 LICENSE）：supsub 节点（Parser 为
// ^ / _ / 撇号 / Unicode 上下标生成）的 mathmlBuilder。defineFunctionBuilders
// 只有这一个注册项；htmlBuilder 及 htmlBuilderDelegate（op / operatorname /
// accent / horizBrace 的 HTML 委托）不移植，HTML 路径不在范围。
//
// 与上游的一处一致实现说明：上游在 mathmlBuilder 里原位改写
// group.base.parentIsSupSub = true（op / operatorname 的 mathmlBuilder 据此
// 决定 mrow vs DocumentFragment）。这里同样在构建 base 之前原位标记——
// mathmlBuilder 收 const Node&，但 group.base 是 unique_ptr<Node>，经由
// .get() 改写被指对象不涉及 const_cast，与上游语义逐一致。
// MathML 侧类型一律经 mml:: 别名引用。

#include <expected>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 base.limits && (display || base.alwaysHandleSupSub)。
bool opUsesLimits(const OpNode &base, const TexOptions &options) {
    return base.limits &&
           (options.style == kDisplayStyle || base.alwaysHandleSupSub.value_or(false));
}

// 上游 base.alwaysHandleSupSub && (base.limits || display)（munderover 分支
// 与 mover/munder 分支同一表达式，仅加项顺序不同）。
bool operatornameUsesLimits(const OperatornameNode &base, const TexOptions &options) {
    return base.alwaysHandleSupSub && (base.limits || options.style == kDisplayStyle);
}

std::expected<mml::MathmlChild, ParseError> supsubMathmlBuilder(const Node &node,
                                                                const TexOptions &options) {
    const SupsubNode &group = *nodeAs<SupsubNode>(&node);

    // base 是相关的水平花括号吗？
    bool isBrace = false;
    bool isOver = false;
    if (const HorizBraceNode *brace = nodeAs<HorizBraceNode>(group.base.get())) {
        const bool isSup = group.sup != nullptr;
        if (isSup == brace->isOver) {
            isBrace = true;
            isOver = brace->isOver;
        }
    }

    // base 是 op / operatorname 时原位标记（两者的 mathmlBuilder 读它决定
    // mrow vs DocumentFragment；见文件头说明）。
    if (OpNode *base = nodeAs<OpNode>(group.base.get())) {
        base->parentIsSupSub = true;
    } else if (OperatornameNode *nameBase = nodeAs<OperatornameNode>(group.base.get())) {
        nameBase->parentIsSupSub = true;
    }

    std::vector<mml::MathmlChild> children;
    std::expected<mml::MathmlChild, ParseError> baseGroup =
        mml::buildGroup(group.base.get(), options);
    if (!baseGroup.has_value()) return std::unexpected(baseGroup.error());
    children.push_back(std::move(*baseGroup));

    if (group.sub != nullptr) {
        std::expected<mml::MathmlChild, ParseError> subGroup =
            mml::buildGroup(group.sub.get(), options);
        if (!subGroup.has_value()) return std::unexpected(subGroup.error());
        children.push_back(std::move(*subGroup));
    }

    if (group.sup != nullptr) {
        std::expected<mml::MathmlChild, ParseError> supGroup =
            mml::buildGroup(group.sup.get(), options);
        if (!supGroup.has_value()) return std::unexpected(supGroup.error());
        children.push_back(std::move(*supGroup));
    }

    const OpNode *opBase = nodeAs<OpNode>(group.base.get());
    const OperatornameNode *operatornameBase = nodeAs<OperatornameNode>(group.base.get());
    const bool opLimits = opBase != nullptr && opUsesLimits(*opBase, options);
    const bool opNameLimits =
        operatornameBase != nullptr && operatornameUsesLimits(*operatornameBase, options);

    mml::MathNodeType nodeType = mml::MathNodeType::Mover;  // 下方分支恒重新赋值
    if (isBrace) {
        nodeType = isOver ? mml::MathNodeType::Mover : mml::MathNodeType::Munder;
    } else if (group.sub == nullptr) {
        if (opLimits || opNameLimits) {
            nodeType = mml::MathNodeType::Mover;
        } else {
            nodeType = mml::MathNodeType::Msup;
        }
    } else if (group.sup == nullptr) {
        if (opLimits || opNameLimits) {
            nodeType = mml::MathNodeType::Munder;
        } else {
            nodeType = mml::MathNodeType::Msub;
        }
    } else if ((opBase != nullptr && opBase->limits && options.style == kDisplayStyle) ||
               opNameLimits) {
        nodeType = mml::MathNodeType::Munderover;
    } else {
        nodeType = mml::MathNodeType::Msubsup;
    }

    return mml::MathmlChild{mml::MathNode(nodeType, std::move(children))};
}

}  // namespace

void registerSupsub(Registry &registry) {
    registry.defineFunctionBuilders(NodeKind::Supsub, MathmlBuilder{supsubMathmlBuilder});
}

}  // namespace quicktex
