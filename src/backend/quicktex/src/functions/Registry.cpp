#include "quicktex/src/functions/Registers.h"

// 上游 functions.ts / environments.ts 的装配入口：按 import 顺序逐文件调用
// registerXxx；register 函数本体分布在 src/functions/*.cpp 与
// src/environments/*.cpp。

namespace quicktex {

const Registry &builtinRegistry() {
    static const Registry registry = [] {
        Registry built;
        registerAccent(built);
        registerAccentunder(built);
        registerArrow(built);
        registerPmb(built);
        registerCd(built);
        registerChar(built);
        registerColor(built);
        registerCr(built);
        registerDef(built);
        registerDelimsizing(built);
        registerEnclose(built);
        registerEnvironment(built);
        registerFont(built);
        registerGenfrac(built);
        registerHorizBrace(built);
        registerHref(built);
        registerHbox(built);
        registerHtml(built);
        registerHtmlmathml(built);
        registerIncludegraphics(built);
        registerKern(built);
        registerLap(built);
        registerMath(built);
        registerMathchoice(built);
        registerMclass(built);
        registerOp(built);
        registerOperatorname(built);
        registerOrdgroup(built);
        registerOverline(built);
        registerPhantom(built);
        registerRaisebox(built);
        registerReflectbox(built);
        registerRelax(built);
        registerRule(built);
        registerSizing(built);
        registerSmash(built);
        registerSqrt(built);
        registerStyling(built);
        registerSupsub(built);
        registerSymbolsOp(built);
        registerSymbolsOrd(built);
        registerSymbolsSpacing(built);
        registerTag(built);
        registerText(built);
        registerUnderline(built);
        registerVcenter(built);
        registerVerb(built);
        registerArray(built);
        return built;
    }();
    return registry;
}

}  // namespace quicktex
