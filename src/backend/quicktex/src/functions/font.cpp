#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/font.ts（MIT，见 LICENSE）：数学字体切换（\mathrm 等
// 及别名 \Bbb / \bold / \frak）、\boldsymbol / \bm（经 mclass binrel spacing）、
// 旧式字体命令 \rm \sf \tt \bf \it \cal。htmlBuilder 不移植（HTML 路径不在
// 范围）。上游文件内的 defineMacro 不在本文件（宏表已收编）。
//
// \boldsymbol 与旧式字体命令的 defineFunction 上游不传 builders（分别沿用
// mclass / font 的 mathmlBuilder）；这里按同一 builder 重复登记，语义与上游
// 的「不覆盖」一致。binrelClass 见 Mclass.h，isCharacterBox 见 Utils.h。

#include <expected>
#include <memory>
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
#include "quicktex/src/functions/Mclass.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 fontAliases：{"\\Bbb": "\\mathbb", "\\bold": "\\mathbf", "\\frak":
// "\\mathfrak"}；其余函数名原样。
Text resolveFontName(const TextView funcName) {
    if (funcName == u"\\Bbb") return Text(u"\\mathbb");
    if (funcName == u"\\bold") return Text(u"\\mathbf");
    if (funcName == u"\\frak") return Text(u"\\mathfrak");
    return Text(funcName);
}

NodePtr makeFontNode(const Mode mode, Text font, NodePtr body) {
    auto node = std::make_unique<FontNode>();
    node->kind = FontNode::kKind;
    node->mode = mode;
    node->font = std::move(font);
    node->body = std::move(body);
    return node;
}

// 字体命令：numArgs 1、allowedInArgument、handler 与 mathmlBuilder。
std::expected<NodePtr, ParseError> fontHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &) {
    // 上游 font: func.slice(1)——去掉开头的反斜杠。
    return makeFontNode(context.parser->mode, resolveFontName(context.funcName).substr(1),
                        normalizeArgument(std::move(args[0])));
}

// \boldsymbol / \bm：numArgs 1，amsbsy.sty 的 \binrel spacing（沿用参数的
// bin/rel/ord 类）。type "mclass"、无 builders。
std::expected<NodePtr, ParseError> boldsymbolHandler(FunctionContext &context, NodeList &args,
                                                     std::vector<NodePtr> &) {
    const MathClass mclass = binrelClass(*args[0]);
    const bool characterBox = isCharacterBox(*args[0]);
    NodeList body;
    body.push_back(makeFontNode(context.parser->mode, Text(u"boldsymbol"), std::move(args[0])));
    auto node = std::make_unique<MclassNode>();
    node->kind = MclassNode::kKind;
    node->mode = context.parser->mode;
    node->mclass = mclass;
    node->body = std::move(body);
    node->isCharacterBox = characterBox;
    return node;
}

// 旧式字体命令：numArgs 0、allowedInText，隐式体收进 ordgroup。type "font"、
// 无 builders（沿用上方登记的 font mathmlBuilder）。
std::expected<NodePtr, ParseError> oldFontHandler(FunctionContext &context, NodeList &args,
                                                  std::vector<NodePtr> &) {
    static_cast<void>(args);
    Parser *parser = context.parser;
    const Mode mode = parser->mode;
    auto body = parser->parseExpression(true, context.breakOnTokenText);
    if (!body.has_value()) return std::unexpected(body.error());

    auto group = std::make_unique<OrdgroupNode>();
    group->kind = OrdgroupNode::kKind;
    group->mode = parser->mode;
    group->body = std::move(*body);

    // 上游 font: `math${funcName.slice(1)}`（\rm → "mathrm"、\cal → "mathcal"）。
    Text font = u"math";
    font += context.funcName.substr(1);
    return makeFontNode(mode, std::move(font), std::move(group));
}

std::expected<mml::MathmlChild, ParseError> fontMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const FontNode &group = *nodeAs<FontNode>(&node);
    return mml::buildGroup(group.body.get(), options.withFont(group.font));
}

}  // namespace

void registerFont(Registry &registry) {
    FunctionSpec fontSpec;
    fontSpec.type = NodeKind::Font;
    fontSpec.numArgs = 1;
    fontSpec.allowedInArgument = true;
    fontSpec.handler = fontHandler;
    registry.defineFunction(std::move(fontSpec), FunctionBuilders{fontMathmlBuilder},
                            {Text(u"\\mathrm"), Text(u"\\mathit"), Text(u"\\mathbf"),
                             Text(u"\\mathnormal"), Text(u"\\mathsfit"),
                             // families
                             Text(u"\\mathbb"), Text(u"\\mathcal"), Text(u"\\mathfrak"),
                             Text(u"\\mathscr"), Text(u"\\mathsf"), Text(u"\\mathtt"),
                             // aliases
                             Text(u"\\Bbb"), Text(u"\\bold"), Text(u"\\frak")});

    FunctionSpec boldsymbolSpec;
    boldsymbolSpec.type = NodeKind::Mclass;
    boldsymbolSpec.numArgs = 1;
    boldsymbolSpec.handler = boldsymbolHandler;
    registry.defineFunction(std::move(boldsymbolSpec), FunctionBuilders{},
                            {Text(u"\\boldsymbol"), Text(u"\\bm")});

    FunctionSpec oldFontSpec;
    oldFontSpec.type = NodeKind::Font;
    oldFontSpec.numArgs = 0;
    oldFontSpec.allowedInText = true;
    oldFontSpec.handler = oldFontHandler;
    registry.defineFunction(std::move(oldFontSpec), FunctionBuilders{fontMathmlBuilder},
                            {Text(u"\\rm"), Text(u"\\sf"), Text(u"\\tt"), Text(u"\\bf"),
                             Text(u"\\it"), Text(u"\\cal")});
}

}  // namespace quicktex
