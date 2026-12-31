#include "quicktex/src/Parser.h"

// 移植自上游 Parser.ts 与 parseTree.ts（strict.ts 固定 ignore，告警分支
// 不移植）。上游正则逐处改写为显式码元扫描；每处注明对应正则。

#include <algorithm>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/Lexer.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Symbols.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Unicode.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/functions/Registers.h"
#include "quicktex/tables/Tables.h"

namespace quicktex {

namespace {

// 嵌套超限的 rawMessage（上游无对应文本：JS 靠 RangeError 兜底）。
constexpr TextView kNestingDepthMessage = u"Too many nesting levels";

// 嵌套深度 RAII 计数：进入受护递归帧 +1，任何退出路径 -1。
struct DepthGuard {
    int *depth;
    explicit DepthGuard(int *guardDepth) : depth(guardDepth) { ++*depth; }
    ~DepthGuard() { --*depth; }
    DepthGuard(const DepthGuard &) = delete;
    DepthGuard &operator=(const DepthGuard &) = delete;
};

// 传播失败：把 expected 的错误原样转成 unexpected（经 sret 转发，避免 -O0
// 下每个调用点的临时对象堆叠进递归帧、放大嵌套栈开销）。
template <typename T>
std::unexpected<ParseError> propagate(const std::expected<T, ParseError> &result) {
    return std::unexpected(result.error());
}

// 上游正则字符类 [a-f0-9]（/i）。
bool isAsciiHex(const char16_t unit) {
    return (unit >= u'0' && unit <= u'9') || (unit >= u'a' && unit <= u'f') ||
           (unit >= u'A' && unit <= u'F');
}

// ---- parseColorGroup ----

// 上游 /^(#[a-f0-9]{3,4}|#[a-f0-9]{6}|#[a-f0-9]{8}|[a-f0-9]{6}|[a-z]+)$/i
// 的显式扫描：匹配返回全文（锚定 ^…$），否则 nullopt。候选串按上游替代序
// 判定：'#' 开头须后接 3/4/6/8 个十六进制位；否则 6 位十六进制优先，再退
// 纯字母（命名色）。
std::optional<Text> matchColorRegex(const TextView text) {
    const std::size_t n = text.size();
    if (n == 0) return std::nullopt;
    if (text[0] == u'#') {
        std::size_t hexCount = 0;
        while (hexCount + 1 < n && isAsciiHex(text[hexCount + 1])) ++hexCount;
        if (hexCount + 1 != n) return std::nullopt;  // 须恰在结尾
        if (hexCount == 3 || hexCount == 4 || hexCount == 6 || hexCount == 8) return Text(text);
        return std::nullopt;
    }
    bool allHex = true;
    bool allAlpha = true;
    for (const char16_t unit : text) {
        allHex = allHex && isAsciiHex(unit);
        allAlpha = allAlpha && isAsciiLetter(unit);
    }
    if (n == 6 && allHex) return Text(text);
    if (allAlpha) return Text(text);
    return std::nullopt;
}

// 上游 /^[0-9a-f]{6}$/i：6 位十六进制 HTML 色补 "#"（xcolor HTML 颜色模型；
// 预定义色名全部不匹配该式）。
bool isSixHexDigits(const TextView text) {
    if (text.size() != 6) return false;
    return std::all_of(text.begin(), text.end(),
                       [](const char16_t unit) { return isAsciiHex(unit); });
}

// ---- parseSizeGroup ----

// 上游 parseRegexGroup 的 /^[-+]? *(?:$|\d+|\d+\.\d*|\.\d*) *[a-z]{0,2} *$/：
// 作用于「累积文本 + 下一 token」。数字部取最大吞入即等价（留下数字或点
// 必然破坏尾部的空格/字母形态，正则回溯不会产生新匹配）。
bool matchesSizeRegex(const TextView text) {
    std::size_t i = 0;
    const std::size_t n = text.size();
    if (i < n && (text[i] == u'-' || text[i] == u'+')) ++i;
    while (i < n && text[i] == u' ') ++i;
    if (i >= n) return true;  // 交替式的 $ 分支
    if (isAsciiDigit(text[i])) {
        while (i < n && isAsciiDigit(text[i])) ++i;
        if (i < n && text[i] == u'.') {
            ++i;
            while (i < n && isAsciiDigit(text[i])) ++i;
        }
    } else if (text[i] == u'.') {
        ++i;
        while (i < n && isAsciiDigit(text[i])) ++i;
    } else {
        return false;
    }
    while (i < n && text[i] == u' ') ++i;
    int letters = 0;
    while (i < n && letters < 2 && isAsciiLower(text[i])) {
        ++i;
        ++letters;
    }
    while (i < n && text[i] == u' ') ++i;
    return i == n;
}

// 上游第二式 /([-+]?) *(\d+(?:\.\d*)?|\.\d+) *([a-z]{2})/（未锚定搜索）：
// 提取符号 + 数值 + 恰两字母单位。
struct SizeMatch {
    bool found = false;
    bool negative = false;
    TextView magnitude;  // 指向入参文本的视图（无符号）
    Text unit;
};

SizeMatch matchSizeRegex(const TextView text) {
    const std::size_t n = text.size();
    for (std::size_t start = 0; start < n; ++start) {
        std::size_t i = start;
        if (text[i] == u'-' || text[i] == u'+') ++i;
        while (i < n && text[i] == u' ') ++i;
        std::size_t magnitudeStart = i;
        std::size_t magnitudeEnd = i;
        if (i < n && isAsciiDigit(text[i])) {
            while (i < n && isAsciiDigit(text[i])) ++i;
            if (i < n && text[i] == u'.') {
                ++i;
                while (i < n && isAsciiDigit(text[i])) ++i;
            }
            magnitudeEnd = i;
        } else if (i < n && text[i] == u'.') {
            ++i;
            if (i >= n || !isAsciiDigit(text[i])) continue;  // \.\d+ 至少一位
            while (i < n && isAsciiDigit(text[i])) ++i;
            magnitudeEnd = i;
        } else {
            continue;
        }
        while (i < n && text[i] == u' ') ++i;
        if (i + 2 > n) continue;
        if (!isAsciiLower(text[i]) || !isAsciiLower(text[i + 1])) continue;
        SizeMatch match;
        match.found = true;
        match.negative = start < n && text[start] == u'-';
        match.magnitude = text.substr(magnitudeStart, magnitudeEnd - magnitudeStart);
        match.unit = Text(text.substr(i, 2));
        return match;
    }
    return SizeMatch{};
}

// ---- parseUrlGroup ----

// 上游 res.text.replace(/\\([#$%&~_^{}])/g, '$1')。
Text unescapeUrl(const TextView text) {
    constexpr TextView kEscapable = u"#$%&~_^{}";
    Text result;
    result.reserve(text.size());
    for (std::size_t i = 0; i < text.size(); ++i) {
        if (text[i] == u'\\' && i + 1 < text.size() && kEscapable.contains(text[i + 1])) {
            result.push_back(text[i + 1]);
            ++i;
        } else {
            result.push_back(text[i]);
        }
    }
    return result;
}

// ---- parseSymbol ----

// tables::unicodeSymbols()（按 ch 升序）的二分查找。
const tables::UnicodeSymbolEntry *findUnicodeSymbol(const char32_t ch) {
    const std::span<const tables::UnicodeSymbolEntry> entries = tables::unicodeSymbols();
    std::size_t low = 0;
    std::size_t high = entries.size();
    while (low < high) {
        const std::size_t mid = low + (high - low) / 2;
        if (entries[mid].ch < ch) {
            low = mid + 1;
        } else if (entries[mid].ch > ch) {
            high = mid;
        } else {
            return &entries[mid];
        }
    }
    return nullptr;
}

// tables::unicodeAccents()（顺序同上游键序，非有序）的线性查找。
const tables::UnicodeAccent *findUnicodeAccent(const char16_t mark) {
    for (const tables::UnicodeAccent &accent : tables::unicodeAccents()) {
        if (accent.mark == static_cast<char32_t>(mark)) return &accent;
    }
    return nullptr;
}

// 上游 atoms.ts 的 Atom 族名 → AtomFamily。
std::optional<AtomFamily> atomFamilyFromGroup(const TextView group) {
    if (group == u"bin") return AtomFamily::Bin;
    if (group == u"close") return AtomFamily::Close;
    if (group == u"inner") return AtomFamily::Inner;
    if (group == u"open") return AtomFamily::Open;
    if (group == u"punct") return AtomFamily::Punct;
    if (group == u"rel") return AtomFamily::Rel;
    return std::nullopt;
}

// 上游 parseSymbol 的 SymbolParseNode 构造：按符号组名建对应节点
// （accent-token / mathord / op-token / spacing / textord）。
NodePtr symbolNodeFromGroup(const TextView group, const Mode mode, const Text &text,
                            std::optional<SourceLocation> loc) {
    if (group == u"mathord") {
        auto node = std::make_unique<MathOrdNode>();
        node->kind = MathOrdNode::kKind;
        node->mode = mode;
        node->loc = std::move(loc);
        node->text = text;
        return node;
    }
    if (group == u"textord") {
        auto node = std::make_unique<TextOrdNode>();
        node->kind = TextOrdNode::kKind;
        node->mode = mode;
        node->loc = std::move(loc);
        node->text = text;
        return node;
    }
    if (group == u"spacing") {
        auto node = std::make_unique<SpacingNode>();
        node->kind = SpacingNode::kKind;
        node->mode = mode;
        node->loc = std::move(loc);
        node->text = text;
        return node;
    }
    if (group == u"accent-token") {
        auto node = std::make_unique<AccentTokenNode>();
        node->kind = AccentTokenNode::kKind;
        node->mode = mode;
        node->loc = std::move(loc);
        node->text = text;
        return node;
    }
    if (group == u"op-token") {
        auto node = std::make_unique<OperatorTokenNode>();
        node->kind = OperatorTokenNode::kKind;
        node->mode = mode;
        node->loc = std::move(loc);
        node->text = text;
        return node;
    }
    return nullptr;  // 生成表不含其他组名（check-tables 把关）
}

// 逐字段构造 textord（parseSymbol / formatUnsupportedCmd / 连字合并共用）。
NodePtr makeTextOrd(const Mode mode, Text text, std::optional<SourceLocation> loc = std::nullopt) {
    auto node = std::make_unique<TextOrdNode>();
    node->kind = TextOrdNode::kKind;
    node->mode = mode;
    node->loc = std::move(loc);
    node->text = std::move(text);
    return node;
}

// 带上下文的 makeError：token 有 loc 才带位置。
ParseError errorWithToken(const TextView rawMessage, const std::optional<Token> &token) {
    return token.has_value() ? makeError(rawMessage, *token) : makeError(rawMessage);
}

// ---- parseAtom 分支用的固定错误（独立成帧：-O0 下调用点临时对象会占栈槽，
// 经 sret 直接转发可避免递归帧膨胀）----
std::unexpected<ParseError> limitControlsError(const Token &lex) {
    return std::unexpected(makeError(u"Limit controls must follow a math operator", lex));
}

std::unexpected<ParseError> doubleSuperscriptError(const Token &lex) {
    return std::unexpected(makeError(u"Double superscript", lex));
}

std::unexpected<ParseError> doubleSubscriptError(const Token &lex) {
    return std::unexpected(makeError(u"Double subscript", lex));
}

// parseAtom 尾部的 supsub 装配（上游按 sup/sub 有无组合三种形态）。
NodePtr buildSupsub(Mode mode, NodePtr base, NodePtr superscript, NodePtr subscript) {
    auto node = std::make_unique<SupsubNode>();
    node->kind = SupsubNode::kKind;
    node->mode = mode;
    node->base = std::move(base);
    if (superscript != nullptr) node->sup = std::move(superscript);
    if (subscript != nullptr) node->sub = std::move(subscript);
    return node;
}

}  // namespace

bool isEndOfExpression(const TextView text) {
    return text == u"}" || text == u"\\endgroup" || text == u"\\end" || text == u"\\right" ||
           text == u"&";
}

Parser::Parser(Text input, Settings parserSettings)
    : gullet(std::move(input), parserSettings, Mode::Math), settings(std::move(parserSettings)) {}

std::expected<void, ParseError> Parser::expect(const TextView text, const bool consume) {
    auto fetched = fetch();
    if (!fetched.has_value()) return propagate(fetched);
    if (fetched->text != text) {
        auto again = fetch();  // 上游再次 fetch（此时命中 lookahead 缓存）
        if (!again.has_value()) return propagate(again);
        Text message = u"Expected '";
        message += text;
        message += u"', got '";
        message += again->text;
        message += u"'";
        return std::unexpected(makeError(message, *again));
    }
    if (consume) this->consume();
    return {};
}

void Parser::consume() { nextToken.reset(); }

std::expected<Token, ParseError> Parser::fetch() {
    if (!nextToken.has_value()) {
        auto expanded = gullet.expandNextToken();
        if (!expanded.has_value()) return propagate(expanded);
        nextToken = std::move(*expanded);
    }
    return *nextToken;
}

void Parser::switchMode(const Mode newMode) {
    mode = newMode;
    gullet.switchMode(newMode);
}

std::expected<NodeList, ParseError> Parser::parse() {
    if (!settings.globalGroup) {
        // 为整个表达式建组（LaTeX 为每个 $…$ 建新组）。
        gullet.beginGroup();
    }

    // colorIsTextColor：旧 \color 行为（在表达式组内设置，不污染全局）。
    if (settings.colorIsTextColor) {
        gullet.macros.set(u"\\color", MacroDefinition(Text(u"\\textcolor")));
    }

    auto parseResult = parseExpression(false);
    if (!parseResult.has_value()) {
        gullet.endGroups();  // 上游 finally：出错时收掉残余分组
        return parseResult;
    }

    // 成功则应以 EOF 收尾。
    auto eofResult = expect(u"EOF");
    if (!eofResult.has_value()) {
        gullet.endGroups();
        return propagate(eofResult);
    }

    if (!settings.globalGroup) {
        auto endGroupResult = gullet.endGroup();
        if (!endGroupResult.has_value()) {
            gullet.endGroups();
            return propagate(endGroupResult);
        }
    }
    gullet.endGroups();
    return parseResult;
}

std::expected<NodeList, ParseError> Parser::subparse(const std::vector<Token> &tokens) {
    if (m_nestingDepth >= kMaxNestingDepth) {
        return std::unexpected(makeError(kNestingDepthMessage));
    }
    DepthGuard guard{&m_nestingDepth};

    // 保存当前作业的 lookahead。
    const std::optional<Token> oldToken = nextToken;
    consume();

    // 运行新作业，以多余的 '}' 终止。
    gullet.pushToken(Token(Text(u"}"), std::nullopt));
    gullet.pushTokens(tokens);
    auto parseResult = parseExpression(false);
    if (!parseResult.has_value()) return parseResult;
    auto expectResult = expect(u"}");
    if (!expectResult.has_value()) return propagate(expectResult);

    // 恢复当前作业的 lookahead。
    nextToken = oldToken;
    return parseResult;
}

std::expected<NodeList, ParseError> Parser::parseExpression(
    const bool breakOnInfix, const std::optional<TextView> breakOnTokenText) {
    NodeList body;
    // 不断把原子加入 body，直到结束 / '}' / \right。
    while (true) {
        // math 模式忽略空格。
        if (mode == Mode::Math) {
            auto spaces = consumeSpaces();
            if (!spaces.has_value()) return propagate(spaces);
        }
        auto lex = fetch();
        if (!lex.has_value()) return propagate(lex);
        if (isEndOfExpression(lex->text)) break;
        if (breakOnTokenText.has_value() && lex->text == *breakOnTokenText) break;
        if (breakOnInfix) {
            const FunctionSpec *funcData = builtinRegistry().function(lex->text);
            if (funcData != nullptr && funcData->infix) break;
        }
        auto atom = parseAtom(breakOnTokenText);
        if (!atom.has_value()) return propagate(atom);
        if (*atom == nullptr) break;
        if (isNode<InternalNode>(atom->get())) {
            // Internal 节点（\relax 等）不进解析树。
            continue;
        }
        body.push_back(std::move(*atom));
    }
    if (mode == Mode::Textual) {
        formLigatures(&body);
    }
    return handleInfixNodes(std::move(body));
}

std::expected<NodeList, ParseError> Parser::handleInfixNodes(NodeList body) {
    int overIndex = -1;
    Text funcName;

    for (int i = 0; std::cmp_less(i, body.size()); ++i) {
        const Node &node = *body[static_cast<std::size_t>(i)];
        if (isNode<InfixNode>(&node)) {
            if (overIndex != -1) {
                const auto *infix = nodeAs<InfixNode>(&node);
                return std::unexpected(
                    errorWithToken(u"only one infix operator per group", infix->token));
            }
            overIndex = i;
            funcName = nodeAs<InfixNode>(&node)->replaceWith;
        }
    }

    if (overIndex == -1 || funcName.empty()) {
        return body;
    }

    const std::size_t index = static_cast<std::size_t>(overIndex);
    NodeList numerBody;
    numerBody.reserve(index);
    for (std::size_t i = 0; i < index; ++i) {
        numerBody.push_back(std::move(body[i]));
    }
    NodeList denomBody;
    denomBody.reserve(body.size() - index - 1);
    for (std::size_t i = index + 1; i < body.size(); ++i) {
        denomBody.push_back(std::move(body[i]));
    }

    // 单元素 ordgroup 直接复用，否则包一层 ordgroup（上游不发 loc）。
    auto unwrapOrWrap = [this](NodeList part) -> NodePtr {
        if (part.size() == 1 && isNode<OrdgroupNode>(part.front().get())) {
            return std::move(part.front());
        }
        auto ordgroup = std::make_unique<OrdgroupNode>();
        ordgroup->kind = OrdgroupNode::kKind;
        ordgroup->mode = mode;
        ordgroup->body = std::move(part);
        return ordgroup;
    };
    NodePtr numerNode = unwrapOrWrap(std::move(numerBody));
    NodePtr denomNode = unwrapOrWrap(std::move(denomBody));

    if (funcName == u"\\\\abovefrac") {
        NodeList args;
        args.push_back(std::move(numerNode));
        args.push_back(std::move(body[index]));
        args.push_back(std::move(denomNode));
        auto node = callFunction(funcName, std::move(args), {});
        if (!node.has_value()) return propagate(node);
        NodeList result;
        result.push_back(std::move(*node));
        return result;
    }
    NodeList args;
    args.push_back(std::move(numerNode));
    args.push_back(std::move(denomNode));
    auto node = callFunction(funcName, std::move(args), {});
    if (!node.has_value()) return propagate(node);
    NodeList result;
    result.push_back(std::move(*node));
    return result;
}

std::expected<NodePtr, ParseError> Parser::handleSupSubscript(const TextView name) {
    auto symbolFetch = fetch();
    if (!symbolFetch.has_value()) return propagate(symbolFetch);
    const Token &symbolToken = *symbolFetch;
    const Text symbol = symbolToken.text;
    consume();
    auto spaces = consumeSpaces();  // 忽略上/下标参数前的空格
    if (!spaces.has_value()) return propagate(spaces);

    // 跳过 \relax 等允许的 internal 节点。
    NodePtr group;
    do {
        auto parsed = parseGroup(name);
        if (!parsed.has_value()) return propagate(parsed);
        group = std::move(*parsed);
    } while (isNode<InternalNode>(group.get()));

    if (group == nullptr) {
        Text message = u"Expected group after '";
        message += symbol;
        message += u"'";
        return std::unexpected(makeError(message, symbolToken));
    }
    return group;
}

NodePtr Parser::formatUnsupportedCmd(const TextView text) const {
    NodeList textordArray;
    textordArray.reserve(text.size());
    for (const char16_t unit : text) {
        textordArray.push_back(makeTextOrd(Mode::Textual, Text(1, unit)));
    }

    auto textNode = std::make_unique<TextNode>();
    textNode->kind = TextNode::kKind;
    textNode->mode = mode;
    textNode->body = std::move(textordArray);

    auto colorNode = std::make_unique<ColorNode>();
    colorNode->kind = ColorNode::kKind;
    colorNode->mode = mode;
    colorNode->color = settings.errorColor;
    colorNode->body.push_back(std::move(textNode));
    return colorNode;
}

std::expected<NodePtr, ParseError> Parser::parseAtom(
    const std::optional<TextView> breakOnTokenText) {
    // 原子体是隐式组，保证 \left(x\right)^2 之类正确工作。
    auto baseResult = parseGroup(u"atom", breakOnTokenText);
    if (!baseResult.has_value()) return propagate(baseResult);
    NodePtr base = std::move(*baseResult);

    // Internal 节点（\relax）不支持上下标；下一轮以空 base 接住。
    if (isNode<InternalNode>(base.get())) {
        return base;
    }

    // text 模式没有上下标。
    if (mode == Mode::Textual) {
        return base;
    }

    NodePtr superscript;
    NodePtr subscript;
    while (true) {
        // math 模式必然在此（base 之后），先吃掉空格。
        auto spaces = consumeSpaces();
        if (!spaces.has_value()) return propagate(spaces);

        auto lex = fetch();
        if (!lex.has_value()) return propagate(lex);

        if (lex->text == u"\\limits" || lex->text == u"\\nolimits") {
            // 限位控制符
            if (base != nullptr && isNode<OpNode>(base.get())) {
                auto *op = nodeAs<OpNode>(base.get());
                op->limits = lex->text == u"\\limits";
                op->alwaysHandleSupSub = true;
            } else if (base != nullptr && isNode<OperatornameNode>(base.get())) {
                auto *operatorname = nodeAs<OperatornameNode>(base.get());
                if (operatorname->alwaysHandleSupSub) {
                    operatorname->limits = lex->text == u"\\limits";
                }
            } else {
                return limitControlsError(*lex);
            }
            consume();
            continue;
        }

        // ^、_、' 或 Unicode 上下标轮次（独立成帧，收窄嵌套链）。
        auto assignment = parseAtomScript(*lex, superscript != nullptr, subscript != nullptr);
        if (!assignment.has_value()) return propagate(assignment);
        switch (assignment->kind) {
            case ScriptKind::Sup:
                superscript = std::move(assignment->node);
                break;
            case ScriptKind::Sub:
                subscript = std::move(assignment->node);
                break;
            case ScriptKind::None:
                // 不是 ^、_、' 或 Unicode 上下标：停止
                break;
        }
        if (assignment->kind == ScriptKind::None) break;
    }

    // 上标/下标存在时 base 必有（前述逻辑保证）；都没有则返回原 body。
    if (superscript != nullptr || subscript != nullptr) {
        return buildSupsub(mode, std::move(base), std::move(superscript), std::move(subscript));
    }
    return base;
}

std::expected<Parser::ScriptAssignment, ParseError> Parser::parseAtomScript(
    const Token &lexToken, const bool hasSuperscript, const bool hasSubscript) {
    // 嵌套深度防护（无界递归入口之一）：^/\begingroup 混合链每层经过本帧
    // 与 parseGroup 花括号分支两个受护帧，6 帧链的逐层栈开销由 2 单位/层
    // 均摊限幅（README「语言与规约」的深度硬上限）。
    if (m_nestingDepth >= kMaxNestingDepth) {
        return std::unexpected(makeError(kNestingDepthMessage));
    }
    DepthGuard guard{&m_nestingDepth};

    ScriptAssignment assignment;
    if (lexToken.text == u"^") {
        // 上标起点
        if (hasSuperscript) return doubleSuperscriptError(lexToken);
        auto sup = handleSupSubscript(u"superscript");
        if (!sup.has_value()) return propagate(sup);
        assignment.kind = ScriptKind::Sup;
        assignment.node = std::move(*sup);
        return assignment;
    }
    if (lexToken.text == u"_") {
        // 下标起点
        if (hasSubscript) return doubleSubscriptError(lexToken);
        auto sub = handleSupSubscript(u"subscript");
        if (!sub.has_value()) return propagate(sub);
        assignment.kind = ScriptKind::Sub;
        assignment.node = std::move(*sub);
        return assignment;
    }
    if (lexToken.text == u"'") {
        // prime：连续可并成组，在此处理
        if (hasSuperscript) return doubleSuperscriptError(lexToken);
        auto primes = parsePrimes();
        if (!primes.has_value()) return propagate(primes);
        assignment.kind = ScriptKind::Sup;
        assignment.node = std::move(*primes);
        return assignment;
    }
    if (!unicodeSubSup(lexToken.text).empty()) {
        // Unicode 上下标字符：按 unicode-math 包的习惯，与普通上下标同构
        bool isSub = false;
        auto mapped = parseUnicodeSubSup(lexToken, &isSub);
        if (!mapped.has_value()) return propagate(mapped);
        assignment.kind = isSub ? ScriptKind::Sub : ScriptKind::Sup;
        assignment.node = std::move(*mapped);
        return assignment;
    }
    return assignment;  // kind 为 None：循环停止
}

std::expected<NodePtr, ParseError> Parser::parsePrimes() {
    NodeList primes;
    primes.push_back(makeTextOrd(mode, Text(u"\\prime")));
    consume();
    // 不断词出直到非 prime
    while (true) {
        auto more = fetch();
        if (!more.has_value()) return propagate(more);
        if (more->text != u"'") break;
        primes.push_back(makeTextOrd(mode, Text(u"\\prime")));
        consume();
    }
    // primes 后若跟上标，并入同一组
    auto afterPrimes = fetch();
    if (!afterPrimes.has_value()) return propagate(afterPrimes);
    if (afterPrimes->text == u"^") {
        auto sup = handleSupSubscript(u"superscript");
        if (!sup.has_value()) return propagate(sup);
        primes.push_back(std::move(*sup));
    }
    // 全部放进 ordgroup 作为上标
    auto ordgroup = std::make_unique<OrdgroupNode>();
    ordgroup->kind = OrdgroupNode::kKind;
    ordgroup->mode = mode;
    ordgroup->body = std::move(primes);
    return ordgroup;
}

std::expected<NodePtr, ParseError> Parser::parseUnicodeSubSup(const Token &lexToken, bool *isSub) {
    *isSub = isUnicodeSub(lexToken.text);
    std::vector<Token> subsupTokens;
    subsupTokens.emplace_back(Text(unicodeSubSup(lexToken.text)), std::nullopt);
    consume();
    // 继续词出填满字符串（逆序存放，subparse 约定）
    while (true) {
        auto next = fetch();
        if (!next.has_value()) return propagate(next);
        if (unicodeSubSup(next->text).empty()) break;
        if (isUnicodeSub(next->text) != *isSub) break;
        subsupTokens.insert(subsupTokens.begin(),
                            Token(Text(unicodeSubSup(next->text)), std::nullopt));
        consume();
    }
    auto body = subparse(subsupTokens);
    if (!body.has_value()) return propagate(body);
    auto ordgroup = std::make_unique<OrdgroupNode>();
    ordgroup->kind = OrdgroupNode::kKind;
    ordgroup->mode = Mode::Math;
    ordgroup->body = std::move(*body);
    return ordgroup;
}

std::expected<NodePtr, ParseError> Parser::parseFunction(
    const std::optional<TextView> breakOnTokenText, const std::optional<TextView> name) {
    if (m_nestingDepth >= kMaxNestingDepth) {
        return std::unexpected(makeError(kNestingDepthMessage));
    }
    DepthGuard guard{&m_nestingDepth};

    auto tokenFetch = fetch();
    if (!tokenFetch.has_value()) return propagate(tokenFetch);
    const Token &token = *tokenFetch;
    const Text func = token.text;
    const FunctionSpec *funcData = builtinRegistry().function(func);
    if (funcData == nullptr) {
        return nullptr;
    }
    consume();  // 消费命令 token

    if (name.has_value() && *name != u"atom" && !funcData->allowedInArgument) {
        Text message = u"Got function '";
        message += func;
        message += u"' with no arguments as ";
        message += *name;
        return std::unexpected(makeError(message, token));
    }
    if (mode == Mode::Textual && !funcData->allowedInText) {
        Text message = u"Can't use function '";
        message += func;
        message += u"' in text mode";
        return std::unexpected(makeError(message, token));
    }
    if (mode == Mode::Math && !funcData->allowedInMath) {
        Text message = u"Can't use function '";
        message += func;
        message += u"' in math mode";
        return std::unexpected(makeError(message, token));
    }

    auto parsed = parseArguments(func, *funcData);
    if (!parsed.has_value()) return propagate(parsed);
    return callFunction(func, std::move(parsed->args), std::move(parsed->optArgs), token,
                        breakOnTokenText);
}

std::expected<NodePtr, ParseError> Parser::callFunction(
    const TextView name, NodeList args, std::vector<NodePtr> optArgs,
    const std::optional<Token> &token, const std::optional<TextView> breakOnTokenText) {
    FunctionContext context;
    context.funcName = Text(name);
    context.parser = this;
    context.token = token;
    context.breakOnTokenText = Text(breakOnTokenText.value_or(TextView()));

    const FunctionSpec *func = builtinRegistry().function(name);
    if (func != nullptr && func->handler) {
        return func->handler(context, args, optArgs);
    }
    Text message = u"No function handler for ";
    message += name;
    return std::unexpected(makeError(message));
}

std::expected<Parser::Arguments, ParseError> Parser::parseArguments(const TextView func,
                                                                    const FunctionSpec &funcData) {
    const int numOptionalArgs = funcData.numOptionalArgs;
    const int totalArgs = funcData.numArgs + numOptionalArgs;
    Arguments result;
    if (totalArgs == 0) {
        return result;
    }

    Text argName = u"argument to '";
    argName += func;
    argName += u"'";

    for (int i = 0; i < totalArgs; ++i) {
        std::optional<ArgType> argType;
        if (funcData.argTypes.has_value() && std::cmp_less(i, funcData.argTypes->size())) {
            argType = (*funcData.argTypes)[static_cast<std::size_t>(i)];
        }
        const bool isOptional = i < numOptionalArgs;

        // primitive 类型：spec 声明 primitive 且未给 argTypes；\sqrt 的可选参
        // 数缺席时第二参数也按 primitive。
        if ((funcData.primitive && !argType.has_value()) ||
            (funcData.type == NodeKind::Sqrt && i == 1 &&
             (result.optArgs.empty() || result.optArgs.front() == nullptr))) {
            argType = ArgType::Primitive;
        }

        auto arg = parseGroupOfType(argName, argType, isOptional);
        if (!arg.has_value()) return propagate(arg);
        if (isOptional) {
            result.optArgs.push_back(std::move(*arg));
        } else if (*arg != nullptr) {
            result.args.push_back(std::move(*arg));
        } else {  // 不可达
            return std::unexpected(makeError(u"Null argument, please report this as a bug"));
        }
    }
    return result;
}

std::expected<Parser::Arguments, ParseError> Parser::parseArguments(
    const TextView func, const EnvironmentSpec &envData) {
    const int numOptionalArgs = envData.numOptionalArgs;
    const int totalArgs = envData.numArgs + numOptionalArgs;
    Arguments result;
    if (totalArgs == 0) {
        return result;
    }

    Text argName = u"argument to '";
    argName += func;
    argName += u"'";

    for (int i = 0; i < totalArgs; ++i) {
        std::optional<ArgType> argType;
        if (envData.argTypes.has_value() && std::cmp_less(i, envData.argTypes->size())) {
            argType = (*envData.argTypes)[static_cast<std::size_t>(i)];
        }
        const bool isOptional = i < numOptionalArgs;

        // EnvSpec 无 primitive 字段（上游 "primitive" in funcData 为假）。
        if (envData.type == NodeKind::Sqrt && i == 1 &&
            (result.optArgs.empty() || result.optArgs.front() == nullptr)) {
            argType = ArgType::Primitive;
        }

        auto arg = parseGroupOfType(argName, argType, isOptional);
        if (!arg.has_value()) return propagate(arg);
        if (isOptional) {
            result.optArgs.push_back(std::move(*arg));
        } else if (*arg != nullptr) {
            result.args.push_back(std::move(*arg));
        } else {
            return std::unexpected(makeError(u"Null argument, please report this as a bug"));
        }
    }
    return result;
}

std::expected<NodePtr, ParseError> Parser::parseGroupOfType(const TextView name,
                                                            const std::optional<ArgType> type,
                                                            const bool optional) {
    switch (type.value_or(ArgType::Original)) {
        case ArgType::Color:
            return parseColorGroup(optional);
        case ArgType::Size:
            return parseSizeGroup(optional);
        case ArgType::Url:
            return parseUrlGroup(optional);
        case ArgType::Math:
            return parseArgumentGroup(optional, Mode::Math);
        case ArgType::Textual:
            return parseArgumentGroup(optional, Mode::Textual);
        case ArgType::Hbox:
            return parseHboxArg(optional);
        case ArgType::Raw:
            return parseRawArg(optional);
        case ArgType::Primitive:
            return parsePrimitiveArg(name, optional);
        case ArgType::Original:
            return parseArgumentGroup(optional);
    }
    std::unreachable();  // ArgType 已穷尽（上游 default 分支不可达）
}

std::expected<NodePtr, ParseError> Parser::parseHboxArg(const bool optional) {
    // hbox 参数按 \hbox（等价 \text 但 \textstyle 字号、重置数学字体）。
    auto group = parseArgumentGroup(optional, Mode::Textual);
    if (!group.has_value()) return group;
    if (*group == nullptr) return nullptr;
    auto styling = std::make_unique<StylingNode>();
    styling->kind = StylingNode::kKind;
    styling->mode = (*group)->mode;
    styling->body.push_back(std::move(*group));
    styling->style = StyleStr::Textual;  // 模拟 \textstyle
    styling->resetFont = true;
    return styling;
}

std::expected<NodePtr, ParseError> Parser::parseRawArg(const bool optional) {
    // 开括号前（% 仍是注释字符时）跳过空格与注释。
    auto spaces = gullet.consumeSpaces();
    if (!spaces.has_value()) return propagate(spaces);
    const std::optional<int> percentCatcode = gullet.lexer.catcode(u"%");
    gullet.lexer.setCatcode(Text(u"%"), 12);  // other character
    auto token = parseStringGroup(optional);
    if (percentCatcode.has_value()) {
        gullet.lexer.setCatcode(Text(u"%"), *percentCatcode);
    }
    // 上游出错时直接抛出、不恢复 catcode；这里恢复后传播（渲染随即终止，
    // 可观察行为一致）。
    if (!token.has_value()) return propagate(token);
    if (!token->has_value()) return nullptr;
    auto raw = std::make_unique<RawNode>();
    raw->kind = RawNode::kKind;
    raw->mode = Mode::Textual;
    raw->string = (**token).text;
    return raw;
}

std::expected<NodePtr, ParseError> Parser::parsePrimitiveArg(const TextView name,
                                                             const bool optional) {
    if (optional) {
        return std::unexpected(makeError(u"A primitive argument cannot be optional"));
    }
    auto group = parseGroup(name);
    if (!group.has_value()) return group;
    if (*group == nullptr) {
        auto fetched = fetch();
        if (!fetched.has_value()) return propagate(fetched);
        Text message = u"Expected group as ";
        message += name;
        return std::unexpected(makeError(message, *fetched));
    }
    return group;
}

std::expected<void, ParseError> Parser::consumeSpaces() {
    while (true) {
        auto fetched = fetch();
        if (!fetched.has_value()) return propagate(fetched);
        if (fetched->text != u" ") break;
        consume();
    }
    return {};
}

std::expected<std::optional<Token>, ParseError> Parser::parseStringGroup(const bool optional) {
    auto argToken = gullet.scanArgument(optional);
    if (!argToken.has_value()) return propagate(argToken);
    if (!argToken->has_value()) return std::nullopt;

    Token result = std::move(**argToken);
    Text str;
    while (true) {
        auto next = fetch();
        if (!next.has_value()) return propagate(next);
        if (next->text == u"EOF") break;
        str += next->text;
        consume();
    }
    consume();  // 消费参数结束标记
    result.text = std::move(str);
    return result;
}

std::expected<Token, ParseError> Parser::parseRegexGroup(const TextPredicate &regex,
                                                         const TextView modeName) {
    auto firstFetch = fetch();
    if (!firstFetch.has_value()) return propagate(firstFetch);
    const Token &firstToken = *firstFetch;
    Token lastToken = firstToken;
    Text str;
    while (true) {
        auto next = fetch();
        if (!next.has_value()) return propagate(next);
        if (next->text == u"EOF") break;
        Text candidate = str;
        candidate += next->text;
        if (!regex(candidate)) break;
        lastToken = *next;
        str = std::move(candidate);
        consume();
    }
    if (str.empty()) {
        Text message = u"Invalid ";
        message += modeName;
        message += u": '";
        message += firstToken.text;
        message += u"'";
        return std::unexpected(makeError(message, firstToken));
    }
    return firstToken.range(lastToken, std::move(str));
}

std::expected<NodePtr, ParseError> Parser::parseColorGroup(const bool optional) {
    auto res = parseStringGroup(optional);
    if (!res.has_value()) return propagate(res);
    if (!res->has_value()) return nullptr;

    const std::optional<Text> match = matchColorRegex((**res).text);
    if (!match.has_value()) {
        Text message = u"Invalid color: '";
        message += (**res).text;
        message += u"'";
        return std::unexpected(makeError(message, **res));
    }
    Text color = *match;
    // 允许不带 "#" 的 6 位 HTML 色（xcolor HTML 颜色模型；预定义色名不在
    // 此式覆盖内）。
    if (isSixHexDigits(color)) {
        color.insert(color.begin(), u'#');
    }

    auto node = std::make_unique<ColorTokenNode>();
    node->kind = ColorTokenNode::kKind;
    node->mode = mode;
    node->color = std::move(color);
    return node;
}

std::expected<NodePtr, ParseError> Parser::parseSizeGroup(const bool optional) {
    // parseStringGroup 之前不展开
    auto spaces = gullet.consumeSpaces();
    if (!spaces.has_value()) return propagate(spaces);

    std::optional<Token> res;
    bool isBlank = false;
    bool useRegex = false;
    if (!optional) {
        auto future = gullet.future();
        if (!future.has_value()) return propagate(future);
        useRegex = future->text != u"{";
    }
    if (useRegex) {
        auto regexRes = parseRegexGroup(matchesSizeRegex, u"size");
        if (!regexRes.has_value()) return propagate(regexRes);
        res = std::move(*regexRes);
    } else {
        auto strRes = parseStringGroup(optional);
        if (!strRes.has_value()) return propagate(strRes);
        if (!strRes->has_value()) return nullptr;
        res = std::move(**strRes);
    }

    // 仅必选参数走这里（\kern/\hspace 不受影响）；捕获 \genfrac、\above 的
    // 空必选参数。
    if (!optional && res->text.empty()) {
        res->text = u"0pt";
        isBlank = true;
    }

    const SizeMatch match = matchSizeRegex(res->text);
    if (!match.found) {
        Text message = u"Invalid size: '";
        message += res->text;
        message += u"'";
        return std::unexpected(makeError(message, *res));
    }
    Measurement data;
    data.number = parseDecimal(match.magnitude);
    if (match.negative) data.number = -data.number;
    data.unit = match.unit;
    if (!validUnit(data)) {
        Text message = u"Invalid unit: '";
        message += data.unit;
        message += u"'";
        return std::unexpected(makeError(message, *res));
    }

    auto node = std::make_unique<SizeNode>();
    node->kind = SizeNode::kKind;
    node->mode = mode;
    node->value = std::move(data);
    node->isBlank = isBlank;
    return node;
}

std::expected<NodePtr, ParseError> Parser::parseUrlGroup(const bool optional) {
    const std::optional<int> percentCatcode = gullet.lexer.catcode(u"%");
    const std::optional<int> tildeCatcode = gullet.lexer.catcode(u"~");
    gullet.lexer.setCatcode(Text(u"%"), 13);  // active character
    gullet.lexer.setCatcode(Text(u"~"), 12);  // other character
    auto res = parseStringGroup(optional);
    if (percentCatcode.has_value()) {
        gullet.lexer.setCatcode(Text(u"%"), *percentCatcode);
    }
    if (tildeCatcode.has_value()) {
        gullet.lexer.setCatcode(Text(u"~"), *tildeCatcode);
    }
    if (!res.has_value()) return propagate(res);
    if (!res->has_value()) return nullptr;

    // hyperref 允许 href 中孤立反斜杠（链接无效）；按上游保持原样语义，
    // 仅把转义的保留字符还原为字面字符。
    auto node = std::make_unique<UrlNode>();
    node->kind = UrlNode::kKind;
    node->mode = mode;
    node->url = unescapeUrl((**res).text);
    return node;
}

std::expected<NodePtr, ParseError> Parser::parseArgumentGroup(const bool optional,
                                                              const std::optional<Mode> argMode) {
    if (m_nestingDepth >= kMaxNestingDepth) {
        return std::unexpected(makeError(kNestingDepthMessage));
    }
    DepthGuard guard{&m_nestingDepth};

    auto argToken = gullet.scanArgument(optional);
    if (!argToken.has_value()) return propagate(argToken);
    if (!argToken->has_value()) return nullptr;
    const std::optional<SourceLocation> argLoc = (**argToken).loc;

    const Mode outerMode = this->mode;
    if (argMode.has_value()) {  // 切换到指定模式
        switchMode(*argMode);
    }

    gullet.beginGroup();
    auto expression = parseExpression(false, std::optional<TextView>(u"EOF"));
    if (!expression.has_value()) return propagate(expression);
    // TODO(上游注释)：寻找别的参数结束记法
    auto eofResult = expect(u"EOF");  // 期望参数结束
    if (!eofResult.has_value()) return propagate(eofResult);
    auto endGroupResult = gullet.endGroup();
    if (!endGroupResult.has_value()) return propagate(endGroupResult);

    auto ordgroup = std::make_unique<OrdgroupNode>();
    ordgroup->kind = OrdgroupNode::kKind;
    ordgroup->mode = this->mode;
    ordgroup->loc = argLoc;
    ordgroup->body = std::move(*expression);

    if (argMode.has_value()) {  // 切回原模式
        switchMode(outerMode);
    }
    return ordgroup;
}

std::expected<NodePtr, ParseError> Parser::parseGroup(
    const TextView name, const std::optional<TextView> breakOnTokenText) {
    auto firstFetch = fetch();
    if (!firstFetch.has_value()) return propagate(firstFetch);
    const Token &firstToken = *firstFetch;

    if (firstToken.text == u"{" || firstToken.text == u"\\begingroup") {
        // 嵌套深度防护（无界递归入口之一）。
        if (m_nestingDepth >= kMaxNestingDepth) {
            return std::unexpected(makeError(kNestingDepthMessage));
        }
        DepthGuard guard{&m_nestingDepth};

        consume();
        const TextView groupEnd =
            firstToken.text == u"{" ? TextView(u"}") : TextView(u"\\endgroup");
        return parseBracedGroup(firstToken, groupEnd);
    }
    return parseNucleusOrFunction(firstToken, name, breakOnTokenText);
}

std::expected<NodePtr, ParseError> Parser::parseNucleusOrFunction(
    const Token &firstToken, const TextView name, const std::optional<TextView> breakOnTokenText) {
    const TextView text = firstToken.text;

    // 有同名函数则解析函数；否则取单核。
    auto funcResult = parseFunction(breakOnTokenText, name);
    if (!funcResult.has_value()) return propagate(funcResult);
    NodePtr result = std::move(*funcResult);
    if (result == nullptr) {
        auto symbolResult = parseSymbol();
        if (!symbolResult.has_value()) return propagate(symbolResult);
        result = std::move(*symbolResult);
    }
    if (result == nullptr && !text.empty() && text.front() == u'\\' && !isImplicitCommand(text)) {
        if (settings.throwOnError) {
            Text message = u"Undefined control sequence: ";
            message += text;
            return std::unexpected(makeError(message, firstToken));
        }
        result = formatUnsupportedCmd(text);
        consume();
    }
    return result;
}

std::expected<NodePtr, ParseError> Parser::parseBracedGroup(const Token &firstToken,
                                                            const TextView groupEnd) {
    gullet.beginGroup();
    // 花括号：解析表达式
    auto expression = parseExpression(false, groupEnd);
    if (!expression.has_value()) return propagate(expression);
    auto lastFetch = fetch();
    if (!lastFetch.has_value()) return propagate(lastFetch);
    const Token &lastToken = *lastFetch;
    auto expectResult = expect(groupEnd);  // 核对配对闭括号
    if (!expectResult.has_value()) return propagate(expectResult);
    auto endGroupResult = gullet.endGroup();
    if (!endGroupResult.has_value()) return propagate(endGroupResult);

    auto ordgroup = std::make_unique<OrdgroupNode>();
    ordgroup->kind = OrdgroupNode::kKind;
    ordgroup->mode = mode;
    ordgroup->loc = SourceLocation::range(firstToken.loc, lastToken.loc);
    ordgroup->body = std::move(*expression);
    // \begingroup…\endgroup 是 semi-simple 组：math 模式下不影响间距。
    // https://tex.stackexchange.com/questions/1930/when-should-one-
    // use-begingroup-instead-of-bgroup
    if (groupEnd == u"\\endgroup") {
        ordgroup->semisimple = true;
    }
    return ordgroup;
}

void Parser::formLigatures(NodeList *group) {
    int n = static_cast<int>(group->size()) - 1;
    for (int i = 0; i < n; ++i) {
        const std::size_t index = static_cast<std::size_t>(i);
        const Node &a = *(*group)[index];
        if (!isNode<TextOrdNode>(&a)) {
            continue;
        }
        const Text v = nodeAs<TextOrdNode>(&a)->text;  // 拷贝（合并后 a 失效）
        const Node *next = (*group)[index + 1].get();
        if (next == nullptr || !isNode<TextOrdNode>(next)) {
            continue;
        }
        const Text nextText = nodeAs<TextOrdNode>(next)->text;
        if (v == u"-" && nextText == u"-") {
            const Node *afterNext = i + 1 < n ? (*group)[index + 2].get() : nullptr;
            if (i + 1 < n && afterNext != nullptr && isNode<TextOrdNode>(afterNext) &&
                nodeAs<TextOrdNode>(afterNext)->text == u"-") {
                auto merged = makeTextOrd(Mode::Textual, Text(u"---"),
                                          SourceLocation::range(a.loc, afterNext->loc));
                auto first = group->begin() + i;
                auto at = group->erase(first, first + 3);
                group->insert(at, std::move(merged));
                n -= 2;
            } else {
                auto merged = makeTextOrd(Mode::Textual, Text(u"--"),
                                          SourceLocation::range(a.loc, next->loc));
                auto first = group->begin() + i;
                auto at = group->erase(first, first + 2);
                group->insert(at, std::move(merged));
                n -= 1;
            }
        }
        if ((v == u"'" || v == u"`") && nextText == v) {
            Text mergedText = v;
            mergedText += v;
            auto merged = makeTextOrd(Mode::Textual, std::move(mergedText),
                                      SourceLocation::range(a.loc, next->loc));
            auto first = group->begin() + i;
            auto at = group->erase(first, first + 2);
            group->insert(at, std::move(merged));
            n -= 1;
        }
    }
}

std::expected<NodePtr, ParseError> Parser::parseSymbol() {
    auto nucleusFetch = fetch();
    if (!nucleusFetch.has_value()) return propagate(nucleusFetch);
    const Token &nucleus = *nucleusFetch;  // consume 后仍需其 loc
    Text text = nucleus.text;

    // /^\\verb[^a-zA-Z]/
    if (text.size() >= 6 && text.starts_with(u"\\verb") && !isAsciiLetter(text[5])) {
        consume();
        Text arg = text.substr(5);
        bool star = false;
        if (!arg.empty() && arg.front() == u'*') {
            star = true;
            arg.erase(arg.begin());
        }
        // Lexer 的 token 正则保证首尾配对。
        if (arg.size() < 2 || arg.front() != arg.back()) {
            return std::unexpected(
                makeError(u"\\verb assertion failed --\n"
                          u"                    please report what input caused this bug"));
        }
        arg.erase(arg.begin());  // 去掉首字符
        arg.pop_back();          // 去掉尾字符

        auto node = std::make_unique<VerbNode>();
        node->kind = VerbNode::kKind;
        node->mode = Mode::Textual;
        node->body = std::move(arg);
        node->star = star;
        return node;
    }

    // 此时应有符号（可能带重音）。先按 unicodeSymbols 展开重音基字符。
    if (!text.empty()) {
        const tables::UnicodeSymbolEntry *entry = findUnicodeSymbol(static_cast<char32_t>(text[0]));
        if (entry != nullptr && findSymbol(mode, text.substr(0, 1)) == nullptr) {
            // strict: "ignore"——math 模式的 unicodeTextInMathMode 告警不移植。
            Text replaced(entry->tex);  // 上游 unicodeSymbols[text[0]]（view → Text）
            replaced += text.substr(1);
            text = std::move(replaced);
        }
    }
    // 剥掉尾部组合字符（上游 combiningDiacriticalMarksEndRegex，[\u0300-\u036f]+$）。
    std::optional<Text> marks;
    const std::optional<int> markStart = Lexer::combiningDiacriticalMarkRunStart(text);
    if (markStart.has_value()) {
        marks = text.substr(static_cast<std::size_t>(*markStart));
        text.resize(static_cast<std::size_t>(*markStart));
        if (text == u"i") {
            text = u"\u0131";  // 无点 i（math/text 两模式）
        } else if (text == u"j") {
            text = u"\u0237";  // 无点 j
        }
    }
    // 识别基符号。
    NodePtr symbol;
    if (const tables::SymbolDef *def = findSymbol(mode, text); def != nullptr) {
        // strict: "ignore"——extraLatin 的 unicodeTextInMathMode 告警不移植。
        const TextView group = def->group;
        const std::optional<SourceLocation> loc = SourceLocation::range(nucleus.loc, std::nullopt);
        if (const std::optional<AtomFamily> family = atomFamilyFromGroup(group);
            family.has_value()) {
            auto node = std::make_unique<AtomNode>();
            node->kind = AtomNode::kKind;
            node->mode = mode;
            node->family = *family;
            node->loc = loc;
            node->text = text;
            symbol = std::move(node);
        } else {
            symbol = symbolNodeFromGroup(group, mode, text, loc);
            if (symbol == nullptr) return nullptr;
        }
    } else if (!text.empty() && static_cast<std::uint32_t>(text[0]) >= 0x80) {
        // ^ 之类没有符号；≥0x80 的字符上游按 text 模式 textord 渲染
        //（strict 的 unknownSymbol / unicodeTextInMathMode 告警不移植）。
        symbol = makeTextOrd(Mode::Textual, text, SourceLocation::range(nucleus.loc, std::nullopt));
    } else {
        return nullptr;  // EOF、^、_、{、} 等
    }
    consume();
    // 组合字符变换为 accent。
    if (marks.has_value()) {
        for (const char16_t mark : *marks) {
            const tables::UnicodeAccent *accent = findUnicodeAccent(mark);
            if (accent == nullptr) {
                Text message = u"Unknown accent ' ";
                message.push_back(mark);
                message.push_back(u'\'');
                return std::unexpected(makeError(message, nucleus));
            }
            // 上游 unicodeAccents[accent][this.mode] || unicodeAccents[accent].text。
            Text command;
            if (mode == Mode::Math && !accent->math.empty()) {
                command = accent->math;
            } else {
                command = accent->text;
            }
            if (command.empty()) {
                Text message = u"Accent ";
                message.push_back(mark);
                message += mode == Mode::Math ? u" unsupported in math mode"
                                              : u" unsupported in text mode";
                return std::unexpected(makeError(message, nucleus));
            }
            auto accentNode = std::make_unique<AccentNode>();
            accentNode->kind = AccentNode::kKind;
            accentNode->mode = mode;
            accentNode->loc = SourceLocation::range(nucleus.loc, std::nullopt);
            accentNode->label = std::move(command);
            accentNode->isStretchy = false;
            accentNode->isShifty = true;
            accentNode->base = std::move(symbol);
            symbol = std::move(accentNode);
        }
    }
    return symbol;
}

std::expected<NodeList, ParseError> parseTree(const Text &expression, const Settings &settings) {
    Parser parser(expression, settings);

    auto tree = parser.parse();
    if (!tree.has_value()) return tree;

    // 输入用过 \tag 时会把 \df@tag 宏设为标签，这里单独解析并包一层。
    // 上游以值的真值判断（空串宏视为无）；宏定义恒非空串，这里同形。
    const std::optional<MacroDefinition> dfTag = parser.gullet.macros.get(u"\\df@tag");
    const bool hasTag = dfTag.has_value() &&
                        (!std::holds_alternative<Text>(*dfTag) || !std::get<Text>(*dfTag).empty());
    if (hasTag) {
        if (!settings.displayMode) {
            return std::unexpected(makeError(u"\\tag works only in display equations"));
        }
        auto tag = parser.subparse(std::vector<Token>{Token(Text(u"\\df@tag"), std::nullopt)});
        if (!tag.has_value()) return propagate(tag);
        auto tagNode = std::make_unique<TagNode>();
        tagNode->kind = TagNode::kKind;
        tagNode->mode = Mode::Textual;
        tagNode->body = std::move(*tree);
        tagNode->tag = std::move(*tag);
        NodeList result;
        result.push_back(std::move(tagNode));
        return result;
    }
    return tree;
}

}  // namespace quicktex
