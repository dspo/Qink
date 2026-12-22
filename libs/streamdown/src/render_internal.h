#pragma once

struct cmark_node;

#include <QString>
#include <QStringView>
#include <QVector>

#include "streamdown/types.h"

namespace streamdown::internal {

struct RenderResult {
    QString html;
    QString plainText;
    bool hasMath = false;
    bool plainTextOnly = false;
    int headingLevel = 0;
    QVector<InlineMathToken> mathTokens;
};

void ensureCmarkRegistered();
cmark_node *parseCmark(const QString &text);
RenderResult renderTopLevel(cmark_node *node, const RenderOptions &options);
RenderResult renderMarkdownBlockWithMath(const QString &source, const RenderOptions &options);
QVector<InlineMathToken> scanInlineMathTokens(const QString &source);
[[nodiscard]] bool isPlainBlockCandidate(cmark_node *node, int *headingLevel);
QString escapeText(QStringView text);

}  // namespace streamdown::internal
