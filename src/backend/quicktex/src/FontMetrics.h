#ifndef STEER_BACKEND_QUICKTEX_SRC_FONTMETRICS_H
#define STEER_BACKEND_QUICKTEX_SRC_FONTMETRICS_H

// 移植自上游 fontMetrics.ts：字号级全局度量（sigmasAndXis）与
// getCharacterMetrics（逐字符度量，数据来自 quicktex::tables）。

#include "quicktex/QuickTex.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/tables/Tables.h"

namespace quicktex {

// 上游 FontMetrics（types/fonts.ts 的 FontMetrics = cssEmPerMu + 各 sigma/xi），
// 按 TeX 三档字号级各存一份（cmsy10 / cmsy7 / cmsy5 参数）。
struct FontMetricsData {
    double cssEmPerMu;
    double slant;
    double space;
    double stretch;
    double shrink;
    double xHeight;
    double quad;
    double extraSpace;
    double num1;
    double num2;
    double num3;
    double denom1;
    double denom2;
    double sup1;
    double sup2;
    double sup3;
    double sub1;
    double sub2;
    double supDrop;
    double subDrop;
    double delim1;
    double delim2;
    double axisHeight;
    double defaultRuleThickness;
    double bigOpSpacing1;
    double bigOpSpacing2;
    double bigOpSpacing3;
    double bigOpSpacing4;
    double bigOpSpacing5;
    double sqrtRuleThickness;
    double ptPerEm;
    double doubleRuleSep;
    double arrayRuleWidth;
    double fboxsep;
    double fboxrule;
};

// 上游 getGlobalMetrics(size)：size ≥ 5 → 0，size ≥ 3 → 1，否则 2。
// 返回只读共享数据，任意线程可并发读。
[[nodiscard]] const FontMetricsData &globalMetrics(int size);

// 上游 getCharacterMetrics(character, font, mode)：先按首码元查表，未命中
// 走 extraCharacterMap 近似，text 模式再按支持脚本回退到 'M' 的度量；
// 均未命中返回 nullptr（上游返回 undefined）。未知字体也返回 nullptr
// （上游抛内部 Error；字体集合由上游封闭，见 README「错误与位置」）。
[[nodiscard]] const tables::CharacterMetrics *getCharacterMetrics(TextView character, TextView font,
                                                                  Mode mode);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_FONTMETRICS_H
