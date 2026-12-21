#ifndef STEER_BACKEND_QUICKTEX_SRC_MATHML_BUILDMATHML_H
#define STEER_BACKEND_QUICKTEX_SRC_MATHML_BUILDMATHML_H

// 移植自上游 buildMathML.ts（MIT，见 LICENSE）：解析树 → MathML 树。
//
// 本头是三方的契约：Parser 胶水（src/QuickTex.cpp）调用 buildMathML；各
// functions/*.cpp 的 mathmlBuilder 调用 buildGroup / buildExpression /
// buildExpressionRow / makeText / makeRow / getVariant 递归构建子树；实现
// 在 BuildMathML.cpp。函数节点的 mathmlBuilder 经 Registry 登记（见
// Function.h）。
//
// 与上游的形态差异：
// - buildGroup / buildExpression / buildExpressionRow 增加显式 Registry
//   参数的主形态（测试与根组装用），同时保留经 builtinRegistry() 转发的
//   便捷重载——上游靠模块副作用查全局 dict，这里函数文件的 mathmlBuilder
//   调便捷重载即对应上游的全局查找。
// - buildMathML 的返回类型从 MathNode 改为 std::expected<MathNode,
//   ParseError>：buildExpression 深处可能报「Got group of unknown type」
//   等错误，无异常环境下必须经错误通道上抛（上游经 throw 冒泡到
//   renderToString）。签名仍保留两个重载（显式 registry / 内置）。
// - makeText 的可选 options 用指针表达（可空，与上游 options? 对应）。

#include <expected>
#include <optional>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex::mathml {

// ---- 供各 mathmlBuilder 递归调用的通用件（上游 buildMathML.ts 同名导出）----

// 上游 makeText(text, mode, options?)：按模式查符号表做 replace（排除 astral
// 数学字母码元 0xD835 开头的文本与等宽字体下的连字），返回 TextNode。
// options 可空（上游 options?）。
[[nodiscard]] MathmlChild makeText(Text text, Mode mode, const TexOptions *options);

// 上游 makeRow(body)：单元素直接返回该节点，否则包一层 <mrow>。
[[nodiscard]] MathmlChild makeRow(std::vector<MathmlChild> body);

// 上游 getVariant(group, options)：返回 mathvariant 字符串；无变体为
// nullopt（上游 null）。group 是符号类节点（上游 SymbolParseNode）。
[[nodiscard]] std::optional<Text> getVariant(const SymbolNode &group, const TexOptions &options);

// 上游 buildExpression(expression, options, isOrdgroup?)：子节点逐个
// buildGroup 并做相邻 <mtext>/<mn>/<mi>. 合并整理；结果为
// DocumentFragment。isOrdgroup 时对 lone <mo> 抑制算子间距。
[[nodiscard]] std::expected<DocumentFragment, ParseError> buildExpression(
    const Registry &registry, const NodeList &expression, const TexOptions &options,
    bool isOrdgroup = false);

// 同上，使用内置注册表 builtinRegistry()（对应上游的全局 builder 查找）。
[[nodiscard]] std::expected<DocumentFragment, ParseError> buildExpression(
    const NodeList &expression, const TexOptions &options, bool isOrdgroup = false);

// 上游 buildExpressionRow(expression, options, isOrdgroup?)：buildExpression
// 后经 makeRow 折叠为单节点。
[[nodiscard]] std::expected<MathmlChild, ParseError> buildExpressionRow(const Registry &registry,
                                                                        const NodeList &expression,
                                                                        const TexOptions &options,
                                                                        bool isOrdgroup = false);

// 同上，使用内置注册表 builtinRegistry()。
[[nodiscard]] std::expected<MathmlChild, ParseError> buildExpressionRow(const NodeList &expression,
                                                                        const TexOptions &options,
                                                                        bool isOrdgroup = false);

// 上游 buildGroup(group, options)：按节点类型查 mathmlBuilder；未注册即上游
// 的 ParseError("Got group of unknown type: '…'")。group 为空指针时返回空
// <mrow>（上游 null 分支）。
[[nodiscard]] std::expected<MathmlChild, ParseError> buildGroup(const Registry &registry,
                                                                const Node *group,
                                                                const TexOptions &options);

// 引用形态（上游调用点都有非空 group）。
[[nodiscard]] std::expected<MathmlChild, ParseError> buildGroup(const Registry &registry,
                                                                const Node &group,
                                                                const TexOptions &options);

// 同上，使用内置注册表 builtinRegistry()。
[[nodiscard]] std::expected<MathmlChild, ParseError> buildGroup(const Node *group,
                                                                const TexOptions &options);
[[nodiscard]] std::expected<MathmlChild, ParseError> buildGroup(const Node &group,
                                                                const TexOptions &options);

// ---- 根组装 ----

// 上游 buildMathML(tree, expression, options, isDisplayMode, forMathmlOnly)：
// 返回 <math> 元素；expression 是原始 TeX 源，进
// <annotation encoding="application/x-tex">。失败（子树内未知节点类型等）
// 经 std::unexpected 上抛（上游 throw ParseError）。registry 显式传入以便
// 测试装配。isMathMLOnly（上游 forMathmlOnly）只决定上游外层
// <span class="katex|katex-mathml"> 的 class，span 由 QuickTex.cpp 胶水
// 组装，本函数不消费该参数。
[[nodiscard]] std::expected<MathNode, ParseError> buildMathML(const Registry &registry,
                                                              const NodeList &tree,
                                                              TextView expression,
                                                              const TexOptions &options,
                                                              bool displayMode, bool isMathMLOnly);

// 同上，使用内置注册表 builtinRegistry()。
[[nodiscard]] std::expected<MathNode, ParseError> buildMathML(const NodeList &tree,
                                                              TextView expression,
                                                              const TexOptions &options,
                                                              bool displayMode, bool isMathMLOnly);

}  // namespace quicktex::mathml

#endif  // STEER_BACKEND_QUICKTEX_SRC_MATHML_BUILDMATHML_H
