#ifndef STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_OPERATORNAME_H
#define STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_OPERATORNAME_H

// op / operatorname / supsub 三个登记文件的跨文件共用件。
//
// op.ts 与 operatorname.ts 的 mathmlBuilder 以同一形态收尾：算子标识符
// <mi>…</mi> 后接 <mo>&ApplyFunction;</mo>（U+2061）；base 处于 supsub 之下
// （parentIsSupSub）时包一层 <mrow>，否则为 DocumentFragment。本头把它暴露
// 给 op.cpp（定义在 operatorname.cpp，与上游文件的归属一致）。

#include <expected>

#include "quicktex/src/ParseError.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex::functiondetail {

// identifier + <mo>&ApplyFunction;</mo>；parentIsSupSub 时包 <mrow>，
// 否则 DocumentFragment。
[[nodiscard]] std::expected<mathml::MathmlChild, ParseError> makeOperatorApplication(
    mathml::MathNode identifier, bool parentIsSupSub);

}  // namespace quicktex::functiondetail

#endif  // STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_OPERATORNAME_H
