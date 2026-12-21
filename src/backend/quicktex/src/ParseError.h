#ifndef STEER_BACKEND_QUICKTEX_SRC_PARSEERROR_H
#define STEER_BACKEND_QUICKTEX_SRC_PARSEERROR_H

// 移植自上游 ParseError.ts：唯一的错误类型（值镜像见 QuickTex.h）。
//
// 上游 `throw new ParseError(msg, token)` 对应
// `return std::unexpected(makeError(msg, token))`。

#include "quicktex/QuickTex.h"
#include "quicktex/src/SourceLocation.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"

namespace quicktex {

struct Node;  // Nodes.h；此处仅需引用形态（上游 ParseError 构造的 ParseNode 分支）

// 无定位信息：position / length 为 -1。
[[nodiscard]] ParseError makeError(TextView rawMessage);

// 按 token.loc 生成位置上下文；token 无 loc 时同上。
[[nodiscard]] ParseError makeError(TextView rawMessage, const Token &token);

// 解析节点报错的入口：上游 ParseError 构造也接受 ParseNode，取其 loc。
[[nodiscard]] ParseError makeError(TextView rawMessage, const SourceLocation &loc);

// 上游 ParseError 构造的 ParseNode 形态：按 node.loc 生成位置上下文，
// 缺 loc 时无位置信息。
[[nodiscard]] ParseError makeError(TextView rawMessage, const Node &node);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_PARSEERROR_H
