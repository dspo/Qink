#ifndef STEER_BACKEND_QUICKTEX_SRC_MACROEXPANDER_H
#define STEER_BACKEND_QUICKTEX_SRC_MACROEXPANDER_H

// 移植自上游 MacroExpander.ts：「gullet」——宏展开至只剩非宏 token。
//
// 上游可抛 ParseError 的路径一律改为 std::expected<…, ParseError>：
//   - expandOnce 的 number | false 对应 optional<int>（nullopt = false）；
//   - scanArgument 的 Token | null 对应 optional<Token>；
//   - expandMacro/expandMacroAsText 的 … | undefined 对应 optional<…>；
//   - _getExpansion 私有化为 getExpansion（语义同上游：nullopt = 不展开）。
// settings.macros 不移植：Namespace 从内置宏表起步（README）。

#include <expected>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Lexer.h"
#include "quicktex/src/Macro.h"
#include "quicktex/src/Namespace.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"
#include "quicktex/src/Types.h"

namespace quicktex {

// 上游 implicitCommands：行为似宏但既非宏、函数也非符号的命令，isDefined
// 用（Parser 的 \above 等分支也查它）。
[[nodiscard]] bool isImplicitCommand(TextView name);

class MacroExpander {
public:
    // 上游 constructor(input, settings, mode)：feed(input) 并建全局宏名字
    // 空间（builtins = builtinMacros()；上游另有 settings.macros，不移植）。
    // 参数名避开同名公开字段（gcc -Wshadow 对构造参数遮蔽成员告警）。
    MacroExpander(Text input, Settings initialSettings, Mode initialMode);

    // 公开状态（上游 public 字段；命名随上游）。
    Settings settings;
    int expansionCount = 0;
    Lexer lexer;
    Namespace macros;
    std::vector<Token> stack;  // token 逆序存放
    Mode mode = Mode::Math;

    // 用新输入喂养同一 MacroExpander（保留宏等既有状态）。
    void feed(Text input);

    // "text" / "math" 模式切换。
    void switchMode(Mode newMode);

    // 在全部名字空间里开始新分组。
    void beginGroup();

    // 结束当前分组；分组不平衡返回上游的 ParseError。
    [[nodiscard]] std::expected<void, ParseError> endGroup();

    // 结束全部嵌套分组（错误恢复用）。
    void endGroups();

    // 栈顶 token（不展开）；栈空时词出一个。上游 TeX \futurelet。
    [[nodiscard]] std::expected<Token, ParseError> future();

    // 取出并返回下一个未展开 token。
    [[nodiscard]] std::expected<Token, ParseError> popToken();

    // 把 token 压回 token 栈（其他方法取出的 token 可用此放回）。
    void pushToken(Token token);

    // 把 token 数组（逆序）追加入栈。
    void pushTokens(std::vector<Token> tokens);

    // 不展开地取一个宏参数，参数 token 数组入栈；以 Token 承载结果。
    // isOptional 时先吞空格、要求 "["（\@ifnextchar 语义），无 "[" 返回
    // nullopt；结果 Token 文本为空串、loc 为参数区间。
    [[nodiscard]] std::expected<std::optional<Token>, ParseError> scanArgument(bool isOptional);

    // 吞掉后续全部空格 token（不展开）。
    [[nodiscard]] std::expected<void, ParseError> consumeSpaces();

    // 从 token 流取一个参数；delims 非空且非空串集时为定界参数。
    [[nodiscard]] std::expected<MacroArg, ParseError> consumeArg(
        const std::vector<Text> *delims = nullptr);

    // 取 numArgs 个（定界）参数；delimiters 形态同 MacroExpansion.delimiters。
    [[nodiscard]] std::expected<std::vector<std::vector<Token>>, ParseError> consumeArgs(
        int numArgs, const std::vector<std::vector<Text>> *delimiters = nullptr);

    // expansionCount += amount；超过 settings.maxExpand 返回上游的
    // ParseError（"Too many expansions…"）。
    [[nodiscard]] std::expected<void, ParseError> countExpansion(int amount);

    // 只展开一次。展开成功返回新入栈 token 数（可为 0）；未展开返回
    // nullopt（上游 false），栈顶 token 原样放回。expandableOnly 时只展开
    // 可展开 token，未定义控制序列返回上游错误。
    [[nodiscard]] std::expected<std::optional<int>, ParseError> expandOnce(
        bool expandableOnly = false);

    // 展开一次后返回栈顶（TeX \expandafter\futurelet；等价 expandOnce +
    // future）。
    [[nodiscard]] std::expected<Token, ParseError> expandAfterFuture();

    // 递归展开首个 token，返回第一个不可展开 token；\noexpand 之后按
    // \relax 解释（文本改写为 "\\relax"）。
    [[nodiscard]] std::expected<Token, ParseError> expandNextToken();

    // 全量展开给定宏名；未定义返回 nullopt。
    [[nodiscard]] std::expected<std::optional<std::vector<Token>>, ParseError> expandMacro(
        TextView name);

    // 全量展开给定 token 流。输入 token 逆序，输出 token 顺序。
    [[nodiscard]] std::expected<std::vector<Token>, ParseError> expandTokens(
        std::vector<Token> tokens);

    // 全量展开给定宏名并拼接为文本；未定义返回 nullopt。
    [[nodiscard]] std::expected<std::optional<Text>, ParseError> expandMacroAsText(TextView name);

    // 「已定义」判定：当前组宏、函数、符号（math/text）或 implicitCommands。
    [[nodiscard]] bool isDefined(TextView name) const;

    // 「可展开」判定：字符串/函数宏、非 unexpandable 展开体宏，或非
    // primitive 的函数。
    [[nodiscard]] bool isExpandable(TextView name) const;

private:
    // 上游 _getExpansion：宏定义 → 展开体（nullopt = 无定义或单码元非活动
    // 字符不展开）。字符串体在此词出（numArgs 按 "#1…#n" 推导，"##" 先剥除；
    // token 逆序）。宏体词法器是临时对象，token 的 loc 经 shared_ptr 保活
    // 宏体文本（README「错误与位置」）。
    [[nodiscard]] std::expected<std::optional<MacroExpansion>, ParseError> getExpansion(
        TextView name);
};

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_MACROEXPANDER_H
