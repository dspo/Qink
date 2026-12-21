#ifndef STEER_BACKEND_QUICKTEX_SRC_SYMBOLS_H
#define STEER_BACKEND_QUICKTEX_SRC_SYMBOLS_H

// 移植自上游 symbols.ts 的查找层：符号数据来自 quicktex::tables
// （mathSymbols()/textSymbols() 生成表），本文件只建只读索引。

#include "quicktex/QuickTex.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/tables/Tables.h"

namespace quicktex {

// 上游 symbols[mode][name]；未命中返回 nullptr。
[[nodiscard]] const tables::SymbolDef *findSymbol(Mode mode, TextView name);

// 上游 extraLatin.includes(text)（"\u00d0\u00de\u00fe" 的子串判断；
// Parser 用它对已命中的符号 text 提示 strict 告警）。
[[nodiscard]] bool isExtraLatin(TextView text);

// 上游 ligatures（"--" "---" "``" "''"，Parser.formLigatures 与
// buildMathML.makeText 使用）。
[[nodiscard]] bool isLigature(TextView text);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_SYMBOLS_H
