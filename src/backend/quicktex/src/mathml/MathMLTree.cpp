#include "quicktex/src/mathml/MathMLTree.h"

// 移植自上游 mathMLTree.ts 与 tree.ts。序列化逐字节对应上游 toMarkup()
// （属性值过 escapeMarkup；class 属性写作 ` class ="…"`；createClass 过滤
// 空 class；SpaceNode 的 character 不转义）。

#include <cmath>
#include <type_traits>

#include "quicktex/src/Units.h"

namespace quicktex::mathml {

namespace {

using quicktex::Text;
using quicktex::TextView;

// 上游 SpaceNode 构造器：按宽度映射 Unicode 空格字符。
std::optional<Text> spaceCharacter(const double width) {
    if (width >= 0.05555 && width <= 0.05556) return Text(u"\u200a");      // &VeryThinSpace;
    if (width >= 0.1666 && width <= 0.1667) return Text(u"\u2009");        // &ThinSpace;
    if (width >= 0.2222 && width <= 0.2223) return Text(u"\u2005");        // &MediumSpace;
    if (width >= 0.2777 && width <= 0.2778) return Text(u"\u2005\u200a");  // &ThickSpace;
    if (width >= -0.05556 && width <= -0.05555)
        return Text(u"\u200a\u2063");  // &NegativeVeryThinSpace;
    if (width >= -0.1667 && width <= -0.1666) return Text(u"\u2009\u2063");  // &NegativeThinSpace;
    if (width >= -0.2223 && width <= -0.2222)
        return Text(u"\u205f\u2063");  // &NegativeMediumSpace;
    if (width >= -0.2778 && width <= -0.2777) return Text(u"\u2005\u2063");  // &NegativeThickSpace;
    return std::nullopt;
}

}  // namespace

std::string_view mathNodeTypeName(const MathNodeType type) {
    switch (type) {
        case MathNodeType::Math:
            return "math";
        case MathNodeType::Annotation:
            return "annotation";
        case MathNodeType::Semantics:
            return "semantics";
        case MathNodeType::Mtext:
            return "mtext";
        case MathNodeType::Mn:
            return "mn";
        case MathNodeType::Mo:
            return "mo";
        case MathNodeType::Mi:
            return "mi";
        case MathNodeType::Mspace:
            return "mspace";
        case MathNodeType::Mover:
            return "mover";
        case MathNodeType::Munder:
            return "munder";
        case MathNodeType::Munderover:
            return "munderover";
        case MathNodeType::Msup:
            return "msup";
        case MathNodeType::Msub:
            return "msub";
        case MathNodeType::Msubsup:
            return "msubsup";
        case MathNodeType::Mfrac:
            return "mfrac";
        case MathNodeType::Mroot:
            return "mroot";
        case MathNodeType::Msqrt:
            return "msqrt";
        case MathNodeType::Mtable:
            return "mtable";
        case MathNodeType::Mtr:
            return "mtr";
        case MathNodeType::Mtd:
            return "mtd";
        case MathNodeType::Mlabeledtr:
            return "mlabeledtr";
        case MathNodeType::Mrow:
            return "mrow";
        case MathNodeType::Menclose:
            return "menclose";
        case MathNodeType::Mstyle:
            return "mstyle";
        case MathNodeType::Mpadded:
            return "mpadded";
        case MathNodeType::Mphantom:
            return "mphantom";
        case MathNodeType::Mglyph:
            return "mglyph";
    }
    return "mrow";
}

Text createClass(const std::vector<Text> &classes) {
    Text out;
    for (const Text &className : classes) {
        if (className.empty()) continue;  // 上游 classes.filter(cls => cls)
        if (!out.empty()) out.push_back(u' ');
        out += className;
    }
    return out;
}

MathNode::MathNode(const MathNodeType nodeType) : type(nodeType) {}

MathNode::MathNode(const MathNodeType nodeType, std::vector<MathmlChild> nodeChildren,
                   std::vector<Text> nodeClasses)
    : type(nodeType), classes(std::move(nodeClasses)) {
    // 上游构造器把 children 形参原样接管；这里经 variant 值语义移动。
    children.reserve(nodeChildren.size());
    for (MathmlChild &child : nodeChildren) {
        children.push_back(std::move(child));
    }
}

void MathNode::setAttribute(Text name, Text value) {
    // 上游 attributes[name] = value：已存在时原位替换、保持插入序。
    for (auto &attribute : attributes) {
        if (attribute.first == name) {
            attribute.second = std::move(value);
            return;
        }
    }
    attributes.emplace_back(std::move(name), std::move(value));
}

std::optional<TextView> MathNode::getAttribute(const TextView name) const {
    for (const auto &attribute : attributes) {
        if (attribute.first == name) return TextView(attribute.second);
    }
    return std::nullopt;
}

void MathNode::addClass(Text className) { classes.push_back(std::move(className)); }

Text TextNode::toText() const { return text; }

Text TextNode::toMarkup() const { return quicktex::escapeMarkup(text); }

SpaceNode::SpaceNode(const double nodeWidth) : width(nodeWidth), character(spaceCharacter(width)) {}

Text SpaceNode::toText() const { return character.has_value() ? *character : Text(u" "); }

Text SpaceNode::toMarkup() const {
    if (character.has_value()) {
        // 上游不转义 character（均为空白码元）。
        Text out = u"<mtext>";
        out += *character;
        out += u"</mtext>";
        return out;
    }
    Text out = u"<mspace width=\"";
    out += quicktex::makeEm(width);
    out += u"\"/>";
    return out;
}

Text DocumentFragment::toText() const {
    Text out;
    for (const MathmlChild &child : children) {
        out += quicktex::mathml::toText(child);
    }
    return out;
}

Text DocumentFragment::toMarkup() const {
    Text out;
    for (const MathmlChild &child : children) {
        out += quicktex::mathml::toMarkup(child);
    }
    return out;
}

Text MathNode::toText() const {
    Text out;
    for (const MathmlChild &child : children) {
        out += quicktex::mathml::toText(child);
    }
    return out;
}

Text MathNode::toMarkup() const {
    Text out = u"<";
    out += Text(mathNodeTypeName(type).begin(), mathNodeTypeName(type).end());
    for (const auto &attribute : attributes) {
        out += u" ";
        out += attribute.first;
        out += u"=\"";
        out += quicktex::escapeMarkup(attribute.second);
        out += u"\"";
    }
    if (!classes.empty()) {
        // 上游怪癖：` class ="…"`（等号前有空格）。
        out += u" class =\"";
        out += quicktex::escapeMarkup(createClass(classes));
        out += u"\"";
    }
    out += u">";
    for (const MathmlChild &child : children) {
        out += quicktex::mathml::toMarkup(child);
    }
    out += u"</";
    out += Text(mathNodeTypeName(type).begin(), mathNodeTypeName(type).end());
    out += u">";
    return out;
}

Text toMarkup(const MathmlChild &child) {
    return std::visit([](const auto &node) { return node.toMarkup(); }, child.value);
}

Text toText(const MathmlChild &child) {
    return std::visit([](const auto &node) { return node.toText(); }, child.value);
}

namespace {

// toMathmlElement 的子节点分派：DocumentFragment 无自身表现，子节点上提
// （与 toMarkup 的拼接语义一致）。
void appendMathmlChild(MathmlElement &out, const MathmlChild &child) {
    std::visit(
        [&out](const auto &childNode) {
            using Child = std::decay_t<decltype(childNode)>;
            if constexpr (std::is_same_v<Child, MathNode>) {
                out.children.push_back(toMathmlElement(childNode));
            } else if constexpr (std::is_same_v<Child, TextNode>) {
                out.children.push_back(textToUtf8(childNode.text));
            } else if constexpr (std::is_same_v<Child, SpaceNode>) {
                if (childNode.character.has_value()) {
                    // 与 toMarkup 一致：带 character 时输出 <mtext>…</mtext>。
                    MathmlElement mtext;
                    mtext.tag = "mtext";
                    mtext.children.emplace_back(textToUtf8(*childNode.character));
                    out.children.emplace_back(std::move(mtext));
                } else {
                    MathmlElement mspace;
                    mspace.tag = "mspace";
                    mspace.attributes.emplace_back("width",
                                                   textToUtf8(quicktex::makeEm(childNode.width)));
                    out.children.emplace_back(std::move(mspace));
                }
            } else {
                for (const MathmlChild &fragmentChild : childNode.children) {
                    appendMathmlChild(out, fragmentChild);
                }
            }
        },
        child.value);
}

}  // namespace

MathmlElement toMathmlElement(const MathNode &node) {
    MathmlElement out;
    out.tag =
        textToUtf8(Text(mathNodeTypeName(node.type).begin(), mathNodeTypeName(node.type).end()));
    for (const auto &attribute : node.attributes) {
        out.attributes.push_back({textToUtf8(attribute.first), textToUtf8(attribute.second)});
    }
    if (!node.classes.empty()) {
        out.attributes.push_back({"class", textToUtf8(createClass(node.classes))});
    }
    for (const MathmlChild &child : node.children) {
        appendMathmlChild(out, child);
    }
    return out;
}

}  // namespace quicktex::mathml
