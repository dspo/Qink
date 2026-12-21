#include "Token.h"

// 移植自上游 Token.ts。

namespace quicktex {

Token Token::range(const Token &endToken, Text rangeText) const {
    return Token(std::move(rangeText), SourceLocation::range(loc, endToken.loc));
}

}  // namespace quicktex
