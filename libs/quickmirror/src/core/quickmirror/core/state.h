// M1 内核：EditorState（不可变状态 + 扩展槽存储）与 Configuration。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 EditorState（构造 / field /
// update / applyTransaction / facet / create）与 Configuration / resolve
// （MIT，作者 Marijn Haverbeke）。出处与许可见 src/core/NOTICE。
//
// 存储模型（照 CM6）：values / staticValues 为按槽地址索引的装箱值数组
// （地址偶数 = 动态槽，奇数 = 静态值；值以 shared_ptr<void> 持有不可变对象，
// 「未变」= 保留旧指针）；address 按 Facet/FacetProvider/StateField 的 id
// 下标寻址，缺席为 -1。
//
// 不可变口径：EditorState 构造函数急切求值全部动态槽（ensureAddr 循环），
// 构造完成后 status/values 不再变化，此后 ensureAddr 恒为 no-op——因此全部
// 访问器可为 const；句柄拷贝共享同一实现体（拷贝 = 共享身份）。构造期与
// Transaction 的惰性求值不具备并发安全（与 CM6 一致）；构造完成的 state
// 可跨线程并发读。
#pragma once

#include <quickmirror/core/extension.h>
#include <quickmirror/core/transaction.h>

#include <QString>

#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <typeindex>
#include <variant>
#include <vector>

namespace quickmirror {

class EditorState;

// ---------------------------------------------------------------------------
// 事务管线类型（CM6 changeFilter / transactionFilter / transactionExtender
// 的回调形态，T5a）
// ---------------------------------------------------------------------------

// changeFilter 单次裁决（CM6 返回 false / true|undefined / [from,to,…] 数组
// 的三态）。
struct ChangeFilterResult
{
    enum class Kind : std::uint8_t
    {
        Cancel, // false：取消全部变更
        Allow,  // true / undefined：不限制
        Mask,   // 数组：禁止变更的掩码区间，与已有掩码 joinRanges 合并
    };

    Kind kind = Kind::Allow;
    ChangeRanges ranges; // 仅 Mask 有意义

    [[nodiscard]] static ChangeFilterResult cancel()
    {
        return ChangeFilterResult {Kind::Cancel, {}};
    }
    [[nodiscard]] static ChangeFilterResult allow() { return ChangeFilterResult {Kind::Allow, {}}; }
    [[nodiscard]] static ChangeFilterResult mask(ChangeRanges ranges)
    {
        return ChangeFilterResult {Kind::Mask, std::move(ranges)};
    }
};

// CM6 的 changeFilter 值：(tr) => bool | 数组。
using ChangeFilter = std::function<ChangeFilterResult(const Transaction&)>;

// transactionFilter 的返回（CM6 可返回 Transaction / [Transaction] / spec 数组
// / 空值）：Transaction 分支原样采用（含 CM6 的单元素 [Transaction] 数组）；
// spec 数组以 filter = false 重新 resolve。缺省 = 空 spec 数组（对应 CM6
// transactionFilter 什么都不返回 → 空事务）。
struct TransactionFilterResult
{
    std::variant<Transaction, std::vector<TransactionSpec>> value = std::vector<TransactionSpec> {};
};
using TransactionFilter = std::function<TransactionFilterResult(const Transaction&)>;

// transactionExtender：返回的片段只采纳 effects / annotations / scrollIntoView
// （changes 被忽略）；nullopt = 无扩展。
using TransactionExtender = std::function<std::optional<TransactionSpec>(const Transaction&)>;

// 单个动态槽的三段操作（内部，对应 CM6 槽对象的 create/update/reconfigure；
// 返回值为 Changed 位）。参数为共享同一实现体的状态句柄：update / reconfigure
// 的第一参为正在构造的新状态，reconfigure 的第二参为旧状态。
struct SlotOps
{
    std::function<int(EditorState&)> create;
    std::function<int(EditorState&, const Transaction&)> update;
    std::function<int(EditorState&, const EditorState&)> reconfigure;
};

// 一次 resolve 的产物（内部，对应 CM6 Configuration）。
class Configuration
{
public:
    // base：顶层扩展；compartments：compartment id → 重配内容；oldState 为
    // 旧状态（create 时传 nullptr），用于同数组 / 值相等的增量复用。
    [[nodiscard]] static std::shared_ptr<const Configuration>
    resolve(const Extension& base, const std::map<int, Extension>& compartments,
            const EditorState* oldState);

    Extension base;
    std::map<int, Extension> compartments;
    std::vector<SlotOps> dynamicSlots;
    // 按 id 下标的槽地址（偶数 = 动态槽序号 << 1，奇数 = 静态值序号 << 1 | 1；
    // -1 = 缺席）。
    std::vector<int> address;
    // 与 address 按 id 平行的装箱值类型（运行时防线；未用位为 typeid(void)）。
    std::vector<std::type_index> addressTypes;
    std::vector<std::shared_ptr<void>> staticValues;
    // 按 facet id 分组的 provider（flatten 顺序）。
    std::map<int, std::vector<std::shared_ptr<const FacetProviderImpl>>> facets;
    // 全 0（Unresolved），状态构造时据此复制 status。
    std::vector<int> statusTemplate;

    [[nodiscard]] int addressOf(int id) const
    {
        return id >= 0 && id < static_cast<int>(address.size())
                   ? address[static_cast<std::size_t>(id)]
                   : -1;
    }

    // 静态 facet 取值；缺席返回 facet 缺省值箱（CM6 Configuration.staticFacet）。
    [[nodiscard]] std::shared_ptr<void> staticFacetValue(const FacetBase& facet) const
    {
        const int addr = addressOf(facet.id());
        if (addr < 0) {
            return facet.defaultValueBoxed();
        }
        return staticValues[static_cast<std::size_t>(addr >> 1)];
    }

private:
    Configuration() = default;
};

// EditorState 配置。
struct EditorStateConfig
{
    // monostate = 空文档；QString 按配置的 lineSeparator facet 拆行，未配置
    // 则按缺省分隔符（\r\n?|\n）规范化拆行。
    std::variant<std::monostate, Text, QString> doc;
    // 缺省 EditorSelection::single(0)（NSDMI：gcc 的 -Wmissing-field-initializers
    // 对指定初始化器省略的字段也告警，见 TransactionSpec 的同类说明）。
    std::optional<EditorSelection> selection = std::nullopt;
    Extension extensions;
};

// 不可变状态：扩展字段 / facet 值的载体。拷贝 = 共享同一实现体；发布后只读，
// 全部访问器 const。
class EditorState
{
public:
    [[nodiscard]] static EditorState create(EditorStateConfig config = {});

    // 多 spec 事务：非 sequential 的 spec 的 changes 同基于当前文档按 OT
    // 合并，各 spec 的 selection / effects 基于自身变更后的文档；后 spec 的
    // selection 优先。
    [[nodiscard]] Transaction update(std::vector<TransactionSpec> specs) const;
    [[nodiscard]] Transaction update(TransactionSpec spec) const;
    // 空事务（等价 CM6 update({})；避免与单 spec 重载的 {} 歧义请用此形式）。
    [[nodiscard]] Transaction update() const;

    [[nodiscard]] const Text& doc() const;
    [[nodiscard]] const EditorSelection& selection() const;

    // ---- 内置 facet（CM6 EditorState.tabSize / lineSeparator / readOnly /
    // changeFilter / transactionFilter / transactionExtender）----

    // Tab 宽度：combine 取首个值，缺省 4（CM6 EditorState.tabSize）。
    [[nodiscard]] static const Facet<int, int>& tabSizeFacet();
    // 行分隔符：静态 facet，combine 取首个值，缺省空（CM6 lineSeparator；
    // 配置后只认这个分隔符，未配置则 \r\n?|\n 都算）。
    [[nodiscard]] static const Facet<QString, std::optional<QString>>& lineSeparator();
    // 只读开关：combine 取首个值，缺省 false（CM6 readOnly）。
    [[nodiscard]] static const Facet<bool, bool>& readOnlyFacet();
    // 变更过滤器（无 combine，值为函数数组；恒等 combine 的比较按「恒变」
    // 处理，对应 CM6 函数对象的 === 身份，见 §5A）。
    [[nodiscard]] static const Facet<ChangeFilter>& changeFilter();
    // 事务过滤器（逆序运行，最高优先级最后跑、有最终决定权）。
    [[nodiscard]] static const Facet<TransactionFilter>& transactionFilter();
    // 事务扩展器（逆序运行；片段只采纳 effects / annotations / scrollIntoView）。
    [[nodiscard]] static const Facet<TransactionExtender>& transactionExtender();

    [[nodiscard]] int tabSize() const;
    [[nodiscard]] bool readOnly() const;
    // 行分隔符（配置值）或 "\n"（CM6 EditorState.lineBreak）。
    [[nodiscard]] QString lineBreak() const;
    // 按行分隔符把字符串拆行建 Text（CM6 EditorState.toText）。
    [[nodiscard]] Text toText(const QString& string) const;
    // 取 [from, to) 的文档字符串，行之间用 lineBreak 连接；to 缺省 = 文档长
    // （CM6 EditorState.sliceDoc）。越界由 Text::sliceString 夹取。
    [[nodiscard]] QString sliceDoc(int from = 0, std::optional<int> to = std::nullopt) const;
    // 由变更规格构造变更集：spec 是 ChangeSet 则原样，否则按文档长度构造
    // （CM6 EditorState.changes；行分隔符口径见 toText / §5A）。
    [[nodiscard]] ChangeSet changes(std::optional<ChangeSpec> spec = std::nullopt) const;
    // 把每个选区 range 替换为给定内容，光标落在插入文本之后且 assoc = -1
    // （CM6 EditorState.replaceSelection）。
    [[nodiscard]] TransactionSpec replaceSelection(const Text& text) const;
    [[nodiscard]] TransactionSpec replaceSelection(const QString& text) const;

    // changeByRange 单 range 回调的返回：changes 在起始文档坐标系；range 在
    // 本 range 自身变更之后的坐标系；effects 与本 range 的变更并行。
    struct ChangeByRangeResult
    {
        std::optional<ChangeSpec> changes;
        SelectionRange range;
        std::vector<StateEffect> effects;
    };

    // 逐选区 range 调用 f，合并各 range 的变更（后一个 range 的 changes 与
    // 已合并结果按 OT 映射叠加）与 effects，产出可直接交给 update() 的
    // TransactionSpec（CM6 EditorState.changeByRange）。
    [[nodiscard]] TransactionSpec
    changeByRange(const std::function<ChangeByRangeResult(const SelectionRange&)>& f) const;

    // 字段取值；不在场抛 std::invalid_argument（"Field is not present..."）。
    template <class T>
    [[nodiscard]] const T& field(const StateField<T>& field) const;
    // CM6 field(field, false)：不在场返回 nullptr。
    template <class T>
    [[nodiscard]] const T* tryField(const StateField<T>& field) const;

    // facet 取值；不在场返回 facet.defaultValue()。
    template <class I, class O>
    [[nodiscard]] const O& facet(const Facet<I, O>& facet) const;

    // 静态 facet（combine = any）：多选开关。
    [[nodiscard]] static const Facet<bool, bool>& allowMultipleSelections();

    // ---- 内部（扩展机制与测试的身份 / 擦除访问）----

    // 实现体身份（对应 CM6 对象同一性判断；同一状态的拷贝返回同值）。
    [[nodiscard]] const void* implId() const { return m_impl.get(); }

    // facet 的装箱值；缺席返回 facet 缺省值箱。
    [[nodiscard]] std::shared_ptr<void> facetValue(const FacetBase& facet) const;
    // 字段的装箱值；require=true 缺席抛 std::invalid_argument，否则返回 nullptr。
    [[nodiscard]] std::shared_ptr<void> fieldValue(const StateFieldBase& field, bool require) const;
    // 地址记录类型校验（§5.3 运行时防线）；不符抛 std::invalid_argument。
    void checkValueType(int id, const std::type_info& expected) const;

    [[nodiscard]] const std::shared_ptr<const Configuration>& configuration() const
    {
        return m_impl->config;
    }

    // 构造期可变实现体（内部）。构造函数急切求值全部动态槽；完成后
    // computeSlot 置空且 status/values 不再变化（发布后只读的依据）。
    struct Impl : std::enable_shared_from_this<Impl>
    {
        std::shared_ptr<const Configuration> config;
        Text doc;
        EditorSelection selection = EditorSelection::single(0);
        std::vector<std::shared_ptr<void>> values;
        std::vector<int> status;
        // 构造期槽求值器（ensureAddr 调用）；构造完成后置空。
        std::function<int(Impl&, int)> computeSlot;
    };

    // 内部：由实现体构造句柄（共享同一身份；槽操作内部使用）。
    [[nodiscard]] static EditorState fromImpl(std::shared_ptr<Impl> impl)
    {
        return EditorState(std::move(impl));
    }

    // 内部：槽求值期访问可变实现体（构造期；发布后只读约定见类注释）。
    [[nodiscard]] Impl* configurationImpl() const { return m_impl.get(); }

private:
    friend class Transaction;

    explicit EditorState(std::shared_ptr<Impl> impl)
        : m_impl(std::move(impl))
    {
    }

    // 构造期工厂：回填 tr.m_state（CM6：先回填再算槽，保证 update 内经
    // tr.state 读到新状态），随后急切求值全部动态槽。
    [[nodiscard]] static EditorState build(std::shared_ptr<const Configuration> conf, Text doc,
                                           EditorSelection selection,
                                           std::vector<std::shared_ptr<void>> values,
                                           std::function<int(Impl&, int)> computeSlot,
                                           const Transaction* tr);

    // 内部（CM6 EditorState.applyTransaction）：扫效应重 resolve（如需），
    // 经中间态迁移旧值，构造新状态并回填 tr。
    void applyTransaction(const Transaction& tr) const;

    std::shared_ptr<Impl> m_impl;
};

namespace detail {

// 槽状态位（照 CM6 SlotStatus）。
inline constexpr int SlotUnresolved = 0;
inline constexpr int SlotChanged = 1;
inline constexpr int SlotComputed = 2;
inline constexpr int SlotComputing = 4;

// 惰性槽求值 + 循环检测（Computing 重入抛 invalid_argument）。返回状态位
// （Computed | Changed?）。
[[nodiscard]] int ensureAddr(EditorState::Impl& state, int addr);
// 取槽装箱值（奇地址走 staticValues，偶地址走 values）。
[[nodiscard]] std::shared_ptr<void> getAddr(const EditorState::Impl& state, int addr);

} // namespace detail

// ---------------------------------------------------------------------------
// 模板成员定义（需要 EditorState / Facet / StateField 完整类型）
// ---------------------------------------------------------------------------

template <class T>
const T& EditorState::field(const StateField<T>& field) const
{
    auto boxed = fieldValue(field, true);
    checkValueType(field.id(), typeid(T));
    return *std::static_pointer_cast<const T>(boxed);
}

template <class T>
const T* EditorState::tryField(const StateField<T>& field) const
{
    auto boxed = fieldValue(field, false);
    if (!boxed) {
        return nullptr;
    }
    checkValueType(field.id(), typeid(T));
    return std::static_pointer_cast<const T>(boxed).get();
}

template <class I, class O>
const O& EditorState::facet(const Facet<I, O>& facet) const
{
    auto boxed = facetValue(facet);
    checkValueType(facet.id(), typeid(O));
    return *std::static_pointer_cast<const O>(boxed);
}

// CM6 Facet.from：deps = [field]，getter 取字段值（缺省恒等）。
template <class Input, class Output>
template <class T>
Extension Facet<Input, Output>::from(const StateField<T>& field,
                                     std::function<Input(const std::type_identity_t<T>&)> get) const
{
    if (get) {
        return compute({Slot(field)}, [get = std::move(get), field](const EditorState& state) {
            return get(state.field(field));
        });
    }
    return compute({Slot(field)}, [field](const EditorState& state) -> Input {
        return Input(state.field(field));
    });
}

} // namespace quickmirror
