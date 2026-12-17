// Text 持久化 rope 实现。算法移植自 CodeMirror 6 @codemirror/state（MIT）。
// 出处与许可见 src/core/NOTICE。下方各算法与 CM6 dist/index.js 的
// Text / TextLeaf / TextNode / RawTextCursor / PartialTextCursor / LineCursor 对应。
#include "quickmirror/core/text.h"

#include <QStringView>

#include <algorithm>
#include <limits>
#include <utility>

namespace quickmirror {
namespace {

constexpr int kBranch = 32;     // Tree.Branch
constexpr int kBranchShift = 5; // Tree.BranchShift

// Open 标志（CM6 Open.From / Open.To）：decompose 时标记边界是否开放以便合并。
enum class Open : int
{
    None = 0,
    From = 1,
    To = 2,
};

constexpr Open operator|(Open a, Open b)
{
    return static_cast<Open>(static_cast<int>(a) | static_cast<int>(b));
}

constexpr Open operator&(Open a, Open b)
{
    return static_cast<Open>(static_cast<int>(a) & static_cast<int>(b));
}

constexpr bool has(Open flags, Open bit)
{
    return (static_cast<int>(flags) & static_cast<int>(bit)) != 0;
}

int strLen(const QString& s) { return static_cast<int>(s.size()); }

// CM6 textLength：行数组的总 UTF-16 长度（行间换行各计 1）。
int textLength(const QVector<QString>& text)
{
    int length = -1;
    for (const QString& line : text) {
        length += strLen(line) + 1;
    }
    return length;
}

// CM6 appendText：把 text 中 [from, to) 覆盖的行追加到 target，首段并入 target 末行。
QVector<QString> appendText(const QVector<QString>& text, QVector<QString> target, int from = 0,
                            int to = std::numeric_limits<int>::max())
{
    int pos = 0;
    bool first = true;
    const int count = static_cast<int>(text.size());
    for (int i = 0; i < count && pos <= to; ++i) {
        QString line = text.at(i);
        const int end = pos + strLen(line);
        if (end >= from) {
            if (end > to) {
                line = line.first(to - pos);
            }
            if (pos < from) {
                line = line.mid(from - pos);
            }
            if (first) {
                target.last() += line;
                first = false;
            } else {
                target.push_back(line);
            }
        }
        pos = end + 1;
    }
    return target;
}

// CM6 sliceText：切出 [from, to) 的行数组（至少 1 行）。
QVector<QString> sliceText(const QVector<QString>& text, int from, int to)
{
    return appendText(text, QVector<QString> {QString()}, from, to);
}

// CM6 clip：from 夹到 [0, length]，to 夹到 [from, length]。
void clip(int length, int& from, int& to)
{
    from = std::max(0, std::min(length, from));
    to = std::max(from, std::min(length, to));
}

} // namespace

// ---- 内部节点 -------------------------------------------------------------

struct Text::Node
{
    int length = 0;
    int lines = 0;
    bool leaf = false;

    Node(bool isLeaf, int len, int ln)
        : length(len)
        , lines(ln)
        , leaf(isLeaf)
    {
    }
    virtual ~Node() = default;
    Node(const Node&) = delete;
    Node& operator=(const Node&) = delete;

    virtual int itemCount() const noexcept = 0;
    virtual Line lineInner(int target, bool isLine, int line, int offset) const = 0;
    virtual void decompose(const std::shared_ptr<const Node>& self, int from, int to,
                           QVector<std::shared_ptr<const Node>>& target, Open open) const = 0;
    virtual QString sliceString(int from, int to, const QString& lineSep) const = 0;
    virtual void flatten(QStringList& target) const = 0;
    virtual int scanIdentical(const Node& other, int dir) const = 0;
    virtual int depth() const = 0;
};

struct Text::Leaf final : Text::Node
{
    QVector<QString> text;

    explicit Leaf(QVector<QString> t)
        : Node(true, textLength(t), static_cast<int>(t.size()))
        , text(std::move(t))
    {
    }
    Leaf(QVector<QString> t, int len)
        : Node(true, len, static_cast<int>(t.size()))
        , text(std::move(t))
    {
    }

    int itemCount() const noexcept override { return static_cast<int>(text.size()); }

    Line lineInner(int target, bool isLine, int line, int offset) const override
    {
        for (int i = 0;; ++i) {
            const QString& s = text.at(i);
            const int end = offset + strLen(s);
            if ((isLine ? line : end) >= target) {
                return Line {offset, end, line, s};
            }
            offset = end + 1;
            ++line;
        }
    }

    void decompose(const std::shared_ptr<const Node>& self, int from, int to,
                   QVector<std::shared_ptr<const Node>>& target, Open open) const override
    {
        std::shared_ptr<const Node> piece;
        if (from <= 0 && to >= length) {
            piece = self;
        } else {
            piece = std::make_shared<Leaf>(sliceText(text, from, to),
                                           std::min(to, length) - std::max(0, from));
        }
        if (has(open, Open::From)) {
            const std::shared_ptr<const Node> prev = target.back();
            target.removeLast();
            const auto& prevLeaf = static_cast<const Leaf&>(*prev);
            const auto& curLeaf = static_cast<const Leaf&>(*piece);
            QVector<QString> joined = appendText(curLeaf.text, prevLeaf.text, 0, curLeaf.length);
            if (static_cast<int>(joined.size()) <= kBranch) {
                target.push_back(
                    std::make_shared<Leaf>(std::move(joined), prev->length + piece->length));
            } else {
                const int mid = static_cast<int>(joined.size()) >> 1;
                target.push_back(std::make_shared<Leaf>(joined.first(mid)));
                target.push_back(std::make_shared<Leaf>(joined.mid(mid)));
            }
        } else {
            target.push_back(std::move(piece));
        }
    }

    QString sliceString(int from, int to, const QString& lineSep) const override
    {
        clip(length, from, to);
        QString result;
        int pos = 0;
        const int count = static_cast<int>(text.size());
        for (int i = 0; pos <= to && i < count; ++i) {
            const QString& line = text.at(i);
            const int end = pos + strLen(line);
            if (pos > from && i > 0) {
                result += lineSep;
            }
            if (from < end && to > pos) {
                const int start = std::max(0, from - pos);
                result += line.mid(start, to - pos - start);
            }
            pos = end + 1;
        }
        return result;
    }

    void flatten(QStringList& target) const override
    {
        for (const QString& line : text) {
            target.push_back(line);
        }
    }

    int scanIdentical(const Node&, int) const override { return 0; }
    int depth() const override { return 1; }

    // CM6 TextLeaf.split：按 32 行一组切成叶子。
    static QVector<std::shared_ptr<const Node>> split(const QVector<QString>& text,
                                                      QVector<std::shared_ptr<const Node>> target)
    {
        QVector<QString> part;
        int len = -1;
        for (const QString& line : text) {
            part.push_back(line);
            len += strLen(line) + 1;
            if (static_cast<int>(part.size()) == kBranch) {
                target.push_back(std::make_shared<Leaf>(part, len));
                part.clear();
                len = -1;
            }
        }
        if (len > -1) {
            target.push_back(std::make_shared<Leaf>(part, len));
        }
        return target;
    }
};

struct Text::Branch final : Text::Node
{
    QVector<std::shared_ptr<const Node>> children;

    Branch(QVector<std::shared_ptr<const Node>> c, int len)
        : Node(false, len, sumLines(c))
        , children(std::move(c))
    {
    }

    static int sumLines(const QVector<std::shared_ptr<const Node>>& c)
    {
        int lines = 0;
        for (const auto& ch : c) {
            lines += ch->lines;
        }
        return lines;
    }

    int itemCount() const noexcept override { return static_cast<int>(children.size()); }

    Line lineInner(int target, bool isLine, int line, int offset) const override
    {
        for (int i = 0;; ++i) {
            const auto& child = children.at(i);
            const int end = offset + child->length;
            const int endLine = line + child->lines - 1;
            if ((isLine ? endLine : end) >= target) {
                return child->lineInner(target, isLine, line, offset);
            }
            offset = end + 1;
            line = endLine + 1;
        }
    }

    void decompose(const std::shared_ptr<const Node>&, int from, int to,
                   QVector<std::shared_ptr<const Node>>& target, Open open) const override
    {
        int pos = 0;
        const int count = static_cast<int>(children.size());
        for (int i = 0; pos <= to && i < count; ++i) {
            const auto& child = children.at(i);
            const int end = pos + child->length;
            if (from <= end && to >= pos) {
                const Open childOpen =
                    open & static_cast<Open>((pos <= from ? 1 : 0) | (end >= to ? 2 : 0));
                if (pos >= from && end <= to && childOpen == Open::None) {
                    target.push_back(child);
                } else {
                    child->decompose(child, from - pos, to - pos, target, childOpen);
                }
            }
            pos = end + 1;
        }
    }

    QString sliceString(int from, int to, const QString& lineSep) const override
    {
        clip(length, from, to);
        QString result;
        int pos = 0;
        const int count = static_cast<int>(children.size());
        for (int i = 0; i < count && pos <= to; ++i) {
            const auto& child = children.at(i);
            const int end = pos + child->length;
            if (pos > from && i > 0) {
                result += lineSep;
            }
            if (from < end && to > pos) {
                result += child->sliceString(from - pos, to - pos, lineSep);
            }
            pos = end + 1;
        }
        return result;
    }

    void flatten(QStringList& target) const override
    {
        for (const auto& child : children) {
            child->flatten(target);
        }
    }

    int scanIdentical(const Node& other, int dir) const override
    {
        if (other.leaf) {
            return 0;
        }
        const auto& o = static_cast<const Branch&>(other);
        int length = 0;
        int iA = 0;
        int iB = 0;
        int eA = 0;
        int eB = 0;
        if (dir > 0) {
            iA = 0;
            iB = 0;
            eA = static_cast<int>(children.size());
            eB = static_cast<int>(o.children.size());
        } else {
            iA = static_cast<int>(children.size()) - 1;
            iB = static_cast<int>(o.children.size()) - 1;
            eA = -1;
            eB = -1;
        }
        for (;; iA += dir, iB += dir) {
            if (iA == eA || iB == eB) {
                return length;
            }
            const auto& chA = children.at(iA);
            const auto& chB = o.children.at(iB);
            if (chA != chB) {
                return length + chA->scanIdentical(*chB, dir);
            }
            length += chA->length + 1;
        }
    }

    int depth() const override
    {
        int d = 0;
        for (const auto& child : children) {
            d = std::max(d, child->depth());
        }
        return 1 + d;
    }

    // CM6 TextNode.from：平衡构造。总行数 < 32 压成单 Leaf；否则按 chunk 分组，
    // 相邻小 Leaf 合并，超大 Branch 递归展开。
    static std::shared_ptr<const Node> from(QVector<std::shared_ptr<const Node>> children,
                                            int length)
    {
        int lines = 0;
        for (const auto& ch : children) {
            lines += ch->lines;
        }
        if (lines < kBranch) {
            QStringList flat;
            for (const auto& ch : children) {
                ch->flatten(flat);
            }
            QVector<QString> v(flat.begin(), flat.end());
            return std::make_shared<Leaf>(std::move(v), length);
        }
        const int chunk = std::max(kBranch, lines >> kBranchShift);
        const int maxChunk = chunk << 1;
        const int minChunk = chunk >> 1;

        QVector<std::shared_ptr<const Node>> chunked;
        QVector<std::shared_ptr<const Node>> currentChunk;
        int currentLines = 0;
        int currentLen = -1;

        auto flush = [&]() {
            if (currentLines == 0) {
                return;
            }
            chunked.push_back(currentChunk.size() == 1 ? currentChunk.front()
                                                       : Branch::from(currentChunk, currentLen));
            currentLen = -1;
            currentLines = 0;
            currentChunk.clear();
        };

        auto add = [&](auto&& self, const std::shared_ptr<const Node>& child) -> void {
            if (child->lines > maxChunk && !child->leaf) {
                for (const auto& node : static_cast<const Branch&>(*child).children) {
                    self(self, node);
                }
            } else if (child->lines > minChunk && (currentLines > minChunk || currentLines == 0)) {
                flush();
                chunked.push_back(child);
            } else if (child->leaf && currentLines != 0 && !currentChunk.isEmpty()
                       && currentChunk.back()->leaf
                       && child->lines + currentChunk.back()->lines <= kBranch) {
                const auto& last = static_cast<const Leaf&>(*currentChunk.back());
                const auto& cur = static_cast<const Leaf&>(*child);
                QVector<QString> joined = last.text;
                for (const QString& l : cur.text) {
                    joined.push_back(l);
                }
                currentLines += child->lines;
                currentLen += child->length + 1;
                currentChunk.back() =
                    std::make_shared<Leaf>(std::move(joined), last.length + 1 + child->length);
            } else {
                if (currentLines + child->lines > chunk) {
                    flush();
                }
                currentLines += child->lines;
                currentLen += child->length + 1;
                currentChunk.push_back(child);
            }
        };

        for (const auto& child : children) {
            add(add, child);
        }
        flush();
        if (chunked.size() == 1) {
            return chunked.front();
        }
        return std::make_shared<Branch>(std::move(chunked), length);
    }
};

// CM6 Text.replace 的通用路径：decompose 三段后平衡重建。
std::shared_ptr<const Text::Node>
Text::generalReplace(const std::shared_ptr<const Text::Node>& self, int from, int to,
                     const Text& insert)
{
    QVector<std::shared_ptr<const Text::Node>> parts;
    self->decompose(self, 0, from, parts, Open::To);
    if (insert.length() > 0) {
        const auto& insRoot = insert.m_root;
        insRoot->decompose(insRoot, 0, insert.length(), parts, Open::From | Open::To);
    }
    self->decompose(self, to, self->length, parts, Open::From);
    const int newLen = self->length - (to - from) + insert.length();
    return Branch::from(std::move(parts), newLen);
}

// CM6 TextLeaf.replace / TextNode.replace 的分派（含快路径）。
std::shared_ptr<const Text::Node> Text::replaceImpl(const std::shared_ptr<const Text::Node>& self,
                                                    int from, int to, const Text& insert)
{
    if (self->leaf && insert.m_root->leaf) {
        const auto& a = static_cast<const Leaf&>(*self);
        const auto& b = static_cast<const Leaf&>(*insert.m_root);
        QVector<QString> lines =
            appendText(a.text, appendText(b.text, sliceText(a.text, 0, from)), to);
        const int newLen = self->length + insert.length() - (to - from);
        if (static_cast<int>(lines.size()) <= kBranch) {
            return std::make_shared<Leaf>(std::move(lines), newLen);
        }
        return Branch::from(Leaf::split(lines, {}), newLen);
    }
    if (!self->leaf) {
        const auto& br = static_cast<const Branch&>(*self);
        if (insert.lines() < self->lines) {
            int pos = 0;
            const int count = static_cast<int>(br.children.size());
            for (int i = 0; i < count; ++i) {
                const auto& child = br.children.at(i);
                const int end = pos + child->length;
                // 快路径：变更落单 child 且更新后行数仍在可接受范围，只 copy children 数组。
                if (from >= pos && to <= end) {
                    const auto updated = replaceImpl(child, from - pos, to - pos, insert);
                    const int totalLines = self->lines - child->lines + updated->lines;
                    if (updated->lines < (totalLines >> (kBranchShift - 1))
                        && updated->lines > (totalLines >> (kBranchShift + 1))) {
                        auto copy = br.children;
                        copy[i] = updated;
                        return std::make_shared<Branch>(std::move(copy), self->length - (to - from)
                                                                             + insert.length());
                    }
                    return generalReplace(self, pos, end, Text(updated));
                }
                pos = end + 1;
            }
        }
    }
    return generalReplace(self, from, to, insert);
}

const std::shared_ptr<const Text::Node>& Text::emptyRoot()
{
    static const std::shared_ptr<const Text::Node> root =
        std::make_shared<Leaf>(QVector<QString> {QString()}, 0);
    return root;
}

// ---- Text -----------------------------------------------------------------

Text::Text()
    : m_root(emptyRoot())
{
}
Text::Text(const Text& other) = default;
Text::Text(Text&& other) noexcept = default;
Text& Text::operator=(const Text& other) = default;
Text& Text::operator=(Text&& other) noexcept = default;
Text::~Text() = default;

Text::Text(std::shared_ptr<const Node> root)
    : m_root(std::move(root))
{
}

Text Text::empty() { return Text(emptyRoot()); }

Text Text::of(const QStringList& lines)
{
    if (lines.isEmpty()) {
        return empty();
    }
    if (lines.size() == 1 && lines.at(0).isEmpty()) {
        return empty();
    }
    QVector<QString> v(lines.begin(), lines.end());
    const int len = textLength(v);
    if (static_cast<int>(v.size()) <= kBranch) {
        return Text(std::make_shared<Leaf>(std::move(v), len));
    }
    return Text(Branch::from(Leaf::split(v, {}), len));
}

Text Text::fromString(const QString& text)
{
    // \r\n | \r | \n 规范化拆行，语义与 CM6 toText 一致：末尾有换行时产出
    // 空尾行；空串产出单行 ""。逐段 mid 切片构造行，避免逐字符 append 的
    // 高常数（corebench 实测 50 万行 163ms → 67ms，见 docs/perf.md）。
    const int n = strLen(text);
    int breaks = 0;
    for (int i = 0; i < n; ++i) {
        const QChar c = text.at(i);
        if (c == QLatin1Char('\r')) {
            ++breaks;
            if (i + 1 < n && text.at(i + 1) == QLatin1Char('\n')) {
                ++i;
            }
        } else if (c == QLatin1Char('\n')) {
            ++breaks;
        }
    }
    QStringList lines;
    lines.reserve(breaks + 1);
    int start = 0;
    for (int i = 0; i < n; ++i) {
        const QChar c = text.at(i);
        if (c == QLatin1Char('\r')) {
            lines.push_back(text.mid(start, i - start));
            if (i + 1 < n && text.at(i + 1) == QLatin1Char('\n')) {
                ++i;
            }
            start = i + 1;
        } else if (c == QLatin1Char('\n')) {
            lines.push_back(text.mid(start, i - start));
            start = i + 1;
        }
    }
    lines.push_back(text.mid(start, n - start));
    return of(lines);
}

int Text::length() const { return m_root->length; }

int Text::lines() const { return m_root->lines; }

int Text::depth() const { return m_root->depth(); }

Line Text::lineAt(int pos) const
{
    pos = std::clamp(pos, 0, length());
    return m_root->lineInner(pos, false, 1, 0);
}

Line Text::line(int n) const
{
    n = std::clamp(n, 1, lines());
    return m_root->lineInner(n, true, 1, 0);
}

Text Text::replace(int from, int to, const Text& insert) const
{
    clip(length(), from, to);
    if (from == to && insert.length() == 0) {
        return *this;
    }
    return Text(replaceImpl(m_root, from, to, insert));
}

Text Text::slice(int from, int to) const
{
    clip(length(), from, to);
    if (from == 0 && to == length()) {
        return *this;
    }
    QVector<std::shared_ptr<const Node>> parts;
    m_root->decompose(m_root, from, to, parts, Open::None);
    return Text(Branch::from(std::move(parts), to - from));
}

QString Text::sliceString(int from, int to, const QString& lineSep) const
{
    clip(length(), from, to);
    return m_root->sliceString(from, to, lineSep);
}

Text Text::append(const Text& other) const { return replace(length(), length(), other); }

bool Text::eq(const Text& other) const
{
    if (m_root == other.m_root) {
        return true;
    }
    if (length() != other.length() || lines() != other.lines()) {
        return false;
    }
    const int start = m_root->scanIdentical(*other.m_root, 1);
    const int end = length() - m_root->scanIdentical(*other.m_root, -1);
    if (start >= end) {
        return true;
    }
    TextIterator a = iterRange(start, end);
    TextIterator b = other.iterRange(start, end);
    QString va;
    QString vb;
    int ia = 0;
    int ib = 0;
    for (;;) {
        if (ia >= strLen(va)) {
            a.next();
            va = a.value();
            ia = 0;
        }
        if (ib >= strLen(vb)) {
            b.next();
            vb = b.value();
            ib = 0;
        }
        if (a.done() || b.done()) {
            return a.done() && b.done();
        }
        const int na = strLen(va) - ia;
        const int nb = strLen(vb) - ib;
        const int n = std::min(na, nb);
        if (QStringView(va).mid(ia, n) != QStringView(vb).mid(ib, n)) {
            return false;
        }
        ia += n;
        ib += n;
    }
}

QString Text::toString() const { return sliceString(0, length()); }

QStringList Text::toLines() const
{
    QStringList result;
    m_root->flatten(result);
    return result;
}

TextIterator Text::iter(Direction dir) const
{
    TextIterator it;
    it.m_root = m_root;
    it.m_dir = dir == Direction::Backward ? -1 : 1;
    it.m_hasRange = false;
    it.m_isLines = false;
    it.m_done = false;
    it.m_frames.append(
        TextIterator::Frame {m_root.get(), it.m_dir > 0 ? 1 : m_root.get()->itemCount() << 1});
    return it;
}

TextIterator Text::iterRange(int from, int to) const
{
    TextIterator it;
    it.m_root = m_root;
    const bool rev = from > to;
    it.m_dir = rev ? -1 : 1;
    it.m_hasRange = true;
    it.m_isLines = false;
    it.m_pos = rev ? length() : 0;
    it.m_from = std::min(from, to);
    it.m_to = std::max(from, to);
    it.m_done = false;
    it.m_frames.append(
        TextIterator::Frame {m_root.get(), it.m_dir > 0 ? 1 : m_root.get()->itemCount() << 1});
    return it;
}

TextIterator Text::iterLines(int from, int to) const
{
    TextIterator it;
    it.m_root = m_root;
    it.m_isLines = true;
    it.m_afterBreak = true;
    it.m_hasRange = true;
    it.m_dir = 1;
    it.m_done = false;

    const int f = std::clamp(from, 1, lines());
    const int t = to < 0 ? lines() + 1 : std::clamp(to, 1, lines() + 1);
    const int start = line(f).from;
    const int endPos = t == lines() + 1 ? length() : (t <= 1 ? 0 : line(t - 1).to);
    it.m_pos = 0;
    it.m_from = start;
    it.m_to = std::max(start, endPos);
    it.m_frames.append(TextIterator::Frame {m_root.get(), 1});
    return it;
}

// ---- TextIterator ---------------------------------------------------------

TextIterator::TextIterator() = default;

void TextIterator::next(int skip)
{
    if (!m_root) {
        m_done = true;
        m_value.clear();
        m_lineBreak = false;
        return;
    }
    if (m_isLines) {
        linesNext(skip);
    } else if (m_hasRange) {
        rangeNext(skip);
    } else {
        rawNext(skip);
        m_done = m_rawDone;
        m_lineBreak = m_rawBreak;
        m_value = m_rawValue;
    }
}

// CM6 RawTextCursor.next：负 skip 先反向走再正向补回。
void TextIterator::rawNext(int skip)
{
    if (skip < 0) {
        rawNextInner(-skip, -m_dir);
        skip = strLen(m_rawValue);
    }
    rawNextInner(skip, m_dir);
}

// CM6 RawTextCursor.nextInner。
void TextIterator::rawNextInner(int skip, int dir)
{
    m_rawDone = false;
    m_rawBreak = false;
    for (;;) {
        if (m_frames.isEmpty()) {
            m_rawDone = true;
            m_rawValue.clear();
            return;
        }
        const int last = static_cast<int>(m_frames.size()) - 1;
        const Text::Node* top = m_frames.at(last).node;
        const int offsetValue = m_frames.at(last).offset;
        const int offset = offsetValue >> 1;
        const int size = top->itemCount();
        if (offset == (dir > 0 ? size : 0)) {
            if (last == 0) {
                m_rawDone = true;
                m_rawValue.clear();
                return;
            }
            if (dir > 0) {
                m_frames[last - 1].offset++;
            }
            m_frames.removeLast();
        } else if ((offsetValue & 1) == (dir > 0 ? 0 : 1)) {
            m_frames[last].offset += dir;
            if (skip == 0) {
                m_rawBreak = true;
                m_rawValue = QStringLiteral("\n");
                return;
            }
            --skip;
        } else if (top->leaf) {
            const auto& leafNode = static_cast<const Text::Leaf&>(*top);
            const QString nextStr = leafNode.text.at(offset + (dir < 0 ? -1 : 0));
            m_frames[last].offset += dir;
            const int nextLen = strLen(nextStr);
            if (nextLen > std::max(0, skip)) {
                m_rawValue = skip == 0
                                 ? nextStr
                                 : (dir > 0 ? nextStr.mid(skip) : nextStr.first(nextLen - skip));
                return;
            }
            skip -= nextLen;
        } else {
            const auto& branchNode = static_cast<const Text::Branch&>(*top);
            const Text::Node* nextNode = branchNode.children.at(offset + (dir < 0 ? -1 : 0)).get();
            if (skip > nextNode->length) {
                skip -= nextNode->length;
                m_frames[last].offset += dir;
            } else {
                if (dir < 0) {
                    m_frames[last].offset--;
                }
                m_frames.append(Frame {nextNode, dir > 0 ? 1 : nextNode->itemCount() << 1});
            }
        }
    }
}

// CM6 PartialTextCursor.next / nextInner。
void TextIterator::rangeNext(int skip)
{
    if (skip < 0) {
        skip = std::max(skip, m_from - m_pos);
    } else if (skip > 0) {
        skip = std::min(skip, m_to - m_pos);
    }
    const int dir = m_dir;
    if (dir < 0 ? m_pos <= m_from : m_pos >= m_to) {
        m_value.clear();
        m_done = true;
        m_lineBreak = false;
        return;
    }
    skip += std::max(0, dir < 0 ? m_pos - m_to : m_from - m_pos);
    int limit = dir < 0 ? m_pos - m_from : m_to - m_pos;
    if (skip > limit) {
        skip = limit;
    }
    limit -= skip;
    rawNext(skip);
    const QString value = m_rawValue;
    m_pos += (strLen(value) + skip) * dir;
    m_value = strLen(value) <= limit ? value : (dir < 0 ? value.last(limit) : value.first(limit));
    m_done = m_value.isEmpty();
    m_lineBreak = m_rawBreak && !m_value.isEmpty();
}

// CM6 LineCursor.next（inner 为 range）。
void TextIterator::linesNext(int skip)
{
    rangeNext(skip);
    const bool innerDone = m_done;
    const bool innerBreak = m_lineBreak;
    const QString innerValue = m_value;
    m_lineBreak = false;
    if (innerDone && m_afterBreak) {
        m_value.clear();
        m_afterBreak = false;
        m_done = false;
    } else if (innerDone) {
        m_done = true;
        m_value.clear();
    } else if (innerBreak) {
        if (m_afterBreak) {
            m_value.clear();
            m_done = false;
        } else {
            m_afterBreak = true;
            linesNext(0);
        }
    } else {
        m_value = innerValue;
        m_afterBreak = false;
        m_done = false;
    }
}

} // namespace quickmirror