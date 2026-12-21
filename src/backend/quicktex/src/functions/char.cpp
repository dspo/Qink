#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/char.ts（MIT，见 LICENSE）：\@char——内部函数，把
// {123} 形式的十进制参数换成对应码点的符号；*宏* \char（macros.ts，已收编
// 进 CodeMacros.cpp）展开成对它的调用。上游无 builders（textord 的
// mathmlBuilder 由其后的 symbolsOrd.ts 登记）。
//
// assertNodeType / assertCharacterGroup（parseNode.ts）与 parseInt（JS 语义）
// 就地改写。

#include <cmath>
#include <cstdint>
#include <expected>
#include <limits>
#include <memory>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"

namespace quicktex {

namespace {

// ECMAScript parseInt(string)（radix 10）的前缀解析：两端按 WhiteSpace /
// LineTerminator 修剪（Text.h 的 isJsWhitespace），可选正负号，取最长的
// 十进制数字前缀；无数字得 NaN。
double jsParseInt10(const TextView input) {
    std::size_t start = 0;
    std::size_t end = input.size();
    while (start < end && isJsWhitespace(input[start])) ++start;
    while (end > start && isJsWhitespace(input[end - 1])) --end;

    bool negative = false;
    if (start < end && (input[start] == u'+' || input[start] == u'-')) {
        negative = input[start] == u'-';
        ++start;
    }

    double value = 0;
    bool anyDigit = false;
    for (std::size_t i = start; i < end; ++i) {
        const char16_t unit = input[i];
        if (unit < u'0' || unit > u'9') break;
        anyDigit = true;
        value = value * 10 + static_cast<double>(unit - u'0');
    }
    if (!anyDigit) return std::numeric_limits<double>::quiet_NaN();
    return negative ? -value : value;
}

// numArgs 1、allowedInText、handler（type "textord"、无 builders）。
std::expected<NodePtr, ParseError> charHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &) {
    // 上游 assertNodeType(args[0], "ordgroup")：无 argTypes 的参数恒为
    // ordgroup（Parser.parseArgumentGroup），不可达分支按同义返回错误。
    const OrdgroupNode *arg = nodeAs<OrdgroupNode>(args[0].get());
    if (arg == nullptr) {
        return std::unexpected(makeError(u"Expected node of type ordgroup"));
    }

    // 上游 assertCharacterGroup(arg, "\\@char has non-numeric argument")：
    // 逐节点取 textord 文本，其余形状按 group 定位报 ParseError（共享移植在
    // src/Nodes.*）。
    auto characters = assertCharacterGroup(*arg, u"\\@char has non-numeric argument", false);
    if (!characters.has_value()) return std::unexpected(characters.error());
    const Text number = std::move(*characters);

    const double code = jsParseInt10(number);
    if (std::isnan(code)) {
        // 上游 throw new ParseError(`\\@char has non-numeric argument ${number}`)。
        Text message = u"\\@char has non-numeric argument ";
        message += number;
        return std::unexpected(makeError(message));
    }
    if (code < 0 || code > 0x10FFFF) {
        // 上游 throw new ParseError(`\\@char with invalid code point ${number}`)。
        Text message = u"\\@char with invalid code point ";
        message += number;
        return std::unexpected(makeError(message));
    }
    Text text;
    if (code <= 0xFFFF) {
        // String.fromCharCode(code)：BMP 码元直接成字（含孤代理项）。
        text.push_back(static_cast<char16_t>(static_cast<std::uint32_t>(code)));
    } else {
        // Astral 码点拆代理对（上游 code - 0x10000 后移位拼装）。
        const std::uint32_t offset = static_cast<std::uint32_t>(code) - 0x10000;
        text.push_back(static_cast<char16_t>((offset >> 10) + 0xD800));
        text.push_back(static_cast<char16_t>((offset & 0x3FF) + 0xDC00));
    }

    auto node = std::make_unique<TextOrdNode>();
    node->kind = TextOrdNode::kKind;
    node->mode = context.parser->mode;
    node->text = std::move(text);
    return node;
}

}  // namespace

void registerChar(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Textord;
    spec.numArgs = 1;
    spec.allowedInText = true;
    spec.handler = charHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{}, {Text(u"\\@char")});
}

}  // namespace quicktex
