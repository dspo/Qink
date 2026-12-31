#include "RenderExtract.h"

#include <algorithm>
#include <cstring>
#include <limits>

#include "VtCore.h"
#include "boundary/ffi.h"

namespace {

Rgb fromFfi(GhosttyColorRgb c) { return {c.r, c.g, c.b}; }

uint64_t hashMix(uint64_t h, uint64_t v) { return (h ^ v) * 0x0100000001b3ull; }

uint16_t flagBits(CellFlags f) { return f.bits; }

}  // namespace

RenderExtract::RenderExtract() {
    m_cellsScratch.reserve(128);
    m_bgScratch.reserve(32);
    m_textScratch.reserve(128);
}

RenderExtract::~RenderExtract() {
    if (m_rowCells) ghostty_render_state_row_cells_free(m_rowCells);
    m_rowCells = nullptr;
    if (m_rowIter) ghostty_render_state_row_iterator_free(m_rowIter);
    m_rowIter = nullptr;
    if (m_state) ghostty_render_state_free(m_state);
    m_state = nullptr;
}

bool RenderExtract::init(std::string *error) {
    if (ghostty_render_state_new(nullptr, &m_state) != GHOSTTY_SUCCESS || !m_state) {
        if (error) *error = "ghostty_render_state_new failed";
        return false;
    }
    if (ghostty_render_state_row_iterator_new(nullptr, &m_rowIter) != GHOSTTY_SUCCESS ||
        !m_rowIter) {
        if (error) *error = "ghostty_render_state_row_iterator_new failed";
        return false;
    }
    if (ghostty_render_state_row_cells_new(nullptr, &m_rowCells) != GHOSTTY_SUCCESS ||
        !m_rowCells) {
        if (error) *error = "ghostty_render_state_row_cells_new failed";
        return false;
    }
    return true;
}

void RenderExtract::clean() {
    if (m_state) ghostty_render_state_clean(m_state);
}

bool RenderExtract::hasCachedRows() const {
    return !m_rowCache.empty() || !m_rowLru.empty() || m_cellsScratch.capacity() > 0 ||
           m_bgScratch.capacity() > 0 || m_textScratch.capacity() > 0;
}

size_t RenderExtract::cachedRowBytes() const {
    size_t n = m_rowCache.bucket_count() * (sizeof(RowId) + sizeof(void *) + 8);
    n += m_rowLru.size() * sizeof(RowId);
    n += m_lastViewportRows.capacity() * sizeof(std::shared_ptr<TerminalRow>);
    n += m_cellsScratch.capacity() * sizeof(RenderedCell);
    n += m_bgScratch.capacity() * sizeof(BgSpan);
    n += m_textScratch.capacity();
    for (const auto &entry : m_rowCache) {
        bool inViewport = false;
        for (const auto &row : m_lastViewportRows) {
            if (row && row.get() == entry.second.get()) {
                inViewport = true;
                break;
            }
        }
        if (!inViewport && entry.second) n += entry.second->estimatedBytes();
    }
    return n;
}

void RenderExtract::trimRowCache() {
    m_rowCache.clear();
    m_rowLru.clear();
    m_cellsScratch.clear();
    m_cellsScratch.shrink_to_fit();
    m_bgScratch.clear();
    m_bgScratch.shrink_to_fit();
    m_textScratch.clear();
    m_textScratch.shrink_to_fit();
}

bool RenderExtract::evictRowCache(size_t cap) {
    bool evicted = false;
    while (m_rowLru.size() > cap) {
        const RowId old = m_rowLru.front();
        m_rowLru.pop_front();
        m_rowCache.erase(old);
        evicted = true;
    }
    return evicted;
}

void RenderExtract::cacheRow(RowId id, std::shared_ptr<TerminalRow> row, size_t cap) {
    const bool existed = m_rowCache.contains(id);
    m_rowCache[id] = std::move(row);
    if (!existed) m_rowLru.push_back(id);
    evictRowCache(cap);
}

std::shared_ptr<TerminalRow> RenderExtract::extractRow(
    GhosttyRenderStateRowIterator iter, uint16_t cols, const GhosttyRenderStateColors &colors,
    Rgb defaultFg, bool rowSelected, uint16_t selStart, uint16_t selEnd, bool *ascii1to1) {
    const auto row = std::make_shared<TerminalRow>();
    m_cellsScratch.clear();
    m_bgScratch.clear();
    m_textScratch.clear();
    m_cellsScratch.reserve(cols);
    m_textScratch.reserve(cols);

    GhosttyRow rawRow = 0;
    bool wrapped = false;
    const bool hasRaw = ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_RAW,
                                                     &rawRow) == GHOSTTY_SUCCESS &&
                        rawRow != 0;
    if (hasRaw) {
        bool rowGrapheme = true;
        bool rowStyled = true;
        bool rowHyperlink = true;
        const GhosttyRowData rkeys[] = {GHOSTTY_ROW_DATA_WRAP, GHOSTTY_ROW_DATA_GRAPHEME,
                                        GHOSTTY_ROW_DATA_STYLED, GHOSTTY_ROW_DATA_HYPERLINK};
        void *rvals[] = {&wrapped, &rowGrapheme, &rowStyled, &rowHyperlink};
        if (ghostty_row_get_multi(rawRow, 4, rkeys, rvals, nullptr) != GHOSTTY_SUCCESS) {
            rowGrapheme = rowStyled = rowHyperlink = true;
        }
        GhosttyCellsView view{};
        if (!rowGrapheme && !rowStyled && !rowHyperlink &&
            ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS_RAW, &view) ==
                GHOSTTY_SUCCESS &&
            view.ptr && view.len > 0) {
            // 纯文本行快路径（无 styling/grapheme/hyperlink）：一次 bulk view +
            // 每格一次 ghostty_cell_get_multi，不逐项查颜色/样式/簇缓冲。
            bool fastOk = true;
            uint64_t fastHash = 0xcbf29ce484222325ull;
            size_t fastUsedCells = 0;
            size_t fastUsedTextLen = 0;
            bool fastAscii = true;
            uint16_t fastCol = 0;
            m_cellsScratch.reserve(view.len);
            m_textScratch.reserve(view.len);
            static constexpr GhosttyCellData kCellKeys[] = {
                GHOSTTY_CELL_DATA_CODEPOINT, GHOSTTY_CELL_DATA_WIDE, GHOSTTY_CELL_DATA_CONTENT_TAG};
            for (size_t i = 0; i < view.len; ++i) {
                const auto selected = rowSelected && fastCol >= selStart && fastCol <= selEnd;
                uint32_t codepoint = 0;
                GhosttyCellWide wide = GHOSTTY_CELL_WIDE_NARROW;
                GhosttyCellContentTag tag = GHOSTTY_CELL_CONTENT_CODEPOINT;
                void *cvals[] = {&codepoint, &wide, &tag};
                if (ghostty_cell_get_multi(view.ptr[i], 3, kCellKeys, cvals, nullptr) !=
                        GHOSTTY_SUCCESS ||
                    tag != GHOSTTY_CELL_CONTENT_CODEPOINT) {
                    fastOk = false;
                    break;
                }
                CellFlags flags;
                if (wide == GHOSTTY_CELL_WIDE_WIDE)
                    flags.set(CellFlags::Wide);
                else if (wide == GHOSTTY_CELL_WIDE_SPACER_TAIL ||
                         wide == GHOSTTY_CELL_WIDE_SPACER_HEAD)
                    flags.set(CellFlags::WideSpacerTail);
                const size_t textStart = m_textScratch.size();
                Grapheme grapheme;
                const bool spacer = flags.contains(CellFlags::WideSpacerTail);
                if (!spacer) {
                    if (codepoint != 0) {
                        char buf[4];
                        size_t n = 1;
                        if (codepoint < 0x80) {
                            buf[0] = static_cast<char>(codepoint);
                        } else if (codepoint < 0x800) {
                            buf[0] = static_cast<char>(0xC0 | (codepoint >> 6));
                            buf[1] = static_cast<char>(0x80 | (codepoint & 0x3F));
                            n = 2;
                        } else if (codepoint < 0x10000) {
                            buf[0] = static_cast<char>(0xE0 | (codepoint >> 12));
                            buf[1] = static_cast<char>(0x80 | ((codepoint >> 6) & 0x3F));
                            buf[2] = static_cast<char>(0x80 | (codepoint & 0x3F));
                            n = 3;
                        } else {
                            buf[0] = static_cast<char>(0xF0 | (codepoint >> 18));
                            buf[1] = static_cast<char>(0x80 | ((codepoint >> 12) & 0x3F));
                            buf[2] = static_cast<char>(0x80 | ((codepoint >> 6) & 0x3F));
                            buf[3] = static_cast<char>(0x80 | (codepoint & 0x3F));
                            n = 4;
                        }
                        for (size_t k = 0; k < n; ++k)
                            fastHash = hashMix(fastHash, static_cast<unsigned char>(buf[k]));
                        m_textScratch.append(buf, n);
                        grapheme = Grapheme::fromRowSlice(m_textScratch, textStart, n);
                    } else {
                        m_textScratch.push_back(' ');
                        fastHash = hashMix(fastHash, 0x20);
                    }
                }
                const uint8_t width = flags.contains(CellFlags::Wide) ? 2 : (spacer ? 0 : 1);
                if (fastAscii) {
                    const bool ok = !flags.contains(CellFlags::Wide) &&
                                    !flags.contains(CellFlags::WideSpacerTail) && width == 1 &&
                                    !grapheme.isSlice() && m_textScratch.size() == textStart + 1 &&
                                    static_cast<unsigned char>(m_textScratch[textStart]) < 0x80 &&
                                    (!grapheme.isEmpty() || m_textScratch[textStart] == ' ');
                    if (!ok) fastAscii = false;
                }
                const uint64_t cellMix = (static_cast<uint64_t>(defaultFg.r) << 40) |
                                         (static_cast<uint64_t>(defaultFg.g) << 32) |
                                         (static_cast<uint64_t>(defaultFg.b) << 24) |
                                         (static_cast<uint64_t>(flagBits(flags)) << 8) |
                                         static_cast<uint64_t>(selected ? 1 : 0);
                fastHash = hashMix(fastHash, cellMix);
                const uint16_t nextCol = static_cast<uint16_t>(fastCol + 1);
                if (selected) {
                    if (!m_bgScratch.empty()) {
                        BgSpan &last = m_bgScratch.back();
                        if (last.end_col == fastCol && !last.color && last.selected) {
                            last.end_col = nextCol;
                        } else {
                            m_bgScratch.push_back(BgSpan{fastCol, nextCol, std::nullopt, true});
                        }
                    } else {
                        m_bgScratch.push_back(BgSpan{fastCol, nextCol, std::nullopt, true});
                    }
                }
                RenderedCell cell;
                cell.grapheme = grapheme;
                cell.flags = flags;
                cell.fg = defaultFg;
                cell.width = width;
                cell.selected = selected;
                m_cellsScratch.push_back(cell);
                const bool isDefaultBlank =
                    (grapheme.isEmpty() ||
                     (grapheme.singleChar() && *grapheme.singleChar() == ' ')) &&
                    !selected && flags.bits == 0;
                if (!isDefaultBlank) {
                    fastUsedCells = m_cellsScratch.size();
                    fastUsedTextLen = m_textScratch.size();
                }
                fastCol = nextCol;
            }
            if (fastOk) {
                m_cellsScratch.resize(fastUsedCells);
                m_textScratch.resize(fastUsedTextLen);
                *ascii1to1 = fastAscii && m_textScratch.size() == m_cellsScratch.size();
                fastHash = hashMix(fastHash, wrapped ? 1 : 0);
                row->wrapped = wrapped;
                row->content_hash = fastHash;
                row->ascii_1to1 = *ascii1to1;
                row->cells = m_cellsScratch;
                row->bg_spans = m_bgScratch;
                row->text = m_textScratch;
                return row;
            }
            // 发现非纯文本格子：清 scratch 回退通用抽取
            m_cellsScratch.clear();
            m_bgScratch.clear();
            m_textScratch.clear();
        }
    }

    GhosttyRenderStateRowCells cells = m_rowCells;
    if (ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS,
                                     static_cast<void *>(&cells)) != GHOSTTY_SUCCESS)
        cells = nullptr;

    const Rgb defaultBg = fromFfi(colors.background);
    uint64_t hash = 0xcbf29ce484222325ull;
    size_t usedCells = 0;
    size_t usedTextLen = 0;
    *ascii1to1 = true;
    uint16_t col = 0;
    if (cells) {
        while (ghostty_render_state_row_cells_next(cells)) {
            const bool selected = rowSelected && col >= selStart && col <= selEnd;

            GhosttyCell rawCell = 0;
            ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
                                               &rawCell);
            GhosttyCellWide wide = GHOSTTY_CELL_WIDE_NARROW;
            ghostty_cell_get(rawCell, GHOSTTY_CELL_DATA_WIDE, &wide);
            uint8_t hasLink = 0;
            ghostty_cell_get(rawCell, GHOSTTY_CELL_DATA_HAS_HYPERLINK, &hasLink);
            uint8_t hasStyling = 0;
            ghostty_render_state_row_cells_get(
                cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING, &hasStyling);

            CellFlags flags;
            if (wide == GHOSTTY_CELL_WIDE_WIDE)
                flags.set(CellFlags::Wide);
            else if (wide == GHOSTTY_CELL_WIDE_SPACER_TAIL || wide == GHOSTTY_CELL_WIDE_SPACER_HEAD)
                flags.set(CellFlags::WideSpacerTail);
            if (hasLink) flags.set(CellFlags::Hyperlink);

            UnderlineKind underline = UnderlineKind::None;
            std::optional<Rgb> underlineColor;

            if (hasStyling) {
                GhosttyStyle style = GHOSTTY_INIT_SIZED(GhosttyStyle);
                if (ghostty_render_state_row_cells_get(cells,
                                                       GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
                                                       &style) == GHOSTTY_SUCCESS) {
                    if (style.bold) flags.set(CellFlags::Bold);
                    if (style.italic) flags.set(CellFlags::Italic);
                    if (style.faint) flags.set(CellFlags::Faint);
                    if (style.blink) flags.set(CellFlags::Blink);
                    if (style.inverse) flags.set(CellFlags::Inverse);
                    if (style.invisible) flags.set(CellFlags::Invisible);
                    if (style.strikethrough) flags.set(CellFlags::Strikethrough);
                    if (style.overline) flags.set(CellFlags::Overline);
                    switch (style.underline) {
                        case GHOSTTY_SGR_UNDERLINE_SINGLE:
                            underline = UnderlineKind::Single;
                            break;
                        case GHOSTTY_SGR_UNDERLINE_DOUBLE:
                            underline = UnderlineKind::Double;
                            break;
                        case GHOSTTY_SGR_UNDERLINE_CURLY:
                            underline = UnderlineKind::Curly;
                            break;
                        case GHOSTTY_SGR_UNDERLINE_DOTTED:
                            underline = UnderlineKind::Dotted;
                            break;
                        case GHOSTTY_SGR_UNDERLINE_DASHED:
                            underline = UnderlineKind::Dashed;
                            break;
                        default:
                            underline = UnderlineKind::None;
                            break;
                    }
                    if (style.underline_color.tag == GHOSTTY_STYLE_COLOR_RGB) {
                        underlineColor = fromFfi(style.underline_color.value.rgb);
                    } else if (style.underline_color.tag == GHOSTTY_STYLE_COLOR_PALETTE) {
                        const uint8_t idx = style.underline_color.value.palette;
                        underlineColor = fromFfi(colors.palette[idx]);
                    }
                }
            }

            GhosttyColorRgb fgRgb{};
            GhosttyColorRgb bgRgb{};
            Rgb fg = defaultFg;
            std::optional<Rgb> bg;
            if (ghostty_render_state_row_cells_get(
                    cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &fgRgb) == GHOSTTY_SUCCESS)
                fg = fromFfi(fgRgb);
            if (ghostty_render_state_row_cells_get(
                    cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &bgRgb) == GHOSTTY_SUCCESS)
                bg = fromFfi(bgRgb);
            if (flags.contains(CellFlags::Inverse)) {
                const Rgb resolvedBg = bg.value_or(defaultBg);
                bg = fg;
                fg = resolvedBg;
            }

            const size_t cellTextStart = m_textScratch.size();
            GhosttyBuffer utf8{nullptr, 0, 0};
            GhosttyRenderStateRowCellsData graphemeData =
                GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8;
            // First query with a small stack buffer; rare long clusters retry heap.
            char small[64];
            utf8.ptr = steer::boundary::ffi::mutableBytesOf(small);
            utf8.cap = sizeof(small);
            utf8.len = 0;
            GhosttyResult gres = ghostty_render_state_row_cells_get(cells, graphemeData, &utf8);
            std::string heapCluster;
            const uint8_t *clusterPtr = steer::boundary::ffi::bytesOf(small);
            size_t clusterLen = utf8.len;
            if (gres == GHOSTTY_OUT_OF_SPACE && utf8.len > sizeof(small)) {
                heapCluster.resize(utf8.len);
                GhosttyBuffer retry{steer::boundary::ffi::mutableBytesOf(heapCluster.data()),
                                    heapCluster.size(), 0};
                if (ghostty_render_state_row_cells_get(cells, graphemeData, &retry) ==
                    GHOSTTY_SUCCESS) {
                    clusterPtr = steer::boundary::ffi::bytesOf(heapCluster.data());
                    clusterLen = retry.len;
                } else {
                    clusterLen = 0;
                }
            } else if (gres != GHOSTTY_SUCCESS) {
                clusterLen = 0;
            }

            Grapheme grapheme;
            if (clusterLen > 0 && !flags.contains(CellFlags::WideSpacerTail)) {
                for (size_t i = 0; i < clusterLen; ++i) hash = hashMix(hash, clusterPtr[i]);
                m_textScratch.append(steer::boundary::ffi::charsOf(clusterPtr), clusterLen);
                grapheme = Grapheme::fromRowSlice(m_textScratch, cellTextStart, clusterLen);
            } else if (!flags.contains(CellFlags::WideSpacerTail)) {
                m_textScratch.push_back(' ');
                hash = hashMix(hash, 0x20);
            }

            uint8_t width = 1;
            if (flags.contains(CellFlags::Wide))
                width = 2;
            else if (flags.contains(CellFlags::WideSpacerTail))
                width = 0;

            if (*ascii1to1) {
                const bool ok = !flags.contains(CellFlags::Wide) &&
                                !flags.contains(CellFlags::WideSpacerTail) && width == 1 &&
                                !grapheme.isSlice() && m_textScratch.size() == cellTextStart + 1 &&
                                static_cast<unsigned char>(m_textScratch[cellTextStart]) < 0x80 &&
                                (!grapheme.isEmpty() || m_textScratch[cellTextStart] == ' ');
                if (!ok) *ascii1to1 = false;
            }

            const uint64_t cellMix = (static_cast<uint64_t>(fg.r) << 40) |
                                     (static_cast<uint64_t>(fg.g) << 32) |
                                     (static_cast<uint64_t>(fg.b) << 24) |
                                     (static_cast<uint64_t>(flagBits(flags)) << 8) |
                                     (static_cast<uint64_t>(static_cast<uint8_t>(underline)) << 2) |
                                     static_cast<uint64_t>(selected ? 1 : 0);
            hash = hashMix(hash, cellMix);
            if (bg)
                hash = hashMix(hash, (static_cast<uint64_t>(bg->r) << 16) |
                                         (static_cast<uint64_t>(bg->g) << 8) |
                                         static_cast<uint64_t>(bg->b));
            if (underlineColor)
                hash =
                    hashMix(hash, 0x1000000ull | (static_cast<uint64_t>(underlineColor->r) << 16) |
                                      (static_cast<uint64_t>(underlineColor->g) << 8) |
                                      static_cast<uint64_t>(underlineColor->b));

            const uint16_t nextCol = static_cast<uint16_t>(col + 1);
            if (bg.has_value() || selected) {
                if (!m_bgScratch.empty()) {
                    BgSpan &last = m_bgScratch.back();
                    if (last.end_col == col && last.color == bg && last.selected == selected) {
                        last.end_col = nextCol;
                    } else {
                        m_bgScratch.push_back(BgSpan{col, nextCol, bg, selected});
                    }
                } else {
                    m_bgScratch.push_back(BgSpan{col, nextCol, bg, selected});
                }
            }

            RenderedCell cell;
            cell.grapheme = grapheme;
            cell.underline_color = underlineColor;
            cell.flags = flags;
            cell.fg = fg;
            cell.width = width;
            cell.underline = underline;
            cell.selected = selected;
            m_cellsScratch.push_back(cell);

            const bool isDefaultBlank =
                (grapheme.isEmpty() || (grapheme.singleChar() && *grapheme.singleChar() == ' ')) &&
                fg == defaultFg && !bg.has_value() && !selected && flags.bits == 0 &&
                underline == UnderlineKind::None && !underlineColor.has_value();
            if (!isDefaultBlank) {
                usedCells = m_cellsScratch.size();
                usedTextLen = m_textScratch.size();
            }
            col = nextCol;
        }
    }

    m_cellsScratch.resize(usedCells);
    m_textScratch.resize(usedTextLen);
    *ascii1to1 = *ascii1to1 && m_textScratch.size() == m_cellsScratch.size();

    hash = hashMix(hash, wrapped ? 1 : 0);
    row->wrapped = wrapped;
    row->content_hash = hash;
    row->ascii_1to1 = *ascii1to1;
    row->cells = m_cellsScratch;
    row->bg_spans = m_bgScratch;
    row->text = m_textScratch;
    return row;
}

std::optional<RowId> RenderExtract::cursorRowId(VtCore *core) {
    if (!m_state || !core || !core->m_term.valid()) return std::nullopt;
    if (ghostty_render_state_update(m_state, core->m_term.raw()) != GHOSTTY_SUCCESS)
        return std::nullopt;
    GhosttyRenderStateCursor cursor = GHOSTTY_INIT_SIZED(GhosttyRenderStateCursor);
    ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor);
    if (!cursor.viewport_has_value) return std::nullopt;
    GhosttyRenderStateRowIterator iter = m_rowIter;
    GhosttyRenderStateRowIterator iterPtr = iter;
    if (ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
                                 static_cast<void *>(&iterPtr)) != GHOSTTY_SUCCESS ||
        iterPtr != iter)
        return std::nullopt;
    uint32_t idx = 0;
    while (ghostty_render_state_row_iterator_next(iter)) {
        if (idx == cursor.viewport_y) {
            GhosttyRenderStateRowId rid{};
            ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_ID, &rid);
            return RowId{rid.bits[0], rid.bits[1]};
        }
        ++idx;
    }
    return std::nullopt;
}

bool RenderExtract::buildSnapshot(VtCore *core, TerminalSnapshot *outPtr) {
    TerminalSnapshot &out = *outPtr;
    if (!m_state) return false;
    if (ghostty_render_state_update(m_state, core->m_term.raw()) != GHOSTTY_SUCCESS) return false;

    uint16_t cols = 0;
    uint16_t rows = 0;
    ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_COLS, &cols);
    ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_ROWS, &rows);
    GhosttyRenderStateColors colors = GHOSTTY_INIT_SIZED(GhosttyRenderStateColors);
    GhosttyRenderStateCursor cursor = GHOSTTY_INIT_SIZED(GhosttyRenderStateCursor);
    ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_COLORS, &colors);
    ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor);

    const GhosttyTerminalMeta termMeta = core->m_term.meta();
    const bool forceRefresh = core->m_forceRowRefresh;
    const bool scrollOnly = !forceRefresh && core->m_snapshotDirty == VtCore::SnapshotDirty::Clean;
    const Rgb defaultFg = fromFfi(colors.foreground);
    const bool hasSelection = core->m_hasSelection;

    std::vector<std::shared_ptr<TerminalRow>> screenRows;
    screenRows.reserve(rows);
    std::optional<ptrdiff_t> scrollDelta;

    auto findPrev = [&](size_t rowIdx, RowId id) -> std::shared_ptr<TerminalRow> {
        if (rowIdx < m_lastViewportRows.size() && m_lastViewportRows[rowIdx] &&
            m_lastViewportRows[rowIdx]->id == id)
            return m_lastViewportRows[rowIdx];
        if (scrollDelta) {
            const ptrdiff_t idx = static_cast<ptrdiff_t>(rowIdx) + *scrollDelta;
            if (idx >= 0 && static_cast<size_t>(idx) < m_lastViewportRows.size() &&
                m_lastViewportRows[static_cast<size_t>(idx)] &&
                m_lastViewportRows[static_cast<size_t>(idx)]->id == id)
                return m_lastViewportRows[static_cast<size_t>(idx)];
        }
        if (!scrollDelta) {
            for (size_t i = 0; i < m_lastViewportRows.size(); ++i) {
                if (m_lastViewportRows[i] && m_lastViewportRows[i]->id == id) {
                    scrollDelta = static_cast<ptrdiff_t>(i) - static_cast<ptrdiff_t>(rowIdx);
                    return m_lastViewportRows[i];
                }
            }
        }
        return nullptr;
    };

    GhosttyRenderStateRowIterator iter = m_rowIter;
    GhosttyRenderStateRowIterator iterPtr = iter;
    bool rowsReady = ghostty_render_state_get(m_state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
                                              static_cast<void *>(&iterPtr)) == GHOSTTY_SUCCESS &&
                     iterPtr == iter;
    size_t rowIdx = 0;
    bool lruDirty = false;
    while (rowsReady && ghostty_render_state_row_iterator_next(iter)) {
        GhosttyRenderStateRowId rid{};
        uint8_t rowDirty = 1;
        ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_ID, &rid);
        ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_DIRTY, &rowDirty);
        const RowId id{rid.bits[0], rid.bits[1]};
        auto prevHit = findPrev(rowIdx, id);

        std::shared_ptr<TerminalRow> reused;
        if ((!rowDirty && !forceRefresh) || scrollOnly) {
            reused = prevHit;
            if (!reused && !hasSelection) {
                auto it = m_rowCache.find(id);
                if (it != m_rowCache.end()) reused = it->second;
            }
        }
        std::shared_ptr<TerminalRow> row;
        if (reused) {
            row = reused;
        } else {
            GhosttyRenderStateRowSelection sel = GHOSTTY_INIT_SIZED(GhosttyRenderStateRowSelection);
            const bool hasRowSel =
                ghostty_render_state_row_get(iter, GHOSTTY_RENDER_STATE_ROW_DATA_SELECTION, &sel) ==
                GHOSTTY_SUCCESS;
            bool ascii = false;
            auto extracted =
                extractRow(iter, cols, colors, defaultFg, hasRowSel, hasRowSel ? sel.start_x : 0,
                           hasRowSel ? sel.end_x : 0, &ascii);
            extracted->id = id;
            auto existing = prevHit;
            if (!existing && !hasSelection) {
                auto it = m_rowCache.find(id);
                if (it != m_rowCache.end()) existing = it->second;
            }
            if (existing && existing->id == id &&
                existing->content_hash == extracted->content_hash &&
                existing->wrapped == extracted->wrapped &&
                existing->ascii_1to1 == extracted->ascii_1to1 &&
                existing->cells == extracted->cells && existing->bg_spans == extracted->bg_spans &&
                existing->text == extracted->text) {
                row = existing;
            } else {
                row = extracted;
                if (!hasSelection) {
                    if (!termMeta.viewportActive)
                        cacheRow(id, row, kRowCacheCap);
                    else if (m_rowCache.contains(id))
                        m_rowCache[id] = row;
                } else if (m_rowCache.erase(id) > 0) {
                    lruDirty = true;
                }
            }
        }
        screenRows.push_back(std::move(row));
        ++rowIdx;
    }
    ghostty_render_state_clean(m_state);

    // scratch 容量裁剪
    while (m_cellsScratch.capacity() > kMaxCellsScratchCap) m_cellsScratch.shrink_to_fit();
    if (m_cellsScratch.capacity() > kMaxCellsScratchCap) {
        std::vector<RenderedCell>().swap(m_cellsScratch);
        m_cellsScratch.reserve(128);
    }
    if (m_bgScratch.capacity() > kMaxBgScratchCap) {
        std::vector<BgSpan>().swap(m_bgScratch);
        m_bgScratch.reserve(32);
    }
    if (m_textScratch.capacity() > kMaxTextScratchCap) {
        std::string().swap(m_textScratch);
        m_textScratch.reserve(128);
    }
    m_cellsScratch.clear();
    m_bgScratch.clear();
    m_textScratch.clear();

    const size_t cacheCap = termMeta.viewportActive ? kActiveRowCacheCap : kRowCacheCap;
    if (scrollOnly && !hasSelection) {
        for (size_t prevIdx = 0; prevIdx < m_lastViewportRows.size(); ++prevIdx) {
            const auto &prev = m_lastViewportRows[prevIdx];
            if (!prev) continue;
            bool stillVisible = false;
            if (prevIdx < screenRows.size() && screenRows[prevIdx] &&
                screenRows[prevIdx]->id == prev->id)
                stillVisible = true;
            if (!stillVisible && scrollDelta) {
                const ptrdiff_t j = static_cast<ptrdiff_t>(prevIdx) - *scrollDelta;
                if (j >= 0 && static_cast<size_t>(j) < screenRows.size() &&
                    screenRows[static_cast<size_t>(j)] &&
                    screenRows[static_cast<size_t>(j)]->id == prev->id)
                    stillVisible = true;
            }
            if (!stillVisible) {
                for (const auto &r : screenRows) {
                    if (r && r->id == prev->id) {
                        stillVisible = true;
                        break;
                    }
                }
            }
            const bool anySelected = std::any_of(prev->bg_spans.begin(), prev->bg_spans.end(),
                                                 [](const BgSpan &s) { return s.selected; });
            if (!stillVisible && !anySelected) cacheRow(prev->id, prev, cacheCap);
        }
    } else if (!scrollOnly && !m_rowCache.empty()) {
        for (const auto &prev : m_lastViewportRows) {
            if (!prev) continue;
            bool stillVisible = false;
            for (const auto &r : screenRows) {
                if (r && r->id == prev->id) {
                    stillVisible = true;
                    break;
                }
            }
            if (!stillVisible && m_rowCache.erase(prev->id) > 0) lruDirty = true;
        }
    }
    if (lruDirty) {
        std::erase_if(m_rowLru, [&](const RowId &id) { return !m_rowCache.contains(id); });
    }
    evictRowCache(cacheCap);
    m_lastViewportRows = screenRows;
    core->m_snapshotDirty = VtCore::SnapshotDirty::Clean;
    core->m_forceRowRefresh = false;

    out.cols = cols;
    out.rows = rows;
    out.screen_rows = std::move(screenRows);
    out.cursor = {};
    out.cursor.in_viewport = cursor.viewport_has_value;
    if (cursor.viewport_has_value) {
        out.cursor.col = cursor.viewport_x;
        out.cursor.row = cursor.viewport_y;
    }
    out.cursor.wide_tail = cursor.wide_tail;
    out.cursor.visible = cursor.visible;
    out.cursor.blinking = cursor.blinking;
    out.cursor.password_input = cursor.password_input;
    switch (cursor.visual_style) {
        case GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BLOCK:
            out.cursor.shape = CursorShape::Block;
            break;
        case GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_UNDERLINE:
            out.cursor.shape = CursorShape::Underline;
            break;
        case GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BLOCK_HOLLOW:
            out.cursor.shape = CursorShape::HollowBlock;
            break;
        default:
            out.cursor.shape = CursorShape::Bar;
            break;
    }
    out.scrollbar = {termMeta.scrollbarTotal, termMeta.scrollbarOffset, termMeta.scrollbarLen,
                     termMeta.viewportActive};
    out.fg = defaultFg;
    out.bg = fromFfi(colors.background);
    out.cursor_color = colors.cursor_has_value ? fromFfi(colors.cursor) : core->m_theme.cursor;
    out.selection_alpha = core->m_theme.selectionAlpha;
    out.alt_screen = termMeta.altScreen;
    out.mouse_tracking = termMeta.mouseTracking;
    out.mouse_motion = core->m_term.modeEnabled(GHOSTTY_MODE_ANY_MOUSE);
    out.mouse_sgr_pixels = core->m_term.modeEnabled(GHOSTTY_MODE_SGR_PIXELS_MOUSE);
    out.bracketed_paste = core->m_term.modeEnabled(GHOSTTY_MODE_BRACKETED_PASTE);
    out.focus_reporting = core->m_term.modeEnabled(GHOSTTY_MODE_FOCUS_EVENT);
    out.kitty_keyboard_flags = termMeta.kittyFlags;
    out.title = core->m_title;
    out.pwd = core->m_pwd;
    out.bell_count = core->m_bellCount;
    out.find = core->findView(cols, rows);
    out.hyperlinks.clear();
    for (size_t ri = 0; ri < out.screen_rows.size(); ++ri) {
        const auto &r = out.screen_rows[ri];
        if (!r) continue;
        for (size_t ci = 0; ci < r->cells.size(); ++ci) {
            const RenderedCell &cell = r->cells[ci];
            if (!cell.flags.contains(CellFlags::Hyperlink)) continue;
            const auto url =
                core->hyperlinkAt(static_cast<uint16_t>(ci), static_cast<uint16_t>(ri));
            if (!url) continue;
            if (!out.hyperlinks.empty()) {
                HyperlinkRun &last = out.hyperlinks.back();
                if (last.row == static_cast<uint16_t>(ri) &&
                    last.endCol == static_cast<uint16_t>(ci) && last.url == *url) {
                    last.endCol = static_cast<uint16_t>(ci + 1);
                    continue;
                }
            }
            out.hyperlinks.push_back(HyperlinkRun{static_cast<uint16_t>(ri),
                                                  static_cast<uint16_t>(ci),
                                                  static_cast<uint16_t>(ci + 1), *url});
        }
    }
    out.marks.clear();
    if (!core->m_marks.isEmpty()) {
        for (size_t i = 0; i < out.screen_rows.size(); ++i) {
            const auto &r = out.screen_rows[i];
            if (!r) continue;
            if (auto mark = core->m_marks.onRow(r->id, r->content_hash))
                out.marks.emplace_back(static_cast<uint16_t>(i), *mark);
        }
    }
    out.written = core->m_written;
    return true;
}
