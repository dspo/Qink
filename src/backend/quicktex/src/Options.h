#ifndef STEER_BACKEND_QUICKTEX_SRC_OPTIONS_H
#define STEER_BACKEND_QUICKTEX_SRC_OPTIONS_H

// 移植自上游 Options.ts（MathML 路径所需子集，成员名随上游）。
//
// 上游 Options 对象不可变，变体经 .having*/.with* 生成新对象；这里为值语义，
// 各 helper 返回新 Options。fontMetrics() 返回按字号级的只读共享数据
// （FontMetrics.h 的 globalMetrics），无进程级可变状态。

#include <optional>
#include <string>

#include "quicktex/src/FontMetrics.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"

namespace quicktex {

struct TexOptions {
    // ---- 上游成员 ----
    Style style = kTextStyle;
    std::optional<Text> color;  // 上游 string | undefined
    int size = kBaseSize;       // 1..11（\tiny..\HUGE 的字号级）
    int textSize = kBaseSize;
    bool phantom = false;
    Text font;        // MathFont；空串 = 无
    Text fontFamily;  // TextFont；空串 = 无
    Text fontWeight;  // FontWeight；空串 = 无
    Text fontShape;   // FontShape；空串 = 无
    double sizeMultiplier = 1.0;
    double maxSize = INFINITY;
    double minRuleThickness = 0;

    // 上游 Options.BASESIZE。
    static constexpr int kBaseSize = 6;

    // 上游 buildTree 的 optionsFromSettings：displayMode 决定初始 style，
    // 其余取 Settings 值（本库的入口形态）。
    [[nodiscard]] static TexOptions fromSettings(bool displayMode, double settingsMaxSize,
                                                 double settingsMinRuleThickness);

    // 上游各 having*/with* helper（上游经 extend(Partial<OptionsData>) 实现；
    // 这里逐 helper 直接派生，语义与上游一致：sizeMultiplier 恒由最终 size
    // 推导）。
    [[nodiscard]] TexOptions havingStyle(Style newStyle) const;
    [[nodiscard]] TexOptions havingCrampedStyle() const;
    [[nodiscard]] TexOptions havingSize(int newSize) const;
    // 上游 havingBaseStyle(style?)：省略 style 时取 this.style.text()。
    [[nodiscard]] TexOptions havingBaseStyle(Style baseStyle) const;
    [[nodiscard]] TexOptions havingBaseStyle() const;
    // 去掉 \Huge 等字号效果、保留当前 style 级。
    [[nodiscard]] TexOptions havingBaseSizing() const;

    [[nodiscard]] TexOptions withColor(Text newColor) const;
    [[nodiscard]] TexOptions withPhantom() const;
    [[nodiscard]] TexOptions withFont(Text newFont) const;
    [[nodiscard]] TexOptions withTextFontFamily(Text newFontFamily) const;
    [[nodiscard]] TexOptions withTextFontWeight(Text newFontWeight) const;
    [[nodiscard]] TexOptions withTextFontShape(Text newFontShape) const;

    // 该字号级的字体度量（上游 getGlobalMetrics(size)，只读共享）。
    [[nodiscard]] const FontMetricsData &fontMetrics() const;

    // phantom 时返回 "transparent"，否则为当前 color（可为 nullopt）。
    [[nodiscard]] std::optional<Text> getColor() const;
};

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_OPTIONS_H
