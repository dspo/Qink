// 文本位置换算（LSP 0-based line / UTF-16 col ↔ QString UTF-16 偏移）。
// IDE 侧多个控制器（补全/悬浮/签名/导航）共用，避免各自复制行列算法。
#pragma once

#include <QString>
#include <QVector>
#include <algorithm>
#include <utility>

namespace quickidea {

struct TextPosition {
    int line = 0;
    int col = 0;
};

[[nodiscard]] inline TextPosition textPositionForOffset(const QString &text, int offset) {
    const int size = static_cast<int>(text.size());
    const int pos = std::clamp(offset, 0, size);
    TextPosition result;
    int lineStart = 0;
    for (int i = 0; i < pos; ++i) {
        if (text.at(i) == QLatin1Char('\n')) {
            ++result.line;
            lineStart = i + 1;
        }
    }
    result.col = pos - lineStart;
    return result;
}

[[nodiscard]] inline int offsetForTextPosition(const QString &text, int line, int col) {
    const int size = static_cast<int>(text.size());
    int currentLine = 0;
    int lineStart = 0;
    for (int i = 0; i <= size; ++i) {
        if (currentLine == line && (i == size || text.at(i) == QLatin1Char('\n'))) {
            return lineStart + std::clamp(col, 0, i - lineStart);
        }
        if (i < size && text.at(i) == QLatin1Char('\n')) {
            ++currentLine;
            lineStart = i + 1;
        }
    }
    return size;
}

[[nodiscard]] inline bool isWordChar(QChar ch) {
    return ch.isLetterOrNumber() || ch == QLatin1Char('_') || ch == QLatin1Char('$');
}

// 文本编辑（范围 + 替换文本）：补全 additionalEdits 与 LSP TextEdit 共用同一
// 归一化：按起点稳定排序、丢弃与之前范围重叠的后续项（LSP 保证不重叠，客户端
// 不做静默合并；重叠防御直接拒绝后续项）。
struct TextEditChange {
    int from = 0;
    int to = 0;
    QString insert;
};

[[nodiscard]] inline QVector<TextEditChange> normalizeTextEditChanges(
    QVector<TextEditChange> changes) {
    std::stable_sort(
        changes.begin(), changes.end(),
        [](const TextEditChange &a, const TextEditChange &b) { return a.from < b.from; });
    QVector<TextEditChange> filtered;
    filtered.reserve(changes.size());
    int lastTo = -1;
    for (TextEditChange &change : changes) {
        if (change.from < lastTo) {
            continue;
        }
        lastTo = std::max(lastTo, change.to);
        filtered.append(std::move(change));
    }
    return filtered;
}

// 光标前标识符前缀的起点；运算符（. > : /）之后为空。
[[nodiscard]] inline int wordStartOffset(const QString &text, int cursor) {
    const int pos = std::clamp(cursor, 0, static_cast<int>(text.size()));
    int start = pos;
    while (start > 0 && isWordChar(text.at(start - 1))) {
        --start;
    }
    return start;
}

[[nodiscard]] inline int wordEndOffset(const QString &text, int cursor) {
    const int size = static_cast<int>(text.size());
    int end = std::clamp(cursor, 0, size);
    while (end < size && isWordChar(text.at(end))) {
        ++end;
    }
    return end;
}

}  // namespace quickidea
