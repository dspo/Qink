#ifndef STEER_BACKEND_QUICKTEX_SRC_PARSER_H
#define STEER_BACKEND_QUICKTEX_SRC_PARSER_H

// 移植自上游 Parser.ts、parseTree.ts 与 strict.ts（strict 固定 "ignore"：
// handleStrict 只剩 no-op，README「错误与位置」约定不移植其告警分支）。
//
// TeX 不是上下文无关文法：上游以递归下降 + lookahead token 解析。所有可抛
// ParseError 的路径一律改为 std::expected<…, ParseError>：
//   - AnyParseNode | null 对应可空 NodePtr（空 = 上游 null，非错误）；
//   - expect / consumeSpaces 等无返回值方法对应 std::expected<void, ParseError>；
//   - fetch() 返回 token 拷贝（上游返回对象引用，consume 后靠 GC 保活；拷贝
//     等价且免除悬垂）。
// 上游正则逐处改写为显式码元扫描（README「文本」）；parseRegexGroup 以谓词
// 取代正则对象（作用于累积文本 + 下一 token，语义同 regex.test）。
//
// 嵌套深度硬上限 kMaxNestingDepth（1024）：上游靠 JS 引擎 RangeError 兜底
// 病态嵌套，C++ 会栈溢出，这里共享计数同时活跃的受护递归帧，入口为
// parseGroup 的 {/\begingroup 分支、parseFunction、parseArgumentGroup、
// subparse（覆盖 {} 嵌套、函数/环境参数嵌套与 Unicode 上下标 subparse）。
// 1000 层嵌套花括号（金测语料）在限值之下正常解析。

#include <expected>
#include <functional>
#include <optional>
#include <string_view>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/MacroExpander.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"
#include "quicktex/src/Types.h"

namespace quicktex {

// 上游 Parser.endOfExpression 静态集合（"}"、"\endgroup"、"\end"、"\right"、"&"）。
[[nodiscard]] bool isEndOfExpression(TextView text);

// 嵌套深度硬上限（C++ 显式防护；上游无此值）。
inline constexpr int kMaxNestingDepth = 1024;

class Parser {
public:
    // 上游 constructor(input, settings)：math 模式起步，自建 gullet。
    Parser(Text input, Settings settings);

    // ---- 公开状态（上游 public 字段；命名随上游） ----
    Mode mode = Mode::Math;
    MacroExpander gullet;
    Settings settings;
    int leftrightDepth = 0;
    std::optional<Token> nextToken;  // 上游 Token | null（lookahead）

    // 断言当前 lookahead 文本；consume 缺省 true。
    [[nodiscard]] std::expected<void, ParseError> expect(TextView text, bool consume = true);

    // 丢弃当前 lookahead token，视为已消费。
    void consume();

    // 取当前 lookahead；无则经 gullet 展开词出并缓存。返回 token 拷贝。
    [[nodiscard]] std::expected<Token, ParseError> fetch();

    // "math"/"text" 模式切换（同步 gullet）。
    void switchMode(Mode newMode);

    // 主解析函数：整段输入 → 解析树。
    [[nodiscard]] std::expected<NodeList, ParseError> parse();

    // 独立解析一段逆序 token 序列（宏定义体、\df@tag 等），以多余的 '}' 终止。
    [[nodiscard]] std::expected<NodeList, ParseError> subparse(const std::vector<Token> &tokens);

    // 解析一个表达式（原子序列）。
    [[nodiscard]] std::expected<NodeList, ParseError> parseExpression(
        bool breakOnInfix, std::optional<TextView> breakOnTokenText = std::nullopt);

    // 把中缀节点（\over 等）改写为对应函数调用（\frac 等）；每组至多一个。
    [[nodiscard]] std::expected<NodeList, ParseError> handleInfixNodes(NodeList body);

    // 上/下标参数解析（带报错定位）。
    [[nodiscard]] std::expected<NodePtr, ParseError> handleSupSubscript(TextView name);

    // 未支持命令的展示形态：errorColor 的 color 节点包 text 节点（逐码元
    // textord）。上游无抛错路径，故无 expected。
    [[nodiscard]] NodePtr formatUnsupportedCmd(TextView text) const;

    // 带可选上/下标（^ _ ' Unicode 上下标）的原子。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseAtom(
        std::optional<TextView> breakOnTokenText = std::nullopt);

    // 完整函数解析（基名 + 全部参数）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseFunction(
        std::optional<TextView> breakOnTokenText = std::nullopt,
        std::optional<TextView> name = std::nullopt);

    // 以合适上下文调用函数 handler。
    [[nodiscard]] std::expected<NodePtr, ParseError> callFunction(
        TextView name, NodeList args, std::vector<NodePtr> optArgs,
        const std::optional<Token> &token = std::nullopt,
        std::optional<TextView> breakOnTokenText = std::nullopt);

    // parseArguments 的返回（上游 {args, optArgs}；optArgs 缺省项是空 NodePtr）。
    struct Arguments {
        NodeList args;
        std::vector<NodePtr> optArgs;
    };

    // 函数参数解析（上游 parseArguments 的 FunctionSpec 重载）。
    [[nodiscard]] std::expected<Arguments, ParseError> parseArguments(TextView func,
                                                                      const FunctionSpec &funcData);

    // 环境参数解析（上游 parseArguments 的 EnvSpec 重载；EnvSpec 无 primitive）。
    [[nodiscard]] std::expected<Arguments, ParseError> parseArguments(
        TextView func, const EnvironmentSpec &envData);

    // 按参数类型（ArgType）解析组。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseGroupOfType(TextView name,
                                                                      std::optional<ArgType> type,
                                                                      bool optional);

    // 丢弃全部空格 token（展开语义，fetch 驱动；与 gullet 的不展开版不同）。
    [[nodiscard]] std::expected<void, ParseError> consumeSpaces();

    // 花括号（或单 token）参数串；optional 且缺 "[" 时返回 nullopt。
    [[nodiscard]] std::expected<std::optional<Token>, ParseError> parseStringGroup(bool optional);

    // 正则定界组：上游 parseRegexGroup(regex, modeName) 的谓词形态——regex
    // 作用于「累积文本 + 下一 token」整体，返回 true 则继续吞入。
    using TextPredicate = std::function<bool(TextView)>;
    [[nodiscard]] std::expected<Token, ParseError> parseRegexGroup(const TextPredicate &regex,
                                                                   TextView modeName);

    // 颜色描述（上游颜色正则 + 6 位十六进制补 "#" 规则）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseColorGroup(bool optional);

    // 尺寸描述（数值 + 单位；必选参数走 parseRegexGroup 限界）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseSizeGroup(bool optional);

    // URL（\ 换义扫描；% 活动字符、~ other 的 catcode 调整）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseUrlGroup(bool optional);

    // 按指定模式解析参数（scanArgument + 子表达式）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseArgumentGroup(
        bool optional, std::optional<Mode> argMode = std::nullopt);

    // 普通组：单核、"x" 或 \begingroup…\endgroup（semi-simple）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseGroup(
        TextView name, std::optional<TextView> breakOnTokenText = std::nullopt);

    // 文本模式连字合并（"--" "---" "``" "''"）→ 单 textord；原位修改，
    // 按工程规约（禁非 const 引用参数）传指针。
    void formLigatures(NodeList *group);

    // 单符号解析：\verb token、unicodeSymbols 展开、组合记号剥离与 accent
    // 变换；非符号返回 nullptr（上游 null，不消费）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseSymbol();

private:
    // ---- 独立成帧的分支实现（收窄递归链上每层栈帧；行为与上游逐行对应）----

    // 花括号 / \begingroup 组体（parseGroup 的递归分支）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseBracedGroup(const Token &firstToken,
                                                                      TextView groupEnd);

    // 非花括号路径：函数解析 / 单核符号 / 未支持命令（parseGroup 的非递归
    // 分支独立成帧）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseNucleusOrFunction(
        const Token &firstToken, TextView name, std::optional<TextView> breakOnTokenText);

    // parseAtom 的 prime 分支：吞入连续 ' 并并入尾随 ^；返回 ordgroup。
    [[nodiscard]] std::expected<NodePtr, ParseError> parsePrimes();

    // parseAtom 的 Unicode 上下标分支：返回映射后的 ordgroup 节点；isSub
    // 经指针回传（true = 下标）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseUnicodeSubSup(const Token &lexToken,
                                                                        bool *isSub);

    // parseAtom 脚本轮次的处理结果：kind 指明归属（None = 未消费任何脚本
    // token，循环应停止）。
    enum class ScriptKind : std::uint8_t { None, Sup, Sub };
    struct ScriptAssignment {
        ScriptKind kind = ScriptKind::None;
        NodePtr node;
    };

    // parseAtom 的一个脚本 token 轮次（^、_、' 或 Unicode 上下标；含重复
    // 上/下标报错）。独立成帧，使 ^ 链不经过 parseAtom 主帧的全部局部。
    [[nodiscard]] std::expected<ScriptAssignment, ParseError> parseAtomScript(const Token &lexToken,
                                                                              bool hasSuperscript,
                                                                              bool hasSubscript);

    // parseGroupOfType 的各 case 体（dispatcher 保持窄帧）。
    [[nodiscard]] std::expected<NodePtr, ParseError> parseHboxArg(bool optional);
    [[nodiscard]] std::expected<NodePtr, ParseError> parseRawArg(bool optional);
    [[nodiscard]] std::expected<NodePtr, ParseError> parsePrimitiveArg(TextView name,
                                                                       bool optional);

    // 同时活跃的受护递归帧数（花括号组、函数、参数组、subparse 共享计数）。
    int m_nestingDepth = 0;
};

// parseTree.ts：Parser 构造 + parse + \df@tag 的 tag 节点包装。上游对
// current 的三处 delete（\df@tag / \current@color / \color）在 QuickTeX 中
// 是无操作——Namespace 每渲染新建且 current 初始为空（Settings.macros 不
// 移植，见 Namespace.h 注记），故省略。
[[nodiscard]] std::expected<NodeList, ParseError> parseTree(const Text &expression,
                                                            const Settings &settings);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_PARSER_H
