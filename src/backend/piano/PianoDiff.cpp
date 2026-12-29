#include "PianoDiff.h"

#include <QVariant>
#include <algorithm>
#include <utility>
#include <vector>

namespace steer::piano {
namespace {

// LCS 匹配预算：oldMid·newMid 超过此积则整段替换（保守正确）。
constexpr qsizetype kLcsCellBudget = 4000000;

}  // namespace

bool PianoDiffPlan::isPureReorder() const {
    return removedOld.isEmpty() && insertedNew.isEmpty() && !matched.isEmpty();
}

QVector<PianoRange> pianoGroupRanges(const QVector<int> &indexes) {
    QVector<PianoRange> out;
    int i = 0;
    const int n = static_cast<int>(indexes.size());
    while (i < n) {
        const int first = indexes.at(i);
        int last = first;
        while (i + 1 < n && indexes.at(i + 1) == last + 1) {
            ++i;
            last = indexes.at(i);
        }
        out.append(PianoRange{.first = first, .last = last});
        ++i;
    }
    return out;
}

QString pianoIdToString(double id) { return QString::number(id, 'f', 0); }

QString pianoExportSlug(const QString &title) {
    QString slug;
    bool pendingSep = true;
    for (const QChar c : title) {
        if (c.isLetterOrNumber()) {
            if (!slug.isEmpty() && pendingSep) slug += QLatin1Char('-');
            slug += c;
            pendingSep = false;
        } else {
            pendingSep = true;
        }
    }
    if (slug.size() > 40) {
        slug.truncate(40);
        while (slug.endsWith(QLatin1Char('-'))) slug.chop(1);
    }
    return slug.isEmpty() ? QStringLiteral("无标题") : slug;
}

PianoDiffPlan pianoDiffById(const QList<QString> &oldIds, const QList<QString> &newIds) {
    PianoDiffPlan plan;
    const int oldN = static_cast<int>(oldIds.size());
    const int newN = static_cast<int>(newIds.size());

    // 首尾公共前后缀（锚定不动的行，窗口推进/翻页时把 DP 压到很小）。
    int prefix = 0;
    while (prefix < oldN && prefix < newN && oldIds.at(prefix) == newIds.at(prefix)) ++prefix;
    int suffix = 0;
    while (suffix < oldN - prefix && suffix < newN - prefix &&
           oldIds.at(oldN - 1 - suffix) == newIds.at(newN - 1 - suffix))
        ++suffix;

    const int oldMid = oldN - prefix - suffix;
    const int newMid = newN - prefix - suffix;

    if (oldMid == 0 && newMid == 0) {
        for (int i = 0; i < prefix; ++i) plan.matched.append({i, i});
        for (int k = 0; k < suffix; ++k) plan.matched.append({prefix + k, prefix + k});
        return plan;
    }

    const auto replaceWholeMiddle = [&]() {
        for (int i = 0; i < prefix; ++i) plan.matched.append({i, i});
        for (int k = 0; k < suffix; ++k)
            plan.matched.append({prefix + oldMid + k, prefix + newMid + k});
        for (int i = 0; i < oldMid; ++i) plan.removedOld.append(prefix + i);
        for (int i = 0; i < newMid; ++i) plan.insertedNew.append(prefix + i);
    };

    if (oldMid == 0 || newMid == 0 ||
        static_cast<qsizetype>(oldMid) * static_cast<qsizetype>(newMid) > kLcsCellBudget) {
        replaceWholeMiddle();
        return plan;
    }

    // 经典 LCS DP（match 严格按 id 相等）；QVector 下标收 int，免 size_t 符号转换。
    const std::vector<std::pair<int, int>> lcs = [&] {
        QVector<QVector<int>> table(oldMid + 1, QVector<int>(newMid + 1, 0));
        for (int i = oldMid - 1; i >= 0; --i) {
            for (int j = newMid - 1; j >= 0; --j) {
                if (oldIds.at(prefix + i) == newIds.at(prefix + j))
                    table[i][j] = table[i + 1][j + 1] + 1;
                else
                    table[i][j] = std::max(table[i + 1][j], table[i][j + 1]);
            }
        }
        std::vector<std::pair<int, int>> out;
        int i = 0;
        int j = 0;
        while (i < oldMid && j < newMid) {
            if (oldIds.at(prefix + i) == newIds.at(prefix + j)) {
                out.emplace_back(prefix + i, prefix + j);
                ++i;
                ++j;
            } else if (table[i + 1][j] >= table[i][j + 1]) {
                ++i;
            } else {
                ++j;
            }
        }
        return out;
    }();

    int previousOld = prefix - 1;
    int previousNew = prefix - 1;
    for (const auto &pair : lcs) {
        for (int r = previousOld + 1; r < pair.first; ++r) plan.removedOld.append(r);
        for (int r = previousNew + 1; r < pair.second; ++r) plan.insertedNew.append(r);
        plan.matched.append(pair);
        previousOld = pair.first;
        previousNew = pair.second;
    }
    for (int r = previousOld + 1; r < prefix + oldMid; ++r) plan.removedOld.append(r);
    for (int r = previousNew + 1; r < prefix + newMid; ++r) plan.insertedNew.append(r);
    return plan;
}

}  // namespace steer::piano
