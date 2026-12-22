#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 块级 markdown 拆分（原 Steer/thinking/MarkdownSplit.js 迁入 C++，QML API 保持）。
//
// 交互块（代码/引用/分隔线/块级数学）独立成块，其余合并成 md 块交
// Text.MarkdownText（CommonMark + GFM 表格/任务列表原生）。流式语义：未闭合
// ``` fence 容忍到文本末尾；每块带 start（块首字符在全文的偏移），增量管线
// 只重解析尾块。splitIncremental 前缀关系不成立时退化为全量拆分。
//
// inlineSegments 把 md 块内 $…$ / $$…$$ 切成 [{kind,text,tex,display}]：
// \$ 转义、反引号 code span 内不识别数学、定界符内侧不得空白、未闭合流式容忍。
class MarkdownSplit : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MarkdownSplit(QObject *parent = nullptr);

    // 返回 [{type, text, lang, start}]，type ∈ md|code|math|quote|hr。
    Q_INVOKABLE QVariantList split(const QString &text) const;

    // 返回 {stable, tail, base, full}；tail 内每块 start 为全文偏移。
    Q_INVOKABLE QVariantMap splitIncremental(const QString &prevSynced, int prevTailStart,
                                             const QString &newText) const;

    // 返回 [{kind, text, tex, display}]，kind ∈ text|math。
    Q_INVOKABLE QVariantList inlineSegments(const QString &text) const;
    Q_INVOKABLE bool hasInlineMath(const QString &text) const;

    // Qt 6.12 的 Text/TextEdit.MarkdownText（QTextMarkdownImporter）遇到内联原始
    // HTML 标签（如 <path>、<T>、</div>）后会吞掉其后的普通文本，只残留列表标记
    // 与行内代码。渲染前把非代码区里会被识别为 HTML 标签的 `<` 转义为 `&lt;`：
    // 代码围栏/缩进代码/行内代码保持原样，自动链接、邮箱与链接目标不误伤，
    // 已有反斜杠转义与 &lt; 实体保持不变。返回的文本仅用于 MarkdownText 渲染，
    // 不改变行模型/复制/查找的原始文本。
    Q_INVOKABLE QString escapeHtmlTags(const QString &markdown) const;
};
