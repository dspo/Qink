#include "ShellDeriveLogic.h"

#include <qqml.h>

#include <QCoreApplication>
#include <QDateTime>
#include <QDir>
#include <QFileInfo>
#include <QJSEngine>
#include <QJSValueIterator>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QQmlEngine>
#include <QSet>
#include <algorithm>
#include <cmath>
#include <limits>

#include "LayoutLogic.h"
#include "boundary/qt_ownership.h"

namespace {

QVariant normalized(const QVariant &value) {
    if (value.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue js = value.value<QJSValue>();
        if (js.isNull() || js.isUndefined()) return {};
        return js.toVariant();
    }
    return value;
}

QVariantMap mapOf(const QVariant &value) { return normalized(value).toMap(); }

QVariantList listOf(const QVariant &value) { return normalized(value).toList(); }

QJSValueList oneArg(const QJSEngine *engine, const QString &id) {
    Q_UNUSED(engine)
    return QJSValueList{QJSValue(id)};
}

void collectRec(const QVariantMap &node, QVariantList &out) {
    if (node.isEmpty()) return;
    if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
        for (const QVariant &id : listOf(node.value(QStringLiteral("sheets")))) out.append(id);
        return;
    }
    for (const QVariant &child : listOf(node.value(QStringLiteral("children"))))
        collectRec(mapOf(child), out);
}

bool truthy(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return false;
    const int type = value.metaType().id();
    if (type == QMetaType::Bool) return value.toBool();
    if (type == QMetaType::QString) return !value.toString().isEmpty();
    if (type == QMetaType::Int || type == QMetaType::UInt || type == QMetaType::LongLong ||
        type == QMetaType::ULongLong)
        return value.toLongLong() != 0;
    if (type == QMetaType::Double || type == QMetaType::Float) return value.toDouble() != 0.0;
    return true;
}

double jsNumber(const QVariant &value) {
    if (!value.isValid()) return std::numeric_limits<double>::quiet_NaN();
    if (value.isNull()) return 0.0;
    const int type = value.metaType().id();
    if (type == QMetaType::Bool) return value.toBool() ? 1.0 : 0.0;
    if (type == QMetaType::Int || type == QMetaType::UInt || type == QMetaType::LongLong ||
        type == QMetaType::ULongLong || type == QMetaType::Double || type == QMetaType::Float)
        return value.toDouble();
    if (type == QMetaType::QString) {
        const QString text = value.toString().trimmed();
        if (text.isEmpty()) return 0.0;
        bool ok = false;
        const double number = text.toDouble(&ok);
        return ok ? number : std::numeric_limits<double>::quiet_NaN();
    }
    return std::numeric_limits<double>::quiet_NaN();
}

}  // namespace

QObject *ShellDeriveLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    ShellDeriveLogic *logic = steer::boundary::qt::createQt<ShellDeriveLogic>();
    logic->m_engine = jsEngine;
    return logic;
}

ShellDeriveLogic::ShellDeriveLogic(QObject *parent) : QObject(parent) {}

QJSEngine *ShellDeriveLogic::engine() const { return m_engine ? m_engine : qmlEngine(this); }

QVariantMap ShellDeriveLogic::treeFor(const QString &cid, const QString &activeContainerId,
                                      const QVariantMap &activeLayout,
                                      const QVariant &layouts) const {
    if (cid == activeContainerId) return activeLayout;
    const QVariantMap layoutsMap = mapOf(layouts);
    return mapOf(mapOf(layoutsMap.value(cid)).value(QStringLiteral("root")));
}

QVariantList ShellDeriveLogic::collectSheets(const QVariant &tree) const {
    QVariantList out;
    collectRec(mapOf(tree), out);
    return out;
}

QVariantMap ShellDeriveLogic::planOpenSheets(const QString &activeContainerId,
                                             const QVariant &activeLayout,
                                             const QVariant &parkedOrder, const QVariant &layouts,
                                             const QVariantList &openIds) const {
    QVariantList uniq;
    const auto appendUnique = [&uniq](const QVariantList &ids) {
        for (const QVariant &id : ids) {
            bool seen = false;
            for (const QVariant &existing : uniq)
                if (existing.toString() == id.toString()) {
                    seen = true;
                    break;
                }
            if (!seen) uniq.append(id.toString());
        }
    };
    if (!activeContainerId.isEmpty())
        appendUnique(collectSheets(
            treeFor(activeContainerId, activeContainerId, mapOf(activeLayout), layouts)));
    for (const QVariant &pc : listOf(parkedOrder)) {
        const QString cid = pc.toString();
        appendUnique(collectSheets(treeFor(cid, activeContainerId, mapOf(activeLayout), layouts)));
    }
    QVariantList removeIds;
    for (const QVariant &id : openIds) {
        const bool wanted = std::ranges::any_of(
            uniq, [&id](const QVariant &u) { return u.toString() == id.toString(); });
        if (!wanted) removeIds.append(id.toString());
    }
    QVariantList appendIds;
    for (const QVariant &id : uniq) {
        const bool present = std::ranges::any_of(
            openIds, [&id](const QVariant &o) { return o.toString() == id.toString(); });
        if (!present) appendIds.append(id);
    }
    return QVariantMap{{QStringLiteral("desired"), uniq},
                       {QStringLiteral("remove"), removeIds},
                       {QStringLiteral("append"), appendIds}};
}

QVariantMap ShellDeriveLogic::computeCountsWith(
    const QVariantList &containers, const QVariantList &projects, const QString &activeContainerId,
    const QVariant &activeLayout, const QVariant &layouts,
    const std::function<QString(const QString &)> &titleFor) const {
    const QVariantMap active = mapOf(activeLayout);
    QVariantList containerOut;
    for (qsizetype i = 0; i < containers.size(); ++i) {
        const QVariantMap c = mapOf(containers.at(i));
        const QVariantMap tree =
            treeFor(c.value(QStringLiteral("id")).toString(), activeContainerId, active, layouts);
        int count = 0;
        QString title;
        const auto visit = [&](const QVariantMap &node, auto &&self) -> void {
            if (node.isEmpty()) return;
            if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
                for (const QVariant &id : listOf(node.value(QStringLiteral("sheets")))) {
                    ++count;
                    if (title.isEmpty()) {
                        const QString candidate = titleFor(id.toString());
                        if (!candidate.isEmpty()) title = candidate;
                    }
                }
                return;
            }
            for (const QVariant &child : listOf(node.value(QStringLiteral("children"))))
                self(mapOf(child), self);
        };
        if (!tree.isEmpty()) visit(tree, visit);
        const QString name = truthy(c.value(QStringLiteral("name")))
                                 ? c.value(QStringLiteral("name")).toString()
                                 : QString();
        containerOut.append(QVariantMap{{QStringLiteral("index"), static_cast<int>(i)},
                                        {QStringLiteral("sheetCount"), count},
                                        {QStringLiteral("title"), title.isEmpty() ? name : title}});
    }
    QVariantList projectOut;
    for (qsizetype j = 0; j < projects.size(); ++j) {
        const QVariantMap p = mapOf(projects.at(j));
        const QVariant deleted = p.value(QStringLiteral("deleted"));
        int count = 0;
        const bool isDeleted = deleted.metaType().id() == QMetaType::Bool && deleted.toBool();
        if (!isDeleted) {
            const QString pid = p.value(QStringLiteral("id")).toString();
            for (const QVariant &cv : containers) {
                const QVariantMap c = mapOf(cv);
                if (c.value(QStringLiteral("projectId")).toString() == pid) ++count;
            }
        }
        projectOut.append(QVariantMap{{QStringLiteral("index"), static_cast<int>(j)},
                                      {QStringLiteral("count"), count}});
    }
    return QVariantMap{{QStringLiteral("containers"), containerOut},
                       {QStringLiteral("projects"), projectOut}};
}

QVariantMap ShellDeriveLogic::computeCounts(const QVariantList &containers,
                                            const QVariantList &projects,
                                            const QString &activeContainerId,
                                            const QVariant &activeLayout, const QVariant &layouts,
                                            const QJSValue &titleFor) const {
    const auto titleForCpp = [this, &titleFor](const QString &id) -> QString {
        if (!titleFor.isCallable()) return {};
        return titleFor.call(oneArg(engine(), id)).toString();
    };
    return computeCountsWith(containers, projects, activeContainerId, activeLayout, layouts,
                             titleForCpp);
}

QVariantMap ShellDeriveLogic::computeStatusCountsWith(
    const QVariantList &containers, const QString &activeContainerId, const QVariant &activeLayout,
    const QVariant &layouts, const std::function<QVariantMap(const QString &)> &statusFor) const {
    const QVariantMap active = mapOf(activeLayout);
    QVariantList rows;
    rows.reserve(containers.size());
    for (qsizetype i = 0; i < containers.size(); ++i) {
        const QVariantMap c = mapOf(containers.at(i));
        const QString cid = c.value(QStringLiteral("id")).toString();
        const QVariantMap tree = treeFor(cid, activeContainerId, active, layouts);
        int running = 0;
        int waiting = 0;
        int unread = 0;
        int error = 0;
        const QVariant oldLast = c.value(QStringLiteral("lastActiveAt"));
        qreal last = truthy(oldLast) ? oldLast.toDouble() : 0.0;
        const auto visit = [&](const QVariantMap &node, auto &&self) -> void {
            if (node.isEmpty()) return;
            if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
                for (const QVariant &id : listOf(node.value(QStringLiteral("sheets")))) {
                    const QVariantMap h = statusFor(id.toString());
                    if (truthy(h.value(QStringLiteral("failed"))))
                        ++error;
                    else if (truthy(h.value(QStringLiteral("waiting"))))
                        ++waiting;
                    else if (truthy(h.value(QStringLiteral("busy"))))
                        ++running;
                    if (truthy(h.value(QStringLiteral("unread")))) ++unread;
                    const qreal la = h.value(QStringLiteral("lastActiveAt")).toDouble();
                    last = std::max(la, last);
                }
                return;
            }
            for (const QVariant &child : listOf(node.value(QStringLiteral("children"))))
                self(mapOf(child), self);
        };
        if (!tree.isEmpty()) visit(tree, visit);
        const auto changed = [&c](const char *key, int value) {
            const QVariant old = c.value(QLatin1String(key));
            return !old.isValid() || old.toInt() != value;
        };
        const bool lastChanged = !oldLast.isValid() || oldLast.toDouble() != last;
        rows.append(QVariantMap{
            {QStringLiteral("index"), static_cast<int>(i)},
            {QStringLiteral("id"), cid},
            {QStringLiteral("runningCount"), running},
            {QStringLiteral("waitingCount"), waiting},
            {QStringLiteral("unreadCount"), unread},
            {QStringLiteral("errorCount"), error},
            {QStringLiteral("lastActiveAt"), last},
            {QStringLiteral("runningChanged"), changed("runningCount", running)},
            {QStringLiteral("waitingChanged"), changed("waitingCount", waiting)},
            {QStringLiteral("unreadChanged"), changed("unreadCount", unread)},
            {QStringLiteral("errorChanged"), changed("errorCount", error)},
            {QStringLiteral("activityChanged"), lastChanged},
        });
    }
    return QVariantMap{{QStringLiteral("rows"), rows}};
}

QVariantMap ShellDeriveLogic::computeStatusCounts(const QVariantList &containers,
                                                  const QString &activeContainerId,
                                                  const QVariant &activeLayout,
                                                  const QVariant &layouts,
                                                  const QJSValue &statusFor) const {
    const auto statusForCpp = [this, &statusFor](const QString &id) -> QVariantMap {
        if (!statusFor.isCallable()) return {};
        return statusFor.call(oneArg(engine(), id)).toVariant().toMap();
    };
    return computeStatusCountsWith(containers, activeContainerId, activeLayout, layouts,
                                   statusForCpp);
}

bool ShellDeriveLogic::sheetShownInActiveCanvas(const QString &sheetId,
                                                const QVariant &sheetContainer,
                                                const QString &activeContainerId,
                                                const QString &zoomedNid, const QVariant &layout,
                                                const QVariant &activeMap) const {
    const QVariantMap containers = mapOf(sheetContainer);
    const QString ownCid =
        truthy(containers.value(sheetId)) ? containers.value(sheetId).toString() : QString();
    if (ownCid != activeContainerId) return false;
    const QVariantMap root = mapOf(layout);
    if (root.isEmpty()) return false;
    QVariantMap viewRoot = root;
    if (!zoomedNid.isEmpty()) {
        const auto findNode = [&](const auto &self, const QVariantMap &node) -> QVariantMap {
            if (node.isEmpty()) return {};
            if (node.value(QStringLiteral("nid")).toString() == zoomedNid) return node;
            for (const QVariant &child : listOf(node.value(QStringLiteral("children")))) {
                const QVariantMap hit = self(self, mapOf(child));
                if (!hit.isEmpty()) return hit;
            }
            return {};
        };
        const QVariantMap zoomed = findNode(findNode, root);
        if (!zoomed.isEmpty()) viewRoot = zoomed;
    }
    const QVariantMap active = mapOf(activeMap);
    bool shown = false;
    const auto walk = [&](const auto &self, const QVariantMap &node) -> void {
        if (node.isEmpty() || shown) return;
        if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
            const QString nid = node.value(QStringLiteral("nid")).toString();
            const QVariantList sheets = listOf(node.value(QStringLiteral("sheets")));
            int idx = -1;
            for (qsizetype i = 0; i < sheets.size(); ++i) {
                if (sheets.at(i).toString() == sheetId) {
                    idx = static_cast<int>(i);
                    break;
                }
            }
            const int activeIdx = active.contains(nid) ? active.value(nid).toInt() : 0;
            if (idx >= 0 && idx == activeIdx) shown = true;
            return;
        }
        for (const QVariant &child : listOf(node.value(QStringLiteral("children"))))
            self(self, mapOf(child));
    };
    walk(walk, viewRoot);
    return shown;
}

int ShellDeriveLogic::attentionBadgeCount(const QVariant &entries, bool windowActive,
                                          const QVariant &sheetContainer,
                                          const QString &activeContainerId,
                                          const QString &zoomedNid, const QVariant &layout,
                                          const QVariant &activeMap) const {
    int count = 0;
    for (const QVariant &entry : listOf(entries)) {
        const QVariantMap e = mapOf(entry);
        const QString sid = truthy(e.value(QStringLiteral("sheetId")))
                                ? e.value(QStringLiteral("sheetId")).toString()
                                : QString();
        if (sid.isEmpty()) continue;
        const bool visibleActive =
            windowActive && sheetShownInActiveCanvas(sid, sheetContainer, activeContainerId,
                                                     zoomedNid, layout, activeMap);
        if (!visibleActive) ++count;
    }
    return count;
}

QVariantMap ShellDeriveLogic::normalizeHostToast(const QVariant &options, int currentSeq) const {
    const QVariantMap opts = mapOf(options);
    const int seq = currentSeq + 1;
    QString key;
    if (opts.contains(QStringLiteral("key"))) {
        const QVariant rawKey = opts.value(QStringLiteral("key"));
        if (rawKey.isValid() && rawKey.isNull())
            key = QStringLiteral("null");
        else if (rawKey.isValid() && !rawKey.toString().isEmpty())
            key = rawKey.toString();
    }
    if (key.isEmpty()) key = QStringLiteral("toast:") + QString::number(seq);
    double duration = 4000.0;
    if (opts.contains(QStringLiteral("durationMs")) &&
        opts.value(QStringLiteral("durationMs")).isValid())
        duration = jsNumber(opts.value(QStringLiteral("durationMs")));
    if (!std::isfinite(duration)) duration = 4000.0;
    const QVariant messageRaw = opts.value(QStringLiteral("message"));
    const QString message = truthy(messageRaw) ? messageRaw.toString() : QString();
    const QVariant actionRaw = opts.value(QStringLiteral("actionLabel"));
    const QString actionLabel = truthy(actionRaw) ? actionRaw.toString() : QString();
    const QString severityRaw = opts.value(QStringLiteral("severity")).toString();
    const QString severity =
        (severityRaw == QLatin1String("warn") || severityRaw == QLatin1String("info")) ? severityRaw
                                                                                       : QString();
    const QVariant stickyRaw = opts.value(QStringLiteral("sticky"));
    const bool sticky = stickyRaw.metaType().id() == QMetaType::Bool && stickyRaw.toBool();
    const QVariant dismissibleRaw = opts.value(QStringLiteral("dismissible"));
    const bool dismissible =
        dismissibleRaw.metaType().id() != QMetaType::Bool || dismissibleRaw.toBool();
    return QVariantMap{{QStringLiteral("key"), key},
                       {QStringLiteral("seq"), seq},
                       {QStringLiteral("message"), message},
                       {QStringLiteral("actionLabel"), actionLabel},
                       {QStringLiteral("severity"), severity},
                       {QStringLiteral("sticky"), sticky},
                       {QStringLiteral("dismissible"), dismissible},
                       {QStringLiteral("durationMs"), duration}};
}

QVariantMap ShellDeriveLogic::reconcileAttention(const QVariant &entries,
                                                 const QVariant &channelSourceMap,
                                                 const QJSValue &missingOrFailed) const {
    const QVariantMap channels = mapOf(channelSourceMap);
    QVariantList dropSheets;
    QVariantList dropAddresses;
    for (const QVariant &entry : listOf(entries)) {
        const QVariantMap e = mapOf(entry);
        const QString sid = e.value(QStringLiteral("sheetId")).toString();
        if (!sid.isEmpty()) {
            if (missingOrFailed.isCallable() &&
                missingOrFailed.call(QJSValueList{QJSValue(sid)}).toBool())
                dropSheets.append(sid);
            continue;
        }
        const QString address = e.value(QStringLiteral("address")).toString();
        if (!address.isEmpty() && !channels.contains(address)) dropAddresses.append(address);
    }
    return QVariantMap{{QStringLiteral("dropSheets"), dropSheets},
                       {QStringLiteral("dropAddresses"), dropAddresses}};
}

QString ShellDeriveLogic::sheetIdForEvent(const QVariant &ev,
                                          const QVariant &channelSourceMap) const {
    const QVariantMap event = mapOf(ev);
    if (event.contains(QStringLiteral("sheetId"))) {
        const QVariant raw = event.value(QStringLiteral("sheetId"));
        if (raw.isValid()) {
            const QString sid = raw.isNull() ? QStringLiteral("null") : raw.toString();
            if (!sid.isEmpty()) return sid;
        }
    }
    const QString address = event.contains(QStringLiteral("address"))
                                ? (event.value(QStringLiteral("address")).isNull()
                                       ? QStringLiteral("null")
                                       : event.value(QStringLiteral("address")).toString())
                                : QString();
    if (address.isEmpty()) return {};
    const QVariantMap channels = mapOf(channelSourceMap);
    if (!channels.contains(address)) return {};
    return mapOf(channels.value(address)).value(QStringLiteral("sheetId")).toString();
}

QVariantMap ShellDeriveLogic::queueNoticeMap(const QVariant &pending, const QString &sheetId,
                                             const QString &name, const QVariant &data) const {
    QVariantMap next = mapOf(pending);
    QVariantList queued = listOf(next.value(sheetId));
    queued.append(
        QVariantMap{{QStringLiteral("name"), name}, {QStringLiteral("data"), normalized(data)}});
    next.insert(sheetId, queued);
    return next;
}

QVariantMap ShellDeriveLogic::takeNotices(const QVariant &pending, const QString &sheetId) const {
    const QVariantMap current = mapOf(pending);
    if (!current.contains(sheetId) || !current.value(sheetId).isValid())
        return QVariantMap{{QStringLiteral("has"), false}};
    const QVariantList queued = listOf(current.value(sheetId));
    QVariantMap next = current;
    next.remove(sheetId);
    return QVariantMap{{QStringLiteral("has"), true},
                       {QStringLiteral("queued"), queued},
                       {QStringLiteral("next"), next}};
}

QVariantMap ShellDeriveLogic::locateSheetTab(const QVariant &layout, const QString &sheetId) const {
    const auto visit = [&](const auto &self, const QVariantMap &node) -> QVariantMap {
        if (node.isEmpty()) return {};
        if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
            const QVariantList sheets = listOf(node.value(QStringLiteral("sheets")));
            for (qsizetype i = 0; i < sheets.size(); ++i) {
                if (sheets.at(i).toString() == sheetId) {
                    return QVariantMap{
                        {QStringLiteral("found"), true},
                        {QStringLiteral("nid"), node.value(QStringLiteral("nid")).toString()},
                        {QStringLiteral("index"), static_cast<int>(i)}};
                }
            }
            return {};
        }
        for (const QVariant &child : listOf(node.value(QStringLiteral("children")))) {
            const QVariantMap hit = self(self, mapOf(child));
            if (!hit.isEmpty()) return hit;
        }
        return {};
    };
    QVariantMap hit = visit(visit, mapOf(layout));
    if (hit.isEmpty()) return QVariantMap{{QStringLiteral("found"), false}};
    return hit;
}

namespace {

QVariant cloneDeep(const QVariant &value) {
    QVariant v = normalized(value);
    const int type = v.metaType().id();
    if (type == QMetaType::QVariantMap) {
        const QVariantMap src = v.toMap();
        QVariantMap out;
        for (auto it = src.constBegin(); it != src.constEnd(); ++it)
            out.insert(it.key(), cloneDeep(it.value()));
        return out;
    }
    if (type == QMetaType::QVariantList) {
        const QVariantList src = v.toList();
        QVariantList out;
        out.reserve(src.size());
        for (const QVariant &item : src) out.append(cloneDeep(item));
        return out;
    }
    return v;
}

bool findTreePath(const QVariantMap &node, const QString &nid, QVector<int> &path) {
    if (node.isEmpty()) return false;
    if (node.value(QStringLiteral("nid")).toString() == nid) {
        path.clear();
        return true;
    }
    if (node.value(QStringLiteral("type")).toString() != QLatin1String("split")) return false;
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    for (qsizetype i = 0; i < children.size(); ++i) {
        QVector<int> sub;
        if (findTreePath(mapOf(children.at(i)), nid, sub)) {
            path.clear();
            path.append(static_cast<int>(i));
            path += sub;
            return true;
        }
    }
    return false;
}

QVariantMap treeAtPath(const QVariantMap &root, const QVector<int> &path) {
    QVariantMap node = root;
    for (int index : path) {
        const QVariantList children = listOf(node.value(QStringLiteral("children")));
        if (index < 0 || index >= children.size()) return {};
        node = mapOf(children.at(index));
    }
    return node;
}

QVariantMap replaceTreeAt(QVariantMap root, QVector<int> path, const QVariantMap &replacement) {
    if (path.isEmpty()) return replacement;
    const int index = path.takeFirst();
    QVariantList children = listOf(root.value(QStringLiteral("children")));
    if (index < 0 || index >= children.size()) return root;
    children[index] = replaceTreeAt(mapOf(children.at(index)), path, replacement);
    root.insert(QStringLiteral("children"), children);
    return root;
}

QVariantList equalShares(int count) {
    QVariantList out;
    out.reserve(count);
    if (count <= 0) return out;
    const double share = 1.0 / static_cast<double>(count);
    for (int i = 0; i < count; ++i) out.append(share);
    return out;
}

QString callNewNid(const QJSValue &newNid) {
    return newNid.isCallable() ? newNid.call().toString() : QString();
}

QVariantMap makeTabsNode(const QString &nid, const QVariantList &sheets) {
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("tabs")},
                       {QStringLiteral("nid"), nid},
                       {QStringLiteral("sheets"), sheets},
                       {QStringLiteral("active"), 0}};
}

}  // namespace

QVariantMap ShellDeriveLogic::splitNodeIn(const QVariant &treeValue, const QString &nid,
                                          const QString &side, const QJSValue &newNid) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    QVector<int> path;
    if (!findTreePath(tree, nid, path))
        return QVariantMap{{QStringLiteral("created"), QString()}, {QStringLiteral("tree"), tree}};
    const QString axis = (side == QLatin1String("left") || side == QLatin1String("right"))
                             ? QStringLiteral("h")
                             : QStringLiteral("v");
    const bool increasing = side == QLatin1String("right") || side == QLatin1String("bottom");
    const QString tabsNid = callNewNid(newNid);
    const QVariantMap newTabs = makeTabsNode(tabsNid, {});
    QVector<int> anchorPath = path;
    if (!anchorPath.isEmpty()) anchorPath.removeLast();
    const QVariantMap anchorParent = treeAtPath(tree, anchorPath);
    if (anchorParent.value(QStringLiteral("type")).toString() == QLatin1String("split") &&
        anchorParent.value(QStringLiteral("axis")).toString() == axis) {
        QVariantMap parent = anchorParent;
        QVariantList children = listOf(parent.value(QStringLiteral("children")));
        const int base = path.isEmpty() ? 0 : path.last();
        const int at = base + (increasing ? 1 : 0);
        if (at < 0 || at > children.size()) return {};
        children.insert(at, newTabs);
        parent.insert(QStringLiteral("children"), children);
        parent.insert(QStringLiteral("sizes"), equalShares(static_cast<int>(children.size())));
        tree = replaceTreeAt(tree, anchorPath, parent);
        return QVariantMap{{QStringLiteral("created"), tabsNid}, {QStringLiteral("tree"), tree}};
    }
    const QString splitNid = callNewNid(newNid);
    const QVariantMap node = treeAtPath(tree, path);
    const QVariantList children =
        increasing ? QVariantList{node, newTabs} : QVariantList{newTabs, node};
    const QVariantMap split{{QStringLiteral("type"), QStringLiteral("split")},
                            {QStringLiteral("nid"), splitNid},
                            {QStringLiteral("axis"), axis},
                            {QStringLiteral("sizes"), QVariantList{0.5, 0.5}},
                            {QStringLiteral("children"), children}};
    if (path.isEmpty()) {
        tree = split;
    } else {
        QVector<int> parentPath = path;
        const int slot = parentPath.takeLast();
        QVariantMap parent = treeAtPath(tree, parentPath);
        QVariantList siblings = listOf(parent.value(QStringLiteral("children")));
        siblings[slot] = split;
        parent.insert(QStringLiteral("children"), siblings);
        tree = replaceTreeAt(tree, parentPath, parent);
    }
    return QVariantMap{{QStringLiteral("created"), tabsNid}, {QStringLiteral("tree"), tree}};
}

QVariantMap ShellDeriveLogic::takeTabIn(const QVariant &treeValue, const QString &nid, int idx,
                                        int activeIndex) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    const bool hasTreeIn = !tree.isEmpty();
    QVector<int> path;
    if (!findTreePath(tree, nid, path))
        return QVariantMap{{QStringLiteral("found"), false},
                           {QStringLiteral("id"), QString()},
                           {QStringLiteral("remains"), false},
                           {QStringLiteral("hasTree"), hasTreeIn},
                           {QStringLiteral("tree"), tree}};
    QVariantMap node = treeAtPath(tree, path);
    QVariantList sheets = listOf(node.value(QStringLiteral("sheets")));
    if (idx < 0 || idx >= sheets.size())
        return QVariantMap{{QStringLiteral("found"), false},
                           {QStringLiteral("id"), QString()},
                           {QStringLiteral("remains"), false},
                           {QStringLiteral("hasTree"), hasTreeIn},
                           {QStringLiteral("tree"), tree}};
    const QString id = sheets.at(idx).toString();
    sheets.removeAt(idx);
    if (!sheets.isEmpty()) {
        node.insert(QStringLiteral("sheets"), sheets);
        tree = replaceTreeAt(tree, path, node);
        int active = activeIndex > 0 ? activeIndex : 0;
        if (active >= sheets.size()) active = static_cast<int>(sheets.size()) - 1;
        return QVariantMap{{QStringLiteral("found"), true},   {QStringLiteral("id"), id},
                           {QStringLiteral("remains"), true}, {QStringLiteral("active"), active},
                           {QStringLiteral("hasTree"), true}, {QStringLiteral("tree"), tree}};
    }
    if (path.isEmpty())
        return QVariantMap{{QStringLiteral("found"), true},
                           {QStringLiteral("id"), id},
                           {QStringLiteral("remains"), false},
                           {QStringLiteral("hasTree"), false},
                           {QStringLiteral("tree"), QVariantMap{}}};
    QVector<int> parentPath = path;
    parentPath.removeLast();
    QVariantMap parent = treeAtPath(tree, parentPath);
    QVariantList children = listOf(parent.value(QStringLiteral("children")));
    const int childIndex = path.last();
    if (childIndex < 0 || childIndex >= children.size()) return {};
    children.removeAt(childIndex);
    if (parent.contains(QStringLiteral("sizes"))) {
        QVariantList sizes = listOf(parent.value(QStringLiteral("sizes")));
        if (childIndex < sizes.size()) sizes.removeAt(childIndex);
        parent.insert(QStringLiteral("sizes"), sizes);
    }
    parent.insert(QStringLiteral("children"), children);
    tree = replaceTreeAt(tree, parentPath, parent);
    if (children.size() != 1) {
        const bool hasTree = !children.isEmpty();
        return QVariantMap{
            {QStringLiteral("found"), true},
            {QStringLiteral("id"), id},
            {QStringLiteral("remains"), false},
            {QStringLiteral("hasTree"), hasTree},
            {QStringLiteral("tree"), hasTree ? QVariant(tree) : QVariant(QVariantMap{})}};
    }
    const QVariantMap only = mapOf(children.at(0));
    if (parentPath.isEmpty())
        return QVariantMap{{QStringLiteral("found"), true},
                           {QStringLiteral("id"), id},
                           {QStringLiteral("remains"), false},
                           {QStringLiteral("hasTree"), true},
                           {QStringLiteral("tree"), only}};
    QVector<int> grandPath = parentPath;
    grandPath.removeLast();
    QVariantMap grand = treeAtPath(tree, grandPath);
    QVariantList grandChildren = listOf(grand.value(QStringLiteral("children")));
    grandChildren[parentPath.last()] = only;
    grand.insert(QStringLiteral("children"), grandChildren);
    tree = replaceTreeAt(tree, grandPath, grand);
    return QVariantMap{{QStringLiteral("found"), true},
                       {QStringLiteral("id"), id},
                       {QStringLiteral("remains"), false},
                       {QStringLiteral("hasTree"), true},
                       {QStringLiteral("tree"), tree}};
}

QVariantMap ShellDeriveLogic::appendSheet(const QVariant &treeValue, const QString &nid,
                                          const QString &sheetId) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    QVector<int> path;
    if (!findTreePath(tree, nid, path)) return tree;
    QVariantMap node = treeAtPath(tree, path);
    QVariantList sheets = listOf(node.value(QStringLiteral("sheets")));
    sheets.append(sheetId);
    node.insert(QStringLiteral("sheets"), sheets);
    return replaceTreeAt(tree, path, node);
}

QVariantMap ShellDeriveLogic::insertSheetAt(const QVariant &treeValue, const QString &nid,
                                            int index, const QString &sheetId) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    QVector<int> path;
    if (!findTreePath(tree, nid, path)) return tree;
    QVariantMap node = treeAtPath(tree, path);
    QVariantList sheets = listOf(node.value(QStringLiteral("sheets")));
    const int at = std::clamp(index, 0, static_cast<int>(sheets.size()));
    sheets.insert(at, sheetId);
    node.insert(QStringLiteral("sheets"), sheets);
    return replaceTreeAt(tree, path, node);
}

QVariantMap ShellDeriveLogic::removeEmptyGroupIn(const QVariant &treeValue,
                                                 const QString &nid) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    QVector<int> path;
    if (!findTreePath(tree, nid, path))
        return QVariantMap{{QStringLiteral("hasTree"), !tree.isEmpty()},
                           {QStringLiteral("tree"), tree}};
    if (path.isEmpty())
        return QVariantMap{{QStringLiteral("hasTree"), false},
                           {QStringLiteral("tree"), QVariantMap{}}};
    QVector<int> parentPath = path;
    parentPath.removeLast();
    QVariantMap parent = treeAtPath(tree, parentPath);
    QVariantList children = listOf(parent.value(QStringLiteral("children")));
    const int childIndex = path.last();
    if (childIndex < 0 || childIndex >= children.size())
        return QVariantMap{{QStringLiteral("hasTree"), true}, {QStringLiteral("tree"), tree}};
    children.removeAt(childIndex);
    if (parent.contains(QStringLiteral("sizes"))) {
        QVariantList sizes = listOf(parent.value(QStringLiteral("sizes")));
        if (childIndex < sizes.size()) sizes.removeAt(childIndex);
        parent.insert(QStringLiteral("sizes"), sizes);
    }
    parent.insert(QStringLiteral("children"), children);
    tree = replaceTreeAt(tree, parentPath, parent);
    if (children.isEmpty())
        return QVariantMap{{QStringLiteral("hasTree"), false},
                           {QStringLiteral("tree"), QVariantMap{}}};
    if (children.size() != 1)
        return QVariantMap{{QStringLiteral("hasTree"), true}, {QStringLiteral("tree"), tree}};
    const QVariantMap only = mapOf(children.at(0));
    if (parentPath.isEmpty())
        return QVariantMap{{QStringLiteral("hasTree"), true}, {QStringLiteral("tree"), only}};
    QVector<int> grandPath = parentPath;
    grandPath.removeLast();
    QVariantMap grand = treeAtPath(tree, grandPath);
    QVariantList grandChildren = listOf(grand.value(QStringLiteral("children")));
    grandChildren[parentPath.last()] = only;
    grand.insert(QStringLiteral("children"), grandChildren);
    tree = replaceTreeAt(tree, grandPath, grand);
    return QVariantMap{{QStringLiteral("hasTree"), true}, {QStringLiteral("tree"), tree}};
}

QVariantMap ShellDeriveLogic::retainTabOnly(const QVariant &treeValue, const QString &nid,
                                            const QString &sheetId) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    QVector<int> path;
    if (!findTreePath(tree, nid, path)) return tree;
    QVariantMap node = treeAtPath(tree, path);
    node.insert(QStringLiteral("sheets"), QVariantList{sheetId});
    return replaceTreeAt(tree, path, node);
}

QVariantMap ShellDeriveLogic::setSplitSizes(const QVariant &treeValue, const QString &nid,
                                            const QVariant &sizes) const {
    QVariantMap tree = mapOf(cloneDeep(treeValue));
    QVector<int> path;
    if (!findTreePath(tree, nid, path)) return tree;
    QVariantMap node = treeAtPath(tree, path);
    node.insert(QStringLiteral("sizes"), cloneDeep(sizes));
    return replaceTreeAt(tree, path, node);
}

QString ShellDeriveLogic::firstTabNid(const QVariant &tree) const {
    const auto visit = [](const auto &self, const QVariantMap &node) -> QString {
        if (node.isEmpty()) return {};
        if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs"))
            return node.value(QStringLiteral("nid")).toString();
        for (const QVariant &child : listOf(node.value(QStringLiteral("children")))) {
            const QString hit = self(self, mapOf(child));
            if (!hit.isEmpty()) return hit;
        }
        return {};
    };
    return visit(visit, mapOf(tree));
}

QVariantList ShellDeriveLogic::parkedWithOrder(const QVariant &order, const QString &cid) const {
    QVariantList out;
    for (const QVariant &item : listOf(order)) {
        if (item.toString() != cid) out.append(item);
    }
    out.append(cid);
    return out;
}

QVariantList ShellDeriveLogic::projectContainerIds(const QVariantList &containers,
                                                   const QString &pid) const {
    QVariantList ids;
    for (const QVariant &cv : containers) {
        const QVariantMap c = mapOf(cv);
        if (c.value(QStringLiteral("projectId")).toString() == pid)
            ids.append(c.value(QStringLiteral("id")));
    }
    return ids;
}

bool ShellDeriveLogic::subsessionSegmentOk(const QVariant &segment) const {
    if (!segment.isValid() || segment.isNull()) return false;
    const QString s = normalized(segment).toString();
    if (s.isEmpty() || s == QLatin1String(".") || s == QLatin1String("..")) return false;
    return std::ranges::none_of(s, [](QChar ch) {
        return ch == QLatin1Char(':') || ch == QLatin1Char('/') || ch.isSpace();
    });
}

void ShellDeriveLogic::dispatchFrameworkEvent(const QVariant &ev,
                                              const QVariant &channelSourceMap) const {
    const QVariantMap event = mapOf(ev);
    const QString name = event.value(QStringLiteral("name")).toString();
    QQmlEngine *engine = qmlEngine(this);
    const auto singleton = [engine](const char *typeName) -> QObject * {
        if (!engine) return nullptr;
        const int tid = qmlTypeId("Steer", 1, 0, typeName);
        return tid >= 0 ? engine->singletonInstance<QObject *>(tid) : nullptr;
    };
    const auto jsString = [](const QVariant &value) -> QString {
        if (!value.isValid()) return QStringLiteral("undefined");
        if (value.isNull()) return QStringLiteral("null");
        return normalized(value).toString();
    };
    const auto addressString = [&event]() -> QString {
        if (!event.contains(QStringLiteral("address"))) return {};
        const QVariant value = normalized(event.value(QStringLiteral("address")));
        if (!value.isValid()) return {};
        if (value.isNull()) return QStringLiteral("null");
        return value.toString();
    };
    if (name == QLatin1String("steer.attention")) {
        const QString sid = sheetIdForEvent(ev, channelSourceMap);
        if (sid.isEmpty()) return;
        if (QObject *registry = singleton("AttentionRegistry")) {
            const QString appId = jsString(normalized(event.value(QStringLiteral("appId"))));
            QMetaObject::invokeMethod(registry, "raise", Qt::DirectConnection,
                                      Q_ARG(QString, appId), Q_ARG(QString, sid),
                                      Q_ARG(QString, addressString()));
        }
    } else if (name == QLatin1String("steer.attentionCleared")) {
        if (QObject *registry = singleton("AttentionRegistry")) {
            const QString sid = sheetIdForEvent(ev, channelSourceMap);
            QMetaObject::invokeMethod(registry, "clear", Qt::DirectConnection, Q_ARG(QString, sid),
                                      Q_ARG(QString, addressString()));
        }
    }
    if (QObject *notifier = singleton("HostNotifier"))
        QMetaObject::invokeMethod(notifier, "onFrameworkEvent", Qt::DirectConnection,
                                  Q_ARG(QVariantMap, event));
}

QObject *ShellDeriveLogic::engineSingleton(const char *name) const {
    QQmlEngine *qml = qmlEngine(this);
    if (!qml) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return qml->singletonInstance<QObject *>(tid);
}

QVariantMap ShellDeriveLogic::kindSpecs() const {
    QVariantMap specs;
    QObject *registry = engineSingleton("AppRegistry");
    if (!registry) return specs;
    QVariantList apps;
    if (!QMetaObject::invokeMethod(registry, "apps", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantList, apps)))
        return specs;
    for (const QVariant &appValue : apps) {
        const QVariantMap app = mapOf(appValue);
        for (const QVariant &surfaceValue : listOf(app.value(QStringLiteral("surfaces")))) {
            const QVariantMap surface = mapOf(surfaceValue);
            const bool hasTitle = surface.contains(QStringLiteral("title")) &&
                                  surface.value(QStringLiteral("title")).isValid();
            const bool hasGlyph = surface.contains(QStringLiteral("glyph")) &&
                                  surface.value(QStringLiteral("glyph")).isValid();
            if (!hasTitle && !hasGlyph) continue;
            const QString kind = surface.value(QStringLiteral("kind")).toString();
            specs.insert(
                kind,
                QVariantMap{
                    {QStringLiteral("base"),
                     hasTitle ? surface.value(QStringLiteral("title")) : QVariant(kind)},
                    {QStringLiteral("glyph"), hasGlyph ? surface.value(QStringLiteral("glyph"))
                                                       : QVariant(QStringLiteral("file"))}});
        }
    }
    return specs;
}

QVariantMap ShellDeriveLogic::surfaceSpec(const QString &kind) const {
    QObject *registry = engineSingleton("AppRegistry");
    if (!registry) return {};
    QVariantMap spec;
    if (!QMetaObject::invokeMethod(registry, "surfaceSpec", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, spec), Q_ARG(QString, kind)))
        return {};
    return spec;
}

QString ShellDeriveLogic::restoreForKind(const QString &kind) const {
    const QString restore = surfaceSpec(kind).value(QStringLiteral("restore")).toString();
    return restore.isEmpty() ? QStringLiteral("manual") : restore;
}

QString ShellDeriveLogic::kindBase(const QString &kind, const QString &fallbackPrefix) const {
    const QVariantMap spec = surfaceSpec(kind);
    if (!spec.contains(QStringLiteral("title")) && !spec.contains(QStringLiteral("glyph")))
        return fallbackPrefix;
    return spec.contains(QStringLiteral("title")) ? spec.value(QStringLiteral("title")).toString()
                                                  : kind;
}

QString ShellDeriveLogic::kindGlyph(const QString &kind) const {
    const QVariantMap spec = surfaceSpec(kind);
    if (!spec.contains(QStringLiteral("title")) && !spec.contains(QStringLiteral("glyph")))
        return QStringLiteral("file");
    return spec.contains(QStringLiteral("glyph")) ? spec.value(QStringLiteral("glyph")).toString()
                                                  : QStringLiteral("file");
}

QString ShellDeriveLogic::defaultTitle(const QString &base, const QString &id) const {
    const QString suffix = id.size() <= 8 ? id : id.right(8);
    return QCoreApplication::translate("ShellStore", "%1 · %2").arg(base, suffix);
}

QVariantMap ShellDeriveLogic::locateNode(const QVariant &tree, const QString &nid) const {
    const QVariantMap root = mapOf(tree);
    QVector<int> path;
    if (!findTreePath(root, nid, path)) return QVariantMap{{QStringLiteral("found"), false}};
    return QVariantMap{{QStringLiteral("found"), true},
                       {QStringLiteral("node"), treeAtPath(root, path)}};
}

QVariant ShellDeriveLogic::cloneTree(const QVariant &tree) const { return cloneDeep(tree); }

QVariantMap ShellDeriveLogic::normalizeDescriptor(const QVariant &descriptor,
                                                  const QString &id) const {
    const QVariantMap d = mapOf(descriptor);
    const QString prefix = id.section(QLatin1Char(':'), 0, 0);
    const QString kind = truthy(d.value(QStringLiteral("kind")))
                             ? d.value(QStringLiteral("kind")).toString()
                             : prefix;
    const QString restoreRaw = d.value(QStringLiteral("restore")).toString();
    const bool legal = restoreRaw == QLatin1String("auto") ||
                       restoreRaw == QLatin1String("manual") ||
                       restoreRaw == QLatin1String("never");
    const QString base = kindBase(kind, prefix);
    const QVariant titleRaw = d.value(QStringLiteral("titleCache"));
    const QString titleCache = truthy(titleRaw) ? titleRaw.toString() : defaultTitle(base, id);
    const QVariantMap params = d.contains(QStringLiteral("params"))
                                   ? mapOf(d.value(QStringLiteral("params")))
                                   : QVariantMap{};
    return QVariantMap{{QStringLiteral("kind"), kind},
                       {QStringLiteral("restore"), legal ? restoreRaw : restoreForKind(kind)},
                       {QStringLiteral("titleCache"), titleCache},
                       {QStringLiteral("params"), params}};
}

QVariantMap ShellDeriveLogic::synthesizeDescriptor(const QString &id,
                                                   const QString &fallbackTitle) const {
    const QString prefix = id.section(QLatin1Char(':'), 0, 0);
    const QString base = kindBase(prefix, prefix);
    const QString title = fallbackTitle.isEmpty() ? defaultTitle(base, id) : fallbackTitle;
    return QVariantMap{{QStringLiteral("kind"), prefix},
                       {QStringLiteral("restore"), restoreForKind(prefix)},
                       {QStringLiteral("titleCache"), title},
                       {QStringLiteral("params"), QVariantMap{}}};
}

QVariantMap ShellDeriveLogic::descriptorFor(const QVariant &layouts, const QVariant &sheetContainer,
                                            const QString &id) const {
    const QVariantMap containers = mapOf(sheetContainer);
    if (!containers.contains(id) || containers.value(id).toString().isEmpty())
        return QVariantMap{{QStringLiteral("found"), false}};
    const QString cid = containers.value(id).toString();
    const QVariantMap layoutMap = mapOf(layouts);
    if (!layoutMap.contains(cid)) return QVariantMap{{QStringLiteral("found"), false}};
    const QVariantMap entry = mapOf(layoutMap.value(cid));
    if (!entry.contains(QStringLiteral("sheets")))
        return QVariantMap{{QStringLiteral("found"), false}};
    const QVariantMap sheets = mapOf(entry.value(QStringLiteral("sheets")));
    if (!sheets.contains(id)) return QVariantMap{{QStringLiteral("found"), false}};
    return QVariantMap{{QStringLiteral("found"), true},
                       {QStringLiteral("descriptor"), mapOf(sheets.value(id))}};
}

QVariantMap ShellDeriveLogic::addSheetDescriptor(const QVariant &layouts, const QString &cid,
                                                 const QString &id, const QString &kind,
                                                 const QString &title,
                                                 const QVariant &params) const {
    QVariantMap l = mapOf(layouts);
    QVariantMap entry = l.contains(cid) ? mapOf(l.value(cid)) : QVariantMap{};
    QVariantMap sheets = entry.contains(QStringLiteral("sheets"))
                             ? mapOf(entry.value(QStringLiteral("sheets")))
                             : QVariantMap{};
    const QVariantMap descriptor{
        {QStringLiteral("kind"), kind},
        {QStringLiteral("restore"), restoreForKind(kind)},
        {QStringLiteral("titleCache"), title},
        {QStringLiteral("params"),
         params.isValid() && !params.isNull() ? mapOf(params) : QVariantMap{}}};
    sheets.insert(id, descriptor);
    entry.insert(QStringLiteral("sheets"), sheets);
    l.insert(cid, entry);
    return l;
}

QVariantMap ShellDeriveLogic::setDescriptorTitle(const QVariant &layouts, const QString &cid,
                                                 const QString &id, const QString &title) const {
    QVariantMap l = mapOf(layouts);
    if (!cid.isEmpty() && l.contains(cid)) {
        QVariantMap entry = mapOf(l.value(cid));
        if (entry.contains(QStringLiteral("sheets"))) {
            QVariantMap sheets = mapOf(entry.value(QStringLiteral("sheets")));
            if (sheets.contains(id)) {
                QVariantMap descriptor = mapOf(sheets.value(id));
                if (!descriptor.contains(QStringLiteral("titleCache")) ||
                    descriptor.value(QStringLiteral("titleCache")).toString() != title) {
                    descriptor.insert(QStringLiteral("titleCache"), title);
                    sheets.insert(id, descriptor);
                    entry.insert(QStringLiteral("sheets"), sheets);
                    l.insert(cid, entry);
                    return QVariantMap{{QStringLiteral("changed"), true},
                                       {QStringLiteral("layouts"), l}};
                }
            }
        }
    }
    return QVariantMap{{QStringLiteral("changed"), false},
                       {QStringLiteral("layouts"), mapOf(layouts)}};
}

QVariantMap ShellDeriveLogic::patchSheetParams(const QVariant &layouts, const QString &cid,
                                               const QString &id, const QVariant &patch) const {
    QVariantMap l = mapOf(layouts);
    if (!cid.isEmpty() && l.contains(cid)) {
        QVariantMap entry = mapOf(l.value(cid));
        if (entry.contains(QStringLiteral("sheets"))) {
            QVariantMap sheets = mapOf(entry.value(QStringLiteral("sheets")));
            if (sheets.contains(id)) {
                QVariantMap descriptor = mapOf(sheets.value(id));
                QVariantMap params = mapOf(descriptor.value(QStringLiteral("params")));
                const QVariantMap patchMap = mapOf(patch);
                for (auto it = patchMap.constBegin(); it != patchMap.constEnd(); ++it)
                    params.insert(it.key(), it.value());
                descriptor.insert(QStringLiteral("params"), params);
                sheets.insert(id, descriptor);
                entry.insert(QStringLiteral("sheets"), sheets);
                l.insert(cid, entry);
                return QVariantMap{{QStringLiteral("changed"), true},
                                   {QStringLiteral("layouts"), l}};
            }
        }
    }
    return QVariantMap{{QStringLiteral("changed"), false},
                       {QStringLiteral("layouts"), mapOf(layouts)}};
}

QVariantList ShellDeriveLogic::planRegisterSheets(const QVariant &layout,
                                                  const QVariant &entryValue) const {
    const QVariantMap entry = mapOf(entryValue);
    const QVariantMap descriptors = entry.contains(QStringLiteral("sheets"))
                                        ? mapOf(entry.value(QStringLiteral("sheets")))
                                        : QVariantMap{};
    QVariantList plan;
    const auto visit = [&](const auto &self, const QVariantMap &node) -> void {
        if (node.isEmpty()) return;
        if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
            for (const QVariant &sheet : listOf(node.value(QStringLiteral("sheets")))) {
                const QString id = sheet.toString();
                const QVariantMap descriptor = descriptors.contains(id)
                                                   ? mapOf(descriptors.value(id))
                                                   : synthesizeDescriptor(id, QString());
                const QString kind = descriptor.value(QStringLiteral("kind")).toString();
                const QString glyph = kindGlyph(kind);
                const QVariantMap spec = surfaceSpec(kind);
                QString hosting = spec.value(QStringLiteral("hosting")).toString();
                if (hosting.isEmpty()) hosting = QStringLiteral("qml");
                const bool gated = descriptor.value(QStringLiteral("restore")).toString() ==
                                       QLatin1String("manual") &&
                                   hosting != QLatin1String("qml");
                plan.append(QVariantMap{
                    {QStringLiteral("id"), id},
                    {QStringLiteral("kind"), kind},
                    {QStringLiteral("title"), descriptor.value(QStringLiteral("titleCache"))},
                    {QStringLiteral("glyph"), glyph},
                    {QStringLiteral("gated"), gated}});
            }
            return;
        }
        for (const QVariant &child : listOf(node.value(QStringLiteral("children"))))
            self(self, mapOf(child));
    };
    visit(visit, mapOf(layout));
    return plan;
}

QVariantMap ShellDeriveLogic::planStateRows(const QVariant &state, const QVariantList &projectIds,
                                            const QVariantList &containerIds,
                                            const QVariantList &archivedIds) const {
    const QVariantMap root = mapOf(state);
    QSet<QString> knownProjects;
    for (const QVariant &id : projectIds) knownProjects.insert(id.toString());
    QSet<QString> knownContainers;
    for (const QVariant &id : containerIds) knownContainers.insert(id.toString());
    QSet<QString> knownArchived;
    for (const QVariant &id : archivedIds) knownArchived.insert(id.toString());

    QVariantList projects;
    for (const QVariant &pv : listOf(root.value(QStringLiteral("projects")))) {
        const QVariantMap p = mapOf(pv);
        const QString id = p.value(QStringLiteral("id")).toString();
        if (knownProjects.contains(id)) continue;
        const QVariant delRaw = p.value(QStringLiteral("deleted"));
        const bool deleted = delRaw.metaType().id() == QMetaType::Bool && delRaw.toBool();
        const QVariant roots =
            p.contains(QStringLiteral("roots")) && truthy(p.value(QStringLiteral("roots")))
                ? normalized(p.value(QStringLiteral("roots")))
                : QVariant(QVariantList{});
        const QVariant deletedAt = truthy(p.value(QStringLiteral("deletedAt")))
                                       ? normalized(p.value(QStringLiteral("deletedAt")))
                                       : QVariant(0);
        projects.append(
            QVariantMap{{QStringLiteral("id"), id},
                        {QStringLiteral("name"), p.value(QStringLiteral("name")).toString()},
                        {QStringLiteral("path"), p.value(QStringLiteral("path")).toString()},
                        {QStringLiteral("roots"), roots},
                        {QStringLiteral("count"), 0},
                        {QStringLiteral("deleted"), deleted},
                        {QStringLiteral("deletedAt"), deletedAt}});
        knownProjects.insert(id);
    }
    QVariantList containers;
    for (const QVariant &cv : listOf(root.value(QStringLiteral("containers")))) {
        const QVariantMap c = mapOf(cv);
        const QString id = c.value(QStringLiteral("id")).toString();
        if (knownContainers.contains(id)) continue;
        const QVariant panels = truthy(c.value(QStringLiteral("panelsJson")))
                                    ? normalized(c.value(QStringLiteral("panelsJson")))
                                    : QVariant(QStringLiteral("[]"));
        const QVariant layoutActive = truthy(c.value(QStringLiteral("layoutActive")))
                                          ? normalized(c.value(QStringLiteral("layoutActive")))
                                          : QVariant(0);
        containers.append(QVariantMap{
            {QStringLiteral("id"), id},
            {QStringLiteral("projectId"), c.value(QStringLiteral("projectId")).toString()},
            {QStringLiteral("name"), c.value(QStringLiteral("title")).toString()},
            {QStringLiteral("title"), c.value(QStringLiteral("title")).toString()},
            {QStringLiteral("cwd"), c.value(QStringLiteral("cwd")).toString()},
            {QStringLiteral("branch"), QString()},
            {QStringLiteral("updatedAt"), c.value(QStringLiteral("updatedAt"))},
            {QStringLiteral("sheetCount"), c.value(QStringLiteral("sheetCount"))},
            {QStringLiteral("panelsJson"), panels},
            {QStringLiteral("layoutActive"), layoutActive},
            {QStringLiteral("runningCount"), 0},
            {QStringLiteral("waitingCount"), 0},
            {QStringLiteral("unreadCount"), 0},
            {QStringLiteral("errorCount"), 0},
            {QStringLiteral("lastActiveAt"), 0}});
        knownContainers.insert(id);
    }
    QVariantList archived;
    for (const QVariant &cv : listOf(root.value(QStringLiteral("archivedContainers")))) {
        const QVariantMap c = mapOf(cv);
        const QString id = c.value(QStringLiteral("id")).toString();
        if (knownArchived.contains(id)) continue;
        archived.append(QVariantMap{
            {QStringLiteral("id"), id},
            {QStringLiteral("projectId"), c.value(QStringLiteral("projectId")).toString()},
            {QStringLiteral("name"), c.value(QStringLiteral("title")).toString()},
            {QStringLiteral("title"), c.value(QStringLiteral("title")).toString()},
            {QStringLiteral("cwd"), c.value(QStringLiteral("cwd")).toString()},
            {QStringLiteral("updatedAt"), c.value(QStringLiteral("updatedAt"))},
            {QStringLiteral("sheetCount"), c.value(QStringLiteral("sheetCount"))}});
        knownArchived.insert(id);
    }
    return QVariantMap{{QStringLiteral("projects"), projects},
                       {QStringLiteral("containers"), containers},
                       {QStringLiteral("archived"), archived}};
}

QVariantMap ShellDeriveLogic::planProjectRemoval(const QVariant &layouts,
                                                 const QVariant &restoredGates,
                                                 const QVariant &sheetContainer,
                                                 const QVariant &parkedOrder,
                                                 const QVariantList &containerIds) const {
    QSet<QString> removed;
    for (const QVariant &id : containerIds) removed.insert(id.toString());
    QVariantMap nextLayouts = mapOf(layouts);
    for (const QString &cid : removed) nextLayouts.remove(cid);

    const QVariantMap gates = mapOf(restoredGates);
    const QVariantMap sheetContainers = mapOf(sheetContainer);
    QVariantMap nextGates;
    bool gatesChanged = false;
    for (auto it = gates.constBegin(); it != gates.constEnd(); ++it) {
        const QString container = sheetContainers.value(it.key()).toString();
        if (removed.contains(container)) {
            gatesChanged = true;
            continue;
        }
        nextGates.insert(it.key(), it.value());
    }
    QVariantList nextParked;
    for (const QVariant &cid : listOf(parkedOrder)) {
        if (!removed.contains(cid.toString())) nextParked.append(cid);
    }
    return QVariantMap{{QStringLiteral("layouts"), nextLayouts},
                       {QStringLiteral("gates"), nextGates},
                       {QStringLiteral("gatesChanged"), gatesChanged},
                       {QStringLiteral("parkedOrder"), nextParked}};
}

QVariantList ShellDeriveLogic::prepareQuitIds(const QString &activeContainerId,
                                              const QVariant &activeLayout,
                                              const QVariant &parkedOrder,
                                              const QVariant &layouts) const {
    QVariantList uniq;
    const auto appendUnique = [&uniq](const QVariantList &ids) {
        for (const QVariant &id : ids) {
            const bool seen = std::ranges::any_of(
                uniq, [&id](const QVariant &u) { return u.toString() == id.toString(); });
            if (!seen) uniq.append(id.toString());
        }
    };
    const QVariantMap active = mapOf(activeLayout);
    if (!activeContainerId.isEmpty())
        appendUnique(collectSheets(treeFor(activeContainerId, activeContainerId, active, layouts)));
    for (const QVariant &pc : listOf(parkedOrder)) {
        const QString cid = pc.toString();
        appendUnique(collectSheets(treeFor(cid, activeContainerId, active, layouts)));
    }
    return uniq;
}

QVariantMap ShellDeriveLogic::archiveRow(const QString &cid, const QVariant &container,
                                         qreal now) const {
    const QVariantMap c = mapOf(container);
    return QVariantMap{
        {QStringLiteral("id"), cid},
        {QStringLiteral("projectId"), c.value(QStringLiteral("projectId")).toString()},
        {QStringLiteral("name"), c.value(QStringLiteral("title")).toString()},
        {QStringLiteral("title"), c.value(QStringLiteral("title")).toString()},
        {QStringLiteral("cwd"), c.value(QStringLiteral("cwd")).toString()},
        {QStringLiteral("updatedAt"), now},
        {QStringLiteral("sheetCount"), c.value(QStringLiteral("sheetCount"))}};
}

QVariantMap ShellDeriveLogic::unarchivedContainerRow(const QString &cid,
                                                     const QVariant &archivedRow, qreal now) const {
    const bool hasRow = archivedRow.isValid() && !archivedRow.isNull();
    const QVariantMap row = hasRow ? mapOf(archivedRow) : QVariantMap{};
    const QString title = hasRow ? row.value(QStringLiteral("title")).toString() : QString();
    return QVariantMap{
        {QStringLiteral("id"), cid},
        {QStringLiteral("projectId"),
         hasRow ? row.value(QStringLiteral("projectId")).toString() : QString()},
        {QStringLiteral("name"), title},
        {QStringLiteral("title"), title},
        {QStringLiteral("cwd"), hasRow ? row.value(QStringLiteral("cwd")).toString() : QString()},
        {QStringLiteral("branch"), QString()},
        {QStringLiteral("updatedAt"), now},
        {QStringLiteral("sheetCount"),
         hasRow ? row.value(QStringLiteral("sheetCount")) : QVariant(0)},
        {QStringLiteral("panelsJson"), QStringLiteral("[]")},
        {QStringLiteral("layoutActive"), 0},
        {QStringLiteral("runningCount"), 0},
        {QStringLiteral("waitingCount"), 0},
        {QStringLiteral("unreadCount"), 0},
        {QStringLiteral("errorCount"), 0},
        {QStringLiteral("lastActiveAt"), 0}};
}

QVariantList ShellDeriveLogic::collectSheetsFor(const QVariant &layouts,
                                                const QString &activeContainerId,
                                                const QVariant &activeLayout,
                                                const QVariantList &containerIds) const {
    QVariantList uniq;
    const QVariantMap active = mapOf(activeLayout);
    const auto appendUnique = [&uniq](const QVariantList &ids) {
        for (const QVariant &id : ids) {
            const bool seen = std::ranges::any_of(
                uniq, [&id](const QVariant &u) { return u.toString() == id.toString(); });
            if (!seen) uniq.append(id.toString());
        }
    };
    for (const QVariant &cv : containerIds) {
        const QString cid = cv.toString();
        appendUnique(collectSheets(treeFor(cid, activeContainerId, active, layouts)));
    }
    return uniq;
}

QVariantList ShellDeriveLogic::trimAttentionToastKeys(const QVariantList &keys,
                                                      const QString &newKey, int max) const {
    const bool present =
        std::ranges::any_of(keys, [&newKey](const QVariant &k) { return k.toString() == newKey; });
    if (present) return {};
    QVariantList attentionKeys;
    for (const QVariant &k : keys) {
        if (k.toString().startsWith(QLatin1String("attention:"))) attentionKeys.append(k);
    }
    QVariantList trim;
    int start = 0;
    while (attentionKeys.size() - start >= max) trim.append(attentionKeys.at(start++));
    return trim;
}

QVariantMap ShellDeriveLogic::appendSheetOrRoot(const QVariant &layout, const QString &nid,
                                                const QString &sheetId,
                                                const QJSValue &newNid) const {
    QVariantMap tree = mapOf(layout);
    QVector<int> path;
    const bool hasNode = !nid.isEmpty() && findTreePath(tree, nid, path);
    if (!hasNode) {
        const QString rootNid = callNewNid(newNid);
        const QVariantMap root = makeTabsNode(rootNid, QVariantList{sheetId});
        return QVariantMap{{QStringLiteral("layout"), root},
                           {QStringLiteral("nid"), rootNid},
                           {QStringLiteral("index"), 0}};
    }
    tree = appendSheet(layout, nid, sheetId);
    const QVariantMap node = treeAtPath(tree, path);
    const int index = static_cast<int>(listOf(node.value(QStringLiteral("sheets"))).size()) - 1;
    return QVariantMap{{QStringLiteral("layout"), tree},
                       {QStringLiteral("nid"), nid},
                       {QStringLiteral("index"), index}};
}

QVariantMap ShellDeriveLogic::newContainerLayout(const QVariant &layouts, const QString &cid,
                                                 const QString &kind, const QString &sid,
                                                 const QString &cwd, const QJSValue &newNid) const {
    const QString nid = callNewNid(newNid);
    const QString base = kindBase(kind, kind);
    QVariantMap params;
    if (kind == QLatin1String("codespace") || kind == QLatin1String("quickidea"))
        params.insert(QStringLiteral("root"), cwd);
    else if (kind == QLatin1String("piano"))
        params.insert(QStringLiteral("workspaceRoot"), cwd);
    const QVariantMap descriptor{{QStringLiteral("kind"), kind},
                                 {QStringLiteral("restore"), restoreForKind(kind)},
                                 {QStringLiteral("titleCache"), base},
                                 {QStringLiteral("params"), params}};
    const QVariantMap root = makeTabsNode(nid, QVariantList{sid});
    const QVariantMap entry{{QStringLiteral("zoom"), QString()},
                            {QStringLiteral("root"), root},
                            {QStringLiteral("sheets"), QVariantMap{{sid, descriptor}}}};
    QVariantMap l = mapOf(layouts);
    l.insert(cid, entry);
    return l;
}

QVariantMap ShellDeriveLogic::loadLayoutSnapshot(const QVariant &layouts,
                                                 const QString &cid) const {
    const QVariantMap l = mapOf(layouts);
    if (!l.contains(cid)) return QVariantMap{{QStringLiteral("hasEntry"), false}};
    const QVariantMap entry = mapOf(l.value(cid));
    const QVariant root = entry.value(QStringLiteral("root"));
    const bool hasRoot = entry.contains(QStringLiteral("root")) && truthy(root);
    const QVariant cloned = hasRoot ? cloneDeep(root) : QVariant();
    QString zoom = entry.value(QStringLiteral("zoom")).toString();
    if (!hasRoot || zoom.isEmpty()) {
        zoom.clear();
    } else {
        QVector<int> path;
        if (!findTreePath(mapOf(cloned), zoom, path)) zoom.clear();
    }
    return QVariantMap{{QStringLiteral("hasEntry"), true},
                       {QStringLiteral("hasRoot"), hasRoot},
                       {QStringLiteral("layout"), cloned},
                       {QStringLiteral("zoom"), zoom}};
}

QVariantMap ShellDeriveLogic::legacyPanelsLayout(const QVariant &panels, int layoutActive,
                                                 const QJSValue &newNid) const {
    const QVariantList panelList = listOf(panels);
    const QString nid = callNewNid(newNid);
    QVariantMap sheets;
    for (const QVariant &panel : panelList) {
        const QString id = panel.toString();
        sheets.insert(id, synthesizeDescriptor(id, QString()));
    }
    const QVariantMap root = makeTabsNode(nid, panelList);
    const int maxIndex = std::max(0, static_cast<int>(panelList.size()) - 1);
    const int activeIndex = std::clamp(layoutActive, 0, maxIndex);
    return QVariantMap{{QStringLiteral("layout"), root},
                       {QStringLiteral("sheets"), sheets},
                       {QStringLiteral("active"), QVariantMap{{nid, activeIndex}}}};
}

QVariantMap ShellDeriveLogic::liftGateMap(const QVariant &gates, const QString &id) const {
    const QVariantMap current = mapOf(gates);
    if (!current.contains(id) || current.value(id).metaType().id() != QMetaType::Bool ||
        !current.value(id).toBool())
        return QVariantMap{{QStringLiteral("changed"), false}, {QStringLiteral("gates"), current}};
    QVariantMap next = current;
    next.remove(id);
    return QVariantMap{{QStringLiteral("changed"), true}, {QStringLiteral("gates"), next}};
}

QVariantMap ShellDeriveLogic::sheetKindMeta(const QString &kind) const {
    return QVariantMap{{QStringLiteral("base"), kindBase(kind, kind)},
                       {QStringLiteral("glyph"), kindGlyph(kind)}};
}

QString ShellDeriveLogic::nextSheetId(const QJSValue &sheetHandles, const QString &kind,
                                      const QString &cid) const {
    int count = 0;
    const QString prefix = QLatin1Char(':') + cid + QLatin1Char('-');
    if (sheetHandles.isObject()) {
        QJSValueIterator it(sheetHandles);
        while (it.hasNext()) {
            it.next();
            const QJSValue handle = it.value();
            const QString handleKind = handle.property(QStringLiteral("kind")).toString();
            if (handleKind == kind && it.name().indexOf(prefix) > 0) ++count;
        }
    }
    // 永不复用已发放/已持久化的 sheet id：除活 handle 与本引擎发过的 id 外，
    // piano 还必须避开 sidecar 侧所有会话键（piano:<container>-<n> 即
    // piano.meta.key；关闭后仍存在历史里，复用会让 /new 打开旧会话）。键集来自
    // conversations.list 应答——sidecar 冷启动应答回来前为空，此时铸出的键若与
    // 历史同键，服务端按既有会话附着（恢复语义，不报错）；该边界在 docs/piano-host.md 注明。
    QSet<QString> reserved = m_issuedSheetIds;
    if (kind == QLatin1String("piano")) {
        if (QObject *link = engineSingleton("PianoLink")) {
            QStringList keys;
            if (QMetaObject::invokeMethod(link, "conversationKeys", Qt::DirectConnection,
                                          Q_RETURN_ARG(QStringList, keys))) {
                for (const QString &key : keys) reserved.insert(key);
            }
        }
    }
    const auto candidate = [&kind, &cid](int n) {
        return kind + QLatin1Char(':') + cid + QLatin1Char('-') + QString::number(n);
    };
    const auto isFree = [&sheetHandles, &reserved](const QString &id) {
        if (reserved.contains(id)) return false;
        if (!sheetHandles.isObject()) return true;
        const QJSValue existing = sheetHandles.property(id);
        return existing.isUndefined() || existing.isNull() ||
               (!existing.isObject() && !existing.toBool());
    };
    QString id = candidate(count + 1);
    while (!isFree(id)) {
        ++count;
        id = candidate(count + 1);
    }
    m_issuedSheetIds.insert(id);
    return id;
}

int ShellDeriveLogic::countSheetsInContainer(const QJSValue &sheetHandles,
                                             const QJSValue &sheetContainer, const QString &kind,
                                             const QString &cid) const {
    if (!sheetHandles.isObject() || !sheetContainer.isObject()) return 0;
    int count = 0;
    QJSValueIterator it(sheetHandles);
    while (it.hasNext()) {
        it.next();
        const QString id = it.name();
        const QJSValue handle = it.value();
        const QString handleKind = handle.property(QStringLiteral("kind")).toString();
        if (handleKind != kind) continue;
        const QString container = sheetContainer.property(id).toString();
        if (container == cid) ++count;
    }
    return count;
}

QVariantMap ShellDeriveLogic::persistContainerInput(const QString &cid,
                                                    const QString &activeContainerId,
                                                    const QVariant &activeLayout,
                                                    const QVariant &layouts,
                                                    const QString &zoomedNid) const {
    if (cid.isEmpty()) return QVariantMap{{QStringLiteral("persist"), false}};
    const QVariantMap lm = mapOf(layouts);
    const bool hasEntry = lm.contains(cid) && truthy(lm.value(cid));
    if (cid != activeContainerId && !hasEntry)
        return QVariantMap{{QStringLiteral("persist"), false}};
    QVariant rootTree;
    QString zoom;
    if (cid == activeContainerId) {
        rootTree = normalized(activeLayout);
        zoom = zoomedNid;
    } else {
        const QVariantMap entry = mapOf(lm.value(cid));
        const QVariant root = entry.value(QStringLiteral("root"));
        rootTree =
            entry.contains(QStringLiteral("root")) && truthy(root) ? normalized(root) : QVariant();
        const QVariant z = entry.value(QStringLiteral("zoom"));
        zoom = truthy(z) ? z.toString() : QString();
    }
    return QVariantMap{{QStringLiteral("persist"), true},
                       {QStringLiteral("rootTree"), rootTree},
                       {QStringLiteral("zoom"), zoom}};
}

QVariantMap ShellDeriveLogic::saveLayoutSnapshot(const QVariant &layouts, const QString &cid,
                                                 const QString &zoom, const QVariant &root) const {
    QVariantMap l = mapOf(layouts);
    QVariantMap prev;
    if (l.contains(cid) && truthy(l.value(cid))) prev = mapOf(l.value(cid));
    const QVariant sheets =
        prev.contains(QStringLiteral("sheets")) && truthy(prev.value(QStringLiteral("sheets")))
            ? prev.value(QStringLiteral("sheets"))
            : QVariant(QVariantMap{});
    l.insert(cid, QVariantMap{{QStringLiteral("zoom"), zoom},
                              {QStringLiteral("root"), normalized(root)},
                              {QStringLiteral("sheets"), sheets}});
    return l;
}

QVariantMap ShellDeriveLogic::applyAdoptedLayout(const QString &cid, const QVariant &layouts,
                                                 const QVariant &activeMap,
                                                 const QVariant &adoptResult) const {
    const QVariantMap res = mapOf(adoptResult);
    const bool hasLayout = truthy(res.value(QStringLiteral("hasLayout")));
    const QVariantMap layout =
        hasLayout ? mapOf(res.value(QStringLiteral("layout"))) : QVariantMap{};
    QString zoom = res.value(QStringLiteral("zoom")).toString();
    if (!hasLayout || zoom.isEmpty()) {
        zoom.clear();
    } else {
        QVector<int> path;
        if (!findTreePath(layout, zoom, path)) zoom.clear();
    }
    QVariantMap nextActive = mapOf(activeMap);
    const QVariantMap active = mapOf(res.value(QStringLiteral("active")));
    for (auto it = active.constBegin(); it != active.constEnd(); ++it)
        nextActive.insert(it.key(), it.value());
    QVariantMap nextLayouts = mapOf(layouts);
    nextLayouts.insert(
        cid, QVariantMap{{QStringLiteral("zoom"), zoom},
                         {QStringLiteral("root"), hasLayout ? QVariant(layout) : QVariant()},
                         {QStringLiteral("sheets"), res.value(QStringLiteral("sheets"))}});
    return QVariantMap{{QStringLiteral("hasLayout"), hasLayout},
                       {QStringLiteral("layout"), layout},
                       {QStringLiteral("zoom"), zoom},
                       {QStringLiteral("activeMap"), nextActive},
                       {QStringLiteral("layouts"), nextLayouts}};
}

QVariantMap ShellDeriveLogic::registerChannelSourceMap(const QVariant &sourceMap,
                                                       const QString &address,
                                                       const QString &sheetId,
                                                       const QJSValue &token) const {
    if (address.isEmpty() || sheetId.isEmpty())
        return QVariantMap{{QStringLiteral("changed"), false},
                           {QStringLiteral("map"), mapOf(sourceMap)}};
    QVariantMap next = mapOf(sourceMap);
    QVariantMap entry{{QStringLiteral("sheetId"), sheetId},
                      {QStringLiteral("token"), QVariant::fromValue(token)}};
    next.insert(address, entry);
    return QVariantMap{{QStringLiteral("changed"), true}, {QStringLiteral("map"), next}};
}

QVariantMap ShellDeriveLogic::unregisterChannelSourceMap(const QVariant &sourceMap,
                                                         const QString &address,
                                                         const QJSValue &token) const {
    QVariantMap current = mapOf(sourceMap);
    if (!current.contains(address))
        return QVariantMap{{QStringLiteral("changed"), false}, {QStringLiteral("map"), current}};
    const QVariantMap cur = mapOf(current.value(address));
    const QVariant stored = cur.value(QStringLiteral("token"));
    bool same = false;
    if (stored.metaType().id() == qMetaTypeId<QJSValue>()) {
        same = stored.value<QJSValue>().strictlyEquals(token);
    } else if (stored.metaType().flags().testFlag(QMetaType::PointerToQObject)) {
        const QObject *object = stored.value<QObject *>();
        same = object && token.isQObject() && object == token.toQObject();
    } else {
        same = stored == token.toVariant();
    }
    if (!same)
        return QVariantMap{{QStringLiteral("changed"), false}, {QStringLiteral("map"), current}};
    current.remove(address);
    return QVariantMap{{QStringLiteral("changed"), true}, {QStringLiteral("map"), current}};
}

QVariantMap ShellDeriveLogic::performDropPlan(const QString &fromNid, int fromIdx,
                                              const QVariant &spec, const QVariant &layout,
                                              const QVariant &activeMap,
                                              const QString &activeNodeNid,
                                              const QString &zoomedNid,
                                              const QJSValue &newNid) const {
    const QVariantMap specMap = mapOf(spec);
    const QString mode = specMap.value(QStringLiteral("mode")).toString();
    QVariantMap tree = mapOf(layout);
    QVariantMap active = mapOf(activeMap);
    QString nodeNid = activeNodeNid;
    QString zoom = zoomedNid;

    QVector<int> fromPath;
    if (findTreePath(tree, fromNid, fromPath)) {
        const QVariantMap fromNode = treeAtPath(tree, fromPath);
        const int sheetCount =
            static_cast<int>(listOf(fromNode.value(QStringLiteral("sheets"))).size());
        if (sheetCount == 1 && specMap.value(QStringLiteral("nid")).toString() == fromNid)
            return QVariantMap{{QStringLiteral("noop"), true}};
    }

    QString target;
    if (mode == QLatin1String("split")) {
        const QVariantMap split =
            splitNodeIn(tree, specMap.value(QStringLiteral("nid")).toString(),
                        specMap.value(QStringLiteral("side")).toString(), newNid);
        target = split.value(QStringLiteral("created")).toString();
        tree = mapOf(split.value(QStringLiteral("tree")));
        if (target.isEmpty()) return QVariantMap{{QStringLiteral("noop"), true}};
    }

    const QVariantMap taken = takeTabIn(tree, fromNid, fromIdx, active.value(fromNid).toInt());
    tree = truthy(taken.value(QStringLiteral("hasTree")))
               ? mapOf(taken.value(QStringLiteral("tree")))
               : QVariantMap{};
    if (truthy(taken.value(QStringLiteral("remains")))) {
        active.insert(fromNid, taken.value(QStringLiteral("active")));
        nodeNid = fromNid;
    }
    if (!zoom.isEmpty()) {
        QVector<int> zoomPath;
        if (!findTreePath(tree, zoom, zoomPath)) zoom.clear();
    }
    {
        QVector<int> activePath;
        if (nodeNid.isEmpty() || !findTreePath(tree, nodeNid, activePath))
            nodeNid = firstTabNid(tree);
    }

    const QString sheetId = taken.value(QStringLiteral("id")).toString();
    if (sheetId.isEmpty()) {
        if (!target.isEmpty()) {
            const QVariantMap pruned = removeEmptyGroupIn(tree, target);
            const bool hasTree = truthy(pruned.value(QStringLiteral("hasTree")));
            tree = hasTree ? mapOf(pruned.value(QStringLiteral("tree"))) : QVariantMap{};
        }
        return QVariantMap{{QStringLiteral("noop"), false},
                           {QStringLiteral("completed"), false},
                           {QStringLiteral("hasTree"), !tree.isEmpty()},
                           {QStringLiteral("layout"), tree},
                           {QStringLiteral("activeMap"), active},
                           {QStringLiteral("activeNodeNid"), nodeNid},
                           {QStringLiteral("zoomedNid"), zoom}};
    }

    const QString specNid = specMap.value(QStringLiteral("nid")).toString();
    if (!target.isEmpty()) {
        tree = appendSheet(tree, target, sheetId);
        active.insert(target, 0);
        nodeNid = target;
    } else if (mode == QLatin1String("bar")) {
        int idx = specMap.value(QStringLiteral("index")).toInt();
        if (specNid == fromNid && idx > fromIdx) --idx;
        QVector<int> path;
        int len = 0;
        if (findTreePath(tree, specNid, path))
            len = static_cast<int>(
                listOf(treeAtPath(tree, path).value(QStringLiteral("sheets"))).size());
        idx = std::clamp(idx, 0, len);
        tree = insertSheetAt(tree, specNid, idx, sheetId);
        active.insert(specNid, idx);
        nodeNid = specNid;
    } else if (mode == QLatin1String("center")) {
        if (specNid == fromNid) {
            QVector<int> path;
            int len = 0;
            if (findTreePath(tree, specNid, path))
                len = static_cast<int>(
                    listOf(treeAtPath(tree, path).value(QStringLiteral("sheets"))).size());
            const int back = std::clamp(fromIdx, 0, len);
            tree = insertSheetAt(tree, specNid, back, sheetId);
            active.insert(specNid, fromIdx);
            nodeNid = specNid;
        } else {
            tree = appendSheet(tree, specNid, sheetId);
            QVector<int> path;
            int len = 0;
            if (findTreePath(tree, specNid, path))
                len = static_cast<int>(
                    listOf(treeAtPath(tree, path).value(QStringLiteral("sheets"))).size());
            active.insert(specNid, len - 1);
            nodeNid = specNid;
        }
    }
    zoom.clear();
    return QVariantMap{{QStringLiteral("noop"), false},
                       {QStringLiteral("completed"), true},
                       {QStringLiteral("hasTree"), !tree.isEmpty()},
                       {QStringLiteral("layout"), tree},
                       {QStringLiteral("activeMap"), active},
                       {QStringLiteral("activeNodeNid"), nodeNid},
                       {QStringLiteral("zoomedNid"), zoom}};
}

QVariantMap ShellDeriveLogic::attentionToastPlan(const QJSValue &sheetHandles,
                                                 const QString &sheetId) const {
    if (sheetId.isEmpty() || !sheetHandles.isObject())
        return QVariantMap{{QStringLiteral("show"), false}};
    const QJSValue handle = sheetHandles.property(sheetId);
    if (handle.isUndefined() || handle.isNull())
        return QVariantMap{{QStringLiteral("show"), false}};
    if (handle.property(QStringLiteral("failed")).toBool())
        return QVariantMap{{QStringLiteral("show"), false}};
    QString title = handle.property(QStringLiteral("title")).toString();
    if (title.isEmpty()) title = sheetId;
    const QString key = QStringLiteral("attention:") + sheetId;
    const QString message =
        QCoreApplication::translate("ShellStore", "会话「%1」待你回答").arg(title);
    const QString actionLabel = QCoreApplication::translate("ShellStore", "去回答");
    const QVariantMap options{{QStringLiteral("key"), key},
                              {QStringLiteral("message"), message},
                              {QStringLiteral("actionLabel"), actionLabel},
                              {QStringLiteral("severity"), QStringLiteral("warn")},
                              {QStringLiteral("sticky"), true},
                              {QStringLiteral("dismissible"), true}};
    return QVariantMap{{QStringLiteral("show"), true},
                       {QStringLiteral("key"), key},
                       {QStringLiteral("options"), options}};
}

QVariantMap ShellDeriveLogic::setHostToastAction(const QVariant &actions, const QString &key,
                                                 const QJSValue &action) const {
    QVariantMap next = mapOf(actions);
    next.insert(key, QVariant::fromValue(action));
    return QVariantMap{{QStringLiteral("changed"), true}, {QStringLiteral("actions"), next}};
}

QVariantMap ShellDeriveLogic::removeHostToastAction(const QVariant &actions,
                                                    const QString &key) const {
    QVariantMap current = mapOf(actions);
    if (!current.contains(key))
        return QVariantMap{{QStringLiteral("changed"), false},
                           {QStringLiteral("actions"), current}};
    current.remove(key);
    return QVariantMap{{QStringLiteral("changed"), true}, {QStringLiteral("actions"), current}};
}

QVariantMap ShellDeriveLogic::planStatusUpdateWith(
    const QVariantList &containers, const QString &activeContainerId, const QVariant &activeLayout,
    const QVariant &layouts, const std::function<QVariantMap(const QString &)> &statusFor,
    qreal now, const QVariant &activityTouchAt, const QVariant &activityTouchStamp) const {
    const QVariantMap status =
        computeStatusCountsWith(containers, activeContainerId, activeLayout, layouts, statusFor);
    const QVariantList rows = listOf(status.value(QStringLiteral("rows")));
    QVariantList updates;
    bool countsDirty = false;
    bool activityChanged = false;
    QVariantMap nextTouchAt = mapOf(activityTouchAt);
    QVariantMap nextTouchStamp = mapOf(activityTouchStamp);
    QVariantList touches;
    for (const QVariant &rowValue : rows) {
        const QVariantMap row = mapOf(rowValue);
        const int index = row.value(QStringLiteral("index")).toInt();
        const QString id = row.value(QStringLiteral("id")).toString();
        const auto appendUpdate = [&updates, index](const QString &field, const QVariant &value) {
            updates.append(QVariantMap{{QStringLiteral("index"), index},
                                       {QStringLiteral("field"), field},
                                       {QStringLiteral("value"), value}});
        };
        if (truthy(row.value(QStringLiteral("runningChanged")))) {
            appendUpdate(QStringLiteral("runningCount"), row.value(QStringLiteral("runningCount")));
            countsDirty = true;
        }
        if (truthy(row.value(QStringLiteral("waitingChanged")))) {
            appendUpdate(QStringLiteral("waitingCount"), row.value(QStringLiteral("waitingCount")));
            countsDirty = true;
        }
        if (truthy(row.value(QStringLiteral("unreadChanged")))) {
            appendUpdate(QStringLiteral("unreadCount"), row.value(QStringLiteral("unreadCount")));
            countsDirty = true;
        }
        if (truthy(row.value(QStringLiteral("errorChanged")))) {
            appendUpdate(QStringLiteral("errorCount"), row.value(QStringLiteral("errorCount")));
            countsDirty = true;
        }
        if (truthy(row.value(QStringLiteral("activityChanged")))) {
            appendUpdate(QStringLiteral("lastActiveAt"), row.value(QStringLiteral("lastActiveAt")));
            activityChanged = true;
        }
        const qreal last = row.value(QStringLiteral("lastActiveAt")).toDouble();
        if (id.isEmpty() || last <= 0.0) continue;
        if (last <= nextTouchStamp.value(id).toDouble()) continue;
        if (now - nextTouchAt.value(id).toDouble() < 10000.0) continue;
        nextTouchAt.insert(id, now);
        nextTouchStamp.insert(id, last);
        touches.append(id);
    }
    return QVariantMap{{QStringLiteral("updates"), updates},
                       {QStringLiteral("countsDirty"), countsDirty},
                       {QStringLiteral("activityChanged"), activityChanged},
                       {QStringLiteral("touches"), touches},
                       {QStringLiteral("activityTouchAt"), nextTouchAt},
                       {QStringLiteral("activityTouchStamp"), nextTouchStamp}};
}

QVariantMap ShellDeriveLogic::planStatusUpdate(const QVariantList &containers,
                                               const QString &activeContainerId,
                                               const QVariant &activeLayout,
                                               const QVariant &layouts, const QJSValue &statusFor,
                                               qreal now, const QVariant &activityTouchAt,
                                               const QVariant &activityTouchStamp) const {
    const auto statusForCpp = [this, &statusFor](const QString &id) -> QVariantMap {
        if (!statusFor.isCallable()) return {};
        return statusFor.call(oneArg(engine(), id)).toVariant().toMap();
    };
    return planStatusUpdateWith(containers, activeContainerId, activeLayout, layouts, statusForCpp,
                                now, activityTouchAt, activityTouchStamp);
}

void ShellDeriveLogic::reconcileHostToasts(const QVariant &channelSourceMap,
                                           const QJSValue &sheetHandles) const {
    QObject *attention = engineSingleton("AttentionRegistry");
    QVariantList entries;
    if (attention && !QMetaObject::invokeMethod(attention, "entriesList", Qt::DirectConnection,
                                                Q_RETURN_ARG(QVariantList, entries)))
        entries.clear();
    const QVariantMap channels = mapOf(channelSourceMap);
    QVariantList dropSheets;
    QVariantList dropAddresses;
    for (const QVariant &entryValue : entries) {
        const QVariantMap entry = mapOf(entryValue);
        const QString sid = entry.value(QStringLiteral("sheetId")).toString();
        if (!sid.isEmpty()) {
            if (!sheetHandles.isObject()) {
                dropSheets.append(sid);
                continue;
            }
            const QJSValue handle = sheetHandles.property(sid);
            if (handle.isUndefined() || handle.isNull() ||
                handle.property(QStringLiteral("failed")).toBool())
                dropSheets.append(sid);
            continue;
        }
        const QString address = entry.value(QStringLiteral("address")).toString();
        if (!address.isEmpty() && !channels.contains(address)) dropAddresses.append(address);
    }
    QObject *shell = engineSingleton("ShellStore");
    for (const QVariant &sid : dropSheets) {
        if (attention)
            QMetaObject::invokeMethod(attention, "dropSheet", Qt::DirectConnection,
                                      Q_ARG(QString, sid.toString()));
        if (shell)
            QMetaObject::invokeMethod(shell, "dismissWaitingAttention", Qt::DirectConnection,
                                      Q_ARG(QVariant, sid.toString()));
    }
    if (attention) {
        for (const QVariant &address : dropAddresses)
            QMetaObject::invokeMethod(attention, "dropAddress", Qt::DirectConnection,
                                      Q_ARG(QString, address.toString()));
    }
    if (QObject *notifier = engineSingleton("HostNotifier"))
        QMetaObject::invokeMethod(notifier, "reconcile", Qt::DirectConnection);
}

QVariantMap ShellDeriveLogic::setSheetTitleState(const QJSValue &sheetHandles,
                                                 const QJSValue &sheetContainer,
                                                 const QVariant &layouts, const QString &id,
                                                 const QJSValue &title) const {
    QString clean;
    const bool hasHandle = sheetHandles.isObject() && sheetHandles.property(id).isObject() &&
                           !sheetHandles.property(id).isNull();
    if (hasHandle) {
        QJSValue handle = sheetHandles.property(id);
        handle.setProperty(QStringLiteral("title"), title);
        clean = handle.property(QStringLiteral("title")).toString();
    } else {
        clean = title.toString();
    }
    QString cid;
    if (sheetContainer.isObject()) {
        const QJSValue value = sheetContainer.property(id);
        if (!value.isUndefined() && !value.isNull()) cid = value.toString();
    }
    if (cid.isEmpty())
        return QVariantMap{{QStringLiteral("changed"), false},
                           {QStringLiteral("layouts"), mapOf(layouts)}};
    return setDescriptorTitle(layouts, cid, id, clean);
}

QVariantMap ShellDeriveLogic::updateSheetParamsState(const QJSValue &sheetContainer,
                                                     const QVariant &layouts, const QString &id,
                                                     const QVariant &patch) const {
    QString cid;
    if (sheetContainer.isObject()) {
        const QJSValue value = sheetContainer.property(id);
        if (!value.isUndefined() && !value.isNull()) cid = value.toString();
    }
    if (cid.isEmpty())
        return QVariantMap{{QStringLiteral("changed"), false},
                           {QStringLiteral("layouts"), mapOf(layouts)}};
    return patchSheetParams(layouts, cid, id, patch);
}

bool ShellDeriveLogic::loadLayoutState(const QString &cid, const QJSValue &newNid) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return false;
    const QVariantMap layouts = mapOf(shell->property("layouts"));
    const auto setNullLayout = [shell]() {
        shell->setProperty("layout", QVariant::fromValue(QJSValue(QJSValue::NullValue)));
    };
    if (layouts.contains(cid) && truthy(layouts.value(cid))) {
        const QVariantMap snap = loadLayoutSnapshot(layouts, cid);
        if (truthy(snap.value(QStringLiteral("hasRoot"))))
            shell->setProperty("layout", snap.value(QStringLiteral("layout")));
        else
            setNullLayout();
        shell->setProperty("zoomedNid", snap.value(QStringLiteral("zoom")));
        QMetaObject::invokeMethod(shell, "syncActiveNodeNid", Qt::DirectConnection);
        return true;
    }
    if (QObject *workspaces = engineSingleton("Workspaces")) {
        QVariantMap payload;
        if (QMetaObject::invokeMethod(workspaces, "loadContainerLayout", Qt::DirectConnection,
                                      Q_RETURN_ARG(QVariantMap, payload), Q_ARG(QString, cid)) &&
            truthy(payload.value(QStringLiteral("v"))) &&
            payload.value(QStringLiteral("v")).toInt() == 1) {
            QMetaObject::invokeMethod(shell, "adoptLayout", Qt::DirectConnection,
                                      Q_ARG(QVariant, QVariant(cid)),
                                      Q_ARG(QVariant, QVariant(payload)));
            return true;
        }
    }
    QVariant containerVar;
    QMetaObject::invokeMethod(shell, "containerOf", Qt::DirectConnection,
                              Q_RETURN_ARG(QVariant, containerVar), Q_ARG(QVariant, QVariant(cid)));
    const QVariantMap container = mapOf(containerVar);
    QVariantList panels;
    const QString panelsJson = container.value(QStringLiteral("panelsJson")).toString();
    if (!panelsJson.isEmpty()) {
        QJsonParseError error;
        const QJsonDocument doc = QJsonDocument::fromJson(panelsJson.toUtf8(), &error);
        if (error.error == QJsonParseError::NoError) panels = listOf(doc.toVariant());
    }
    if (!panels.isEmpty()) {
        const int layoutActive = truthy(container.value(QStringLiteral("layoutActive")))
                                     ? container.value(QStringLiteral("layoutActive")).toInt()
                                     : 0;
        const QVariantMap plan = legacyPanelsLayout(panels, layoutActive, newNid);
        const QVariantMap planLayout = mapOf(plan.value(QStringLiteral("layout")));
        QVariantMap nextActive = mapOf(shell->property("activeMap"));
        const QVariantMap planActive = mapOf(plan.value(QStringLiteral("active")));
        for (auto it = planActive.constBegin(); it != planActive.constEnd(); ++it)
            nextActive.insert(it.key(), it.value());
        shell->setProperty("layout", planLayout);
        shell->setProperty("activeMap", nextActive);
        shell->setProperty("zoomedNid", QString());
        shell->setProperty("activeNodeNid", planLayout.value(QStringLiteral("nid")).toString());
        QVariantMap nextLayouts = layouts;
        nextLayouts.insert(
            cid, QVariantMap{{QStringLiteral("zoom"), QString()},
                             {QStringLiteral("root"), planLayout},
                             {QStringLiteral("sheets"), plan.value(QStringLiteral("sheets"))}});
        shell->setProperty("layouts", nextLayouts);
        QMetaObject::invokeMethod(shell, "registerSheets", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(cid)));
        return true;
    }
    setNullLayout();
    shell->setProperty("zoomedNid", QString());
    shell->setProperty("activeNodeNid", QString());
    return false;
}

QString ShellDeriveLogic::instantiateSheet(const QString &kind, const QString &nodeNid,
                                           const QVariant &extraParams,
                                           const QJSValue &sheetHandles,
                                           const QJSValue &sheetContainer,
                                           const QJSValue &newNid) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return {};
    const QString cid = shell->property("activeContainerId").toString();
    QVariant idVar;
    if (!QMetaObject::invokeMethod(shell, "castSheetId", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariant, idVar), Q_ARG(QVariant, QVariant(kind)),
                                   Q_ARG(QVariant, QVariant(cid))))
        return {};
    const QString id = idVar.toString();
    const int count = countSheetsInContainer(sheetHandles, sheetContainer, kind, cid);
    const QString base = kindBase(kind, kind);
    const QString glyph = kindGlyph(kind);
    const QString title =
        QCoreApplication::translate("ShellStore", "%1 %2").arg(base, QString::number(count + 1));
    QMetaObject::invokeMethod(shell, "ensureSheet", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(id)), Q_ARG(QVariant, QVariant(kind)),
                              Q_ARG(QVariant, QVariant(title)), Q_ARG(QVariant, QVariant(glyph)),
                              Q_ARG(QVariant, QVariant(cid)));
    const QVariantMap params =
        extraParams.isValid() && !extraParams.isNull() ? mapOf(extraParams) : QVariantMap{};
    QMetaObject::invokeMethod(shell, "addSheetDescriptor", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)), Q_ARG(QVariant, QVariant(id)),
                              Q_ARG(QVariant, QVariant(kind)), Q_ARG(QVariant, QVariant(title)),
                              Q_ARG(QVariant, QVariant(params)));
    const QVariantMap placed = appendSheetOrRoot(shell->property("layout"), nodeNid, id, newNid);
    shell->setProperty("layout", placed.value(QStringLiteral("layout")));
    QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                              Q_ARG(QVariant, placed.value(QStringLiteral("nid"))),
                              Q_ARG(QVariant, placed.value(QStringLiteral("index"))));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
    return id;
}

QString ShellDeriveLogic::instantiateSheetWithId(const QString &kind, const QString &nodeNid,
                                                 const QString &sheetId,
                                                 const QVariant &extraParams,
                                                 const QJSValue &sheetHandles,
                                                 const QJSValue &sheetContainer,
                                                 const QJSValue &newNid) const {
    if (sheetId.isEmpty()) return {};
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return {};
    m_issuedSheetIds.insert(sheetId);
    const QJSValue existing = sheetHandles.isObject() ? sheetHandles.property(sheetId) : QJSValue();
    const bool hasExisting =
        !existing.isUndefined() && !existing.isNull() && (existing.isObject() || existing.toBool());
    if (hasExisting) {
        const QString focused = focusSheetState(sheetId, sheetHandles, sheetContainer);
        return focused.isEmpty() ? QString() : sheetId;
    }
    const QString cid = shell->property("activeContainerId").toString();
    if (cid.isEmpty()) return {};
    const int count = countSheetsInContainer(sheetHandles, sheetContainer, kind, cid);
    const QString base = kindBase(kind, kind);
    const QString glyph = kindGlyph(kind);
    const QString title =
        QCoreApplication::translate("ShellStore", "%1 %2").arg(base, QString::number(count + 1));
    QMetaObject::invokeMethod(shell, "ensureSheet", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(sheetId)), Q_ARG(QVariant, QVariant(kind)),
                              Q_ARG(QVariant, QVariant(title)), Q_ARG(QVariant, QVariant(glyph)),
                              Q_ARG(QVariant, QVariant(cid)));
    const QVariantMap params =
        extraParams.isValid() && !extraParams.isNull() ? mapOf(extraParams) : QVariantMap{};
    QMetaObject::invokeMethod(shell, "addSheetDescriptor", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)), Q_ARG(QVariant, QVariant(sheetId)),
                              Q_ARG(QVariant, QVariant(kind)), Q_ARG(QVariant, QVariant(title)),
                              Q_ARG(QVariant, QVariant(params)));
    const QVariantMap placed =
        appendSheetOrRoot(shell->property("layout"), nodeNid, sheetId, newNid);
    shell->setProperty("layout", placed.value(QStringLiteral("layout")));
    QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                              Q_ARG(QVariant, placed.value(QStringLiteral("nid"))),
                              Q_ARG(QVariant, placed.value(QStringLiteral("index"))));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
    return sheetId;
}

QString ShellDeriveLogic::openSubsessionSheet(const QVariant &captainId, const QVariant &runId,
                                              const QVariant &title, const QJSValue &sheetHandles,
                                              const QJSValue &sheetContainer,
                                              const QJSValue &newNid) const {
    if (!subsessionSegmentOk(captainId) || !subsessionSegmentOk(runId)) return {};
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return {};
    const QString captain = normalized(captainId).toString();
    const QString run = normalized(runId).toString();
    QString id = QStringLiteral("subsession:") + captain + QLatin1Char('/') + run;
    const QString caption =
        title.isValid() && !title.isNull() ? normalized(title).toString() : QString();
    const auto sheetContainerOf = [&sheetContainer](const QString &sid) -> QString {
        if (!sheetContainer.isObject()) return {};
        const QJSValue value = sheetContainer.property(sid);
        if (value.isUndefined() || value.isNull()) return {};
        return value.toString();
    };
    const auto activeContainer = [shell]() -> QString {
        return shell->property("activeContainerId").toString();
    };
    const auto invokeVoid = [shell](const char *method, const QVariant &a0, const QVariant &a1) {
        QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_ARG(QVariant, a0),
                                  Q_ARG(QVariant, a1));
    };
    const auto invokeOne = [shell](const char *method, const QVariant &a0) {
        QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_ARG(QVariant, a0));
    };
    const QJSValue existing = sheetHandles.isObject() ? sheetHandles.property(id) : QJSValue();
    const bool hasExisting =
        !existing.isUndefined() && !existing.isNull() && (existing.isObject() || existing.toBool());
    if (hasExisting) {
        const QString ownCid = sheetContainerOf(id);
        if (!ownCid.isEmpty() && ownCid != activeContainer())
            invokeOne("openContainer", QVariant(ownCid));
        const QVariantMap found = locateSheetTab(shell->property("layout"), id);
        if (truthy(found.value(QStringLiteral("found"))))
            invokeVoid("setActive", found.value(QStringLiteral("nid")),
                       found.value(QStringLiteral("index")));
        if (!caption.isEmpty()) invokeVoid("setSheetTitle", QVariant(id), QVariant(caption));
        QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
        QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
        return id;
    }
    const QString captainSheetId = QStringLiteral("session:") + captain;
    const QString cid = sheetContainerOf(captainSheetId);
    if (cid.isEmpty()) return {};
    if (cid != activeContainer()) invokeOne("openContainer", QVariant(cid));
    const QVariantMap currentLayout = mapOf(shell->property("layout"));
    const QVariantMap captainTab = locateSheetTab(currentLayout, captainSheetId);
    QString targetNid = truthy(captainTab.value(QStringLiteral("found")))
                            ? captainTab.value(QStringLiteral("nid")).toString()
                            : QString();
    QVector<int> targetPath;
    if (targetNid.isEmpty() || !findTreePath(currentLayout, targetNid, targetPath))
        targetNid = shell->property("activeNodeNid").toString();
    const QString initialTitle =
        caption.isEmpty() ? kindBase(QStringLiteral("subsession"), QStringLiteral("subsession"))
                          : caption;
    const QString glyph = kindGlyph(QStringLiteral("subsession"));
    QMetaObject::invokeMethod(shell, "ensureSheet", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(id)),
                              Q_ARG(QVariant, QVariant(QStringLiteral("subsession"))),
                              Q_ARG(QVariant, QVariant(initialTitle)),
                              Q_ARG(QVariant, QVariant(glyph)), Q_ARG(QVariant, QVariant(cid)));
    const QVariantMap params{{QStringLiteral("captainId"), captain},
                             {QStringLiteral("runId"), run}};
    QMetaObject::invokeMethod(
        shell, "addSheetDescriptor", Qt::DirectConnection, Q_ARG(QVariant, QVariant(cid)),
        Q_ARG(QVariant, QVariant(id)), Q_ARG(QVariant, QVariant(QStringLiteral("subsession"))),
        Q_ARG(QVariant, QVariant(initialTitle)), Q_ARG(QVariant, QVariant(params)));
    const QVariantMap placed = appendSheetOrRoot(shell->property("layout"), targetNid, id, newNid);
    shell->setProperty("layout", placed.value(QStringLiteral("layout")));
    invokeVoid("setActive", placed.value(QStringLiteral("nid")),
               placed.value(QStringLiteral("index")));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
    return id;
}

QString ShellDeriveLogic::openPianoChildSheet(const QVariant &parentSheetId,
                                              const QVariant &conversationId, const QVariant &title,
                                              const QVariant &params, const QJSValue &sheetHandles,
                                              const QJSValue &sheetContainer,
                                              const QJSValue &newNid) const {
    // 子会话 id 进页签 id（容器 + 子会话恒一个页签）：同镜像地址段的合法性纪律
    if (!subsessionSegmentOk(conversationId)) return {};
    const QString parent = normalized(parentSheetId).toString();
    if (parent.isEmpty()) return {};
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return {};
    const QString child = normalized(conversationId).toString();
    const auto sheetContainerOf = [&sheetContainer](const QString &sid) -> QString {
        if (!sheetContainer.isObject()) return {};
        const QJSValue value = sheetContainer.property(sid);
        if (value.isUndefined() || value.isNull()) return {};
        return value.toString();
    };
    // 落点以父页签归属为准：查看器开在被查看者旁边才是语义（openSubsessionSheet 同款）
    const QString cid = sheetContainerOf(parent);
    if (cid.isEmpty()) return {};
    const QString kind = QStringLiteral("piano");
    // 非 const：两处 return id 走移动（与 openSubsessionSheet 同款）
    QString id = kind + QLatin1Char(':') + cid + QStringLiteral("-child-") + child;
    const QString caption =
        title.isValid() && !title.isNull() ? normalized(title).toString() : QString();
    const QJSValue existing = sheetHandles.isObject() ? sheetHandles.property(id) : QJSValue();
    const bool hasExisting =
        !existing.isUndefined() && !existing.isNull() && (existing.isObject() || existing.toBool());
    if (hasExisting) {
        // focus-or-create：已开只聚焦（跨容器开容器、切活页签、退出占屏）
        const QString focused = focusSheetState(id, sheetHandles, sheetContainer);
        if (focused.isEmpty()) return {};
        // 占位 caption 只在句柄标题还空着时落：附着后 PianoSheet.mirrorTitle 已把
        // 页签标题同步成子会话真实标题，再次直开只聚焦，不覆盖回通用「子会话」
        const QJSValue currentTitle =
            existing.isObject() ? existing.property(QStringLiteral("title")) : QJSValue();
        const bool untitled = currentTitle.isUndefined() || currentTitle.isNull() ||
                              currentTitle.toString().isEmpty();
        if (!caption.isEmpty() && untitled)
            QMetaObject::invokeMethod(shell, "setSheetTitle", Qt::DirectConnection,
                                      Q_ARG(QVariant, QVariant(id)),
                                      Q_ARG(QVariant, QVariant(caption)));
        return id;
    }
    if (cid != shell->property("activeContainerId").toString())
        QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(cid)));
    const QVariantMap currentLayout = mapOf(shell->property("layout"));
    const QVariantMap parentTab = locateSheetTab(currentLayout, parent);
    QString targetNid = truthy(parentTab.value(QStringLiteral("found")))
                            ? parentTab.value(QStringLiteral("nid")).toString()
                            : QString();
    QVector<int> targetPath;
    if (targetNid.isEmpty() || !findTreePath(currentLayout, targetNid, targetPath))
        targetNid = shell->property("activeNodeNid").toString();
    const QString initialTitle = caption.isEmpty() ? kindBase(kind, kind) : caption;
    QMetaObject::invokeMethod(
        shell, "ensureSheet", Qt::DirectConnection, Q_ARG(QVariant, QVariant(id)),
        Q_ARG(QVariant, QVariant(kind)), Q_ARG(QVariant, QVariant(initialTitle)),
        Q_ARG(QVariant, QVariant(kindGlyph(kind))), Q_ARG(QVariant, QVariant(cid)));
    QMetaObject::invokeMethod(
        shell, "addSheetDescriptor", Qt::DirectConnection, Q_ARG(QVariant, QVariant(cid)),
        Q_ARG(QVariant, QVariant(id)), Q_ARG(QVariant, QVariant(kind)),
        Q_ARG(QVariant, QVariant(initialTitle)), Q_ARG(QVariant, QVariant(mapOf(params))));
    const QVariantMap placed = appendSheetOrRoot(shell->property("layout"), targetNid, id, newNid);
    shell->setProperty("layout", placed.value(QStringLiteral("layout")));
    QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                              Q_ARG(QVariant, placed.value(QStringLiteral("nid"))),
                              Q_ARG(QVariant, placed.value(QStringLiteral("index"))));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
    return id;
}

void ShellDeriveLogic::splitWithNewSheet(const QString &nid, const QString &side,
                                         const QString &kind, const QJSValue &sheetHandles,
                                         const QJSValue &sheetContainer,
                                         const QJSValue &newNid) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QString cid = shell->property("activeContainerId").toString();
    QVariant idVar;
    if (!QMetaObject::invokeMethod(shell, "castSheetId", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariant, idVar), Q_ARG(QVariant, QVariant(kind)),
                                   Q_ARG(QVariant, QVariant(cid))))
        return;
    const QString id = idVar.toString();
    const int count = countSheetsInContainer(sheetHandles, sheetContainer, kind, cid);
    const QString base = kindBase(kind, kind);
    const QString glyph = kindGlyph(kind);
    const QString title =
        QCoreApplication::translate("ShellStore", "%1 %2").arg(base, QString::number(count + 1));
    QMetaObject::invokeMethod(shell, "ensureSheet", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(id)), Q_ARG(QVariant, QVariant(kind)),
                              Q_ARG(QVariant, QVariant(title)), Q_ARG(QVariant, QVariant(glyph)),
                              Q_ARG(QVariant, QVariant(cid)));
    QMetaObject::invokeMethod(shell, "addSheetDescriptor", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)), Q_ARG(QVariant, QVariant(id)),
                              Q_ARG(QVariant, QVariant(kind)), Q_ARG(QVariant, QVariant(title)),
                              Q_ARG(QVariant, QVariant(QVariantMap{})));
    const QVariantMap split = splitNodeIn(shell->property("layout"), nid, side, newNid);
    const QString target = split.value(QStringLiteral("created")).toString();
    QVariantMap nextLayout = mapOf(split.value(QStringLiteral("tree")));
    if (!target.isEmpty()) {
        nextLayout = appendSheet(nextLayout, target, id);
        shell->setProperty("layout", nextLayout);
        QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(target)), Q_ARG(QVariant, QVariant(0)));
    } else {
        shell->setProperty("layout", nextLayout);
    }
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
}

void ShellDeriveLogic::openContainerState(const QVariant &cid,
                                          const QJSValue &updateRowCallback) const {
    if (!cid.isValid() || cid.isNull()) return;
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QString cidText = normalized(cid).toString();
    const QString active = shell->property("activeContainerId").toString();
    if (cidText == active) return;
    const auto invokeOne = [shell](const char *method, const QVariant &arg) {
        QMetaObject::invokeMethod(shell, method, Qt::DirectConnection, Q_ARG(QVariant, arg));
    };
    if (!active.isEmpty()) {
        invokeOne("saveLayout", QVariant(active));
        invokeOne("persistContainer", QVariant(active));
        invokeOne("markParked", QVariant(active));
    }
    shell->setProperty("transitioning", true);
    QVariant loadedVar;
    const bool loadedOk = QMetaObject::invokeMethod(shell, "loadLayout", Qt::DirectConnection,
                                                    Q_RETURN_ARG(QVariant, loadedVar),
                                                    Q_ARG(QVariant, QVariant(cidText)));
    const bool loaded = loadedOk && loadedVar.toBool();
    shell->setProperty("activeContainerId", cidText);
    QVariant indexVar;
    const bool indexOk = QMetaObject::invokeMethod(shell, "containerIndexOf", Qt::DirectConnection,
                                                   Q_RETURN_ARG(QVariant, indexVar),
                                                   Q_ARG(QVariant, QVariant(cidText)));
    const bool hasContainer = indexOk && indexVar.toInt() >= 0;
    if (hasContainer) {
        if (updateRowCallback.isCallable())
            updateRowCallback.call(QJSValueList{QJSValue(indexVar.toInt())});
        if (QObject *workspaces = engineSingleton("Workspaces"))
            QMetaObject::invokeMethod(workspaces, "touchContainer", Qt::DirectConnection,
                                      Q_ARG(QString, cidText));
    }
    shell->setProperty("transitioning", false);
    if (!loaded) {
        QVariant containerVar;
        QMetaObject::invokeMethod(shell, "containerOf", Qt::DirectConnection,
                                  Q_RETURN_ARG(QVariant, containerVar),
                                  Q_ARG(QVariant, QVariant(cidText)));
        const QString cwd = mapOf(containerVar).value(QStringLiteral("cwd")).toString();
        const QVariantMap extra{{QStringLiteral("root"), cwd}};
        QMetaObject::invokeMethod(shell, "instantiate", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(QStringLiteral("quickidea"))),
                                  Q_ARG(QVariant, QVariant(QString())),
                                  Q_ARG(QVariant, QVariant(extra)));
    }
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
}

void ShellDeriveLogic::finalizeArchiveState(const QString &cid, const QJSValue &archivedModel,
                                            const QJSValue &containersModel) const {
    QObject *shell = engineSingleton("ShellStore");
    QJSEngine *eng = engine();
    if (!shell || !eng) return;
    QObject *workspaces = engineSingleton("Workspaces");
    QVariantMap rec;
    if (!workspaces ||
        !QMetaObject::invokeMethod(workspaces, "archiveContainer", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, rec), Q_ARG(QString, cid)) ||
        truthy(rec.value(QStringLiteral("error"))))
        return;
    QMetaObject::invokeMethod(shell, "persistContainer", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)));
    const QVariantMap plan = planProjectRemoval(
        shell->property("layouts"), shell->property("restoredGates"),
        shell->property("sheetContainer"), shell->property("parkedOrder"), QVariantList{cid});
    const QVariantList containerRows = modelRows(containersModel);
    int containerIndex = -1;
    QVariantMap containerRow;
    for (int i = 0; i < containerRows.size(); ++i) {
        const QVariantMap row = mapOf(containerRows.at(i));
        if (row.value(QStringLiteral("id")).toString() == cid) {
            containerIndex = i;
            containerRow = row;
            break;
        }
    }
    if (containerIndex >= 0) {
        bool archivedExists = false;
        for (const QVariant &archivedValue : modelRows(archivedModel)) {
            if (mapOf(archivedValue).value(QStringLiteral("id")).toString() == cid) {
                archivedExists = true;
                break;
            }
        }
        if (!archivedExists) {
            const QJSValue append = archivedModel.property(QStringLiteral("append"));
            if (append.isCallable()) {
                const QVariantMap row = archiveRow(
                    cid, containerRow, static_cast<qreal>(QDateTime::currentMSecsSinceEpoch()));
                append.callWithInstance(archivedModel,
                                        QJSValueList{eng->toScriptValue(QVariant(row))});
            }
        }
        const QJSValue remove = containersModel.property(QStringLiteral("remove"));
        if (remove.isCallable())
            remove.callWithInstance(containersModel, QJSValueList{QJSValue(containerIndex)});
    }
    const QVariantList remainingContainers = modelRows(containersModel);
    const QString nextCid =
        remainingContainers.isEmpty()
            ? QString()
            : mapOf(remainingContainers.at(0)).value(QStringLiteral("id")).toString();
    shell->setProperty("parkedOrder", plan.value(QStringLiteral("parkedOrder")));
    shell->setProperty("layouts", plan.value(QStringLiteral("layouts")));
    if (truthy(plan.value(QStringLiteral("gatesChanged"))))
        shell->setProperty("restoredGates", plan.value(QStringLiteral("gates")));
    if (shell->property("activeContainerId").toString() == cid) {
        shell->setProperty("activeContainerId", QString());
        shell->setProperty("layout", QVariant::fromValue(QJSValue(QJSValue::NullValue)));
        shell->setProperty("zoomedNid", QString());
        if (!nextCid.isEmpty())
            QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                                      Q_ARG(QVariant, QVariant(nextCid)));
        else if (workspaces)
            QMetaObject::invokeMethod(workspaces, "setActiveContainer", Qt::DirectConnection,
                                      Q_ARG(QString, QString()));
    }
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
}

void ShellDeriveLogic::finalizeProjectRemovalState(const QVariant &req,
                                                   const QJSValue &archivedModel,
                                                   const QJSValue &containersModel,
                                                   const QJSValue &projectsModel) const {
    QObject *shell = engineSingleton("ShellStore");
    QJSEngine *eng = engine();
    if (!shell || !eng) return;
    const QVariantMap request = mapOf(req);
    const QString pid = request.value(QStringLiteral("id")).toString();
    const QVariantList cids = listOf(request.value(QStringLiteral("containerIds")));
    for (const QVariant &cidValue : cids) {
        QMetaObject::invokeMethod(shell, "persistContainer", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(cidValue.toString())));
    }
    QObject *workspaces = engineSingleton("Workspaces");
    QVariantMap rec;
    const bool deleteOk = workspaces && QMetaObject::invokeMethod(
                                            workspaces, "deleteProject", Qt::DirectConnection,
                                            Q_RETURN_ARG(QVariantMap, rec), Q_ARG(QString, pid));
    if (!deleteOk || truthy(rec.value(QStringLiteral("error")))) {
        const QVariant error = rec.value(QStringLiteral("error"));
        const QString message = deleteOk && truthy(error)
                                    ? error.toString()
                                    : QCoreApplication::translate("ShellStore", "无法移除项目。");
        shell->setProperty("projectRemovalError", message);
        return;
    }
    const QVariantMap plan =
        planProjectRemoval(shell->property("layouts"), shell->property("restoredGates"),
                           shell->property("sheetContainer"), shell->property("parkedOrder"), cids);
    const QString active = shell->property("activeContainerId").toString();
    const bool wasActive = std::ranges::any_of(
        cids, [&active](const QVariant &cid) { return cid.toString() == active; });
    QSet<QString> removedCids;
    for (const QVariant &cid : cids) removedCids.insert(cid.toString());
    QSet<QString> archivedIds;
    for (const QVariant &row : modelRows(archivedModel))
        archivedIds.insert(mapOf(row).value(QStringLiteral("id")).toString());
    const QVariantList containerRows = modelRows(containersModel);
    const QJSValue archivedAppend = archivedModel.property(QStringLiteral("append"));
    for (const QVariant &rowValue : containerRows) {
        const QVariantMap row = mapOf(rowValue);
        const QString cid = row.value(QStringLiteral("id")).toString();
        if (!removedCids.contains(cid) || archivedIds.contains(cid)) continue;
        if (archivedAppend.isCallable()) {
            const QVariantMap archivedRow =
                archiveRow(cid, row, static_cast<qreal>(QDateTime::currentMSecsSinceEpoch()));
            archivedAppend.callWithInstance(
                archivedModel, QJSValueList{eng->toScriptValue(QVariant(archivedRow))});
        }
        archivedIds.insert(cid);
    }
    const QJSValue containerRemove = containersModel.property(QStringLiteral("remove"));
    if (containerRemove.isCallable()) {
        for (int i = static_cast<int>(containerRows.size()) - 1; i >= 0; --i) {
            const QVariantMap row = mapOf(containerRows.at(i));
            if (removedCids.contains(row.value(QStringLiteral("id")).toString())) {
                containerRemove.callWithInstance(containersModel, QJSValueList{QJSValue(i)});
            }
        }
    }
    const QVariantList projectRows = modelRows(projectsModel);
    int projectIndex = -1;
    for (int i = 0; i < projectRows.size(); ++i) {
        if (mapOf(projectRows.at(i)).value(QStringLiteral("id")).toString() == pid) {
            projectIndex = i;
            break;
        }
    }
    if (projectIndex >= 0) {
        const QJSValue setProperty = projectsModel.property(QStringLiteral("setProperty"));
        if (setProperty.isCallable()) {
            setProperty.callWithInstance(
                projectsModel, QJSValueList{QJSValue(projectIndex),
                                            QJSValue(QStringLiteral("deleted")), QJSValue(true)});
            setProperty.callWithInstance(
                projectsModel,
                QJSValueList{QJSValue(projectIndex), QJSValue(QStringLiteral("deletedAt")),
                             QJSValue(static_cast<double>(QDateTime::currentMSecsSinceEpoch()))});
            setProperty.callWithInstance(
                projectsModel, QJSValueList{QJSValue(projectIndex),
                                            QJSValue(QStringLiteral("count")), QJSValue(0)});
        }
    }
    const QVariantList remainingContainers = modelRows(containersModel);
    const QString nextCid =
        remainingContainers.isEmpty()
            ? QString()
            : mapOf(remainingContainers.at(0)).value(QStringLiteral("id")).toString();
    shell->setProperty("layouts", plan.value(QStringLiteral("layouts")));
    shell->setProperty("parkedOrder", plan.value(QStringLiteral("parkedOrder")));
    if (truthy(plan.value(QStringLiteral("gatesChanged"))))
        shell->setProperty("restoredGates", plan.value(QStringLiteral("gates")));
    if (wasActive) {
        shell->setProperty("activeContainerId", QString());
        shell->setProperty("layout", QVariant::fromValue(QJSValue(QJSValue::NullValue)));
        shell->setProperty("zoomedNid", QString());
        shell->setProperty("activeNodeNid", QString());
        if (!nextCid.isEmpty())
            QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                                      Q_ARG(QVariant, QVariant(nextCid)));
        else if (workspaces)
            QMetaObject::invokeMethod(workspaces, "setActiveContainer", Qt::DirectConnection,
                                      Q_ARG(QString, QString()));
    }
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
}

void ShellDeriveLogic::createContainerWithPageState(const QVariant &projectId, const QString &kind,
                                                    const QString &sheetIdOverride,
                                                    const QJSValue &projectsModel,
                                                    const QJSValue &newNid,
                                                    const QJSValue &appendRowCallback) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    QString pid = normalized(projectId).toString();
    if (pid == QLatin1String("__chats__")) pid.clear();
    QString cwd = QStringLiteral("~/.steer/__chat__");
    for (const QVariant &rowValue : modelRows(projectsModel)) {
        const QVariantMap row = mapOf(rowValue);
        if (row.value(QStringLiteral("id")).toString() == pid)
            cwd = row.value(QStringLiteral("path")).toString();
    }
    QObject *workspaces = engineSingleton("Workspaces");
    QVariantMap rec;
    if (!workspaces ||
        !QMetaObject::invokeMethod(workspaces, "createContainer", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, rec), Q_ARG(QString, pid),
                                   Q_ARG(QString, cwd)) ||
        truthy(rec.value(QStringLiteral("error"))))
        return;
    const QString cid = rec.value(QStringLiteral("id")).toString();
    QString sid = sheetIdOverride;
    if (sid.isEmpty()) {
        if (kind == QLatin1String("session")) {
            QVariant sidVar;
            if (QMetaObject::invokeMethod(
                    shell, "castSheetId", Qt::DirectConnection, Q_RETURN_ARG(QVariant, sidVar),
                    Q_ARG(QVariant, QVariant(kind)), Q_ARG(QVariant, QVariant(cid))))
                sid = sidVar.toString();
        } else {
            sid = kind + QLatin1Char(':') + cid + QStringLiteral("-1");
        }
    }
    const QString base = kindBase(kind, kind);
    const QString glyph = kindGlyph(kind);
    QMetaObject::invokeMethod(shell, "ensureSheet", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(sid)), Q_ARG(QVariant, QVariant(kind)),
                              Q_ARG(QVariant, QVariant(base)), Q_ARG(QVariant, QVariant(glyph)),
                              Q_ARG(QVariant, QVariant(cid)));
    const QVariant updatedAt =
        rec.contains(QStringLiteral("updatedAt")) && truthy(rec.value(QStringLiteral("updatedAt")))
            ? QVariant(normalized(rec.value(QStringLiteral("updatedAt"))))
            : QVariant(QDateTime::currentMSecsSinceEpoch());
    const QVariantMap row{{QStringLiteral("id"), cid},
                          {QStringLiteral("projectId"), pid},
                          {QStringLiteral("name"), QString()},
                          {QStringLiteral("title"), QString()},
                          {QStringLiteral("cwd"), cwd},
                          {QStringLiteral("branch"), QString()},
                          {QStringLiteral("updatedAt"), updatedAt},
                          {QStringLiteral("sheetCount"), 1},
                          {QStringLiteral("panelsJson"), QStringLiteral("[]")},
                          {QStringLiteral("layoutActive"), 0},
                          {QStringLiteral("runningCount"), 0},
                          {QStringLiteral("waitingCount"), 0},
                          {QStringLiteral("unreadCount"), 0},
                          {QStringLiteral("errorCount"), 0},
                          {QStringLiteral("lastActiveAt"), 0}};
    if (appendRowCallback.isCallable()) {
        QJSEngine *eng = engine();
        const QJSValue rowJs =
            eng ? eng->toScriptValue(QVariant(row)) : QJSValue(QJSValue::NullValue);
        appendRowCallback.call(QJSValueList{rowJs});
    }
    shell->setProperty("layouts",
                       newContainerLayout(shell->property("layouts"), cid, kind, sid, cwd, newNid));
    QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)));
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
}

void ShellDeriveLogic::persistContainerState(const QVariant &cid, const QJSValue &sheetHandles,
                                             const QJSValue &sheetContainer) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    if (shell->property("transitioning").toBool()) return;
    const QString cidText = normalized(cid).toString();
    if (cidText.isEmpty()) return;
    const QVariantMap input = persistContainerInput(
        cidText, shell->property("activeContainerId").toString(), shell->property("layout"),
        shell->property("layouts"), shell->property("zoomedNid").toString());
    if (!truthy(input.value(QStringLiteral("persist")))) return;
    LayoutLogic *layoutLogic = qobject_cast<LayoutLogic *>(engineSingleton("LayoutLogic"));
    if (!layoutLogic) return;
    const QVariant layouts = shell->property("layouts");
    const QVariant containerMap = QVariant::fromValue(sheetContainer);
    const auto descriptorForCpp = [this, &layouts,
                                   &containerMap](const QString &id) -> QVariantMap {
        const QVariantMap res = descriptorFor(layouts, containerMap, id);
        if (!truthy(res.value(QStringLiteral("found")))) return {};
        return mapOf(res.value(QStringLiteral("descriptor")));
    };
    const auto synthesizeForCpp = [this](const QString &id) -> QVariantMap {
        return synthesizeDescriptor(id, QString());
    };
    const auto sheetTitleForCpp = [&sheetHandles](const QString &id) -> QVariant {
        if (!sheetHandles.isObject()) return {};
        const QJSValue handle = sheetHandles.property(id);
        if (handle.isUndefined() || handle.isNull() || (!handle.isObject() && !handle.toBool()))
            return {};
        const QJSValue title = handle.property(QStringLiteral("title"));
        if (title.isUndefined() || title.isNull()) return {};
        return QVariant(title.toString());
    };
    const QVariantMap built = layoutLogic->buildPersistPayloadWith(
        input.value(QStringLiteral("rootTree")), shell->property("activeMap"),
        input.value(QStringLiteral("zoom")).toString(), descriptorForCpp, synthesizeForCpp,
        sheetTitleForCpp);
    const QVariant root = truthy(built.value(QStringLiteral("rootValid")))
                              ? built.value(QStringLiteral("root"))
                              : QVariant();
    const QVariantMap payload{{QStringLiteral("v"), 1},
                              {QStringLiteral("root"), root},
                              {QStringLiteral("active"), built.value(QStringLiteral("active"))},
                              {QStringLiteral("zoom"), built.value(QStringLiteral("zoom"))},
                              {QStringLiteral("sheets"), built.value(QStringLiteral("sheets"))}};
    if (QObject *workspaces = engineSingleton("Workspaces"))
        QMetaObject::invokeMethod(workspaces, "saveContainerLayout", Qt::DirectConnection,
                                  Q_ARG(QString, cidText), Q_ARG(QVariantMap, payload));
}

QString ShellDeriveLogic::focusSheetState(const QString &sheetId, const QJSValue &sheetHandles,
                                          const QJSValue &sheetContainer) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell || !sheetHandles.isObject()) return {};
    const QJSValue handle = sheetHandles.property(sheetId);
    if (handle.isUndefined() || handle.isNull() || (!handle.isObject() && !handle.toBool()))
        return {};
    QString ownCid;
    if (sheetContainer.isObject()) {
        const QJSValue value = sheetContainer.property(sheetId);
        if (!value.isUndefined() && !value.isNull() && value.toBool()) ownCid = value.toString();
    }
    if (!ownCid.isEmpty() && ownCid != shell->property("activeContainerId").toString())
        QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(ownCid)));
    const QVariantMap tab = locateSheetTab(shell->property("layout"), sheetId);
    if (!truthy(tab.value(QStringLiteral("found")))) return {};
    const QString tabNid = tab.value(QStringLiteral("nid")).toString();
    const QString zoomed = shell->property("zoomedNid").toString();
    if (!zoomed.isEmpty() && zoomed != tabNid) shell->setProperty("zoomedNid", QString());
    QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(tabNid)),
                              Q_ARG(QVariant, tab.value(QStringLiteral("index"))));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
    return sheetId;
}

QString ShellDeriveLogic::findOpenSheetState(const QVariant &layouts,
                                             const QVariant &sheetContainer,
                                             const QJSValue &openSheetsModel, const QString &kind,
                                             const QString &root) const {
    if (!openSheetsModel.isObject() || kind.isEmpty() || root.isEmpty()) return {};
    const QJSValue countValue = openSheetsModel.property(QStringLiteral("count"));
    const QJSValue get = openSheetsModel.property(QStringLiteral("get"));
    if (!countValue.isNumber() || !get.isCallable()) return {};
    const int count = countValue.toInt();
    if (count <= 0) return {};
    const auto canonicalRoot = [](const QString &path) {
        const QFileInfo info(path);
        const QString canonical = info.canonicalFilePath();
        return canonical.isEmpty() ? QDir::cleanPath(info.absoluteFilePath()) : canonical;
    };
    const QString targetRoot = canonicalRoot(root);
    if (targetRoot.isEmpty()) return {};
    for (int i = 0; i < count; ++i) {
        const QJSValue row = get.callWithInstance(openSheetsModel, QJSValueList{QJSValue(i)});
        const QString id = row.property(QStringLiteral("sheetId")).toString();
        if (id.isEmpty()) continue;
        const QVariantMap found = descriptorFor(layouts, sheetContainer, id);
        if (!found.value(QStringLiteral("found")).toBool()) continue;
        const QVariantMap descriptor = mapOf(found.value(QStringLiteral("descriptor")));
        if (descriptor.value(QStringLiteral("kind")).toString() != kind) continue;
        const QVariantMap params = mapOf(descriptor.value(QStringLiteral("params")));
        const QString candidate = params.value(QStringLiteral("root")).toString();
        if (candidate.isEmpty()) continue;
        if (canonicalRoot(candidate) == targetRoot) return id;
    }
    return {};
}

int ShellDeriveLogic::hostToastIndexIn(const QJSValue &hostToasts, const QString &key) const {
    if (!hostToasts.isObject()) return -1;
    const QJSValue countValue = hostToasts.property(QStringLiteral("count"));
    if (!countValue.isNumber()) return -1;
    const int count = countValue.toInt();
    const QJSValue get = hostToasts.property(QStringLiteral("get"));
    if (!get.isCallable()) return -1;
    for (int i = 0; i < count; ++i) {
        const QJSValue row = get.callWithInstance(hostToasts, QJSValueList{QJSValue(i)});
        if (row.property(QStringLiteral("key")).toString() == key) return i;
    }
    return -1;
}

bool ShellDeriveLogic::hasHostToastRow(const QJSValue &hostToasts, const QString &key) const {
    return hostToastIndexIn(hostToasts, key) >= 0;
}

QVariantMap ShellDeriveLogic::showHostToastState(const QJSValue &hostToasts,
                                                 const QVariant &options, int currentSeq,
                                                 const QVariant &actions,
                                                 const QJSValue &action) const {
    const QVariantMap row = normalizeHostToast(options, currentSeq);
    const int seq = row.value(QStringLiteral("seq")).toInt();
    const QString key = row.value(QStringLiteral("key")).toString();
    QJSEngine *eng = engine();
    if (hostToasts.isObject() && eng) {
        const int at = hostToastIndexIn(hostToasts, key);
        const QJSValue rowJs = eng->toScriptValue(QVariant(row));
        if (at >= 0) {
            const QJSValue setProperty = hostToasts.property(QStringLiteral("setProperty"));
            if (setProperty.isCallable()) {
                const QStringList roles = {
                    QStringLiteral("key"),         QStringLiteral("message"),
                    QStringLiteral("actionLabel"), QStringLiteral("severity"),
                    QStringLiteral("sticky"),      QStringLiteral("dismissible"),
                    QStringLiteral("durationMs"),  QStringLiteral("seq")};
                for (const QString &role : roles) {
                    setProperty.callWithInstance(
                        hostToasts,
                        QJSValueList{QJSValue(at), QJSValue(role), rowJs.property(role)});
                }
            }
        } else {
            const QJSValue append = hostToasts.property(QStringLiteral("append"));
            if (append.isCallable()) append.callWithInstance(hostToasts, QJSValueList{rowJs});
        }
    }
    QVariantMap nextActions = mapOf(actions);
    bool actionsChanged = false;
    if (action.isCallable()) {
        const QVariantMap updated = setHostToastAction(actions, key, action);
        actionsChanged = truthy(updated.value(QStringLiteral("changed")));
        nextActions = mapOf(updated.value(QStringLiteral("actions")));
    } else {
        const QVariantMap updated = removeHostToastAction(actions, key);
        actionsChanged = truthy(updated.value(QStringLiteral("changed")));
        nextActions = mapOf(updated.value(QStringLiteral("actions")));
    }
    return QVariantMap{{QStringLiteral("seq"), seq},
                       {QStringLiteral("key"), key},
                       {QStringLiteral("actionsChanged"), actionsChanged},
                       {QStringLiteral("actions"), nextActions}};
}

QVariantMap ShellDeriveLogic::dismissHostToastState(const QJSValue &hostToasts, const QString &key,
                                                    const QVariant &actions) const {
    const int at = hostToastIndexIn(hostToasts, key);
    if (at < 0)
        return QVariantMap{{QStringLiteral("actionsChanged"), false},
                           {QStringLiteral("actions"), mapOf(actions)}};
    if (hostToasts.isObject()) {
        const QJSValue remove = hostToasts.property(QStringLiteral("remove"));
        if (remove.isCallable()) remove.callWithInstance(hostToasts, QJSValueList{QJSValue(at)});
    }
    const QVariantMap updated = removeHostToastAction(actions, key);
    return QVariantMap{
        {QStringLiteral("actionsChanged"), truthy(updated.value(QStringLiteral("changed")))},
        {QStringLiteral("actions"), updated.value(QStringLiteral("actions"))}};
}

void ShellDeriveLogic::syncOpenSheetsState(const QJSValue &openSheetsModel,
                                           const QJSValue &sheetHandles,
                                           const QJSValue &sheetLifecycles) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell || shell->property("transitioning").toBool()) return;
    QJSEngine *eng = engine();
    const QJSValue countValue = openSheetsModel.property(QStringLiteral("count"));
    const QJSValue get = openSheetsModel.property(QStringLiteral("get"));
    if (!openSheetsModel.isObject() || !eng || !get.isCallable() || !countValue.isNumber()) return;
    const int before = countValue.toInt();
    QVariantList openIds;
    for (int i = 0; i < before; ++i) {
        const QJSValue row = get.callWithInstance(openSheetsModel, QJSValueList{QJSValue(i)});
        openIds.append(row.property(QStringLiteral("sheetId")).toString());
    }
    const QVariantMap plan =
        planOpenSheets(shell->property("activeContainerId").toString(), shell->property("layout"),
                       shell->property("parkedOrder"), shell->property("layouts"), openIds);
    const QVariantList removeIds = listOf(plan.value(QStringLiteral("remove")));
    const QVariantList appendIds = listOf(plan.value(QStringLiteral("append")));
    const auto shouldRemove = [&removeIds](const QString &sid) {
        return std::ranges::any_of(removeIds,
                                   [&sid](const QVariant &id) { return id.toString() == sid; });
    };
    QJSValue removeFn = openSheetsModel.property(QStringLiteral("remove"));
    QObject *attention = engineSingleton("AttentionRegistry");
    QObject *notifier = engineSingleton("HostNotifier");
    QSet<QString> removedHandles;
    QSet<QString> removedLifecycles;
    QVariantMap gates = mapOf(shell->property("restoredGates"));
    QVariantMap notices = mapOf(shell->property("pendingNotices"));
    bool gatesChanged = false;
    bool noticesChanged = false;
    for (int i = before - 1; i >= 0; --i) {
        const QJSValue row = get.callWithInstance(openSheetsModel, QJSValueList{QJSValue(i)});
        const QString sid = row.property(QStringLiteral("sheetId")).toString();
        if (!shouldRemove(sid)) continue;
        if (removeFn.isCallable())
            removeFn.callWithInstance(openSheetsModel, QJSValueList{QJSValue(i)});
        const QJSValue handle = sheetHandles.property(sid);
        if (!handle.isUndefined() && !handle.isNull() && (handle.isObject() || handle.toBool())) {
            const QJSValue destroy = handle.property(QStringLiteral("destroy"));
            if (destroy.isCallable()) destroy.callWithInstance(handle, QJSValueList{});
            removedHandles.insert(sid);
        }
        const QJSValue lifecycle = sheetLifecycles.property(sid);
        if (!lifecycle.isUndefined() && !lifecycle.isNull() &&
            (lifecycle.isObject() || lifecycle.toBool())) {
            const QJSValue destroy = lifecycle.property(QStringLiteral("destroy"));
            if (destroy.isCallable()) destroy.callWithInstance(lifecycle, QJSValueList{});
            removedLifecycles.insert(sid);
        }
        if (gates.contains(sid)) {
            gates.remove(sid);
            gatesChanged = true;
        }
        if (notices.contains(sid)) {
            notices.remove(sid);
            noticesChanged = true;
        }
        if (attention)
            QMetaObject::invokeMethod(attention, "dropSheet", Qt::DirectConnection,
                                      Q_ARG(QString, sid));
        QMetaObject::invokeMethod(shell, "dismissWaitingAttention", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(sid)));
        if (notifier)
            QMetaObject::invokeMethod(notifier, "dropSheet", Qt::DirectConnection,
                                      Q_ARG(QString, sid));
    }
    const auto copyWithout = [eng](const QJSValue &source, const QSet<QString> &removed) {
        QJSValue next = eng->newObject();
        QJSValueIterator it(source);
        while (it.hasNext()) {
            it.next();
            if (!removed.contains(it.name())) next.setProperty(it.name(), it.value());
        }
        return next;
    };
    if (!removedHandles.isEmpty())
        shell->setProperty("sheetHandles",
                           QVariant::fromValue(copyWithout(sheetHandles, removedHandles)));
    if (!removedLifecycles.isEmpty())
        shell->setProperty("sheetLifecycles",
                           QVariant::fromValue(copyWithout(sheetLifecycles, removedLifecycles)));
    if (gatesChanged) shell->setProperty("restoredGates", gates);
    if (noticesChanged) shell->setProperty("pendingNotices", notices);
    const QJSValue append = openSheetsModel.property(QStringLiteral("append"));
    if (append.isCallable()) {
        for (const QVariant &idValue : appendIds) {
            QJSValue row = eng->newObject();
            row.setProperty(QStringLiteral("sheetId"), QJSValue(idValue.toString()));
            append.callWithInstance(openSheetsModel, QJSValueList{row});
        }
    }
}

void ShellDeriveLogic::onAttentionRaisedState(const QVariant &entry) const {
    const QVariantMap map = mapOf(entry);
    const QVariant rawSid = map.value(QStringLiteral("sheetId"));
    const QString sid = truthy(rawSid) ? rawSid.toString() : QString();
    if (sid.isEmpty()) return;
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    QObject *system = engineSingleton("SystemNotifier");
    const bool windowActive = shell->property("windowActive").toBool();
    const bool systemSupported = system && system->property("supported").toBool();
    if (!windowActive && systemSupported) return;
    bool visible = false;
    if (windowActive) {
        visible = sheetShownInActiveCanvas(sid, shell->property("sheetContainer"),
                                           shell->property("activeContainerId").toString(),
                                           shell->property("zoomedNid").toString(),
                                           shell->property("layout"), shell->property("activeMap"));
    }
    if (!visible) {
        QMetaObject::invokeMethod(shell, "showWaitingAttention", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(sid)));
        if (QObject *notifier = engineSingleton("HostNotifier"))
            QMetaObject::invokeMethod(notifier, "markToastShown", Qt::DirectConnection,
                                      Q_ARG(QString, sid));
    }
}

void ShellDeriveLogic::onAttentionClearedState(const QVariant &entry) const {
    const QVariantMap map = mapOf(entry);
    const QVariant rawSid = map.value(QStringLiteral("sheetId"));
    const QString sid = truthy(rawSid) ? rawSid.toString() : QString();
    if (sid.isEmpty()) return;
    if (QObject *shell = engineSingleton("ShellStore"))
        QMetaObject::invokeMethod(shell, "dismissWaitingAttention", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(sid)));
}

void ShellDeriveLogic::flushNoticesState(const QString &sheetId,
                                         const QJSValue &sheetHandles) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QVariantMap taken = takeNotices(shell->property("pendingNotices"), sheetId);
    if (!truthy(taken.value(QStringLiteral("has")))) return;
    const QJSValue handle = sheetHandles.isObject() ? sheetHandles.property(sheetId) : QJSValue();
    if (handle.isUndefined() || handle.isNull() || (!handle.isObject() && !handle.toBool())) return;
    if (!handle.property(QStringLiteral("pageAttached")).toBool()) return;
    shell->setProperty("pendingNotices", taken.value(QStringLiteral("next")));
    QObject *handleObject = handle.toQObject();
    for (const QVariant &queuedValue : listOf(taken.value(QStringLiteral("queued")))) {
        const QVariantMap notice = mapOf(queuedValue);
        const QString name = notice.value(QStringLiteral("name")).toString();
        const QVariant data = notice.value(QStringLiteral("data"));
        if (handleObject) {
            QMetaObject::invokeMethod(handleObject, "noticeRequested", Qt::DirectConnection,
                                      Q_ARG(QString, name), Q_ARG(QVariant, data));
        } else if (QJSEngine *eng = engine()) {
            const QJSValue noticeRequested = handle.property(QStringLiteral("noticeRequested"));
            if (noticeRequested.isCallable())
                noticeRequested.callWithInstance(
                    handle, QJSValueList{QJSValue(name), eng->toScriptValue(data)});
        }
    }
}

void ShellDeriveLogic::unarchiveContainerState(const QString &cid, const QJSValue &archivedModel,
                                               const QJSValue &containersModel) const {
    QObject *shell = engineSingleton("ShellStore");
    QJSEngine *eng = engine();
    if (!shell || !eng || !archivedModel.isObject() || !containersModel.isObject()) return;
    const QJSValue archivedGet = archivedModel.property(QStringLiteral("get"));
    const QJSValue archivedCount = archivedModel.property(QStringLiteral("count"));
    if (!archivedGet.isCallable() || !archivedCount.isNumber()) return;
    int archiveIndex = -1;
    QVariant archivedRow;
    for (int i = 0; i < archivedCount.toInt(); ++i) {
        const QJSValue row = archivedGet.callWithInstance(archivedModel, QJSValueList{QJSValue(i)});
        if (row.property(QStringLiteral("id")).toString() == cid) {
            archiveIndex = i;
            archivedRow = row.toVariant();
            break;
        }
    }
    QObject *workspaces = engineSingleton("Workspaces");
    QVariantMap rec;
    if (!workspaces ||
        !QMetaObject::invokeMethod(workspaces, "unarchiveContainer", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariantMap, rec), Q_ARG(QString, cid)) ||
        truthy(rec.value(QStringLiteral("error"))))
        return;
    if (archiveIndex >= 0) {
        const QJSValue remove = archivedModel.property(QStringLiteral("remove"));
        if (remove.isCallable())
            remove.callWithInstance(archivedModel, QJSValueList{QJSValue(archiveIndex)});
    }
    const QJSValue containersGet = containersModel.property(QStringLiteral("get"));
    const QJSValue containersCount = containersModel.property(QStringLiteral("count"));
    bool exists = false;
    if (containersGet.isCallable() && containersCount.isNumber()) {
        for (int i = 0; i < containersCount.toInt(); ++i) {
            const QJSValue row =
                containersGet.callWithInstance(containersModel, QJSValueList{QJSValue(i)});
            if (row.property(QStringLiteral("id")).toString() == cid) {
                exists = true;
                break;
            }
        }
    }
    if (!exists) {
        const QJSValue append = containersModel.property(QStringLiteral("append"));
        if (append.isCallable()) {
            const QVariantMap row = unarchivedContainerRow(
                cid, archivedRow, static_cast<qreal>(QDateTime::currentMSecsSinceEpoch()));
            append.callWithInstance(containersModel,
                                    QJSValueList{eng->toScriptValue(QVariant(row))});
        }
    }
    QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
}

QVariantList ShellDeriveLogic::modelRows(const QJSValue &model) const {
    QVariantList rows;
    if (!model.isObject()) return rows;
    const QJSValue countValue = model.property(QStringLiteral("count"));
    const QJSValue get = model.property(QStringLiteral("get"));
    if (!countValue.isNumber() || !get.isCallable()) return rows;
    static const QStringList fields = {
        QStringLiteral("id"),           QStringLiteral("name"),
        QStringLiteral("projectId"),    QStringLiteral("path"),
        QStringLiteral("title"),        QStringLiteral("cwd"),
        QStringLiteral("updatedAt"),    QStringLiteral("sheetCount"),
        QStringLiteral("panelsJson"),   QStringLiteral("layoutActive"),
        QStringLiteral("runningCount"), QStringLiteral("waitingCount"),
        QStringLiteral("unreadCount"),  QStringLiteral("errorCount"),
        QStringLiteral("lastActiveAt"), QStringLiteral("deleted"),
        QStringLiteral("branch")};
    for (int i = 0; i < countValue.toInt(); ++i) {
        const QJSValue row = get.callWithInstance(model, QJSValueList{QJSValue(i)});
        QVariantMap map;
        for (const QString &field : fields) {
            const QJSValue value = row.property(field);
            if (!value.isUndefined()) map.insert(field, value.toVariant());
        }
        rows.append(map);
    }
    return rows;
}

void ShellDeriveLogic::updateCountsState(const QJSValue &containersModel,
                                         const QJSValue &projectsModel,
                                         const QJSValue &sheetHandles) const {
    QObject *shell = engineSingleton("ShellStore");
    QJSEngine *eng = engine();
    if (!shell || !eng) return;
    const QVariantList containers = modelRows(containersModel);
    const QVariantList projects = modelRows(projectsModel);
    const auto titleFor = [&sheetHandles](const QString &id) -> QString {
        if (!sheetHandles.isObject()) return {};
        const QJSValue handle = sheetHandles.property(id);
        if (handle.isUndefined() || handle.isNull() || (!handle.isObject() && !handle.toBool()))
            return {};
        return handle.property(QStringLiteral("title")).toString();
    };
    const QVariantMap result =
        computeCountsWith(containers, projects, shell->property("activeContainerId").toString(),
                          shell->property("layout"), shell->property("layouts"), titleFor);
    const QJSValue containerSet = containersModel.property(QStringLiteral("setProperty"));
    if (containerSet.isCallable()) {
        for (const QVariant &entry : listOf(result.value(QStringLiteral("containers")))) {
            const QVariantMap row = mapOf(entry);
            const QJSValue index(row.value(QStringLiteral("index")).toInt());
            containerSet.callWithInstance(
                containersModel,
                QJSValueList{index, QJSValue(QStringLiteral("sheetCount")),
                             QJSValue(row.value(QStringLiteral("sheetCount")).toInt())});
            containerSet.callWithInstance(
                containersModel,
                QJSValueList{index, QJSValue(QStringLiteral("title")),
                             QJSValue(row.value(QStringLiteral("title")).toString())});
        }
    }
    const QJSValue projectSet = projectsModel.property(QStringLiteral("setProperty"));
    if (projectSet.isCallable()) {
        for (const QVariant &entry : listOf(result.value(QStringLiteral("projects")))) {
            const QVariantMap row = mapOf(entry);
            projectSet.callWithInstance(
                projectsModel, QJSValueList{QJSValue(row.value(QStringLiteral("index")).toInt()),
                                            QJSValue(QStringLiteral("count")),
                                            QJSValue(row.value(QStringLiteral("count")).toInt())});
        }
    }
    shell->setProperty("dataVersion", shell->property("dataVersion").toInt() + 1);
    QMetaObject::invokeMethod(shell, "syncOpenSheets", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "schedulePersist", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "updateStatusCounts", Qt::DirectConnection);
}

void ShellDeriveLogic::updateStatusCountsState(const QJSValue &containersModel,
                                               const QJSValue &sheetHandles) const {
    QObject *shell = engineSingleton("ShellStore");
    QJSEngine *eng = engine();
    if (!shell || !eng) return;
    const QVariantList containers = modelRows(containersModel);
    const auto statusFor = [&sheetHandles](const QString &id) -> QVariantMap {
        QVariantMap status;
        if (!sheetHandles.isObject()) return status;
        const QJSValue handle = sheetHandles.property(id);
        if (handle.isUndefined() || handle.isNull() || (!handle.isObject() && !handle.toBool()))
            return status;
        for (const QString &field :
             {QStringLiteral("failed"), QStringLiteral("waiting"), QStringLiteral("busy"),
              QStringLiteral("unread"), QStringLiteral("lastActiveAt")}) {
            status.insert(field, handle.property(field).toVariant());
        }
        return status;
    };
    const QVariantMap result = planStatusUpdateWith(
        containers, shell->property("activeContainerId").toString(), shell->property("layout"),
        shell->property("layouts"), statusFor,
        static_cast<qreal>(QDateTime::currentMSecsSinceEpoch()), shell->property("activityTouchAt"),
        shell->property("activityTouchStamp"));
    const QJSValue containerSet = containersModel.property(QStringLiteral("setProperty"));
    if (containerSet.isCallable()) {
        for (const QVariant &entry : listOf(result.value(QStringLiteral("updates")))) {
            const QVariantMap update = mapOf(entry);
            containerSet.callWithInstance(
                containersModel,
                QJSValueList{QJSValue(update.value(QStringLiteral("index")).toInt()),
                             QJSValue(update.value(QStringLiteral("field")).toString()),
                             eng->toScriptValue(update.value(QStringLiteral("value")))});
        }
    }
    const QVariantList touches = listOf(result.value(QStringLiteral("touches")));
    if (!touches.isEmpty()) {
        shell->setProperty("activityTouchAt", result.value(QStringLiteral("activityTouchAt")));
        shell->setProperty("activityTouchStamp",
                           result.value(QStringLiteral("activityTouchStamp")));
        if (QObject *workspaces = engineSingleton("Workspaces")) {
            for (const QVariant &cid : touches)
                QMetaObject::invokeMethod(workspaces, "touchActivity", Qt::DirectConnection,
                                          Q_ARG(QString, cid.toString()));
        }
    }
    if (truthy(result.value(QStringLiteral("countsDirty"))))
        shell->setProperty("statusVersion", shell->property("statusVersion").toInt() + 1);
    if (truthy(result.value(QStringLiteral("activityChanged")))) {
        const qreal now = static_cast<qreal>(QDateTime::currentMSecsSinceEpoch());
        if (now - shell->property("activityVersionAt").toDouble() >= 30000.0) {
            shell->setProperty("activityVersionAt", now);
            shell->setProperty("activityVersion", shell->property("activityVersion").toInt() + 1);
        }
    }
    QMetaObject::invokeMethod(shell, "reconcileHostToasts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "updateAttentionBadge", Qt::DirectConnection);
}

void ShellDeriveLogic::applyStoreState(const QVariant &state, const QJSValue &projectsModel,
                                       const QJSValue &containersModel,
                                       const QJSValue &archivedModel) const {
    QObject *shell = engineSingleton("ShellStore");
    QJSEngine *eng = engine();
    if (!shell || !eng) return;
    const auto modelIds = [this](const QJSValue &model) {
        QVariantList ids;
        for (const QVariant &row : modelRows(model))
            ids.append(mapOf(row).value(QStringLiteral("id")));
        return ids;
    };
    const QVariantMap plan = planStateRows(state, modelIds(projectsModel),
                                           modelIds(containersModel), modelIds(archivedModel));
    const auto appendRows = [eng](const QJSValue &model, const QVariant &rowsValue) {
        const QJSValue append = model.property(QStringLiteral("append"));
        if (!append.isCallable()) return;
        for (const QVariant &row : listOf(rowsValue)) {
            append.callWithInstance(model, QJSValueList{eng->toScriptValue(QVariant(mapOf(row)))});
        }
    };
    appendRows(projectsModel, plan.value(QStringLiteral("projects")));
    appendRows(containersModel, plan.value(QStringLiteral("containers")));
    appendRows(archivedModel, plan.value(QStringLiteral("archived")));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    if (shell->property("activeContainerId").toString().isEmpty()) {
        QString target = mapOf(state).value(QStringLiteral("activeContainerId")).toString();
        QVariant indexVar;
        const bool indexOk = QMetaObject::invokeMethod(
            shell, "containerIndexOf", Qt::DirectConnection, Q_RETURN_ARG(QVariant, indexVar),
            Q_ARG(QVariant, QVariant(target)));
        if (!indexOk || indexVar.toInt() < 0) {
            const QJSValue countValue = containersModel.property(QStringLiteral("count"));
            const QJSValue get = containersModel.property(QStringLiteral("get"));
            target.clear();
            if (countValue.isNumber() && countValue.toInt() > 0 && get.isCallable()) {
                const QJSValue row =
                    get.callWithInstance(containersModel, QJSValueList{QJSValue(0)});
                target = row.property(QStringLiteral("id")).toString();
            }
        }
        QMetaObject::invokeMethod(shell, "openContainer", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(target)));
    }
}

void ShellDeriveLogic::removeProjectState(const QString &pid, const QJSValue &containersModel,
                                          const QJSValue &projectsModel) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QVariant drainValue = shell->property("drain");
    if (drainValue.metaType().flags().testFlag(QMetaType::PointerToQObject)) {
        QObject *drain = drainValue.value<QObject *>();
        if (drain && drain->property("phase").toString() != QLatin1String("idle")) return;
    }
    QVariantMap project;
    for (const QVariant &rowValue : modelRows(projectsModel)) {
        const QVariantMap row = mapOf(rowValue);
        if (row.value(QStringLiteral("id")).toString() == pid) {
            project = row;
            break;
        }
    }
    if (project.isEmpty()) return;
    const QVariant deleted = project.value(QStringLiteral("deleted"));
    if (deleted.metaType().id() == QMetaType::Bool && deleted.toBool()) return;
    QVariantList cids;
    for (const QVariant &rowValue : modelRows(containersModel)) {
        const QVariantMap row = mapOf(rowValue);
        if (row.value(QStringLiteral("projectId")).toString() == pid)
            cids.append(row.value(QStringLiteral("id")).toString());
    }
    const QVariantList uniq = collectSheetsFor(shell->property("layouts"),
                                               shell->property("activeContainerId").toString(),
                                               shell->property("layout"), cids);
    shell->setProperty(
        "pendingProjectRemoval",
        QVariantMap{{QStringLiteral("id"), pid},
                    {QStringLiteral("name"), project.value(QStringLiteral("name")).toString()},
                    {QStringLiteral("path"), project.value(QStringLiteral("path")).toString()},
                    {QStringLiteral("containerIds"), cids},
                    {QStringLiteral("sheetIds"), uniq}});
}

void ShellDeriveLogic::spliceTabState(const QString &nid, int idx) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QVariantMap activeMap = mapOf(shell->property("activeMap"));
    const QVariantMap taken =
        takeTabIn(shell->property("layout"), nid, idx, activeMap.value(nid).toInt());
    if (!truthy(taken.value(QStringLiteral("found")))) return;
    if (truthy(taken.value(QStringLiteral("hasTree"))))
        shell->setProperty("layout", taken.value(QStringLiteral("tree")));
    else
        shell->setProperty("layout", QVariant::fromValue(QJSValue(QJSValue::NullValue)));
    if (truthy(taken.value(QStringLiteral("remains")))) {
        QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(nid)),
                                  Q_ARG(QVariant, taken.value(QStringLiteral("active"))));
    }
    const QString zoomed = shell->property("zoomedNid").toString();
    if (!zoomed.isEmpty()) {
        QVector<int> zoomPath;
        if (!findTreePath(mapOf(shell->property("layout")), zoomed, zoomPath))
            shell->setProperty("zoomedNid", QString());
    }
    QMetaObject::invokeMethod(shell, "syncActiveNodeNid", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
}

void ShellDeriveLogic::performDropState(const QString &fromNid, int fromIdx, const QVariant &spec,
                                        const QJSValue &newNid) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QVariantMap plan =
        performDropPlan(fromNid, fromIdx, spec, shell->property("layout"),
                        shell->property("activeMap"), shell->property("activeNodeNid").toString(),
                        shell->property("zoomedNid").toString(), newNid);
    if (truthy(plan.value(QStringLiteral("noop")))) return;
    if (truthy(plan.value(QStringLiteral("hasTree"))))
        shell->setProperty("layout", plan.value(QStringLiteral("layout")));
    else
        shell->setProperty("layout", QVariant::fromValue(QJSValue(QJSValue::NullValue)));
    shell->setProperty("activeMap", plan.value(QStringLiteral("activeMap")));
    shell->setProperty("activeNodeNid", plan.value(QStringLiteral("activeNodeNid")));
    shell->setProperty("zoomedNid", plan.value(QStringLiteral("zoomedNid")));
    if (!truthy(plan.value(QStringLiteral("completed")))) return;
    shell->setProperty("zoomedNid", QString());
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
}

void ShellDeriveLogic::adoptLayoutState(const QString &cid, const QVariant &payload) const {
    QObject *shell = engineSingleton("ShellStore");
    LayoutLogic *layoutLogic = qobject_cast<LayoutLogic *>(engineSingleton("LayoutLogic"));
    if (!shell || !layoutLogic) return;
    const auto makeNidCpp = [shell]() -> QString {
        QVariant result;
        if (QMetaObject::invokeMethod(shell, "newNid", Qt::DirectConnection,
                                      Q_RETURN_ARG(QVariant, result)))
            return result.toString();
        return {};
    };
    const auto normalizeCpp = [this](const QVariantMap &descriptor, const QString &id) {
        return normalizeDescriptor(QVariant(descriptor), id);
    };
    const auto synthesizeCpp = [this](const QString &id) {
        return synthesizeDescriptor(id, QString());
    };
    const QVariantMap result =
        layoutLogic->adoptLayoutWith(payload, makeNidCpp, normalizeCpp, synthesizeCpp);
    const QVariantMap applied =
        applyAdoptedLayout(cid, shell->property("layouts"), shell->property("activeMap"), result);
    if (truthy(applied.value(QStringLiteral("hasLayout"))))
        shell->setProperty("layout", applied.value(QStringLiteral("layout")));
    else
        shell->setProperty("layout", QVariant::fromValue(QJSValue(QJSValue::NullValue)));
    shell->setProperty("zoomedNid", applied.value(QStringLiteral("zoom")));
    shell->setProperty("activeMap", applied.value(QStringLiteral("activeMap")));
    shell->setProperty("layouts", applied.value(QStringLiteral("layouts")));
    shell->setProperty("activeNodeNid", QString());
    QMetaObject::invokeMethod(shell, "syncActiveNodeNid", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "registerSheets", Qt::DirectConnection,
                              Q_ARG(QVariant, QVariant(cid)));
}

QVariantMap ShellDeriveLogic::closeOtherTabsPlan(const QVariant &layout, const QString &nid,
                                                 int idx) const {
    const QVariantMap found = locateNode(layout, nid);
    if (!truthy(found.value(QStringLiteral("found"))))
        return QVariantMap{{QStringLiteral("found"), false}};
    const QVariantMap node = mapOf(found.value(QStringLiteral("node")));
    const QVariantList sheets = listOf(node.value(QStringLiteral("sheets")));
    if (idx < 0 || idx >= sheets.size()) return QVariantMap{{QStringLiteral("found"), false}};
    const QString keep = sheets.at(idx).toString();
    QVariantList removed;
    for (const QVariant &sheet : sheets) {
        if (sheet.toString() != keep) removed.append(sheet.toString());
    }
    return QVariantMap{{QStringLiteral("found"), true},
                       {QStringLiteral("keep"), keep},
                       {QStringLiteral("removed"), removed}};
}

void ShellDeriveLogic::closeOtherTabsCommit(const QString &keep) const {
    QObject *shell = engineSingleton("ShellStore");
    if (!shell) return;
    const QVariantMap found = locateSheetTab(shell->property("layout"), keep);
    if (!truthy(found.value(QStringLiteral("found")))) return;
    shell->setProperty("layout",
                       retainTabOnly(shell->property("layout"),
                                     found.value(QStringLiteral("nid")).toString(), keep));
    QMetaObject::invokeMethod(shell, "setActive", Qt::DirectConnection,
                              Q_ARG(QVariant, found.value(QStringLiteral("nid"))),
                              Q_ARG(QVariant, QVariant(0)));
    QMetaObject::invokeMethod(shell, "updateCounts", Qt::DirectConnection);
    QMetaObject::invokeMethod(shell, "flushPersist", Qt::DirectConnection);
}
