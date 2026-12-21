#ifndef STEER_BACKEND_QUICKTEX_SRC_UNICODE_H
#define STEER_BACKEND_QUICKTEX_SRC_UNICODE_H

// 移植自上游 unicodeScripts.ts、unicodeSupOrSub.ts 与 atoms.ts。
// 区段表与上下标映射表逐项照搬上游源码。

#include <optional>

#include "quicktex/src/Text.h"

namespace quicktex {

// ---- unicodeScripts.ts ----

// 上游 supportedCodepoint：码点是否落在 \text 支持的脚本区段内。
[[nodiscard]] bool supportedCodepoint(char32_t codepoint);

// ---- unicodeSupOrSub.ts ----

// 上游 unicodeSubRegEx（^[下标字符集]）：text 首字符是否为 Unicode 下标字符。
[[nodiscard]] bool isUnicodeSub(TextView text);

// 上游 uSubsAndSups[text]：上下标字符 → 对应 ASCII/希腊字符；
// 无映射时返回空 view。
[[nodiscard]] TextView unicodeSubSup(TextView text);

// ---- atoms.ts ----

// 上游 isAtom：group 串是否为原子族（bin/close/inner/open/punct/rel）。
[[nodiscard]] bool isAtom(TextView value);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_UNICODE_H
