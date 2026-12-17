// M2 语法层：UTF-8 镜像、坐标换算、增量解析与查询。
#include <quickmirror/syntax/syntax_document.h>

#include <quickmirror/core/changeset.h>
#include <quickmirror/core/transaction.h>

#include <QRegularExpression>
#include <QSet>
#include <QStringList>

#include <tree_sitter/api.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <memory>
#include <optional>
#include <set>
#include <tuple>
#include <utility>
#include <vector>

namespace quickmirror {

namespace {

// TSParser / TSTree / TSQueryCursor 的 RAII 包装（tree-sitter 是 C API）。
struct ParserDeleter
{
    void operator()(TSParser* parser) const { ts_parser_delete(parser); }
};
struct TreeDeleter
{
    void operator()(TSTree* tree) const { ts_tree_delete(tree); }
};
struct CursorDeleter
{
    void operator()(TSQueryCursor* cursor) const { ts_query_cursor_delete(cursor); }
};

// 语法树游标的 RAII 包装。
class TreeCursor
{
public:
    explicit TreeCursor(TSNode node)
        : m_cursor(ts_tree_cursor_new(node))
    {
    }
    ~TreeCursor() { ts_tree_cursor_delete(&m_cursor); }
    TreeCursor(const TreeCursor&) = delete;
    TreeCursor& operator=(const TreeCursor&) = delete;

    [[nodiscard]] TSNode current() const { return ts_tree_cursor_current_node(&m_cursor); }
    bool gotoFirstChild() { return ts_tree_cursor_goto_first_child(&m_cursor); }
    bool gotoNextSibling() { return ts_tree_cursor_goto_next_sibling(&m_cursor); }
    bool gotoParent() { return ts_tree_cursor_goto_parent(&m_cursor); }

private:
    TSTreeCursor m_cursor;
};

constexpr bool isOpenBracket(char c) { return c == '(' || c == '[' || c == '{'; }

constexpr bool isCloseBracket(char c) { return c == ')' || c == ']' || c == '}'; }

constexpr char matchingOpen(char close)
{
    switch (close) {
    case ')':
        return '(';
    case ']':
        return '[';
    case '}':
        return '{';
    default:
        return '\0';
    }
}

// 落在字符串/字符/注释里的括号不做语法配对（与 EditorView 的约定一致）。
bool isTextualNodeType(const char* type)
{
    static const std::set<std::string, std::less<>> types = {
        "comment",           "string_literal",      "raw_string_literal", "char_literal",
        "system_lib_string", "concatenated_string", "escape_sequence",
    };
    return types.contains(type);
}

QString nodeText(const QByteArray& utf8, TSNode node)
{
    const uint32_t start = ts_node_start_byte(node);
    const uint32_t end = ts_node_end_byte(node);
    if (end <= start || static_cast<qsizetype>(end) > utf8.size()) {
        return {};
    }
    return QString::fromUtf8(utf8.constData() + start, static_cast<qsizetype>(end - start));
}

// 解析一条模式的谓词序列（#eq? / #match? / #any-of? 及 not 版本）。
struct QueryArg
{
    bool isCapture = false;
    QString name; // 捕获名（isCapture）或字面量（否则）
};

struct QueryPredicate
{
    QString name;
    std::vector<QueryArg> args;
};

std::vector<QueryPredicate> predicatesForPattern(const TSQuery* query, uint32_t pattern)
{
    std::vector<QueryPredicate> predicates;
    uint32_t stepCount = 0;
    const TSQueryPredicateStep* steps = ts_query_predicates_for_pattern(query, pattern, &stepCount);
    QueryPredicate current;
    bool started = false;
    for (uint32_t i = 0; i < stepCount; ++i) {
        const TSQueryPredicateStep& step = steps[i];
        if (step.type == TSQueryPredicateStepTypeDone) {
            if (started) {
                predicates.push_back(std::move(current));
            }
            current = QueryPredicate();
            started = false;
            continue;
        }
        if (!started) {
            if (step.type != TSQueryPredicateStepTypeString) {
                continue;
            }
            uint32_t length = 0;
            const char* value = ts_query_string_value_for_id(query, step.value_id, &length);
            QString name = QString::fromUtf8(value, static_cast<qsizetype>(length));
            if (name.startsWith(QLatin1Char('#'))) {
                name.remove(0, 1);
            }
            current.name = name;
            started = true;
            continue;
        }
        uint32_t length = 0;
        const char* value = step.type == TSQueryPredicateStepTypeString
                                ? ts_query_string_value_for_id(query, step.value_id, &length)
                                : ts_query_capture_name_for_id(query, step.value_id, &length);
        QueryArg arg;
        arg.isCapture = step.type == TSQueryPredicateStepTypeCapture;
        arg.name = QString::fromUtf8(value, static_cast<qsizetype>(length));
        current.args.push_back(std::move(arg));
    }
    if (started) {
        predicates.push_back(std::move(current));
    }
    return predicates;
}

QStringList resolveArgument(const QueryArg& arg, const TSQueryMatch& match, const TSQuery* query,
                            const QByteArray& utf8)
{
    if (!arg.isCapture) {
        return {arg.name};
    }
    QStringList texts;
    for (uint32_t i = 0; i < match.capture_count; ++i) {
        const TSQueryCapture& capture = match.captures[i];
        uint32_t length = 0;
        const char* name = ts_query_capture_name_for_id(query, capture.index, &length);
        if (arg.name == QString::fromUtf8(name, static_cast<qsizetype>(length))) {
            texts.append(nodeText(utf8, capture.node));
        }
    }
    return texts;
}

bool evaluatePredicate(const QueryPredicate& predicate, const TSQueryMatch& match,
                       const TSQuery* query, const QByteArray& utf8,
                       QHash<QString, QRegularExpression>& regexCache)
{
    if (predicate.args.empty()) {
        return true;
    }

    std::vector<QStringList> values;
    values.reserve(predicate.args.size());
    for (const QueryArg& arg : predicate.args) {
        QStringList resolved = resolveArgument(arg, match, query, utf8);
        // 捕获没参与本次匹配时无法比较：谓词不成立（not 版本同样按不成立处理，
        // 避免「缺捕获」把模式误放行）。
        if (resolved.isEmpty()) {
            return false;
        }
        values.push_back(std::move(resolved));
    }

    const QString& name = predicate.name;
    if (name == QLatin1String("eq?") || name == QLatin1String("not-eq?")) {
        bool equal = true;
        for (size_t i = 1; i < values.size() && equal; ++i) {
            for (const QString& left : values.front()) {
                for (const QString& right : values.at(i)) {
                    if (left != right) {
                        equal = false;
                        break;
                    }
                }
            }
        }
        return name == QLatin1String("eq?") ? equal : !equal;
    }
    if (name == QLatin1String("match?") || name == QLatin1String("not-match?")) {
        if (values.size() < 2) {
            return false;
        }
        const QString pattern = values.at(1).front();
        auto cached = regexCache.find(pattern);
        if (cached == regexCache.end()) {
            cached = regexCache.insert(pattern, QRegularExpression(pattern));
        }
        const QRegularExpression& regex = cached.value();
        if (!regex.isValid()) {
            return false;
        }
        bool all = true;
        for (const QString& text : values.front()) {
            if (!regex.match(text).hasMatch()) {
                all = false;
                break;
            }
        }
        return name == QLatin1String("match?") ? all : !all;
    }
    if (name == QLatin1String("any-of?") || name == QLatin1String("not-any-of?")) {
        if (values.size() < 2) {
            return false;
        }
        QStringList literals;
        for (size_t i = 1; i < values.size(); ++i) {
            literals.append(values.at(i));
        }
        bool all = true;
        for (const QString& text : values.front()) {
            if (!literals.contains(text)) {
                all = false;
                break;
            }
        }
        return name == QLatin1String("any-of?") ? all : !all;
    }
    // 构造时已过滤不支持的模式；运行期兜底不放行。
    return false;
}

} // namespace

struct SyntaxDocument::Data
{
    ~Data() = default;

    const SyntaxLanguage* language = nullptr;
    Text text;
    QByteArray utf8;
    // 每行行首的字节偏移；elements == text.lines() + 1，末尾元素 == utf8.size()。
    // 事务按编辑逆序局部维护（updateLineStartsForEdit），setText 全量重建。
    std::vector<int> lineByteStarts;
    std::unique_ptr<TSParser, ParserDeleter> parser;
    std::unique_ptr<TSTree, TreeDeleter> tree;
    mutable std::unique_ptr<TSQueryCursor, CursorDeleter> cursor;
    mutable QHash<QString, QRegularExpression> regexCache;
    // 折叠节点类型的符号位图（首次 foldRanges 时按语法缓存）。全树遍历时
    // 用整数符号比较替代每节点对 foldNodeTypes 的逐字符串比较。
    mutable std::vector<uint8_t> foldSymbols;
    mutable bool foldSymbolsReady = false;
    // 每条模式的谓词解析结果（首用时填充；查询本身常量，模式数固定）。
    mutable std::vector<std::vector<QueryPredicate>> predicateCache;
    mutable std::vector<bool> predicateCacheReady;
};

SyntaxDocument::SyntaxDocument(const Text& text, const SyntaxLanguage& language)
    : m_data(std::make_unique<Data>())
{
    m_data->language = &language;
    m_data->parser.reset(ts_parser_new());
    if (m_data->parser != nullptr && language.isValid()) {
        ts_parser_set_language(m_data->parser.get(), language.treeSitterLanguage());
    }
    m_data->text = text;
    rebuildMirror();
    parseFull();
}

SyntaxDocument::~SyntaxDocument() = default;

void SyntaxDocument::setText(const Text& text)
{
    m_data->text = text;
    rebuildMirror();
    parseFull();
}

void SyntaxDocument::rebuildMirror()
{
    const QStringList lines = m_data->text.toLines();
    m_data->utf8.clear();
    m_data->lineByteStarts.assign(static_cast<size_t>(lines.size()) + 1, 0);

    int offset = 0;
    for (qsizetype i = 0; i < lines.size(); ++i) {
        if (i > 0) {
            m_data->utf8.append('\n');
            ++offset;
        }
        m_data->lineByteStarts[static_cast<size_t>(i)] = offset;
        const QByteArray bytes = lines.at(i).toUtf8();
        m_data->utf8.append(bytes);
        offset += static_cast<int>(bytes.size());
    }
    m_data->lineByteStarts[static_cast<size_t>(lines.size())] = offset;
}

void SyntaxDocument::parseFull()
{
    m_data->tree.reset();
    if (m_data->parser == nullptr || m_data->language->treeSitterLanguage() == nullptr) {
        return;
    }
    if (static_cast<uint64_t>(m_data->utf8.size()) > UINT32_MAX) {
        return; // tree-sitter 的字节位置是 uint32；超大文档不支持
    }
    TSTree* tree = ts_parser_parse_string(m_data->parser.get(), nullptr, m_data->utf8.constData(),
                                          static_cast<uint32_t>(m_data->utf8.size()));
    m_data->tree.reset(tree);
}

void SyntaxDocument::applyTransaction(const Transaction& transaction)
{
    if (!transaction.docChanged()) {
        return;
    }
    applyChanges(transaction.changes());
}

void SyntaxDocument::applyChanges(const ChangeSet& changes)
{
    if (changes.empty()) {
        return;
    }

    const Text newText = changes.apply(m_data->text);

    struct Edit
    {
        int oldByteFrom = 0;
        int oldByteTo = 0;
        BytePoint startPoint;
        BytePoint oldEndPoint;
        QByteArray inserted;
    };
    std::vector<Edit> edits;

    changes.iterChangedRanges(
        [&](int fromA, int toA, int fromB, int toB) {
            Edit edit;
            edit.oldByteFrom = utf16ToUtf8(fromA);
            edit.oldByteTo = utf16ToUtf8(toA);
            edit.startPoint = pointAtByte(edit.oldByteFrom);
            edit.oldEndPoint = pointAtByte(edit.oldByteTo);
            edit.inserted = newText.sliceString(fromB, toB).toUtf8();
            edits.push_back(std::move(edit));
        },
        true);

    if (edits.empty()) {
        m_data->text = newText;
        return;
    }

    // ts_tree_edit 必须在旧语法树上按旧坐标逆序应用；镜像也逆序拼接，保证
    // 每个编辑的旧字节区间仍然有效。行首表随每笔编辑增量维护（见下）。
    bool lineStartsConsistent = true;
    for (auto it = edits.rbegin(); it != edits.rend(); ++it) {
        if (m_data->tree != nullptr) {
            const BytePoint newEndPoint = endPointForInsert(it->startPoint, it->inserted);
            TSInputEdit inputEdit {};
            inputEdit.start_byte = static_cast<uint32_t>(it->oldByteFrom);
            inputEdit.old_end_byte = static_cast<uint32_t>(it->oldByteTo);
            inputEdit.new_end_byte = static_cast<uint32_t>(it->oldByteFrom + it->inserted.size());
            inputEdit.start_point = TSPoint {static_cast<uint32_t>(it->startPoint.row),
                                             static_cast<uint32_t>(it->startPoint.column)};
            inputEdit.old_end_point = TSPoint {static_cast<uint32_t>(it->oldEndPoint.row),
                                               static_cast<uint32_t>(it->oldEndPoint.column)};
            inputEdit.new_end_point = TSPoint {static_cast<uint32_t>(newEndPoint.row),
                                               static_cast<uint32_t>(newEndPoint.column)};
            ts_tree_edit(m_data->tree.get(), &inputEdit);
        }
        // 逆序处理时，更高位的编辑已经同时改过镜像与行首表：当前编辑的
        // lower 区（[0, oldByteFrom)）不受影响，[oldByteFrom, oldByteTo) 仍是
        // 旧字节；higher 区的行首已按各自 delta 平移，因此这里只需处理
        // 「本区间内的行首 + 本区间之后的整体平移」。
        const int oldSize = static_cast<int>(m_data->utf8.size());
        if (lineStartsConsistent) {
            lineStartsConsistent =
                updateLineStartsForEdit(it->oldByteFrom, it->oldByteTo, it->inserted, oldSize);
        }
        m_data->utf8.replace(it->oldByteFrom, it->oldByteTo - it->oldByteFrom, it->inserted);
    }

    m_data->text = newText;

    // 防御：增量维护的结果必须与 text 的行数/镜像长度一致，且表非递减
    // （文档以 '\n' 结尾时末行行首 == 末尾哨兵，故不能要求严格递增）。
    // 任何一项不满足都退回一次全量扫描，避免把坏表带到后续坐标换算。
    const auto& starts = m_data->lineByteStarts;
    const bool lineStartsValid = lineStartsConsistent
                                 && starts.size() == static_cast<size_t>(m_data->text.lines()) + 1
                                 && !starts.empty() && starts.front() == 0
                                 && starts.back() == static_cast<int>(m_data->utf8.size())
                                 && std::is_sorted(starts.begin(), starts.end());
    if (!lineStartsValid) {
        rebuildLineStarts();
    }

    if (m_data->parser == nullptr || m_data->language->treeSitterLanguage() == nullptr
        || static_cast<uint64_t>(m_data->utf8.size()) > UINT32_MAX) {
        m_data->tree.reset();
        return;
    }
    // 旧树已按同样的编辑序列 ts_tree_edit 过，可复用未变子树；旧树为空时
    // 等价于全量解析（例如上一轮解析失败后的恢复）。
    TSTree* tree =
        ts_parser_parse_string(m_data->parser.get(), m_data->tree.get(), m_data->utf8.constData(),
                               static_cast<uint32_t>(m_data->utf8.size()));
    m_data->tree.reset(tree);
}

void SyntaxDocument::rebuildLineStarts()
{
    m_data->lineByteStarts.clear();
    m_data->lineByteStarts.push_back(0);
    const char* bytes = m_data->utf8.constData();
    const int size = static_cast<int>(m_data->utf8.size());
    for (int i = 0; i < size; ++i) {
        if (bytes[i] == '\n') {
            m_data->lineByteStarts.push_back(i + 1);
        }
    }
    m_data->lineByteStarts.resize(static_cast<size_t>(m_data->text.lines()) + 1, size);
}

bool SyntaxDocument::updateLineStartsForEdit(int oldByteFrom, int oldByteTo,
                                             const QByteArray& inserted, int oldSize)
{
    auto& starts = m_data->lineByteStarts;
    // 不变量：表 = 每行行首（0-based）+ 末尾哨兵（== 当前镜像长度）。
    if (starts.size() < 2 || starts.back() != oldSize || oldByteFrom < 0 || oldByteTo < oldByteFrom
        || oldByteTo > oldSize) {
        return false;
    }

    // 旧区间 [oldByteFrom, oldByteTo) 内每个 '\n' 恰好对应一个待删除行首
    // （换行后一字节）：行首 > oldByteFrom 且 <= oldByteTo。oldByteFrom 本身
    // 若是行首则保留——该行的前缀没有变。
    const char* bytes = m_data->utf8.constData();
    const int oldNewlines =
        static_cast<int>(std::count(bytes + oldByteFrom, bytes + oldByteTo, '\n'));
    const auto realEnd = starts.end() - 1; // 末尾哨兵不参与区间匹配
    const auto eraseFirst = std::upper_bound(starts.begin(), realEnd, oldByteFrom);
    const auto eraseLast = std::upper_bound(eraseFirst, realEnd, oldByteTo);
    if (eraseLast - eraseFirst != oldNewlines) {
        return false;
    }
    // pop_back 会让尾后迭代器失效，先换算成下标再擦除。
    const auto eraseFirstIndex = eraseFirst - starts.begin();
    const auto eraseLastIndex = eraseLast - starts.begin();

    starts.pop_back();
    const auto insertPos =
        starts.erase(starts.begin() + eraseFirstIndex, starts.begin() + eraseLastIndex);

    // 新行首 = oldByteFrom + 插入文本中每个 '\n' 之后的位置；严格大于
    // oldByteFrom、<= oldByteFrom + inserted.size()。
    std::vector<int> insertedStarts;
    insertedStarts.reserve(static_cast<size_t>(inserted.size()));
    for (qsizetype i = 0; i < inserted.size(); ++i) {
        if (inserted.at(i) == '\n') {
            insertedStarts.push_back(oldByteFrom + static_cast<int>(i) + 1);
        }
    }
    const auto insertedBegin =
        starts.insert(insertPos, insertedStarts.begin(), insertedStarts.end());

    // 被替换区间之后（> oldByteTo）的旧行首整体平移 delta；哨兵同样平移。
    // 插入的新行首全部 <= oldByteTo + delta，平移后的旧行首全部 > oldByteTo
    // + delta，因此最终表仍非递减。
    const int delta = static_cast<int>(inserted.size()) - (oldByteTo - oldByteFrom);
    const auto shiftBegin = insertedBegin + static_cast<std::ptrdiff_t>(insertedStarts.size());
    std::transform(shiftBegin, starts.end(), shiftBegin,
                   [delta](int value) { return value + delta; });
    starts.push_back(oldSize + delta);
    return true;
}

SyntaxDocument::BytePoint SyntaxDocument::pointAtByte(int byte) const
{
    const int lineCount = m_data->text.lines();
    const auto begin = m_data->lineByteStarts.begin();
    const auto end = begin + lineCount; // 只看行首，末尾哨兵不参与
    const int index = static_cast<int>(std::upper_bound(begin, end, byte) - begin) - 1;
    const int line = std::clamp(index, 0, lineCount - 1);
    return BytePoint {line, byte - m_data->lineByteStarts[static_cast<size_t>(line)]};
}

SyntaxDocument::BytePoint SyntaxDocument::endPointForInsert(BytePoint start,
                                                            const QByteArray& inserted)
{
    int newlines = 0;
    int column = start.column;
    for (char byte : inserted) {
        if (byte == '\n') {
            ++newlines;
            column = 0;
        } else {
            ++column;
        }
    }
    return BytePoint {start.row + newlines, column};
}

int SyntaxDocument::utf16ToUtf8(int posUtf16) const
{
    const int length = m_data->text.length();
    const int pos = std::clamp(posUtf16, 0, length);
    const Line line = m_data->text.lineAt(pos);
    const int lineIndex = line.number - 1;
    const int within = pos - line.from;
    const int lineStart = m_data->lineByteStarts[static_cast<size_t>(lineIndex)];
    if (within <= 0) {
        return lineStart;
    }
    const QByteArray prefix = line.text.left(within).toUtf8();
    return lineStart + static_cast<int>(prefix.size());
}

int SyntaxDocument::utf8ToUtf16(int posUtf8) const
{
    const int size = static_cast<int>(m_data->utf8.size());
    const int pos = std::clamp(posUtf8, 0, size);
    const int lineCount = m_data->text.lines();
    const auto begin = m_data->lineByteStarts.begin();
    const auto end = begin + lineCount;
    const int index = static_cast<int>(std::upper_bound(begin, end, pos) - begin) - 1;
    const int line = std::clamp(index, 0, lineCount - 1);
    const int lineStart = m_data->lineByteStarts[static_cast<size_t>(line)];
    const int byteCount = pos - lineStart;
    const int units =
        byteCount <= 0
            ? 0
            : static_cast<int>(
                  QString::fromUtf8(m_data->utf8.constData() + lineStart, byteCount).size());
    return m_data->text.line(line + 1).from + units;
}

const Text& SyntaxDocument::text() const { return m_data->text; }

const SyntaxLanguage& SyntaxDocument::language() const { return *m_data->language; }

const QByteArray& SyntaxDocument::utf8() const { return m_data->utf8; }

int SyntaxDocument::utf8Size() const { return static_cast<int>(m_data->utf8.size()); }

std::vector<SyntaxSpan> SyntaxDocument::highlights(int fromUtf16, int toUtf16) const
{
    std::vector<SyntaxSpan> spans;
    const TSQuery* query = m_data->language->highlightsQuery();
    if (m_data->tree == nullptr || query == nullptr) {
        return spans;
    }

    const int length = m_data->text.length();
    const int from = std::clamp(fromUtf16, 0, length);
    const int to = std::clamp(toUtf16, 0, length);
    if (from >= to) {
        return spans;
    }
    const int byteFrom = utf16ToUtf8(from);
    const int byteTo = utf16ToUtf8(to);
    if (byteFrom >= byteTo) {
        return spans;
    }

    if (m_data->cursor == nullptr) {
        m_data->cursor.reset(ts_query_cursor_new());
        if (m_data->cursor == nullptr) {
            return spans;
        }
    }
    TSQueryCursor* cursor = m_data->cursor.get();

    struct OrderedSpan
    {
        SyntaxSpan span;
        uint32_t pattern = 0;
    };
    std::vector<OrderedSpan> ordered;

    ts_query_cursor_set_byte_range(cursor, static_cast<uint32_t>(byteFrom),
                                   static_cast<uint32_t>(byteTo));
    ts_query_cursor_exec(cursor, query, ts_tree_root_node(m_data->tree.get()));

    const uint32_t patternCount = ts_query_pattern_count(query);
    if (m_data->predicateCache.size() < patternCount) {
        m_data->predicateCache.resize(patternCount);
        m_data->predicateCacheReady.resize(patternCount, false);
    }

    TSQueryMatch match {};
    const auto& patternSupported = m_data->language->patternSupported();
    while (ts_query_cursor_next_match(cursor, &match)) {
        if (match.pattern_index < patternSupported.size()
            && !patternSupported[match.pattern_index]) {
            continue;
        }
        if (!m_data->predicateCacheReady.at(match.pattern_index)) {
            m_data->predicateCache.at(match.pattern_index) =
                predicatesForPattern(query, match.pattern_index);
            m_data->predicateCacheReady.at(match.pattern_index) = true;
        }
        bool accepted = true;
        for (const QueryPredicate& predicate : m_data->predicateCache.at(match.pattern_index)) {
            if (!evaluatePredicate(predicate, match, query, m_data->utf8, m_data->regexCache)) {
                accepted = false;
                break;
            }
        }
        if (!accepted) {
            continue;
        }
        for (uint32_t i = 0; i < match.capture_count; ++i) {
            const TSQueryCapture& capture = match.captures[i];
            int spanFrom = utf8ToUtf16(static_cast<int>(ts_node_start_byte(capture.node)));
            int spanTo = utf8ToUtf16(static_cast<int>(ts_node_end_byte(capture.node)));
            spanFrom = std::max(spanFrom, from);
            spanTo = std::min(spanTo, to);
            if (spanFrom >= spanTo) {
                continue;
            }
            uint32_t nameLength = 0;
            const char* name = ts_query_capture_name_for_id(query, capture.index, &nameLength);
            ordered.push_back(OrderedSpan {
                SyntaxSpan {spanFrom, spanTo,
                            QString::fromUtf8(name, static_cast<qsizetype>(nameLength))},
                match.pattern_index});
        }
    }

    // 文档序：起点升序；同起点时跨度大的在前（外层先应用）；同范围时模式序
    // 靠后的在后，从而覆盖靠前的通用捕获。
    std::stable_sort(ordered.begin(), ordered.end(),
                     [](const OrderedSpan& a, const OrderedSpan& b) {
                         if (a.span.from != b.span.from) {
                             return a.span.from < b.span.from;
                         }
                         if (a.span.to != b.span.to) {
                             return a.span.to > b.span.to;
                         }
                         return a.pattern < b.pattern;
                     });

    spans.reserve(ordered.size());
    std::set<std::tuple<int, int, QString>> seen;
    for (const OrderedSpan& entry : ordered) {
        if (seen.insert({entry.span.from, entry.span.to, entry.span.capture}).second) {
            spans.push_back(entry.span);
        }
    }
    return spans;
}

std::vector<SyntaxFoldRange> SyntaxDocument::foldRanges() const
{
    std::vector<SyntaxFoldRange> ranges;
    if (m_data->tree == nullptr) {
        return ranges;
    }

    // 折叠类型是 grammar 的符号 ID；全树遍历按整数匹配，避免每个节点都做
    // 一轮节点名字符串比较（50k 行文档实测省约 3–4 ms；剩余为游标遍历成本）。
    // ts_node_symbol 已解析别名，与 ts_node_type 返回的名字一一对应。
    if (!m_data->foldSymbolsReady) {
        const TSLanguage* language = m_data->language->treeSitterLanguage();
        const uint32_t symbolCount = language != nullptr ? ts_language_symbol_count(language) : 0;
        m_data->foldSymbols.assign(symbolCount, 0);
        if (language != nullptr) {
            for (const std::string& name : m_data->language->foldNodeTypes()) {
                const TSSymbol symbol = ts_language_symbol_for_name(
                    language, name.data(), static_cast<uint32_t>(name.size()), true);
                if (symbol != 0 && symbol < symbolCount) {
                    m_data->foldSymbols[static_cast<size_t>(symbol)] = 1;
                }
            }
        }
        m_data->foldSymbolsReady = true;
    }
    const std::vector<uint8_t>& foldSymbols = m_data->foldSymbols;

    TreeCursor cursor(ts_tree_root_node(m_data->tree.get()));
    while (true) {
        const TSNode node = cursor.current();
        const TSSymbol symbol = ts_node_symbol(node);
        if (symbol < foldSymbols.size() && foldSymbols[static_cast<size_t>(symbol)] != 0) {
            const TSPoint start = ts_node_start_point(node);
            TSPoint end = ts_node_end_point(node);
            int firstLine = static_cast<int>(start.row);
            int lastLine = static_cast<int>(end.row);
            if (end.column == 0 && lastLine > firstLine) {
                --lastLine; // 节点正好结束在行首：不把下一行算进折叠区
            }
            if (lastLine > firstLine) {
                ranges.push_back(
                    SyntaxFoldRange {firstLine, lastLine, QString::fromUtf8(ts_node_type(node))});
            }
        }

        if (cursor.gotoFirstChild()) {
            continue;
        }
        while (!cursor.gotoNextSibling()) {
            if (!cursor.gotoParent()) {
                goto done;
            }
        }
    }
done:
    std::stable_sort(ranges.begin(), ranges.end(),
                     [](const SyntaxFoldRange& a, const SyntaxFoldRange& b) {
                         if (a.firstLine != b.firstLine) {
                             return a.firstLine < b.firstLine;
                         }
                         return a.lastLine < b.lastLine;
                     });
    return ranges;
}

std::optional<std::pair<int, int>> SyntaxDocument::bracketPairAt(int posUtf16) const
{
    if (m_data->tree == nullptr || m_data->utf8.isEmpty()) {
        return std::nullopt;
    }
    const int length = m_data->text.length();
    const int pos = std::clamp(posUtf16, 0, length);
    const int bytePos = utf16ToUtf8(pos);

    const QByteArray& utf8 = m_data->utf8;
    int candidate = -1;
    if (bytePos < utf8.size()
        && (isOpenBracket(utf8.at(bytePos)) || isCloseBracket(utf8.at(bytePos)))) {
        candidate = bytePos;
    } else if (bytePos > 0
               && (isOpenBracket(utf8.at(bytePos - 1)) || isCloseBracket(utf8.at(bytePos - 1)))) {
        candidate = bytePos - 1;
    }
    if (candidate < 0) {
        return std::nullopt;
    }

    // 字符串/字符/注释里的括号不参与配对：起点在内直接放弃；扫描途中遇到
    // 也跳过（否则注释里的 "}" 会把外层大括号提前配掉）。
    const TSNode root = ts_tree_root_node(m_data->tree.get());
    const auto inTextualNode = [&root](int byte) {
        TSNode node = ts_node_descendant_for_byte_range(root, static_cast<uint32_t>(byte),
                                                        static_cast<uint32_t>(byte + 1));
        while (!ts_node_is_null(node)) {
            if (isTextualNodeType(ts_node_type(node))) {
                return true;
            }
            node = ts_node_parent(node);
        }
        return false;
    };
    if (inTextualNode(candidate)) {
        return std::nullopt;
    }

    const char start = utf8.at(candidate);
    int match = -1;
    if (isOpenBracket(start)) {
        std::vector<char> stack;
        for (qsizetype i = candidate; i < utf8.size() && match < 0; ++i) {
            const char c = utf8.at(i);
            if (!isOpenBracket(c) && !isCloseBracket(c)) {
                continue;
            }
            if (static_cast<int>(i) != candidate && inTextualNode(static_cast<int>(i))) {
                continue;
            }
            if (isOpenBracket(c)) {
                stack.push_back(c);
            } else if (isCloseBracket(c)) {
                if (!stack.empty() && matchingOpen(c) == stack.back()) {
                    stack.pop_back();
                    if (stack.empty()) {
                        match = static_cast<int>(i);
                    }
                }
            }
        }
    } else {
        std::vector<char> stack;
        for (qsizetype i = candidate; i >= 0 && match < 0; --i) {
            const char c = utf8.at(i);
            if (!isOpenBracket(c) && !isCloseBracket(c)) {
                continue;
            }
            if (static_cast<int>(i) != candidate && inTextualNode(static_cast<int>(i))) {
                continue;
            }
            if (isCloseBracket(c)) {
                stack.push_back(c);
            } else if (isOpenBracket(c)) {
                if (!stack.empty() && matchingOpen(stack.back()) == c) {
                    stack.pop_back();
                    if (stack.empty()) {
                        match = static_cast<int>(i);
                    }
                }
            }
        }
    }
    if (match < 0) {
        return std::nullopt;
    }
    const int first = std::min(candidate, match);
    const int second = std::max(candidate, match);
    return std::make_pair(utf8ToUtf16(first), utf8ToUtf16(second));
}

QString SyntaxDocument::debugTreeSExpression() const
{
    if (m_data->tree == nullptr) {
        return QString();
    }
    char* text = ts_node_string(ts_tree_root_node(m_data->tree.get()));
    if (text == nullptr) {
        return QString();
    }
    const QString result = QString::fromUtf8(text);
    std::free(text);
    return result;
}

int SyntaxDocument::lineStartByte(int line) const
{
    if (line < 0 || line >= m_data->text.lines()) {
        return -1;
    }
    return m_data->lineByteStarts[static_cast<size_t>(line)];
}

bool SyntaxDocument::hasParseError() const
{
    if (m_data->tree == nullptr) {
        return true;
    }
    return ts_node_has_error(ts_tree_root_node(m_data->tree.get()));
}

bool SyntaxDocument::hasTree() const { return m_data->tree != nullptr; }

} // namespace quickmirror