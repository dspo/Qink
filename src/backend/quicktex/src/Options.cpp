#include "Options.h"

// 移植自上游 Options.ts：sizeStyleMap / sizeMultipliers / sizeAtStyle 与
// 各 having*/with* helper，逐项对应（extend 的「拷贝+按 size 重推导乘数」
// 语义收进私有 derived()）。

namespace quicktex {

namespace {

// 每个字号级给出 [textsize, scriptsize, scriptscriptsize]（\normalsize=10pt）。
constexpr int kSizeStyleMap[11][3] = {
    {1, 1, 1},    // size1: [5, 5, 5]              \tiny
    {2, 1, 1},    // size2: [6, 5, 5]
    {3, 1, 1},    // size3: [7, 5, 5]              \scriptsize
    {4, 2, 1},    // size4: [8, 6, 5]              \footnotesize
    {5, 2, 1},    // size5: [9, 6, 5]              \small
    {6, 3, 1},    // size6: [10, 7, 5]             \normalsize
    {7, 4, 2},    // size7: [12, 8, 6]             \large
    {8, 6, 3},    // size8: [14.4, 10, 7]          \Large
    {9, 7, 6},    // size9: [17.28, 12, 10]        \LARGE
    {10, 8, 7},   // size10: [20.74, 14.4, 12]     \huge
    {11, 10, 9},  // size11: [24.88, 20.74, 17.28] \HUGE
};

constexpr double kSizeMultipliers[11] = {
    0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.2, 1.44, 1.728, 2.074, 2.488,
};

constexpr double sizeMultiplierAt(const int size) {
    return kSizeMultipliers[static_cast<std::size_t>(size) - 1];
}

int sizeAtStyle(const int size, const Style style) {
    return styleSize(style) < 2 ? size
                                : kSizeStyleMap[static_cast<std::size_t>(size) - 1]
                                               [static_cast<std::size_t>(styleSize(style)) - 1];
}

}  // namespace

TexOptions TexOptions::fromSettings(const bool displayMode, const double settingsMaxSize,
                                    const double settingsMinRuleThickness) {
    TexOptions options;
    options.style = displayMode ? kDisplayStyle : kTextStyle;
    options.maxSize = settingsMaxSize;
    options.minRuleThickness = settingsMinRuleThickness;
    options.sizeMultiplier = sizeMultiplierAt(options.size);
    return options;
}

TexOptions TexOptions::havingStyle(const Style newStyle) const {
    if (style == newStyle) return *this;
    TexOptions next = *this;
    next.style = newStyle;
    next.size = sizeAtStyle(textSize, newStyle);
    next.sizeMultiplier = sizeMultiplierAt(next.size);
    return next;
}

TexOptions TexOptions::havingCrampedStyle() const { return havingStyle(styleCramp(style)); }

TexOptions TexOptions::havingSize(const int newSize) const {
    if (size == newSize && textSize == newSize) return *this;
    TexOptions next = *this;
    next.style = styleText(style);
    next.size = newSize;
    next.textSize = newSize;
    next.sizeMultiplier = sizeMultiplierAt(next.size);
    return next;
}

TexOptions TexOptions::havingBaseStyle(const Style baseStyle) const {
    const int wantSize = sizeAtStyle(kBaseSize, baseStyle);
    if (size == wantSize && textSize == kBaseSize && style == baseStyle) return *this;
    TexOptions next = *this;
    next.style = baseStyle;
    next.size = wantSize;
    next.sizeMultiplier = sizeMultiplierAt(next.size);
    return next;
}

TexOptions TexOptions::havingBaseStyle() const { return havingBaseStyle(styleText(style)); }

TexOptions TexOptions::havingBaseSizing() const {
    int newSize = 0;
    switch (styleId(style)) {
        case 4:
        case 5:
            newSize = 3;  // scriptstyle 下的 normalsize
            break;
        case 6:
        case 7:
            newSize = 1;  // scriptscriptstyle 下的 normalsize
            break;
        default:
            newSize = 6;  // text/displaystyle 下的 normalsize
    }
    TexOptions next = *this;
    next.style = styleText(style);
    next.size = newSize;
    next.sizeMultiplier = sizeMultiplierAt(next.size);
    return next;
}

TexOptions TexOptions::withColor(Text newColor) const {
    TexOptions next = *this;
    next.color = std::move(newColor);
    return next;
}

TexOptions TexOptions::withPhantom() const {
    TexOptions next = *this;
    next.phantom = true;
    return next;
}

TexOptions TexOptions::withFont(Text newFont) const {
    TexOptions next = *this;
    next.font = std::move(newFont);
    return next;
}

TexOptions TexOptions::withTextFontFamily(Text newFontFamily) const {
    TexOptions next = *this;
    next.font = Text();
    next.fontFamily = std::move(newFontFamily);
    return next;
}

TexOptions TexOptions::withTextFontWeight(Text newFontWeight) const {
    TexOptions next = *this;
    next.font = Text();
    next.fontWeight = std::move(newFontWeight);
    return next;
}

TexOptions TexOptions::withTextFontShape(Text newFontShape) const {
    TexOptions next = *this;
    next.font = Text();
    next.fontShape = std::move(newFontShape);
    return next;
}

const FontMetricsData &TexOptions::fontMetrics() const { return globalMetrics(size); }

std::optional<Text> TexOptions::getColor() const {
    if (phantom) return Text(u"transparent");
    return color;
}

}  // namespace quicktex
