#ifndef STEER_BACKEND_QUICKTEX_SRC_NAMESPACE_H
#define STEER_BACKEND_QUICKTEX_SRC_NAMESPACE_H

// 移植自上游 Namespace.ts：可分组嵌套的名字空间（宏等可命名物的定义层），
// 用撤销栈实现 TeX 式分组作用域。get/局部 set 常数时间，全局 set 与分组
// 深度成线性。
//
// 与上游的偏离（README「移植约定」）：上游 globalMacros 参数来自
// Settings.macros 并跨渲染共享，QuickTeX 不移植 Settings.macros——每个
// Namespace 的 current 层初始为空，全局 set 只写本 Namespace 对象，不泄漏
// 到其他渲染。

#include <expected>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Macro.h"
#include "quicktex/src/Text.h"

namespace quicktex {

class Namespace {
public:
    // 上游 constructor(builtins = {}, globalMacros = {})；globalMacros 不移植。
    // 缺省构造使用空 builtins 表；MacroExpander 传 builtinMacros()。
    Namespace();
    explicit Namespace(const MacroMap &builtins);

    // 开始新的嵌套分组（上游 undefStack.push({})）。
    void beginGroup();

    // 结束当前分组，恢复分组前的值；栈空时上游抛 ParseError（"Unbalanced
    // namespace destruction…"），这里经 expected 返回。
    [[nodiscard]] std::expected<void, ParseError> endGroup();

    // 结束全部嵌套分组（错误恢复用；循环条件保证不会触发 endGroup 失败）。
    void endGroups();

    // 是否有定义（等价于 get(name) != nullopt；空串定义也算）。
    [[nodiscard]] bool has(TextView name) const;

    // 取当前值；未定义返回 nullopt。返回值拷贝（上游返回值引用语义下，
    // 后续 set 可能覆盖原槽位，拷贝才与上游取值语义一致）。
    [[nodiscard]] std::optional<MacroDefinition> get(TextView name) const;

    // 设置当前值；value 为 nullopt 表示删除。global 语义随上游：全局 set
    // 清掉各层未决撤销并在栈顶记录新值（栈非空时），局部 set 在栈顶记录
    // 旧值一次。注意：只写本 Namespace（无进程级状态）。
    void set(TextView name, std::optional<MacroDefinition> value, bool global = false);

private:
    const MacroMap *m_builtins;               // 共享只读（上游 builtins）
    MacroMap m_current;                       // 上游 current
    std::vector<MacroUndefMap> m_undefStack;  // 上游 undefStack
};

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_NAMESPACE_H
