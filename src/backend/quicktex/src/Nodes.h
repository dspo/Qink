#ifndef STEER_BACKEND_QUICKTEX_SRC_NODES_H
#define STEER_BACKEND_QUICKTEX_SRC_NODES_H

// 移植自上游 types/nodes.ts：全部解析节点类型。
//
// 每个上游 type 字符串对应一个派生结构体：`static constexpr NodeKind kKind`
// 即上游 type 的 PascalCase（"genfrac" → Genfrac、"leftright-right" →
// LeftrightRight、"xArrow" → XArrow），字段名随上游（camelCase）。
// 上游的可选字段用 std::optional；`X | null` 用 NodePtr 空指针或
// std::optional。节点构造后即纯数据，由 mathmlBuilder 只读消费。

#include <expected>
#include <memory>
#include <optional>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"
#include "quicktex/src/Types.h"

namespace quicktex {

// 上游 NodeType（type 字符串的枚举形式）；nodeKindName 给出上游字符串。
enum class NodeKind : std::uint8_t {
    Array,
    CdLabel,
    CdLabelParent,
    Color,
    ColorToken,
    Op,
    Ordgroup,
    Raw,
    Size,
    Styling,
    Supsub,
    Tag,
    Textual,
    Url,
    Verb,
    Atom,
    Mathord,
    Textord,
    Spacing,
    AccentToken,
    OpToken,
    Accent,
    AccentUnder,
    Cr,
    Delimsizing,
    Enclose,
    Environment,
    Font,
    Genfrac,
    Hbox,
    HorizBrace,
    Href,
    Html,
    Htmlmathml,
    Includegraphics,
    Infix,
    Internal,
    Kern,
    Lap,
    Leftright,
    LeftrightRight,
    Mathchoice,
    Middle,
    Mclass,
    Operatorname,
    Overline,
    Underline,
    Phantom,
    Vphantom,
    Pmb,
    Raisebox,
    Rule,
    Sizing,
    Smash,
    Sqrt,
    Vcenter,
    XArrow,
    Reflectbox,
};

// 上游 type 字符串（"array" … "reflectbox"）。
[[nodiscard]] std::string_view nodeKindName(NodeKind kind);

// 节点基类与句柄；上游 `AnyParseNode | null` 对应可空 NodePtr。
struct Node;
using NodePtr = std::unique_ptr<Node>;
using NodeList = std::vector<NodePtr>;

// 上游 (boolean | AnyParseNode[])：array 节点 tags 的每行取值。
using ArrayRowTag = std::variant<bool, NodeList>;

struct Node {
    // 缺省值只为聚合构造服务：内核里节点一律显式给 kind/mode。
    NodeKind kind = NodeKind::Internal;
    Mode mode = Mode::Math;
    std::optional<SourceLocation> loc;

    Node() = default;
    Node(const NodeKind nodeKind, const Mode nodeMode) : kind(nodeKind), mode(nodeMode) {}
    virtual ~Node() = default;

    Node(const Node &) = delete;
    Node &operator=(const Node &) = delete;
};

// ---- 符号类节点（上游 symbols 的 Group 对应的 6 种 ParseNode） ----

struct SymbolNode : Node {
    Text text;
};

struct MathOrdNode : SymbolNode {
    static constexpr NodeKind kKind = NodeKind::Mathord;
};
struct TextOrdNode : SymbolNode {
    static constexpr NodeKind kKind = NodeKind::Textord;
};
struct SpacingNode : SymbolNode {
    static constexpr NodeKind kKind = NodeKind::Spacing;
};
struct AccentTokenNode : SymbolNode {
    static constexpr NodeKind kKind = NodeKind::AccentToken;
};
struct OperatorTokenNode : SymbolNode {
    static constexpr NodeKind kKind = NodeKind::OpToken;
};
struct AtomNode : SymbolNode {
    static constexpr NodeKind kKind = NodeKind::Atom;
    AtomFamily family = AtomFamily::Bin;  // 解析路径恒显式赋值；缺省只为补全初始化
};

// ---- 其余节点（按上游 AnyParseNode 的联合顺序） ----

struct ArrayNode : Node {
    static constexpr NodeKind kKind = NodeKind::Array;
    std::optional<ColSeparationType> colSeparationType;
    std::optional<bool> hskipBeforeAndAfter;
    std::optional<bool> addJot;
    std::optional<std::vector<AlignSpec>> cols;
    double arraystretch = 1.0;
    std::vector<NodeList> body;  // 行优先，一格一 group
    std::vector<std::optional<Measurement>> rowGaps;
    std::vector<std::vector<bool>> hLinesBeforeRow;
    std::optional<std::vector<ArrayRowTag>> tags;
    std::optional<bool> leqno;
};

struct CdLabelNode : Node {
    static constexpr NodeKind kKind = NodeKind::CdLabel;
    Side side = Side::Left;
    NodePtr label;
};

struct CdLabelParentNode : Node {
    static constexpr NodeKind kKind = NodeKind::CdLabelParent;
    NodePtr fragment;
};

struct ColorNode : Node {
    static constexpr NodeKind kKind = NodeKind::Color;
    Text color;
    NodeList body;
};

struct ColorTokenNode : Node {
    static constexpr NodeKind kKind = NodeKind::ColorToken;
    Text color;
};

// 上游 OperatorNode 的三形态合并：{symbol:true,name} | {symbol:false,body} |
// {symbol:false,name}。symbol=false 时 name/body 至少一项有效。
struct OpNode : Node {
    static constexpr NodeKind kKind = NodeKind::Op;
    bool limits = false;
    std::optional<bool> alwaysHandleSupSub;
    std::optional<bool> suppressBaseShift;
    bool parentIsSupSub = false;
    bool symbol = false;
    Text name;
    std::optional<NodeList> body;
};

struct OrdgroupNode : Node {
    static constexpr NodeKind kKind = NodeKind::Ordgroup;
    NodeList body;
    std::optional<bool> semisimple;
};

struct RawNode : Node {
    static constexpr NodeKind kKind = NodeKind::Raw;
    Text string;
};

struct SizeNode : Node {
    static constexpr NodeKind kKind = NodeKind::Size;
    Measurement value;
    bool isBlank = false;
};

struct StylingNode : Node {
    static constexpr NodeKind kKind = NodeKind::Styling;
    StyleStr style = StyleStr::Textual;
    std::optional<bool> resetFont;
    NodeList body;
};

// 上游 {sup 必有|sub 必有} 的两形态合并为两个可空指针。
struct SupsubNode : Node {
    static constexpr NodeKind kKind = NodeKind::Supsub;
    NodePtr base;  // 可空
    NodePtr sup;   // 可空
    NodePtr sub;   // 可空
};

struct TagNode : Node {
    static constexpr NodeKind kKind = NodeKind::Tag;
    NodeList body;
    NodeList tag;
};

// 解析节点 "text"（MathML 树的同名节点在 quicktex::mathml 命名空间）。
struct TextNode : Node {
    static constexpr NodeKind kKind = NodeKind::Textual;
    NodeList body;
    std::optional<Text> font;
};

struct UrlNode : Node {
    static constexpr NodeKind kKind = NodeKind::Url;
    Text url;
};

struct VerbNode : Node {
    static constexpr NodeKind kKind = NodeKind::Verb;
    Text body;
    bool star = false;
};

struct AccentNode : Node {
    static constexpr NodeKind kKind = NodeKind::Accent;
    Text label;
    std::optional<bool> isStretchy;
    std::optional<bool> isShifty;
    NodePtr base;
};

struct AccentUnderNode : Node {
    static constexpr NodeKind kKind = NodeKind::AccentUnder;
    Text label;
    std::optional<bool> isStretchy;
    std::optional<bool> isShifty;
    NodePtr base;
};

struct CrNode : Node {
    static constexpr NodeKind kKind = NodeKind::Cr;
    bool newLine = false;
    std::optional<Measurement> size;
};

struct DelimsizingNode : Node {
    static constexpr NodeKind kKind = NodeKind::Delimsizing;
    DelimiterSize size = 1;  // 1..4
    Text mclass;             // "mopen" | "mclose" | "mrel" | "mord"
    Text delim;
};

struct EncloseNode : Node {
    static constexpr NodeKind kKind = NodeKind::Enclose;
    NodePtr body;
    Text label;
    std::optional<Text> backgroundColor;
    std::optional<Text> borderColor;
};

struct EnvironmentNode : Node {
    static constexpr NodeKind kKind = NodeKind::Environment;
    Text name;
    NodePtr nameGroup;
};

struct FontNode : Node {
    static constexpr NodeKind kKind = NodeKind::Font;
    Text font;
    NodePtr body;
};

struct GenfracNode : Node {
    static constexpr NodeKind kKind = NodeKind::Genfrac;
    bool continued = false;
    NodePtr numer;
    NodePtr denom;
    bool hasBarLine = false;
    std::optional<Text> leftDelim;
    std::optional<Text> rightDelim;
    std::optional<Measurement> barSize;
};

struct HboxNode : Node {
    static constexpr NodeKind kKind = NodeKind::Hbox;
    NodeList body;
};

struct HorizBraceNode : Node {
    static constexpr NodeKind kKind = NodeKind::HorizBrace;
    Text label;
    bool isOver = false;
    NodePtr base;
};

struct HrefNode : Node {
    static constexpr NodeKind kKind = NodeKind::Href;
    Text href;
    NodeList body;
};

struct HtmlNode : Node {
    static constexpr NodeKind kKind = NodeKind::Html;
    std::vector<std::pair<Text, Text>> attributes;  // 上游 Record<string,string>
    NodeList body;
};

struct HtmlmathmlNode : Node {
    static constexpr NodeKind kKind = NodeKind::Htmlmathml;
    NodeList html;
    NodeList mathml;
};

struct IncludegraphicsNode : Node {
    static constexpr NodeKind kKind = NodeKind::Includegraphics;
    Text alt;
    Measurement width;
    Measurement height;
    Measurement totalheight;
    Text src;
};

struct InfixNode : Node {
    static constexpr NodeKind kKind = NodeKind::Infix;
    Text replaceWith;
    std::optional<Measurement> size;
    std::optional<Token> token;
};

struct InternalNode : Node {
    static constexpr NodeKind kKind = NodeKind::Internal;
};

struct KernNode : Node {
    static constexpr NodeKind kKind = NodeKind::Kern;
    Measurement dimension;
};

struct LapNode : Node {
    static constexpr NodeKind kKind = NodeKind::Lap;
    Text alignment;
    NodePtr body;
};

struct LeftrightNode : Node {
    static constexpr NodeKind kKind = NodeKind::Leftright;
    NodeList body;
    Text left;
    Text right;
    std::optional<Text> rightColor;
};

// 上游 "leftright-right"（ClosingDelimiterNode）。
struct ClosingDelimiterNode : Node {
    static constexpr NodeKind kKind = NodeKind::LeftrightRight;
    Text delim;
    std::optional<Text> color;
};

struct MathchoiceNode : Node {
    static constexpr NodeKind kKind = NodeKind::Mathchoice;
    NodeList display;
    NodeList text;
    NodeList script;
    NodeList scriptscript;
};

struct MiddleNode : Node {
    static constexpr NodeKind kKind = NodeKind::Middle;
    Text delim;
};

struct MclassNode : Node {
    static constexpr NodeKind kKind = NodeKind::Mclass;
    MathClass mclass = MathClass::Ord;
    NodeList body;
    bool isCharacterBox = false;
};

struct OperatornameNode : Node {
    static constexpr NodeKind kKind = NodeKind::Operatorname;
    NodeList body;
    bool alwaysHandleSupSub = false;
    bool limits = false;
    bool parentIsSupSub = false;
};

struct OverlineNode : Node {
    static constexpr NodeKind kKind = NodeKind::Overline;
    NodePtr body;
};

struct UnderlineNode : Node {
    static constexpr NodeKind kKind = NodeKind::Underline;
    NodePtr body;
};

struct PhantomNode : Node {
    static constexpr NodeKind kKind = NodeKind::Phantom;
    NodeList body;
};

struct VphantomNode : Node {
    static constexpr NodeKind kKind = NodeKind::Vphantom;
    NodePtr body;
};

struct PmbNode : Node {
    static constexpr NodeKind kKind = NodeKind::Pmb;
    MathClass mclass = MathClass::Ord;
    NodeList body;
};

struct RaiseboxNode : Node {
    static constexpr NodeKind kKind = NodeKind::Raisebox;
    Measurement dy;
    NodePtr body;
};

struct RuleNode : Node {
    static constexpr NodeKind kKind = NodeKind::Rule;
    std::optional<Measurement> shift;
    Measurement width;
    Measurement height;
};

struct SizingNode : Node {
    static constexpr NodeKind kKind = NodeKind::Sizing;
    int size = 6;
    NodeList body;
};

struct SmashNode : Node {
    static constexpr NodeKind kKind = NodeKind::Smash;
    NodePtr body;
    bool smashHeight = false;
    bool smashDepth = false;
};

struct SqrtNode : Node {
    static constexpr NodeKind kKind = NodeKind::Sqrt;
    NodePtr body;
    NodePtr index;  // 可空
};

struct VcenterNode : Node {
    static constexpr NodeKind kKind = NodeKind::Vcenter;
    NodePtr body;
};

// 上游 "xArrow"（ExtensibleArrowNode）。
struct ExtensibleArrowNode : Node {
    static constexpr NodeKind kKind = NodeKind::XArrow;
    Text label;
    NodePtr body;
    NodePtr below;  // 可空
};

struct ReflectboxNode : Node {
    static constexpr NodeKind kKind = NodeKind::Reflectbox;
    NodePtr body;
};

// ---- 类型判断辅助 ----

// 上游 assertNodeType 的非抛形态：kind 不符返回 nullptr（语义上保证类型的
// 调用点直接解引用）；kind 相符的常量/非常量视图转换不走 RTTI。
template <class T>
T *nodeAs(Node *node) {
    if (node != nullptr && node->kind == T::kKind) return static_cast<T *>(node);
    return nullptr;
}
template <class T>
const T *nodeAs(const Node *node) {
    if (node != nullptr && node->kind == T::kKind) return static_cast<const T *>(node);
    return nullptr;
}

// 上游 `node.type === "…"` 判断。
template <class T>
bool isNode(const Node *node) {
    return node != nullptr && node->kind == T::kKind;
}

// ---- 上游 parseNode.ts 的节点辅助（跨函数/环境文件共用，唯一落点） ----

// 上游 parseNode.ts checkSymbolNodeType：符号类节点（symbols 的 Group 对应
// 的 atom / mathord / textord / spacing / accent-token / op-token 六类），
// 返回共享的 SymbolNode 基类视图；空指针或其余类型返回 nullptr。
[[nodiscard]] const SymbolNode *checkSymbolNodeType(const Node *node);

// nodeKindName 的 UTF-16 视图：窄字符（ASCII 的上游 type 串）并入 UTF-16
// 消息时逐码元搬运。
[[nodiscard]] Text kindNameAsText(NodeKind kind);

// 上游 parseNode.ts assertNodeType 的报错文案；类型不符是解析器不变量破坏
//（上游抛原始 Error、非 ParseError；金测语料零覆盖），经 ParseError 通道返回。
[[nodiscard]] ParseError expectedTypeError(const Node *node, TextView typeName);

// 上游 parseNode.ts assertSymbolNodeType 的报错文案（同上：不变量破坏通道）。
[[nodiscard]] ParseError expectedSymbolTypeError(const Node &node);

// 上游 parseNode.ts assertCharacterGroup：ordgroup 体逐个取 textord 文本，
// allowSpaces 时兼收单个空格的 spacing 节点；体含其余形状（或非 ordgroup）
// 时按 group 定位报 errorMessage（上游 throw new ParseError(msg, group)）。
[[nodiscard]] std::expected<Text, ParseError> assertCharacterGroup(const Node &group,
                                                                   TextView errorMessage,
                                                                   bool allowSpaces);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_NODES_H
