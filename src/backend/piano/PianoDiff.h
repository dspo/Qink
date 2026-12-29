#pragma once

#include <QList>
#include <QString>
#include <QVector>
#include <utility>

// Piano 三个列表模型共用的 id 身份差分（QML 适应 durable：不解释 op 位置，
// 只对「新旧行序列」按 id 做保守差分，QML ListView 委托保持稳定）。

namespace steer::piano {

// id 序列差分计划：LCS 匹配（首尾公共前后缀修剪，锚定不动的行）。
struct PianoDiffPlan {
    QVector<int> removedOld;               // 待删旧行（原序列坐标，升序）
    QVector<std::pair<int, int>> matched;  // (旧行, 新行) 保留配对（新行升序）
    QVector<int> insertedNew;              // 待插新行（新序列坐标，升序）

    // 无增删但有错位：纯重排候选（rowsMoved / layoutChanged 的判定留给模型）。
    [[nodiscard]] bool isPureReorder() const;
};

// 超大且完全不同的中段按「整段替换」退化（保守正确，不吃 O(n·m) 内存）。
[[nodiscard]] PianoDiffPlan pianoDiffById(const QList<QString> &oldIds,
                                          const QList<QString> &newIds);

// 把计划里的行号归并成连续段（升序入参）。
struct PianoRange {
    int first = 0;
    int last = 0;  // 闭区间
};
[[nodiscard]] QVector<PianoRange> pianoGroupRanges(const QVector<int> &indexes);

// double 条目 id → 精确十进制字符串（2^53 内无精度损失，不进科学计数法）。
[[nodiscard]] QString pianoIdToString(double id);

// 会话标题 → 文件名 slug（/export 缺省落点用）：字母 / 数字 / CJK 保留，其余归一为
//「-」，首尾去「-」，40 字截断后再去尾「-」；全空回落「无标题」。纯函数。
[[nodiscard]] QString pianoExportSlug(const QString &title);

}  // namespace steer::piano
