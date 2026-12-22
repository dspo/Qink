#pragma once

#include <QString>

#include "streamdown/types.h"

namespace streamdown {

struct RenderDocumentResult {
    QString html;
    bool hasMath = false;
};

// Parse a Markdown source fragment with cmark-gfm and render it into the Qt
// Rich Text HTML subset. Raw HTML is escaped as literal text; never passed
// through as markup. Used by tests/standalone consumers; the incremental
// parser uses the same internal renderer per top-level node.
[[nodiscard]] RenderDocumentResult renderMarkdownToRichText(const QString &markdown,
                                                            const RenderOptions &options);

}  // namespace streamdown
