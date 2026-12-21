#ifndef STEER_BACKEND_QUICKTEX_SRC_STRETCHY_H
#define STEER_BACKEND_QUICKTEX_SRC_STRETCHY_H

// 移植自上游 stretchy.ts（MIT，见 LICENSE）：可伸缩记号的 MathML 侧。
// HTML 侧（stretchySvg、katexImagesData、stretchyEnclose）不在移植范围。
// stretchyCodePoint 表由生成器产出（tables/Tables.h）。

#include "quicktex/src/Text.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex::mathml {

// 上游 stretchyMathML(label)：剥去恰好一个前导反斜杠后查表，产出
// <mo stretchy="true">。查表 miss 时上游把 undefined 交给 TextNode，
// toMarkup 输出字面量 "undefined"（如 \overlinesegment），照原样保留。
[[nodiscard]] MathNode stretchyMathml(TextView label);

}  // namespace quicktex::mathml

#endif  // STEER_BACKEND_QUICKTEX_SRC_STRETCHY_H
