// Annotation / StateEffect 实现：CM6 @codemirror/state 身份令牌与效应映射的
// C++23 移植。出处与许可见 src/core/NOTICE。类型擦除用 shared_ptr<void> +
// static_pointer_cast，另存 type_index 做运行时类型守卫。
#include <quickmirror/core/annotation.h>

#include <atomic>
#include <stdexcept>
#include <utility>

namespace quickmirror {
namespace {

// 全局唯一 id（线程安全）。AnnotationTypeBase 与 StateEffectTypeBase 共用
// 计数器即可——id 只在同种基类内比较，跨种不冲突。
int nextTypeId()
{
    static std::atomic<int> counter {0};
    return counter.fetch_add(1, std::memory_order_relaxed);
}

} // namespace

AnnotationTypeBase::AnnotationTypeBase()
    : m_id(nextTypeId())
{
}

int AnnotationTypeBase::id() const { return m_id; }

StateEffectTypeBase::StateEffectTypeBase()
    : m_id(nextTypeId())
{
}

int StateEffectTypeBase::id() const { return m_id; }

Annotation::Annotation(int typeId, std::shared_ptr<void> value, std::type_index valueType)
    : m_typeId(typeId)
    , m_value(std::move(value))
    , m_valueType(valueType)
{
}

bool Annotation::is(const AnnotationTypeBase& type) const { return m_typeId == type.id(); }

int Annotation::typeId() const { return m_typeId; }

void Annotation::checkType(const std::type_info& ti) const
{
    if (m_valueType != std::type_index(ti)) {
        throw std::invalid_argument("Annotation.value<T>: T does not match the stored value type");
    }
}

StateEffect::StateEffect(std::shared_ptr<const StateEffectTypeBase> type,
                         std::shared_ptr<void> value, std::type_index valueType)
    : m_type(std::move(type))
    , m_value(std::move(value))
    , m_valueType(valueType)
{
}

bool StateEffect::is(const StateEffectTypeBase& type) const { return m_type->id() == type.id(); }

int StateEffect::typeId() const { return m_type->id(); }

void StateEffect::checkType(const std::type_info& ti) const
{
    if (m_valueType != std::type_index(ti)) {
        throw std::invalid_argument("StateEffect.value<V>: V does not match the stored value type");
    }
}

std::optional<StateEffect> StateEffect::map(const ChangeDesc& mapping) const
{
    std::optional<std::shared_ptr<void>> mapped = m_type->mapValue(m_value, mapping);
    if (!mapped) {
        return std::nullopt;
    }
    // 指针身份相同（恒等映射）→ 复用原效应（照 CM6 mapped == this.value）。
    if (*mapped == m_value) {
        return *this;
    }
    return StateEffect(m_type, std::move(*mapped), m_valueType);
}

std::vector<StateEffect> mapEffects(const std::vector<StateEffect>& effects,
                                    const ChangeDesc& mapping)
{
    if (effects.empty()) {
        return effects;
    }
    std::vector<StateEffect> result;
    result.reserve(effects.size());
    for (const StateEffect& effect : effects) {
        std::optional<StateEffect> mapped = effect.map(mapping);
        if (mapped) {
            result.push_back(std::move(*mapped));
        }
    }
    return result;
}

} // namespace quickmirror