// M1 内核：ChangeDesc / ChangeSet（变更集，全系统的位置变换原语）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 ChangeDesc / ChangeSet /
// SectionIter / addSection / addInsert / iterChanges / mapSet / composeSets
// （MIT，作者 Marijn Haverbeke）。出处与许可见 src/core/NOTICE。
//
// 坐标口径为 UTF-16 code unit（对齐 QString / CM6 / Text）。
// sections 是扁平 (len, ins) 整数对数组：len = 旧文档该段长度；ins = -1 表示
// 未变更（retain），ins >= 0 表示替换内容长度。插入 = (0, n)，删除 = (n, 0)，
// 替换 = (n, m)，保留 = (n, -1)。相邻 retain / 同类段由 addSection 合并。
//
// 不可变值类型：所有操作返回新对象，旧对象不变。inserted 采用稠密数组
// （每个 section 一个 Text，retain / 删除项为空 Text），与 CM6 的稀疏表示
// 语义等价，省去 padding 逻辑。
//
// 越界策略（与 T1 Text 的「clip 不崩」约定一致）：位置 / 范围入参
// （mapPos 的 pos、of 的 from/to）一律夹取。结构性前提不满足时抛
// std::invalid_argument（对应 CM6 的 RangeError / Error）：apply 的 doc
// 长度不符、of 内嵌 ChangeSet 长度不符、compose / map 两侧长度不匹配。
#pragma once

#include <QString>

#include <quickmirror/core/text.h>

#include <functional>
#include <optional>
#include <utility>
#include <variant>
#include <vector>

namespace quickmirror {

// 位置映射模式（CM6 MapMode）。
enum class MapMode
{
    Simple,      // 恒返回有效新位置（被删上下文夹到删除边界）
    TrackDel,    // 删除跨越该位置（严格内部）时返回 nullopt
    TrackBefore, // 位置前一个字符被删时返回 nullopt
    TrackAfter,  // 位置后一个字符被删时返回 nullopt
};

// touchesRange 结果：None 未触及；Touch 触及；Cover 单个变更完整覆盖该范围。
enum class RangeTouch
{
    None,
    Touch,
    Cover,
};

// 变更描述：不存储插入文本的变更集，不能 apply，但更省存储与变换开销。
class ChangeDesc
{
public:
    ChangeDesc() = default;
    // 低层构造（CM6 @internal）：直接给定 sections，不做校验 / 合并。
    // 业务侧请优先用 ChangeSet::of / ChangeSet::empty。
    explicit ChangeDesc(std::vector<std::pair<int, int>> sections);

    // 变更前文档长度。
    [[nodiscard]] int length() const;
    // 变更后文档长度。
    [[nodiscard]] int newLength() const;
    // 无实际变更时为 true。
    [[nodiscard]] bool empty() const;

    // 遍历未变更部分：posA 旧文档位置，posB 新文档位置，length 段长。
    void iterGaps(const std::function<void(int posA, int posB, int length)>& f) const;
    // 遍历变更范围（不带插入文本）。individual = true 时相邻变更分开报告。
    void iterChangedRanges(const std::function<void(int fromA, int toA, int fromB, int toB)>& f,
                           bool individual = false) const;

    // 逆变换的描述（len / ins 互换）。
    [[nodiscard]] ChangeDesc invertedDesc() const;
    // 组合：本变换之后接 other。要求 newLength() == other.length()。
    [[nodiscard]] ChangeDesc composeDesc(const ChangeDesc& other) const;
    // 把本描述映射到 other 之后（两者起点文档相同）。before = true 时
    // 视本描述的变更发生在 other 之前。
    [[nodiscard]] ChangeDesc mapDesc(const ChangeDesc& other, bool before = false) const;

    // 位置映射（Simple 模式，恒有效）。assoc < 0 亲和前字符（插入点留在
    // 插入内容之前）；assoc >= 0 亲和后字符（随插入后移）。pos 夹取到
    // [0, length()]。
    [[nodiscard]] int mapPos(int pos, int assoc = -1) const;
    // 带模式的位置映射：TrackDel / TrackBefore / TrackAfter 在相应字符被删
    // 时返回 nullopt。
    [[nodiscard]] std::optional<int> mapPos(int pos, int assoc, MapMode mode) const;

    // 变更是否触及 [from, to]；单个变更完整覆盖时返回 Cover。
    [[nodiscard]] RangeTouch touchesRange(int from, int to) const;
    [[nodiscard]] RangeTouch touchesRange(int pos) const;

    [[nodiscard]] const std::vector<std::pair<int, int>>& sections() const;
    // CM6 toString 格式："5 0:2 5"（retain 只输出 len）。
    [[nodiscard]] QString toString() const;

protected:
    std::vector<std::pair<int, int>> m_sections;
};

// 单个变更规格：{from, to?, insert?}。to 缺省 = from（纯插入）。
struct SingleChangeSpec
{
    int from = 0;
    std::optional<int> to;
    Text insert;
};

// 成对区间表（CM6 的扁平 [from, to, from, to, …] 数组）：用于
// ChangeSet::filter 的「禁止变更」区间与 changeFilter 的掩码。
using ChangeRanges = std::vector<std::pair<int, int>>;

struct ChangeSpec;
struct FilteredChanges;

// 变更集：存储插入文本，可 apply。只能作用于长度恰为 length() 的文档。
class ChangeSet : public ChangeDesc
{
public:
    ChangeSet() = default;
    // 低层构造（CM6 @internal）：sections + 稠密 inserted（每 section 一项）。
    ChangeSet(std::vector<std::pair<int, int>> sections, std::vector<Text> inserted);

    // 应用到文档，返回新文档。要求 doc.length() == length()，否则抛
    // std::invalid_argument。按新文档坐标顺序 replace。
    [[nodiscard]] Text apply(const Text& doc) const;
    // 给定变更前的文档，返回逆变换集（捕获被删文本）。
    [[nodiscard]] ChangeSet invert(const Text& doc) const;
    // 组合两个先后变更集：this(docA→docB) + other(docB→docC) = docA→docC。
    [[nodiscard]] ChangeSet compose(const ChangeSet& other) const;
    // 把本变更集映射到 other 之后（两者起点文档相同），返回可作用于
    // other 结果文档的变更集。OT 收敛律：A.compose(B.map(A)) 与
    // B.compose(A.map(B, true)) 产出相同文档。
    [[nodiscard]] ChangeSet map(const ChangeDesc& other, bool before = false) const;
    // CM6 ChangeSet.mapDesc：返回带 inserted 的 ChangeSet（隐藏基类返回
    // ChangeDesc 的版本）。与 map 的区别：不做 other.empty 短路。
    [[nodiscard]] ChangeSet mapDesc(const ChangeDesc& other, bool before = false) const;

    // 遍历变更范围（带插入文本）。individual = true 时相邻变更分开报告。
    void iterChanges(
        const std::function<void(int fromA, int toA, int fromB, int toB, const Text& inserted)>& f,
        bool individual = false) const;

    // 丢弃插入文本，得到变更描述。
    [[nodiscard]] ChangeDesc desc() const;
    [[nodiscard]] const std::vector<Text>& inserted() const;

    // 由变更规格构造（接受乱序 / 嵌套数组 / 内嵌 ChangeSet）。范围夹取。
    static ChangeSet of(const ChangeSpec& spec, int length);
    // 给定长度的空变更集。
    static ChangeSet empty(int length);
    // 把基类 empty() 引入派生类作用域，与 static empty(int) 并存（C++ 名字
    // 隐藏会否则遮蔽基类无参版本）。
    using ChangeDesc::empty;

    // 按「禁止变更」区间过滤（CM6 ChangeSet.filter，892–922 逐行移植）：
    // ranges 内的变更被丢弃（落在区间起点 off == 0 的插入整体归该区间，
    // 否则插入记 ins = 0 只删不插），区间外保留。返回保留的变更集与被丢弃
    // 部分的描述。
    [[nodiscard]] FilteredChanges filter(const ChangeRanges& ranges) const;

private:
    std::vector<Text> m_inserted;
};

// ChangeSet::filter 结果：changes = 保留的变更；filtered = 被丢弃部分的描述
// （只有 sections，无插入文本；覆盖整个原文档，丢弃区为 (len, ins) 变更、
// 其余为 retain）。
struct FilteredChanges
{
    ChangeSet changes;
    ChangeDesc filtered;
};

// 合并两份有序区间表为一份有序、不相交的区间表（相邻可并）。
// CM6 joinRanges（2362–2381）的成对区间版移植。
[[nodiscard]] ChangeRanges joinRanges(const ChangeRanges& a, const ChangeRanges& b);

// 递归变更规格：单个变更 | ChangeSet | 数组。定义在 ChangeSet 之后以便
// variant 持有完整类型。
struct ChangeSpec
{
    std::variant<SingleChangeSpec, ChangeSet, std::vector<ChangeSpec>> value;

    ChangeSpec(SingleChangeSpec s);
    ChangeSpec(ChangeSet s);
    ChangeSpec(std::vector<ChangeSpec> v);
    ChangeSpec(std::initializer_list<ChangeSpec> v);
};

} // namespace quickmirror