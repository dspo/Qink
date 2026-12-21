#include "Function.h"

// 移植自上游 defineFunction.ts / defineEnvironment.ts 的注册表本体。

#include <cstddef>
#include <memory>

namespace quicktex {

void Registry::defineFunction(FunctionSpec spec, FunctionBuilders builders,
                              std::vector<Text> names) {
    for (Text &name : names) {
        m_functions.insert_or_assign(std::move(name), spec);
    }
    // 上游只在给出 builder 时登记（defineFunction.ts），否则该节点类型保留
    // 既有 builder——后注册的函数不一定带 builder。
    if (builders.mathmlBuilder) {
        defineFunctionBuilders(spec.type, std::move(builders.mathmlBuilder));
    }
}

void Registry::defineFunctionBuilders(const NodeKind type, MathmlBuilder mathmlBuilder) {
    const std::size_t index = static_cast<std::size_t>(type);
    if (m_mathmlBuilders.size() <= index) {
        m_mathmlBuilders.resize(static_cast<std::size_t>(NodeKind::Reflectbox) + 1);
    }
    m_mathmlBuilders[index] = std::move(mathmlBuilder);
}

void Registry::defineEnvironment(EnvironmentSpec spec, MathmlBuilder mathmlBuilder,
                                 std::vector<Text> names) {
    for (Text &name : names) {
        m_environments.insert_or_assign(std::move(name), spec);
    }
    defineFunctionBuilders(spec.type, std::move(mathmlBuilder));
}

const FunctionSpec *Registry::function(const TextView name) const {
    const auto it = m_functions.find(name);
    return it == m_functions.end() ? nullptr : &it->second;
}

const MathmlBuilder *Registry::mathmlBuilder(const NodeKind kind) const {
    const std::size_t index = static_cast<std::size_t>(kind);
    if (index >= m_mathmlBuilders.size()) return nullptr;
    const MathmlBuilder &builder = m_mathmlBuilders[index];
    return builder ? &builder : nullptr;
}

const EnvironmentSpec *Registry::environment(const TextView name) const {
    const auto it = m_environments.find(name);
    return it == m_environments.end() ? nullptr : &it->second;
}

NodePtr normalizeArgument(NodePtr arg) {
    OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(arg.get());
    if (ordgroup != nullptr && ordgroup->body.size() == 1) {
        NodePtr result = std::move(ordgroup->body.front());
        return result;
    }
    return arg;
}

NodeList ordargument(NodePtr arg) {
    OrdgroupNode *ordgroup = nodeAs<OrdgroupNode>(arg.get());
    if (ordgroup != nullptr) {
        return std::move(ordgroup->body);
    }
    NodeList result;
    result.push_back(std::move(arg));
    return result;
}

}  // namespace quicktex
