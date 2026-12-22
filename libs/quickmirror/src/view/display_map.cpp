// DisplayMap 实现：按文档行分块的隐式平衡树（treap）+ 测量代惰性解释。
// 只依据 Clean Room 规格实现，结构取舍见头文件注释。
#include "quickmirror/view/display_map.h"

#include <quickmirror/core/state.h>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <utility>
#include <vector>

namespace quickmirror::view {
namespace {

// 叶块目标容量。规格建议 64–256 行；构建时按 256 上限均分，超过 256 行的
// 文档其叶块不小于约 128 行（文档本身不足 64 行时允许小单块）。
constexpr int kMaxBlock = 256;

constexpr int saturateToInt(std::int64_t value)
{
    return value > std::numeric_limits<int>::max() ? std::numeric_limits<int>::max()
                                                   : static_cast<int>(value);
}

} // namespace

struct DisplayMap::Impl
{
    struct Entry
    {
        int wraps = 1;                // 当前代下的视觉行数；未测量时占位 1
        std::uint64_t generation = 0; // 测量代；0 = 从未测量
        bool hidden = false;          // 折叠隐藏；隐藏行不测量、不计视觉行
    };

    struct Node
    {
        std::vector<Entry> entries; // 1..kMaxBlock 行
        std::unique_ptr<Node> left;
        std::unique_ptr<Node> right;
        std::uint64_t priority = 0;
        int lines = 0;                   // 子树覆盖的文档行数（代无关）
        int hiddenLines = 0;             // 子树中隐藏行数（代无关）
        int measuredLines = 0;           // 子树中当代已测的可见行数（stamp 有效时）
        std::int64_t measuredVisual = 0; // 子树中当代已测可见行的视觉行数之和
        std::uint64_t stamp = 0;         // 摘要所属测量代
    };

    Text text;
    LineMeasure measure;
    IndexedLineMeasure indexedMeasure;
    qreal width = std::numeric_limits<qreal>::quiet_NaN();
    std::uint64_t generation = 1; // 0 保留给「从未测量」
    int revision = 0;
    std::unique_ptr<Node> root;
    std::uint64_t priorityState = 0x9e3779b97f4a7c15ULL;

    // 规范化后的折叠区间（[锚点首行, 末行]，last > first，按首行升序，
    // 隐藏集合两两不相交也不相邻）。空 = 全部展开。
    std::vector<std::pair<int, int>> folds;

    Impl(Text doc, LineMeasure lineMeasure)
        : text(std::move(doc))
        , measure(std::move(lineMeasure))
    {
        std::vector<Entry> entries(static_cast<std::size_t>(text.lines()));
        root = buildTree(entries);
    }

    [[nodiscard]] static int linesOf(const Node* node) { return node ? node->lines : 0; }

    [[nodiscard]] static int blockSize(const Node* node)
    {
        return static_cast<int>(node->entries.size());
    }

    [[nodiscard]] std::uint64_t nextPriority()
    {
        // splitmix64：确定性伪随机，便于复现测试。
        priorityState += 0x9e3779b97f4a7c15ULL;
        std::uint64_t z = priorityState;
        z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
        z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
        return z ^ (z >> 31);
    }

    [[nodiscard]] int effectiveMeasuredLines(const Node* node) const
    {
        return node && node->stamp == generation ? node->measuredLines : 0;
    }

    [[nodiscard]] std::int64_t effectiveMeasuredVisual(const Node* node) const
    {
        return node && node->stamp == generation ? node->measuredVisual : 0;
    }

    // 子树的当前估计视觉行数：已测部分用真实值，未测可见行每行 1，
    // 隐藏行一律 0。hiddenLines 与测量代无关，任何代下都有效。
    [[nodiscard]] std::int64_t treeVisual(const Node* node) const
    {
        if (!node) {
            return 0;
        }
        const int visibleLines = node->lines - node->hiddenLines;
        if (node->stamp != generation) {
            return visibleLines;
        }
        return static_cast<std::int64_t>(visibleLines - node->measuredLines) + node->measuredVisual;
    }

    [[nodiscard]] std::int64_t entryVisual(const Entry& entry) const
    {
        if (entry.hidden) {
            return 0;
        }
        return entry.generation == generation ? entry.wraps : 1;
    }

    [[nodiscard]] std::int64_t blockVisual(const Node* node) const
    {
        std::int64_t sum = 0;
        for (const Entry& entry : node->entries) {
            sum += entryVisual(entry);
        }
        return sum;
    }

    [[nodiscard]] std::int64_t blockVisualPrefix(const Node* node, int count) const
    {
        std::int64_t sum = 0;
        for (int i = 0; i < count; ++i) {
            sum += entryVisual(node->entries[static_cast<std::size_t>(i)]);
        }
        return sum;
    }

    // 折叠区间规范化为「隐藏集合」再合并：每项 [first, last] 隐藏 first+1..last，
    // 隐藏集合重叠或相邻（中间没有可见行）的区间合并，锚点取最小首行。
    // 结果按首行升序且隐藏集合两两不相邻，每个锚点首行都可见。
    [[nodiscard]] static std::vector<std::pair<int, int>>
    normalizeFolds(std::vector<std::pair<int, int>> ranges, int lines)
    {
        if (lines <= 0) {
            return {};
        }
        const int lastLine = lines - 1;
        struct HiddenRange
        {
            int anchor = 0;
            int firstHidden = 0;
            int lastHidden = 0;
        };
        std::vector<HiddenRange> hidden;
        hidden.reserve(ranges.size());
        for (const auto& [rawFirst, rawLast] : ranges) {
            const int first = std::clamp(rawFirst, 0, lastLine);
            const int last = std::clamp(rawLast, 0, lastLine);
            if (last <= first) {
                continue; // 不隐藏任何行
            }
            hidden.push_back({first, first + 1, last});
        }
        std::sort(hidden.begin(), hidden.end(), [](const HiddenRange& a, const HiddenRange& b) {
            return a.firstHidden < b.firstHidden;
        });
        std::vector<std::pair<int, int>> normalized;
        normalized.reserve(hidden.size());
        for (const HiddenRange& range : hidden) {
            if (!normalized.empty()
                && static_cast<std::int64_t>(range.firstHidden)
                       <= static_cast<std::int64_t>(normalized.back().second) + 1) {
                normalized.back().second = std::max(normalized.back().second, range.lastHidden);
            } else {
                normalized.emplace_back(range.anchor, range.lastHidden);
            }
        }
        return normalized;
    }

    // line 是否落在某折叠区间的隐藏段（锚点之后）。
    [[nodiscard]] bool hiddenByFolds(int line) const
    {
        int lo = 0;
        int hi = static_cast<int>(folds.size());
        while (lo < hi) {
            const int mid = lo + (hi - lo) / 2;
            if (folds[static_cast<std::size_t>(mid)].first < line) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo > 0 && line <= folds[static_cast<std::size_t>(lo - 1)].second;
    }

    // 隐藏行映射到所属折叠区间的锚点首行；可见行原样返回。
    [[nodiscard]] int foldAnchor(int line) const
    {
        int lo = 0;
        int hi = static_cast<int>(folds.size());
        while (lo < hi) {
            const int mid = lo + (hi - lo) / 2;
            if (folds[static_cast<std::size_t>(mid)].first < line) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if (lo > 0 && line <= folds[static_cast<std::size_t>(lo - 1)].second) {
            return folds[static_cast<std::size_t>(lo - 1)].first;
        }
        return line;
    }

    [[nodiscard]] int lastVisibleLine() const
    {
        for (int line = text.lines() - 1; line > 0; --line) {
            if (!hiddenByFolds(line)) {
                return line;
            }
        }
        return 0;
    }

    // 按规范化折叠集合（行号）给全部条目重打 hidden 标记；隐藏状态变化的条目
    // 重置为未测量（隐藏期间不保留旧测量，展开后回到估计 1 行）。只有发生标记
    // 变化时才重建树；事务更新后的条目本身已经在树上。
    void retagHidden()
    {
        if (!root) {
            return;
        }
        std::vector<Entry> entries;
        entries.reserve(static_cast<std::size_t>(linesOf(root.get())));
        flatten(root.get(), entries);
        bool changed = false;
        for (int line = 0; line < static_cast<int>(entries.size()); ++line) {
            const bool hidden = hiddenByFolds(line);
            Entry& entry = entries[static_cast<std::size_t>(line)];
            if (entry.hidden == hidden) {
                continue;
            }
            entry.hidden = hidden;
            entry.wraps = 1;
            entry.generation = 0;
            changed = true;
        }
        if (changed) {
            root = buildTree(entries);
        }
    }

    void pull(Node* node)
    {
        int hidden = 0;
        int measured = 0;
        std::int64_t visual = 0;
        for (const Entry& entry : node->entries) {
            if (entry.hidden) {
                ++hidden; // 隐藏行不参与已测行数/已测视觉行和
            } else if (entry.generation == generation) {
                ++measured;
                visual += entry.wraps;
            }
        }
        hidden += node->left ? node->left->hiddenLines : 0;
        hidden += node->right ? node->right->hiddenLines : 0;
        measured += effectiveMeasuredLines(node->left.get());
        visual += effectiveMeasuredVisual(node->left.get());
        measured += effectiveMeasuredLines(node->right.get());
        visual += effectiveMeasuredVisual(node->right.get());
        node->lines = blockSize(node) + linesOf(node->left.get()) + linesOf(node->right.get());
        node->hiddenLines = hidden;
        node->measuredLines = measured;
        node->measuredVisual = visual;
        node->stamp = generation;
    }

    [[nodiscard]] std::unique_ptr<Node> makeNode(std::vector<Entry> entries)
    {
        auto node = std::make_unique<Node>();
        node->entries = std::move(entries);
        node->priority = nextPriority();
        pull(node.get());
        return node;
    }

    std::unique_ptr<Node> mergeTrees(std::unique_ptr<Node> a, std::unique_ptr<Node> b)
    {
        if (!a) {
            return b;
        }
        if (!b) {
            return a;
        }
        if (a->priority <= b->priority) {
            a->right = mergeTrees(std::move(a->right), std::move(b));
            pull(a.get());
            return a;
        }
        b->left = mergeTrees(std::move(a), std::move(b->left));
        pull(b.get());
        return b;
    }

    // 按行号切分：左树覆盖前 k 行。k 落在块内时会把该块拆成两块；
    // applyTransaction 只在块边界调用（另含防御性块内分支）。
    std::pair<std::unique_ptr<Node>, std::unique_ptr<Node>> splitTree(std::unique_ptr<Node> tree,
                                                                      int k)
    {
        if (!tree) {
            return {};
        }
        pull(tree.get());
        const int leftLines = linesOf(tree->left.get());
        const int blockLines = blockSize(tree.get());
        if (k < leftLines) {
            auto [a, b] = splitTree(std::move(tree->left), k);
            tree->left = std::move(b);
            pull(tree.get());
            return {std::move(a), std::move(tree)};
        }
        if (k > leftLines + blockLines) {
            auto [a, b] = splitTree(std::move(tree->right), k - leftLines - blockLines);
            tree->right = std::move(a);
            pull(tree.get());
            return {std::move(tree), std::move(b)};
        }
        if (k == leftLines) {
            auto left = std::move(tree->left);
            pull(tree.get());
            return {std::move(left), std::move(tree)};
        }
        if (k == leftLines + blockLines) {
            auto right = std::move(tree->right);
            pull(tree.get());
            return {std::move(tree), std::move(right)};
        }

        // 块内切分：拆成两个新块节点，保持两侧子树的堆序。
        auto left = std::move(tree->left);
        auto right = std::move(tree->right);
        const auto pivot = static_cast<std::ptrdiff_t>(k - leftLines);
        std::vector<Entry> leftEntries(tree->entries.begin(), tree->entries.begin() + pivot);
        std::vector<Entry> rightEntries(tree->entries.begin() + pivot, tree->entries.end());
        auto a = mergeTrees(std::move(left), makeNode(std::move(leftEntries)));
        auto b = mergeTrees(makeNode(std::move(rightEntries)), std::move(right));
        return {std::move(a), std::move(b)};
    }

    // 把条目按 256 上限均分成叶块（总数 <= 256 时为单块）。
    [[nodiscard]] std::unique_ptr<Node> buildTree(const std::vector<Entry>& entries)
    {
        const int count = static_cast<int>(entries.size());
        if (count == 0) {
            return nullptr;
        }
        const int chunkCount = 1 + (count - 1) / kMaxBlock;
        const int chunkSize = 1 + (count - 1) / chunkCount;
        std::unique_ptr<Node> tree;
        for (int begin = 0; begin < count; begin += chunkSize) {
            const int end = chunkSize > count - begin ? count : begin + chunkSize;
            std::vector<Entry> chunk(entries.begin() + begin, entries.begin() + end);
            tree = mergeTrees(std::move(tree), makeNode(std::move(chunk)));
        }
        return tree;
    }

    void flatten(const Node* node, std::vector<Entry>& out) const
    {
        if (!node) {
            return;
        }
        flatten(node->left.get(), out);
        out.insert(out.end(), node->entries.begin(), node->entries.end());
        flatten(node->right.get(), out);
    }

    struct BlockLocation
    {
        int start = 0;
        int count = 0;
    };

    [[nodiscard]] BlockLocation locateBlock(int line) const
    {
        int base = 0;
        const Node* node = root.get();
        while (node) {
            const int leftLines = linesOf(node->left.get());
            if (line < base + leftLines) {
                node = node->left.get();
                continue;
            }
            const int blockLines = blockSize(node);
            if (line < base + leftLines + blockLines) {
                return {base + leftLines, blockLines};
            }
            base += leftLines + blockLines;
            node = node->right.get();
        }
        return {std::max(0, line), 0};
    }

    // 用 newCount 条未测量行替换 [first, first + count)。
    void replaceRange(int first, int count, int newCount)
    {
        // 多区间事务逆序更新时，树的行数可能与旧文档不同（后续区间已替换）；
        // 行号与行数一律以当前树为准，前面区间的旧行号仍是合法前缀索引。
        const int total = linesOf(root.get());
        first = std::clamp(first, 0, total - 1);
        count = std::clamp(count, 1, total - first);

        // 扩展到块边界，并纳入前后各一个邻块，使重建后的叶块保持 64–256 行。
        BlockLocation firstBlock = locateBlock(first);
        int coverStart = firstBlock.start;
        if (coverStart > 0) {
            coverStart = locateBlock(coverStart - 1).start;
        }
        const int lastLine = first + count - 1;
        BlockLocation lastBlock = locateBlock(lastLine);
        int coverEnd = lastBlock.start + lastBlock.count;
        if (coverEnd < total) {
            const BlockLocation nextBlock = locateBlock(coverEnd);
            coverEnd = nextBlock.start + nextBlock.count;
        }

        auto [left, rest] = splitTree(std::move(root), coverStart);
        auto [middle, right] = splitTree(std::move(rest), coverEnd - coverStart);
        std::vector<Entry> entries;
        const int estimatedSize = coverEnd - coverStart - count + newCount;
        entries.reserve(static_cast<std::size_t>(std::max(0, estimatedSize)));
        flatten(middle.get(), entries);
        middle.reset();

        const auto offset = static_cast<std::ptrdiff_t>(first - coverStart);
        const auto oldCount = static_cast<std::ptrdiff_t>(count);
        entries.erase(entries.begin() + offset, entries.begin() + offset + oldCount);
        entries.insert(entries.begin() + offset, static_cast<std::size_t>(newCount), Entry {});

        auto rebuilt = buildTree(entries);
        root = mergeTrees(mergeTrees(std::move(left), std::move(rebuilt)), std::move(right));
    }

    void resetTo(const Text& doc)
    {
        text = doc;
        folds = normalizeFolds(std::move(folds), doc.lines());
        std::vector<Entry> entries(static_cast<std::size_t>(doc.lines()));
        for (int line = 0; line < doc.lines(); ++line) {
            entries[static_cast<std::size_t>(line)].hidden = hiddenByFolds(line);
        }
        root = buildTree(entries);
        ++revision;
    }

    [[nodiscard]] bool measureRec(Node* node, int localLine, int globalLine)
    {
        const int leftLines = linesOf(node->left.get());
        const int blockLines = blockSize(node);
        if (localLine < leftLines) {
            if (!measureRec(node->left.get(), localLine, globalLine)) {
                return false;
            }
            pull(node);
            return true;
        }
        if (localLine >= leftLines + blockLines) {
            if (!measureRec(node->right.get(), localLine - leftLines - blockLines, globalLine)) {
                return false;
            }
            pull(node);
            return true;
        }
        Entry& entry = node->entries[static_cast<std::size_t>(localLine - leftLines)];
        if (entry.hidden) {
            return false; // 隐藏行不测量、不改变状态
        }
        if (entry.generation == generation) {
            return false;
        }
        int wraps = 1;
        if (indexedMeasure) {
            wraps = indexedMeasure(text.line(globalLine + 1).text, globalLine);
        } else if (measure) {
            wraps = measure(text.line(globalLine + 1).text);
        }
        entry.wraps = std::max(1, wraps);
        entry.generation = generation;
        pull(node);
        return true;
    }

    // 递归作废 [qFirst, qLast] 内条目的测量代（重置为未测量）。返回是否有写回；
    // 仅沿受影响路径 pull 摘要，未触及子树保持原样。
    [[nodiscard]] bool invalidateRangeRec(Node* node, int base, int qFirst, int qLast)
    {
        if (!node) {
            return false;
        }
        const int leftLines = linesOf(node->left.get());
        const int blockStart = base + leftLines;
        const int blockLines = blockSize(node);
        bool changed = false;
        if (node->left && qFirst < blockStart && qLast >= base) {
            changed = invalidateRangeRec(node->left.get(), base, qFirst, qLast) || changed;
        }
        const int entryBegin = std::max(0, qFirst - blockStart);
        const int entryEnd = std::min(blockLines - 1, qLast - blockStart);
        if (entryBegin <= entryEnd) {
            for (int i = entryBegin; i <= entryEnd; ++i) {
                Entry& entry = node->entries[static_cast<std::size_t>(i)];
                if (entry.generation != 0) {
                    entry.generation = 0;
                    entry.wraps = 1;
                    changed = true;
                }
            }
        }
        const int rightBase = blockStart + blockLines;
        if (node->right && qLast >= rightBase && qFirst < rightBase + linesOf(node->right.get())) {
            changed = invalidateRangeRec(node->right.get(), rightBase, qFirst, qLast) || changed;
        }
        if (changed) {
            pull(node);
        }
        return changed;
    }

    [[nodiscard]] int lineCount() const { return text.lines(); }
};

DisplayMap::DisplayMap(Text text, LineMeasure measure)
    : m_impl(std::make_unique<Impl>(std::move(text), std::move(measure)))
{
}

DisplayMap::~DisplayMap() = default;

DisplayMap::DisplayMap(DisplayMap&&) noexcept = default;

DisplayMap& DisplayMap::operator=(DisplayMap&&) noexcept = default;

void DisplayMap::setIndexedMeasure(IndexedLineMeasure measure)
{
    m_impl->indexedMeasure = std::move(measure);
    ++m_impl->generation;
    ++m_impl->revision;
}

void DisplayMap::setWidth(qreal width)
{
    qreal normalized = width;
    if (!std::isfinite(normalized) || normalized < 0) {
        normalized = 0;
    }
    if (normalized == m_impl->width) {
        return;
    }
    m_impl->width = normalized;
    ++m_impl->generation;
    ++m_impl->revision;
}

void DisplayMap::invalidateMeasurements()
{
    ++m_impl->generation;
    ++m_impl->revision;
}

void DisplayMap::invalidateLineRange(int first, int last)
{
    const int total = m_impl->lineCount();
    if (total <= 0) {
        return;
    }
    const int begin = std::clamp(first, 0, total - 1);
    const int end = std::clamp(last, 0, total - 1);
    if (begin > end) {
        return;
    }
    if (m_impl->invalidateRangeRec(m_impl->root.get(), 0, begin, end)) {
        ++m_impl->revision;
    }
}

void DisplayMap::setFoldedLines(std::vector<std::pair<int, int>> ranges)
{
    auto normalized = Impl::normalizeFolds(std::move(ranges), m_impl->lineCount());
    if (normalized == m_impl->folds) {
        return;
    }
    m_impl->folds = std::move(normalized);
    m_impl->retagHidden();
    ++m_impl->revision;
}

void DisplayMap::clearFoldedLines() { setFoldedLines({}); }

bool DisplayMap::isLineHidden(int docLine) const
{
    const int line = std::clamp(docLine, 0, m_impl->lineCount() - 1);
    return m_impl->hiddenByFolds(line);
}

std::vector<std::pair<int, int>> DisplayMap::foldedLines() const { return m_impl->folds; }

void DisplayMap::measureLine(int docLine)
{
    const int line = std::clamp(docLine, 0, m_impl->lineCount() - 1);
    if (m_impl->measureRec(m_impl->root.get(), line, line)) {
        ++m_impl->revision;
    }
}

void DisplayMap::measureRange(int first, int last)
{
    const int begin = std::clamp(first, 0, m_impl->lineCount() - 1);
    const int end = std::clamp(last, 0, m_impl->lineCount() - 1);
    if (begin > end) {
        return;
    }
    bool changed = false;
    for (int line = begin; line <= end; ++line) {
        const bool wrote = m_impl->measureRec(m_impl->root.get(), line, line);
        changed = changed || wrote;
    }
    if (changed) {
        ++m_impl->revision;
    }
}

bool DisplayMap::isStable() const
{
    const Impl::Node* root = m_impl->root.get();
    if (!root) {
        return true;
    }
    if (root->stamp != m_impl->generation) {
        return false;
    }
    // 隐藏行不计入「已测行数」，因此只要求所有可见行已测。
    return root->measuredLines == root->lines - root->hiddenLines;
}

int DisplayMap::revision() const { return m_impl->revision; }

int DisplayMap::lineCount() const { return m_impl->lineCount(); }

int DisplayMap::displayLineCount() const
{
    return saturateToInt(m_impl->treeVisual(m_impl->root.get()));
}

int DisplayMap::wrapCount(int docLine) const
{
    const int target = std::clamp(docLine, 0, m_impl->lineCount() - 1);
    int base = 0;
    const Impl::Node* node = m_impl->root.get();
    while (node) {
        const int leftLines = Impl::linesOf(node->left.get());
        if (target < base + leftLines) {
            node = node->left.get();
            continue;
        }
        const int blockLines = Impl::blockSize(node);
        if (target < base + leftLines + blockLines) {
            const Impl::Entry& entry =
                node->entries[static_cast<std::size_t>(target - base - leftLines)];
            if (entry.hidden) {
                return 0;
            }
            return entry.generation == m_impl->generation ? entry.wraps : 1;
        }
        base += leftLines + blockLines;
        node = node->right.get();
    }
    return 1;
}

int DisplayMap::firstVisualLine(int docLine) const
{
    const int clamped = std::clamp(docLine, 0, m_impl->lineCount() - 1);
    // 隐藏行没有自己的视觉行：映射到所属折叠区间锚点首行的视觉行。
    const int target = m_impl->foldAnchor(clamped);
    std::int64_t visual = 0;
    int base = 0;
    const Impl::Node* node = m_impl->root.get();
    while (node) {
        const int leftLines = Impl::linesOf(node->left.get());
        if (target < base + leftLines) {
            node = node->left.get();
            continue;
        }
        visual += m_impl->treeVisual(node->left.get());
        const int inBlock = target - base - leftLines;
        if (inBlock < Impl::blockSize(node)) {
            visual += m_impl->blockVisualPrefix(node, inBlock);
            return saturateToInt(visual);
        }
        visual += m_impl->blockVisual(node);
        base += leftLines + Impl::blockSize(node);
        node = node->right.get();
    }
    return saturateToInt(visual);
}

int DisplayMap::docLineForVisualLine(int visualLine) const
{
    const int totalVisual = displayLineCount();
    if (totalVisual <= 0) {
        return 0;
    }
    const int target = std::clamp(visualLine, 0, totalVisual - 1);
    std::int64_t seen = 0;
    int base = 0;
    const Impl::Node* node = m_impl->root.get();
    while (node) {
        const int leftLines = Impl::linesOf(node->left.get());
        const std::int64_t leftVisual = m_impl->treeVisual(node->left.get());
        if (target < seen + leftVisual) {
            node = node->left.get();
            continue;
        }
        seen += leftVisual;
        const std::int64_t blockVisual = m_impl->blockVisual(node);
        if (target < seen + blockVisual) {
            const std::int64_t local = target - seen;
            std::int64_t accumulated = 0;
            const int blockLines = Impl::blockSize(node);
            for (int i = 0; i < blockLines; ++i) {
                const std::int64_t width =
                    m_impl->entryVisual(node->entries[static_cast<std::size_t>(i)]);
                if (local < accumulated + width) {
                    return base + leftLines + i;
                }
                accumulated += width;
            }
            // 防御性回退：块内目标只能落在可见行；向前找块内最后一个可见行。
            for (int i = blockLines - 1; i >= 0; --i) {
                if (!node->entries[static_cast<std::size_t>(i)].hidden) {
                    return base + leftLines + i;
                }
            }
            return m_impl->lastVisibleLine();
        }
        seen += blockVisual;
        base += leftLines + Impl::blockSize(node);
        node = node->right.get();
    }
    // 防御性回退：绝不超过显示范围返回隐藏的末行。
    return m_impl->lastVisibleLine();
}

const Text& DisplayMap::text() const { return m_impl->text; }

void DisplayMap::applyTransaction(const Transaction& tr)
{
    if (!tr.docChanged()) {
        return;
    }
    const Text& oldDoc = tr.startState().doc();
    const Text& newDoc = tr.state().doc();
    if (oldDoc.lines() != m_impl->text.lines()) {
        // 调用方未按顺序更新：保守地按全新文档重建（全部未测量）。
        m_impl->resetTo(newDoc);
        return;
    }

    struct RowEdit
    {
        int oldFirst = 0;
        int oldLast = 0;
        int newFirst = 0;
        int newLast = 0;
    };
    std::vector<RowEdit> edits;
    tr.changes().iterChangedRanges([&](int fromA, int toA, int fromB, int toB) {
        const int oldFirst = oldDoc.lineAt(fromA).number - 1;
        const int oldLast = oldDoc.lineAt(toA).number - 1;
        const int newFirst = newDoc.lineAt(fromB).number - 1;
        const int newLast = newDoc.lineAt(toB).number - 1;
        // 旧区间相邻或重叠时合并为一个替换块（规格 §5.1）。
        if (!edits.empty() && oldFirst <= edits.back().oldLast + 1) {
            edits.back().oldLast = std::max(edits.back().oldLast, oldLast);
            edits.back().newLast = std::max(edits.back().newLast, newLast);
        } else {
            edits.push_back({oldFirst, oldLast, newFirst, newLast});
        }
    });

    // 逆序更新：后面的替换不改变前面旧行号的含义。
    for (auto it = edits.rbegin(); it != edits.rend(); ++it) {
        const int oldCount = it->oldLast - it->oldFirst + 1;
        const int newCount = it->newLast - it->newFirst + 1;
        m_impl->replaceRange(it->oldFirst, oldCount, newCount);
    }

    m_impl->text = newDoc;
    // 折叠集合按「行号」保持原样：行数变化时端点夹取并重新规范化；随后按
    // 新行号重打 hidden 标记（展开/隐藏变化的行回到未测量）。折叠为空时无成本。
    if (!m_impl->folds.empty()) {
        m_impl->folds = Impl::normalizeFolds(std::move(m_impl->folds), newDoc.lines());
        m_impl->retagHidden();
    }
    ++m_impl->revision;
}

} // namespace quickmirror::view