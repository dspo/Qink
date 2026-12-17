// M2 语法层：语言定义（tree-sitter grammar + 高亮查询 + 折叠节点类型）。
//
// 一个 SyntaxLanguage 对应一种语言。进程内共享（cpp() 返回静态单例），不可拷贝、
// 可移动。头文件不暴露 tree-sitter 头（语言/查询句柄一律前置声明），消费方
// 需要原始句柄时自行包含 <tree_sitter/api.h>，但公开 API 不依赖它。
#pragma once

#include <QString>
#include <QStringList>

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

struct TSLanguage;
struct TSQuery;

namespace quickmirror {

class SyntaxLanguage
{
public:
    ~SyntaxLanguage();

    SyntaxLanguage(const SyntaxLanguage&) = delete;
    SyntaxLanguage& operator=(const SyntaxLanguage&) = delete;
    SyntaxLanguage(SyntaxLanguage&& other) noexcept;
    SyntaxLanguage& operator=(SyntaxLanguage&& other) noexcept;

    // 内置 C++（tree-sitter-cpp v0.23.4）。首次调用时构造并常驻进程；
    // 即使 grammar ABI 不兼容也不抛异常，返回的对象 isValid() == false，
    // 原因见 errorString()。
    [[nodiscard]] static const SyntaxLanguage& cpp();

    // 语言名（"cpp"）。
    [[nodiscard]] QString name() const;

    // tree-sitter 语言句柄；语言不可用时为 nullptr。
    [[nodiscard]] const TSLanguage* treeSitterLanguage() const;

    // grammar 的 ABI 版本（ts_language_abi_version）；语言不可用时为 0。
    // 构造时已校验落在运行时支持区间内，这里供状态栏/诊断使用。
    [[nodiscard]] uint32_t abiVersion() const;

    // 编译好的高亮查询；查询不可用（编译失败且无兜底）时为 nullptr。
    [[nodiscard]] const TSQuery* highlightsQuery() const;

    // grammar ABI 在受支持区间（[13, 15]）内、语言句柄有效。
    // 高亮查询失败不回退 isValid：语法树本身仍然可用（折叠/括号照常）。
    [[nodiscard]] bool isValid() const;

    // 初始化诊断：ABI 不兼容、资源缺失、查询编译失败（含回退说明）。
    // 一切正常时为空串。
    [[nodiscard]] QString errorString() const;

    // 查询里不支持而整条模式跳过的高亮谓词说明（去重、按模式序）。
    [[nodiscard]] const QStringList& queryWarnings() const;

    // 折叠节点类型集合（grammar 节点名，如 "function_definition"）。
    [[nodiscard]] const std::vector<std::string>& foldNodeTypes() const;

    // 高亮查询是否来自本仓自研的 queries/cpp/highlights.scm。
    // false = 回退到 grammar 自带查询（或没有查询）。
    [[nodiscard]] bool usesOwnHighlights() const;

private:
    struct Data;

    explicit SyntaxLanguage(std::unique_ptr<Data> data);
    [[nodiscard]] static std::unique_ptr<Data> buildCpp();

    // 供 SyntaxDocument 高亮时跳过含不支持谓词的模式（库内契约，不对外）。
    [[nodiscard]] const std::vector<bool>& patternSupported() const;
    friend class SyntaxDocument;

    std::unique_ptr<Data> m_data;
};

} // namespace quickmirror