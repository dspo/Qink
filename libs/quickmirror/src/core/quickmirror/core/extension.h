// M1 内核：扩展机制（Slot / Extension / Prec / Compartment / StateField /
// Facet / 内置重配效应）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 Facet / FacetProvider /
// FacetProvider.dynamicSlot / compareArray / ensureAll / dynamicFacetSlot /
// initField / StateField / Prec / PrecExtension / Compartment /
// CompartmentInstance / Configuration / flatten / ensureAddr / getAddr 及
// StateEffect.reconfigure / appendConfig（MIT，作者 Marijn Haverbeke）。
// 出处与许可见 src/core/NOTICE。
//
// 身份模型（对应 CM6 的 JS 对象身份）：
//  - Facet / FacetProvider / StateField 共用一个原子 id 计数器（地址表按 id
//    下标索引）；Compartment 另有自己的唯一 id。
//  - Extension 是共享不可变节点（shared_ptr），拷贝共享身份；flatten 的
//    优先级去重（对应 CM6 flatten 的 seen Map）：数组 / prec / compartment
//    实例 / provider 按节点指针身份，字段按字段句柄身份（每次
//    Extension(const StateField<T>&) 转换都是新节点，同一字段仍只占一个槽）。
//  - 槽值一律装箱为 shared_ptr<void> 指向的不可变对象，「值未变」= 保留旧
//    指针（对应 CM6 的引用同一性）。reconfigure 路径的依赖同一性判断同样
//    按装箱指针身份——机制保证 compare 相等时保留旧值对象，二者等价。
//
// 依赖必须显式声明（Slot）；槽增量规则、flatten 优先级桶、Configuration
// 地址分配均逐行对应 CM6。循环依赖（Computing 重入）与重复 compartment
// 等结构性误用抛 std::invalid_argument（对应 CM6 的 Error / RangeError）。
#pragma once

#include <quickmirror/core/annotation.h>

#include <algorithm>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <stdexcept>
#include <type_traits>
#include <typeindex>
#include <utility>
#include <vector>

namespace quickmirror {

class EditorState;
class Transaction;

template <class T>
class StateField;
template <class I, class O>
class Facet;

namespace detail {

// Facet / FacetProvider / StateField 共用的唯一 id 计数器（线程安全）。
[[nodiscard]] int nextExtensionId();

// 类型相等可比探测（缺省 compare / compareInput 的守卫用）。
template <class T, class = void>
struct IsEqualityComparable : std::false_type
{
};
template <class T>
struct IsEqualityComparable<
    T, std::void_t<decltype(std::declval<const T&>() == std::declval<const T&>())>> : std::true_type
{
};

// 装箱 / 拆箱：槽值以 shared_ptr<void> 持有不可变对象。
template <class T>
[[nodiscard]] const T& unbox(const std::shared_ptr<void>& boxed)
{
    return *std::static_pointer_cast<const T>(boxed);
}

template <class T>
[[nodiscard]] std::shared_ptr<void> box(T value)
{
    return std::make_shared<T>(std::move(value));
}

} // namespace detail

// ---------------------------------------------------------------------------
// Slot：依赖槽声明（CM6 的 "doc" | "selection" | StateField | Facet）。
// 依赖必须显式声明，是惰性计算图正确性的前提。
// ---------------------------------------------------------------------------
class Slot
{
public:
    enum class Kind : std::uint8_t
    {
        Doc,
        Selection,
        Field,
        Facet,
    };

    constexpr Slot() noexcept = default;

    // 文档 / 选区依赖（id 为 -1）。定义为 extension.cpp 里的常量初始化对象
    // （constexpr 构造，无静态初始化顺序问题）。
    static const Slot doc;
    static const Slot selection;

    template <class T>
    Slot(const StateField<T>& field)
        : m_kind(Kind::Field)
        , m_id(field.id())
    {
    }

    template <class I, class O>
    Slot(const Facet<I, O>& facet)
        : m_kind(Kind::Facet)
        , m_id(facet.id())
    {
    }

    [[nodiscard]] constexpr Kind kind() const { return m_kind; }
    [[nodiscard]] constexpr int id() const { return m_id; }

private:
    constexpr Slot(Kind kind, int id)
        : m_kind(kind)
        , m_id(id)
    {
    }

    Kind m_kind = Kind::Doc;
    int m_id = -1;
};

// 优先级级别（CM6 Prec_，Highest 最先）。
enum class Prec
{
    Highest = 0,
    High = 1,
    Default = 2,
    Low = 3,
    Lowest = 4,
};

// ---------------------------------------------------------------------------
// Extension：递归扩展值（共享不可变节点，拷贝共享身份）
// ---------------------------------------------------------------------------
class FacetProviderImpl;

class Extension
{
public:
    // 节点（内部）：数组 / 字段 / provider / 优先级包装 / compartment 实例。
    // 递归经 shared_ptr<Node>（外层 Extension 此时还不完整）。
    struct Node
    {
        enum class Kind : std::uint8_t
        {
            Array,
            Field,
            Provider,
            Prec,
            CompartmentInstance,
        };

        Kind kind = Kind::Array;
        std::vector<std::shared_ptr<Node>> children; // Array（子项身份 = Node 指针）
        std::shared_ptr<const void> payload;         // Field / Provider 的实现句柄
        std::shared_ptr<Node> inner;                 // Prec / CompartmentInstance 的内层
        int prec = static_cast<int>(Prec::Default);  // Prec
        int compartmentId = -1;                      // CompartmentInstance
    };

    // 空扩展（flatten 时跳过；对应 CM6 的 [] / undefined）。
    Extension() = default;
    // 数组节点：每次构造都是新身份（对应 CM6 的数组对象身份，去重靠它）。
    explicit Extension(std::vector<Extension> children)
    {
        m_node = std::make_shared<Node>();
        m_node->kind = Node::Kind::Array;
        m_node->children.reserve(children.size());
        for (auto& child : children) {
            m_node->children.push_back(child.m_node);
        }
    }

    // 字段实例即扩展（CM6 StateField.prototype.extension）。定义见下方。
    template <class T>
    Extension(const StateField<T>& field);

    [[nodiscard]] const std::shared_ptr<Node>& node() const { return m_node; } // 内部
    [[nodiscard]] bool isNull() const { return m_node == nullptr; }            // 内部

    // 内部：由既有节点构造包装（flatten / appendConfig 拼接用）。
    [[nodiscard]] static Extension fromNode(std::shared_ptr<Node> node)
    {
        Extension ext;
        ext.m_node = std::move(node);
        return ext;
    }

    // ---- 内部工厂（Facet / prec / Compartment 使用）----
    // 定义在 FacetProviderImpl 声明之后（工厂体需要该类型可见）。
    [[nodiscard]] static Extension fromProvider(std::shared_ptr<const FacetProviderImpl> provider);
    [[nodiscard]] static Extension fromPrec(Extension inner, int precLevel);
    [[nodiscard]] static Extension fromCompartmentInstance(int compartmentId, Extension inner);

private:
    std::shared_ptr<Node> m_node;
};

// 以给定优先级包装扩展（CM6 Prec.high(ext) 等；内层优先级覆盖外层）。
[[nodiscard]] inline Extension prec(Prec precedence, Extension inner)
{
    return Extension::fromPrec(std::move(inner), static_cast<int>(precedence));
}

// ---------------------------------------------------------------------------
// FacetBase / FacetProviderImpl / StateFieldBase / FieldInit（内部基类）
// ---------------------------------------------------------------------------

// Facet 的类型擦除基类（内部）：唯一 id + 擦除的 combine / compare /
// compareInput / 缺省值 / enables 扩展。类型化实现 FacetImpl<I, O> 负责填充。
class FacetBase
{
public:
    explicit FacetBase(bool isStatic);
    virtual ~FacetBase() = default;
    FacetBase(const FacetBase&) = delete;
    FacetBase& operator=(const FacetBase&) = delete;

    [[nodiscard]] int id() const { return m_id; }
    [[nodiscard]] bool isStatic() const { return m_isStatic; }
    [[nodiscard]] std::type_index outputType() const { return m_outputType; }
    // CM6 facet.default = combine([])：缺席 facet 的取值。
    [[nodiscard]] const std::shared_ptr<void>& defaultValueBoxed() const { return m_default; }
    // enables 的求值结果（define 时一次），flatten 时按 Default 优先级注册。
    [[nodiscard]] const Extension& extensions() const { return m_extensions; }

    // ---- 擦除入口（Configuration / 槽实现使用）----
    [[nodiscard]] std::shared_ptr<void>
    combineErased(std::vector<std::shared_ptr<void>> inputs) const
    {
        return m_combine(std::move(inputs));
    }

    [[nodiscard]] bool compareErased(const std::shared_ptr<void>& a,
                                     const std::shared_ptr<void>& b) const
    {
        if (!m_compare) {
            throw std::invalid_argument(
                "Facet 未提供 Config::compare 且值类型不支持 operator==，无法比较 facet 值");
        }
        return m_compare(a, b);
    }

    [[nodiscard]] bool compareInputErased(const std::shared_ptr<void>& a,
                                          const std::shared_ptr<void>& b) const
    {
        if (!m_compareInput) {
            throw std::invalid_argument(
                "Facet 未提供 Config::compareInput 且 Input 不支持 operator==，无法比较 facet 输入");
        }
        return m_compareInput(a, b);
    }

    // Multi provider 的两份装箱 vector<Input> 逐元素 compareInput（CM6 compareArray）。
    [[nodiscard]] bool compareArrayErased(const std::shared_ptr<void>& a,
                                          const std::shared_ptr<void>& b) const
    {
        if (!m_compareArray) {
            throw std::invalid_argument(
                "Facet 未提供 Config::compareInput 且 Input 不支持 operator==，无法逐元素比较");
        }
        return m_compareArray(a, b);
    }

    // 把 Multi provider 的装箱 vector<Input> 展开为逐元素装箱值。
    [[nodiscard]] std::vector<std::shared_ptr<void>>
    expandMultiErased(const std::shared_ptr<void>& v) const
    {
        return m_expandMulti(v);
    }

    // 内部：define 时填入 enables 求值结果。
    void initExtensions(Extension extensions) { m_extensions = std::move(extensions); }

protected:
    int m_id;
    bool m_isStatic;
    std::type_index m_outputType = std::type_index(typeid(void));
    std::shared_ptr<void> m_default;
    Extension m_extensions;
    std::function<std::shared_ptr<void>(std::vector<std::shared_ptr<void>>)> m_combine;
    std::function<bool(const std::shared_ptr<void>&, const std::shared_ptr<void>&)> m_compare;
    std::function<bool(const std::shared_ptr<void>&, const std::shared_ptr<void>&)> m_compareInput;
    std::function<bool(const std::shared_ptr<void>&, const std::shared_ptr<void>&)> m_compareArray;
    std::function<std::vector<std::shared_ptr<void>>(const std::shared_ptr<void>&)> m_expandMulti;
};

// Facet 的单个 provider（内部，对应 CM6 FacetProvider）。
// type: Static = of / Single = compute / Multi = computeN。
class FacetProviderImpl
{
public:
    enum class Type : std::uint8_t
    {
        Static,
        Single,
        Multi,
    };

    // 参数名避开同名公开字段：本头被应用侧目标以 -Wshadow 编译（gcc 对构造参数
    // 遮蔽成员告警，clang 的 -Wshadow-field-in-constructor 默认关），QuickMirror
    // 自身的警告集不含 -Wshadow 所以库内看不出来。
    FacetProviderImpl(std::vector<Slot> dependencySlots, std::shared_ptr<const FacetBase> facetDef,
                      Type providerType, std::shared_ptr<void> value,
                      std::function<std::shared_ptr<void>(const EditorState&)> valueGetter)
        : dependencies(std::move(dependencySlots))
        , facet(std::move(facetDef))
        , type(providerType)
        , staticValue(std::move(value))
        , getter(std::move(valueGetter))
        , m_id(detail::nextExtensionId())
    {
    }

    [[nodiscard]] int id() const { return m_id; }

    std::vector<Slot> dependencies;
    std::shared_ptr<const FacetBase> facet;
    Type type = Type::Static;
    std::shared_ptr<void> staticValue; // Static：装箱的 of 值
    // Single / Multi 的 getter：返回装箱 Input / 装箱 vector<Input>。
    std::function<std::shared_ptr<void>(const EditorState&)> getter;

private:
    int m_id;
};

// Extension 内部工厂定义（FacetProviderImpl 已可见）。
inline Extension Extension::fromProvider(std::shared_ptr<const FacetProviderImpl> provider)
{
    Extension ext;
    ext.m_node = std::make_shared<Node>();
    ext.m_node->kind = Node::Kind::Provider;
    ext.m_node->payload = std::move(provider);
    return ext;
}

inline Extension Extension::fromPrec(Extension inner, int precLevel)
{
    Extension ext;
    ext.m_node = std::make_shared<Node>();
    ext.m_node->kind = Node::Kind::Prec;
    ext.m_node->inner = std::move(inner.m_node);
    ext.m_node->prec = precLevel;
    return ext;
}

inline Extension Extension::fromCompartmentInstance(int compartmentId, Extension inner)
{
    Extension ext;
    ext.m_node = std::make_shared<Node>();
    ext.m_node->kind = Node::Kind::CompartmentInstance;
    ext.m_node->compartmentId = compartmentId;
    ext.m_node->inner = std::move(inner.m_node);
    return ext;
}

// StateField 的类型擦除基类（内部，对应 CM6 StateField 的 @internal 部分）。
class StateFieldBase
{
public:
    StateFieldBase();
    virtual ~StateFieldBase() = default;
    StateFieldBase(const StateFieldBase&) = delete;
    StateFieldBase& operator=(const StateFieldBase&) = delete;

    [[nodiscard]] int id() const { return m_id; }
    // provide(field) 的求值结果（define 时一次），flatten 时随 field 同优先级注册。
    [[nodiscard]] const Extension& provides() const { return m_provides; }
    [[nodiscard]] std::type_index valueType() const { return m_valueType; }

    // 槽操作入口（extension.cpp 的槽工厂使用）。createValue 先查 initField
    // facet 里的初始化覆盖（CM6 StateField.create）。
    [[nodiscard]] std::shared_ptr<void> createValue(const EditorState& state) const;
    [[nodiscard]] std::shared_ptr<void> updateValue(const std::shared_ptr<void>& oldValue,
                                                    const Transaction& tr) const;
    [[nodiscard]] bool compareValues(const std::shared_ptr<void>& a,
                                     const std::shared_ptr<void>& b) const;

    // 内部：define 时填入。
    void initProvides(Extension provides) { m_provides = std::move(provides); }

protected:
    int m_id;
    std::type_index m_valueType = std::type_index(typeid(void));
    Extension m_provides;
    std::function<std::shared_ptr<void>(const EditorState&)> m_create;
    std::function<std::shared_ptr<void>(const std::shared_ptr<void>&, const Transaction&)> m_update;
    std::function<bool(const std::shared_ptr<void>&, const std::shared_ptr<void>&)> m_compare;
};

// initField facet 的条目（内部）：StateField::init() 注册的初始化覆盖。
// identity 为条目身份（对应 CM6 的 {field, create} 对象身份），reconfigure
// 时判断「初始化器是否换了」。
struct FieldInit
{
    std::shared_ptr<const StateFieldBase> field;
    std::function<std::shared_ptr<void>(const EditorState&)> create;
    // 每次构造新身份；拷贝 / 移动保留（对应 CM6 对象身份）。
    std::shared_ptr<const void> identity = std::make_shared<int>(0);
    // 条目对象身份相等（CM6 initField 无 combine，缺省 compare = sameArray 的
    // 逐元素 ===；新的 init provider 条目必须触发字段重新初始化）。
    bool operator==(const FieldInit& other) const { return identity.get() == other.identity.get(); }
};

// ---------------------------------------------------------------------------
// Facet<Input, Output>
// ---------------------------------------------------------------------------
// Facet 的类型化实现（内部）：把类型化的 combine / compare / compareInput
// 擦除进 FacetBase 的 std::function 成员。
template <class Input, class Output>
class FacetImpl final : public FacetBase
{
public:
    struct Pieces
    {
        std::function<Output(const std::vector<Input>&)> combine;
        std::function<bool(const Output&, const Output&)> compare;
        std::function<bool(const Input&, const Input&)> compareInput;
    };

    explicit FacetImpl(bool isStatic, Pieces pieces)
        : FacetBase(isStatic)
    {
        m_outputType = std::type_index(typeid(Output));

        // combine（缺省恒等：要求 Output == std::vector<Input>，define 校验）。
        if (pieces.combine) {
            // 先取缺省值（CM6：define 时立即 combine([])），再搬移 combine。
            m_default = detail::box<Output>(pieces.combine(std::vector<Input> {}));
            auto combine = std::move(pieces.combine);
            m_combine = [combine = std::move(combine)](std::vector<std::shared_ptr<void>> inputs) {
                std::vector<Input> values;
                values.reserve(inputs.size());
                for (const auto& boxed : inputs) {
                    values.push_back(detail::unbox<Input>(boxed));
                }
                return detail::box<Output>(combine(values));
            };
        } else {
            m_combine = [](std::vector<std::shared_ptr<void>> inputs) {
                std::vector<Input> values;
                values.reserve(inputs.size());
                for (const auto& boxed : inputs) {
                    values.push_back(detail::unbox<Input>(boxed));
                }
                return detail::box<std::vector<Input>>(std::move(values));
            };
            m_default = detail::box<std::vector<Input>>(std::vector<Input> {});
        }

        // compare（缺省：combine 非空 → Output 的 ==；恒等 combine → 逐元素
        // Input 的 ==，对应 CM6 sameArray）。类型不可 == 且未提供时保持为空，
        // 由 compareErased 在使用处抛 invalid_argument。
        // 注意：Output == vector<Input> 时不走 vector 的整体 ==——声明级探测
        // （IsEqualityComparable）只看声明，而 vector::operator== 的函数体对
        // 不可 == 的 Input（如 std::function）会硬错；改为逐元素比较（与
        // vector == 的语义一致），按 Input 可比性守卫。
        if (pieces.compare) {
            auto compare = std::move(pieces.compare);
            m_compare = [compare = std::move(compare)](const std::shared_ptr<void>& a,
                                                       const std::shared_ptr<void>& b) {
                return compare(detail::unbox<Output>(a), detail::unbox<Output>(b));
            };
        } else if (pieces.combine) {
            if constexpr (std::is_same_v<Output, std::vector<Input>>) {
                if constexpr (detail::IsEqualityComparable<Input>::value) {
                    m_compare = [](const std::shared_ptr<void>& a, const std::shared_ptr<void>& b) {
                        const auto& va = detail::unbox<std::vector<Input>>(a);
                        const auto& vb = detail::unbox<std::vector<Input>>(b);
                        if (va.size() != vb.size()) {
                            return false;
                        }
                        return std::equal(va.begin(), va.end(), vb.begin(),
                                          [](const Input& x, const Input& y) { return x == y; });
                    };
                }
            } else if constexpr (detail::IsEqualityComparable<Output>::value) {
                m_compare = [](const std::shared_ptr<void>& a, const std::shared_ptr<void>& b) {
                    return detail::unbox<Output>(a) == detail::unbox<Output>(b);
                };
            }
        } else {
            if constexpr (detail::IsEqualityComparable<Input>::value) {
                m_compare = [](const std::shared_ptr<void>& a, const std::shared_ptr<void>& b) {
                    const auto& va = detail::unbox<std::vector<Input>>(a);
                    const auto& vb = detail::unbox<std::vector<Input>>(b);
                    if (va.size() != vb.size()) {
                        return false;
                    }
                    return std::equal(va.begin(), va.end(), vb.begin(),
                                      [](const Input& x, const Input& y) { return x == y; });
                };
            }
        }

        // compareInput（缺省 Input 的 ==；compareArray 复用同一语义）。
        if (pieces.compareInput) {
            m_compareInput = [compareInput = pieces.compareInput](const std::shared_ptr<void>& a,
                                                                  const std::shared_ptr<void>& b) {
                return compareInput(detail::unbox<Input>(a), detail::unbox<Input>(b));
            };
            m_compareArray = [compareInput = pieces.compareInput](const std::shared_ptr<void>& a,
                                                                  const std::shared_ptr<void>& b) {
                const auto& va = detail::unbox<std::vector<Input>>(a);
                const auto& vb = detail::unbox<std::vector<Input>>(b);
                if (va.size() != vb.size()) {
                    return false;
                }
                return std::equal(
                    va.begin(), va.end(), vb.begin(),
                    [compareInput](const Input& x, const Input& y) { return compareInput(x, y); });
            };
        } else if constexpr (detail::IsEqualityComparable<Input>::value) {
            m_compareInput = [](const std::shared_ptr<void>& a, const std::shared_ptr<void>& b) {
                return detail::unbox<Input>(a) == detail::unbox<Input>(b);
            };
            m_compareArray = [](const std::shared_ptr<void>& a, const std::shared_ptr<void>& b) {
                const auto& va = detail::unbox<std::vector<Input>>(a);
                const auto& vb = detail::unbox<std::vector<Input>>(b);
                if (va.size() != vb.size()) {
                    return false;
                }
                return std::equal(va.begin(), va.end(), vb.begin(),
                                  [](const Input& x, const Input& y) { return x == y; });
            };
        }

        // Multi 装箱值展开为逐元素装箱值。
        m_expandMulti = [](const std::shared_ptr<void>& boxed) {
            std::vector<std::shared_ptr<void>> out;
            for (const auto& value : detail::unbox<std::vector<Input>>(boxed)) {
                out.push_back(detail::box<Input>(value));
            }
            return out;
        };

        // 配置错误尽早暴露（define 时）：类型不可 == 且未提供比较 → 抛。
        if (!m_compare) {
            throw std::invalid_argument(
                "Facet 未提供 Config::compare 且值类型不支持 operator==，无法比较 facet 值");
        }
        if (!m_compareInput) {
            throw std::invalid_argument(
                "Facet 未提供 Config::compareInput 且 Input 不支持 operator==，无法比较 facet 输入");
        }
    }
};

template <class Input, class Output = std::vector<Input>>
class Facet
{
public:
    struct Config
    {
        // 缺省恒等（要求 Output == std::vector<Input>）。
        std::function<Output(const std::vector<Input>&)> combine = nullptr;
        // 缺省：combine 非空 → Output 的 ==；恒等 → 逐元素 Input 的 ==。
        std::function<bool(const Output&, const Output&)> compare = nullptr;
        // 缺省 Input 的 ==。
        std::function<bool(const Input&, const Input&)> compareInput = nullptr;
        // true 时禁止 compute / computeN。
        bool isStatic = false;
        // define 时求值一次；内容固定按 Default 优先级注册。
        std::function<Extension(const Facet&)> enables = nullptr;
    };

    [[nodiscard]] static Facet define(Config cfg = {})
    {
        if (!cfg.combine && !std::is_same_v<Output, std::vector<Input>>) {
            throw std::invalid_argument(
                "Facet 缺省 combine 为恒等（要求 Output == std::vector<Input>）；请显式提供 Config::combine");
        }
        typename FacetImpl<Input, Output>::Pieces pieces;
        pieces.combine = std::move(cfg.combine);
        pieces.compare = std::move(cfg.compare);
        pieces.compareInput = std::move(cfg.compareInput);
        auto impl = std::make_shared<FacetImpl<Input, Output>>(cfg.isStatic, std::move(pieces));
        Facet facet(impl);
        if (cfg.enables) {
            impl->initExtensions(cfg.enables(facet));
        }
        return facet;
    }

    // 静态输入（CM6 Facet.of）。
    [[nodiscard]] Extension of(Input value) const
    {
        std::shared_ptr<const FacetBase> facet = m_impl;
        return Extension::fromProvider(std::make_shared<FacetProviderImpl>(
            std::vector<Slot> {}, facet, FacetProviderImpl::Type::Static,
            detail::box<Input>(std::move(value)), nullptr));
    }

    // 单值动态 provider；依赖必须显式声明。
    [[nodiscard]] Extension compute(std::vector<Slot> deps,
                                    std::function<Input(const EditorState&)> get) const
    {
        if (m_impl->isStatic()) {
            throw std::invalid_argument("Can't compute a static facet");
        }
        std::shared_ptr<const FacetBase> facet = m_impl;
        auto getter = [get = std::move(get)](const EditorState& state) {
            return detail::box<Input>(get(state));
        };
        return Extension::fromProvider(std::make_shared<FacetProviderImpl>(
            std::move(deps), facet, FacetProviderImpl::Type::Single, nullptr, std::move(getter)));
    }

    // 多值动态 provider（CM6 Facet.computeN）：getter 产出一组输入。
    [[nodiscard]] Extension
    computeN(std::vector<Slot> deps,
             std::function<std::vector<Input>(const EditorState&)> get) const
    {
        if (m_impl->isStatic()) {
            throw std::invalid_argument("Can't compute a static facet");
        }
        std::shared_ptr<const FacetBase> facet = m_impl;
        auto getter = [get = std::move(get)](const EditorState& state) {
            return detail::box<std::vector<Input>>(get(state));
        };
        return Extension::fromProvider(std::make_shared<FacetProviderImpl>(
            std::move(deps), facet, FacetProviderImpl::Type::Multi, nullptr, std::move(getter)));
    }

    // 从字段派生（CM6 Facet.from）：deps = [field]，getter 取字段值。
    // 需要 EditorState 完整类型，定义见 state.h。
    template <class T>
    [[nodiscard]] Extension
    from(const StateField<T>& field,
         std::function<Input(const std::type_identity_t<T>&)> get = nullptr) const;

    [[nodiscard]] int id() const { return m_impl->id(); }
    [[nodiscard]] const Output& defaultValue() const
    {
        // 具名持有装箱指针再解引用（指针临时消亡告警；指向对象由实现体持有）。
        const std::shared_ptr<const Output> typed =
            std::static_pointer_cast<const Output>(m_impl->defaultValueBoxed());
        return *typed;
    }

    [[nodiscard]] std::shared_ptr<const FacetBase> internal() const { return m_impl; } // 内部
    // 隐式转换为擦除基类（供 state 的内部擦除访问与 AnnotationType 同款惯例）。
    operator const FacetBase&() const { return *m_impl; }

private:
    explicit Facet(std::shared_ptr<const FacetImpl<Input, Output>> impl)
        : m_impl(std::move(impl))
    {
    }

    std::shared_ptr<const FacetImpl<Input, Output>> m_impl;
};

namespace detail {

// initField 静态 facet（CM6 Facet.define({static: true}) 的 initField）。
[[nodiscard]] const Facet<FieldInit>& initFieldFacet();

} // namespace detail

// ---------------------------------------------------------------------------
// StateField<T>
// ---------------------------------------------------------------------------
// StateField 的类型化实现（内部）：把类型化 create / update / compare 擦除进
// StateFieldBase。
template <class T>
class StateFieldImpl final : public StateFieldBase
{
public:
    StateFieldImpl() { m_valueType = std::type_index(typeid(T)); }

    void bind(std::function<T(const EditorState&)> create,
              std::function<T(const T&, const Transaction&)> update,
              std::function<bool(const T&, const T&)> compare)
    {
        m_create = [create = std::move(create)](const EditorState& state) {
            return detail::box<T>(create(state));
        };
        m_update = [update = std::move(update)](const std::shared_ptr<void>& oldValue,
                                                const Transaction& tr) {
            return detail::box<T>(update(detail::unbox<T>(oldValue), tr));
        };
        if (compare) {
            m_compare = [compare = std::move(compare)](const std::shared_ptr<void>& a,
                                                       const std::shared_ptr<void>& b) {
                return compare(detail::unbox<T>(a), detail::unbox<T>(b));
            };
        } else if constexpr (detail::IsEqualityComparable<T>::value) {
            m_compare = [](const std::shared_ptr<void>& a, const std::shared_ptr<void>& b) {
                return detail::unbox<T>(a) == detail::unbox<T>(b);
            };
        }
        if (!m_compare) {
            throw std::invalid_argument(
                "StateField 未提供 Spec::compare 且值类型不支持 operator==，无法比较字段值");
        }
    }
};

template <class T>
class StateField
{
public:
    struct Spec
    {
        std::function<T(const EditorState&)> create;
        std::function<T(const T&, const Transaction&)> update;
        // 缺省 operator==；相等则保留旧值对象、依赖者不重算。
        std::function<bool(const T&, const T&)> compare = nullptr;
        // define 时求值一次；结果随 field 同优先级注册。
        std::function<Extension(const StateField&)> provide = nullptr;
    };

    [[nodiscard]] static StateField define(Spec spec)
    {
        auto impl = std::make_shared<StateFieldImpl<T>>();
        impl->bind(std::move(spec.create), std::move(spec.update), std::move(spec.compare));
        StateField field(impl);
        if (spec.provide) {
            impl->initProvides(spec.provide(field));
        }
        return field;
    }

    // 覆盖初始化方式启用字段（CM6 StateField.init）：
    // [this, initField.of({field, create})]。
    [[nodiscard]] Extension init(std::function<T(const EditorState&)> create) const
    {
        FieldInit entry;
        entry.field = m_impl;
        entry.create = [create = std::move(create)](const EditorState& state) {
            return detail::box<T>(create(state));
        };
        Extension provider = detail::initFieldFacet().of(std::move(entry));
        return Extension(std::vector<Extension> {Extension(*this), std::move(provider)});
    }

    [[nodiscard]] int id() const { return m_impl->id(); }
    [[nodiscard]] std::shared_ptr<const StateFieldBase> internal() const { return m_impl; } // 内部
    // 隐式转换为擦除基类（供 state 的内部擦除访问）。
    operator const StateFieldBase&() const { return *m_impl; }

private:
    explicit StateField(std::shared_ptr<const StateFieldImpl<T>> impl)
        : m_impl(std::move(impl))
    {
    }

    std::shared_ptr<const StateFieldImpl<T>> m_impl;
};

template <class T>
Extension::Extension(const StateField<T>& field)
{
    m_node = std::make_shared<Node>();
    m_node->kind = Node::Kind::Field;
    m_node->payload = field.internal();
}

// ---------------------------------------------------------------------------
// Compartment：可重配扩展组
// ---------------------------------------------------------------------------
namespace detail {

struct CompartmentImpl
{
    explicit CompartmentImpl(int i)
        : id(i)
    {
    }
    int id;
};

} // namespace detail

class Compartment
{
public:
    // 新身份（唯一 id）。
    Compartment()
        : m_impl(std::make_shared<const detail::CompartmentImpl>(detail::nextExtensionId()))
    {
    }

    // 包裹一段配置（CM6 Compartment.of）。
    [[nodiscard]] Extension of(Extension content) const
    {
        return Extension::fromCompartmentInstance(m_impl->id, std::move(content));
    }

    // 重配效应（CM6 Compartment.reconfigure）：放进事务 effects。
    // 定义见下方（CompartmentReconfigure 完整类型之后）。
    [[nodiscard]] StateEffect reconfigure(Extension content) const;

    // 当前内容；不在场为 nullopt（CM6 Compartment.get）。
    [[nodiscard]] std::optional<Extension> get(const EditorState& state) const;

    [[nodiscard]] int id() const { return m_impl->id; } // 内部

private:
    std::shared_ptr<const detail::CompartmentImpl> m_impl;
};

namespace detail {

// Compartment.reconfigure 效应的载荷（内部）。
struct CompartmentReconfigure
{
    Compartment compartment;
    Extension extension;
};

// 内置效应类型（Meyers singleton，见 extension.cpp）。
[[nodiscard]] const StateEffectType<CompartmentReconfigure>& compartmentReconfigureEffect();

} // namespace detail

inline StateEffect Compartment::reconfigure(Extension content) const
{
    return detail::compartmentReconfigureEffect().of(
        detail::CompartmentReconfigure {*this, std::move(content)});
}

// ---------------------------------------------------------------------------
// 内置重配效应（CM6 StateEffect.reconfigure / appendConfig）
// ---------------------------------------------------------------------------
// 顶层重配：整个基础配置替换为携带的 Extension。
[[nodiscard]] const StateEffectType<Extension>& reconfigureEffect();
// 顶层追加：在现有基础配置后拼接携带的 Extension。
[[nodiscard]] const StateEffectType<Extension>& appendConfigEffect();

} // namespace quickmirror
