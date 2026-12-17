// M1 内核：EditorState 实现（create / update / applyTransaction / 槽访问）。
//
// 算法移植自 CodeMirror 6 @codemirror/state 的 EditorState（构造 / field /
// update / applyTransaction / facet / create）（MIT，作者 Marijn Haverbeke）。
// 出处与许可见 src/core/NOTICE。
#include <quickmirror/core/state.h>

#include <stdexcept>
#include <utility>

namespace quickmirror {

namespace {

// CM6 asArray(base).concat(value)：base 是数组节点则拼接，否则包裹。
Extension appendToConfig(const Extension& base, Extension append)
{
    const auto node = base.node();
    std::vector<std::shared_ptr<Extension::Node>> childNodes;
    if (node && node->kind == Extension::Node::Kind::Array) {
        childNodes = node->children;
    } else if (node) {
        childNodes.push_back(node);
    }
    std::vector<Extension> items;
    items.reserve(childNodes.size() + 1);
    for (const auto& childNode : childNodes) {
        items.push_back(Extension::fromNode(childNode));
    }
    items.push_back(std::move(append));
    return Extension(std::move(items));
}

// 槽操作期间的构造期状态句柄（共享同一实现体）。槽签名收左值引用，
// 统一经此构造具名句柄。
EditorState handleFor(EditorState::Impl& impl)
{
    return EditorState::fromImpl(impl.shared_from_this());
}

} // namespace

// ---------------------------------------------------------------------------
// 构造 / 工厂
// ---------------------------------------------------------------------------

EditorState EditorState::create(EditorStateConfig config)
{
    auto conf = Configuration::resolve(config.extensions, {}, nullptr);
    Text doc;
    if (auto* text = std::get_if<Text>(&config.doc)) {
        doc = std::move(*text);
    } else if (auto* str = std::get_if<QString>(&config.doc)) {
        // CM6：Text.of((config.doc || "").split(staticFacet(lineSeparator) ||
        // DefaultSplit))——配置了行分隔符则按该字面量拆行，否则按缺省
        // 分隔符（\r\n?|\n，与 Text::fromString 一致）。
        const std::shared_ptr<void> sepBox = conf->staticFacetValue(lineSeparator());
        const std::optional<QString>& sep =
            *std::static_pointer_cast<const std::optional<QString>>(sepBox);
        doc = sep.has_value() ? Text::of(str->split(*sep)) : Text::fromString(*str);
    } else {
        doc = Text::empty();
    }
    EditorSelection selection = config.selection ? *config.selection : EditorSelection::single(0);
    checkSelection(selection, doc.length());
    // 不允许多选时折叠为单 range（CM6 create）。
    auto multiBox = conf->staticFacetValue(allowMultipleSelections());
    if (!*std::static_pointer_cast<const bool>(multiBox)) {
        selection = selection.asSingle();
    }
    std::vector<std::shared_ptr<void>> nullValues(conf->dynamicSlots.size(), nullptr);
    auto createDispatch = [](EditorState::Impl& impl, int idx) -> int {
        EditorState handle = handleFor(impl);
        return impl.config->dynamicSlots[static_cast<std::size_t>(idx)].create(handle);
    };
    return build(std::move(conf), std::move(doc), std::move(selection), std::move(nullValues),
                 std::move(createDispatch), nullptr);
}

EditorState EditorState::build(std::shared_ptr<const Configuration> conf, Text doc,
                               EditorSelection selection, std::vector<std::shared_ptr<void>> values,
                               std::function<int(Impl&, int)> computeSlot, const Transaction* tr)
{
    auto impl = std::make_shared<Impl>();
    impl->config = std::move(conf);
    impl->doc = std::move(doc);
    impl->selection = std::move(selection);
    impl->values = std::move(values);
    impl->status = impl->config->statusTemplate;
    impl->computeSlot = std::move(computeSlot);
    EditorState state(std::move(impl));
    // CM6：先回填 tr._state，再急切求值全部槽——保证 update 内经 tr.state
    // 读到新状态（S' 黄金用例的语义依据）。
    if (tr != nullptr) {
        tr->m_state = std::make_shared<EditorState>(state);
    }
    for (int i = 0; i < static_cast<int>(state.m_impl->config->dynamicSlots.size()); ++i) {
        (void)detail::ensureAddr(*state.m_impl, i << 1);
    }
    state.m_impl->computeSlot = nullptr;
    return state;
}

// ---------------------------------------------------------------------------
// 访问器 / 擦除访问
// ---------------------------------------------------------------------------

const Text& EditorState::doc() const { return m_impl->doc; }

const EditorSelection& EditorState::selection() const { return m_impl->selection; }

std::shared_ptr<void> EditorState::facetValue(const FacetBase& facet) const
{
    const int addr = m_impl->config->addressOf(facet.id());
    if (addr < 0) {
        return facet.defaultValueBoxed();
    }
    if (m_impl->computeSlot) {
        (void)detail::ensureAddr(*m_impl, addr);
    }
    return detail::getAddr(*m_impl, addr);
}

std::shared_ptr<void> EditorState::fieldValue(const StateFieldBase& field, bool require) const
{
    const int addr = m_impl->config->addressOf(field.id());
    if (addr < 0) {
        if (require) {
            throw std::invalid_argument("Field is not present in this state");
        }
        return nullptr;
    }
    if (m_impl->computeSlot) {
        (void)detail::ensureAddr(*m_impl, addr);
    }
    return detail::getAddr(*m_impl, addr);
}

void EditorState::checkValueType(int id, const std::type_info& expected) const
{
    const int addr = m_impl->config->addressOf(id);
    if (addr < 0) {
        return;
    }
    const std::type_index recorded = m_impl->config->addressTypes[static_cast<std::size_t>(id)];
    if (recorded != std::type_index(expected)) {
        throw std::invalid_argument("Field/facet 值类型与该 id 记录的装箱类型不符");
    }
}

const Facet<bool, bool>& EditorState::allowMultipleSelections()
{
    // CM6 allowMultipleSelections：静态 facet，combine = any。
    static const Facet<bool, bool> facet = Facet<bool, bool>::define(Facet<bool, bool>::Config {
        .combine =
            [](const std::vector<bool>& values) {
                return std::any_of(values.begin(), values.end(), [](bool value) { return value; });
            },
        .isStatic = true,
    });
    return facet;
}

const Facet<int, int>& EditorState::tabSizeFacet()
{
    // CM6 EditorState.tabSize：combine 取首个值，缺省 4。
    static const Facet<int, int> facet = Facet<int, int>::define(Facet<int, int>::Config {
        .combine =
            [](const std::vector<int>& values) { return values.empty() ? 4 : values.front(); },
    });
    return facet;
}

const Facet<QString, std::optional<QString>>& EditorState::lineSeparator()
{
    // CM6 lineSeparator：静态 facet，combine 取首个值，缺省 undefined
    // （C++ 用 nullopt 表达）。
    static const Facet<QString, std::optional<QString>> facet =
        Facet<QString, std::optional<QString>>::define(
            Facet<QString, std::optional<QString>>::Config {
                .combine = [](const std::vector<QString>& values) -> std::optional<QString> {
                    if (values.empty()) {
                        return std::nullopt;
                    }
                    return values.front();
                },
                .isStatic = true,
            });
    return facet;
}

const Facet<bool, bool>& EditorState::readOnlyFacet()
{
    // CM6 readOnly：combine 取首个值，缺省 false。
    static const Facet<bool, bool> facet = Facet<bool, bool>::define(Facet<bool, bool>::Config {
        .combine =
            [](const std::vector<bool>& values) { return values.empty() ? false : values.front(); },
    });
    return facet;
}

const Facet<ChangeFilter>& EditorState::changeFilter()
{
    // CM6 changeFilter / transactionFilter / transactionExtender：无 combine
    // （恒等，值为函数数组）。函数类型不可 ==，比较显式取「恒变」——对应
    // CM6 函数对象的 === 身份（两个独立注册的函数对象恒不相等；同一 provider
    // 复用走装箱指针身份短路，不经 compare），见设计文档 §5A。
    static const Facet<ChangeFilter> facet =
        Facet<ChangeFilter>::define(Facet<ChangeFilter>::Config {
            .compare = [](const std::vector<ChangeFilter>&,
                          const std::vector<ChangeFilter>&) { return false; },
            .compareInput = [](const ChangeFilter&, const ChangeFilter&) { return false; },
        });
    return facet;
}

const Facet<TransactionFilter>& EditorState::transactionFilter()
{
    static const Facet<TransactionFilter> facet =
        Facet<TransactionFilter>::define(Facet<TransactionFilter>::Config {
            .compare = [](const std::vector<TransactionFilter>&,
                          const std::vector<TransactionFilter>&) { return false; },
            .compareInput = [](const TransactionFilter&,
                               const TransactionFilter&) { return false; },
        });
    return facet;
}

const Facet<TransactionExtender>& EditorState::transactionExtender()
{
    static const Facet<TransactionExtender> facet =
        Facet<TransactionExtender>::define(Facet<TransactionExtender>::Config {
            .compare = [](const std::vector<TransactionExtender>&,
                          const std::vector<TransactionExtender>&) { return false; },
            .compareInput = [](const TransactionExtender&,
                               const TransactionExtender&) { return false; },
        });
    return facet;
}

int EditorState::tabSize() const { return facet(tabSizeFacet()); }

bool EditorState::readOnly() const { return facet(readOnlyFacet()); }

QString EditorState::lineBreak() const
{
    const std::optional<QString> sep = facet(lineSeparator());
    return sep.has_value() ? *sep : QStringLiteral("\n");
}

Text EditorState::toText(const QString& string) const
{
    // CM6：Text.of(string.split(this.facet(lineSeparator) || DefaultSplit))。
    // 配置了分隔符则按该字面量拆行（KeepEmptyParts 对应 JS split 的空段
    // 保留）；未配置则与 Text::fromString 的 \r\n?|\n 规范化拆行一致。
    const std::optional<QString> sep = facet(lineSeparator());
    if (sep.has_value()) {
        return Text::of(string.split(*sep));
    }
    return Text::fromString(string);
}

QString EditorState::sliceDoc(int from, std::optional<int> to) const
{
    return doc().sliceString(from, to.value_or(doc().length()), lineBreak());
}

ChangeSet EditorState::changes(std::optional<ChangeSpec> spec) const
{
    if (!spec.has_value()) {
        return ChangeSet::empty(doc().length());
    }
    if (auto* changeSet = std::get_if<ChangeSet>(&spec->value)) {
        return *changeSet;
    }
    return ChangeSet::of(*spec, doc().length());
}

TransactionSpec EditorState::replaceSelection(const Text& text) const
{
    // CM6：changeByRange(range => ({changes: {from, to, insert: text},
    // range: cursor(range.from + text.length, -1)}))。ChangeByRangeResult 持有
    // 无缺省构造的 SelectionRange，用聚合初始化整段构造。
    return changeByRange([&text](const SelectionRange& range) {
        SingleChangeSpec change;
        change.from = range.from();
        change.to = range.to();
        change.insert = text;
        return ChangeByRangeResult {ChangeSpec {std::move(change)},
                                    EditorSelection::cursor(range.from() + text.length(), -1),
                                    {}};
    });
}

TransactionSpec EditorState::replaceSelection(const QString& text) const
{
    return replaceSelection(toText(text));
}

TransactionSpec
EditorState::changeByRange(const std::function<ChangeByRangeResult(const SelectionRange&)>& f) const
{
    // CM6 EditorState.changeByRange（2656–2676）逐行移植：第一个 range 直接
    // 落地；之后每个 range 的 changes 先 map 到已合并变更之后，已有 ranges /
    // effects 映射过新变更，新 range / 新 effects 映射过 mapBy。
    const EditorSelection& sel = selection();
    const ChangeByRangeResult result1 = f(sel.ranges().front());
    ChangeSet total = changes(result1.changes);
    std::vector<SelectionRange> ranges {result1.range};
    std::vector<StateEffect> effects = result1.effects;
    for (std::size_t i = 1; i < sel.ranges().size(); ++i) {
        const ChangeByRangeResult result = f(sel.ranges()[i]);
        const ChangeSet newChanges = changes(result.changes);
        const ChangeSet newMapped = newChanges.map(total);
        for (std::size_t j = 0; j < i; ++j) {
            ranges[j] = ranges[j].map(newMapped);
        }
        const ChangeSet mapBy = total.mapDesc(newChanges, true);
        ranges.push_back(result.range.map(mapBy));
        total = total.compose(newMapped);
        std::vector<StateEffect> mappedOld = mapEffects(effects, newMapped);
        std::vector<StateEffect> mappedNew = mapEffects(result.effects, mapBy);
        mappedOld.insert(mappedOld.end(), mappedNew.begin(), mappedNew.end());
        effects = std::move(mappedOld);
    }
    TransactionSpec spec;
    spec.changes = ChangeSpec {std::move(total)};
    spec.selection = EditorSelection::create(std::move(ranges), sel.mainIndex());
    spec.effects = std::move(effects);
    return spec;
}

// ---------------------------------------------------------------------------
// 事务
// ---------------------------------------------------------------------------

Transaction EditorState::update(std::vector<TransactionSpec> specs) const
{
    return detail::resolveTransaction(*this, std::move(specs));
}

Transaction EditorState::update(TransactionSpec spec) const
{
    std::vector<TransactionSpec> specs;
    specs.push_back(std::move(spec));
    return detail::resolveTransaction(*this, std::move(specs));
}

Transaction EditorState::update() const { return detail::resolveTransaction(*this, {}); }

void EditorState::applyTransaction(const Transaction& tr) const
{
    std::shared_ptr<const Configuration> conf = m_impl->config;
    Extension base = conf->base;
    std::map<int, Extension> compartments = conf->compartments;
    bool confValid = true;
    for (const StateEffect& effect : tr.effects()) {
        if (effect.is(detail::compartmentReconfigureEffect())) {
            // 首次触发时克隆 compartments 表（CM6：conf = null）。
            if (confValid) {
                compartments = conf->compartments;
                confValid = false;
            }
            const auto& spec = effect.value<detail::CompartmentReconfigure>();
            compartments[spec.compartment.id()] = spec.extension;
        } else if (effect.is(reconfigureEffect())) {
            confValid = false;
            base = effect.value<Extension>();
        } else if (effect.is(appendConfigEffect())) {
            confValid = false;
            base = appendToConfig(base, effect.value<Extension>());
        }
    }

    std::vector<std::shared_ptr<void>> startValues;
    std::shared_ptr<const Configuration> newConf = conf;
    if (!confValid) {
        // 配置变了：重 resolve + 中间态（values 全 null，computeSlot = 槽的
        // reconfigure），中间态求值完后取其 values 作为 startValues。
        newConf = Configuration::resolve(base, compartments, this);
        std::vector<std::shared_ptr<void>> nullValues(newConf->dynamicSlots.size(), nullptr);
        auto oldImpl = m_impl;
        auto reconfDispatch = [oldImpl](EditorState::Impl& impl, int idx) -> int {
            EditorState handle = handleFor(impl);
            EditorState oldHandle = EditorState::fromImpl(oldImpl);
            return impl.config->dynamicSlots[static_cast<std::size_t>(idx)].reconfigure(handle,
                                                                                        oldHandle);
        };
        EditorState intermediate = build(newConf, m_impl->doc, m_impl->selection,
                                         std::move(nullValues), std::move(reconfDispatch), nullptr);
        startValues = std::move(intermediate.m_impl->values);
    } else {
        startValues = m_impl->values; // 装箱指针共享（CM6 values.slice()）
    }

    // 不允许多选时折叠为单 range。
    EditorSelection selection = tr.newSelection();
    if (!facet(allowMultipleSelections())) {
        selection = selection.asSingle();
    }

    auto updateDispatch = [&tr](EditorState::Impl& impl, int idx) -> int {
        EditorState handle = handleFor(impl);
        return impl.config->dynamicSlots[static_cast<std::size_t>(idx)].update(handle, tr);
    };
    // 构造最终状态（build 内部回填 tr.m_state）。
    (void)build(std::move(newConf), tr.newDoc(), std::move(selection), std::move(startValues),
                std::move(updateDispatch), &tr);
}

} // namespace quickmirror
