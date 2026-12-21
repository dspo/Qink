#ifndef STEER_BACKEND_QUICKTEX_QUICKTEX_H
#define STEER_BACKEND_QUICKTEX_QUICKTEX_H

// QuickTeX —— KaTeX 0.19.1「TeX → MathML」路径的 C++ 实现（Qt 无关）。
//
// 取代原生公式管线里的 vendored katex-qml.js：调用面与上游
// katex.renderToString(tex, {output: "mathml", throwOnError: true,
// strict: "ignore", displayMode}) 一一对应，输出逐字节一致（差分金测把关）。
//
// 约束：
// - 无进程级可变状态：每次调用自建解析环境，可重入、可在任意线程调用。
// - 不抛异常：一切失败经 std::expected<_, ParseError> 返回。
// - 边界编码 UTF-8（孤代理项按 WTF-8，见 src/Text.h）；内部按 UTF-16 码元
//   处理（与上游 JS 字符串语义一致）。
//
// 来源、许可与再生成步骤见同目录 README.md / LICENSE。

#include <expected>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace quicktex {

// 渲染设置。throwOnError、strict:"ignore"、trust:false 与 KaTeX 默认的
// maxExpand/maxSize 固化为现用值，不开放。
struct Options {
    bool displayMode = false;
};

// 上游 ParseError 的值镜像。
struct ParseError {
    // 与上游 .message 逐字一致：含 "KaTeX parse error: " 前缀与位置上下文
    std::string message;
    // 上游 rawMessage：不含前缀与位置上下文
    std::string rawMessage;
    // 上游 position / length（UTF-16 码元）；无位置信息为 -1
    int position = -1;
    int length = -1;
};

struct MathmlAttribute {
    std::string name;
    std::string value;
};

struct MathmlElement;

// 元素或文本叶子
using MathmlChild = std::variant<MathmlElement, std::string>;

struct MathmlElement {
    std::string tag;                          // "math" / "semantics" / "mrow" / "mi" …
    std::vector<MathmlAttribute> attributes;  // 保持上游输出顺序
    std::vector<MathmlChild> children;
};

// TeX → <math> 元素（结构化；不含上游外层 <span class="katex"> 包装）。
[[nodiscard]] std::expected<MathmlElement, ParseError> renderToTree(std::string_view texUtf8,
                                                                    const Options &options);

// TeX → 与 katex.renderToString(output:"mathml") 逐字节一致的 markup。
[[nodiscard]] std::expected<std::string, ParseError> renderToMarkup(std::string_view texUtf8,
                                                                    const Options &options);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_QUICKTEX_H
