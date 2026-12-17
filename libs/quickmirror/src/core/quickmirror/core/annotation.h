// M1 内核：Annotation / AnnotationType 与 StateEffect / StateEffectType
// （事务元数据与状态效应的身份令牌）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 Annotation / AnnotationType /
// StateEffect / StateEffectType / mapEffects（MIT，作者 Marijn Haverbeke）。
// 出处与许可见 src/core/NOTICE。
//
// 类型擦除落地（C++23）：
//  - AnnotationType<T> / StateEffectType<V> 是类型化句柄，内部持 shared_ptr
//    到带唯一 id 的基类实现；句柄拷贝共享同一 id（对应 CM6 的对象身份）。
//  - Annotation 存 type id + shared_ptr<void> 值；StateEffect 存类型基类
//    shared_ptr（携 id 与擦除 map 函数）+ shared_ptr<void> 值。
//  - typed 访问 value<T>() 经 static_pointer_cast；另存 std::type_index 做
//    运行时类型守卫，T 不符抛 std::invalid_argument（CM6 靠 TS 编译期收窄，
//    此处补运行时防线，符合本项目「不崩」约定）。
//
// StateEffect.reconfigure / appendConfig 携带 Extension，见
// quickmirror/core/extension.h（T4）。本块只做通用 StateEffectType +
// of / is / map / mapEffects。
//
// 不可变值类型：of / map 返回新对象。map 返回 nullopt 表示该效应被删除
// （对应 CM6 的 undefined）。
#pragma once

#include <quickmirror/core/changeset.h>

#include <functional>
#include <memory>
#include <optional>
#include <type_traits>
#include <typeindex>
#include <vector>

namespace quickmirror {

// 注解类型基类：唯一 id 身份令牌（非模板，供擦除比较）。
class AnnotationTypeBase
{
public:
    // 内部使用：分配唯一 id。业务侧请用 AnnotationType<T>::define()。
    AnnotationTypeBase();
    virtual ~AnnotationTypeBase() = default;
    AnnotationTypeBase(const AnnotationTypeBase&) = delete;
    AnnotationTypeBase& operator=(const AnnotationTypeBase&) = delete;

    [[nodiscard]] int id() const;

private:
    int m_id;
};

// 状态效应类型基类：唯一 id + 擦除的位置映射函数。
class StateEffectTypeBase
{
public:
    virtual ~StateEffectTypeBase() = default;
    StateEffectTypeBase(const StateEffectTypeBase&) = delete;
    StateEffectTypeBase& operator=(const StateEffectTypeBase&) = delete;

    [[nodiscard]] int id() const;

    // 擦除 map：返回 nullopt 删除效应；返回原 shared_ptr 表示值未变（恒等
    // 映射）；返回新 shared_ptr 表示映射后的新值。
    [[nodiscard]] virtual std::optional<std::shared_ptr<void>>
    mapValue(const std::shared_ptr<void>& value, const ChangeDesc& mapping) const = 0;

protected:
    StateEffectTypeBase();

private:
    int m_id;
};

class Annotation;

// 注解：事务级元数据（时间戳、来源等）。擦除存储 type id + 值。
class Annotation
{
public:
    // 是否属于给定注解类型（按 id 身份比较）。
    [[nodiscard]] bool is(const AnnotationTypeBase& type) const;
    [[nodiscard]] int typeId() const;

    // typed 取值：T 须与 of() 时一致，否则抛 std::invalid_argument。
    template <class T>
    [[nodiscard]] T value() const
    {
        static_assert(std::is_object_v<T>, "annotation value type must be an object type");
        checkType(typeid(T));
        return *std::static_pointer_cast<const T>(m_value);
    }

private:
    template <class T>
    friend class AnnotationType;
    Annotation(int typeId, std::shared_ptr<void> value, std::type_index valueType);
    void checkType(const std::type_info& ti) const;

    int m_typeId;
    std::shared_ptr<void> m_value;
    std::type_index m_valueType;
};

class StateEffect;

// 状态效应：与事务变更并行的额外效应（常用于自定义 StateField）。
class StateEffect
{
public:
    // 是否属于给定效应类型（按 id 身份比较）。
    [[nodiscard]] bool is(const StateEffectTypeBase& type) const;
    [[nodiscard]] int typeId() const;

    // typed 取值：V 须与 of() 时一致，否则抛 std::invalid_argument。
    template <class V>
    [[nodiscard]] V value() const
    {
        static_assert(std::is_object_v<V>, "effect value type must be an object type");
        checkType(typeid(V));
        return *std::static_pointer_cast<const V>(m_value);
    }

    // 经位置映射。返回 nullopt 表示效应被删除；值未变（恒等映射）返回原值。
    [[nodiscard]] std::optional<StateEffect> map(const ChangeDesc& mapping) const;

private:
    template <class V>
    friend class StateEffectType;
    StateEffect(std::shared_ptr<const StateEffectTypeBase> type, std::shared_ptr<void> value,
                std::type_index valueType);
    void checkType(const std::type_info& ti) const;

    std::shared_ptr<const StateEffectTypeBase> m_type;
    std::shared_ptr<void> m_value;
    std::type_index m_valueType;
};

// 类型化注解句柄。define() 产生唯一身份；of() 构造该类型的注解。
template <class T>
class AnnotationType
{
public:
    [[nodiscard]] static AnnotationType define()
    {
        AnnotationType type;
        type.m_impl = std::make_shared<AnnotationTypeBase>();
        return type;
    }

    [[nodiscard]] Annotation of(T value) const
    {
        static_assert(std::is_object_v<T>, "annotation value type must be an object type");
        return Annotation(m_impl->id(), std::make_shared<T>(std::move(value)),
                          std::type_index(typeid(T)));
    }

    [[nodiscard]] int id() const { return m_impl->id(); }
    // 隐式转换为基类引用，供 Annotation::is() 身份比较。
    operator const AnnotationTypeBase&() const { return *m_impl; }

private:
    std::shared_ptr<const AnnotationTypeBase> m_impl;
};

// 类型化状态效应句柄。define() 可给定映射函数（缺省恒等）。
template <class V>
class StateEffectType
{
public:
    // 映射函数：返回 nullopt 删除效应；返回新值则映射。缺省 nullptr = 恒等。
    using MapFn = std::function<std::optional<V>(const V&, const ChangeDesc&)>;

    [[nodiscard]] static StateEffectType define(MapFn map = nullptr)
    {
        StateEffectType type;
        type.m_impl = std::make_shared<Impl>(std::move(map));
        return type;
    }

    [[nodiscard]] StateEffect of(V value) const
    {
        static_assert(std::is_object_v<V>, "effect value type must be an object type");
        return StateEffect(m_impl, std::make_shared<V>(std::move(value)),
                           std::type_index(typeid(V)));
    }

    [[nodiscard]] int id() const { return m_impl->id(); }
    // 隐式转换为基类引用，供 StateEffect::is() 身份比较。
    operator const StateEffectTypeBase&() const { return *m_impl; }

private:
    struct Impl : StateEffectTypeBase
    {
        explicit Impl(MapFn map)
            : m_map(std::move(map))
        {
        }

        [[nodiscard]] std::optional<std::shared_ptr<void>>
        mapValue(const std::shared_ptr<void>& value, const ChangeDesc& mapping) const override
        {
            if (!m_map) {
                return value; // 恒等：返回原指针 → StateEffect::map 复用原对象
            }
            std::optional<V> mapped = m_map(*std::static_pointer_cast<const V>(value), mapping);
            if (!mapped) {
                return std::nullopt;
            }
            return std::static_pointer_cast<void>(std::make_shared<V>(std::move(*mapped)));
        }

        MapFn m_map;
    };

    std::shared_ptr<const Impl> m_impl;
};

// 把一组效应经变更映射，丢弃被删除（map 返回 nullopt）的项。照 CM6
// StateEffect.mapEffects。空输入返回原数组。
[[nodiscard]] std::vector<StateEffect> mapEffects(const std::vector<StateEffect>& effects,
                                                  const ChangeDesc& mapping);

} // namespace quickmirror