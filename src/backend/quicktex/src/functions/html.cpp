#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/html.ts（MIT，见 LICENSE）：\htmlClass / \htmlId /
// \htmlStyle / \htmlData。htmlBuilder 不移植（HTML 路径不在范围）。
//
// 本库 trust 固定 false（Settings 无 trust 函数），且 trustContext 无 url
// 字段，上游 Settings.isTrusted 恒返回 false —— 四个命令的 handler 一律走
// 上游的 formatUnsupportedCmd 分支（errorColor 文本节点，非抛错）。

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
#include "quicktex/src/mathml/BuildMathML.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 attributes: Record<string, string> 的写入语义：键已存在时原位覆盖值、
// 保持首次插入位置（有序属性表）。
void setRecordEntry(std::vector<std::pair<Text, Text>> &attributes, Text name, Text value) {
    for (auto &entry : attributes) {
        if (entry.first == name) {
            entry.second = std::move(value);
            return;
        }
    }
    attributes.emplace_back(std::move(name), std::move(value));
}

// 上游 \htmlData 的切分：'{,}' 转义字面逗号（用花括号而非反斜杠，因为 '\,'
// 是会在 raw 参数读取前就展开掉的宏）。
std::vector<Text> splitHtmlData(const TextView value) {
    constexpr std::u16string_view kEscapedComma = u"{,}";
    std::vector<Text> data;
    Text current;
    std::size_t i = 0;
    while (i < value.size()) {
        if (value.substr(i).starts_with(kEscapedComma)) {
            current += u",";
            i += kEscapedComma.size();
        } else if (value[i] == u',') {
            data.push_back(std::move(current));
            current = Text();
            i++;
        } else {
            current += value[i];
            i++;
        }
    }
    data.push_back(std::move(current));
    return data;
}

std::expected<NodePtr, ParseError> htmlHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &) {
    const TextView funcName = context.funcName;
    // 上游 assertNodeType(args[0], "raw")：argTypes 为 ["raw", "original"]，
    // 类型语义上保证，直接解引用。
    const RawNode &raw = *nodeAs<RawNode>(args[0].get());
    const TextView value = raw.string;

    // 上游 parser.settings.strict 分支：本库 strict 固定 "ignore"，
    // handleStrict(report:true) 为 no-op，按 README 约定不移植。

    std::vector<std::pair<Text, Text>> attributes;
    if (funcName == u"\\htmlClass") {
        setRecordEntry(attributes, u"class", Text(value));
    } else if (funcName == u"\\htmlId") {
        setRecordEntry(attributes, u"id", Text(value));
    } else if (funcName == u"\\htmlStyle") {
        setRecordEntry(attributes, u"style", Text(value));
    } else if (funcName == u"\\htmlData") {
        for (const Text &item : splitHtmlData(value)) {
            const std::size_t firstEquals = item.find(u'=');
            if (firstEquals == TextView::npos) {
                Text message = u"\\htmlData key/value '";
                message += item;
                message += u"' missing equals sign";
                return std::unexpected(makeError(message));
            }
            const Text entryKey = jsTrim(item.substr(0, firstEquals));
            Text entryValue = item.substr(firstEquals + 1);
            Text attributeName = u"data-";
            attributeName += entryKey;
            setRecordEntry(attributes, std::move(attributeName), std::move(entryValue));
        }
    } else {
        // 上游 throw new Error("Unrecognized html command")：不可达（本文件
        // 只登记这四个名字）。
        std::unreachable();
    }

    // 上游 !parser.settings.isTrusted(trustContext)：trust 固定 false，恒走
    // formatUnsupportedCmd。
    if (!context.parser->settings.trust) {
        return context.parser->formatUnsupportedCmd(funcName);
    }

    auto node = std::make_unique<HtmlNode>();
    node->kind = HtmlNode::kKind;
    node->mode = context.parser->mode;
    node->attributes = std::move(attributes);
    node->body = ordargument(std::move(args[1]));
    return node;
}

std::expected<mml::MathmlChild, ParseError> htmlMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const HtmlNode &group = *nodeAs<HtmlNode>(&node);
    return mml::buildExpressionRow(group.body, options);
}

}  // namespace

void registerHtml(Registry &registry) {
    // 上游 type: "html"、names: ["\htmlClass", "\htmlId", "\htmlStyle",
    // "\htmlData"]、numArgs: 2、argTypes: ["raw", "original"]、
    // allowedInText: true。
    FunctionSpec spec;
    spec.type = NodeKind::Html;
    spec.numArgs = 2;
    spec.argTypes = std::vector<ArgType>{ArgType::Raw, ArgType::Original};
    spec.allowedInText = true;
    spec.handler = htmlHandler;
    registry.defineFunction(
        std::move(spec), FunctionBuilders{htmlMathmlBuilder},
        {Text(u"\\htmlClass"), Text(u"\\htmlId"), Text(u"\\htmlStyle"), Text(u"\\htmlData")});
}

}  // namespace quicktex
