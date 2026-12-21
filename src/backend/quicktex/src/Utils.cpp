#include "Utils.h"

// 移植自上游 utils.ts（MIT，见 LICENSE）：getBaseElem / isCharacterBox。

namespace quicktex {

namespace {

// 指针形态实现（按 const 引用形参返回引用会触发
// bugprone-return-const-ref-from-parameter；公开接口保持上游的引用形态）。
const Node *baseElemOf(const Node *group) {
    if (const OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(group)) {
        if (ordgroup->body.size() == 1) return baseElemOf(ordgroup->body.front().get());
        return group;
    }
    if (const ColorNode *color = nodeAs<ColorNode>(group)) {
        if (color->body.size() == 1) return baseElemOf(color->body.front().get());
        return group;
    }
    if (const FontNode *font = nodeAs<FontNode>(group)) {
        return baseElemOf(font->body.get());
    }
    return group;
}

}  // namespace

const Node &getBaseElem(const Node &group) { return *baseElemOf(&group); }

bool isCharacterBox(const Node &group) {
    const Node &base = *baseElemOf(&group);
    return isNode<MathOrdNode>(&base) || isNode<TextOrdNode>(&base) || isNode<AtomNode>(&base);
}

}  // namespace quicktex
