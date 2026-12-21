#include "quicktex/src/Namespace.h"

// 移植自上游 Namespace.ts（逐方法对应；错误经 std::expected 返回）。

#include <utility>

#include "quicktex/src/ParseError.h"

namespace quicktex {

namespace {

// 上游缺省 builtins = {}；共享一份只读空表。
const MacroMap &emptyMacroMap() {
    static const MacroMap empty;
    return empty;
}

}  // namespace

Namespace::Namespace() : m_builtins(&emptyMacroMap()) {}

Namespace::Namespace(const MacroMap &builtins) : m_builtins(&builtins) {}

void Namespace::beginGroup() { m_undefStack.emplace_back(); }

std::expected<void, ParseError> Namespace::endGroup() {
    if (m_undefStack.empty()) {
        return std::unexpected(
            makeError(u"Unbalanced namespace destruction: attempt to pop global namespace; "
                      u"please report this as a bug"));
    }
    MacroUndefMap undefs = std::move(m_undefStack.back());
    m_undefStack.pop_back();
    for (auto &[name, value] : undefs) {
        if (value.has_value()) {
            m_current.insert_or_assign(name, std::move(*value));
        } else {
            auto existing = m_current.find(name);
            if (existing != m_current.end()) m_current.erase(existing);
        }
    }
    return {};
}

void Namespace::endGroups() {
    while (!m_undefStack.empty()) {
        std::ignore = endGroup();
    }
}

bool Namespace::has(TextView name) const {
    return m_current.contains(name) || m_builtins->contains(name);
}

std::optional<MacroDefinition> Namespace::get(TextView name) const {
    if (auto it = m_current.find(name); it != m_current.end()) return it->second;
    if (auto it = m_builtins->find(name); it != m_builtins->end()) return it->second;
    return std::nullopt;
}

void Namespace::set(TextView name, std::optional<MacroDefinition> value, bool global) {
    if (global) {
        // 全局 set 等价于在所有分组里设置：清掉各层未决撤销，再在栈顶记
        // 新值（栈非空时），以便本环境内局部重置可被撤销。
        for (auto &level : m_undefStack) {
            auto existing = level.find(name);
            if (existing != level.end()) level.erase(existing);
        }
        if (!m_undefStack.empty()) {
            m_undefStack.back().insert_or_assign(Text{name}, value);
        }
    } else if (!m_undefStack.empty()) {
        // 本组结束时撤销本 set（可能撤销到删除），已有撤销项时保留旧值。
        MacroUndefMap &top = m_undefStack.back();
        if (!top.contains(name)) {
            if (auto existing = m_current.find(name); existing != m_current.end()) {
                top.insert_or_assign(Text{name}, existing->second);
            } else {
                top.insert_or_assign(Text{name}, std::nullopt);
            }
        }
    }
    if (value.has_value()) {
        m_current.insert_or_assign(Text{name}, std::move(*value));
    } else {
        auto existing = m_current.find(name);
        if (existing != m_current.end()) m_current.erase(existing);
    }
}

}  // namespace quicktex
