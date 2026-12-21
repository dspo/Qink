#include "Symbols.h"

#include <algorithm>

// 移植自上游 symbols.ts 的查找层。生成表按 name 升序、键唯一
// （tables/Tables.h 契约），二分查找即可；表本身构建一次后只读。

namespace quicktex {

namespace {

std::span<const tables::SymbolEntry> symbolsForMode(const Mode mode) {
    return mode == Mode::Math ? tables::mathSymbols() : tables::textSymbols();
}

const tables::SymbolDef *binarySearch(const std::span<const tables::SymbolEntry> entries,
                                      const TextView name) {
    std::size_t low = 0;
    std::size_t high = entries.size();
    while (low < high) {
        const std::size_t mid = low + (high - low) / 2;
        if (entries[mid].name < name) {
            low = mid + 1;
        } else if (entries[mid].name > name) {
            high = mid;
        } else {
            return &entries[mid].def;
        }
    }
    return nullptr;
}

// 上游 extraLatin = "\u00d0\u00de\u00fe"。
constexpr TextView kExtraLatin = u"\u00d0\u00de\u00fe";

// 上游 ligatures 表（symbols.ts 导出）。
constexpr TextView kLigatures[] = {
    u"--",
    u"---",
    u"``",
    u"''",
};

}  // namespace

const tables::SymbolDef *findSymbol(const Mode mode, const TextView name) {
    return binarySearch(symbolsForMode(mode), name);
}

bool isExtraLatin(const TextView text) {
    // 上游 String.includes：子串判断。
    return kExtraLatin.contains(text);
}

bool isLigature(const TextView text) {
    return std::ranges::any_of(kLigatures,
                               [text](const TextView ligature) { return text == ligature; });
}

}  // namespace quicktex
