// M1 内核：Transaction 实现与多 spec 合并（resolveTransactionInner /
// mergeTransaction / resolveTransaction）及事务管线（filterTransaction /
// extendTransaction）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 Transaction / mergeTransaction
// / resolveTransactionInner / resolveTransaction / filterTransaction /
// extendTransaction（MIT，作者 Marijn Haverbeke）。
// 出处与许可见 src/core/NOTICE。
#include <quickmirror/core/transaction.h>

#include <quickmirror/core/state.h>

#include <algorithm>
#include <utility>
#include <variant>

namespace quickmirror {

// ---------------------------------------------------------------------------
// Transaction
// ---------------------------------------------------------------------------

Transaction::Transaction(const EditorState& startState, ChangeSet changes,
                         std::optional<EditorSelection> selection, std::vector<StateEffect> effects,
                         std::vector<Annotation> annotations, bool scrollIntoView)
    : m_startState(std::make_shared<EditorState>(startState))
    , m_changes(std::move(changes))
    , m_selection(std::move(selection))
    , m_effects(std::move(effects))
    , m_annotations(std::move(annotations))
    , m_scrollIntoView(scrollIntoView)
{
    // 显式设置的选区必须落在新文档内。
    if (m_selection) {
        checkSelection(*m_selection, m_changes.newLength());
    }
    // 缺 time 注解则自动补（epoch 毫秒）。
    const bool hasTime =
        std::any_of(m_annotations.begin(), m_annotations.end(),
                    [](const Annotation& ann) { return ann.is(Transaction::time()); });
    if (!hasTime) {
        m_annotations.push_back(time().of(QDateTime::currentMSecsSinceEpoch()));
    }
}

Transaction::~Transaction() = default;

Transaction Transaction::create(const EditorState& startState, ChangeSet changes,
                                std::optional<EditorSelection> selection,
                                std::vector<StateEffect> effects,
                                std::vector<Annotation> annotations, bool scrollIntoView)
{
    return Transaction(startState, std::move(changes), std::move(selection), std::move(effects),
                       std::move(annotations), scrollIntoView);
}

const AnnotationType<qint64>& Transaction::time()
{
    static const AnnotationType<qint64> type = AnnotationType<qint64>::define();
    return type;
}

const AnnotationType<QString>& Transaction::userEventType()
{
    static const AnnotationType<QString> type = AnnotationType<QString>::define();
    return type;
}

const AnnotationType<bool>& Transaction::addToHistory()
{
    static const AnnotationType<bool> type = AnnotationType<bool>::define();
    return type;
}

const AnnotationType<bool>& Transaction::remote()
{
    static const AnnotationType<bool> type = AnnotationType<bool>::define();
    return type;
}

TransactionSpec TransactionSpec::of(const Transaction& tr)
{
    TransactionSpec spec;
    // changes 为 ChangeSet 时 resolveTransactionInner 原样采用（不再校验）。
    spec.changes = ChangeSpec {tr.changes()};
    spec.selection = tr.selection();
    spec.effects = tr.effects();
    spec.annotations = tr.annotations();
    spec.scrollIntoView = tr.scrollIntoView();
    return spec;
}

const Text& Transaction::newDoc() const
{
    if (!m_docCache) {
        m_docCache = m_changes.apply(m_startState->doc());
    }
    return *m_docCache;
}

EditorSelection Transaction::newSelection() const
{
    return m_selection ? *m_selection : m_startState->selection().map(m_changes);
}

const EditorState& Transaction::state() const
{
    if (!m_state) {
        m_startState->applyTransaction(*this);
    }
    return *m_state;
}

bool Transaction::reconfigured() const
{
    // 按 Configuration 身份比较（CM6：startState.config != state.config）。
    return m_startState->configuration() != state().configuration();
}

bool Transaction::isUserEvent(QStringView event) const
{
    const auto value = annotation<QString>(userEventType());
    if (!value) {
        return false;
    }
    const QStringView actual(*value);
    if (actual == event) {
        return true;
    }
    // 更具体的事件：前缀相等且紧随一个 '.'。
    return actual.size() > event.size() && actual.left(event.size()) == event
           && actual.at(event.size()) == u'.';
}

// ---------------------------------------------------------------------------
// 多 spec 合并（CM6 mergeTransaction / resolveTransactionInner / resolveTransaction）
// ---------------------------------------------------------------------------

namespace {

// 变更范围校验（CM6 ChangeSet.of 的规则前移到事务层；越界是调用方逻辑错误，
// 不静默夹取——夹取约定只留给读类操作与低层算法入口）：
// from < 0 || from > to || to > docLength → std::invalid_argument。
// spec.changes 已是 ChangeSet 的不重复校验（CM6 同样原样放行）；嵌套数组递归。
void validateChangeSpec(const ChangeSpec& spec, int docLength)
{
    if (auto* single = std::get_if<SingleChangeSpec>(&spec.value)) {
        const int to = single->to.value_or(single->from);
        if (single->from > to || single->from < 0 || to > docLength) {
            throw std::invalid_argument(
                QStringLiteral("Invalid change range %1 to %2 (in doc of length %3)")
                    .arg(single->from)
                    .arg(to)
                    .arg(docLength)
                    .toStdString());
        }
        return;
    }
    if (auto* nested = std::get_if<std::vector<ChangeSpec>>(&spec.value)) {
        for (const ChangeSpec& sub : *nested) {
            validateChangeSpec(sub, docLength);
        }
        return;
    }
    // ChangeSet 分支：长度不符由 apply 时校验，此处照 CM6 原样放行。
}

} // namespace

namespace detail {

ResolvedTransaction resolveTransactionInner(const EditorState& state, const TransactionSpec& spec,
                                            int docSize)
{
    // CM6 在这里把字符串插入按 state.facet(lineSeparator) 拆行
    // （ChangeSet.of(spec.changes || [], docSize, lineSeparator)）；本 C++ 的
    // SingleChangeSpec::insert 已是 Text，行分隔符由调用方在构造 spec 时经
    // EditorState::toText() 决定，故 ChangeSet::of 无需行分隔符（等价简化，
    // 见 docs/design/extension-mechanism.md §5A）。
    (void)state;
    ResolvedTransaction out;
    if (spec.changes) {
        if (auto* changeSet = std::get_if<ChangeSet>(&spec.changes->value)) {
            out.changes = *changeSet;
        } else {
            validateChangeSpec(*spec.changes, docSize);
            out.changes = ChangeSet::of(*spec.changes, docSize);
        }
    } else {
        out.changes = ChangeSet::empty(docSize);
    }
    out.selection = spec.selection;
    out.effects = spec.effects;
    out.annotations = spec.annotations;
    if (spec.userEvent) {
        out.annotations.push_back(Transaction::userEventType().of(*spec.userEvent));
    }
    out.scrollIntoView = spec.scrollIntoView;
    return out;
}

ResolvedTransaction mergeTransaction(const ResolvedTransaction& a, ResolvedTransaction b,
                                     bool sequential)
{
    ChangeSet mapForA;
    ChangeSet mapForB;
    ChangeSet changes;
    if (sequential) {
        mapForA = b.changes;
        mapForB = ChangeSet::empty(b.changes.length());
        changes = a.changes.compose(b.changes);
    } else {
        mapForA = b.changes.map(a.changes);
        mapForB = a.changes.mapDesc(b.changes, true);
        changes = a.changes.compose(mapForA);
    }
    ResolvedTransaction out;
    out.changes = std::move(changes);
    if (b.selection) {
        out.selection = b.selection->map(mapForB);
    } else if (a.selection) {
        out.selection = a.selection->map(mapForA);
    }
    out.effects = mapEffects(a.effects, mapForA);
    auto mappedB = mapEffects(b.effects, mapForB);
    out.effects.insert(out.effects.end(), mappedB.begin(), mappedB.end());
    if (!a.annotations.empty()) {
        out.annotations = a.annotations;
        out.annotations.insert(out.annotations.end(), b.annotations.begin(), b.annotations.end());
    } else {
        out.annotations = std::move(b.annotations);
    }
    out.scrollIntoView = a.scrollIntoView || b.scrollIntoView;
    return out;
}

// CM6 filterTransaction（2430–2468）逐行移植：先跑 changeFilter（文档序；
// Cancel 立即终止并取消全部变更，Mask 与已有掩码 joinRanges，首个 Mask 替换
// 初始的「不限制」），再逆序跑 transactionFilter（最高优先级最后跑、有最终
// 决定权；返回事务原样采用，返回 spec 数组则以 filter = false 重新 resolve，
// 其中嵌套 resolve 还会再跑一遍 extender——照 CM6 原样保留）。
Transaction filterTransaction(const Transaction& trIn)
{
    const EditorState& state = trIn.startState();
    Transaction tr = trIn;

    // Change filters（CM6：result = true → 数组 → false 的三态）。
    bool cancelled = false; // result === false
    bool hasMask = false;   // result 为数组
    ChangeRanges mask;
    for (const ChangeFilter& filter : state.facet(EditorState::changeFilter())) {
        const ChangeFilterResult value = filter(tr);
        if (value.kind == ChangeFilterResult::Kind::Cancel) {
            cancelled = true;
            hasMask = false;
            break;
        }
        if (value.kind == ChangeFilterResult::Kind::Mask) {
            mask = hasMask ? joinRanges(mask, value.ranges) : value.ranges;
            hasMask = true;
        }
        // Allow（true / undefined）不限制。
    }
    if (cancelled || hasMask) {
        ChangeSet changes;
        ChangeDesc back;
        if (cancelled) {
            back = tr.changes().invertedDesc();
            changes = ChangeSet::empty(state.doc().length());
        } else {
            const FilteredChanges filtered = tr.changes().filter(mask);
            changes = filtered.changes;
            back = filtered.filtered.mapDesc(changes).invertedDesc();
        }
        std::optional<EditorSelection> mappedSelection;
        if (tr.selection().has_value()) {
            mappedSelection = tr.selection()->map(back);
        }
        tr = Transaction::create(state, std::move(changes), std::move(mappedSelection),
                                 mapEffects(tr.effects(), back), tr.annotations(),
                                 tr.scrollIntoView());
    }

    // Transaction filters（逆序遍历）。
    const std::vector<TransactionFilter>& filters = state.facet(EditorState::transactionFilter());
    for (auto it = filters.rbegin(); it != filters.rend(); ++it) {
        TransactionFilterResult filtered = (*it)(tr);
        if (auto* transaction = std::get_if<Transaction>(&filtered.value)) {
            // CM6 的 filtered instanceof Transaction 与「单元素 [Transaction]
            // 数组」两个分支在 C++ 里同为 variant 的 Transaction 分支。
            tr = std::move(*transaction);
        } else {
            auto specs = std::get<std::vector<TransactionSpec>>(std::move(filtered.value));
            tr = resolveTransaction(state, std::move(specs), false);
        }
    }
    return tr;
}

namespace {

// CM6 Object.keys(extension).length 判空的 C++ 等价：片段所有字段皆空时
// 不做（语义上无效果的）合并。
bool isEmptyExtenderSpec(const TransactionSpec& spec)
{
    return !spec.changes.has_value() && !spec.selection.has_value() && spec.effects.empty()
           && spec.annotations.empty() && !spec.userEvent.has_value() && !spec.scrollIntoView;
}

} // namespace

// CM6 extendTransaction（2469–2477）逐行移植：extender 逆序遍历，返回的非空
// 片段与当前事务按 sequential 合并；最终 Transaction.create 只采纳
// effects / annotations / scrollIntoView——extender 给的 changes 被忽略。
Transaction extendTransaction(const Transaction& tr)
{
    const EditorState& state = tr.startState();
    const std::vector<TransactionExtender>& extenders =
        state.facet(EditorState::transactionExtender());
    ResolvedTransaction spec;
    spec.changes = tr.changes();
    spec.selection = tr.selection();
    spec.effects = tr.effects();
    spec.annotations = tr.annotations();
    spec.scrollIntoView = tr.scrollIntoView();
    bool changed = false; // CM6 的 spec == tr 判定
    for (auto it = extenders.rbegin(); it != extenders.rend(); ++it) {
        const std::optional<TransactionSpec> extension = (*it)(tr);
        if (extension.has_value() && !isEmptyExtenderSpec(*extension)) {
            spec = mergeTransaction(
                spec, resolveTransactionInner(state, *extension, tr.changes().newLength()), true);
            changed = true;
        }
    }
    if (!changed) {
        return tr;
    }
    return Transaction::create(state, tr.changes(), tr.selection(), std::move(spec.effects),
                               std::move(spec.annotations), spec.scrollIntoView);
}

Transaction resolveTransaction(const EditorState& state, std::vector<TransactionSpec> specs,
                               bool filter)
{
    ResolvedTransaction merged =
        specs.empty() ? resolveTransactionInner(state, TransactionSpec {}, state.doc().length())
                      : resolveTransactionInner(state, specs.front(), state.doc().length());
    if (!specs.empty() && !specs.front().filter) {
        filter = false;
    }
    for (std::size_t i = 1; i < specs.size(); ++i) {
        if (!specs[i].filter) {
            filter = false;
        }
        const bool sequential = specs[i].sequential;
        const int docSize = sequential ? merged.changes.newLength() : state.doc().length();
        merged =
            mergeTransaction(merged, resolveTransactionInner(state, specs[i], docSize), sequential);
    }
    Transaction tr = Transaction::create(state, std::move(merged.changes),
                                         std::move(merged.selection), std::move(merged.effects),
                                         std::move(merged.annotations), merged.scrollIntoView);
    // CM6：extendTransaction(filter ? filterTransaction(tr) : tr)——extender
    // 即使 filter == false 也运行。
    return extendTransaction(filter ? filterTransaction(tr) : tr);
}

} // namespace detail

} // namespace quickmirror
