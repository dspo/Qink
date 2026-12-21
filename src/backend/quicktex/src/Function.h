#ifndef STEER_BACKEND_QUICKTEX_SRC_FUNCTION_H
#define STEER_BACKEND_QUICKTEX_SRC_FUNCTION_H

// 移植自上游 defineFunction.ts 与 defineEnvironment.ts。
//
// 上游靠模块 import 副作用写全局 dict 注册；这里改为显式装配：Registry 在
// builtinRegistry() 里按 functions.ts/environments.ts 的 import 顺序逐文件
// 调 registerXxx（见 functions/Registers.h），构建一次后只读、可并发查询。
// 上游 htmlBuilder 不移植（HTML 布局器不在范围）。

#include <expected>
#include <functional>
#include <map>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

class Parser;  // 上游 FunctionContext.parser（见 Parser.h）

// 上游 FunctionContext（error messages / parser 上下文）。
struct FunctionContext {
    Text funcName;
    Parser *parser = nullptr;
    std::optional<Token> token;
    Text breakOnTokenText;
};

// 上游 defineEnvironment.ts 的 EnvContext。
struct EnvironmentContext {
    Mode mode = Mode::Math;
    Text envName;
    Parser *parser = nullptr;
};

// 上游 FunctionHandler：返回 ParseNode；失败经 std::unexpected(ParseError)。
// optArgs 的缺省项是空 NodePtr（上游 null）。
using Handler = std::function<std::expected<NodePtr, ParseError>(
    FunctionContext &context, NodeList &args, std::vector<NodePtr> &optArgs)>;

// 上游 EnvHandler。
using EnvironmentHandler = std::function<std::expected<NodePtr, ParseError>(
    EnvironmentContext &context, NodeList &args, std::vector<NodePtr> &optArgs)>;

// 上游 MathMLBuilder。上游在不变量被破坏时抛 ParseError（如未知节点类型的
// "Got group of unknown type"）；无异常环境下经 expected 返回，调用方必须检查。
using MathmlBuilder =
    std::function<std::expected<mathml::MathmlChild, ParseError>(const Node &, const TexOptions &)>;

// 上游 FunctionSpec（Parser-facing 字段）。
struct FunctionSpec {
    NodeKind type{};  // 节点类型（决定 handler 返回与 mathmlBuilder 查找）
    int numArgs = 0;
    std::optional<std::vector<ArgType>> argTypes =
        std::nullopt;                // 长度 = numOptionalArgs + numArgs
    bool allowedInArgument = false;  // default false
    bool allowedInText = false;      // default false
    bool allowedInMath = true;       // default true
    int numOptionalArgs = 0;         // default 0
    bool infix = false;
    bool primitive = false;
    Handler handler;  // 可空：parser 直处理的函数
};

// 上游 FunctionBuilders（只保留 MathML 侧）。
struct FunctionBuilders {
    MathmlBuilder mathmlBuilder;
};

// 上游 EnvSpec。
struct EnvironmentSpec {
    NodeKind type{};
    int numArgs = 0;
    std::optional<std::vector<ArgType>> argTypes = std::nullopt;
    bool allowedInText = false;
    int numOptionalArgs = 0;
    EnvironmentHandler handler;
};

class Registry {
public:
    // 上游 defineFunction：names 共享同一 spec（后注册覆盖先注册），
    // mathmlBuilder 按 type 登记。
    void defineFunction(FunctionSpec spec, FunctionBuilders builders, std::vector<Text> names);

    // 上游 defineFunctionBuilders：只为节点类型登记 builder（如 parser 直生
    // 成的节点）。
    void defineFunctionBuilders(NodeKind type, MathmlBuilder mathmlBuilder);

    // 上游 defineEnvironment：默认值已按上游填入 spec（allowedInText=false、
    // numOptionalArgs=0、numArgs=props.numArgs）。
    void defineEnvironment(EnvironmentSpec spec, MathmlBuilder mathmlBuilder,
                           std::vector<Text> names);

    // 构建完成后只读查询；未命中返回 nullptr。
    [[nodiscard]] const FunctionSpec *function(TextView name) const;
    [[nodiscard]] const MathmlBuilder *mathmlBuilder(NodeKind kind) const;
    [[nodiscard]] const EnvironmentSpec *environment(TextView name) const;

private:
    std::map<Text, FunctionSpec, std::less<>> m_functions;
    std::map<Text, EnvironmentSpec, std::less<>> m_environments;
    std::vector<MathmlBuilder> m_mathmlBuilders;
};

// 上游 normalizeArgument：单元素 ordgroup 抽出唯一子节点。
[[nodiscard]] NodePtr normalizeArgument(NodePtr arg);

// 上游 ordargument：ordgroup 给出整个 body，其余包成单元素列表。
[[nodiscard]] NodeList ordargument(NodePtr arg);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_FUNCTION_H
