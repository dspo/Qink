#include "QuickIdeaEditorLayout.h"

#include <QSet>
#include <QVariantList>
#include <QVariantMap>
#include <algorithm>
#include <utility>

namespace {

constexpr double kMinRatio = 0.08;
constexpr double kMaxRatio = 0.92;
constexpr int kMaxRestoreDepth = 64;

[[nodiscard]] QString paddedId(const QString &prefix, int number) {
    return QStringLiteral("%1-%2").arg(prefix).arg(number);
}

[[nodiscard]] bool isEdgeZone(const QString &zone) {
    return zone == QLatin1String("left") || zone == QLatin1String("right") ||
           zone == QLatin1String("top") || zone == QLatin1String("bottom");
}

}  // namespace

QuickIdeaEditorLayout::QuickIdeaEditorLayout(QObject *parent) : QObject(parent) {
    m_root = makeTabs(QStringLiteral("pane-1"), {}, {});
    m_activePaneId = QStringLiteral("pane-1");
    m_paneIdsCache = {QStringLiteral("pane-1")};
    m_splitIdsCache.clear();
}

QuickIdeaEditorLayout::~QuickIdeaEditorLayout() = default;

std::unique_ptr<QuickIdeaEditorLayout::Node> QuickIdeaEditorLayout::makeTabs(
    const QString &id, const QStringList &tabs, const QString &activeDoc) {
    auto node = std::make_unique<Node>();
    node->kind = Node::Kind::Tabs;
    node->id = id;
    node->tabs = tabs;
    node->activeDoc = activeDoc;
    return node;
}

QString QuickIdeaEditorLayout::nextId(const char *prefix) {
    return paddedId(QString::fromLatin1(prefix), m_nextId++);
}

QuickIdeaEditorLayout::Node *QuickIdeaEditorLayout::findTabs(Node *node,
                                                             const QString &paneId) const {
    if (node == nullptr) return nullptr;
    if (node->kind == Node::Kind::Tabs) return node->id == paneId ? node : nullptr;
    if (Node *found = findTabs(node->first.get(), paneId)) return found;
    return findTabs(node->second.get(), paneId);
}

QuickIdeaEditorLayout::Node *QuickIdeaEditorLayout::findSplit(Node *node,
                                                              const QString &splitId) const {
    if (node == nullptr || node->kind != Node::Kind::Split) return nullptr;
    if (node->id == splitId) return node;
    if (Node *found = findSplit(node->first.get(), splitId)) return found;
    return findSplit(node->second.get(), splitId);
}

std::unique_ptr<QuickIdeaEditorLayout::Node> &QuickIdeaEditorLayout::slotFor(
    std::unique_ptr<Node> &node, const QString &paneId) {
    if (node->kind == Node::Kind::Tabs) return node;
    if (findTabs(node->first.get(), paneId) != nullptr) return slotFor(node->first, paneId);
    return slotFor(node->second, paneId);
}

void QuickIdeaEditorLayout::collapseEmpty(std::unique_ptr<Node> &node, const QString &paneId) {
    if (node == nullptr) return;
    if (node->kind == Node::Kind::Tabs) {
        if (node->id == paneId && node->tabs.isEmpty()) node.reset();
        return;
    }
    collapseEmpty(node->first, paneId);
    collapseEmpty(node->second, paneId);
    if (node == nullptr) return;
    if (node->first == nullptr && node->second == nullptr) {
        node.reset();
        return;
    }
    if (node->first == nullptr)
        node = std::move(node->second);
    else if (node->second == nullptr)
        node = std::move(node->first);
}

QStringList QuickIdeaEditorLayout::collectPaneIds(const Node *node) const {
    QStringList out;
    if (node == nullptr) return out;
    if (node->kind == Node::Kind::Tabs) {
        out.append(node->id);
        return out;
    }
    out.append(collectPaneIds(node->first.get()));
    out.append(collectPaneIds(node->second.get()));
    return out;
}

QStringList QuickIdeaEditorLayout::collectSplitIds(const Node *node) const {
    QStringList out;
    if (node == nullptr || node->kind != Node::Kind::Split) return out;
    out.append(node->id);
    out.append(collectSplitIds(node->first.get()));
    out.append(collectSplitIds(node->second.get()));
    return out;
}

void QuickIdeaEditorLayout::notifyLayoutChanged() {
    ++m_revision;
    const QStringList paneIdList = collectPaneIds(m_root.get());
    const QStringList splitIdList = collectSplitIds(m_root.get());
    const bool structureDidChange = paneIdList != m_paneIdsCache || splitIdList != m_splitIdsCache;
    m_paneIdsCache = paneIdList;
    m_splitIdsCache = splitIdList;
    emit changed();
    if (structureDidChange) {
        ++m_geometryRevision;
        emit structureChanged();
        emit geometryChanged();
    }
}

void QuickIdeaEditorLayout::collectPanes(const Node *node, QVariantList &out) const {
    if (node == nullptr) return;
    if (node->kind == Node::Kind::Tabs) {
        QVariantList tabs;
        for (const QString &doc : node->tabs) tabs.append(doc);
        out.append(QVariantMap{
            {QStringLiteral("paneId"), node->id},
            {QStringLiteral("activeDocId"), node->activeDoc},
            {QStringLiteral("tabs"), tabs},
        });
        return;
    }
    collectPanes(node->first.get(), out);
    collectPanes(node->second.get(), out);
}

void QuickIdeaEditorLayout::collectPaneRects(const Node *node, double x, double y, double w,
                                             double h, QVariantList &out) const {
    if (node == nullptr) return;
    if (node->kind == Node::Kind::Tabs) {
        out.append(QVariantMap{
            {QStringLiteral("paneId"), node->id},
            {QStringLiteral("x"), x},
            {QStringLiteral("y"), y},
            {QStringLiteral("w"), w},
            {QStringLiteral("h"), h},
        });
        return;
    }
    const double ratio = node->ratio;
    if (node->horizontal) {
        collectPaneRects(node->first.get(), x, y, w * ratio, h, out);
        collectPaneRects(node->second.get(), x + w * ratio, y, w * (1.0 - ratio), h, out);
        return;
    }
    collectPaneRects(node->first.get(), x, y, w, h * ratio, out);
    collectPaneRects(node->second.get(), x, y + h * ratio, w, h * (1.0 - ratio), out);
}

void QuickIdeaEditorLayout::collectSplits(const Node *node, double x, double y, double w, double h,
                                          QVariantList &out) const {
    if (node == nullptr || node->kind != Node::Kind::Split) return;
    out.append(QVariantMap{
        {QStringLiteral("splitId"), node->id},
        {QStringLiteral("orientation"),
         node->horizontal ? QStringLiteral("h") : QStringLiteral("v")},
        {QStringLiteral("ratio"), node->ratio},
        {QStringLiteral("x"), x},
        {QStringLiteral("y"), y},
        {QStringLiteral("w"), w},
        {QStringLiteral("h"), h},
    });
    const double ratio = node->ratio;
    if (node->horizontal) {
        collectSplits(node->first.get(), x, y, w * ratio, h, out);
        collectSplits(node->second.get(), x + w * ratio, y, w * (1.0 - ratio), h, out);
        return;
    }
    collectSplits(node->first.get(), x, y, w, h * ratio, out);
    collectSplits(node->second.get(), x, y + h * ratio, w, h * (1.0 - ratio), out);
}

QVariantList QuickIdeaEditorLayout::panes() const {
    QVariantList out;
    if (m_root == nullptr) return out;
    collectPanes(m_root.get(), out);
    return out;
}

QVariantList QuickIdeaEditorLayout::paneIds() const {
    QVariantList out;
    const QStringList ids = collectPaneIds(m_root.get());
    for (const QString &id : ids) out.append(id);
    return out;
}

QVariantList QuickIdeaEditorLayout::splitIds() const {
    QVariantList out;
    const QStringList ids = collectSplitIds(m_root.get());
    for (const QString &id : ids) out.append(id);
    return out;
}

QVariantMap QuickIdeaEditorLayout::paneData(const QString &paneId) const {
    Node *node = findTabs(m_root.get(), paneId);
    if (node == nullptr) return {};
    QVariantList tabs;
    for (const QString &doc : node->tabs) tabs.append(doc);
    return {{QStringLiteral("paneId"), node->id},
            {QStringLiteral("activeDocId"), node->activeDoc},
            {QStringLiteral("tabs"), tabs}};
}

QVariantMap QuickIdeaEditorLayout::splitGeometry(const QString &splitId) const {
    const QVariantList list = splits();
    for (const QVariant &value : list) {
        const QVariantMap map = value.toMap();
        if (map.value(QStringLiteral("splitId")).toString() == splitId) {
            return map;
        }
    }
    return {};
}

QVariantList QuickIdeaEditorLayout::paneRects() const {
    QVariantList out;
    if (m_root == nullptr) return out;
    collectPaneRects(m_root.get(), 0.0, 0.0, 1.0, 1.0, out);
    return out;
}

QVariantList QuickIdeaEditorLayout::splits() const {
    QVariantList out;
    if (m_root == nullptr) return out;
    collectSplits(m_root.get(), 0.0, 0.0, 1.0, 1.0, out);
    return out;
}

QString QuickIdeaEditorLayout::activeDocId() const {
    if (Node *node = findTabs(m_root.get(), m_activePaneId); node != nullptr) {
        return node->activeDoc;
    }
    return {};
}

void QuickIdeaEditorLayout::ensureActivePane() {
    if (m_root == nullptr) {
        m_activePaneId.clear();
        return;
    }
    if (findTabs(m_root.get(), m_activePaneId) != nullptr) return;
    Node *node = m_root.get();
    while (node != nullptr && node->kind == Node::Kind::Split) node = node->first.get();
    m_activePaneId = node != nullptr ? node->id : QString();
}

void QuickIdeaEditorLayout::activatePane(const QString &paneId) {
    if (findTabs(m_root.get(), paneId) == nullptr || m_activePaneId == paneId) return;
    m_activePaneId = paneId;
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::activateTab(const QString &paneId, const QString &docId) {
    Node *node = findTabs(m_root.get(), paneId);
    if (node == nullptr || !node->tabs.contains(docId)) return;
    if (node->activeDoc == docId && m_activePaneId == paneId) return;
    node->activeDoc = docId;
    m_activePaneId = paneId;
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::openDoc(const QString &docId) {
    const QVariantList current = panes();
    for (const QVariant &pv : current) {
        const QVariantMap pane = pv.toMap();
        const QString paneId = pane.value(QStringLiteral("paneId")).toString();
        Node *node = findTabs(m_root.get(), paneId);
        if (node != nullptr && node->tabs.contains(docId)) {
            activateTab(paneId, docId);
            return;
        }
    }
    if (m_root == nullptr) {
        m_root = makeTabs(nextId("pane"), {}, {});
        m_activePaneId = m_root->id;
    }
    Node *active = findTabs(m_root.get(), m_activePaneId);
    if (active == nullptr) {
        Node *node = m_root.get();
        while (node != nullptr && node->kind == Node::Kind::Split) node = node->first.get();
        active = node;
        if (active != nullptr) m_activePaneId = active->id;
    }
    if (active == nullptr) return;
    active->tabs.append(docId);
    active->activeDoc = docId;
    notifyLayoutChanged();
}

bool QuickIdeaEditorLayout::dropOnPane(const QString &docId, const QString &fromPaneId,
                                       const QString &targetPaneId, int insertIndex) {
    Node *source = findTabs(m_root.get(), fromPaneId);
    Node *target = findTabs(m_root.get(), targetPaneId);
    if (source == nullptr || target == nullptr) return false;
    const int oldIndex = static_cast<int>(source->tabs.indexOf(docId));
    if (oldIndex < 0) return false;
    if (source == target) {
        // 同 pane 中心落点（无插入位）按规格 §2.4.3 回原位/无操作，不把 tab 挪到末尾。
        if (insertIndex < 0) return false;
        source->tabs.removeAt(oldIndex);
        int index = insertIndex;
        if (index > oldIndex) --index;
        index = std::clamp(index, 0, static_cast<int>(source->tabs.size()));
        source->tabs.insert(index, docId);
        source->activeDoc = docId;
        m_activePaneId = targetPaneId;
        notifyLayoutChanged();
        return true;
    }
    source->tabs.removeAt(oldIndex);
    if (source->activeDoc == docId) {
        source->activeDoc =
            source->tabs.isEmpty()
                ? QString()
                : source->tabs.at(std::min(oldIndex, static_cast<int>(source->tabs.size()) - 1));
    }
    if (source->tabs.isEmpty()) collapseEmpty(m_root, fromPaneId);
    target = findTabs(m_root.get(), targetPaneId);
    if (target == nullptr) return false;
    int index = insertIndex;
    if (index < 0) index = static_cast<int>(target->tabs.size());
    index = std::clamp(index, 0, static_cast<int>(target->tabs.size()));
    target->tabs.insert(index, docId);
    target->activeDoc = docId;
    m_activePaneId = targetPaneId;
    ensureActivePane();
    notifyLayoutChanged();
    return true;
}

bool QuickIdeaEditorLayout::dropOnEdge(const QString &docId, const QString &fromPaneId,
                                       const QString &targetPaneId, const QString &zone) {
    if (!isEdgeZone(zone)) return false;
    Node *source = findTabs(m_root.get(), fromPaneId);
    Node *target = findTabs(m_root.get(), targetPaneId);
    if (source == nullptr || target == nullptr) return false;
    const int oldIndex = static_cast<int>(source->tabs.indexOf(docId));
    if (oldIndex < 0) return false;
    if (source == target && source->tabs.size() <= 1) return false;

    source->tabs.removeAt(oldIndex);
    if (source->activeDoc == docId) {
        source->activeDoc =
            source->tabs.isEmpty()
                ? QString()
                : source->tabs.at(std::min(oldIndex, static_cast<int>(source->tabs.size()) - 1));
    }
    if (source != target && source->tabs.isEmpty()) collapseEmpty(m_root, fromPaneId);

    auto &slot = slotFor(m_root, targetPaneId);
    auto existing = std::move(slot);
    const bool horizontal = zone == QLatin1String("left") || zone == QLatin1String("right");
    const bool newFirst = zone == QLatin1String("left") || zone == QLatin1String("top");
    const QString newPaneId = nextId("pane");
    auto added = makeTabs(newPaneId, {docId}, docId);
    auto split = std::make_unique<Node>();
    split->kind = Node::Kind::Split;
    split->id = nextId("split");
    split->horizontal = horizontal;
    if (newFirst) {
        split->first = std::move(added);
        split->second = std::move(existing);
    } else {
        split->first = std::move(existing);
        split->second = std::move(added);
    }
    slot = std::move(split);
    m_activePaneId = newPaneId;
    notifyLayoutChanged();
    return true;
}

bool QuickIdeaEditorLayout::duplicateOnEdge(const QString &docId, const QString &paneId,
                                            const QString &zone) {
    if (!isEdgeZone(zone)) return false;
    Node *target = findTabs(m_root.get(), paneId);
    if (target == nullptr || !target->tabs.contains(docId)) return false;
    auto &slot = slotFor(m_root, paneId);
    auto existing = std::move(slot);
    const bool horizontal = zone == QLatin1String("left") || zone == QLatin1String("right");
    const bool newFirst = zone == QLatin1String("left") || zone == QLatin1String("top");
    const QString newPaneId = nextId("pane");
    auto added = makeTabs(newPaneId, {docId}, docId);
    auto split = std::make_unique<Node>();
    split->kind = Node::Kind::Split;
    split->id = nextId("split");
    split->horizontal = horizontal;
    if (newFirst) {
        split->first = std::move(added);
        split->second = std::move(existing);
    } else {
        split->first = std::move(existing);
        split->second = std::move(added);
    }
    slot = std::move(split);
    m_activePaneId = newPaneId;
    notifyLayoutChanged();
    return true;
}

bool QuickIdeaEditorLayout::moveTab(const QString &docId, const QString &fromPaneId,
                                    const QString &targetPaneId, int insertIndex) {
    return dropOnPane(docId, fromPaneId, targetPaneId, insertIndex);
}

bool QuickIdeaEditorLayout::reorderTab(const QString &docId, const QString &paneId,
                                       int insertIndex) {
    return dropOnPane(docId, paneId, paneId, insertIndex);
}

void QuickIdeaEditorLayout::closeTab(const QString &paneId, const QString &docId) {
    Node *node = findTabs(m_root.get(), paneId);
    if (node == nullptr) return;
    const int index = static_cast<int>(node->tabs.indexOf(docId));
    if (index < 0) return;
    node->tabs.removeAt(index);
    if (node->activeDoc == docId || !node->tabs.contains(node->activeDoc)) {
        node->activeDoc =
            node->tabs.isEmpty()
                ? QString()
                : node->tabs.at(std::min(index, static_cast<int>(node->tabs.size()) - 1));
    }
    if (node->tabs.isEmpty()) collapseEmpty(m_root, paneId);
    ensureActivePane();
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::closeOtherTabs(const QString &paneId, const QString &keepDocId) {
    Node *node = findTabs(m_root.get(), paneId);
    if (node == nullptr || !node->tabs.contains(keepDocId)) return;
    if (node->tabs.size() == 1) return;
    node->tabs = {keepDocId};
    node->activeDoc = keepDocId;
    m_activePaneId = paneId;
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::closeTabsToRight(const QString &paneId, const QString &docId) {
    Node *node = findTabs(m_root.get(), paneId);
    if (node == nullptr) return;
    const int index = static_cast<int>(node->tabs.indexOf(docId));
    if (index < 0 || index == static_cast<int>(node->tabs.size()) - 1) return;
    node->tabs = node->tabs.mid(0, index + 1);
    if (!node->tabs.contains(node->activeDoc)) node->activeDoc = docId;
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::closeAllTabs(const QString &paneId) {
    Node *node = findTabs(m_root.get(), paneId);
    if (node == nullptr) return;
    node->tabs.clear();
    node->activeDoc.clear();
    collapseEmpty(m_root, paneId);
    ensureActivePane();
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::removeDoc(const QString &docId) {
    bool removed = false;
    const QVariantList current = panes();
    for (const QVariant &pv : current) {
        const QVariantMap pane = pv.toMap();
        const QString paneId = pane.value(QStringLiteral("paneId")).toString();
        Node *node = findTabs(m_root.get(), paneId);
        if (node == nullptr) continue;
        const int index = static_cast<int>(node->tabs.indexOf(docId));
        if (index < 0) continue;
        node->tabs.removeAt(index);
        if (node->activeDoc == docId || !node->tabs.contains(node->activeDoc)) {
            node->activeDoc =
                node->tabs.isEmpty()
                    ? QString()
                    : node->tabs.at(std::min(index, static_cast<int>(node->tabs.size()) - 1));
        }
        removed = true;
        if (node->tabs.isEmpty()) collapseEmpty(m_root, paneId);
    }
    if (!removed) return;
    ensureActivePane();
    notifyLayoutChanged();
}

void QuickIdeaEditorLayout::clear() {
    m_root = makeTabs(QStringLiteral("pane-1"), {}, {});
    m_activePaneId = QStringLiteral("pane-1");
    m_nextId = 2;
    notifyLayoutChanged();
}

bool QuickIdeaEditorLayout::setSplitRatio(const QString &splitId, double ratio) {
    Node *node = findSplit(m_root.get(), splitId);
    if (node == nullptr) return false;
    const double clamped = std::clamp(ratio, kMinRatio, kMaxRatio);
    if (qFuzzyCompare(node->ratio, clamped)) return false;
    node->ratio = clamped;
    ++m_geometryRevision;
    emit geometryChanged();
    return true;
}

bool QuickIdeaEditorLayout::resetSplitRatio(const QString &splitId) {
    return setSplitRatio(splitId, 0.5);
}

bool QuickIdeaEditorLayout::resetSplit(const QString &splitId) { return resetSplitRatio(splitId); }

bool QuickIdeaEditorLayout::containsDoc(const QString &docId) const {
    const QVariantList current = panes();
    return std::ranges::any_of(current, [&docId](const QVariant &pv) {
        const QVariantList tabs = pv.toMap().value(QStringLiteral("tabs")).toList();
        return tabs.contains(QVariant(docId));
    });
}

QString QuickIdeaEditorLayout::paneActiveDoc(const QString &paneId) const {
    Node *node = findTabs(m_root.get(), paneId);
    return node != nullptr ? node->activeDoc : QString();
}

QString QuickIdeaEditorLayout::paneOfDoc(const QString &docId) const {
    const QVariantList current = panes();
    for (const QVariant &pv : current) {
        const QVariantMap pane = pv.toMap();
        if (pane.value(QStringLiteral("tabs")).toList().contains(QVariant(docId))) {
            return pane.value(QStringLiteral("paneId")).toString();
        }
    }
    return {};
}

QVariantMap QuickIdeaEditorLayout::serializeNode(const Node *node) const {
    if (node == nullptr) return {};
    QVariantMap map;
    if (node->kind == Node::Kind::Tabs) {
        QVariantList tabs;
        for (const QString &doc : node->tabs) tabs.append(doc);
        map.insert(QStringLiteral("type"), QStringLiteral("tabs"));
        map.insert(QStringLiteral("paneId"), node->id);
        map.insert(QStringLiteral("tabs"), tabs);
        map.insert(QStringLiteral("activeDocId"), node->activeDoc);
        return map;
    }
    map.insert(QStringLiteral("type"), QStringLiteral("split"));
    map.insert(QStringLiteral("splitId"), node->id);
    map.insert(QStringLiteral("orientation"),
               node->horizontal ? QStringLiteral("h") : QStringLiteral("v"));
    map.insert(QStringLiteral("ratio"), node->ratio);
    map.insert(QStringLiteral("first"), serializeNode(node->first.get()));
    map.insert(QStringLiteral("second"), serializeNode(node->second.get()));
    return map;
}

QVariantMap QuickIdeaEditorLayout::serialize() const {
    QVariantMap out;
    out.insert(QStringLiteral("version"), 1);
    out.insert(QStringLiteral("activePaneId"), m_activePaneId);
    if (m_root == nullptr) {
        out.insert(QStringLiteral("root"), QVariant());
    } else {
        out.insert(QStringLiteral("root"), serializeNode(m_root.get()));
    }
    return out;
}

bool QuickIdeaEditorLayout::restore(const QVariantMap &data) {
    if (data.isEmpty() || data.value(QStringLiteral("version")).toInt() != 1) return false;
    if (!data.contains(QStringLiteral("root"))) return false;
    const QVariant rootValue = data.value(QStringLiteral("root"));
    if (rootValue.isNull() || !rootValue.isValid()) {
        m_root = makeTabs(QStringLiteral("pane-1"), {}, {});
        m_activePaneId = QStringLiteral("pane-1");
        m_nextId = 2;
        notifyLayoutChanged();
        return true;
    }
    QSet<QString> seenPanes;
    int nextNumber = 2;

    const auto parseNode = [&](const QVariant &value, int depth,
                               auto &&self) -> std::unique_ptr<Node> {
        if (depth > kMaxRestoreDepth || !value.canConvert<QVariantMap>()) return nullptr;
        const QVariantMap map = value.toMap();
        const QString type = map.value(QStringLiteral("type")).toString();
        if (type == QLatin1String("tabs")) {
            const QString paneId = map.value(QStringLiteral("paneId")).toString();
            if (paneId.isEmpty() || seenPanes.contains(paneId)) return nullptr;
            const QStringList rawTabs = map.value(QStringLiteral("tabs")).toStringList();
            QStringList tabs;
            for (const QString &doc : rawTabs) {
                if (doc.isEmpty() || tabs.contains(doc)) continue;
                tabs.append(doc);
            }
            QString active = map.value(QStringLiteral("activeDocId")).toString();
            if (!tabs.contains(active)) active = tabs.isEmpty() ? QString() : tabs.first();
            seenPanes.insert(paneId);
            const QStringList parts = paneId.split(QLatin1Char('-'));
            bool ok = false;
            const int parsed = parts.last().toInt(&ok);
            if (ok) nextNumber = std::max(nextNumber, parsed + 1);
            return makeTabs(paneId, tabs, active);
        }
        if (type == QLatin1String("split")) {
            const QString splitId = map.value(QStringLiteral("splitId")).toString();
            if (splitId.isEmpty()) return nullptr;
            const QString orientation = map.value(QStringLiteral("orientation")).toString();
            if (orientation != QLatin1String("h") && orientation != QLatin1String("v")) {
                return nullptr;
            }
            if (!map.contains(QStringLiteral("first")) || !map.contains(QStringLiteral("second"))) {
                return nullptr;
            }
            auto first = self(map.value(QStringLiteral("first")), depth + 1, self);
            auto second = self(map.value(QStringLiteral("second")), depth + 1, self);
            if (first == nullptr || second == nullptr) return nullptr;
            auto split = std::make_unique<Node>();
            split->kind = Node::Kind::Split;
            split->id = splitId;
            split->horizontal = orientation == QLatin1String("h");
            split->ratio = std::clamp(map.value(QStringLiteral("ratio"), 0.5).toDouble(), kMinRatio,
                                      kMaxRatio);
            split->first = std::move(first);
            split->second = std::move(second);
            const QStringList parts = splitId.split(QLatin1Char('-'));
            bool ok = false;
            const int parsed = parts.last().toInt(&ok);
            if (ok) nextNumber = std::max(nextNumber, parsed + 1);
            return split;
        }
        return nullptr;
    };

    auto parsed = parseNode(rootValue, 0, parseNode);
    if (parsed == nullptr) return false;
    m_root = std::move(parsed);
    m_nextId = nextNumber;
    QString activePane = data.value(QStringLiteral("activePaneId")).toString();
    if (findTabs(m_root.get(), activePane) == nullptr) activePane.clear();
    m_activePaneId = activePane;
    ensureActivePane();
    notifyLayoutChanged();
    return true;
}
