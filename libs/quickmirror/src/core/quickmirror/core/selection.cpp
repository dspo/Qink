// SelectionRange / EditorSelection 实现：CM6 @codemirror/state 算法的 C++23
// 移植。出处与许可见 src/core/NOTICE。flags 位域、map 内亲和、normalized
// 排序合并与 main 指向保持均照 CM6 原样移植。
#include <quickmirror/core/selection.h>

#include <algorithm>
#include <cstddef>
#include <stdexcept>
#include <utility>

namespace quickmirror {
namespace {

// 负位置夹取到 0（本层无文档长度上下文；正向越界由上层 checkSelection 负责）。
int clipPos(int pos) { return std::max(0, pos); }

// bidiLevel 夹取到 [0, 6]（CM6 用 Math.min(6, level)，此处补下界以符合
// 「越界 clip 不崩」约定）。
int clipBidi(int level) { return std::clamp(level, 0, 6); }

} // namespace

SelectionRange::SelectionRange(int from, int to, int flags, std::optional<int> goalColumn)
    : m_from(from)
    , m_to(to)
    , m_flags(flags)
    , m_goalColumn(goalColumn)
{
    // 照 CM6 原样存储 from/to（允许 from>to 交叉）。非空 range 的 +1/-1 亲和
    // 绑在存储顺序上，排序存储会使多步 map 的 head 分叉，故此处不做规范化。
}

int SelectionRange::from() const { return m_from; }

int SelectionRange::to() const { return m_to; }

int SelectionRange::anchor() const { return (m_flags & Inverted) != 0 ? m_to : m_from; }

int SelectionRange::head() const { return (m_flags & Inverted) != 0 ? m_from : m_to; }

bool SelectionRange::empty() const { return m_from == m_to; }

int SelectionRange::assoc() const
{
    if ((m_flags & AssocBefore) != 0) {
        return -1;
    }
    return (m_flags & AssocAfter) != 0 ? 1 : 0;
}

bool SelectionRange::undirectional() const { return (m_flags & Undirectional) != 0; }

std::optional<int> SelectionRange::bidiLevel() const
{
    const int level = m_flags & BidiLevelMask;
    return level == 7 ? std::nullopt : std::optional<int>(level);
}

std::optional<int> SelectionRange::goalColumn() const { return m_goalColumn; }

int SelectionRange::flags() const { return m_flags; }

SelectionRange SelectionRange::map(const ChangeDesc& change, int assoc) const
{
    int from = 0;
    int to = 0;
    if (empty()) {
        from = to = change.mapPos(m_from, assoc);
    } else {
        from = change.mapPos(m_from, 1);
        to = change.mapPos(m_to, -1);
    }
    if (from == m_from && to == m_to) {
        return *this;
    }
    return SelectionRange(from, to, m_flags, m_goalColumn);
}

SelectionRange SelectionRange::extend(int from, int to, int assoc) const
{
    const int a = anchor();
    if (from <= a && to >= a) {
        return EditorSelection::range(from, to, std::nullopt, std::nullopt, assoc);
    }
    const int head = std::abs(from - a) > std::abs(to - a) ? from : to;
    return EditorSelection::range(a, head, std::nullopt, std::nullopt, assoc);
}

SelectionRange SelectionRange::extend(int pos) const { return extend(pos, pos, 0); }

bool SelectionRange::eq(const SelectionRange& other, bool includeAssoc) const
{
    return anchor() == other.anchor() && head() == other.head()
           && m_goalColumn == other.m_goalColumn
           && (!includeAssoc || !empty() || assoc() == other.assoc());
}

EditorSelection::EditorSelection(std::vector<SelectionRange> ranges, int mainIndex)
    : m_ranges(std::move(ranges))
    , m_mainIndex(mainIndex)
{
}

const SelectionRange& EditorSelection::main() const
{
    return m_ranges[static_cast<std::size_t>(m_mainIndex)];
}

const std::vector<SelectionRange>& EditorSelection::ranges() const { return m_ranges; }

int EditorSelection::mainIndex() const { return m_mainIndex; }

EditorSelection EditorSelection::map(const ChangeDesc& change, int assoc) const
{
    if (change.empty()) {
        return *this;
    }
    std::vector<SelectionRange> mapped;
    mapped.reserve(m_ranges.size());
    for (const SelectionRange& range : m_ranges) {
        mapped.push_back(range.map(change, assoc));
    }
    return create(std::move(mapped), m_mainIndex);
}

bool EditorSelection::eq(const EditorSelection& other, bool includeAssoc) const
{
    if (m_ranges.size() != other.m_ranges.size() || m_mainIndex != other.m_mainIndex) {
        return false;
    }
    for (std::size_t i = 0; i < m_ranges.size(); ++i) {
        if (!m_ranges[i].eq(other.m_ranges[i], includeAssoc)) {
            return false;
        }
    }
    return true;
}

EditorSelection EditorSelection::asSingle() const
{
    if (m_ranges.size() == 1) {
        return *this;
    }
    return EditorSelection({main()}, 0);
}

EditorSelection EditorSelection::addRange(SelectionRange range, bool main) const
{
    std::vector<SelectionRange> ranges;
    ranges.reserve(m_ranges.size() + 1);
    ranges.push_back(std::move(range));
    ranges.insert(ranges.end(), m_ranges.begin(), m_ranges.end());
    return create(std::move(ranges), main ? 0 : m_mainIndex + 1);
}

EditorSelection EditorSelection::replaceRange(SelectionRange range, int which) const
{
    const int index = which < 0 ? m_mainIndex : which;
    if (index < 0 || static_cast<std::size_t>(index) >= m_ranges.size()) {
        throw std::invalid_argument("EditorSelection.replaceRange: which out of range");
    }
    std::vector<SelectionRange> ranges = m_ranges;
    ranges[static_cast<std::size_t>(index)] = std::move(range);
    return create(std::move(ranges), m_mainIndex);
}

EditorSelection EditorSelection::single(int anchor, std::optional<int> head)
{
    return EditorSelection({range(anchor, head.value_or(anchor))}, 0);
}

EditorSelection EditorSelection::create(std::vector<SelectionRange> ranges, int mainIndex)
{
    if (ranges.empty()) {
        throw std::invalid_argument("EditorSelection.create: a selection needs at least one range");
    }
    if (mainIndex < 0 || static_cast<std::size_t>(mainIndex) >= ranges.size()) {
        throw std::invalid_argument("EditorSelection.create: mainIndex out of range");
    }
    // 已排序且互不重叠时走快路径（照 CM6 create 的扫描）。
    int pos = 0;
    for (const SelectionRange& range : ranges) {
        if (range.empty() ? range.from() <= pos : range.from() < pos) {
            return normalized(std::move(ranges), mainIndex);
        }
        pos = range.to();
    }
    return EditorSelection(std::move(ranges), mainIndex);
}

SelectionRange EditorSelection::cursor(int pos, int assoc, std::optional<int> bidiLevel,
                                       std::optional<int> goalColumn)
{
    const int flags = (assoc == 0  ? 0
                       : assoc < 0 ? SelectionRange::AssocBefore
                                   : SelectionRange::AssocAfter)
                      | (bidiLevel ? clipBidi(*bidiLevel) : 7);
    return SelectionRange(clipPos(pos), clipPos(pos), flags, goalColumn);
}

SelectionRange EditorSelection::range(int anchor, int head, std::optional<int> goalColumn,
                                      std::optional<int> bidiLevel, int assoc)
{
    anchor = clipPos(anchor);
    head = clipPos(head);
    int flags = bidiLevel ? clipBidi(*bidiLevel) : 7;
    if (assoc == 0 && anchor != head) {
        assoc = head < anchor ? 1 : -1;
    }
    if (assoc != 0) {
        flags |= assoc < 0 ? SelectionRange::AssocBefore : SelectionRange::AssocAfter;
    }
    if (head < anchor) {
        return SelectionRange(head, anchor, flags | SelectionRange::Inverted, goalColumn);
    }
    return SelectionRange(anchor, head, flags, goalColumn);
}

SelectionRange EditorSelection::undirectionalRange(int from, int to)
{
    return SelectionRange(clipPos(from), clipPos(to), SelectionRange::Undirectional, std::nullopt);
}

EditorSelection EditorSelection::normalized(std::vector<SelectionRange> ranges, int mainIndex)
{
    // 稳定排序按 from（JS Array.sort 稳定）。用原始下标追踪 main，排序后
    // 恢复其新下标（对应 CM6 的 ranges.indexOf(main) 对象身份查找）。
    std::vector<std::pair<SelectionRange, int>> indexed;
    indexed.reserve(ranges.size());
    for (std::size_t i = 0; i < ranges.size(); ++i) {
        indexed.emplace_back(ranges[i], static_cast<int>(i));
    }
    std::stable_sort(indexed.begin(), indexed.end(),
                     [](const auto& a, const auto& b) { return a.first.from() < b.first.from(); });
    const int origMain = mainIndex;
    ranges.clear();
    for (std::size_t i = 0; i < indexed.size(); ++i) {
        if (indexed[i].second == origMain) {
            mainIndex = static_cast<int>(i);
        }
        ranges.push_back(indexed[i].first);
    }

    // 合并重叠 / 重合 range（照 CM6 normalized 的 splice 循环）。
    for (std::size_t i = 1; i < ranges.size(); ++i) {
        const SelectionRange& range = ranges[i];
        const SelectionRange& prev = ranges[i - 1];
        const bool overlap = range.empty() ? range.from() <= prev.to() : range.from() < prev.to();
        if (!overlap) {
            continue;
        }
        const int from = prev.from();
        const int to = std::max(range.to(), prev.to());
        if (static_cast<int>(i) <= mainIndex) {
            --mainIndex;
        }
        // 保留后一个 range 的方向（CM6：range.anchor > range.head）。
        SelectionRange merged = range.anchor() > range.head() ? EditorSelection::range(to, from)
                                                              : EditorSelection::range(from, to);
        ranges[i - 1] = std::move(merged);
        ranges.erase(ranges.begin() + static_cast<std::ptrdiff_t>(i));
        --i;
    }
    return EditorSelection(std::move(ranges), mainIndex);
}

} // namespace quickmirror
namespace quickmirror {

void checkSelection(const EditorSelection& selection, int docLength)
{
    for (const SelectionRange& range : selection.ranges()) {
        if (range.to() > docLength) {
            throw std::invalid_argument("Selection points outside of document");
        }
    }
}

} // namespace quickmirror
