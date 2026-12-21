#include "Units.h"

// 移植自上游 units.ts。ptPerUnit / relativeUnit 逐项照搬。

#include <algorithm>
#include <cmath>

#include "quicktex/src/ParseError.h"

namespace quicktex {

namespace {

// 每个*绝对* TeX 单位对应的 TeX pt 数（乘法换算到 pt，再除 ptPerEm 得 em）。
struct PtPerUnit {
    TextView unit;
    double value;
};

constexpr PtPerUnit kPtPerUnit[] = {
    {u"pt", 1.0},               // TeX point
    {u"mm", 7227.0 / 2540.0},   // millimeter
    {u"cm", 7227.0 / 254.0},    // centimeter
    {u"in", 72.27},             // inch
    {u"bp", 803.0 / 800.0},     // big (PostScript) points
    {u"pc", 12.0},              // pica
    {u"dd", 1238.0 / 1157.0},   // didot
    {u"cc", 14856.0 / 1157.0},  // cicero (12 didot)
    {u"nd", 685.0 / 642.0},     // new didot
    {u"nc", 1370.0 / 107.0},    // new cicero (12 new didot)
    {u"sp", 1.0 / 65536.0},     // scaled point (TeX's internal smallest unit)
    {u"px", 803.0 / 800.0},     // \pdfpxdimen defaults to 1 bp in pdfTeX and LuaTeX
};

const PtPerUnit *findPtPerUnit(const TextView unit) {
    for (const PtPerUnit &entry : kPtPerUnit) {
        if (unit == entry.unit) return &entry;
    }
    return nullptr;
}

}  // namespace

Text asciiToText(const std::string &ascii) { return Text(ascii.begin(), ascii.end()); }

bool validUnit(const TextView unit) {
    // 上游相对单位字典（"ex" 在后文重复出现，等价于并入相对单位）。
    if (unit == u"ex" || unit == u"em" || unit == u"mu") return true;
    return findPtPerUnit(unit) != nullptr;
}

bool validUnit(const Measurement &measurement) { return validUnit(measurement.unit); }

std::expected<double, ParseError> calculateSize(const Measurement &sizeValue,
                                                const TexOptions &options) {
    double scale = 0;
    const TextView unit = sizeValue.unit;
    if (const PtPerUnit *pt = findPtPerUnit(unit)) {
        // 绝对单位：单位 → pt → CSS em，再按字号级还原为绝对量。
        scale = pt->value / options.fontMetrics().ptPerEm / options.sizeMultiplier;
    } else if (unit == u"mu") {
        // mu 单位随 scriptstyle/scriptscriptstyle 缩放。
        scale = options.fontMetrics().cssEmPerMu;
    } else {
        // 其余相对单位恒相对当前字号的 *textstyle* 字体。
        const bool tight = styleIsTight(options.style);
        const TexOptions unitOptions =
            tight ? options.havingStyle(styleText(options.style)) : options;
        if (unit == u"ex") {
            scale = unitOptions.fontMetrics().xHeight;
        } else if (unit == u"em") {
            scale = unitOptions.fontMetrics().quad;
        } else {
            Text message = u"Invalid unit: '";
            message += unit;
            message += u"'";
            return std::unexpected(makeError(message));
        }
        if (tight) {
            scale *= unitOptions.sizeMultiplier / options.sizeMultiplier;
        }
    }
    return std::min(sizeValue.number * scale, options.maxSize);
}

Text makeEm(const double n) {
    // 上游 +n.toFixed(4) + "em"：toFixed 在 |n| ≥ 1e21 时直接退回 String(n)
    //（NaN/Infinity 同样原样转串），否则按十进制就近取 4 位小数（并列取较大
    // n，即 floor(x·10⁴ + 0.5)），再经 String() 的最短往返序列化。
    if (!(std::abs(n) < 1e21)) {
        return asciiToText(jsNumberToString(n)) + u"em";
    }
    const double scaled = std::floor(n * 10000.0 + 0.5);
    return asciiToText(jsNumberToString(scaled / 10000.0)) + u"em";
}

}  // namespace quicktex
