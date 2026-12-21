#ifndef STEER_BACKEND_QUICKTEX_SRC_LEXER_H
#define STEER_BACKEND_QUICKTEX_SRC_LEXER_H

// 移植自上游 Lexer.ts：手写扫描器，逐分支等价于上游 tokenRegex（/g）在
// 当前位置的有序匹配（空格 | 控制空格 | 单码元+组合记号 | 代理对+组合记号 |
// \verb* | \verb | 控制字+尾随空白 | 控制符号），不引入正则引擎。
//
// 上游 Parser/MacroExpander 以 tokenRegex.lastIndex 为游标，对应这里的
// pos()/setPos()。catcodes 与 commentAtEnd 语义随上游（strict 固定 ignore，
// commentAtEnd 是无副作用调用）。

#include <expected>
#include <map>
#include <memory>
#include <optional>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"

namespace quicktex {

class Lexer {
public:
    // 输入文本的所有权收进 shared_ptr：SourceLocation 直接共享它（README）。
    explicit Lexer(Text input);

    // 词出一个 token；输入耗尽时返回文本为 u"EOF" 的 token（loc 为零区间）。
    // 当前位置不匹配任何分支（含孤代理、控制字符、私用区）时返回
    // makeError("Unexpected character: '<码元>'", token)，对应上游 throw。
    [[nodiscard]] std::expected<Token, ParseError> lex();

    // 上游 tokenRegex.lastIndex（UTF-16 码元位置）。
    [[nodiscard]] int pos() const { return m_pos; }
    void setPos(const int pos) { m_pos = pos; }

    // 上游 catcodes 查表：无该字符记录时 nullopt。
    [[nodiscard]] std::optional<int> catcode(TextView character) const;
    void setCatcode(Text character, int code);

    // 上游 combiningDiacriticalMarksEndRegex（[\u0300-\u036f]+$）：
    // 返回 text 末尾连续组合记号这一串的起点；无尾随组合记号时 nullopt。
    [[nodiscard]] static std::optional<int> combiningDiacriticalMarkRunStart(TextView text);

private:
    // catcode 种类（上游：注释字符 14；MacroExpander 另用活动字符 13）。
    static constexpr int kCatcodeComment = 14;
    static constexpr int kCatcodeActive = 13;

    [[nodiscard]] const Text &input() const { return *m_input; }

    std::shared_ptr<const Text> m_input;
    int m_pos = 0;
    std::map<Text, int, std::less<>> m_catcodes;
};

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_LEXER_H
