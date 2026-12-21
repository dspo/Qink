#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/includegraphics.ts（MIT，见 LICENSE）：\includegraphics
// 的 handler（sizeData 尺寸文法）与 mathmlBuilder。htmlBuilder（Img DOM）不
// 移植。
//
// Settings.trust 固定 false（README「移植约定」）：上游 Settings.isTrusted
// 恒返回 false，isTrusted 检查之前的属性解析与报错路径照常生效，检查之后
// 一律走 formatUnsupportedCmd 的 errorColor 文本分支；其余分支仍逐行移植，
// 保持与上游同构。
//
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

#include <charconv>
#include <cstddef>
#include <expected>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// sizeData 的第一式 /^[-+]? *(\d+(\.\d*)?|\.\d+)$/：全串匹配（锚定 ^ $）。
// （isAsciiDigit / isAsciiLower 走 Text.h 共享；parseDecimal 同。）
bool matchesPlainNumber(const TextView text) {
    const std::size_t n = text.size();
    std::size_t index = 0;
    if (index < n && (text[index] == u'+' || text[index] == u'-')) ++index;
    while (index < n && text[index] == u' ') ++index;
    // 备选一 \d+(\.\d*)?：整数位必有一数字；小数部分先贪心、后取空（回溯序）。
    if (index < n && isAsciiDigit(text[index])) {
        std::size_t cursor = index;
        while (cursor < n && isAsciiDigit(text[cursor])) ++cursor;
        if (cursor < n && text[cursor] == u'.') {
            std::size_t frac = cursor + 1;
            while (frac < n && isAsciiDigit(text[frac])) ++frac;
            if (frac == n) return true;
        }
        return cursor == n;
    }
    // 备选二 \.\d+：小数点后至少一位数字。
    if (index < n && text[index] == u'.') {
        std::size_t cursor = index + 1;
        if (cursor < n && isAsciiDigit(text[cursor])) {
            while (cursor < n && isAsciiDigit(text[cursor])) ++cursor;
            return cursor == n;
        }
    }
    return false;
}

// 上游 `+str`（第一式命中）：JS Number 只允许符号紧邻数字，"- 4" 一类
// 符号后带空白得 NaN。数值部分已被第一式文法约束为十进制字面量。
double plainNumberValue(const TextView text) {
    constexpr double kJsNaN = std::numeric_limits<double>::quiet_NaN();
    std::size_t index = 0;
    bool negative = false;
    if (index < text.size() && (text[index] == u'+' || text[index] == u'-')) {
        negative = text[index] == u'-';
        ++index;
        if (index < text.size() && text[index] == u' ') return kJsNaN;
    }
    const double value = parseDecimal(text.substr(index));
    return negative ? -value : value;
}

// 上游第二式 /([-+]?) *(\d+(?:\.\d*)?|\.\d+) *([a-z]{2})/ 的左端匹配：逐起点
// 扫描；捕获组 1 是符号（可有可无），组 2 是数值，组 3 恰为两个小写字母。
struct SizeMatch {
    bool found = false;
    bool negative = false;  // match[1] == "-"
    TextView magnitude;     // match[2]
    Text unit;              // match[3]
};

// 数值段结束于 `end` 时，其后 ' *' + 两个 [a-z] 是否成立；成立则补全 unit。
bool matchUnitSuffix(const TextView text, const std::size_t end, SizeMatch *match) {
    const std::size_t n = text.size();
    std::size_t cursor = end;
    while (cursor < n && text[cursor] == u' ') ++cursor;
    if (cursor + 2 > n) return false;
    if (!isAsciiLower(text[cursor]) || !isAsciiLower(text[cursor + 1])) return false;
    match->unit = Text(text.substr(cursor, 2));
    return true;
}

std::optional<SizeMatch> execSizePattern(const TextView text) {
    const std::size_t n = text.size();
    for (std::size_t start = 0; start <= n; ++start) {
        std::size_t index = start;
        SizeMatch match;
        if (index < n && (text[index] == u'+' || text[index] == u'-')) {
            match.negative = text[index] == u'-';
            ++index;
        }
        while (index < n && text[index] == u' ') ++index;
        // 备选一 \d+(?:\.\d*)?：小数部分先贪心、后取空。
        if (index < n && isAsciiDigit(text[index])) {
            std::size_t cursor = index;
            while (cursor < n && isAsciiDigit(text[cursor])) ++cursor;
            if (cursor < n && text[cursor] == u'.') {
                std::size_t frac = cursor + 1;
                while (frac < n && isAsciiDigit(text[frac])) ++frac;
                if (matchUnitSuffix(text, frac, &match)) {
                    match.found = true;
                    match.magnitude = text.substr(index, frac - index);
                    return match;
                }
            }
            if (matchUnitSuffix(text, cursor, &match)) {
                match.found = true;
                match.magnitude = text.substr(index, cursor - index);
                return match;
            }
            continue;  // 备选一首字符为数字，备选二 \.\d+ 不可能
        }
        // 备选二 \.\d+：小数点后至少一位数字。
        if (index < n && text[index] == u'.') {
            std::size_t cursor = index + 1;
            if (cursor < n && isAsciiDigit(text[cursor])) {
                while (cursor < n && isAsciiDigit(text[cursor])) ++cursor;
                if (matchUnitSuffix(text, cursor, &match)) {
                    match.found = true;
                    match.magnitude = text.substr(index, cursor - index);
                    return match;
                }
            }
        }
        // 本起点失败：左移一位重试（正则 exec 的语义）。
    }
    return std::nullopt;
}

// 上游 `+(match[1] + match[2])`：符号紧邻数值拼接（中间的 ' *' 空白被丢掉），
// 恒为合法十进制字面量。
double signedMagnitudeNumber(const bool negative, const TextView magnitude) {
    const double value = parseDecimal(magnitude);
    return negative ? -value : value;
}

// 上游 sizeData(str)：无单位数字默认 bp（graphics 包约定）；否则按
// 「符号? 数值 两位小写单位」文法解析并校验单位合法性。
std::expected<Measurement, ParseError> sizeData(const TextView str) {
    if (matchesPlainNumber(str)) {
        return Measurement{plainNumberValue(str), Text(u"bp")};
    }
    const std::optional<SizeMatch> match = execSizePattern(str);
    if (!match.has_value()) {
        Text message = u"Invalid size: '";
        message += str;
        message += u"' in \\includegraphics";
        return std::unexpected(makeError(message));
    }
    Measurement data{signedMagnitudeNumber(match->negative, match->magnitude), match->unit};
    if (!validUnit(data)) {
        Text message = u"Invalid unit: '";
        message += data.unit;
        message += u"' in \\includegraphics.";
        return std::unexpected(makeError(message));
    }
    return data;
}

// 上游 JS split(sep)（字符串分隔符，无 limit）。
std::vector<Text> jsSplit(const TextView text, const char16_t separator) {
    std::vector<Text> parts;
    std::size_t pos = 0;
    while (true) {
        const std::size_t hit = text.find(separator, pos);
        if (hit == TextView::npos) break;
        parts.emplace_back(text.substr(pos, hit - pos));
        pos = hit + 1;
    }
    parts.emplace_back(text.substr(pos));
    return parts;
}

// 上游 alt.replace(/^.*[\\/]/, '')：'.' 不跨行终止符；从串首删到行内最后的
// '/' 或 '\\'（含）。
Text stripPathPrefix(const TextView src) {
    const std::size_t n = src.size();
    std::size_t lineEnd = n;
    for (std::size_t i = 0; i < n; ++i) {
        if (isLineTerminator(src[i])) {
            lineEnd = i;
            break;
        }
    }
    std::size_t cut = 0;  // 行内最后的 [\\/] 之后
    for (std::size_t i = 0; i < lineEnd; ++i) {
        if (src[i] == u'/' || src[i] == u'\\') cut = i + 1;
    }
    return Text(src.substr(cut));
}

// ---- handler ----

std::expected<NodePtr, ParseError> includegraphicsHandler(FunctionContext &context, NodeList &args,
                                                          std::vector<NodePtr> &optArgs) {
    Measurement width{0.0, u"em"};
    Measurement height{0.9, u"em"};  // 近似字符尺寸
    Measurement totalheight{0.0, u"em"};
    Text alt;

    if (optArgs[0] != nullptr) {
        // Parser 不解析键值对：拿到的是整段 raw 字符串。
        const RawNode *raw = nodeAs<RawNode>(optArgs[0].get());
        const std::vector<Text> attributes = jsSplit(raw->string, u',');
        for (const Text &attribute : attributes) {
            const std::vector<Text> keyVal = jsSplit(attribute, u'=');
            if (keyVal.size() != 2) continue;
            const Text str = jsTrim(keyVal[1]);
            const Text key = jsTrim(keyVal[0]);
            if (key == u"alt") {
                alt = str;
            } else if (key == u"width") {
                std::expected<Measurement, ParseError> data = sizeData(str);
                if (!data.has_value()) return std::unexpected(data.error());
                width = *data;
            } else if (key == u"height") {
                std::expected<Measurement, ParseError> data = sizeData(str);
                if (!data.has_value()) return std::unexpected(data.error());
                height = *data;
            } else if (key == u"totalheight") {
                std::expected<Measurement, ParseError> data = sizeData(str);
                if (!data.has_value()) return std::unexpected(data.error());
                totalheight = *data;
            } else {
                // 上游报错文案用未 trim 的 keyVal[0]。
                Text message = u"Invalid key: '";
                message += keyVal[0];
                message += u"' in \\includegraphics.";
                return std::unexpected(makeError(message));
            }
        }
    }

    const UrlNode *urlNode = nodeAs<UrlNode>(args[0].get());
    const Text src = urlNode->url;

    if (alt.empty()) {
        // 未给 alt 时用文件名：剥掉路径后取最后一个 '.' 之前（无 '.' 则为空）。
        alt = stripPathPrefix(src);
        const std::size_t dot = alt.rfind(u'.');
        alt = dot == Text::npos ? Text() : alt.substr(0, dot);
    }

    if (!settingsIsTrusted()) {
        return context.parser->formatUnsupportedCmd(u"\\includegraphics");
    }

    auto group = std::make_unique<IncludegraphicsNode>();
    group->kind = IncludegraphicsNode::kKind;
    group->mode = context.parser->mode;
    group->alt = std::move(alt);
    group->width = width;
    group->height = height;
    group->totalheight = totalheight;
    group->src = src;
    return group;
}

// ---- mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> includegraphicsMathmlBuilder(
    const Node &node, const TexOptions &options) {
    const IncludegraphicsNode &group = *nodeAs<IncludegraphicsNode>(&node);
    mml::MathNode result(mml::MathNodeType::Mglyph);
    result.setAttribute(u"alt", group.alt);

    std::expected<double, ParseError> height = calculateSize(group.height, options);
    if (!height.has_value()) return std::unexpected(height.error());
    double depth = 0;
    if (group.totalheight.number > 0) {
        std::expected<double, ParseError> total = calculateSize(group.totalheight, options);
        if (!total.has_value()) return std::unexpected(total.error());
        depth = *total - *height;
        result.setAttribute(u"valign", makeEm(-depth));
    }
    result.setAttribute(u"height", makeEm(*height + depth));

    if (group.width.number > 0) {
        std::expected<double, ParseError> width = calculateSize(group.width, options);
        if (!width.has_value()) return std::unexpected(width.error());
        result.setAttribute(u"width", makeEm(*width));
    }
    result.setAttribute(u"src", group.src);
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerIncludegraphics(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Includegraphics;
    spec.numArgs = 1;
    spec.numOptionalArgs = 1;
    spec.argTypes = std::vector<ArgType>{ArgType::Raw, ArgType::Url};
    spec.allowedInText = false;
    spec.handler = includegraphicsHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{includegraphicsMathmlBuilder},
                            {Text(u"\\includegraphics")});
}

}  // namespace quicktex
