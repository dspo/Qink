#include "Nodes.h"

// 移植自上游 types/nodes.ts 的 NodeType 字符串：枚举名 = 上游 type 的
// PascalCase，nodeKindName 反查上游字符串（错误消息与金测比对用）。
// 文件尾部另收上游 parseNode.ts 的节点辅助（跨函数/环境文件共用，唯一落点）。

#include "quicktex/src/ParseError.h"

namespace quicktex {

std::string_view nodeKindName(const NodeKind kind) {
    switch (kind) {
        case NodeKind::Array:
            return "array";
        case NodeKind::CdLabel:
            return "cdlabel";
        case NodeKind::CdLabelParent:
            return "cdlabelparent";
        case NodeKind::Color:
            return "color";
        case NodeKind::ColorToken:
            return "color-token";
        case NodeKind::Op:
            return "op";
        case NodeKind::Ordgroup:
            return "ordgroup";
        case NodeKind::Raw:
            return "raw";
        case NodeKind::Size:
            return "size";
        case NodeKind::Styling:
            return "styling";
        case NodeKind::Supsub:
            return "supsub";
        case NodeKind::Tag:
            return "tag";
        case NodeKind::Textual:
            return "text";
        case NodeKind::Url:
            return "url";
        case NodeKind::Verb:
            return "verb";
        case NodeKind::Atom:
            return "atom";
        case NodeKind::Mathord:
            return "mathord";
        case NodeKind::Textord:
            return "textord";
        case NodeKind::Spacing:
            return "spacing";
        case NodeKind::AccentToken:
            return "accent-token";
        case NodeKind::OpToken:
            return "op-token";
        case NodeKind::Accent:
            return "accent";
        case NodeKind::AccentUnder:
            return "accentUnder";
        case NodeKind::Cr:
            return "cr";
        case NodeKind::Delimsizing:
            return "delimsizing";
        case NodeKind::Enclose:
            return "enclose";
        case NodeKind::Environment:
            return "environment";
        case NodeKind::Font:
            return "font";
        case NodeKind::Genfrac:
            return "genfrac";
        case NodeKind::Hbox:
            return "hbox";
        case NodeKind::HorizBrace:
            return "horizBrace";
        case NodeKind::Href:
            return "href";
        case NodeKind::Html:
            return "html";
        case NodeKind::Htmlmathml:
            return "htmlmathml";
        case NodeKind::Includegraphics:
            return "includegraphics";
        case NodeKind::Infix:
            return "infix";
        case NodeKind::Internal:
            return "internal";
        case NodeKind::Kern:
            return "kern";
        case NodeKind::Lap:
            return "lap";
        case NodeKind::Leftright:
            return "leftright";
        case NodeKind::LeftrightRight:
            return "leftright-right";
        case NodeKind::Mathchoice:
            return "mathchoice";
        case NodeKind::Middle:
            return "middle";
        case NodeKind::Mclass:
            return "mclass";
        case NodeKind::Operatorname:
            return "operatorname";
        case NodeKind::Overline:
            return "overline";
        case NodeKind::Underline:
            return "underline";
        case NodeKind::Phantom:
            return "phantom";
        case NodeKind::Vphantom:
            return "vphantom";
        case NodeKind::Pmb:
            return "pmb";
        case NodeKind::Raisebox:
            return "raisebox";
        case NodeKind::Rule:
            return "rule";
        case NodeKind::Sizing:
            return "sizing";
        case NodeKind::Smash:
            return "smash";
        case NodeKind::Sqrt:
            return "sqrt";
        case NodeKind::Vcenter:
            return "vcenter";
        case NodeKind::XArrow:
            return "xArrow";
        case NodeKind::Reflectbox:
            return "reflectbox";
    }
    return "";
}

// ---- 上游 parseNode.ts 的节点辅助 ----

const SymbolNode *checkSymbolNodeType(const Node *node) {
    if (node == nullptr) return nullptr;
    switch (node->kind) {
        case NodeKind::Atom:
        case NodeKind::Mathord:
        case NodeKind::Textord:
        case NodeKind::Spacing:
        case NodeKind::AccentToken:
        case NodeKind::OpToken:
            return static_cast<const SymbolNode *>(node);
        default:
            return nullptr;
    }
}

Text kindNameAsText(const NodeKind kind) {
    const std::string_view name = nodeKindName(kind);
    return Text(name.begin(), name.end());
}

ParseError expectedTypeError(const Node *node, const TextView typeName) {
    Text message = u"Expected node of type ";
    message += typeName;
    message += u", but got ";
    if (node == nullptr) {
        message += u"null";
    } else {
        message += u"node of type ";
        message += kindNameAsText(node->kind);
    }
    return makeError(message);
}

ParseError expectedSymbolTypeError(const Node &node) {
    Text message = u"Expected node of symbol group type, but got node of type ";
    message += kindNameAsText(node.kind);
    return makeError(message);
}

std::expected<Text, ParseError> assertCharacterGroup(const Node &group, const TextView errorMessage,
                                                     const bool allowSpaces) {
    const OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(&group);
    if (ordgroup == nullptr) {
        return std::unexpected(makeError(errorMessage, group));
    }
    Text text;
    for (const NodePtr &child : ordgroup->body) {
        if (const TextOrdNode *textord = nodeAs<TextOrdNode>(child.get())) {
            text += textord->text;
        } else if (const SpacingNode *spacing = nodeAs<SpacingNode>(child.get());
                   allowSpaces && spacing != nullptr && spacing->text == u" ") {
            text += u" ";
        } else {
            return std::unexpected(makeError(errorMessage, group));
        }
    }
    return text;
}

}  // namespace quicktex
