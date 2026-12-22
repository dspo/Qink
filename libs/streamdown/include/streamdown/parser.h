#pragma once

#include <QChar>
#include <QString>
#include <QStringView>
#include <expected>
#include <vector>

#include "streamdown/types.h"

namespace streamdown {

struct ParseUpdate {
    bool fullReset = false;
    int firstChangedRow = 0;
};

// Incremental block parser: frozen block chain + a single growing tail block.
// No full-source string, no verifiedOffset and no mid()/offset conversion in
// the streaming path. Callers may only append or reset.
class IncrementalParser {
public:
    explicit IncrementalParser(ParseLimits limits = {}, RenderOptions options = {});
    ~IncrementalParser();

    IncrementalParser(const IncrementalParser &) = delete;
    IncrementalParser &operator=(const IncrementalParser &) = delete;
    IncrementalParser(IncrementalParser &&) noexcept = default;
    IncrementalParser &operator=(IncrementalParser &&) noexcept = default;

    [[nodiscard]] std::expected<ParseUpdate, ParseError> reset(const QString &markdown);
    [[nodiscard]] std::expected<ParseUpdate, ParseError> append(QStringView delta);
    [[nodiscard]] ParseUpdate finish();

    void setRenderOptions(const RenderOptions &options);

    [[nodiscard]] const std::vector<Block> &blocks() const;
    [[nodiscard]] QString fullSource() const;
    [[nodiscard]] bool hasContent() const;
    [[nodiscard]] const RenderOptions &renderOptions() const;
    [[nodiscard]] const ParseLimits &limits() const;

private:
    enum class FastContainerKind : int {
        None = 0,
        List,
        Table,
    };

    struct FastState {
        FastContainerKind kind = FastContainerKind::None;
        int baseFrozen = 0;
        bool ordered = false;
        QChar bullet;
        QChar orderedDelimiter;
        int listStart = 1;
        int nextOrdinal = 1;
        QString tableHeaderLine;
        QString tableDelimiterLine;
        int tableColumns = 0;
    };

    [[nodiscard]] std::expected<std::vector<Block>, ParseError> parseBlocks(
        const QString &text, bool streaming, const QString &refPrefix = QString());
    [[nodiscard]] static bool unclosedFence(const QString &source);
    static bool endsWithBlankLine(const QString &source);
    void applyParsed(const std::vector<Block> &parsed, bool streaming);

    [[nodiscard]] bool tryActivateFastContainer(const QString &buffer, ParseUpdate *update);
    [[nodiscard]] std::expected<ParseUpdate, ParseError> appendFastContainer(
        const QString &buffer, const QString &oldPending, int oldLength);
    [[nodiscard]] std::expected<ParseUpdate, ParseError> finishFastContainer();
    void resetFastState();

    ParseLimits m_limits;
    RenderOptions m_options;
    std::vector<Block> m_blocks;
    int m_frozenCount = 0;
    QString m_tail;
    bool m_hasTail = false;
    bool m_streaming = false;
    qsizetype m_totalLength = 0;
    qsizetype m_totalBytes = 0;
    quint64 m_nextId = 1;
    FastState m_fast;
    QString m_refDefContext;
    QString m_lastTailDefs;

    [[nodiscard]] quint64 nextId();
};

}  // namespace streamdown
