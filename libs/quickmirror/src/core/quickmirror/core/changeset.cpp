// ChangeDesc / ChangeSet 实现：CM6 @codemirror/state 算法的 C++23 移植。
// 出处与许可见 src/core/NOTICE。sections 用 (len, ins) 整数对；inserted 稠密
// （每 section 一项）。SectionIter 双游标 + off 偏移并行扫两个 sections，
// mapSet / composeSets 照 CM6 原样移植。
#include <quickmirror/core/changeset.h>

#include <algorithm>
#include <span>
#include <stdexcept>
#include <type_traits>

namespace quickmirror {
namespace {

// sections 构造器：合并 CM6 addSection + addInsert，保持 inserted 稠密同步。
// forceJoin 对应 composeSets 的 open 标志（强制并入上一段，连接相邻替换）。
struct SetBuilder
{
    std::vector<std::pair<int, int>> sections;
    std::vector<Text> inserted;

    void add(int len, int ins, const Text& text, bool forceJoin = false)
    {
        if (len == 0 && ins <= 0) {
            return;
        }
        const auto last = static_cast<int>(sections.size()) - 1;
        if (last >= 0 && ins <= 0 && ins == sections[static_cast<std::size_t>(last)].second) {
            sections[static_cast<std::size_t>(last)].first += len;
        } else if (last >= 0 && len == 0 && sections[static_cast<std::size_t>(last)].first == 0) {
            sections[static_cast<std::size_t>(last)].second += ins;
            inserted[static_cast<std::size_t>(last)] =
                inserted[static_cast<std::size_t>(last)].append(text);
        } else if (forceJoin && last >= 0) {
            sections[static_cast<std::size_t>(last)].first += len;
            sections[static_cast<std::size_t>(last)].second += ins;
            inserted[static_cast<std::size_t>(last)] =
                inserted[static_cast<std::size_t>(last)].append(text);
        } else {
            sections.emplace_back(len, ins);
            inserted.push_back(text);
        }
    }
};

// 带 off 偏移的 section 游标（CM6 SectionIter）。i 为「已读当前段」的下标
// （= 当前段索引 + 1），与 CM6 的 a.i 身份一致，供 mapSet 的 emitted 追踪比较。
class SectionIter
{
public:
    SectionIter(std::span<const std::pair<int, int>> sections, const std::vector<Text>* inserted)
        : m_sections(sections)
        , m_inserted(inserted)
    {
        next();
    }

    void next()
    {
        if (m_i < static_cast<int>(m_sections.size())) {
            const auto [len, ins] = m_sections[static_cast<std::size_t>(m_i++)];
            m_len = len;
            m_ins = ins;
        } else {
            m_len = 0;
            m_ins = -2;
        }
        m_off = 0;
    }

    [[nodiscard]] bool done() const { return m_ins == -2; }
    [[nodiscard]] int len() const { return m_len; }
    [[nodiscard]] int ins() const { return m_ins; }
    [[nodiscard]] int off() const { return m_off; }
    [[nodiscard]] int i() const { return m_i; }
    // 新文档口径的段长：retain 取 len，变更取 ins。
    [[nodiscard]] int len2() const { return m_ins < 0 ? m_len : m_ins; }

    [[nodiscard]] Text text() const
    {
        const auto index = static_cast<std::size_t>(m_i - 1);
        return (m_inserted != nullptr && index < m_inserted->size()) ? (*m_inserted)[index]
                                                                     : Text();
    }
    // 当前段插入文本的 [off, off+bitLen) 片段（compose 裁剪用）。
    [[nodiscard]] Text textBit(int bitLen) const
    {
        const auto index = static_cast<std::size_t>(m_i - 1);
        if (m_inserted == nullptr || index >= m_inserted->size()) {
            return Text();
        }
        return (*m_inserted)[index].slice(m_off, m_off + bitLen);
    }

    void forward(int n)
    {
        if (n == m_len) {
            next();
        } else {
            m_len -= n;
            m_off += n;
        }
    }
    // 按新文档口径前进（retain 走 len，变更走 ins）。
    void forward2(int n)
    {
        if (m_ins == -1) {
            forward(n);
        } else if (n == m_ins) {
            next();
        } else {
            m_ins -= n;
            m_off += n;
        }
    }

private:
    std::span<const std::pair<int, int>> m_sections;
    const std::vector<Text>* m_inserted;
    int m_i = 0;
    int m_len = 0;
    int m_ins = -2;
    int m_off = 0;
};

// 遍历变更范围（CM6 iterChanges）。inserted 为 nullptr 时（ChangeDesc）文本恒空。
// 相邻变更段（ins >= 0）在非 individual 模式下合并报告。
void iterChangesImpl(const std::vector<std::pair<int, int>>& sections,
                     const std::vector<Text>* inserted, bool individual,
                     const std::function<void(int, int, int, int, const Text&)>& f)
{
    const auto n = static_cast<int>(sections.size());
    for (int posA = 0, posB = 0, i = 0; i < n;) {
        auto [len, ins] = sections[static_cast<std::size_t>(i++)];
        if (ins < 0) {
            posA += len;
            posB += len;
        } else {
            int endA = posA;
            int endB = posB;
            Text text;
            for (;;) {
                endA += len;
                endB += ins;
                if (ins > 0 && inserted != nullptr) {
                    text = text.append((*inserted)[static_cast<std::size_t>(i - 1)]);
                }
                if (individual || i == n || sections[static_cast<std::size_t>(i)].second < 0) {
                    break;
                }
                auto [nextLen, nextIns] = sections[static_cast<std::size_t>(i++)];
                len = nextLen;
                ins = nextIns;
            }
            f(posA, endA, posB, endB, text);
            posA = endA;
            posB = endB;
        }
    }
}

// 把 setA 映射到 setB 之后（CM6 mapSet）。emitted 追踪 A 中已逐段处理过的
// 变更段索引，避免重复插入文本。mkSet = false 时只产出 sections（desc）。
SetBuilder mapSet(const ChangeDesc& setA, const std::vector<Text>* insA, const ChangeDesc& setB,
                  const std::vector<Text>* insB, bool before, bool mkSet)
{
    SetBuilder out;
    SectionIter a(setA.sections(), insA);
    SectionIter b(setB.sections(), insB);
    for (int emitted = -1;;) {
        if ((a.done() && b.len() != 0) || (b.done() && a.len() != 0)) {
            throw std::invalid_argument("Mismatched change set lengths");
        }
        if (a.ins() == -1 && b.ins() == -1) {
            // 双方都保留的区间，取交集前进。
            const int len = std::min(a.len(), b.len());
            out.add(len, -1, Text());
            a.forward(len);
            b.forward(len);
        } else if (b.ins() >= 0
                   && (a.ins() < 0 || emitted == a.i()
                       || (a.off() == 0
                           && (b.len() < a.len() || (b.len() == a.len() && !before))))) {
            // B 的变更排在 A 的下一个变更之前（按起点、长度、before 排序）：
            // 先跳过 B 的变更，并处理它覆盖到的 A 的变更。
            int len = b.len();
            out.add(b.ins(), -1, Text());
            while (len != 0) {
                const int piece = std::min(a.len(), len);
                if (a.ins() >= 0 && emitted < a.i() && a.len() <= piece) {
                    out.add(0, a.ins(), mkSet ? a.text() : Text());
                    emitted = a.i();
                }
                a.forward(piece);
                len -= piece;
            }
            b.next();
        } else if (a.ins() >= 0) {
            // 处理 A 的变更中直到 B 下一个非删除变更起点之前的部分。
            int len = 0;
            int left = a.len();
            while (left != 0) {
                if (b.ins() == -1) {
                    const int piece = std::min(left, b.len());
                    len += piece;
                    left -= piece;
                    b.forward(piece);
                } else if (b.ins() == 0 && b.len() < left) {
                    left -= b.len();
                    b.next();
                } else {
                    break;
                }
            }
            out.add(len, emitted < a.i() ? a.ins() : 0,
                    (mkSet && emitted < a.i()) ? a.text() : Text());
            emitted = a.i();
            a.forward(a.len() - left);
        } else if (a.done() && b.done()) {
            return out;
        } else {
            throw std::invalid_argument("Mismatched change set lengths");
        }
    }
}

// 组合 setA 之后接 setB（CM6 composeSets）。open 标志强制连接相邻段。
SetBuilder composeSets(const ChangeDesc& setA, const std::vector<Text>* insA,
                       const ChangeDesc& setB, const std::vector<Text>* insB, bool mkSet)
{
    SetBuilder out;
    SectionIter a(setA.sections(), insA);
    SectionIter b(setB.sections(), insB);
    for (bool open = false;;) {
        if (a.done() && b.done()) {
            return out;
        }
        if (a.ins() == 0) {
            // A 中的删除：直接保留。
            out.add(a.len(), 0, Text(), open);
            a.next();
        } else if (b.len() == 0 && !b.done()) {
            // B 中的插入：直接保留。
            out.add(0, b.ins(), mkSet ? b.text() : Text(), open);
            b.next();
        } else if (a.done() || b.done()) {
            throw std::invalid_argument("Mismatched change set lengths");
        } else {
            const int len = std::min(a.len2(), b.len());
            const auto sectionLen = static_cast<int>(out.sections.size());
            if (a.ins() == -1) {
                const int insB = b.ins() == -1 ? -1 : (b.off() != 0 ? 0 : b.ins());
                out.add(len, insB, (mkSet && insB > 0) ? b.text() : Text(), open);
            } else if (b.ins() == -1) {
                out.add(a.off() != 0 ? 0 : a.len(), len, mkSet ? a.textBit(len) : Text(), open);
            } else {
                out.add(a.off() != 0 ? 0 : a.len(), b.off() != 0 ? 0 : b.ins(),
                        (mkSet && b.off() == 0) ? b.text() : Text(), open);
            }
            open = (a.ins() > len || (b.ins() >= 0 && b.len() > len))
                   && (open || static_cast<int>(out.sections.size()) > sectionLen);
            a.forward2(len);
            b.forward(len);
        }
    }
}

} // namespace

// ---- ChangeDesc ----

ChangeDesc::ChangeDesc(std::vector<std::pair<int, int>> sections)
    : m_sections(std::move(sections))
{
}

int ChangeDesc::length() const
{
    int result = 0;
    for (const auto& [len, ins] : m_sections) {
        result += len;
    }
    return result;
}

int ChangeDesc::newLength() const
{
    int result = 0;
    for (const auto& [len, ins] : m_sections) {
        result += ins < 0 ? len : ins;
    }
    return result;
}

bool ChangeDesc::empty() const
{
    return m_sections.empty() || (m_sections.size() == 1 && m_sections[0].second < 0);
}

void ChangeDesc::iterGaps(const std::function<void(int, int, int)>& f) const
{
    int posA = 0;
    int posB = 0;
    for (const auto& [len, ins] : m_sections) {
        if (ins < 0) {
            f(posA, posB, len);
            posB += len;
        } else {
            posB += ins;
        }
        posA += len;
    }
}

void ChangeDesc::iterChangedRanges(const std::function<void(int, int, int, int)>& f,
                                   bool individual) const
{
    iterChangesImpl(
        m_sections, nullptr, individual,
        [&](int fromA, int toA, int fromB, int toB, const Text&) { f(fromA, toA, fromB, toB); });
}

ChangeDesc ChangeDesc::invertedDesc() const
{
    std::vector<std::pair<int, int>> sections;
    sections.reserve(m_sections.size());
    for (const auto& [len, ins] : m_sections) {
        if (ins < 0) {
            sections.emplace_back(len, ins);
        } else {
            sections.emplace_back(ins, len);
        }
    }
    return ChangeDesc(std::move(sections));
}

ChangeDesc ChangeDesc::composeDesc(const ChangeDesc& other) const
{
    if (empty()) {
        return other;
    }
    if (other.empty()) {
        return *this;
    }
    auto result = composeSets(*this, nullptr, other, nullptr, false);
    return ChangeDesc(std::move(result.sections));
}

ChangeDesc ChangeDesc::mapDesc(const ChangeDesc& other, bool before) const
{
    if (other.empty()) {
        return *this;
    }
    auto result = mapSet(*this, nullptr, other, nullptr, before, false);
    return ChangeDesc(std::move(result.sections));
}

int ChangeDesc::mapPos(int pos, int assoc) const
{
    return mapPos(pos, assoc, MapMode::Simple).value();
}

std::optional<int> ChangeDesc::mapPos(int pos, int assoc, MapMode mode) const
{
    pos = std::clamp(pos, 0, length());
    int posA = 0;
    int posB = 0;
    for (const auto& [len, ins] : m_sections) {
        const int endA = posA + len;
        if (ins < 0) {
            if (endA > pos) {
                return posB + (pos - posA);
            }
            posB += len;
        } else {
            if (mode != MapMode::Simple && endA >= pos
                && ((mode == MapMode::TrackDel && posA < pos && endA > pos)
                    || (mode == MapMode::TrackBefore && posA < pos)
                    || (mode == MapMode::TrackAfter && endA > pos))) {
                return std::nullopt;
            }
            if (endA > pos || (endA == pos && assoc < 0 && len == 0)) {
                return (pos == posA || assoc < 0) ? posB : posB + ins;
            }
            posB += ins;
        }
        posA = endA;
    }
    return posB;
}

RangeTouch ChangeDesc::touchesRange(int from, int to) const
{
    int pos = 0;
    for (const auto& [len, ins] : m_sections) {
        if (pos > to) {
            break;
        }
        const int end = pos + len;
        if (ins >= 0 && pos <= to && end >= from) {
            return (pos < from && end > to) ? RangeTouch::Cover : RangeTouch::Touch;
        }
        pos = end;
    }
    return RangeTouch::None;
}

RangeTouch ChangeDesc::touchesRange(int pos) const { return touchesRange(pos, pos); }

const std::vector<std::pair<int, int>>& ChangeDesc::sections() const { return m_sections; }

QString ChangeDesc::toString() const
{
    QString result;
    for (const auto& [len, ins] : m_sections) {
        if (!result.isEmpty()) {
            result += QLatin1Char(' ');
        }
        result += QString::number(len);
        if (ins >= 0) {
            result += QLatin1Char(':');
            result += QString::number(ins);
        }
    }
    return result;
}

// ---- ChangeSet ----

ChangeSet::ChangeSet(std::vector<std::pair<int, int>> sections, std::vector<Text> inserted)
    : ChangeDesc(std::move(sections))
    , m_inserted(std::move(inserted))
{
}

Text ChangeSet::apply(const Text& doc) const
{
    if (doc.length() != length()) {
        throw std::invalid_argument("Applying change set to a document with the wrong length");
    }
    Text result = doc;
    // 按新文档坐标顺序 replace：fromB 累计前面变更的位移。
    iterChangesImpl(m_sections, &m_inserted, false,
                    [&](int fromA, int toA, int fromB, int /*toB*/, const Text& text) {
                        result = result.replace(fromB, fromB + (toA - fromA), text);
                    });
    return result;
}

ChangeSet ChangeSet::invert(const Text& doc) const
{
    auto sections = m_sections;
    std::vector<Text> inserted;
    inserted.reserve(sections.size());
    int pos = 0;
    for (std::size_t i = 0; i < sections.size(); ++i) {
        const int len = sections[i].first;
        const int ins = sections[i].second;
        if (ins >= 0) {
            sections[i] = {ins, len};
            inserted.push_back(len > 0 ? doc.slice(pos, pos + len) : Text());
        } else {
            inserted.push_back(Text());
        }
        pos += len;
    }
    return ChangeSet(std::move(sections), std::move(inserted));
}

ChangeSet ChangeSet::compose(const ChangeSet& other) const
{
    if (empty()) {
        return other;
    }
    if (other.empty()) {
        return *this;
    }
    auto result = composeSets(*this, &m_inserted, other, &other.m_inserted, true);
    return ChangeSet(std::move(result.sections), std::move(result.inserted));
}

ChangeSet ChangeSet::map(const ChangeDesc& other, bool before) const
{
    if (other.empty()) {
        return *this;
    }
    auto result = mapSet(*this, &m_inserted, other, nullptr, before, true);
    return ChangeSet(std::move(result.sections), std::move(result.inserted));
}

ChangeSet ChangeSet::mapDesc(const ChangeDesc& other, bool before) const
{
    auto result = mapSet(*this, &m_inserted, other, nullptr, before, true);
    return ChangeSet(std::move(result.sections), std::move(result.inserted));
}

void ChangeSet::iterChanges(const std::function<void(int, int, int, int, const Text&)>& f,
                            bool individual) const
{
    iterChangesImpl(m_sections, &m_inserted, individual, f);
}

ChangeDesc ChangeSet::desc() const { return ChangeDesc(m_sections); }

const std::vector<Text>& ChangeSet::inserted() const { return m_inserted; }

ChangeSet ChangeSet::of(const ChangeSpec& spec, int length)
{
    length = std::max(0, length);
    SetBuilder builder;
    int pos = 0;
    std::optional<ChangeSet> total;

    // 把当前累积段收尾为一个 ChangeSet 并组合进 total；乱序 spec 触发。
    auto flush = [&](bool force) {
        if (!force && builder.sections.empty()) {
            return;
        }
        if (pos < length) {
            builder.add(length - pos, -1, Text());
        }
        ChangeSet set(std::move(builder.sections), std::move(builder.inserted));
        total = total.has_value() ? total->compose(set.map(*total)) : std::move(set);
        builder = {};
        pos = 0;
    };

    std::function<void(const ChangeSpec&)> process = [&](const ChangeSpec& s) {
        std::visit(
            [&](const auto& arg) {
                using T = std::decay_t<decltype(arg)>;
                if constexpr (std::is_same_v<T, std::vector<ChangeSpec>>) {
                    for (const auto& sub : arg) {
                        process(sub);
                    }
                } else if constexpr (std::is_same_v<T, ChangeSet>) {
                    if (arg.length() != length) {
                        throw std::invalid_argument("Mismatched change set length in ChangeSet.of");
                    }
                    flush(false);
                    total = total.has_value() ? total->compose(arg.map(*total)) : arg;
                } else {
                    // 范围夹取（项目「clip 不崩」约定，对应 Text.replace 的 clip）。
                    const int from = std::clamp(arg.from, 0, length);
                    const int to = std::clamp(arg.to.value_or(arg.from), from, length);
                    const int insLen = arg.insert.length();
                    if (from == to && insLen == 0) {
                        return;
                    }
                    if (from < pos) {
                        flush(false);
                    }
                    if (from > pos) {
                        builder.add(from - pos, -1, Text());
                    }
                    builder.add(to - from, insLen, arg.insert);
                    pos = to;
                }
            },
            s.value);
    };

    process(spec);
    flush(!total.has_value());
    return std::move(*total);
}

ChangeSet ChangeSet::empty(int length)
{
    length = std::max(0, length);
    if (length == 0) {
        return ChangeSet({}, {});
    }
    return ChangeSet({{length, -1}}, {Text()});
}

// CM6 ChangeSet.filter（892–922）逐行移植。ranges 为「禁止变更」的成对
// 区间表（CM6 扁平 [from, to, …] 的成对形态；next 与 end 是同一区间的两个
// 字段）：区间外的变更保留（result 侧），区间内的丢弃（filtered 侧记录被
// 丢弃的 (len, ins)，文本不保留——filtered 是 ChangeDesc）。插入的归属：
// 只有恰在变更起点（off == 0）的插入以完整 ins 记入所在侧；其余片段记
// ins = 0（只删不插）。CM6 的 addSection / addInsert 由 SetBuilder.add
// 等价承载（合并 / 追加文本语义一致，见文件头注释）。区间表耗尽后的尾段
// 对应 CM6 的 next = 1e9 路径：把剩余内容全部保留，直到迭代器耗尽。
FilteredChanges ChangeSet::filter(const ChangeRanges& ranges) const
{
    SetBuilder result;
    SetBuilder filtered;
    SectionIter iter(m_sections, &m_inserted);
    std::size_t i = 0;
    int pos = 0;
    bool exhausted = false; // CM6 break done
    while (!exhausted) {
        int next = 0;
        int end = 0;
        if (i == ranges.size()) {
            // 尾段（CM6 next = 1e9）：内层循环 pos < 1e9 恒真，只会经迭代器
            // 耗尽退出，随后不再读区间终点。
            while (!iter.done()) {
                const int len = iter.len();
                filtered.add(len, -1, Text());
                const int ins = iter.ins() == -1 ? -1 : iter.off() == 0 ? iter.ins() : 0;
                result.add(len, ins, ins > 0 ? iter.text() : Text());
                iter.forward(len);
                pos += len;
            }
            break;
        }
        next = ranges[i].first;
        end = ranges[i].second;
        ++i;
        while (pos < next || (pos == next && iter.len() == 0)) {
            if (iter.done()) {
                exhausted = true;
                break;
            }
            const int len = std::min(iter.len(), next - pos);
            filtered.add(len, -1, Text());
            const int ins = iter.ins() == -1 ? -1 : iter.off() == 0 ? iter.ins() : 0;
            result.add(len, ins, ins > 0 ? iter.text() : Text());
            iter.forward(len);
            pos += len;
        }
        if (exhausted) {
            break;
        }
        while (pos < end) {
            if (iter.done()) {
                exhausted = true;
                break;
            }
            const int len = std::min(iter.len(), end - pos);
            result.add(len, -1, Text());
            filtered.add(len, iter.ins() == -1 ? -1 : iter.off() == 0 ? iter.ins() : 0, Text());
            iter.forward(len);
            pos += len;
        }
    }
    return FilteredChanges {ChangeSet(std::move(result.sections), std::move(result.inserted)),
                            ChangeDesc(std::move(filtered.sections))};
}

// CM6 joinRanges（2362–2381）的成对区间版移植：按区间起点归并两个有序表，
// 重叠 / 相邻（prev.to >= from）则并段。
ChangeRanges joinRanges(const ChangeRanges& a, const ChangeRanges& b)
{
    ChangeRanges result;
    std::size_t iA = 0;
    std::size_t iB = 0;
    for (;;) {
        int from = 0;
        int to = 0;
        if (iA < a.size() && (iB == b.size() || b[iB].first >= a[iA].first)) {
            from = a[iA].first;
            to = a[iA].second;
            ++iA;
        } else if (iB < b.size()) {
            from = b[iB].first;
            to = b[iB].second;
            ++iB;
        } else {
            return result;
        }
        if (result.empty() || result.back().second < from) {
            result.emplace_back(from, to);
        } else if (result.back().second < to) {
            result.back().second = to;
        }
    }
}

// ---- ChangeSpec ----

ChangeSpec::ChangeSpec(SingleChangeSpec s)
    : value(std::move(s))
{
}
ChangeSpec::ChangeSpec(ChangeSet s)
    : value(std::move(s))
{
}
ChangeSpec::ChangeSpec(std::vector<ChangeSpec> v)
    : value(std::move(v))
{
}
ChangeSpec::ChangeSpec(std::initializer_list<ChangeSpec> v)
    : value(std::vector<ChangeSpec>(v))
{
}

} // namespace quickmirror