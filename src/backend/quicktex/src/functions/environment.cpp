#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/environment.ts（MIT，见 LICENSE）：\begin / \end。
// HTML/MathML 渲染归属各 defineEnvironment（src/environments/*），本文件
// 只登记函数；环境查找走 Registry::environment（上游全局 environments 字典）。

#include <expected>
#include <memory>
#include <optional>
#include <utility>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Token.h"
#include "quicktex/src/Types.h"

namespace quicktex {

namespace {

std::expected<NodePtr, ParseError> environmentHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> &) {
    Parser &parser = *context.parser;
    NodePtr &nameGroup = args[0];
    if (!isNode<OrdgroupNode>(nameGroup.get())) {
        return std::unexpected(makeError(u"Invalid environment name", *nameGroup));
    }
    const OrdgroupNode &group = *nodeAs<OrdgroupNode>(nameGroup.get());
    // 上游 assertCharacterGroup(group, errorMessage, true)：ordgroup 体逐个取
    // textord 文本，spacing 仅接受单个空格；其余报错（定位取整个 ordgroup）。
    auto envNameRes = assertCharacterGroup(
        group, u"Environment name should contain only text characters and spaces", true);
    if (!envNameRes.has_value()) return std::unexpected(envNameRes.error());
    const Text envName = std::move(*envNameRes);

    if (context.funcName == u"\\begin") {
        // begin...end is similar to left...right
        const EnvironmentSpec *env = builtinRegistry().environment(envName);
        if (env == nullptr) {
            return std::unexpected(makeError(u"No such environment: " + envName, group));
        }
        // Build the environment object. Arguments and other information will
        // be made available to the begin and end methods using properties.
        Text func = u"\\begin{";
        func += envName;
        func += u"}";
        auto argsRes = parser.parseArguments(func, *env);
        if (!argsRes.has_value()) return std::unexpected(argsRes.error());
        EnvironmentContext envContext;
        envContext.mode = parser.mode;
        envContext.envName = envName;
        envContext.parser = &parser;
        auto result = env->handler(envContext, argsRes->args, argsRes->optArgs);
        if (!result.has_value()) return result;
        auto expectRes = parser.expect(u"\\end", false);
        if (!expectRes.has_value()) return std::unexpected(expectRes.error());
        const std::optional<Token> endNameToken = parser.nextToken;
        auto endRes = parser.parseFunction();
        if (!endRes.has_value()) return std::unexpected(endRes.error());
        // 上游 assertNodeType(…, "environment")：expect 保证 lookahead 是
        // \end（本文件登记的 environment 函数），类型语义上保证。
        const EnvironmentNode &end = *nodeAs<EnvironmentNode>(endRes->get());
        if (end.name != envName) {
            Text message = u"Mismatch: \\begin{";
            message += envName;
            message += u"} matched by \\end{";
            message += end.name;
            message += u"}";
            return std::unexpected(endNameToken.has_value() ? makeError(message, *endNameToken)
                                                            : makeError(message));
        }
        // env.handler 返回环境自身的节点类型（如 "array"），非 "environment"
        //（上游 as unknown as ParseNode<"environment"> 的强转在此等价于直接
        // 返回）。
        return result;
    }

    auto node = std::make_unique<EnvironmentNode>();
    node->kind = EnvironmentNode::kKind;
    node->mode = parser.mode;
    node->name = envName;
    node->nameGroup = std::move(nameGroup);
    return node;
}

}  // namespace

void registerEnvironment(Registry &registry) {
    // 上游 type: "environment"、names: ["\begin", "\end"]、numArgs: 1、
    // argTypes: ["text"]（allowedInText 缺省 false、无 builders）。
    FunctionSpec spec;
    spec.type = NodeKind::Environment;
    spec.numArgs = 1;
    spec.argTypes = std::vector<ArgType>{ArgType::Textual};
    spec.handler = environmentHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{},
                            {Text(u"\\begin"), Text(u"\\end")});
}

}  // namespace quicktex
