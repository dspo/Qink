// 客户端词法高亮兜底（多语言语法高亮）：当 sidecar doc_highlights 没有该语言
// 的树查询（例如 Go/QML）时，按文件扩展名做轻量词法上色，输出 QM-003
// Foreground mark 交给 quickmirror 绘制。优先覆盖 C++/QML、Go、Rust、
// TS/JS、CSS、HTML、Python。
#pragma once

#include <quickmirror/view/decorations.h>

#include <QString>
#include <vector>

namespace quickidea {

[[nodiscard]] QString languageForPath(const QString &path);
[[nodiscard]] std::vector<quickmirror::view::MarkDecoration> buildLexicalHighlightMarks(
    const QString &text, const QString &language, bool dark);

// 注释 / 字符串 / 纯文本文件中 name 的整词出现（避免误改普通代码标识符）。
[[nodiscard]] std::vector<std::pair<int, int>> findTextOccurrencesInCommentsAndStrings(
    const QString &text, const QString &language, const QString &name);

}  // namespace quickidea
