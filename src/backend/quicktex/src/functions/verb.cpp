#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/verb.ts（MIT，见 LICENSE）：\verb。verb 解析节点由
// Parser.parseSymbol 直接生成（见 Parser.cpp）；本文件的 handler 只在上游
// 词法失败（两定界符未配对）时到达，按上游抛错；mathmlBuilder 原样登记。
// htmlBuilder 不移植（HTML 路径不在范围）。

#include <expected>
#include <memory>
#include <utility>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 makeVerb：\verb* 把空格换成开框 \u2423，\verb 换成不换行空格 \xA0。
Text makeVerb(const VerbNode &group) {
    const char16_t space = group.star ? 0x2423 : 0x00A0;
    Text result = group.body;
    for (char16_t &unit : result) {
        if (unit == u' ') unit = space;
    }
    return result;
}

// numArgs 0、allowedInText、handler 与 mathmlBuilder。
std::expected<NodePtr, ParseError> verbHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &) {
    static_cast<void>(context);
    static_cast<void>(args);
    // \verb and \verb* are dealt with directly in Parser；走到这里即词法失败
    // （行尾终止而非配对定界符），按上游报错。
    return std::unexpected(makeError(u"\\verb ended by end of line instead of matching delimiter"));
}

std::expected<mml::MathmlChild, ParseError> verbMathmlBuilder(const Node &node,
                                                              const TexOptions & /*options*/) {
    const VerbNode &group = *nodeAs<VerbNode>(&node);
    mml::MathNode result(mml::MathNodeType::Mtext,
                         {mml::MathmlChild{mml::TextNode{makeVerb(group)}}});
    result.setAttribute(u"mathvariant", u"monospace");
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerVerb(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Verb;
    spec.numArgs = 0;
    spec.allowedInText = true;
    spec.handler = verbHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{verbMathmlBuilder},
                            {Text(u"\\verb")});
}

}  // namespace quicktex
