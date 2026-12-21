#ifndef STEER_BACKEND_QUICKTEX_SRC_MATHML_MATHMLTREE_H
#define STEER_BACKEND_QUICKTEX_SRC_MATHML_MATHMLTREE_H

// 移植自上游 mathMLTree.ts 与 tree.ts（MathDomNode 部分）。
//
// 上游 MathDomNode 是多态基类（MathNode/TextNode/SpaceNode/DocumentFragment）；
// 这里的 MathmlChild 用值语义递归 variant 承载同一四型集合（递归经
// vector<未完成类型> 成员，标准允许，MathmlChild 在四型之后补全），无
// 虚分发、无 RTTI。MathDomNode 保留为其别名，README 契约词汇不变。
//
// 序列化严格照 mathMLTree.ts 的 toMarkup()（含 ` class ="…"` 的空格怪癖与
// createClass 的空 class 过滤）；toNode()（DOM 化）不在移植范围。

#include <optional>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Text.h"

namespace quicktex::mathml {

// 上游 MathNodeType。
enum class MathNodeType : std::uint8_t {
    Math,
    Annotation,
    Semantics,
    Mtext,
    Mn,
    Mo,
    Mi,
    Mspace,
    Mover,
    Munder,
    Munderover,
    Msup,
    Msub,
    Msubsup,
    Mfrac,
    Mroot,
    Msqrt,
    Mtable,
    Mtr,
    Mtd,
    Mlabeledtr,
    Mrow,
    Menclose,
    Mstyle,
    Mpadded,
    Mphantom,
    Mglyph,
};

// 上游 type 字符串（"math" … "mglyph"）。
[[nodiscard]] std::string_view mathNodeTypeName(MathNodeType type);

// 上游 domTree.createClass：过滤空 class 后以空格连接。
[[nodiscard]] Text createClass(const std::vector<Text> &classes);

struct MathNode;
struct TextNode;
struct SpaceNode;
struct DocumentFragment;
struct MathmlChild;

// 一般 MathML 节点：类型 + 有序属性（setAttribute 原位替换）+ class 列表 +
// 子节点（插入序即输出序）。
struct MathNode {
    MathNodeType type = MathNodeType::Mrow;
    std::vector<std::pair<Text, Text>> attributes;
    std::vector<Text> classes;
    std::vector<MathmlChild> children;

    MathNode() = default;
    // 上游 new MathNode(type, children?, classes?)。（children/classes 分成
    // 两个重载：递归类型的 by-value 形参不能带 {} 缺省实参——那会在
    // MathmlChild 尚未补全处实例化 vector 的析构。）
    explicit MathNode(MathNodeType nodeType);
    MathNode(MathNodeType nodeType, std::vector<MathmlChild> nodeChildren,
             std::vector<Text> nodeClasses = {});

    // 上游 setAttribute：已存在时原位替换值（保持首次插入的位置）。
    void setAttribute(Text name, Text value);
    // 上游 getAttribute：缺失时 nullopt（上游 undefined）。
    [[nodiscard]] std::optional<TextView> getAttribute(TextView name) const;

    void addClass(Text className);

    [[nodiscard]] Text toText() const;
    [[nodiscard]] Text toMarkup() const;
};

// 文本叶子；toMarkup = escapeMarkup(toText())。
struct TextNode {
    Text text;
    [[nodiscard]] Text toText() const;
    [[nodiscard]] Text toMarkup() const;
};

// 宽度空白：能映射到 Unicode 空格字符时输出 <mtext>，否则 <mspace width=…/>。
struct SpaceNode {
    double width = 0;
    std::optional<Text> character;  // 上游 string | null
    explicit SpaceNode(double nodeWidth);
    [[nodiscard]] Text toText() const;
    [[nodiscard]] Text toMarkup() const;
};

// 上游 tree.ts DocumentFragment：无自身表现，子节点输出直接拼接。
struct DocumentFragment {
    std::vector<MathmlChild> children;
    [[nodiscard]] Text toText() const;
    [[nodiscard]] Text toMarkup() const;
};

// 上游 MathDomNode 的值语义承载；MathNode/DocumentFragment 的 children 即它。
struct MathmlChild {
    std::variant<MathNode, TextNode, SpaceNode, DocumentFragment> value;
};

using MathDomNode = MathmlChild;

[[nodiscard]] Text toMarkup(const MathmlChild &child);
[[nodiscard]] Text toText(const MathmlChild &child);

// 转换为公开 API 的 UTF-8 结构树（QuickTex.h）。DocumentFragment 不产生
// 对应元素（子节点上提，与 toMarkup 的拼接语义一致）；带 character 的
// SpaceNode 输出 <mtext>；MathNode 的 classes 折叠为排在最后的 "class"
// 属性（与 toMarkup 的属性顺序一致）。
[[nodiscard]] MathmlElement toMathmlElement(const MathNode &node);

}  // namespace quicktex::mathml

#endif  // STEER_BACKEND_QUICKTEX_SRC_MATHML_MATHMLTREE_H
