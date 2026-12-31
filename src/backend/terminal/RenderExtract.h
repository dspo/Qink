#pragma once

// 增量 render-state 抽取 + RowId 行缓存 + scratch 复用（对齐
// OpenCode `crates/terminal/src/render_extract.rs`）。本类由 VtCore 独占，
// GUI/worker 单线程访问。

#include <deque>
#include <memory>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#include "GhosttyVt.h"
#include "Types.h"

class VtCore;

class RenderExtract {
public:
    static constexpr size_t kRowCacheCap = 256;
    static constexpr size_t kActiveRowCacheCap = 64;
    static constexpr size_t kMaxCellsScratchCap = 512;
    static constexpr size_t kMaxBgScratchCap = 256;
    static constexpr size_t kMaxTextScratchCap = 4096;
    static constexpr size_t kMaxGraphemeScratchCap = 4096;

    RenderExtract();
    ~RenderExtract();

    RenderExtract(const RenderExtract &) = delete;
    RenderExtract &operator=(const RenderExtract &) = delete;

    bool init(std::string *error = nullptr);

    // 更新 render state 并构建快照（由 VtCore::snapshot 调用；调用方持有
    // VtCore 的独占访问）。
    bool buildSnapshot(VtCore *core, TerminalSnapshot *out);

    // 用同一个 render state 更新并读取当前 cursor 所在行 RowId（OSC 133 A 的
    // promptRow 绑定用）；不 clean，不触碰 TerminalRow 缓存。
    std::optional<RowId> cursorRowId(VtCore *core);

    void trimRowCache();
    bool hasCachedRows() const;
    size_t cachedRowBytes() const;

private:
    void clean();
    std::shared_ptr<TerminalRow> extractRow(GhosttyRenderStateRowIterator iter, uint16_t cols,
                                            const GhosttyRenderStateColors &colors, Rgb defaultFg,
                                            bool rowSelected, uint16_t selStart, uint16_t selEnd,
                                            bool *ascii1to1);
    void cacheRow(RowId id, std::shared_ptr<TerminalRow> row, size_t cap);
    bool evictRowCache(size_t cap);

    GhosttyRenderState m_state = nullptr;
    GhosttyRenderStateRowIterator m_rowIter = nullptr;
    GhosttyRenderStateRowCells m_rowCells = nullptr;

    std::unordered_map<RowId, std::shared_ptr<TerminalRow>, RowIdHash> m_rowCache;
    std::deque<RowId> m_rowLru;
    std::vector<std::shared_ptr<TerminalRow>> m_lastViewportRows;

    std::vector<RenderedCell> m_cellsScratch;
    std::vector<BgSpan> m_bgScratch;
    std::string m_textScratch;
};
