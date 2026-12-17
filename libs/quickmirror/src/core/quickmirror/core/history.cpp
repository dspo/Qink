// M1 内核 T5b：撤销历史实现。逐行对照移植自 CodeMirror 6
// @codemirror/commands 6.11.1 dist/index.js 的 history 部分（canUndoSelection /
// canRedoSelection 采用 6.11.2 修复，见 history.h 文件头），MIT，作者
// Marijn Haverbeke，出处与许可见 src/core/NOTICE。
//
// 移植要点：
//  - done / undone 臂存的是 HistEvent（fromTransaction 存的是事务变更的
//    逆，即撤销方向的变更集）——因此 addChanges 的 join 分支是
//    event.changes.compose(lastEvent.changes)（新事件的逆在前），顺序合法
//    且正确（真 CM6 实测核对）。
//  - 时间全部来自事务的 time 注解；本文件不取任何时钟。
//  - 「返回原值」的身份路径（isolate 的 prevTime==0、addSelection 的合并、
//    addSelectionToBranch 的去重、addMappingToBranch 的空臂短路）必须返回
//    原句柄——HistoryState 的 operator== 按实现体指针身份，字段槽据此不标
//    Changed（对应 CM6 的对象同一性）。
#include <quickmirror/core/history.h>

#include <QChar>
#include <QLatin1String>
#include <QStringView>

#include <algorithm>
#include <utility>

namespace quickmirror {

namespace {

// CM6 MaxSelectionsPerEvent。
constexpr int kMaxSelectionsPerEvent = 200;

// CM6 updateBranch 的 1e9（addSelectionToBranch 用：不截断）。
constexpr int kNoTruncateMaxLen = 1'000'000'000;

// 前缀 + 点分段匹配（等价 JS 正则 / ^prefix($|\.)/）：以 prefix 开头，且
// 其后是结尾或另一个「.」分段边界。
[[nodiscard]] bool hasPrefixSegment(QStringView event, QLatin1String prefix)
{
    if (!event.startsWith(prefix)) {
        return false;
    }
    const qsizetype rest = event.size() - prefix.size();
    return rest == 0 || event.at(prefix.size()) == QLatin1Char('.');
}

// CM6 joinableUserEvent = /^(input\.type|delete)($|\.)/。
[[nodiscard]] bool isJoinableUserEvent(QStringView event)
{
    return hasPrefixSegment(event, QLatin1String("input.type"))
           || hasPrefixSegment(event, QLatin1String("delete"));
}

// CM6 /^select($|\.)/。
[[nodiscard]] bool isSelectUserEvent(QStringView event)
{
    return hasPrefixSegment(event, QLatin1String("select"));
}

// HistoryConfig 解析后的取值（facet 输出恒有值；缺省兜底与 CM6 一致）。
[[nodiscard]] int minDepthOf(const HistoryConfig& config) { return config.minDepth.value_or(100); }

[[nodiscard]] qint64 newGroupDelayOf(const HistoryConfig& config)
{
    return config.newGroupDelay.value_or(500);
}

// joinToEvent 缺省恒等（CM6 (_t, isAdjacent) => isAdjacent）。
[[nodiscard]] bool joinToEventHolds(const HistoryConfig& config, const Transaction& tr,
                                    bool adjacent)
{
    return config.joinToEvent ? config.joinToEvent(tr, adjacent) : adjacent;
}

template <typename T>
[[nodiscard]] std::vector<T> concatVec(std::vector<T> a, const std::vector<T>& b)
{
    if (a.empty()) {
        return b;
    }
    if (b.empty()) {
        return a;
    }
    a.insert(a.end(), b.begin(), b.end());
    return a;
}

// CM6 eqSelectionShape：只比 range 数与逐 range 的空 / 非空形状。
[[nodiscard]] bool eqSelectionShape(const EditorSelection& a, const EditorSelection& b)
{
    const std::vector<SelectionRange>& ra = a.ranges();
    const std::vector<SelectionRange>& rb = b.ranges();
    if (ra.size() != rb.size()) {
        return false;
    }
    for (std::size_t i = 0; i < ra.size(); ++i) {
        if (ra[i].empty() != rb[i].empty()) {
            return false;
        }
    }
    return true;
}

// CM6 isAdjacent：a 的旧文档变更范围与 b 的新文档变更范围做重叠判定
// （t >= from && f <= to）——跨坐标系（a 的旧 doc vs b 的新 doc）的启发式，
// 照 CM6 原样。
[[nodiscard]] bool isAdjacent(const ChangeSet& a, const ChangeSet& b)
{
    std::vector<int> ranges;
    a.iterChangedRanges([&ranges](int from, int to, int, int) {
        ranges.push_back(from);
        ranges.push_back(to);
    });
    bool adjacent = false;
    b.iterChangedRanges([&ranges, &adjacent](int fromA, int toA, int from, int to) {
        (void)fromA;
        (void)toA;
        for (std::size_t i = 0; i + 1 < ranges.size(); i += 2) {
            const int otherFrom = ranges[i];
            const int otherTo = ranges[i + 1];
            if (to >= otherFrom && from <= otherTo) {
                adjacent = true;
            }
        }
    });
    return adjacent;
}

// CM6 updateBranch：把 [start, to) 截下并追加 / 替换 newEvent。超长时从
// 尾部保留 maxLen + 20 条。
[[nodiscard]] std::vector<HistEvent> updateBranch(const std::vector<HistEvent>& branch, int to,
                                                  int maxLen, HistEvent newEvent)
{
    const int start = to + 1 > maxLen + 20 ? to - maxLen - 1 : 0;
    std::vector<HistEvent> newBranch(branch.begin() + start, branch.begin() + to);
    newBranch.push_back(std::move(newEvent));
    return newBranch;
}

// CM6 addSelection（自由函数版）：分支空则建纯选区事件；否则在顶事件
// selectionsAfter 上去重（末位相等 → 原分支返回）、截到上限并追加。
[[nodiscard]] std::vector<HistEvent> addSelectionToBranch(std::vector<HistEvent> branch,
                                                          const EditorSelection& selection)
{
    if (branch.empty()) {
        return {HistEvent::selection({selection})};
    }
    const HistEvent& lastEvent = branch.back();
    const std::vector<EditorSelection>& after = lastEvent.selectionsAfter();
    std::vector<EditorSelection> sels(
        after.begin() + std::max(0, static_cast<int>(after.size()) - kMaxSelectionsPerEvent),
        after.end());
    if (!sels.empty() && sels.back().eq(selection)) {
        return branch;
    }
    sels.push_back(selection);
    return updateBranch(branch, static_cast<int>(branch.size()) - 1, kNoTruncateMaxLen,
                        lastEvent.withSelectionsAfter(std::move(sels)));
}

// CM6 popSelection：顶事件 selectionsAfter 去掉末位（调用方保证非空）。
[[nodiscard]] std::vector<HistEvent> popSelection(std::vector<HistEvent> branch)
{
    HistEvent last = branch.back();
    const std::vector<EditorSelection>& after = last.selectionsAfter();
    last = last.withSelectionsAfter(std::vector<EditorSelection>(after.begin(), after.end() - 1));
    branch.back() = std::move(last);
    return branch;
}

// CM6 mapEvent：把事件经 mapping 映射（selectionsAfter 先映射，extra 拼在
// 后；changes 经 OT 映射；mapped 累积 before；startSelection 经 before 映射）。
[[nodiscard]] HistEvent mapEvent(const HistEvent& event, const ChangeDesc& mapping,
                                 const std::vector<EditorSelection>& extraSelections)
{
    std::vector<EditorSelection> mappedAfter;
    mappedAfter.reserve(event.selectionsAfter().size());
    for (const EditorSelection& selection : event.selectionsAfter()) {
        mappedAfter.push_back(selection.map(mapping));
    }
    std::vector<EditorSelection> selections = concatVec(std::move(mappedAfter), extraSelections);
    // 无变更事件不存映射（恒在分支底部）。
    if (!event.changes().has_value()) {
        return HistEvent::selection(std::move(selections));
    }
    ChangeSet mappedChanges = event.changes()->map(mapping);
    ChangeDesc before = mapping.mapDesc(*event.changes(), true);
    std::optional<ChangeDesc> fullMapping = event.mapped().has_value()
                                                ? event.mapped()->composeDesc(before)
                                                : std::optional<ChangeDesc>(before);
    // 带 changes 的事件恒有 startSelection（fromTransaction 保证），照 CM6
    // 原样映射；缺席时不映射（CM6 此处会崩，实践不可达，按缺席透传）。
    std::optional<EditorSelection> startSelection =
        event.startSelection().has_value()
            ? std::optional<EditorSelection>(event.startSelection()->map(before))
            : std::nullopt;
    return HistEvent(std::move(mappedChanges), mapEffects(event.effects(), mapping),
                     std::move(fullMapping), std::move(startSelection), std::move(selections));
}

// CM6 addMappingToBranch：把映射加到分支顶事件；事件被映射空（无变更且无
// 效应）则丢弃并把映射继续向下传播；全部丢弃后剩选区则以纯选区事件兜底。
[[nodiscard]] std::vector<HistEvent> addMappingToBranch(const std::vector<HistEvent>& branch,
                                                        const ChangeDesc& mapping)
{
    if (branch.empty()) {
        return branch;
    }
    int length = static_cast<int>(branch.size());
    ChangeDesc currentMapping = mapping;
    std::vector<EditorSelection> selections;
    while (length > 0) {
        HistEvent event =
            mapEvent(branch[static_cast<std::size_t>(length - 1)], currentMapping, selections);
        const bool survived =
            (event.changes().has_value() && !event.changes()->empty()) || !event.effects().empty();
        if (survived) {
            std::vector<HistEvent> result(branch.begin(), branch.begin() + length);
            result[static_cast<std::size_t>(length - 1)] = std::move(event);
            return result;
        }
        // 丢弃本事件，向下传播。CM6 取 event.mapped；纯选区事件无 mapped，
        // 但它只可能在分支底部（length 已到 0），不会实际用到空映射——
        // 防御起见遇到缺席即终止循环（语义与 CM6 可达路径一致）。
        if (!event.mapped().has_value()) {
            selections = event.selectionsAfter();
            break;
        }
        currentMapping = *event.mapped();
        --length;
        selections = event.selectionsAfter();
    }
    if (selections.empty()) {
        return {};
    }
    return {HistEvent::selection(std::move(selections))};
}

// history 字段的 update（CM6 historyField_.update 的函数形态）。
[[nodiscard]] HistoryState updateHistoryState(const HistoryState& state, const Transaction& tr)
{
    const HistoryConfig& config = tr.state().facet(historyConfigFacet());
    if (const std::optional<FromHistory> fromHist = tr.annotation(fromHistory())) {
        const std::optional<HistEvent> item = HistEvent::fromTransaction(tr, fromHist->selection);
        const Branch from = fromHist->side;
        std::vector<HistEvent> other = from == Branch::Done ? state.undone() : state.done();
        if (item.has_value()) {
            other = updateBranch(other, static_cast<int>(other.size()), minDepthOf(config), *item);
        } else {
            other = addSelectionToBranch(std::move(other), tr.startState().selection());
        }
        // 重建两臂；分组时间重置（CM6 新 HistoryState 不带 prevTime /
        // prevUserEvent）。
        return HistoryState(from == Branch::Done ? fromHist->rest : other,
                            from == Branch::Done ? other : fromHist->rest);
    }

    HistoryState result = state;
    const std::optional<IsolateHistoryValue> isolate = tr.annotation(isolateHistory());
    const bool isolateBefore =
        isolate == IsolateHistoryValue::Full || isolate == IsolateHistoryValue::Before;
    const bool isolateAfter =
        isolate == IsolateHistoryValue::Full || isolate == IsolateHistoryValue::After;
    if (isolateBefore) {
        result = result.isolate();
    }
    if (tr.annotation(Transaction::addToHistory()) == false) {
        return !tr.changes().empty() ? result.addMapping(tr.changes().desc()) : result;
    }
    const std::optional<HistEvent> event = HistEvent::fromTransaction(tr);
    const qint64 time = tr.annotation(Transaction::time()).value_or(0);
    const std::optional<QString> userEvent = tr.annotation<QString>(Transaction::userEventType());
    if (event.has_value()) {
        result = result.addChanges(*event, time, userEvent, config, tr);
    } else if (tr.selectionSet()) {
        result = result.addSelection(tr.startState().selection(), time, userEvent,
                                     newGroupDelayOf(config));
    }
    if (isolateAfter) {
        result = result.isolate();
    }
    return result;
}

// CM6 combineConfig 的 historyConfig 逐键合并：只统计显式提供的键；
// minDepth → max、newGroupDelay → min、joinToEvent → 逻辑或。
[[nodiscard]] HistoryConfig combineHistoryConfigs(const std::vector<HistoryConfig>& configs)
{
    std::optional<int> minDepth;
    std::optional<qint64> newGroupDelay;
    std::vector<HistoryConfig::JoinToEvent> joins;
    for (const HistoryConfig& config : configs) {
        if (config.minDepth.has_value()) {
            minDepth =
                minDepth.has_value() ? std::max(*minDepth, *config.minDepth) : *config.minDepth;
        }
        if (config.newGroupDelay.has_value()) {
            newGroupDelay = newGroupDelay.has_value()
                                ? std::min(*newGroupDelay, *config.newGroupDelay)
                                : *config.newGroupDelay;
        }
        if (config.joinToEvent) {
            joins.push_back(config.joinToEvent);
        }
    }
    HistoryConfig result;
    result.minDepth = minDepth.value_or(100);
    result.newGroupDelay = newGroupDelay.value_or(500);
    if (joins.empty()) {
        // CM6 combineConfig：没有任何配置提供该键 → 落缺省恒等
        // （(_t, isAdjacent) => isAdjacent）。
        result.joinToEvent = [](const Transaction&, bool adjacent) { return adjacent; };
    } else if (joins.size() == 1) {
        result.joinToEvent = std::move(joins.front());
    } else {
        auto functions =
            std::make_shared<const std::vector<HistoryConfig::JoinToEvent>>(std::move(joins));
        result.joinToEvent = [functions](const Transaction& tr, bool adjacent) {
            // CM6：(a, b) => (tr, adj) => a(tr, adj) || b(tr, adj)。
            return std::any_of(
                functions->begin(), functions->end(),
                [&tr, adjacent](const HistoryConfig::JoinToEvent& fn) { return fn(tr, adjacent); });
        };
    }
    return result;
}

// CM6 depth(side) 的函数形态。
[[nodiscard]] int branchDepth(const EditorState& state, Branch side)
{
    const HistoryState* historyState = state.tryField(historyField());
    if (historyState == nullptr) {
        return 0;
    }
    const std::vector<HistEvent>& branch =
        side == Branch::Done ? historyState->done() : historyState->undone();
    return static_cast<int>(branch.size())
           - (!branch.empty() && !branch.front().changes().has_value() ? 1 : 0);
}

// CM6 hasSelection(side) 的函数形态（读分支顶部事件——6.11.2 修复：
// 6.11.1 误读 branch[0]）。
[[nodiscard]] bool branchHasSelection(const EditorState& state, Branch side)
{
    const HistoryState* historyState = state.tryField(historyField());
    if (historyState == nullptr) {
        return false;
    }
    const std::vector<HistEvent>& branch =
        side == Branch::Done ? historyState->done() : historyState->undone();
    return !branch.empty() && !branch.back().selectionsAfter().empty();
}

// CM6 cmd(side, selection) 的无 view 形态。
[[nodiscard]] std::optional<Transaction> historyCommand(Branch side, bool selection,
                                                        const EditorState& state)
{
    if (!selection && state.readOnly()) {
        return std::nullopt;
    }
    const HistoryState* historyState = state.tryField(historyField());
    if (historyState == nullptr) {
        return std::nullopt;
    }
    return historyState->pop(side, state, selection);
}

} // namespace

// ---------------------------------------------------------------------------
// HistEvent
// ---------------------------------------------------------------------------

HistEvent::HistEvent(std::optional<ChangeSet> changes, std::vector<StateEffect> effects,
                     std::optional<ChangeDesc> mapped,
                     std::optional<EditorSelection> startSelection,
                     std::vector<EditorSelection> selectionsAfter)
    : m_changes(std::move(changes))
    , m_effects(std::move(effects))
    , m_mapped(std::move(mapped))
    , m_startSelection(std::move(startSelection))
    , m_selectionsAfter(std::move(selectionsAfter))
{
}

std::optional<HistEvent> HistEvent::fromTransaction(const Transaction& tr,
                                                    const EditorSelection& selection)
{
    std::vector<StateEffect> effects;
    for (const InvertedEffects& invert : tr.startState().facet(invertedEffects())) {
        std::vector<StateEffect> result = invert(tr);
        effects.insert(effects.end(), result.begin(), result.end());
    }
    if (effects.empty() && tr.changes().empty()) {
        return std::nullopt;
    }
    return HistEvent(tr.changes().invert(tr.startState().doc()), std::move(effects), std::nullopt,
                     selection, {});
}

std::optional<HistEvent> HistEvent::fromTransaction(const Transaction& tr)
{
    return fromTransaction(tr, tr.startState().selection());
}

HistEvent HistEvent::selection(std::vector<EditorSelection> selections)
{
    return HistEvent(std::nullopt, {}, std::nullopt, std::nullopt, std::move(selections));
}

HistEvent HistEvent::withSelectionsAfter(std::vector<EditorSelection> selectionsAfter) const
{
    return HistEvent(m_changes, m_effects, m_mapped, m_startSelection, std::move(selectionsAfter));
}

const std::optional<ChangeSet>& HistEvent::changes() const { return m_changes; }

const std::vector<StateEffect>& HistEvent::effects() const { return m_effects; }

const std::optional<ChangeDesc>& HistEvent::mapped() const { return m_mapped; }

const std::optional<EditorSelection>& HistEvent::startSelection() const { return m_startSelection; }

const std::vector<EditorSelection>& HistEvent::selectionsAfter() const { return m_selectionsAfter; }

// ---------------------------------------------------------------------------
// HistoryState
// ---------------------------------------------------------------------------

struct HistoryState::Impl
{
    std::vector<HistEvent> done;
    std::vector<HistEvent> undone;
    qint64 prevTime = 0;
    std::optional<QString> prevUserEvent;
};

HistoryState::HistoryState(std::shared_ptr<const Impl> impl)
    : m_impl(std::move(impl))
{
}

HistoryState::HistoryState(std::vector<HistEvent> done, std::vector<HistEvent> undone)
    : HistoryState(std::move(done), std::move(undone), 0, std::nullopt)
{
}

HistoryState::HistoryState(std::vector<HistEvent> done, std::vector<HistEvent> undone,
                           qint64 prevTime, std::optional<QString> prevUserEvent)
    : m_impl(std::make_shared<const Impl>(
          Impl {std::move(done), std::move(undone), prevTime, std::move(prevUserEvent)}))
{
}

HistoryState HistoryState::empty() { return HistoryState({}, {}); }

const std::vector<HistEvent>& HistoryState::done() const { return m_impl->done; }

const std::vector<HistEvent>& HistoryState::undone() const { return m_impl->undone; }

HistoryState HistoryState::isolate() const
{
    if (m_impl->prevTime != 0) {
        return HistoryState(m_impl->done, m_impl->undone);
    }
    return *this;
}

HistoryState HistoryState::addChanges(const HistEvent& event, qint64 time,
                                      std::optional<QString> userEvent, const HistoryConfig& config,
                                      const Transaction& tr) const
{
    std::vector<HistEvent> done = m_impl->done;
    bool join = false;
    if (!done.empty()) {
        const HistEvent& lastEvent = done.back();
        join = lastEvent.changes().has_value() && !lastEvent.changes()->empty()
               && event.changes().has_value()
               && (!userEvent.has_value() || isJoinableUserEvent(*userEvent))
               && ((lastEvent.selectionsAfter().empty()
                    && time - m_impl->prevTime < newGroupDelayOf(config)
                    && joinToEventHolds(config, tr,
                                        isAdjacent(*lastEvent.changes(), *event.changes())))
                   || userEvent == QStringLiteral("input.type.compose"));
    }
    if (join) {
        const HistEvent& lastEvent = done.back();
        done = updateBranch(done, static_cast<int>(done.size()) - 1, minDepthOf(config),
                            HistEvent(event.changes()->compose(*lastEvent.changes()),
                                      concatVec(mapEffects(event.effects(), *lastEvent.changes()),
                                                lastEvent.effects()),
                                      lastEvent.mapped(), lastEvent.startSelection(), {}));
    } else {
        done = updateBranch(done, static_cast<int>(done.size()), minDepthOf(config), event);
    }
    // 新事件清空 undone 臂并更新分组时间（CM6 new HistoryState(done, none, …)）。
    return HistoryState(std::move(done), {}, time, std::move(userEvent));
}

HistoryState HistoryState::addSelection(const EditorSelection& selection, qint64 time,
                                        std::optional<QString> userEvent,
                                        qint64 newGroupDelay) const
{
    const std::vector<EditorSelection> last = m_impl->done.empty()
                                                  ? std::vector<EditorSelection> {}
                                                  : m_impl->done.back().selectionsAfter();
    if (!last.empty() && time - m_impl->prevTime < newGroupDelay
        && userEvent == m_impl->prevUserEvent && userEvent.has_value()
        && isSelectUserEvent(*userEvent) && eqSelectionShape(last.back(), selection)) {
        return *this; // CM6 return this：可合并时保持原值（槽不标 Changed）。
    }
    return HistoryState(addSelectionToBranch(m_impl->done, selection), m_impl->undone, time,
                        std::move(userEvent));
}

HistoryState HistoryState::addMapping(const ChangeDesc& mapping) const
{
    return HistoryState(addMappingToBranch(m_impl->done, mapping),
                        addMappingToBranch(m_impl->undone, mapping), m_impl->prevTime,
                        m_impl->prevUserEvent);
}

std::optional<Transaction> HistoryState::pop(Branch side, const EditorState& state,
                                             bool onlySelection) const
{
    const std::vector<HistEvent>& branch = side == Branch::Done ? m_impl->done : m_impl->undone;
    if (branch.empty()) {
        return std::nullopt;
    }
    const HistEvent& event = branch.back();
    // 回退后的选区：selectionsAfter 首位，或 startSelection 经本事件逆映射
    // （assoc = 1），或当前选区。
    const EditorSelection selection =
        !event.selectionsAfter().empty()
            ? event.selectionsAfter().front()
            : (event.startSelection().has_value()
                   ? event.startSelection()->map(event.changes()->invertedDesc(), 1)
                   : state.selection());
    if (onlySelection && !event.selectionsAfter().empty()) {
        TransactionSpec spec;
        spec.selection = event.selectionsAfter().back();
        spec.annotations = {fromHistory().of(FromHistory {side, popSelection(branch), selection})};
        spec.userEvent =
            side == Branch::Done ? QStringLiteral("select.undo") : QStringLiteral("select.redo");
        spec.scrollIntoView = true;
        return state.update(std::move(spec));
    }
    if (!event.changes().has_value()) {
        return std::nullopt;
    }
    std::vector<HistEvent> rest = branch.size() == 1
                                      ? std::vector<HistEvent> {}
                                      : std::vector<HistEvent>(branch.begin(), branch.end() - 1);
    if (event.mapped().has_value()) {
        rest = addMappingToBranch(rest, *event.mapped());
    }
    TransactionSpec spec;
    spec.changes = ChangeSpec {*event.changes()};
    if (event.startSelection().has_value()) {
        spec.selection = *event.startSelection();
    }
    spec.effects = event.effects();
    spec.annotations = {fromHistory().of(FromHistory {side, std::move(rest), selection})};
    spec.filter = false; // changeFilter / transactionFilter 不拦截撤销事务（extender 仍运行）。
    spec.userEvent = side == Branch::Done ? QStringLiteral("undo") : QStringLiteral("redo");
    spec.scrollIntoView = true;
    return state.update(std::move(spec));
}

// ---------------------------------------------------------------------------
// 扩展装配
// ---------------------------------------------------------------------------

const AnnotationType<IsolateHistoryValue>& isolateHistory()
{
    static const AnnotationType<IsolateHistoryValue> type =
        AnnotationType<IsolateHistoryValue>::define();
    return type;
}

const AnnotationType<FromHistory>& fromHistory()
{
    static const AnnotationType<FromHistory> type = AnnotationType<FromHistory>::define();
    return type;
}

const Facet<HistoryConfig, HistoryConfig>& historyConfigFacet()
{
    static const Facet<HistoryConfig, HistoryConfig> facet =
        Facet<HistoryConfig, HistoryConfig>::define({
            .combine = combineHistoryConfigs,
            // CM6 combine 产新对象、无 compare（缺省 ===）：恒不等 → 恒变。
            .compare = [](const HistoryConfig&, const HistoryConfig&) { return false; },
            // CM6 compareInput 缺省 ===（每次 of() 都是新对象）：恒变。
            .compareInput = [](const HistoryConfig&, const HistoryConfig&) { return false; },
        });
    return facet;
}

const Facet<InvertedEffects>& invertedEffects()
{
    static const Facet<InvertedEffects> facet = Facet<InvertedEffects>::define({
        // CM6 缺省 compare / compareInput = ===（函数对象身份）：恒变。
        .compare = [](const std::vector<InvertedEffects>&,
                      const std::vector<InvertedEffects>&) { return false; },
        .compareInput = [](const InvertedEffects&, const InvertedEffects&) { return false; },
    });
    return facet;
}

const StateField<HistoryState>& historyField()
{
    static const StateField<HistoryState> field = StateField<HistoryState>::define({
        .create = [](const EditorState&) { return HistoryState::empty(); },
        .update = updateHistoryState,
    });
    return field;
}

Extension history(HistoryConfig config)
{
    return Extension(std::vector<Extension> {Extension(historyField()),
                                             historyConfigFacet().of(std::move(config))});
}

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

std::optional<Transaction> undo(const EditorState& state)
{
    return historyCommand(Branch::Done, false, state);
}

std::optional<Transaction> redo(const EditorState& state)
{
    return historyCommand(Branch::Undone, false, state);
}

std::optional<Transaction> undoSelection(const EditorState& state)
{
    return historyCommand(Branch::Done, true, state);
}

std::optional<Transaction> redoSelection(const EditorState& state)
{
    return historyCommand(Branch::Undone, true, state);
}

int undoDepth(const EditorState& state) { return branchDepth(state, Branch::Done); }

int redoDepth(const EditorState& state) { return branchDepth(state, Branch::Undone); }

bool canUndoSelection(const EditorState& state) { return branchHasSelection(state, Branch::Done); }

// CM6 6.11.2 的 hasSelection(1)（6.11.1 误写 hasSelection(0) 读 Done 侧；
// 6.11.2 changelog 已修复）。本实现与 6.11.2 一致，canUndoSelection 同时
// 采用 6.11.2 的「读分支顶部事件」修复（见 branchHasSelection）。
bool canRedoSelection(const EditorState& state)
{
    return branchHasSelection(state, Branch::Undone);
}

} // namespace quickmirror
