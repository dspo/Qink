#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/operatorname.ts（MIT，见 LICENSE）：\operatorname@ 与
// \operatornamewithlimits 的 handler 及 operatorname 节点的 mathmlBuilder。
// htmlBuilder 不移植（HTML 路径不在范围）；\operatorname 本身是字符串宏
//（"\@ifstar\operatornamewithlimits\operatorname@"），已在生成宏表内，不在此
// 注册。mathmlBuilder 与 op.ts 共用的收尾件经 Operatorname.h 暴露给 op.cpp。
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h / Nodes.h 占用）。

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

// 上游 child.text.replace(/\u2212/, "-")：非全局正则只替换首个命中。
void replaceFirstOccurrence(Text *text, const char16_t from, const char16_t to) {
    const std::size_t position = text->find(from);
    if (position != Text::npos) (*text)[position] = to;
}

std::expected<mml::MathmlChild, ParseError> operatornameMathmlBuilder(const Node &node,
                                                                      const TexOptions &options) {
    const OperatornameNode &group = *nodeAs<OperatornameNode>(&node);
    // 步骤与 html 版本一致：mathrm 字体下构建 body。
    std::expected<mml::DocumentFragment, ParseError> built =
        mml::buildExpression(group.body, options.withFont(u"mathrm"));
    if (!built.has_value()) return std::unexpected(built.error());
    std::vector<mml::MathmlChild> expression = std::move(built->children);

    // expression 是纯字符串（无分数之类）吗？缺省为 true。
    bool isAllString = true;
    for (mml::MathmlChild &child : expression) {
        if (mml::SpaceNode *space = std::get_if<mml::SpaceNode>(&child.value)) {
            static_cast<void>(space);  // 上游 SpaceNode 分支：什么都不做
        } else if (mml::MathNode *mathNode = std::get_if<mml::MathNode>(&child.value)) {
            switch (mathNode->type) {
                case mml::MathNodeType::Mi:
                case mml::MathNodeType::Mn:
                case mml::MathNodeType::Mspace:
                case mml::MathNodeType::Mtext:
                    break;  // 暂且什么都不做
                case mml::MathNodeType::Mo: {
                    if (mathNode->children.size() == 1) {
                        if (mml::TextNode *text =
                                std::get_if<mml::TextNode>(&mathNode->children.front().value)) {
                            // 按 amsopn 包约定：减号换连字符、\ast 换星号。
                            replaceFirstOccurrence(&text->text, u'\u2212', u'-');
                            replaceFirstOccurrence(&text->text, u'\u2217', u'*');
                        } else {
                            isAllString = false;
                        }
                    } else {
                        isAllString = false;
                    }
                    break;
                }
                default:
                    isAllString = false;
            }
        } else {
            isAllString = false;
        }
    }

    if (isAllString) {
        // 多层嵌套标签合并为单个 TextNode。
        Text word;
        for (const mml::MathmlChild &child : expression) {
            word += mml::toText(child);
        }
        expression.clear();
        expression.push_back(mml::MathmlChild{mml::TextNode{std::move(word)}});
    }

    mml::MathNode identifier(mml::MathNodeType::Mi, std::move(expression));
    identifier.setAttribute(u"mathvariant", u"normal");

    // U+2061 即 &ApplyFunction;（收尾件与 op.ts 共用）。
    return functiondetail::makeOperatorApplication(std::move(identifier), group.parentIsSupSub);
}

}  // namespace

// 上游 defineMacro("\\operatorname",
//   "\\@ifstar\\operatornamewithlimits\\operatorname@")：字符串宏已在生成表
//（tables/macros_table.cpp）内，不在本文件注册。

void registerOperatorname(Registry &registry) {
    // \operatorname
    // amsopn.dtx: \mathop{#1\kern\z@\operator@font#3}\newmcodes@
    FunctionSpec spec;
    spec.type = NodeKind::Operatorname;
    spec.numArgs = 1;
    spec.handler = [](FunctionContext &context, NodeList &args,
                      std::vector<NodePtr> &optArgs) -> std::expected<NodePtr, ParseError> {
        static_cast<void>(optArgs);
        NodePtr body = std::move(args.front());
        auto node = std::make_unique<OperatornameNode>();
        node->kind = OperatornameNode::kKind;
        node->mode = context.parser->mode;
        node->body = ordargument(std::move(body));
        node->alwaysHandleSupSub = context.funcName == u"\\operatornamewithlimits";
        node->limits = false;
        node->parentIsSupSub = false;
        return node;
    };
    registry.defineFunction(std::move(spec),
                            FunctionBuilders{MathmlBuilder{operatornameMathmlBuilder}},
                            {Text(u"\\operatorname@"), Text(u"\\operatornamewithlimits")});
}

std::expected<mathml::MathmlChild, ParseError> functiondetail::makeOperatorApplication(
    mathml::MathNode identifier, const bool parentIsSupSub) {
    mml::MathNode applyFunction(mml::MathNodeType::Mo,
                                {mml::makeText(Text(u"\u2061"), Mode::Textual, nullptr)});
    if (parentIsSupSub) {
        return mml::MathmlChild{mml::MathNode(
            mml::MathNodeType::Mrow,
            {mml::MathmlChild{std::move(identifier)}, mml::MathmlChild{std::move(applyFunction)}})};
    }
    return mml::MathmlChild{mml::DocumentFragment{
        {mml::MathmlChild{std::move(identifier)}, mml::MathmlChild{std::move(applyFunction)}}}};
}

}  // namespace quicktex
