// M1 内核 T5b：撤销历史（history）——@codemirror/commands 6.11.1/6.11.2 的
// history 部分的纯扩展移植（仅 QtCore，无 view）。
//
// 算法移植自 CodeMirror 6 @codemirror/commands 的 fromHistory / isolateHistory /
// invertedEffects / historyConfig / historyField_ / history / cmd / undo / redo /
// undoSelection / redoSelection / depth / undoDepth / redoDepth / hasSelection /
// HistEvent / updateBranch / isAdjacent / eqSelectionShape / addSelection /
// popSelection / addMappingToBranch / mapEvent / HistoryState（MIT，作者
// Marijn Haverbeke）。出处与许可见 src/core/NOTICE。
//
// 架构：history 不是内核代码，而是「扩展机制上的一次纯扩展」——history 字段
// （StateField<HistoryState>）+ historyConfig facet + 命令（读字段、构造撤销
// 事务），对内核零侵入。时间全部来自事务的 time 注解（本文件不取时钟）。
//
// 范围决定（M1）：不含 EditorView.domEventHandlers(historyUndo/historyRedo) 与
// historyKeymap（view 层，M1.5 接线）；不含 history 字段的 toJSON/fromJSON
// 序列化；combineConfig 不做通用工具，只实现 historyConfig 需要的逐键合并
// （minDepth→max、newGroupDelay→min、joinToEvent→逻辑或）。
//
// 版本口径：主体逐行对照 @codemirror/commands 6.11.1；canUndoSelection /
// canRedoSelection 采用 6.11.2（2026-11-25）的修复后语义。6.11.1 有两处
// 笔误：hasSelection 读 branch[0]（应为分支顶部 branch[branch.length - 1]）、
// canRedoSelection 读 Done 侧（应为 Undone 侧）；6.11.2 changelog 原文
// 「Fix a bug that made canUndoSelection and canRedoSelection usually return
// the wrong values.」两者均已在 6.11.2 实跑核对。其余函数 6.11.1 与 6.11.2
// 逐字节一致。
#pragma once

#include <quickmirror/core/annotation.h>
#include <quickmirror/core/changeset.h>
#include <quickmirror/core/extension.h>
#include <quickmirror/core/selection.h>
#include <quickmirror/core/state.h>
#include <quickmirror/core/transaction.h>

#include <QString>

#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <vector>

namespace quickmirror {

class HistEvent;
class HistoryState;

// 历史分支（CM6 内部枚举 BranchName：0 = Done，1 = Undone）。
enum class Branch : std::uint8_t
{
    Done = 0,
    Undone = 1,
};

// isolateHistory 注解的值。CM6 用字符串 "before" / "after" / "full"，此处以
// 类型安全枚举一一对应（Before 阻止与前一事务合并、After 阻止与后续合并、
// Full 两侧都阻止）。
enum class IsolateHistoryValue : std::uint8_t
{
    Before,
    After,
    Full,
};

// history 扩展配置（CM6 history() 的 config）。成员留 optional 以区分
// 「显式提供」与「缺省」——多份配置逐键合并时只统计显式提供的键（CM6
// combineConfig 语义）：minDepth 取 max（缺省 100）、newGroupDelay 取 min
// （缺省 500）、joinToEvent 取逻辑或（缺省恒等：直接返回 adjacent）。
// historyConfigFacet() 输出的配置恒为解析后的完整值（三项必有值）。
struct HistoryConfig
{
    using JoinToEvent = std::function<bool(const Transaction&, bool)>;

    std::optional<int> minDepth;
    std::optional<qint64> newGroupDelay;
    JoinToEvent joinToEvent;
};

// fromHistory 注解载荷（内部）：pop 派发的撤销 / 重做事务经它把两臂的剩余
// 部分带回 history 字段（CM6 {side, rest, selection}）。
struct FromHistory
{
    Branch side = Branch::Done;
    std::vector<HistEvent> rest;
    EditorSelection selection;
};

// ---------------------------------------------------------------------------
// HistEvent：历史事件（一组需要一起撤销 / 重做的变更或效应）。不可变值类型：
// 所有「修改」经工厂返回新对象。
// ---------------------------------------------------------------------------
class HistEvent
{
public:
    // 低层构造（CM6 @internal）：业务侧请用 fromTransaction / selection 工厂。
    HistEvent(std::optional<ChangeSet> changes, std::vector<StateEffect> effects,
              std::optional<ChangeDesc> mapped, std::optional<EditorSelection> startSelection,
              std::vector<EditorSelection> selectionsAfter);

    // 由事务转事件（CM6 HistEvent.fromTransaction）：收集 invertedEffects
    // facet 给出的逆效应；无效应且无变更时返回 nullopt。changes 为事务变更
    // 的逆（invert 到起始文档）。selection 版本以给定选区为 startSelection
    // （fromHistory 路径）；无 selection 版本用起始状态选区。
    [[nodiscard]] static std::optional<HistEvent> fromTransaction(const Transaction& tr,
                                                                  const EditorSelection& selection);
    [[nodiscard]] static std::optional<HistEvent> fromTransaction(const Transaction& tr);

    // 纯选区事件（无变更；分支底部选区哨兵 / selectionsAfter 载体）。
    [[nodiscard]] static HistEvent selection(std::vector<EditorSelection> selections);

    // 换 selectionsAfter（CM6 setSelAfter）。
    [[nodiscard]] HistEvent withSelectionsAfter(std::vector<EditorSelection> selectionsAfter) const;

    // 本事件的变更（撤销方向）。纯选区事件为 nullopt。
    [[nodiscard]] const std::optional<ChangeSet>& changes() const;
    // 与本事件并行、撤销时一并施加的效应。
    [[nodiscard]] const std::vector<StateEffect>& effects() const;
    // 累积映射（addToHistory==false 的变更传播），作用于本事件之下的事件。
    [[nodiscard]] const std::optional<ChangeDesc>& mapped() const;
    // 事件前的选区（撤销时恢复）。
    [[nodiscard]] const std::optional<EditorSelection>& startSelection() const;
    // 事件之后的选区轨迹（selection undo/redo 用）。
    [[nodiscard]] const std::vector<EditorSelection>& selectionsAfter() const;

private:
    std::optional<ChangeSet> m_changes;
    std::vector<StateEffect> m_effects;
    std::optional<ChangeDesc> m_mapped;
    std::optional<EditorSelection> m_startSelection;
    std::vector<EditorSelection> m_selectionsAfter;
};

// ---------------------------------------------------------------------------
// HistoryState：两臂（done / undone）历史 + 分组时间。共享不可变实现体，
// 拷贝即句柄拷贝；operator== 按实现体指针身份（对应 CM6 的对象同一性，
// StateField 缺省 compare 即此——update 无变化时返回原值则槽不标 Changed）。
// ---------------------------------------------------------------------------
class HistoryState
{
public:
    // 空历史（CM6 HistoryState.empty；每次调用返回新的空实现体，语义等价）。
    [[nodiscard]] static HistoryState empty();

    [[nodiscard]] const std::vector<HistEvent>& done() const;
    [[nodiscard]] const std::vector<HistEvent>& undone() const;

    // 实现体身份相等（对应 CM6 对象同一性）。
    [[nodiscard]] bool operator==(const HistoryState& other) const
    {
        return m_impl.get() == other.m_impl.get();
    }

    // ---- 内部（history 字段 update 与命令使用；对应 CM6 HistoryState 方法）----

    // 低层构造（内部）：done / undone 两臂；带分组时间与上一用户事件标记。
    HistoryState(std::vector<HistEvent> done, std::vector<HistEvent> undone);
    HistoryState(std::vector<HistEvent> done, std::vector<HistEvent> undone, qint64 prevTime,
                 std::optional<QString> prevUserEvent);

    // 清除分组时间（isolate 注解用）；本就无分组时间（prevTime == 0）时返回
    // 原值（CM6 return this 的身份路径）。
    [[nodiscard]] HistoryState isolate() const;
    // 记录一个变更事件（合并判定见 cpp：时间窗 + 可合并 userEvent + 相邻 /
    // compose 特例）。新事件清空 undone 臂。
    [[nodiscard]] HistoryState addChanges(const HistEvent& event, qint64 time,
                                          std::optional<QString> userEvent,
                                          const HistoryConfig& config, const Transaction& tr) const;
    // 记录选区轨迹（可合并时返回原值——CM6 return this 的身份路径）。
    [[nodiscard]] HistoryState addSelection(const EditorSelection& selection, qint64 time,
                                            std::optional<QString> userEvent,
                                            qint64 newGroupDelay) const;
    // 把映射传播到两臂顶事件（addToHistory==false 的变更；被映射空的事件被
    // 丢弃并继续向下传播）。
    [[nodiscard]] HistoryState addMapping(const ChangeDesc& mapping) const;
    // 弹出分支顶事件，产出撤销 / 重做事务。onlySelection 时只回退一格选区。
    // 无可弹事件（空臂 / 纯选区事件且不要选区）返回 nullopt（CM6 null）。
    [[nodiscard]] std::optional<Transaction> pop(Branch side, const EditorState& state,
                                                 bool onlySelection) const;

private:
    struct Impl;
    explicit HistoryState(std::shared_ptr<const Impl> impl);

    std::shared_ptr<const Impl> m_impl;
};

// ---------------------------------------------------------------------------
// 扩展装配
// ---------------------------------------------------------------------------

// history 扩展：historyField + historyConfig（CM6 history()；view 层的
// beforeinput historyUndo/historyRedo 处理不在 M1 范围）。
[[nodiscard]] Extension history(HistoryConfig config = {});

// 存储历史的字段（CM6 historyField）。经 history() 启用；也可单独启用。
[[nodiscard]] const StateField<HistoryState>& historyField();

// historyConfig facet（内部，CM6 同名模块内常量）：多份配置逐键合并
// （minDepth→max、newGroupDelay→min、joinToEvent→逻辑或），输出恒为解析后
// 的完整值。函数成员的比较按 CM6 对象 === 语义取「恒变」（见 §5A.11）。
[[nodiscard]] const Facet<HistoryConfig, HistoryConfig>& historyConfigFacet();

// 逆效应 facet（CM6 invertedEffects）：注册的函数给定事务，返回撤销该事务
// 时应一并存储的效应。函数比较同样按「恒变」。
using InvertedEffects = std::function<std::vector<StateEffect>(const Transaction&)>;
[[nodiscard]] const Facet<InvertedEffects>& invertedEffects();

// isolateHistory 注解（CM6 isolateHistory；值 Before / After / Full 对应
// "before" / "after" / "full"）。
[[nodiscard]] const AnnotationType<IsolateHistoryValue>& isolateHistory();

// fromHistory 注解（内部，CM6 fromHistory）。
[[nodiscard]] const AnnotationType<FromHistory>& fromHistory();

// ---------------------------------------------------------------------------
// 命令（无 view 形态）：CM6 cmd() 把 HistoryState::pop 的事务交给 dispatch，
// 这里直接返回该 Transaction；nullopt 对应 CM6 返回 false。
// ---------------------------------------------------------------------------

// 无 view 命令形态：入参状态句柄，产出待派发的事务（nullopt = CM6 的 false）。
using HistoryCommand = std::optional<Transaction> (*)(const EditorState&);

// 撤销一组历史事件；只读状态（readOnly）下返回 nullopt。
[[nodiscard]] std::optional<Transaction> undo(const EditorState& state);
// 重做一组历史事件；只读状态（readOnly）下返回 nullopt。
[[nodiscard]] std::optional<Transaction> redo(const EditorState& state);
// 撤销一个变更或选区变更（readOnly 不拦截）。
[[nodiscard]] std::optional<Transaction> undoSelection(const EditorState& state);
// 重做一个变更或选区变更（readOnly 不拦截）。
[[nodiscard]] std::optional<Transaction> redoSelection(const EditorState& state);

// 可撤销 / 可重做的变更事件数（分支底部的纯选区哨兵不计）。
[[nodiscard]] int undoDepth(const EditorState& state);
[[nodiscard]] int redoDepth(const EditorState& state);

// 是否有可撤销 / 可重做的选区（分支**顶部**事件的 selectionsAfter 非空；
// 与 pop 的 onlySelection 判定同源，6.11.2 语义）。
[[nodiscard]] bool canUndoSelection(const EditorState& state);
// Undone 侧（6.11.2 修复：6.11.1 误读 Done 侧，见文件头注）。
[[nodiscard]] bool canRedoSelection(const EditorState& state);

} // namespace quickmirror
