#ifndef STEER_BACKEND_QUICKTEX_SRC_UTILS_H
#define STEER_BACKEND_QUICKTEX_SRC_UTILS_H

// 移植自上游 utils.ts（MathML 路径所需的节点侧辅助）。
//
// utils.ts 的 escape / Number::toString 等字符串原语已在 src/Text.* 落位
//（见 Text.h「上游 utils.ts」一节）；这里收的是依赖解析节点的两个导出。

#include "quicktex/src/Nodes.h"

namespace quicktex {

// 上游 utils.ts getBaseElem：抽出 ordgroup / color 的单元素体与 font 的内层。
[[nodiscard]] const Node &getBaseElem(const Node &group);

// 上游 utils.ts isCharacterBox：最内层节点是否 mathord / textord / atom。
[[nodiscard]] bool isCharacterBox(const Node &group);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_UTILS_H
