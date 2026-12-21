#ifndef STEER_BACKEND_QUICKTEX_SRC_TOKEN_H
#define STEER_BACKEND_QUICKTEX_SRC_TOKEN_H

// 移植自上游 Token.ts：词法单元（文本 + 位置信息）。
//
// 上游 noexpand / treatAsRelax 是 boolean|null|undefined 三态，恒真/恒假判断
// 在内核里只有布尔语义，这里收成 bool（缺省 false）。

#include <optional>

#include "quicktex/src/SourceLocation.h"
#include "quicktex/src/Text.h"

namespace quicktex {

struct Token {
    Text text;
    std::optional<SourceLocation> loc;  // 合成 token 可无定位
    bool noexpand = false;              // \noexpand：不展开
    bool treatAsRelax = false;          // \noexpand 展开结果按 \relax 对待

    Token() = default;
    Token(Text tokenText, std::optional<SourceLocation> tokenLoc)
        : text(std::move(tokenText)), loc(std::move(tokenLoc)) {}

    // 上游 Token.prototype.range：以 this 为首、endToken 为尾构造区间 token。
    [[nodiscard]] Token range(const Token &endToken, Text rangeText) const;
};

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_TOKEN_H
