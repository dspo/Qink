// M2 语法层：单个文档的语法镜像与增量解析。
//
// 每视图一份（视图缓存，不属于 EditorState）。持有 Text 快照 + UTF-8 镜像 +
// 每行行首字节偏移（沿用 Text 的约定：行内不含换行，行间隐式一个 '\n'）。
// 事务按 ChangeSet 变更区间局部拼接镜像，再对旧语法树应用 ts_tree_edit
// （按旧坐标逆序）后增量重解析。
//
// 坐标口径：所有公开位置/区间都是 UTF-16 code unit（对齐 Text / QString /
// ChangeSet），半开区间 [from, to)。tree-sitter 内部用 UTF-8 字节，换算只在
// SyntaxDocument 内发生。
//
// 错误容忍：解析错误产生 ERROR 节点，不抛异常；查询/高亮失败返回空结果。
#pragma once

#include <quickmirror/core/text.h>
#include <quickmirror/syntax/syntax_language.h>

#include <QByteArray>
#include <QString>

#include <memory>
#include <optional>
#include <utility>
#include <vector>

namespace quickmirror {

class ChangeSet;
class Transaction;

// 一条高亮片段：UTF-16 半开区间 + 捕获名（见 queries/cpp/highlights.scm）。
struct SyntaxSpan
{
    int from = 0;
    int to = 0;
    QString capture;

    friend bool operator==(const SyntaxSpan&, const SyntaxSpan&) = default;
};

// 一个可折叠节点的文档行区间（0-based，闭区间 [firstLine, lastLine]）。
struct SyntaxFoldRange
{
    int firstLine = 0;
    int lastLine = 0;
    QString nodeType;

    friend bool operator==(const SyntaxFoldRange&, const SyntaxFoldRange&) = default;
};

class SyntaxDocument
{
public:
    // 绑定语言并立即全量解析一次。language 必须比本对象活得久
    // （内置语言都是进程级单例）。
    explicit SyntaxDocument(const Text& text,
                            const SyntaxLanguage& language = SyntaxLanguage::cpp());
    ~SyntaxDocument();

    SyntaxDocument(const SyntaxDocument&) = delete;
    SyntaxDocument& operator=(const SyntaxDocument&) = delete;
    SyntaxDocument(SyntaxDocument&&) = delete;
    SyntaxDocument& operator=(SyntaxDocument&&) = delete;

    // 应用事务：镜像拼接 + 增量重解析。非 docChanged 的事务不动作。
    void applyTransaction(const Transaction& transaction);

    // 应用一份变更集（与 applyTransaction 同一条增量路径）。changes 必须基于
    // text() 的当前内容（changes.length() == text().length()），否则抛
    // std::invalid_argument。供视图层把 16ms 去抖窗口内的多笔事务按序重放。
    void applyChanges(const ChangeSet& changes);

    // 换成另一份文档：重建镜像与行偏移后全量解析。
    void setText(const Text& text);

    [[nodiscard]] const Text& text() const;
    [[nodiscard]] const SyntaxLanguage& language() const;

    // UTF-8 镜像（与 text() 同步，测试与内部换算用；不要长期持有引用）。
    [[nodiscard]] const QByteArray& utf8() const;
    [[nodiscard]] int utf8Size() const;

    // UTF-16 → UTF-8 字节偏移：行首查表 O(1)，行内按行前缀换算 O(行长)。
    // 入参夹取到 [0, text().length()]。
    [[nodiscard]] int utf16ToUtf8(int posUtf16) const;
    // UTF-8 → UTF-16 位置：要求 posUtf8 落在 UTF-8 码点边界（tree-sitter
    // 的节点边界天然满足）；入参夹取到 [0, utf8Size()]。
    [[nodiscard]] int utf8ToUtf16(int posUtf8) const;

    // 高亮：[fromUtf16, toUtf16) 内与语法树匹配的片段，按文档序返回
    // （起点升序；跨度大的在外层先行；同范围时模式序靠后的在后）。
    // 片段被裁剪到入参区间；没有查询时返回空。
    [[nodiscard]] std::vector<SyntaxSpan> highlights(int fromUtf16, int toUtf16) const;

    // 折叠范围：语言 foldNodeTypes 里的节点，跨行（lastLine > firstLine）才返回；
    // 按 (firstLine, lastLine) 升序，嵌套节点各自保留。
    [[nodiscard]] std::vector<SyntaxFoldRange> foldRanges() const;

    // 括号配对：pos 处（或紧邻左侧）的 ()[]{} 与它的配对位置。
    // pos 落在字符串/字符/注释节点内时返回 nullopt；扫描过程同样跳过这些
    // 节点里的括号；找不到配对也返回 nullopt。返回 (较小位置, 较大位置)。
    [[nodiscard]] std::optional<std::pair<int, int>> bracketPairAt(int posUtf16) const;

    // 语法树 S-expression（测试钩：增量与全量对拍）。
    [[nodiscard]] QString debugTreeSExpression() const;

    // 第 line 行（0-based）行首的 UTF-8 字节偏移（测试钩：增量行首表
    // 与全量扫描对拍）。越界返回 -1；末行行首可能与 utf8Size() 相同。
    [[nodiscard]] int lineStartByte(int line) const;

    // 语法树是否含 ERROR / MISSING 节点；没有语法树（解析失败）也返回 true。
    [[nodiscard]] bool hasParseError() const;

    // 是否已有有效语法树（解析未失败）。
    [[nodiscard]] bool hasTree() const;

private:
    struct Data;

    // 重建 UTF-8 镜像与行首偏移表（setText 与事务后使用）。
    void rebuildMirror();
    // 按新镜像全量重建行首偏移表（setText 与增量维护失败时的兜底）。
    void rebuildLineStarts();
    // 单笔编辑的增量行首表维护：oldSize 为编辑前当前镜像大小；
    // 表不一致时返回 false，由 applyChanges 在全部编辑后兜底重建。
    bool updateLineStartsForEdit(int oldByteFrom, int oldByteTo, const QByteArray& inserted,
                                 int oldSize);
    void parseFull();

    // 字节位置 → (行 0-based, 行内字节列)。用私有表示避免公开头依赖 tree-sitter。
    struct BytePoint
    {
        int row = 0;
        int column = 0;
    };
    [[nodiscard]] BytePoint pointAtByte(int byte) const;
    // 在 start 处插入 inserted 后的结束点。
    [[nodiscard]] static BytePoint endPointForInsert(BytePoint start, const QByteArray& inserted);

    std::unique_ptr<Data> m_data;
};

} // namespace quickmirror