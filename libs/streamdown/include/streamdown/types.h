#pragma once

#include <QString>
#include <QStringList>
#include <QVector>
#include <QtGlobal>
#include <cstdint>

namespace streamdown {

enum class BlockKind : int {
    Markdown = 0,
    CodeBlock,
    MathBlock,
};

enum class BlockStatus : int {
    Normal = 0,
    Incomplete,
    Deferred,
};

struct InlineMathToken {
    int offset = 0;
    int length = 0;
    int texOffset = 0;
    int texLength = 0;
    bool display = false;
};

struct Block {
    quint64 id = 0;
    quint64 revision = 0;
    BlockKind kind = BlockKind::Markdown;
    BlockStatus status = BlockStatus::Normal;
    QString source;
    QString html;
    QString text;
    QString language;
    QString tex;
    bool hasMath = false;
    bool streaming = false;
    // 可直接走 Text.PlainText 轻量渲染（纯文本段落/标题/简单列表，无行内标记）
    bool plainTextOnly = false;
    int headingLevel = 0;
    // 列表项/表格行级冻结分组：同一顶层容器的片段共享 groupId，
    // groupLast 标记容器最后一段（容器尾随空行归到最后一段 source）。
    int groupId = 0;
    bool groupLast = false;
    QVector<InlineMathToken> mathTokens;
};

struct RenderOptions {
    bool breaks = false;
    bool allowRemoteImages = false;
    QStringList allowedLinkSchemes{
        QStringLiteral("http"),
        QStringLiteral("https"),
        QStringLiteral("mailto"),
    };
};

struct ParseLimits {
    // UTF-8 byte budget for the whole source (not UTF-16 code units).
    qsizetype maxSourceBytes = static_cast<qsizetype>(4) * 1024 * 1024;
    int maxBlocks = 8192;
    int maxNestingDepth = 64;
    qsizetype maxFenceBytes = static_cast<qsizetype>(512) * 1024;
    qsizetype maxTailRenderBytes = static_cast<qsizetype>(256) * 1024;
    int maxTableColumns = 128;
};

enum class ParseErrorCode : int {
    None = 0,
    SourceTooLarge,
    TooManyBlocks,
    NestingTooDeep,
    ParserFailure,
    InvalidUtf8,
};

struct ParseError {
    ParseErrorCode code = ParseErrorCode::None;
    QString message;
};

}  // namespace streamdown
