// 轻量文档上下文（性能 MR1）：各语言服务 controller 不再持有/比较整篇 QString，
// 只保存 docId/path/cursor/内容版本，并按需经轻量查询回调取行列、行文本、词前缀
// 与偏移换算。生产侧由 QuickIdeaController 绑定 EditorView 的 O(log N) rope
// 查询；测试侧可绑定字符串快照，不引入整篇拷贝。
#pragma once

#include <QString>
#include <functional>
#include <memory>

#include "text_positions.h"

namespace quickidea {

struct DocumentQueries {
    std::function<int()> length;
    std::function<TextPosition(int)> lineColAt;
    std::function<int(int, int)> offsetForPosition;
    std::function<QString(int)> lineTextAt;
    std::function<QString(int)> wordPrefixAt;
};

struct DocumentContext {
    int docId = -1;
    QString path;
    int cursor = 0;
    // 文档内容版本（每次内容编辑/重同步递增），用于替代整篇文本比较判断文档变化。
    quint64 version = 0;
    std::shared_ptr<const DocumentQueries> queries;

    [[nodiscard]] int documentLength() const {
        return queries != nullptr && queries->length ? queries->length() : 0;
    }

    [[nodiscard]] TextPosition positionAt(int offset) const {
        return queries != nullptr && queries->lineColAt ? queries->lineColAt(offset)
                                                        : TextPosition{};
    }

    [[nodiscard]] int offsetForPosition(int line, int col) const {
        return queries != nullptr && queries->offsetForPosition
                   ? queries->offsetForPosition(line, col)
                   : 0;
    }

    [[nodiscard]] QString lineTextAt(int offset) const {
        return queries != nullptr && queries->lineTextAt ? queries->lineTextAt(offset) : QString();
    }

    [[nodiscard]] QString wordPrefixAt(int offset) const {
        return queries != nullptr && queries->wordPrefixAt ? queries->wordPrefixAt(offset)
                                                           : QString();
    }
};

}  // namespace quickidea
