#include "QueueReorderLogic.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonValue>
#include <QSet>
#include <QStringList>
#include <algorithm>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace {

constexpr double kRowHeight = 32.0;

// 泳道秩（展示序 = 快照序 = drain 序）：steering → follow_up → write。
// move 协议的空 beforeId 是「追加队尾」，所以「本泳道尾」在协议上必须表达为
// 「首个更高秩泳道行之前」——有 write 行时锚到首条 write 行，没有才是空串。
int laneRank(const QString &lane) {
    if (lane == QLatin1String("steering")) return 0;
    if (lane == QLatin1String("write")) return 2;
    return 1;
}

QString laneOf(const QVariant &item) {
    const QString lane = item.toMap().value(QStringLiteral("lane")).toString();
    if (lane == QLatin1String("steering")) return QStringLiteral("steering");
    if (lane == QLatin1String("write")) return QStringLiteral("write");
    return QStringLiteral("follow_up");
}

QString idOf(const QVariant &item) { return item.toMap().value(QStringLiteral("id")).toString(); }

// 首个「秩 ≥ rank」的泳道行：从 scanFrom 起扫描，跳过 skipRow（拖拽行自身）；
// rank+1 调用即「严格更高秩」。没有返回 -1。
int nextSameOrLaterLane(const QVariantList &items, int rank, int scanFrom, int skipRow) {
    for (int i = scanFrom; i < items.size(); ++i) {
        if (i == skipRow) continue;
        if (laneRank(laneOf(items.at(i))) >= rank) return i;
    }
    return -1;
}

QStringList parseIds(const QString &json) {
    QStringList out;
    const QJsonDocument doc = QJsonDocument::fromJson(json.toUtf8());
    if (!doc.isArray()) return out;
    for (const auto &value : doc.array()) {
        const QString id = value.toString();
        if (!id.isEmpty()) out.append(id);
    }
    return out;
}

QString idsToJson(const QStringList &ids) {
    QJsonArray arr;
    for (const QString &id : ids) arr.append(id);
    return QString::fromUtf8(QJsonDocument(arr).toJson(QJsonDocument::Compact));
}

}  // namespace

QObject *QueueReorderLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<QueueReorderLogic>();
}

QueueReorderLogic::QueueReorderLogic(QObject *parent) : QObject(parent) {}

QVariantMap QueueReorderLogic::resolveDrop(const QVariantList &items, const QString &dragId,
                                           double pointerY, double rowStride) const {
    QVariantMap out{{QStringLiteral("changed"), false},
                    {QStringLiteral("beforeId"), QString()},
                    {QStringLiteral("indicatorIndex"), -1}};
    int dragIndex = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (idOf(items.at(i)) == dragId) {
            dragIndex = i;
            break;
        }
    }
    if (dragIndex < 0) return out;
    // write 行不可重排（协议无 write 编辑动词）：逻辑层设防，不靠 QML grip disabled
    if (laneRank(laneOf(items.at(dragIndex))) == 2) return out;

    const int lane = laneRank(laneOf(items.at(dragIndex)));
    QList<int> laneIndices;
    for (int i = 0; i < items.size(); ++i) {
        if (laneRank(laneOf(items.at(i))) == lane) laneIndices.append(i);
    }
    if (laneIndices.isEmpty()) return out;
    const int laneStart = laneIndices.first();
    const int laneEnd = laneIndices.last() + 1;
    const double stride = rowStride > 0.0 ? rowStride : 34.0;
    const double half = std::max(1.0, std::min(kRowHeight, stride) / 2.0);
    int rawSlot = static_cast<int>(std::floor((pointerY - half) / stride)) + 1;
    rawSlot = std::max(0, std::min(static_cast<int>(items.size()), rawSlot));
    const int clampedSlot = std::max(laneStart, std::min(laneEnd, rawSlot));

    // 槽位锚点：平面 index >= 目标槽的首条同泳道行；本泳道已到尾则锚到首个
    // 更高秩泳道行（协议上 beforeId 空是追加队尾，会落到 write 行之后）。
    const int anchor = nextSameOrLaterLane(items, lane, clampedSlot, dragIndex);
    // 当前原位之后的首条同泳道/更高秩泳道行：锚点与之一致即 no-op。
    const int nextAfter = nextSameOrLaterLane(items, lane, dragIndex + 1, -1);
    const QString beforeId = anchor >= 0 ? idOf(items.at(anchor)) : QString();
    out.insert(QStringLiteral("beforeId"), beforeId);
    out.insert(QStringLiteral("indicatorIndex"), anchor >= 0 ? anchor : laneEnd);
    out.insert(QStringLiteral("changed"),
               beforeId != (nextAfter >= 0 ? idOf(items.at(nextAfter)) : QString()));
    return out;
}

QVariantList QueueReorderLogic::applyReorder(const QVariantList &items, const QString &id,
                                             const QString &beforeId) const {
    int dragIndex = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (idOf(items.at(i)) == id) {
            dragIndex = i;
            break;
        }
    }
    if (dragIndex < 0 || beforeId == id) return items;
    const int lane = laneRank(laneOf(items.at(dragIndex)));
    if (lane == 2) return items;  // write 行不可重排
    if (!beforeId.isEmpty()) {
        // 锚点须是同泳道行，或更高秩泳道行（泳道尾的协议表达）；更低秩泳道拒绝。
        bool anchorOk = false;
        for (const QVariant &item : items) {
            if (idOf(item) != beforeId) continue;
            anchorOk = laneRank(laneOf(item)) >= lane;
            break;
        }
        if (!anchorOk) return items;
    }

    QVariantList remaining = items;
    const QVariant dragItem = remaining.takeAt(dragIndex);
    int insertAt = -1;
    if (beforeId.isEmpty()) {
        // 泳道尾：同泳道剩余条目之后；无同泳道条目则按 lane 分组落位。
        int lastLaneIndex = -1;
        for (int i = 0; i < remaining.size(); ++i) {
            if (laneRank(laneOf(remaining.at(i))) == lane) lastLaneIndex = i;
        }
        if (lastLaneIndex >= 0) {
            insertAt = lastLaneIndex + 1;
        } else if (lane == 0) {
            insertAt = 0;
        } else {
            insertAt = static_cast<int>(remaining.size());
        }
    } else {
        for (int i = 0; i < remaining.size(); ++i) {
            if (idOf(remaining.at(i)) == beforeId) {
                insertAt = i;
                break;
            }
        }
        if (insertAt < 0) return items;
    }
    remaining.insert(insertAt, dragItem);
    return remaining;
}

QVariantList QueueReorderLogic::snapshotOrder(const QVariantList &items) const {
    QVariantList sorted = items;
    std::stable_sort(sorted.begin(), sorted.end(), [](const QVariant &a, const QVariant &b) {
        return laneRank(laneOf(a)) < laneRank(laneOf(b));
    });
    return sorted;
}

QString QueueReorderLogic::stepBeforeId(const QVariantList &items, const QString &id,
                                        int delta) const {
    int dragIndex = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (idOf(items.at(i)) == id) {
            dragIndex = i;
            break;
        }
    }
    if (dragIndex < 0 || delta == 0) return id;
    const int lane = laneRank(laneOf(items.at(dragIndex)));
    if (lane == 2) return id;  // write 行不可重排：no-op
    QList<int> laneIndices;
    for (int i = 0; i < items.size(); ++i) {
        if (laneRank(laneOf(items.at(i))) == lane) laneIndices.append(i);
    }
    const int pos = static_cast<int>(laneIndices.indexOf(dragIndex));
    if (pos < 0) return id;
    const int nextPos = pos + delta;
    if (nextPos < 0 || nextPos >= static_cast<int>(laneIndices.size())) return id;
    if (delta < 0) {
        // 上移一格：插到前一条之前。
        return idOf(items.at(laneIndices.at(nextPos)));
    }
    // 下移一格：插到后一条的下一条之前；后一条已是泳道尾则锚到首个更高秩泳道行。
    const int afterPos = nextPos + 1;
    if (afterPos < static_cast<int>(laneIndices.size()))
        return idOf(items.at(laneIndices.at(afterPos)));
    const int later = nextSameOrLaterLane(items, lane + 1, 0, -1);
    return later >= 0 ? idOf(items.at(later)) : QString();
}

int QueueReorderLogic::laneBoundaryIndex(const QVariantList &items) const {
    return laneStartIndex(items, QStringLiteral("follow_up"));
}

int QueueReorderLogic::laneStartIndex(const QVariantList &items, const QString &lane) const {
    const int rank = laneRank(lane);
    int start = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (laneRank(laneOf(items.at(i))) < rank) continue;
        start = i;
        break;
    }
    // 泳道首行之前没有别的泳道、或其后混入更低秩泳道（非连续块）→ 不画分隔线
    if (start <= 0) return -1;
    for (int i = start; i < items.size(); ++i) {
        if (laneRank(laneOf(items.at(i))) < rank) return -1;
    }
    return start;
}

QString QueueReorderLogic::freshIdsJson(const QString &seenIdsJson,
                                        const QVariantList &items) const {
    const QStringList seen = parseIds(seenIdsJson);
    QSet<QString> known;
    for (const QString &id : seen) known.insert(id);
    QStringList fresh;
    for (const QVariant &item : items) {
        const QString id = idOf(item);
        if (!id.isEmpty() && !known.contains(id) && !fresh.contains(id)) fresh.append(id);
    }
    return idsToJson(fresh);
}

QString QueueReorderLogic::mergeSeenIdsJson(const QString &seenIdsJson,
                                            const QVariantList &items) const {
    Q_UNUSED(seenIdsJson)
    // 上一拍已消失的 id 自然过期（清空后同 id 重现仍算新行）；仅保留当前快照 id 集。
    QStringList current;
    QSet<QString> known;
    for (const QVariant &item : items) {
        const QString id = idOf(item);
        if (!id.isEmpty() && !known.contains(id)) {
            known.insert(id);
            current.append(id);
        }
    }
    return idsToJson(current);
}

bool QueueReorderLogic::isFlashing(const QString &flashIdsJson, const QString &id) const {
    return parseIds(flashIdsJson).contains(id);
}

QString QueueReorderLogic::quotesSummary(const QVariantList &quotes) const {
    QStringList parts;
    for (const QVariant &value : quotes) {
        const QVariantMap q = value.toMap();
        const QString text = q.value(QStringLiteral("text")).toString();
        const QString comment = q.value(QStringLiteral("comment")).toString();
        parts.append(comment.isEmpty() ? QStringLiteral("「%1」").arg(text)
                                       : QStringLiteral("「%1」%2").arg(text, comment));
    }
    return parts.join(QLatin1Char(' '));
}
