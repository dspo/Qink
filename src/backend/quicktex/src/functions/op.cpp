#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/op.ts（MIT，见 LICENSE）：大算子 / lim 类 / 积分类
// 命令与 \mathop 的 handler 及 op 节点的 mathmlBuilder。htmlBuilder（含
// assembleSupSub 委托）不移植，HTML 路径不在范围。mathmlBuilder 的收尾
// （<mi> 名字 + <mo>&ApplyFunction;</mo>）与 operatorname.ts 共用，经
// Operatorname.h 引用。MathML 侧类型一律经 mml:: 别名引用。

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
#include "quicktex/src/functions/Operatorname.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 noSuccessor：这些算子没有大的后继符号（displaystyle 不放大）。
bool hasNoSuccessor(const TextView name) { return name == u"\\smallint"; }

// 上游 singleCharBigOps：单码元 Unicode 大算子名 → TeX 名。handler 只会对
// 已注册名字查此表（长度 1 的注册名恰为下列键），缺省分支不可达。
Text singleCharBigOpsName(const char16_t unit) {
    switch (unit) {
        case 0x220F:
            return Text(u"\\prod");
        case 0x2210:
            return Text(u"\\coprod");
        case 0x2211:
            return Text(u"\\sum");
        case 0x22C0:
            return Text(u"\\bigwedge");
        case 0x22C1:
            return Text(u"\\bigvee");
        case 0x22C2:
            return Text(u"\\bigcap");
        case 0x22C3:
            return Text(u"\\bigcup");
        case 0x2A00:
            return Text(u"\\bigodot");
        case 0x2A01:
            return Text(u"\\bigoplus");
        case 0x2A02:
            return Text(u"\\bigotimes");
        case 0x2A04:
            return Text(u"\\biguplus");
        case 0x2A06:
            return Text(u"\\bigsqcup");
        default:
            return Text();
    }
}

// 上游 singleCharIntegrals：单码元 Unicode 积分名 → TeX 名。
Text singleCharIntegralsName(const char16_t unit) {
    switch (unit) {
        case 0x222B:
            return Text(u"\\int");
        case 0x222C:
            return Text(u"\\iint");
        case 0x222D:
            return Text(u"\\iiint");
        case 0x222E:
            return Text(u"\\oint");
        case 0x222F:
            return Text(u"\\oiint");
        case 0x2230:
            return Text(u"\\oiiint");
        default:
            return Text();
    }
}

std::expected<mml::MathmlChild, ParseError> opMathmlBuilder(const Node &node,
                                                            const TexOptions &options) {
    const OpNode &group = *nodeAs<OpNode>(&node);

    if (group.symbol) {
        // 符号算子：直接 <mo>。
        mml::MathNode result(mml::MathNodeType::Mo,
                             {mml::makeText(group.name, group.mode, nullptr)});
        if (hasNoSuccessor(group.name)) {
            result.setAttribute(u"largeop", u"false");
        }
        return mml::MathmlChild{std::move(result)};
    }

    if (group.body.has_value()) {
        // 带子节点的算子：合并整个子表达式。
        std::expected<mml::DocumentFragment, ParseError> built =
            mml::buildExpression(*group.body, options);
        if (!built.has_value()) return std::unexpected(built.error());
        return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mo, std::move(built->children))};
    }

    // 文本算子：名字去掉前导反斜杠后放 <mi>，尾接 <mo>&ApplyFunction;</mo>
    //（收尾件与 operatorname.ts 共用）。
    mml::MathNode identifier(mml::MathNodeType::Mi,
                             {mml::MathmlChild{mml::TextNode{group.name.substr(1)}}});
    return functiondetail::makeOperatorApplication(std::move(identifier), group.parentIsSupSub);
}

// 四组注册共用 spec.type = op；builders 的 mathmlBuilder 与第一组相同（上游
// 按 type 登记 builder，后续只带 handler 的 defineFunction 不触碰它）。
MathmlBuilder opBuilder() { return MathmlBuilder{opMathmlBuilder}; }

}  // namespace

void registerOp(Registry &registry) {
    // 有 limits 的符号大算子。
    FunctionSpec bigOpsSpec;
    bigOpsSpec.type = NodeKind::Op;
    bigOpsSpec.numArgs = 0;
    bigOpsSpec.handler = [](FunctionContext &context, NodeList &args,
                            std::vector<NodePtr> &optArgs) -> std::expected<NodePtr, ParseError> {
        static_cast<void>(args);
        static_cast<void>(optArgs);
        Text fName = context.funcName;
        if (fName.size() == 1) {
            fName = singleCharBigOpsName(fName.front());
        }
        auto node = std::make_unique<OpNode>();
        node->kind = OpNode::kKind;
        node->mode = context.parser->mode;
        node->limits = true;
        node->parentIsSupSub = false;
        node->symbol = true;
        node->name = std::move(fName);
        return node;
    };
    registry.defineFunction(
        std::move(bigOpsSpec), FunctionBuilders{opBuilder()},
        {Text(u"\\coprod"),   Text(u"\\bigvee"),    Text(u"\\bigwedge"), Text(u"\\biguplus"),
         Text(u"\\bigcap"),   Text(u"\\bigcup"),    Text(u"\\intop"),    Text(u"\\prod"),
         Text(u"\\sum"),      Text(u"\\bigotimes"), Text(u"\\bigoplus"), Text(u"\\bigodot"),
         Text(u"\\bigsqcup"), Text(u"\\smallint"),  Text(u"\u220F"),     Text(u"\u2210"),
         Text(u"\u2211"),     Text(u"\u22c0"),      Text(u"\u22c1"),     Text(u"\u22c2"),
         Text(u"\u22c3"),     Text(u"\u2a00"),      Text(u"\u2a01"),     Text(u"\u2a02"),
         Text(u"\u2a04"),     Text(u"\u2a06")});

    // \mathop：primitive，body 取 ordargument。
    FunctionSpec mathopSpec;
    mathopSpec.type = NodeKind::Op;
    mathopSpec.numArgs = 1;
    mathopSpec.primitive = true;
    mathopSpec.handler = [](FunctionContext &context, NodeList &args,
                            std::vector<NodePtr> &optArgs) -> std::expected<NodePtr, ParseError> {
        static_cast<void>(optArgs);
        NodePtr body = std::move(args.front());
        auto node = std::make_unique<OpNode>();
        node->kind = OpNode::kKind;
        node->mode = context.parser->mode;
        node->limits = false;
        node->parentIsSupSub = false;
        node->symbol = false;
        node->body = ordargument(std::move(body));
        return node;
    };
    registry.defineFunction(std::move(mathopSpec), FunctionBuilders{opBuilder()},
                            {Text(u"\\mathop")});

    // 无 limits 的文本算子（函数名）。
    FunctionSpec noLimitsNamesSpec;
    noLimitsNamesSpec.type = NodeKind::Op;
    noLimitsNamesSpec.numArgs = 0;
    noLimitsNamesSpec.handler =
        [](FunctionContext &context, NodeList &args,
           std::vector<NodePtr> &optArgs) -> std::expected<NodePtr, ParseError> {
        static_cast<void>(args);
        static_cast<void>(optArgs);
        auto node = std::make_unique<OpNode>();
        node->kind = OpNode::kKind;
        node->mode = context.parser->mode;
        node->limits = false;
        node->parentIsSupSub = false;
        node->symbol = false;
        node->name = context.funcName;
        return node;
    };
    registry.defineFunction(
        std::move(noLimitsNamesSpec), FunctionBuilders{opBuilder()},
        {Text(u"\\arcsin"), Text(u"\\arccos"), Text(u"\\arctan"), Text(u"\\arctg"),
         Text(u"\\arcctg"), Text(u"\\arg"),    Text(u"\\ch"),     Text(u"\\cos"),
         Text(u"\\cosec"),  Text(u"\\cosh"),   Text(u"\\cot"),    Text(u"\\cotg"),
         Text(u"\\coth"),   Text(u"\\csc"),    Text(u"\\ctg"),    Text(u"\\cth"),
         Text(u"\\deg"),    Text(u"\\dim"),    Text(u"\\exp"),    Text(u"\\hom"),
         Text(u"\\ker"),    Text(u"\\lg"),     Text(u"\\ln"),     Text(u"\\log"),
         Text(u"\\sec"),    Text(u"\\sin"),    Text(u"\\sinh"),   Text(u"\\sh"),
         Text(u"\\tan"),    Text(u"\\tanh"),   Text(u"\\tg"),     Text(u"\\th")});

    // 有 limits 的文本算子。
    FunctionSpec limitsNamesSpec;
    limitsNamesSpec.type = NodeKind::Op;
    limitsNamesSpec.numArgs = 0;
    limitsNamesSpec.handler =
        [](FunctionContext &context, NodeList &args,
           std::vector<NodePtr> &optArgs) -> std::expected<NodePtr, ParseError> {
        static_cast<void>(args);
        static_cast<void>(optArgs);
        auto node = std::make_unique<OpNode>();
        node->kind = OpNode::kKind;
        node->mode = context.parser->mode;
        node->limits = true;
        node->parentIsSupSub = false;
        node->symbol = false;
        node->name = context.funcName;
        return node;
    };
    registry.defineFunction(std::move(limitsNamesSpec), FunctionBuilders{opBuilder()},
                            {Text(u"\\det"), Text(u"\\gcd"), Text(u"\\inf"), Text(u"\\lim"),
                             Text(u"\\max"), Text(u"\\min"), Text(u"\\Pr"), Text(u"\\sup")});

    // 无 limits 的符号积分类；allowedInArgument。
    FunctionSpec integralsSpec;
    integralsSpec.type = NodeKind::Op;
    integralsSpec.numArgs = 0;
    integralsSpec.allowedInArgument = true;
    integralsSpec.handler =
        [](FunctionContext &context, NodeList &args,
           std::vector<NodePtr> &optArgs) -> std::expected<NodePtr, ParseError> {
        static_cast<void>(args);
        static_cast<void>(optArgs);
        Text fName = context.funcName;
        if (fName.size() == 1) {
            fName = singleCharIntegralsName(fName.front());
        }
        auto node = std::make_unique<OpNode>();
        node->kind = OpNode::kKind;
        node->mode = context.parser->mode;
        node->limits = false;
        node->parentIsSupSub = false;
        node->symbol = true;
        node->name = std::move(fName);
        return node;
    };
    registry.defineFunction(std::move(integralsSpec), FunctionBuilders{opBuilder()},
                            {Text(u"\\int"), Text(u"\\iint"), Text(u"\\iiint"), Text(u"\\oint"),
                             Text(u"\\oiint"), Text(u"\\oiiint"), Text(u"\u222b"), Text(u"\u222c"),
                             Text(u"\u222d"), Text(u"\u222e"), Text(u"\u222f"), Text(u"\u2230")});
}

}  // namespace quicktex
