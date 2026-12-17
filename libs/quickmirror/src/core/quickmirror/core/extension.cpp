// M1 内核：扩展机制实现（flatten / Configuration.resolve / 槽 / ensureAddr）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 flatten / Configuration.resolve
// / FacetProvider.dynamicSlot / dynamicFacetSlot / StateField.slot / ensureAddr
// / getAddr（MIT，作者 Marijn Haverbeke）。出处与许可见 src/core/NOTICE。
#include <quickmirror/core/extension.h>

#include <quickmirror/core/state.h>

#include <array>
#include <atomic>
#include <iterator>
#include <utility>

namespace quickmirror {

// Slot 常量（constexpr 构造 → 常量初始化，无静态初始化顺序问题）。
const Slot Slot::doc {Slot::Kind::Doc, -1};
const Slot Slot::selection {Slot::Kind::Selection, -1};

namespace detail {

int nextExtensionId()
{
    static std::atomic<int> counter {0};
    return counter.fetch_add(1);
}

const Facet<FieldInit>& initFieldFacet()
{
    // 静态 facet，全用缺省比较：compare / compareInput 都是逐元素的条目对象
    // 身份（CM6 的 ===；见 FieldInit::operator==）。
    static const Facet<FieldInit> facet = Facet<FieldInit>::define();
    return facet;
}

const StateEffectType<CompartmentReconfigure>& compartmentReconfigureEffect()
{
    // CM6 Compartment.reconfigure = StateEffect.define()（缺省恒等映射：
    // 重配效应经变更映射原样保留）。
    static const StateEffectType<CompartmentReconfigure> type =
        StateEffectType<CompartmentReconfigure>::define();
    return type;
}

} // namespace detail

// ---------------------------------------------------------------------------
// FacetBase / StateFieldBase
// ---------------------------------------------------------------------------

FacetBase::FacetBase(bool isStatic)
    : m_id(detail::nextExtensionId())
    , m_isStatic(isStatic)
{
}

StateFieldBase::StateFieldBase()
    : m_id(detail::nextExtensionId())
{
}

std::shared_ptr<void> StateFieldBase::createValue(const EditorState& state) const
{
    // CM6 StateField.create：先查 initField facet 里的初始化覆盖。
    auto boxed = state.facetValue(detail::initFieldFacet());
    const auto& inits = *std::static_pointer_cast<const std::vector<FieldInit>>(boxed);
    for (const auto& init : inits) {
        if (init.field.get() == this && init.create) {
            return init.create(state);
        }
    }
    return m_create(state);
}

std::shared_ptr<void> StateFieldBase::updateValue(const std::shared_ptr<void>& oldValue,
                                                  const Transaction& tr) const
{
    return m_update(oldValue, tr);
}

bool StateFieldBase::compareValues(const std::shared_ptr<void>& a,
                                   const std::shared_ptr<void>& b) const
{
    if (!m_compare) {
        throw std::invalid_argument(
            "StateField 未提供 Spec::compare 且值类型不支持 operator==，无法比较字段值");
    }
    return m_compare(a, b);
}

std::optional<Extension> Compartment::get(const EditorState& state) const
{
    const auto& compartments = state.configuration()->compartments;
    auto it = compartments.find(m_impl->id);
    if (it == compartments.end()) {
        return std::nullopt;
    }
    return it->second;
}

const StateEffectType<Extension>& reconfigureEffect()
{
    static const StateEffectType<Extension> type = StateEffectType<Extension>::define();
    return type;
}

const StateEffectType<Extension>& appendConfigEffect()
{
    static const StateEffectType<Extension> type = StateEffectType<Extension>::define();
    return type;
}

// ---------------------------------------------------------------------------
// 槽求值原语（CM6 ensureAll / ensureAddr / getAddr）
// ---------------------------------------------------------------------------

namespace detail {

int ensureAddr(EditorState::Impl& state, int addr)
{
    if ((addr & 1) != 0) {
        return SlotComputed; // 静态值恒已算
    }
    const std::size_t idx = static_cast<std::size_t>(addr >> 1);
    const int status = state.status[idx];
    if (status == SlotComputing) {
        throw std::invalid_argument("Cyclic dependency between fields and/or facets");
    }
    if ((status & SlotComputed) != 0) {
        return status;
    }
    state.status[idx] = SlotComputing;
    const int changed = state.computeSlot(state, static_cast<int>(idx));
    state.status[idx] = SlotComputed | changed;
    return state.status[idx];
}

std::shared_ptr<void> getAddr(const EditorState::Impl& state, int addr)
{
    if ((addr & 1) != 0) {
        return state.config->staticValues[static_cast<std::size_t>(addr >> 1)];
    }
    return state.values[static_cast<std::size_t>(addr >> 1)];
}

} // namespace detail

namespace {

// 地址表按 id 取地址；越界 / 缺席为 -1（对应 CM6 的 undefined ?? 1）。
int addressAt(const std::vector<int>& addresses, int id)
{
    return id >= 0 && id < static_cast<int>(addresses.size())
               ? addresses[static_cast<std::size_t>(id)]
               : -1;
}

// 任一地址求值后有变化则 true（CM6 ensureAll）。
bool ensureAll(EditorState::Impl& state, const std::vector<int>& addrs)
{
    bool changed = false;
    for (const int addr : addrs) {
        if ((detail::ensureAddr(state, addr) & detail::SlotChanged) != 0) {
            changed = true;
        }
    }
    return changed;
}

// 依赖值在新旧两态间是否同一（对应 CM6 reconfigure 里 `oldState.facet(dep)
// === state.facet(dep)` / `field(dep, false) == field(dep, false)`；按装箱
// 指针身份，缺席 facet 两边同落 facet.default、缺席 field 两边同为空）。
// CM6 的 state.facet(dep) / state.field(dep) 是惰性求值访问：依赖槽在本槽
// 之后才有地址时，须先把它求出来再比（否则会把「尚未计算」误判成「变了」）。
bool depValueSame(const EditorState::Impl& oldImpl, EditorState::Impl& curImpl, int id)
{
    const int oldAddr = oldImpl.config->addressOf(id);
    const int curAddr = curImpl.config->addressOf(id);
    if (oldAddr < 0 && curAddr < 0) {
        return true;
    }
    if (oldAddr < 0 || curAddr < 0) {
        return false;
    }
    (void)detail::ensureAddr(curImpl, curAddr);
    return detail::getAddr(oldImpl, oldAddr) == detail::getAddr(curImpl, curAddr);
}

// provider 数组逐元素同一对象（CM6 sameArray 的对象身份用法）。
bool sameArrayProviders(const std::vector<std::shared_ptr<const FacetProviderImpl>>& a,
                        const std::vector<std::shared_ptr<const FacetProviderImpl>>& b)
{
    if (a.size() != b.size()) {
        return false;
    }
    for (std::size_t i = 0; i < a.size(); ++i) {
        if (a[i].get() != b[i].get()) {
            return false;
        }
    }
    return true;
}

// ---------------------------------------------------------------------------
// FacetProvider.dynamicSlot（CM6 1622–1670）
// ---------------------------------------------------------------------------
SlotOps providerSlot(std::shared_ptr<const FacetProviderImpl> provider,
                     const std::vector<int>& addresses)
{
    const int addr = addressAt(addresses, provider->id());
    const int idx = addr >> 1;

    // 依赖分类：doc / selection 布尔；其余仅当地址为动态槽才进 depAddrs
    // （缺席 facet 或静态 facet 不进）。
    bool depDoc = false;
    bool depSel = false;
    std::vector<int> depAddrs;
    for (const Slot& dep : provider->dependencies) {
        if (dep.kind() == Slot::Kind::Doc) {
            depDoc = true;
        } else if (dep.kind() == Slot::Kind::Selection) {
            depSel = true;
        } else {
            const int depAddr = addressAt(addresses, dep.id());
            if (depAddr >= 0 && (depAddr & 1) == 0) {
                depAddrs.push_back(depAddr);
            }
        }
    }

    SlotOps ops;
    ops.create = [provider, idx](EditorState& state) {
        auto& impl = *state.configurationImpl();
        impl.values[static_cast<std::size_t>(idx)] = provider->getter(state);
        return detail::SlotChanged;
    };
    ops.update = [provider, idx, depDoc, depSel, depAddrs](EditorState& state,
                                                           const Transaction& tr) {
        auto& impl = *state.configurationImpl();
        const bool trigger = (depDoc && tr.docChanged())
                             || (depSel && (tr.docChanged() || tr.selection().has_value()))
                             || ensureAll(impl, depAddrs);
        if (trigger) {
            auto newValue = provider->getter(state);
            const auto& oldBox = impl.values[static_cast<std::size_t>(idx)];
            const bool same = provider->type == FacetProviderImpl::Type::Multi
                                  ? provider->facet->compareArrayErased(newValue, oldBox)
                                  : provider->facet->compareInputErased(newValue, oldBox);
            if (!same) {
                impl.values[static_cast<std::size_t>(idx)] = std::move(newValue);
                return detail::SlotChanged;
            }
        }
        return detail::SlotUnresolved;
    };
    ops.reconfigure = [provider, idx, depAddrs](EditorState& state, const EditorState& oldState) {
        auto& impl = *state.configurationImpl();
        auto& oldImpl = *oldState.configurationImpl();
        const int oldAddr = oldImpl.config->addressOf(provider->id());
        std::shared_ptr<void> newValue;
        if (oldAddr >= 0) {
            auto oldValue = detail::getAddr(oldImpl, oldAddr);
            // 依赖「没变」（doc / selection 依赖视作没变，照 CM6）或新值与
            // 旧值 compareInput 相等 → 复用旧值、返回 0。
            bool depsSame = true;
            for (const Slot& dep : provider->dependencies) {
                if (dep.kind() == Slot::Kind::Doc || dep.kind() == Slot::Kind::Selection) {
                    continue;
                }
                if (!depValueSame(oldImpl, impl, dep.id())) {
                    depsSame = false;
                    break;
                }
            }
            bool reuse = depsSame;
            if (!reuse) {
                newValue = provider->getter(state);
                reuse = provider->type == FacetProviderImpl::Type::Multi
                            ? provider->facet->compareArrayErased(newValue, oldValue)
                            : provider->facet->compareInputErased(newValue, oldValue);
            }
            if (reuse) {
                impl.values[static_cast<std::size_t>(idx)] = std::move(oldValue);
                return detail::SlotUnresolved;
            }
        } else {
            newValue = provider->getter(state);
        }
        impl.values[static_cast<std::size_t>(idx)] = std::move(newValue);
        return detail::SlotChanged;
    };
    return ops;
}

// ---------------------------------------------------------------------------
// dynamicFacetSlot：facet 聚合槽（CM6 1688–1737）
// ---------------------------------------------------------------------------
SlotOps dynamicFacetSlot(std::shared_ptr<const FacetBase> facet,
                         std::vector<std::shared_ptr<const FacetProviderImpl>> providers,
                         const std::vector<int>& addresses)
{
    std::vector<int> providerAddrs;
    std::vector<FacetProviderImpl::Type> providerTypes;
    providerAddrs.reserve(providers.size());
    providerTypes.reserve(providers.size());
    for (const auto& provider : providers) {
        providerAddrs.push_back(addressAt(addresses, provider->id()));
        providerTypes.push_back(provider->type);
    }
    // 仅动态 provider 地址参与 update 触发判定。
    std::vector<int> dynamic;
    for (const int providerAddr : providerAddrs) {
        if ((providerAddr & 1) == 0) {
            dynamic.push_back(providerAddr);
        }
    }
    const int idx = addressAt(addresses, facet->id()) >> 1;

    // 按 providers 顺序收集（Multi 展开）后 combine。
    auto collect = [facet, providerAddrs,
                    providerTypes](EditorState& state) -> std::shared_ptr<void> {
        auto& impl = *state.configurationImpl();
        std::vector<std::shared_ptr<void>> inputs;
        inputs.reserve(providerAddrs.size());
        for (std::size_t i = 0; i < providerAddrs.size(); ++i) {
            auto value = detail::getAddr(impl, providerAddrs[i]);
            if (providerTypes[i] == FacetProviderImpl::Type::Multi) {
                auto parts = facet->expandMultiErased(value);
                std::move(parts.begin(), parts.end(), std::back_inserter(inputs));
            } else {
                inputs.push_back(std::move(value));
            }
        }
        return facet->combineErased(std::move(inputs));
    };

    SlotOps ops;
    ops.create = [collect, providerAddrs, idx](EditorState& state) {
        auto& impl = *state.configurationImpl();
        for (const int providerAddr : providerAddrs) {
            (void)detail::ensureAddr(impl, providerAddr);
        }
        impl.values[static_cast<std::size_t>(idx)] = collect(state);
        return detail::SlotChanged;
    };
    ops.update = [facet, collect, dynamic, idx](EditorState& state, const Transaction&) {
        auto& impl = *state.configurationImpl();
        if (!ensureAll(impl, dynamic)) {
            return detail::SlotUnresolved;
        }
        auto value = collect(state);
        if (facet->compareErased(value, impl.values[static_cast<std::size_t>(idx)])) {
            return detail::SlotUnresolved;
        }
        impl.values[static_cast<std::size_t>(idx)] = std::move(value);
        return detail::SlotChanged;
    };
    ops.reconfigure = [facet, collect, providers, providerAddrs, idx](EditorState& state,
                                                                      const EditorState& oldState) {
        auto& impl = *state.configurationImpl();
        const auto& oldImpl = *oldState.configurationImpl();
        const bool depChanged = ensureAll(impl, providerAddrs);
        const std::vector<std::shared_ptr<const FacetProviderImpl>>* oldProviders = nullptr;
        auto it = oldImpl.config->facets.find(facet->id());
        if (it != oldImpl.config->facets.end()) {
            oldProviders = &it->second;
        }
        auto oldValue = oldState.facetValue(*facet);
        if (oldProviders != nullptr && !depChanged
            && sameArrayProviders(*oldProviders, providers)) {
            impl.values[static_cast<std::size_t>(idx)] = std::move(oldValue);
            return detail::SlotUnresolved;
        }
        auto value = collect(state);
        if (facet->compareErased(value, oldValue)) {
            impl.values[static_cast<std::size_t>(idx)] = std::move(oldValue);
            return detail::SlotUnresolved;
        }
        impl.values[static_cast<std::size_t>(idx)] = std::move(value);
        return detail::SlotChanged;
    };
    return ops;
}

// ---------------------------------------------------------------------------
// StateField.slot（CM6 1779–1808）
// ---------------------------------------------------------------------------
SlotOps fieldSlot(std::shared_ptr<const StateFieldBase> field, const std::vector<int>& addresses)
{
    const int idx = addressAt(addresses, field->id()) >> 1;

    SlotOps ops;
    ops.create = [field, idx](EditorState& state) {
        auto& impl = *state.configurationImpl();
        impl.values[static_cast<std::size_t>(idx)] = field->createValue(state);
        return detail::SlotChanged;
    };
    ops.update = [field, idx](EditorState& state, const Transaction& tr) {
        auto& impl = *state.configurationImpl();
        auto& oldBox = impl.values[static_cast<std::size_t>(idx)];
        auto value = field->updateValue(oldBox, tr);
        if (field->compareValues(oldBox, value)) {
            return detail::SlotUnresolved; // 保留旧值对象
        }
        impl.values[static_cast<std::size_t>(idx)] = std::move(value);
        return detail::SlotChanged;
    };
    ops.reconfigure = [field, idx](EditorState& state, const EditorState& oldState) {
        auto& impl = *state.configurationImpl();
        auto& oldImpl = *oldState.configurationImpl();
        // initField 覆盖条目变化 → 重新 create（CM6：reInit != oldInit）。
        const auto& curInits = *std::static_pointer_cast<const std::vector<FieldInit>>(
            state.facetValue(detail::initFieldFacet()));
        const auto& oldInits = *std::static_pointer_cast<const std::vector<FieldInit>>(
            oldState.facetValue(detail::initFieldFacet()));
        const FieldInit* reInit = nullptr;
        const FieldInit* oldInit = nullptr;
        for (const auto& init : curInits) {
            if (init.field.get() == field.get()) {
                reInit = &init;
                break;
            }
        }
        for (const auto& init : oldInits) {
            if (init.field.get() == field.get()) {
                oldInit = &init;
                break;
            }
        }
        if (reInit != nullptr
            && (oldInit == nullptr || reInit->identity.get() != oldInit->identity.get())) {
            impl.values[static_cast<std::size_t>(idx)] = reInit->create(state);
            return detail::SlotChanged;
        }
        // 旧配置里有该 field → 直接搬运旧值、返回 0（保留旧值对象）。
        const int oldAddr = oldImpl.config->addressOf(field->id());
        if (oldAddr >= 0) {
            impl.values[static_cast<std::size_t>(idx)] = detail::getAddr(oldImpl, oldAddr);
            return detail::SlotUnresolved;
        }
        impl.values[static_cast<std::size_t>(idx)] = field->createValue(state);
        return detail::SlotChanged;
    };
    return ops;
}

// ---------------------------------------------------------------------------
// flatten（CM6 1972–2022）
// ---------------------------------------------------------------------------

struct FlatItem
{
    const Extension::Node* node = nullptr;
    std::shared_ptr<const void> payload;
    bool isField = false;
};

std::vector<FlatItem> flattenExtension(const Extension& root,
                                       const std::map<int, Extension>& compartments,
                                       std::map<int, Extension>& newCompartments)
{
    // 5 个优先级桶（Highest → Lowest）。
    std::array<std::vector<FlatItem>, 5> buckets;
    // seen：按身份记录已注册优先级。数组 / prec / compartment 实例 / provider
    // 按节点指针；字段按字段句柄——CM6 里字段对象身份唯一，而 C++ 的
    // Extension(const StateField<T>&) 每次转换都产生新节点，拿节点当身份会让
    // 同一字段重复入桶、重复占槽。
    std::map<const void*, int> seen;
    std::function<void(const Extension&, int)> inner = [&](const Extension& ext, int precLevel) {
        const auto nodePtr = ext.node();
        if (!nodePtr) {
            return;
        }
        const Extension::Node* node = nodePtr.get();
        const void* key = node;
        if (node->kind == Extension::Node::Kind::Field) {
            key = node->payload.get();
        }
        auto knownIt = seen.find(key);
        if (knownIt != seen.end()) {
            const int known = knownIt->second;
            if (known <= precLevel) {
                return;
            }
            // 现在优先级更高：从旧桶移除（compartment 实例还要撤销登记）。
            auto& bucket = buckets[static_cast<std::size_t>(known)];
            for (auto it = bucket.begin(); it != bucket.end(); ++it) {
                const bool same = it->node == node || (it->isField && it->payload.get() == key);
                if (same) {
                    bucket.erase(it);
                    break;
                }
            }
            if (node->kind == Extension::Node::Kind::CompartmentInstance) {
                newCompartments.erase(node->compartmentId);
            }
        }
        seen[key] = precLevel;
        switch (node->kind) {
        case Extension::Node::Kind::Array: {
            for (const auto& childNode : node->children) {
                inner(Extension::fromNode(childNode), precLevel);
            }
            break;
        }
        case Extension::Node::Kind::CompartmentInstance: {
            if (newCompartments.find(node->compartmentId) != newCompartments.end()) {
                throw std::invalid_argument("Duplicate use of compartment in extensions");
            }
            // 有重配内容则用之（哪怕是空扩展），否则用实例内容。
            auto it = compartments.find(node->compartmentId);
            Extension content =
                it != compartments.end() ? it->second : Extension::fromNode(node->inner);
            newCompartments[node->compartmentId] = content;
            inner(content, precLevel);
            break;
        }
        case Extension::Node::Kind::Prec: {
            // 内层优先级覆盖外层。
            inner(Extension::fromNode(node->inner), node->prec);
            break;
        }
        case Extension::Node::Kind::Field: {
            auto field = std::static_pointer_cast<const StateFieldBase>(node->payload);
            buckets[static_cast<std::size_t>(precLevel)].push_back({node, field, true});
            if (field->provides().node()) {
                // provides 继承 field 的优先级。
                inner(field->provides(), precLevel);
            }
            break;
        }
        case Extension::Node::Kind::Provider: {
            auto provider = std::static_pointer_cast<const FacetProviderImpl>(node->payload);
            buckets[static_cast<std::size_t>(precLevel)].push_back({node, provider, false});
            if (provider->facet->extensions().node()) {
                // facet 的 enables 固定按 Default 注册。
                inner(provider->facet->extensions(), static_cast<int>(Prec::Default));
            }
            break;
        }
        }
    };
    inner(root, static_cast<int>(Prec::Default));

    std::vector<FlatItem> result;
    for (auto& bucket : buckets) {
        std::move(bucket.begin(), bucket.end(), std::back_inserter(result));
    }
    return result;
}

// ---------------------------------------------------------------------------
// Configuration.resolve（CM6 1922–1970）
// ---------------------------------------------------------------------------
} // namespace

std::shared_ptr<const Configuration>
Configuration::resolve(const Extension& base, const std::map<int, Extension>& compartments,
                       const EditorState* oldState)
{
    auto conf = std::shared_ptr<Configuration>(new Configuration());
    conf->base = base;
    std::map<int, Extension> newCompartments;
    const std::vector<FlatItem> flat = flattenExtension(base, compartments, newCompartments);
    conf->compartments = std::move(newCompartments);

    std::vector<std::shared_ptr<const StateFieldBase>> fields;
    std::map<int, std::vector<std::shared_ptr<const FacetProviderImpl>>> facetGroups;
    int maxId = -1;
    for (const FlatItem& item : flat) {
        if (item.isField) {
            auto field = std::static_pointer_cast<const StateFieldBase>(item.payload);
            maxId = std::max(maxId, field->id());
            fields.push_back(std::move(field));
        } else {
            auto provider = std::static_pointer_cast<const FacetProviderImpl>(item.payload);
            maxId = std::max({maxId, provider->id(), provider->facet->id()});
            facetGroups[provider->facet->id()].push_back(std::move(provider));
        }
    }
    conf->facets = facetGroups;
    conf->address.assign(static_cast<std::size_t>(maxId + 1), -1);
    conf->addressTypes.assign(static_cast<std::size_t>(maxId + 1), std::type_index(typeid(void)));

    // 先分配全部地址，地址齐了再实例化槽（槽闭包捕获地址表）。
    std::vector<std::function<SlotOps(const std::vector<int>&)>> slotFactories;
    for (const auto& field : fields) {
        conf->address[static_cast<std::size_t>(field->id())] =
            static_cast<int>(slotFactories.size()) << 1;
        conf->addressTypes[static_cast<std::size_t>(field->id())] = field->valueType();
        slotFactories.push_back(
            [field](const std::vector<int>& addresses) { return fieldSlot(field, addresses); });
    }

    const auto* oldFacets = oldState != nullptr ? &oldState->configuration()->facets : nullptr;
    // std::map 迭代 = facet id 升序（对应 JS 对象整数键升序）。
    for (const auto& [facetId, providers] : conf->facets) {
        const auto& facet = providers.front()->facet;
        std::vector<std::shared_ptr<const FacetProviderImpl>> oldProviders;
        if (oldFacets != nullptr) {
            auto it = oldFacets->find(facetId);
            if (it != oldFacets->end()) {
                oldProviders = it->second;
            }
        }
        const bool allStatic = std::all_of(providers.begin(), providers.end(), [](const auto& p) {
            return p->type == FacetProviderImpl::Type::Static;
        });
        if (allStatic) {
            // 全 Static：单个静态值地址。
            conf->address[static_cast<std::size_t>(facet->id())] =
                (static_cast<int>(conf->staticValues.size()) << 1) | 1;
            conf->addressTypes[static_cast<std::size_t>(facet->id())] = facet->outputType();
            if (sameArrayProviders(oldProviders, providers)) {
                conf->staticValues.push_back(oldState->facetValue(*facet));
            } else {
                std::vector<std::shared_ptr<void>> inputs;
                inputs.reserve(providers.size());
                for (const auto& provider : providers) {
                    inputs.push_back(provider->staticValue);
                }
                auto value = facet->combineErased(std::move(inputs));
                if (oldState != nullptr
                    && facet->compareErased(value, oldState->facetValue(*facet))) {
                    conf->staticValues.push_back(oldState->facetValue(*facet));
                } else {
                    conf->staticValues.push_back(std::move(value));
                }
            }
        } else {
            for (const auto& provider : providers) {
                if (provider->type == FacetProviderImpl::Type::Static) {
                    conf->address[static_cast<std::size_t>(provider->id())] =
                        (static_cast<int>(conf->staticValues.size()) << 1) | 1;
                    conf->staticValues.push_back(provider->staticValue);
                } else {
                    conf->address[static_cast<std::size_t>(provider->id())] =
                        static_cast<int>(slotFactories.size()) << 1;
                    slotFactories.push_back([provider](const std::vector<int>& addresses) {
                        return providerSlot(provider, addresses);
                    });
                }
            }
            conf->address[static_cast<std::size_t>(facet->id())] =
                static_cast<int>(slotFactories.size()) << 1;
            conf->addressTypes[static_cast<std::size_t>(facet->id())] = facet->outputType();
            slotFactories.push_back(
                [facet, providers](const std::vector<int>& addresses) -> SlotOps {
                    return dynamicFacetSlot(facet, providers, addresses);
                });
        }
    }

    // 地址全部分配完后再实例化槽。
    conf->dynamicSlots.reserve(slotFactories.size());
    for (auto& factory : slotFactories) {
        conf->dynamicSlots.push_back(factory(conf->address));
    }
    conf->statusTemplate.assign(conf->dynamicSlots.size(), detail::SlotUnresolved);
    return conf;
}

} // namespace quickmirror
