#ifndef STEER_BACKEND_QUICKTEX_SRC_ENVIRONMENTS_CD_H
#define STEER_BACKEND_QUICKTEX_SRC_ENVIRONMENTS_CD_H

// environments/array.ts 与 environments/cd.ts 的跨文件共用件。
//
// array.ts 的 {CD} 环境 handler 调 cd.ts 导出的 parseCD；与上游归属一致，
// parseCD 定义在 cd.cpp，经本头暴露给 array.cpp。

#include <expected>

#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"

namespace quicktex {

// 上游 environments/cd.ts 的 parseCD(parser)：解析 {CD} 环境体为 array 节点。
[[nodiscard]] std::expected<NodePtr, ParseError> parseCD(Parser &parser);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_ENVIRONMENTS_CD_H
