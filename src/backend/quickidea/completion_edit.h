// 补全接受时的文本编辑计算（QI-011）：把 LSP CompletionItem 的
// replaceRange / insertText / snippet / additionalTextEdits 统一换算成
// 原文档坐标的变更列表与最终光标位置；纯函数，便于单测。
#pragma once

#include <QJsonObject>
#include <QString>
#include <QVector>
#include <optional>

#include "text_positions.h"

namespace quickidea {

using CompletionChange = TextEditChange;

struct CompletionApplication {
    QVector<CompletionChange> changes;
    int cursor = 0;
};

struct RenderedSnippet {
    QString text;
    int cursorOffset = 0;
};

// LSP snippet → 纯文本 + 光标偏移（$0 优先，否则第一个占位符末尾，最后为文本尾）。
[[nodiscard]] RenderedSnippet renderSnippet(const QString &snippet);

// 计算接受 item 后的变更；replaceRange 缺省时替换光标处单词。空/越界时 nullopt。
[[nodiscard]] std::optional<CompletionApplication> buildCompletionApplication(
    const QString &text, int cursor, const QJsonObject &item);

}  // namespace quickidea
