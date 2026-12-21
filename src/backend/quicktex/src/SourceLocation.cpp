#include "SourceLocation.h"

// 移植自上游 SourceLocation.ts。

namespace quicktex {

std::optional<SourceLocation> SourceLocation::range(const std::optional<SourceLocation> &first,
                                                    const std::optional<SourceLocation> &second) {
    if (!second.has_value()) {
        return first;
    }
    if (!first.has_value() || first->input.get() != second->input.get()) {
        return std::nullopt;
    }
    return SourceLocation{.input = first->input, .start = first->start, .end = second->end};
}

}  // namespace quicktex
