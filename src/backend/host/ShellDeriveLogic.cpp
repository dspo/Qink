#include "ShellDeriveLogic.h"

#include <qqml.h>

#include <QJSEngine>
#include <QQmlEngine>
#include <algorithm>
#include <cmath>
#include <limits>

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

QVariantMap ShellDeriveLogic::computeCounts(const QVariantList &containers,
                                            const QVariantList &projects,
                                            const QString &activeContainerId,
                                            const QVariant &activeLayout, const QVariant &layouts,
                                            const QJSValue &titleFor) const {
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
                    if (title.isEmpty() && titleFor.isCallable()) {
                        title = titleFor.call(oneArg(m_engine, id.toString())).toString();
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

QVariantMap ShellDeriveLogic::computeStatusCounts(const QVariantList &containers,
                                                  const QString &activeContainerId,
                                                  const QVariant &activeLayout,
                                                  const QVariant &layouts,
                                                  const QJSValue &statusFor) const {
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
                    if (!statusFor.isCallable()) continue;
                    const QVariantMap h =
                        statusFor.call(oneArg(m_engine, id.toString())).toVariant().toMap();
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
