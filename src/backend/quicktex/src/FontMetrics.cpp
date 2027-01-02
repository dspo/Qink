#include "FontMetrics.h"

// 移植自上游 fontMetrics.ts。sigmasAndXis 与 extraCharacterMap 是上游源码
// 内的数据（不在 tables/ 生成表契约里），随本文件逐项照搬。

#include <string_view>

#include "quicktex/src/Unicode.h"

namespace quicktex {

namespace {

// 上游 sigmasAndXis：三档字号级（10pt / 7pt / 5pt）各一列。
struct SigmaRow {
    std::string_view name;
    double values[3];
};

constexpr SigmaRow kSigmasAndXis[] = {
    {"slant", {0.250, 0.250, 0.250}},                // sigma1
    {"space", {0.000, 0.000, 0.000}},                // sigma2
    {"stretch", {0.000, 0.000, 0.000}},              // sigma3
    {"shrink", {0.000, 0.000, 0.000}},               // sigma4
    {"xHeight", {0.431, 0.431, 0.431}},              // sigma5
    {"quad", {1.000, 1.171, 1.472}},                 // sigma6
    {"extraSpace", {0.000, 0.000, 0.000}},           // sigma7
    {"num1", {0.677, 0.732, 0.925}},                 // sigma8
    {"num2", {0.394, 0.384, 0.387}},                 // sigma9
    {"num3", {0.444, 0.471, 0.504}},                 // sigma10
    {"denom1", {0.686, 0.752, 1.025}},               // sigma11
    {"denom2", {0.345, 0.344, 0.532}},               // sigma12
    {"sup1", {0.413, 0.503, 0.504}},                 // sigma13
    {"sup2", {0.363, 0.431, 0.404}},                 // sigma14
    {"sup3", {0.289, 0.286, 0.294}},                 // sigma15
    {"sub1", {0.150, 0.143, 0.200}},                 // sigma16
    {"sub2", {0.247, 0.286, 0.400}},                 // sigma17
    {"supDrop", {0.386, 0.353, 0.494}},              // sigma18
    {"subDrop", {0.050, 0.071, 0.100}},              // sigma19
    {"delim1", {2.390, 1.700, 1.980}},               // sigma20
    {"delim2", {1.010, 1.157, 1.420}},               // sigma21
    {"axisHeight", {0.250, 0.250, 0.250}},           // sigma22
    {"defaultRuleThickness", {0.04, 0.049, 0.049}},  // xi8; cmex7: 0.049
    {"bigOpSpacing1", {0.111, 0.111, 0.111}},        // xi9
    {"bigOpSpacing2", {0.166, 0.166, 0.166}},        // xi10
    {"bigOpSpacing3", {0.2, 0.2, 0.2}},              // xi11
    {"bigOpSpacing4", {0.6, 0.611, 0.611}},          // xi12; cmex7: 0.611
    {"bigOpSpacing5", {0.1, 0.143, 0.143}},          // xi13; cmex7: 0.143
    {"sqrtRuleThickness", {0.04, 0.04, 0.04}},
    {"ptPerEm", {10.0, 10.0, 10.0}},
    {"doubleRuleSep", {0.2, 0.2, 0.2}},
    {"arrayRuleWidth", {0.04, 0.04, 0.04}},
    {"fboxsep", {0.3, 0.3, 0.3}},
    {"fboxrule", {0.04, 0.04, 0.04}},
};

constexpr FontMetricsData buildMetrics(const int sizeIndex) {
    FontMetricsData metrics{};
    metrics.cssEmPerMu = kSigmasAndXis[5].values[sizeIndex] / 18.0;  // quad / 18，上游同序
    // 按上游 FontMetricsData 的成员序填入（名字与 kSigmasAndXis 一一对应）。
    metrics.slant = kSigmasAndXis[0].values[sizeIndex];
    metrics.space = kSigmasAndXis[1].values[sizeIndex];
    metrics.stretch = kSigmasAndXis[2].values[sizeIndex];
    metrics.shrink = kSigmasAndXis[3].values[sizeIndex];
    metrics.xHeight = kSigmasAndXis[4].values[sizeIndex];
    metrics.quad = kSigmasAndXis[5].values[sizeIndex];
    metrics.extraSpace = kSigmasAndXis[6].values[sizeIndex];
    metrics.num1 = kSigmasAndXis[7].values[sizeIndex];
    metrics.num2 = kSigmasAndXis[8].values[sizeIndex];
    metrics.num3 = kSigmasAndXis[9].values[sizeIndex];
    metrics.denom1 = kSigmasAndXis[10].values[sizeIndex];
    metrics.denom2 = kSigmasAndXis[11].values[sizeIndex];
    metrics.sup1 = kSigmasAndXis[12].values[sizeIndex];
    metrics.sup2 = kSigmasAndXis[13].values[sizeIndex];
    metrics.sup3 = kSigmasAndXis[14].values[sizeIndex];
    metrics.sub1 = kSigmasAndXis[15].values[sizeIndex];
    metrics.sub2 = kSigmasAndXis[16].values[sizeIndex];
    metrics.supDrop = kSigmasAndXis[17].values[sizeIndex];
    metrics.subDrop = kSigmasAndXis[18].values[sizeIndex];
    metrics.delim1 = kSigmasAndXis[19].values[sizeIndex];
    metrics.delim2 = kSigmasAndXis[20].values[sizeIndex];
    metrics.axisHeight = kSigmasAndXis[21].values[sizeIndex];
    metrics.defaultRuleThickness = kSigmasAndXis[22].values[sizeIndex];
    metrics.bigOpSpacing1 = kSigmasAndXis[23].values[sizeIndex];
    metrics.bigOpSpacing2 = kSigmasAndXis[24].values[sizeIndex];
    metrics.bigOpSpacing3 = kSigmasAndXis[25].values[sizeIndex];
    metrics.bigOpSpacing4 = kSigmasAndXis[26].values[sizeIndex];
    metrics.bigOpSpacing5 = kSigmasAndXis[27].values[sizeIndex];
    metrics.sqrtRuleThickness = kSigmasAndXis[28].values[sizeIndex];
    metrics.ptPerEm = kSigmasAndXis[29].values[sizeIndex];
    metrics.doubleRuleSep = kSigmasAndXis[30].values[sizeIndex];
    metrics.arrayRuleWidth = kSigmasAndXis[31].values[sizeIndex];
    metrics.fboxsep = kSigmasAndXis[32].values[sizeIndex];
    metrics.fboxrule = kSigmasAndXis[33].values[sizeIndex];
    return metrics;
}

// 上游 getGlobalMetrics 的按级缓存：构建一次后只读（函数局部静态，
// 线程安全初始化）。
const FontMetricsData &metricsForSizeIndex(const int sizeIndex) {
    static const FontMetricsData kMetrics[3] = {buildMetrics(0), buildMetrics(1), buildMetrics(2)};
    return kMetrics[static_cast<std::size_t>(sizeIndex)];
}

// 上游 extraCharacterMap：无度数字符到拉丁/西里尔近似字符的映射。
struct ExtraCharacter {
    char32_t from;
    char32_t to;
};

constexpr ExtraCharacter kExtraCharacterMap[] = {
    // Latin-1
    {0x00C5, 'A'},  // Å
    {0x00D0, 'D'},  // Ð
    {0x00DE, 'o'},  // Þ
    {0x00E5, 'a'},  // å
    {0x00F0, 'd'},  // ð
    {0x00FE, 'o'},  // þ
    // Cyrillic
    {0x0410, 'A'},
    {0x0411, 'B'},
    {0x0412, 'B'},
    {0x0413, 'F'},
    {0x0414, 'A'},
    {0x0415, 'E'},
    {0x0416, 'K'},
    {0x0417, '3'},
    {0x0418, 'N'},
    {0x0419, 'N'},
    {0x041A, 'K'},
    {0x041B, 'N'},
    {0x041C, 'M'},
    {0x041D, 'H'},
    {0x041E, 'O'},
    {0x041F, 'N'},
    {0x0420, 'P'},
    {0x0421, 'C'},
    {0x0422, 'T'},
    {0x0423, 'y'},
    {0x0424, 'O'},
    {0x0425, 'X'},
    {0x0426, 'U'},
    {0x0427, 'h'},
    {0x0428, 'W'},
    {0x0429, 'W'},
    {0x042A, 'B'},
    {0x042B, 'X'},
    {0x042C, 'B'},
    {0x042D, '3'},
    {0x042E, 'X'},
    {0x042F, 'R'},
    {0x0430, 'a'},
    {0x0431, 'b'},
    {0x0432, 'a'},
    {0x0433, 'r'},
    {0x0434, 'y'},
    {0x0435, 'e'},
    {0x0436, 'm'},
    {0x0437, 'e'},
    {0x0438, 'n'},
    {0x0439, 'n'},
    {0x043A, 'n'},
    {0x043B, 'n'},
    {0x043C, 'm'},
    {0x043D, 'n'},
    {0x043E, 'o'},
    {0x043F, 'n'},
    {0x0440, 'p'},
    {0x0441, 'c'},
    {0x0442, 'o'},
    {0x0443, 'y'},
    {0x0444, 'b'},
    {0x0445, 'x'},
    {0x0446, 'n'},
    {0x0447, 'n'},
    {0x0448, 'w'},
    {0x0449, 'w'},
    {0x044A, 'a'},
    {0x044B, 'm'},
    {0x044C, 'a'},
    {0x044D, 'e'},
    {0x044E, 'm'},
    {0x044F, 'r'},
};

// 在 tables::fontMetrics() 里找指定字体的条目集；未知字体返回空 span。
std::span<const tables::FontMetricEntry> entriesForFont(const TextView font) {
    for (const tables::FontMetrics &metrics : tables::fontMetrics()) {
        if (metrics.font == font) return metrics.entries;
    }
    return {};
}

// 按码元值在升序条目中二分查找。
const tables::CharacterMetrics *lookupMetrics(
    const std::span<const tables::FontMetricEntry> entries, const std::uint32_t code) {
    std::size_t low = 0;
    std::size_t high = entries.size();
    while (low < high) {
        const std::size_t mid = low + (high - low) / 2;
        if (entries[mid].code < code) {
            low = mid + 1;
        } else if (entries[mid].code > code) {
            high = mid;
        } else {
            return &entries[mid].metrics;
        }
    }
    return nullptr;
}

}  // namespace

const FontMetricsData &globalMetrics(const int size) {
    const int sizeIndex = size >= 5 ? 0 : (size >= 3 ? 1 : 2);
    return metricsForSizeIndex(sizeIndex);
}

const tables::CharacterMetrics *getCharacterMetrics(const TextView character, const TextView font,
                                                    const Mode mode) {
    const std::span<const tables::FontMetricEntry> entries = entriesForFont(font);
    if (entries.empty() || character.empty()) return nullptr;  // 上游抛内部 Error；字体集合封闭

    // 上游 character.charCodeAt(0)：取首码元（键均为 BMP 字符）。
    std::uint32_t ch = static_cast<std::uint32_t>(character[0]);
    const tables::CharacterMetrics *metrics = lookupMetrics(entries, ch);

    if (metrics == nullptr) {
        for (const ExtraCharacter &extra : kExtraCharacterMap) {
            if (extra.from == static_cast<char32_t>(ch)) {
                ch = static_cast<std::uint32_t>(extra.to);
                metrics = lookupMetrics(entries, ch);
                break;
            }
        }
    }

    if (metrics == nullptr && mode == Mode::Textual) {
        // 无度数的支持脚本（如 CJK）在 text 模式按 'M' 的度量兜底。
        if (supportedCodepoint(static_cast<char32_t>(ch))) {
            metrics = lookupMetrics(entries, 77);  // 'M'
        }
    }
    return metrics;
}

}  // namespace quicktex
