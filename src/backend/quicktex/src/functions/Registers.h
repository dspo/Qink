#ifndef STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_REGISTERS_H
#define STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_REGISTERS_H

// 上游 functions.ts / environments.ts 的 import 顺序清单：每个上游文件对应
// 一个 registerXxx(Registry&)，内容即该文件全部 defineFunction /
// defineFunctionBuilders / defineEnvironment 调用，实现分布在
// src/functions/*.cpp 与 src/environments/*.cpp。
// functions.ts 中间插入的 environments/cd 也按其位置排列。
//
// 声明先行：builtinRegistry() 按 import 顺序调用，后注册覆盖先注册的语义
// 随顺序保留（README「注册表」）。

#include "quicktex/src/Function.h"

namespace quicktex {

// 上游 functions.ts 的 import 序（environments/cd.ts 按其位置在列）。
void registerAccent(Registry &registry);
void registerAccentunder(Registry &registry);
void registerArrow(Registry &registry);
void registerPmb(Registry &registry);
void registerCd(Registry &registry);  // environments/cd.ts
void registerChar(Registry &registry);
void registerColor(Registry &registry);
void registerCr(Registry &registry);
void registerDef(Registry &registry);
void registerDelimsizing(Registry &registry);
void registerEnclose(Registry &registry);
void registerEnvironment(Registry &registry);
void registerFont(Registry &registry);
void registerGenfrac(Registry &registry);
void registerHorizBrace(Registry &registry);
void registerHref(Registry &registry);
void registerHbox(Registry &registry);
void registerHtml(Registry &registry);
void registerHtmlmathml(Registry &registry);
void registerIncludegraphics(Registry &registry);
void registerKern(Registry &registry);
void registerLap(Registry &registry);
void registerMath(Registry &registry);
void registerMathchoice(Registry &registry);
void registerMclass(Registry &registry);
void registerOp(Registry &registry);
void registerOperatorname(Registry &registry);
void registerOrdgroup(Registry &registry);
void registerOverline(Registry &registry);
void registerPhantom(Registry &registry);
void registerRaisebox(Registry &registry);
void registerReflectbox(Registry &registry);
void registerRelax(Registry &registry);
void registerRule(Registry &registry);
void registerSizing(Registry &registry);
void registerSmash(Registry &registry);
void registerSqrt(Registry &registry);
void registerStyling(Registry &registry);
void registerSupsub(Registry &registry);
void registerSymbolsOp(Registry &registry);
void registerSymbolsOrd(Registry &registry);
void registerSymbolsSpacing(Registry &registry);
void registerTag(Registry &registry);
void registerText(Registry &registry);
void registerUnderline(Registry &registry);
void registerVcenter(Registry &registry);
void registerVerb(Registry &registry);

// 上游 environments.ts 的 import 序。
void registerArray(Registry &registry);

// 内置注册表：函数局部静态构建一次，之后只读、可并发查询。
[[nodiscard]] const Registry &builtinRegistry();

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_FUNCTIONS_REGISTERS_H
