#pragma once

#include <QList>
#include <QPair>
#include <QString>
#include <optional>

// 模糊匹配内核（原 SuggestSources.cpp 匿名 fuzzy，抽为共享头）：顺序子序列命中，
// 每字 +8、相邻命中 +5、词首 +6、整串前缀 +42、长度惩罚 size/8。ranges 为命中区间
//（text 偏移、半开区间 [s, e)）。空 query 恒命中（零分、无区间）；失配返回 nullopt。
//
// SuggestSources（命令 / 参数 / 文件源）与 ModelPickerLogic::groups（picker 筛选）
// 同源，保证 suggest 弹层与 models picker 同一命中 / 排序口径。
namespace steer::suggest {

struct FuzzyMatch {
    int score = 0;
    QList<QPair<int, int>> ranges;
};

inline std::optional<FuzzyMatch> fuzzy(const QString &text, const QString &query) {
    if (query.isEmpty()) return FuzzyMatch{};
    const QString t = text.toLower();
    const QString q = query.toLower();
    qsizetype ti = 0;
    qsizetype prev = -2;
    int score = 0;
    QList<qsizetype> idx;
    for (const QChar qc : q) {
        qsizetype found = -1;
        if (ti < t.size() && qc == t.at(ti))
            found = ti;
        else
            found = t.indexOf(qc, ti);
        if (found < 0) return std::nullopt;
        idx.append(found);
        score += 8;
        if (found == prev + 1) score += 5;
        bool wordStart = found == 0;
        if (!wordStart) {
            const QChar before = t.at(found - 1);
            wordStart = !((before >= QLatin1Char('a') && before <= QLatin1Char('z')) ||
                          (before >= QLatin1Char('0') && before <= QLatin1Char('9')));
        }
        if (wordStart) score += 6;
        prev = found;
        ti = found + 1;
    }
    if (t.startsWith(q)) score += 42;
    score -= static_cast<int>(text.size() / 8);
    FuzzyMatch out;
    out.score = score;
    qsizetype s = idx.at(0);
    qsizetype e = idx.at(0) + 1;
    bool first = true;
    for (const qsizetype pos : idx) {
        if (first) {
            first = false;
            continue;
        }
        if (pos == e) {
            ++e;
            continue;
        }
        out.ranges.append({static_cast<int>(s), static_cast<int>(e)});
        s = pos;
        e = pos + 1;
    }
    out.ranges.append({static_cast<int>(s), static_cast<int>(e)});
    return out;
}

}  // namespace steer::suggest
