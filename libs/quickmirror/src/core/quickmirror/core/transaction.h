// M1 内核：TransactionSpec / Transaction（事务）与多 spec 合并、事务管线
// （changeFilter / transactionFilter / transactionExtender）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 Transaction / mergeTransaction
// / resolveTransactionInner / resolveTransaction / filterTransaction /
// extendTransaction / joinRanges（MIT，作者 Marijn Haverbeke）。
// 出处与许可见 src/core/NOTICE。
//
// 事务不可变：update 产出后只读；newDoc / state 为惰性求值（首次访问时计算
// 并缓存）。构造时若显式设置 selection 则按新文档长度校验（越界抛
// std::invalid_argument），且自动补 time 注解（epoch 毫秒）。
//
// 事务管线（T5a）：任一 spec 的 filter == false 时跳过 changeFilter /
// transactionFilter；transactionExtender 恒运行（见 transaction.cpp 的
// filterTransaction / extendTransaction）。
#pragma once

#include <quickmirror/core/annotation.h>
#include <quickmirror/core/changeset.h>
#include <quickmirror/core/selection.h>

#include <QDateTime>
#include <QString>
#include <QStringView>

#include <optional>
#include <vector>

namespace quickmirror {

class EditorState;
class Transaction;

// 单个事务规格（CM6 TransactionSpec；changes / selection / effects / 注解 /
// userEvent / scrollIntoView / sequential）。坐标口径见各字段注释。
//
// 全部字段带默认成员初始化器：调用方多以指定初始化器只给出少数字段
// （`TransactionSpec{.changes = …}`），缺省值在类型处显式声明；gcc 的
// -Wmissing-field-initializers 对指定初始化器省略的字段也告警（clang 不报），
// 无 NSDMI 的字段会让 gcc 严格警告门禁下整条调用面编译失败。
struct TransactionSpec
{
    // 变更（可嵌套数组 / 内嵌 ChangeSet；nullopt = 无变更）。
    std::optional<ChangeSpec> changes = std::nullopt;
    // 本事务显式设置的选区；坐标基于「本 spec 自身变更之后」的文档。
    std::optional<EditorSelection> selection = std::nullopt;
    // 与事务变更并行的状态效应。
    std::vector<StateEffect> effects = {};
    // 事务元数据注解（time 缺省自动补）。
    std::vector<Annotation> annotations = {};
    // 用户事件标记（点分格式，如 "input.type"）；等价追加一条 userEvent 注解。
    std::optional<QString> userEvent = std::nullopt;
    // 事务派发后是否应把选区滚动到可视区。
    bool scrollIntoView = false;
    // true 时本 spec 的 changes 基于前序 spec 产出的文档（否则全部基于原始
    // 文档，按 OT 合并）。
    bool sequential = false;
    // false 时本事务不做 changeFilter / transactionFilter（transactionExtender
    // 仍运行）。任一 spec 置 false 即对整个事务生效（CM6 spec.filter）。
    bool filter = true;

    // 由既有事务取 spec 形态（changes / selection / effects / annotations /
    // scrollIntoView；transactionFilter 返回「事务 + 追加 spec」数组时的
    // 事务侧转换，对应 CM6 直接把 Transaction 对象放进数组）。
    [[nodiscard]] static TransactionSpec of(const Transaction& tr);
};

// 事务：对状态的一次原子更新。由 EditorState::update 创建；newDoc / state
// 惰性求值（state 一旦求出即回填，保证 update 内经 tr.state 读到新状态）。
class Transaction
{
public:
    ~Transaction();

    // 起始状态（与传入的 state 句柄共享同一实现体）。
    [[nodiscard]] const EditorState& startState() const { return *m_startState; }
    [[nodiscard]] const ChangeSet& changes() const { return m_changes; }
    // 本事务显式设置的选区；未显式设置为 nullopt。
    [[nodiscard]] const std::optional<EditorSelection>& selection() const { return m_selection; }
    // 是否显式设置了选区。
    [[nodiscard]] bool selectionSet() const { return m_selection.has_value(); }
    [[nodiscard]] const std::vector<StateEffect>& effects() const { return m_effects; }
    [[nodiscard]] const std::vector<Annotation>& annotations() const { return m_annotations; }
    [[nodiscard]] bool scrollIntoView() const { return m_scrollIntoView; }

    // 事务产生的新文档（惰性：changes().apply(startState().doc())）。
    [[nodiscard]] const Text& newDoc() const;
    // 事务产生的新选区：显式 selection 或 start selection 经 changes 映射。
    [[nodiscard]] EditorSelection newSelection() const;
    // 事务产生的新状态（惰性 applyTransaction；缓存并回填到本事务）。
    [[nodiscard]] const EditorState& state() const;

    // 取指定类型的注解值；不存在为 nullopt。
    template <class T>
    [[nodiscard]] std::optional<T> annotation(const AnnotationType<T>& type) const
    {
        for (const auto& ann : m_annotations) {
            if (ann.is(type)) {
                return ann.value<T>();
            }
        }
        return std::nullopt;
    }

    // 事务是否改变了文档。
    [[nodiscard]] bool docChanged() const { return !m_changes.empty(); }
    // 事务是否重配了状态（compartment / 顶层重配效应），按 Configuration 身份。
    [[nodiscard]] bool reconfigured() const;
    // 是否存在与 event 相等或更具体的 userEvent 注解（"input.type" 匹配
    // "input" 与 "input.type"，不匹配 "input.type.compose"）。
    [[nodiscard]] bool isUserEvent(QStringView event) const;

    // ---- 静态注解类型（CM6 Transaction.time / userEvent / addToHistory / remote）----
    // 事务时间戳（epoch 毫秒）；每事务自动补一条。
    [[nodiscard]] static const AnnotationType<qint64>& time();
    // 用户事件注解类型。
    [[nodiscard]] static const AnnotationType<QString>& userEventType();
    // 该事务是否应进入撤销历史（history 属 T5b，注解类型先行就位）。
    [[nodiscard]] static const AnnotationType<bool>& addToHistory();
    // 事务是否来自远端协作者（CM6 Transaction.remote，协作编辑用）。
    [[nodiscard]] static const AnnotationType<bool>& remote();

    // 内部：由 resolveTransaction 构造（执行选区校验与 time 注解补全）。
    [[nodiscard]] static Transaction create(const EditorState& startState, ChangeSet changes,
                                            std::optional<EditorSelection> selection,
                                            std::vector<StateEffect> effects,
                                            std::vector<Annotation> annotations,
                                            bool scrollIntoView);

private:
    friend class EditorState;

    Transaction(const EditorState& startState, ChangeSet changes,
                std::optional<EditorSelection> selection, std::vector<StateEffect> effects,
                std::vector<Annotation> annotations, bool scrollIntoView);

    // EditorState 在本头只前置声明，实现体经 shared_ptr 持有（析构在
    // transaction.cpp 定义处实例化）。
    std::shared_ptr<const EditorState> m_startState;
    ChangeSet m_changes;
    std::optional<EditorSelection> m_selection;
    std::vector<StateEffect> m_effects;
    std::vector<Annotation> m_annotations;
    bool m_scrollIntoView = false;
    mutable std::optional<Text> m_docCache;       // newDoc 惰性缓存
    mutable std::shared_ptr<EditorState> m_state; // state 惰性缓存（applyTransaction 回填）
};

namespace detail {

// 内部（CM6 resolveTransactionInner）：单个 spec 归一为合并前的中间形态。
struct ResolvedTransaction
{
    ChangeSet changes;
    std::optional<EditorSelection> selection;
    std::vector<StateEffect> effects;
    std::vector<Annotation> annotations;
    bool scrollIntoView = false;
};

[[nodiscard]] ResolvedTransaction resolveTransactionInner(const EditorState& state,
                                                          const TransactionSpec& spec, int docSize);
// 内部（CM6 mergeTransaction）：a ⊕ b。sequential 时 b 基于 a 的结果文档，
// 否则两者同基于原始文档、按 OT 合并。
[[nodiscard]] ResolvedTransaction mergeTransaction(const ResolvedTransaction& a,
                                                   ResolvedTransaction b, bool sequential);
// 内部（CM6 filterTransaction）：跑 changeFilter（文档序；Cancel 立即取消全部
// 变更；Mask 逐个 joinRanges 合并）与 transactionFilter（逆序，最高优先级
// 最后跑、有最终决定权）。
[[nodiscard]] Transaction filterTransaction(const Transaction& tr);
// 内部（CM6 extendTransaction）：transactionExtender 逆序跑，片段按 sequential
// 合并，但只采纳 effects / annotations / scrollIntoView（extender 给的
// changes 被忽略）。
[[nodiscard]] Transaction extendTransaction(const Transaction& tr);
// 内部（CM6 resolveTransaction）：多 spec 合并并构造事务；filter = true 时
// 依次过 changeFilter / transactionFilter，最后恒过 transactionExtender。
[[nodiscard]] Transaction resolveTransaction(const EditorState& state,
                                             std::vector<TransactionSpec> specs,
                                             bool filter = true);

} // namespace detail

} // namespace quickmirror
