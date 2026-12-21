#ifndef STEER_BACKEND_QUICKTEX_SRC_UNITS_H
#define STEER_BACKEND_QUICKTEX_SRC_UNITS_H

// 移植自上游 units.ts：单位合法性判定、尺寸换算（em）与 makeEm。

#include <expected>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"

namespace quicktex {

// 上游 validUnit(unit: string | Measurement)。
[[nodiscard]] bool validUnit(TextView unit);
[[nodiscard]] bool validUnit(const Measurement &measurement);

// 上游 calculateSize：把 size 节点换算成当前 style/scale 下的 CSS em 值，
// 结果被 options.maxSize 截断。单位非法时上游 throw ParseError("Invalid
// unit: '...'")，这里经 std::expected 返回（README「错误与位置」）。
[[nodiscard]] std::expected<double, ParseError> calculateSize(const Measurement &sizeValue,
                                                              const TexOptions &options);

// 上游 makeEm：四舍五入到 1/10000 em 后接 "em"（JS toFixed(4) 进位规则：
// 恰好居中时取较大的 n）。
[[nodiscard]] Text makeEm(double n);

// ASCII 串（jsNumberToString 的输出）→ Text：逐码元搬运，无失败面。
[[nodiscard]] Text asciiToText(const std::string &ascii);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_UNITS_H
