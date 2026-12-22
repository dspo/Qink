// M1.5 视图层：DisplayMap（文档行 ↔ 视觉行双坐标 + 换行计数缓存）。
//
// 设计依据只有 Clean Room 规格 docs/specs/zed-wrap-map.md（本实现从未阅读
// 任何参考实现源码）；范围裁剪见规格 §1、§4.2 与本文件末尾的偏离说明。
//
// 数据结构（取舍，规格 §4.2 的推荐形态）：
// - 隐式平衡树（treap），每个节点是一个「行块」：叶块覆盖连续的若干文档行，
//   块内每行一个条目（视觉行数 + 测量代）；内部节点只存聚合摘要（覆盖行数、
//   当代已测行数、当代已测视觉行数之和）。块大小目标 64–256 行。
// - 宽度/字体变化只递增测量代（O(1)），旧代条目整体按「每行 1 个视觉行」
//   解释；节点摘要带代标记，查询遇到旧代节点直接按估计值计，不做全树遍历。
// - 查询按行号下降 O(log L)；落在块内时线性扫描至多 256 条（B 为固定上限，
//   视作常数），与规格 Q3/Q4 的 O(log L + B) 一致。
// - 事务更新只替换受影响行区间：把区间扩展到块边界，并顺带纳入前后各一个
//   邻块，随后仅重建这一小段条目、重挂到树上；其余块（条目与节点）逐字段
//   复用。不重建前缀和数组，也不遍历全文档。
//
// 与规格/设计稿的偏离（M1.5 明确裁剪）：
// - 不保存断点列：只缓存每行视觉行数。行内「列 → 视觉行」与命中测试由视图用
//   与测量同源的 QTextLayout 完成（规格 §4.2 的断点数组对本层不是必需）。因此
//   本库只依赖 QtCore，不依赖 QtGui。
// - 不实现异步/时间片重排、悬挂缩进、软换行开关、分屏共享与断点缓存 API；
//   也不提供片段范围查询（规格 Q7–Q11、Q15 由视图层补足）。
// - 测量函数是注入的，宽度经闭包捕获；setWidth() 只记录宽度并递增测量代，
//   调用方必须先让测量函数看到新宽度（或新字体）再调用它。
// - measureRange() 是一次批量写回：只递增一次修订号（规格 §5.3「按片发布」）；
//   measureLine() 每次实际写回递增一次，重复测量同一行是无操作。
// - 宽度先夹取：非有限值或负数按 0 处理；宽度相等（精确比较）时无操作。
//   宽度 0 的排版语义由测量函数决定（规格 §3.8：不是关闭软换行）。
//
// M2 受控扩展：折叠隐藏行（设计稿 docs/design/m2-editor-v0.md §8）
// - 折叠区间是文档行闭区间 [first, last]，区间内**从第二行起隐藏**，首行始终
//   可见（折叠锚点，gutter 标记与展开命中都依赖它）。规格原不含 fold，本层只做
//   最小扩展：条目增加 hidden 标记，节点摘要增加 hiddenLines 计数；折叠不改变
//   文档内容，也不改变测量代语义。
// - setFoldedLines() 是低频操作：规范化后在条目上重打 hidden 标记并重建树
//  （O(L)）；未被隐藏状态变化触及的条目保留当前代测量结果。隐藏行一律重置为
//  未测量，展开后按估计 1 行处理，旧测量不会跨折叠复用。
// - 隐藏行不参与 displayLineCount、已测行数/已测视觉行和；isStable 只要求所有
//  可见行已测。wrapCount(隐藏) = 0；firstVisualLine(隐藏) 返回所属区间锚点的
//  视觉行；docLineForVisualLine 只返回可见行。
// - 编辑后折叠集合按「行号」保持原样（本任务约定；视图层在编辑后重新下发折叠
//  集合，见 S5b）；行数变化导致区间越界时夹取并重新规范化。
#pragma once

#include <quickmirror/core/text.h>
#include <quickmirror/core/transaction.h>

#include <QString>
#include <QtGlobal>

#include <functional>
#include <memory>
#include <utility>
#include <vector>

namespace quickmirror::view {

// 视图层缓存：不改变文档内容，不参与 EditorState 的事务语义。
// 非线程安全：仅在 GUI 线程使用（与 Qt 文本布局约束一致）。
class DisplayMap
{
public:
    // 给定一行的文本（不含换行符），返回该行在当前宽度下的视觉行数。
    // 返回值 < 1 时按 1 处理。宽度/字体经闭包捕获，必须与渲染同源。
    using LineMeasure = std::function<int(const QString& lineText)>;
    // 带文档行号的测量函数（QM-005：inlay/widget 等按行附加内容需要知道行号）。
    using IndexedLineMeasure = std::function<int(const QString& lineText, int docLine)>;

    // 构造后全部行处于「未测量」状态（每行按 1 个视觉行估计）。
    DisplayMap(Text text, LineMeasure measure);
    ~DisplayMap();

    DisplayMap(DisplayMap&&) noexcept;
    DisplayMap& operator=(DisplayMap&&) noexcept;
    DisplayMap(const DisplayMap&) = delete;
    DisplayMap& operator=(const DisplayMap&) = delete;

    // 安装带行号的测量函数（优先于 LineMeasure）；安装后作废当前代测量结果。
    void setIndexedMeasure(IndexedLineMeasure measure);

    // 宽度变化：记录新宽度并递增测量代；所有旧代条目立即被视为未测量，
    // 不遍历全树。宽度未变（精确相等）时无操作。非有限值/负数按 0 处理。
    void setWidth(qreal width);

    // 强制作废当前代全部测量结果（递增测量代，O(1)）。用于测量参数中
    // 宽度以外发生变化的情形（如视图换字体）：与 setWidth 的「同宽无操作」
    // 不同，本调用恒递增代与修订号。
    void invalidateMeasurements();
    // 作废闭区间 [first, last] 内文档行的当前代测量结果（重置为未测量，端点
    // 夹取；first > last 无操作）。用于 inlay/widget 等只影响部分行的场景：
    // 仅被触及的块/节点重算摘要，其余行测量结果保持不变；有写回时修订号 +1。
    void invalidateLineRange(int first, int last);

    // 折叠区间：每项是文档行闭区间 [first, last]（0-based）。区间内从第二行
    // 起隐藏，首行始终可见（锚点）。输入可以是乱序、重叠或越界的：端点夹取
    // 到 [0, lineCount()-1] 后排序，隐藏集合重叠或相邻的区间合并；last <= first
    // 的区间不隐藏任何行，直接丢弃。空 vector 等于全部展开。
    // 规范化结果与当前折叠集合相同则不递增修订号。低频操作，O(L)。
    void setFoldedLines(std::vector<std::pair<int, int>> ranges);
    void clearFoldedLines();
    // docLine 夹取到 [0, L-1]；隐藏行（区间内除首行外的行）返回 true。
    // O(log F)，F 为规范化后的折叠区间数。
    [[nodiscard]] bool isLineHidden(int docLine) const;
    // 规范化后的折叠区间（[锚点首行, 末行]，last > first），按首行升序；
    // 隐藏集合两两重叠或相邻的区间已合并，因此每项首行都不被其它区间隐藏。
    // 空 vector = 全部展开。返回的是折叠区间而非裸隐藏行集合：可直接回灌
    // setFoldedLines()。
    [[nodiscard]] std::vector<std::pair<int, int>> foldedLines() const;

    // 惰性测量：只测量指定行（越界夹取；已测量或隐藏则无操作）。结果按当前代
    // 写入。隐藏行不测量、也不改变其状态。
    void measureLine(int docLine);
    // 测量闭区间 [first, last]（端点各自夹取；first > last 时无操作）。
    // 隐藏行跳过。只要发生至少一次写回，修订号递增一次。
    void measureRange(int first, int last);

    // 当前代是否所有可见行都已测量（隐藏行不计入）。O(1)。
    [[nodiscard]] bool isStable() const;

    // 索引修订号：构建后为 0；结构性变更、测量代变化、测量写回后递增。
    [[nodiscard]] int revision() const;

    // 文档行数（至少 1）。含隐藏行。O(1)。
    [[nodiscard]] int lineCount() const;
    // 总视觉行数 = 已测视觉行和（可见行）+ 未测可见行数；隐藏行不计。
    // 测量中返回当前估计。O(1)。
    [[nodiscard]] int displayLineCount() const;
    // 某文档行的视觉行数；未测量行返回 1，隐藏行返回 0。
    // docLine 夹取到 [0, L-1]。
    [[nodiscard]] int wrapCount(int docLine) const;
    // 文档行首视觉行号 = 该行之前所有可见行的视觉行数之和。O(log L + B)。
    // 隐藏行返回其所属折叠区间首行（可见锚点）的视觉行。
    // docLine 夹取到 [0, L-1]。
    [[nodiscard]] int firstVisualLine(int docLine) const;
    // 视觉行 → 文档行（含该视觉行的那一行）。视觉行只属于可见行，因此永不返回
    // 隐藏行。visualLine 夹取到 [0, displayLineCount()-1]。O(log L + B)。
    [[nodiscard]] int docLineForVisualLine(int visualLine) const;

    [[nodiscard]] const Text& text() const;

    // 增量应用一个文档事务。只处理 docChanged()；其余事务无操作。
    // 前置条件：本映射的 text() 与 tr.startState().doc() 是同一文档快照
    //（行数相同；调用方按事务顺序更新）。新受影响行保持未测量，由视图随后
    // 按可见窗口调用 measureLine/measureRange。修订号递增一次。
    // 折叠集合按「行号」保持原样（不随内容移动），越界时夹取并重新规范化；
    // 折叠状态下这是 O(L) 的重新标记，视图层应在编辑后重新下发折叠集合（S5b）。
    void applyTransaction(const Transaction& tr);

private:
    struct Impl;
    std::unique_ptr<Impl> m_impl;
};

} // namespace quickmirror::view