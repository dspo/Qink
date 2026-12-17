// M1 内核：SelectionRange / EditorSelection（选区）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 SelectionRange / EditorSelection
// 及 normalized / checkSelection（MIT，作者 Marijn Haverbeke）。出处与许可见
// src/core/NOTICE。
//
// 坐标口径为 UTF-16 code unit（对齐 QString / CM6 / Text / ChangeDesc）。
//
// 存储语义（照 CM6）：SelectionRange 低层构造器原样存 from/to，允许
// from > to 的「交叉」range——非空 range 整段落入替换区时，map 的两端内亲和
// （from 用 +1、to 用 -1）可能产生交叉，CM6 原样保留；下一步 map 的亲和方向
// 绑在存储的 from/to 顺序上，故绝不能排序存储（排序会使多步 map 的 head
// 分叉）。方向（head < anchor）经 flags 的 Inverted 位派生，assoc /
// undirectional / bidiLevel 同样压位域（照 CM6 RangeFlag）。
//
// from <= to 只对工厂 range()/cursor() 新建成立（工厂排序并置 Inverted）；
// map 结果可交叉。EditorSelection 的 create()/normalized 照 CM6 按 from
// 排序、用 from/to 合并重叠（不假设 from <= to），保持 main 指向；未参与
// 合并的交叉 range 原样放行。
//
// 不可变值类型：所有操作返回新对象，旧对象不变。越界策略与 T1/T2 一致：
// 位置入参负值在工厂（range/cursor/undirectionalRange）夹取到 0（本层无文档
// 长度上下文，正向越界由上层 checkSelection 负责）；结构性前提不满足抛
// std::invalid_argument（空 ranges、mainIndex / which 越界，对应 CM6 的
// RangeError）。
#pragma once

#include <quickmirror/core/changeset.h>

#include <optional>
#include <vector>

namespace quickmirror {

// 单个选区范围。开启多选时一个 EditorSelection 可持有多个 range。
class SelectionRange
{
public:
    // CM6 RangeFlag 位域（flags 低 3 位为 bidiLevel，7 表示无）。
    static constexpr int BidiLevelMask = 7;
    static constexpr int AssocBefore = 8;
    static constexpr int AssocAfter = 16;
    static constexpr int Inverted = 32;
    static constexpr int Undirectional = 64;

    // 低层构造（CM6 @internal SelectionRange.create）：原样存 from / to /
    // flags / goalColumn，允许 from > to 交叉，不排序（排序会破坏多步 map
    // 亲和）。负位置夹取由工厂 range / cursor 负责；业务侧请优先用工厂。
    SelectionRange(int from, int to, int flags = BidiLevelMask,
                   std::optional<int> goalColumn = std::nullopt);

    // 存储下端（map 结果可能 from > to 交叉；工厂新建恒 <= to）。
    [[nodiscard]] int from() const;
    // 存储上端。
    [[nodiscard]] int to() const;
    // 锚点：扩展选区时不动的一侧。Inverted ? to : from。
    [[nodiscard]] int anchor() const;
    // 头：扩展选区时移动的一侧。Inverted ? from : to。
    [[nodiscard]] int head() const;
    // anchor 与 head 同位（光标）。
    [[nodiscard]] bool empty() const;
    // 光标显式亲和：-1 亲和前字符，1 亲和后字符，0 无亲和。
    [[nodiscard]] int assoc() const;
    // macOS 式无方向选区标志（head / anchor 可互换）。
    [[nodiscard]] bool undirectional() const;
    // 关联的双向文本层级（0..6）；无则 nullopt。
    [[nodiscard]] std::optional<int> bidiLevel() const;
    // 光标的目标列（跨行竖直移动时保持列位置）。
    [[nodiscard]] std::optional<int> goalColumn() const;
    // 原始位域（低层 / 测试用）。
    [[nodiscard]] int flags() const;

    // 经变更映射到新文档。空 range → mapPos(from, assoc)；非空 range 两端
    // 内亲和（from 用 +1、to 用 -1，边界插入不膨胀、删除覆盖收缩）。位置
    // 未变时返回原值。assoc 默认 -1（照 CM6）。
    [[nodiscard]] SelectionRange map(const ChangeDesc& change, int assoc = -1) const;

    // 扩展本 range 使其至少覆盖 [from, to]。若 [from, to] 跨过 anchor，直接
    // 取 [from, to]；否则取距 anchor 更远的一端为 head。照 CM6 extend。
    [[nodiscard]] SelectionRange extend(int from, int to, int assoc = 0) const;
    // 单参便捷版：extend(pos, pos, 0)（C++ 默认实参不能引用其它形参）。
    [[nodiscard]] SelectionRange extend(int pos) const;

    // 相等比较：默认只比位置与 goalColumn；includeAssoc 时空 range 还须
    // assoc 相同。照 CM6 eq（不比 undirectional / bidiLevel）。
    [[nodiscard]] bool eq(const SelectionRange& other, bool includeAssoc = false) const;

private:
    int m_from;
    int m_to;
    int m_flags;
    std::optional<int> m_goalColumn;
};

// 编辑器选区：持有一个或多个按位置排序、互不重叠的 range。
class EditorSelection
{
public:
    // 主 range（通常是最后添加的那个）。
    [[nodiscard]] const SelectionRange& main() const;
    [[nodiscard]] const std::vector<SelectionRange>& ranges() const;
    [[nodiscard]] int mainIndex() const;

    // 经变更映射：逐 range map 后规范化。change 为空时返回原值。
    [[nodiscard]] EditorSelection map(const ChangeDesc& change, int assoc = -1) const;
    // 相等比较：range 数、mainIndex 与逐 range eq。
    [[nodiscard]] bool eq(const EditorSelection& other, bool includeAssoc = false) const;
    // 只保留主 range。
    [[nodiscard]] EditorSelection asSingle() const;
    // 追加一个 range；main = true 时新 range 成为主 range。
    [[nodiscard]] EditorSelection addRange(SelectionRange range, bool main = true) const;
    // 替换第 which 个 range（缺省主 range）后规范化。which 越界抛
    // std::invalid_argument。
    [[nodiscard]] EditorSelection replaceRange(SelectionRange range, int which = -1) const;

    // 单 range 选区。head 缺省 = anchor（光标）。
    [[nodiscard]] static EditorSelection single(int anchor, std::optional<int> head = std::nullopt);
    // 由 range 数组构造：乱序 / 重叠 → sort + merge 规范化（照 CM6 create /
    // normalized），保持 main 指向。空数组或 mainIndex 越界抛
    // std::invalid_argument。
    [[nodiscard]] static EditorSelection create(std::vector<SelectionRange> ranges,
                                                int mainIndex = 0);

    // 光标 range。assoc / bidiLevel / goalColumn 可选（照 CM6 cursor）。
    [[nodiscard]] static SelectionRange cursor(int pos, int assoc = 0,
                                               std::optional<int> bidiLevel = std::nullopt,
                                               std::optional<int> goalColumn = std::nullopt);
    // 由 anchor / head 构造 range：自动规范化 from <= to + Inverted，并按
    // 方向推导 assoc（照 CM6 range）。
    [[nodiscard]] static SelectionRange range(int anchor, int head,
                                              std::optional<int> goalColumn = std::nullopt,
                                              std::optional<int> bidiLevel = std::nullopt,
                                              int assoc = 0);
    // 无方向 range（照 CM6 undirectionalRange）。
    [[nodiscard]] static SelectionRange undirectionalRange(int from, int to);

private:
    EditorSelection(std::vector<SelectionRange> ranges, int mainIndex);
    // sort + merge 规范化（照 CM6 normalized）。调用前保证非空且 mainIndex 有效。
    static EditorSelection normalized(std::vector<SelectionRange> ranges, int mainIndex);

    std::vector<SelectionRange> m_ranges;
    int m_mainIndex;
};

// 选区校验（照 CM6 checkSelection）：任一 range 的 to 越过文档长度时抛
// std::invalid_argument（"Selection points outside of document"）。
// Transaction 构造与 EditorState::create 调用。
void checkSelection(const EditorSelection& selection, int docLength);

} // namespace quickmirror