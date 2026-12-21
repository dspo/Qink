#include "Unicode.h"

#include <algorithm>

#include "quicktex/tables/Tables.h"

// 移植自上游 unicodeScripts.ts、unicodeSupOrSub.ts、atoms.ts。码点区段与
// subsAndSups 两张数据表由生成器产出（tables/Tables.h），这里只做查找：
// subsAndSups 按 ch 升序并附 isSub 列（unicodeSubRegEx 的集合恰为全部下标
// 条目），二分查找同时服务两个查询。

namespace quicktex {

namespace {

const tables::SubSupEntry *findSubSup(const TextView text) {
    if (text.empty()) return nullptr;
    const std::span<const tables::SubSupEntry> entries = tables::subsAndSups();
    const char32_t key = text[0];
    const auto it = std::lower_bound(
        entries.begin(), entries.end(), key,
        [](const tables::SubSupEntry &entry, const char32_t ch) { return entry.ch < ch; });
    return it != entries.end() && it->ch == key ? &*it : nullptr;
}

// 上游 atoms.ts 的 atomList。
constexpr TextView kAtomList[] = {
    u"bin", u"close", u"inner", u"open", u"punct", u"rel",
};

}  // namespace

bool supportedCodepoint(const char32_t codepoint) {
    return std::ranges::any_of(tables::scriptBlocks(), [codepoint](const tables::ScriptBlock &b) {
        return codepoint >= b.from && codepoint <= b.to;
    });
}

bool isUnicodeSub(const TextView text) {
    const tables::SubSupEntry *entry = findSubSup(text);
    return entry != nullptr && entry->isSub;
}

TextView unicodeSubSup(const TextView text) {
    const tables::SubSupEntry *entry = findSubSup(text);
    return entry != nullptr ? entry->value : TextView();
}

bool isAtom(const TextView value) {
    return std::ranges::any_of(kAtomList, [value](const TextView atom) { return value == atom; });
}

}  // namespace quicktex
