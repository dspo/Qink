#ifndef STEER_BACKEND_QUICKTEX_SRC_SOURCELOCATION_H
#define STEER_BACKEND_QUICKTEX_SRC_SOURCELOCATION_H

// 移植自上游 SourceLocation.ts：词法/解析位置信息（错误报告用）。
//
// 上游 loc 引用 lexer 对象（JS 靠 GC 保活）；这里直接持有输入文本的
// shared_ptr，语义等价且免除生命周期问题（README「错误与位置」）。
// lexer 身份比较退化为输入文本指针比较：每个 Lexer 各自持有一份 Text。

#include <memory>
#include <optional>

#include "quicktex/src/Text.h"

namespace quicktex {

struct SourceLocation {
    // 产生该位置的输入文本（上游 loc.lexer.input）
    std::shared_ptr<const Text> input;
    int start = 0;  // 0 起、含
    int end = 0;    // 0 起、不含

    // 上游 SourceLocation.range：只给 first → 原样返回（无则 nullopt）；
    // 两侧都有且来自同一输入 → 合并 [first.start, second.end)；否则 nullopt。
    [[nodiscard]] static std::optional<SourceLocation> range(
        const std::optional<SourceLocation> &first, const std::optional<SourceLocation> &second);
};

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_SOURCELOCATION_H
