#include "TerminalRenderer.h"

#include "TerminalItem.h"
#include "TerminalSession.h"

#include <QFile>
#include <rhi/qrhi.h>

#include <algorithm>

namespace {
// 单位 quad（TriangleStrip 四角，PerVertex binding 0）
constexpr float kQuadVerts[8] = {0, 0, 1, 0, 0, 1, 1, 1};
// 实例缓冲起步容量（cells 数）：24×100 级别终端一帧内不重分配
constexpr qsizetype kInitialInstanceCapacity = 4096;

QShader loadShader(const char *name)
{
    QFile f(QStringLiteral(":/terminal-render/") + QLatin1String(name) + QLatin1String(".qsb"));
    if (!f.open(QIODevice::ReadOnly)) {
        qWarning("TerminalRenderer: shader 资源缺失 %s", qPrintable(f.fileName()));
        return QShader();
    }
    return QShader::fromSerialized(f.readAll());
}

QColor toQColor(const GhosttyColorRgb &rgb)
{
    return QColor(rgb.r, rgb.g, rgb.b);
}
} // namespace

// ---- 帧构建（GUI 线程；render-state 快照读出 + atlas 光栅化）----

QVector<QRectF> terminalCursorQuads(const TerminalFrameData::Cursor &cursor,
                                    const QSize &cellPx)
{
    QVector<QRectF> quads;
    if (!cursor.visible || !cursor.inViewport || cellPx.isEmpty())
        return quads;
    const qreal cw = cellPx.width();
    const qreal ch = cellPx.height();
    // 光标块原点：停在宽字符尾格时块含头格（光标覆盖整字）
    const int headX = cursor.wideTail ? qMax(0, cursor.x - 1) : cursor.x;
    const int blockCells = cursor.wideTail ? 2 : 1;
    const QRectF block(headX * cw, cursor.y * ch, blockCells * cw, ch);
    // 线宽基准：格短边 1/8，至少 2px（dpr1 下 8px 格的可用最小可辨宽度）
    const qreal t = qMax<qreal>(2.0, qMin(cw, ch) / 8.0);

    switch (cursor.style) {
    case GHOSTTY_CURSOR_STYLE_BAR:
        // 左缘竖条（插入点指示）
        quads.append(QRectF(block.left(), block.top(), t, block.height()));
        break;
    case GHOSTTY_CURSOR_STYLE_UNDERLINE:
        // 底缘横条（QRectF 连续坐标：bottom = top + height，quad 取最后 t
        // 像素行 [height-t, height]）
        quads.append(QRectF(block.left(), block.top() + block.height() - t,
                            block.width(), t));
        break;
    case GHOSTTY_CURSOR_STYLE_BLOCK_HOLLOW: {
        // 四边描边（失焦指示）：上下左右四条
        quads.append(QRectF(block.left(), block.top(), block.width(), t));
        quads.append(QRectF(block.left(), block.top() + block.height() - t,
                            block.width(), t));
        quads.append(QRectF(block.left(), block.top(), t, block.height()));
        quads.append(QRectF(block.left() + block.width() - t, block.top(),
                            t, block.height()));
        break;
    }
    case GHOSTTY_CURSOR_STYLE_BLOCK:
    case GHOSTTY_CURSOR_STYLE_MAX_VALUE:
        break; // block 整格反色在格子实例里就地完成，无独立 quad
    }
    return quads;
}

namespace {
// preedit 逐字素铺格的东象形宽度判定（wcwidth 广义范围表；IME 组合文本以
// CJK 为主，这个保守表覆盖汉字/假名/全角形式，组合用拉丁字符走单格）
bool isEastAsianWide(char32_t uc)
{
    return (uc >= 0x1100 && uc <= 0x115F)   // Hangul Jamo
        || (uc >= 0x2E80 && uc <= 0x303E)   // CJK 部首 / 康熙部首 / 假名
        || (uc >= 0x3041 && uc <= 0x33FF)
        || (uc >= 0x3400 && uc <= 0x4DBF)
        || (uc >= 0x4E00 && uc <= 0x9FFF)   // CJK 统一表意
        || (uc >= 0xF900 && uc <= 0xFAFF)   // CJK 兼容表意
        || (uc >= 0xFE30 && uc <= 0xFE4F)   // CJK 兼容形式
        || (uc >= 0xFF00 && uc <= 0xFF60)   // 全角形式
        || (uc >= 0xFFE0 && uc <= 0xFFE6)
        || (uc >= 0x20000 && uc <= 0x3FFFD); // CJK 扩展 B+
}

// 一个 preedit 簇的前向宽度（cell 数）：QChar 逐个 + 代理对合一。IME 组合
// 串里的 ZWJ emoji 链按 v1 边界拆开画，接受
qsizetype preeditClusterLength(const QString &text, qsizetype i, bool *wide)
{
    const QChar lead = text[i];
    if (lead.isHighSurrogate() && i + 1 < text.size() && text[i + 1].isLowSurrogate()) {
        const char32_t uc = QChar::surrogateToUcs4(lead, text[i + 1]);
        *wide = isEastAsianWide(uc);
        return 2;
    }
    *wide = isEastAsianWide(lead.unicode());
    return 1;
}

// 光标 quad 追加成 bg 实例（fg alpha 0——字形趟画空，背景趟实心）
void appendSolidQuads(QVector<TerminalCellInstance> *instances,
                      const QVector<QRectF> &quads, const QColor &color)
{
    for (const QRectF &quad : quads) {
        TerminalCellInstance inst;
        inst.x = float(quad.x());
        inst.y = float(quad.y());
        inst.w = float(quad.width());
        inst.h = float(quad.height());
        inst.bg[0] = float(color.redF());
        inst.bg[1] = float(color.greenF());
        inst.bg[2] = float(color.blueF());
        inst.bg[3] = 1.0f;
        instances->append(inst);
    }
}
} // namespace

bool buildTerminalFrame(GhosttyRenderState state, GlyphAtlas *atlas,
                        TerminalFrameData *out, const TerminalFrameOptions &options)
{
    if (!state || !atlas || !out || atlas->cellWidth() <= 0 || atlas->cellHeight() <= 0)
        return false;

    uint16_t cols = 0;
    uint16_t rows = 0;
    GhosttyColorRgb bg = {};
    GhosttyColorRgb fg = {};
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLS, &cols);
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROWS, &rows);
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLOR_BACKGROUND, &bg);
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLOR_FOREGROUND, &fg);

    GhosttyRenderStateCursor cursor = GHOSTTY_INIT_SIZED(GhosttyRenderStateCursor);
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor);
    GhosttyColorRgb cursorRgb = fg;
    bool cursorHasColor = false;
    bool hasValue = false;
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLOR_CURSOR_HAS_VALUE, &hasValue);
    if (hasValue)
        cursorHasColor =
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLOR_CURSOR, &cursorRgb)
            == GHOSTTY_SUCCESS;

    *out = TerminalFrameData();
    out->cols = int(cols);
    out->rows = int(rows);
    out->cellPx = QSize(atlas->cellWidth(), atlas->cellHeight());
    out->bgColor = toQColor(bg);
    out->fgColor = toQColor(fg);
    out->cursorColor = cursorHasColor ? toQColor(cursorRgb) : out->fgColor;
    out->cursor.visible = cursor.visible;
    out->cursor.inViewport = cursor.viewport_has_value;
    out->cursor.x = cursor.viewport_x;
    out->cursor.y = cursor.viewport_y;
    out->cursor.wideTail = cursor.wide_tail;
    out->cursor.blinking = cursor.blinking;
    out->cursor.style = cursor.visual_style;
    // 闪烁 off 相位：光标整体隐藏（样式 quad 与反色覆盖都不画）
    const bool drawCursor = out->cursor.visible && out->cursor.inViewport
        && options.cursorBlinkOn;

    const float cw = float(atlas->cellWidth());
    const float ch = float(atlas->cellHeight());
    const float atlasW = float(atlas->atlasSize().width());
    const float atlasH = float(atlas->atlasSize().height());
    const GlyphAtlas::Rect blank = atlas->blankRect();
    const int cursorHeadX = out->cursor.wideTail ? out->cursor.x - 1 : out->cursor.x;

    // 迭代器与 cells 容器复用（render.h 推荐做法：整轮一次分配）
    GhosttyRenderStateRowIterator rowIt = nullptr;
    GhosttyRenderStateRowCells cells = nullptr;
    if (ghostty_render_state_row_iterator_new(nullptr, &rowIt) != GHOSTTY_SUCCESS
        || ghostty_render_state_row_cells_new(nullptr, &cells) != GHOSTTY_SUCCESS) {
        ghostty_render_state_row_cells_free(cells);
        ghostty_render_state_row_iterator_free(rowIt);
        return false;
    }
    // ROW_ITERATOR / CELLS 的 out 都是指向句柄的指针（句柄本身是 opaque 指针）
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &rowIt);

    bool cursorHeadIsWide = false;
    int row = 0;
    while (row < out->rows && ghostty_render_state_row_iterator_next(rowIt)) {
        if (ghostty_render_state_row_get(rowIt, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells)
            == GHOSTTY_SUCCESS) {
            // 本行选区范围（GhosttyRenderStateRowSelection，无选区返回
            // NO_VALUE）；渲染策略（反色）按经典终端语义由渲染器自定
            GhosttyRenderStateRowSelection rowSelection =
                GHOSTTY_INIT_SIZED(GhosttyRenderStateRowSelection);
            const bool rowHasSelection =
                ghostty_render_state_row_get(rowIt,
                    GHOSTTY_RENDER_STATE_ROW_DATA_SELECTION, &rowSelection)
                == GHOSTTY_SUCCESS;

            int col = 0;
            while (col < out->cols && ghostty_render_state_row_cells_next(cells)) {
                const float px = float(col) * cw;
                const float py = float(row) * ch;

                // 光标覆盖：仅 block 样式整格反色（宽字符头格连着尾格一起
                // 盖）；bar/underline/hollow 走独立 quad，格子保持本色
                const bool cursorBlockCovered = drawCursor
                    && out->cursor.style == GHOSTTY_CURSOR_STYLE_BLOCK
                    && row == out->cursor.y
                    && (col == cursorHeadX
                        || (col == cursorHeadX + 1 && cursorHeadIsWide));

                // 字素簇 UTF-8（一次读全簇；256B 覆盖 emoji ZWJ 长链，
                // 再长按 v1 边界放掉）
                uint8_t utf8[256];
                GhosttyBuffer utf8Buf = { utf8, sizeof(utf8), 0 };
                const GhosttyResult utf8Result =
                    ghostty_render_state_row_cells_get(
                        cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, &utf8Buf);
                QString text;
                if (utf8Result == GHOSTTY_SUCCESS && utf8Buf.len > 0)
                    text = QString::fromUtf8(reinterpret_cast<const char *>(utf8),
                                             qsizetype(utf8Buf.len));

                // 宽度语义（raw cell → cell_get）：宽头画双格 quad，
                // 头/尾 spacer 只铺背景
                GhosttyCell rawCell = 0;
                uint32_t wide = 0;
                if (ghostty_render_state_row_cells_get(
                        cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &rawCell)
                    == GHOSTTY_SUCCESS)
                    ghostty_cell_get(rawCell, GHOSTTY_CELL_DATA_WIDE, &wide);
                const bool isWide = wide == GHOSTTY_CELL_WIDE_WIDE;
                const bool isSpacer = wide == GHOSTTY_CELL_WIDE_SPACER_HEAD
                    || wide == GHOSTTY_CELL_WIDE_SPACER_TAIL;
                if (row == out->cursor.y && col == cursorHeadX)
                    cursorHeadIsWide = isWide;

                // 样式旗标
                GhosttyStyle style = {};
                ghostty_render_state_row_cells_get(
                    cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &style);
                const bool bold = style.flags & GHOSTTY_STYLE_FLAG_BOLD;
                const bool italic = style.flags & GHOSTTY_STYLE_FLAG_ITALIC;
                const bool inverse = style.flags & GHOSTTY_STYLE_FLAG_INVERSE;
                const bool invisible = style.flags & GHOSTTY_STYLE_FLAG_INVISIBLE;
                const bool faint = style.flags & GHOSTTY_STYLE_FLAG_FAINT;

                // 色：cells 已解析（palette/rgb 直通），无则用终端默认。
                // 粗体提亮/下划线/删除线样式留 v2
                GhosttyColorRgb cellFg = {};
                GhosttyColorRgb cellBg = {};
                const bool hasFg =
                    ghostty_render_state_row_cells_get(
                        cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &cellFg)
                    == GHOSTTY_SUCCESS;
                const bool hasBg =
                    ghostty_render_state_row_cells_get(
                        cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &cellBg)
                    == GHOSTTY_SUCCESS;
                QColor fgColor = hasFg ? toQColor(cellFg) : out->fgColor;
                QColor bgColor = hasBg ? toQColor(cellBg) : out->bgColor;
                if (inverse)
                    std::swap(fgColor, bgColor);

                // 选区反色高亮（经典反转语义；与 inverse 叠加即二次反转还原，
                // 光标块优先于选区——光标所在格永远光标语义）
                const bool colSelected = rowHasSelection
                    && col >= int(rowSelection.start_x)
                    && col <= int(rowSelection.end_x);
                if (colSelected && !cursorBlockCovered)
                    std::swap(fgColor, bgColor);

                float fgAlpha = 1.0f;
                if (invisible)
                    fgAlpha = 0.0f;
                else if (faint)
                    fgAlpha = 0.45f;

                const QColor instanceBg = cursorBlockCovered ? out->cursorColor : bgColor;
                const QColor instanceFg = cursorBlockCovered ? bgColor : fgColor;

                // 空白格 + 默认背景 + 无光标 + 无选区：整格跳过（clear color
                // 已是背景）；选区内的空格也要画（fg 色块背景）
                const bool cellIsEmpty = text.isEmpty() && !cursorBlockCovered
                    && !hasBg && !inverse && !colSelected
                    && instanceBg == out->bgColor;
                if (!cellIsEmpty) {
                    // 空白簇（含纯空格文本）与 spacer 都落保留透明区：quad 按
                    // 整格画，字形槽只有真字形才决定宽度（blank 槽仅 2px）
                    const bool noGlyph = text.trimmed().isEmpty() || isSpacer;
                    const GlyphAtlas::Rect slot = noGlyph ? blank
                        : atlas->glyph(text, bold, italic, isWide);
                    TerminalCellInstance inst;
                    inst.x = px;
                    inst.y = py;
                    inst.w = noGlyph ? cw : float(slot.w);
                    inst.h = ch;
                    inst.u0 = float(slot.x) / atlasW;
                    inst.v0 = float(slot.y) / atlasH;
                    inst.u1 = float(slot.x + slot.w) / atlasW;
                    inst.v1 = float(slot.y + slot.h) / atlasH;
                    inst.fg[0] = float(instanceFg.redF());
                    inst.fg[1] = float(instanceFg.greenF());
                    inst.fg[2] = float(instanceFg.blueF());
                    inst.fg[3] = noGlyph ? 0.0f : fgAlpha;
                    inst.bg[0] = float(instanceBg.redF());
                    inst.bg[1] = float(instanceBg.greenF());
                    inst.bg[2] = float(instanceBg.blueF());
                    inst.bg[3] = 1.0f;
                    out->instances.append(inst);
                }
                ++col;
            }
        }
        ++row;
    }
    ghostty_render_state_row_cells_free(cells);
    ghostty_render_state_row_iterator_free(rowIt);

    // 光标样式 quad（bar/underline/hollow）：独立 bg 实例，盖在格子之上
    // （实例顺序即绘制顺序，opaque 趟后画者胜）
    if (drawCursor) {
        appendSolidQuads(&out->instances,
                         terminalCursorQuads(out->cursor, out->cellPx),
                         out->cursorColor);
    }

    // IME preedit overlay（§6.4）：组合中文本从光标 cell 起横排铺开，不进
    // vt 状态。每簇三实例——底（擦掉底下内容）、字形、下划线（组合中文本
    // 的通用区分标记）；超出行宽折行，超出视口行数截断
    if (options.preedit.visible && !options.preedit.text.isEmpty()
        && options.preedit.cursorY >= 0 && options.preedit.cursorY < out->rows) {
        const QColor &eraseBg = out->bgColor;
        const QColor &inkFg = out->fgColor;
        const qreal underlineHeight = qMax<qreal>(2.0, ch / 12.0);
        int px = qBound(0, options.preedit.cursorX, out->cols - 1);
        int py = options.preedit.cursorY;
        qsizetype i = 0;
        const QString &text = options.preedit.text;
        while (i < text.size() && py < out->rows) {
            bool wide = false;
            const qsizetype charLen = preeditClusterLength(text, i, &wide);
            const QString cluster = text.mid(i, charLen);
            const int cells = wide ? 2 : 1;
            if (px + cells > out->cols) {
                // 折行（行尾放不下）
                px = 0;
                ++py;
                if (py >= out->rows)
                    break;
            }
            const float qx = float(px) * cw;
            const float qy = float(py) * ch;
            const float qCellsW = float(cells) * cw;

            // 底：整块擦成默认背景（preedit 是 overlay，压住底下格子）。
            // 注意实例顺序：bg 趟不透明、后画者胜——字形实例的 bg 也填擦除
            // 色（不透明趟无法跳过实例），下划线必须最后追加才不被盖掉
            TerminalCellInstance base;
            base.x = qx;
            base.y = qy;
            base.w = qCellsW;
            base.h = ch;
            base.bg[0] = float(eraseBg.redF());
            base.bg[1] = float(eraseBg.greenF());
            base.bg[2] = float(eraseBg.blueF());
            base.bg[3] = 1.0f;
            out->instances.append(base);

            // 字形：atlas 光栅化（GUI 线程=调用线程）
            const GlyphAtlas::Rect slot = atlas->glyph(cluster, false, false, wide);
            TerminalCellInstance glyphInst;
            glyphInst.x = qx;
            glyphInst.y = qy;
            glyphInst.w = float(slot.w);
            glyphInst.h = ch;
            glyphInst.u0 = float(slot.x) / atlasW;
            glyphInst.v0 = float(slot.y) / atlasH;
            glyphInst.u1 = float(slot.x + slot.w) / atlasW;
            glyphInst.v1 = float(slot.y + slot.h) / atlasH;
            glyphInst.fg[0] = float(inkFg.redF());
            glyphInst.fg[1] = float(inkFg.greenF());
            glyphInst.fg[2] = float(inkFg.blueF());
            glyphInst.fg[3] = 1.0f;
            glyphInst.bg[0] = base.bg[0]; // bg 趟按擦除色重画（视觉 = base）
            glyphInst.bg[1] = base.bg[1];
            glyphInst.bg[2] = base.bg[2];
            glyphInst.bg[3] = 1.0f;
            out->instances.append(glyphInst);

            // 下划线：块底缘细条（fg 色），最后追加保证可见
            TerminalCellInstance underline;
            underline.x = qx;
            underline.y = qy + ch - float(underlineHeight);
            underline.w = qCellsW;
            underline.h = float(underlineHeight);
            underline.bg[0] = float(inkFg.redF());
            underline.bg[1] = float(inkFg.greenF());
            underline.bg[2] = float(inkFg.blueF());
            underline.bg[3] = 1.0f;
            out->instances.append(underline);

            px += cells;
            i += charLen;
        }
    }
    return true;
}

// ---- 渲染器 ----

TerminalRenderer::TerminalRenderer() = default;

TerminalRenderer::~TerminalRenderer()
{
    releaseGpuResources();
}

void TerminalRenderer::setFrame(TerminalFrameData frame)
{
    m_frame = std::move(frame);
    m_hasFrame = true;
}

void TerminalRenderer::collectAtlasUpdates()
{
    if (!m_atlas || m_atlas->version() == m_atlasVersion)
        return;
    m_pendingAtlasUploads.append(m_atlas->takeDirtyRegions());
    m_atlasVersion = m_atlas->version();
}

void TerminalRenderer::releaseGpuResources()
{
    m_bgPipeline.reset();
    m_glyphPipeline.reset();
    m_bgSrb.reset();
    m_glyphSrb.reset();
    m_atlasTexture.reset();
    m_sampler.reset();
    m_instanceVbuf.reset();
    m_instanceCapacity = 0;
    m_ubuf.reset();
    m_quadVbuf.reset();
    m_quadUploaded = false;
}

bool TerminalRenderer::syncAtlasTexture()
{
    if (!m_rhi)
        return false;
    QSize want = m_atlas ? m_atlas->image().size() : QSize(1, 1);
    if (want.isEmpty())
        want = QSize(1, 1);
    if (m_atlasTexture && m_atlasTexture->pixelSize() == want)
        return false;
    // UsedAsTransferSource：QImage 上传路径要求
    m_atlasTexture.reset(m_rhi->newTexture(QRhiTexture::RGBA8, want, 1,
                                           QRhiTexture::UsedAsTransferSource));
    m_atlasTexture->create();
    m_atlasTextureNeedsFullUpload = true;
    // srb/pipeline 都以纹理对象为输入：纹理换新，全部跟着重建（atlas 扩容
    // 才会发生，频次极低）
    m_bgSrb.reset();
    m_glyphSrb.reset();
    m_bgPipeline.reset();
    m_glyphPipeline.reset();
    return true;
}

void TerminalRenderer::rebuildShaderResourceBindings()
{
    m_bgSrb.reset(m_rhi->newShaderResourceBindings());
    m_bgSrb->setBindings({
        QRhiShaderResourceBinding::uniformBuffer(0, QRhiShaderResourceBinding::VertexStage,
                                                m_ubuf.get()),
    });
    m_bgSrb->create();

    const QRhiShaderResourceBinding::TextureAndSampler texSampler{
        m_atlasTexture.get(), m_sampler.get()};
    m_glyphSrb.reset(m_rhi->newShaderResourceBindings());
    m_glyphSrb->setBindings({
        QRhiShaderResourceBinding::uniformBuffer(0, QRhiShaderResourceBinding::VertexStage,
                                                m_ubuf.get()),
        QRhiShaderResourceBinding::sampledTextures(1, QRhiShaderResourceBinding::FragmentStage,
                                                   1, &texSampler),
    });
    m_glyphSrb->create();
}

void TerminalRenderer::ensureGpuResources()
{
    if (!m_rhi || !m_rt)
        return;
    if (!m_quadVbuf) {
        m_quadVbuf.reset(m_rhi->newBuffer(QRhiBuffer::Immutable, QRhiBuffer::VertexBuffer,
                                          sizeof(kQuadVerts)));
        m_quadVbuf->create();
        m_quadUploaded = false;
    }
    if (!m_ubuf) {
        m_ubuf.reset(m_rhi->newBuffer(QRhiBuffer::Dynamic, QRhiBuffer::UniformBuffer, 64));
        m_ubuf->create();
    }
    if (!m_sampler) {
        m_sampler.reset(m_rhi->newSampler(QRhiSampler::Linear, QRhiSampler::Linear,
                                          QRhiSampler::None, QRhiSampler::ClampToEdge,
                                          QRhiSampler::ClampToEdge, QRhiSampler::ClampToEdge));
        m_sampler->create();
    }
    syncAtlasTexture();
    if (!m_bgSrb || !m_glyphSrb)
        rebuildShaderResourceBindings();
    if (!m_bgPipeline || !m_glyphPipeline) {
        QRhiVertexInputLayout inputLayout;
        inputLayout.setBindings({
            // 单位 quad：2 个 float/顶点（PerVertex）
            QRhiVertexInputBinding(2 * sizeof(float), QRhiVertexInputBinding::PerVertex),
            // 每 cell 一实例，64B 定长步进（PerInstance，stepRate 1）
            QRhiVertexInputBinding(sizeof(TerminalCellInstance),
                                   QRhiVertexInputBinding::PerInstance, 1),
        });
        inputLayout.setAttributes({
            {0, 0, QRhiVertexInputAttribute::Float2, 0},
            {1, 1, QRhiVertexInputAttribute::Float2, 0},
            {1, 2, QRhiVertexInputAttribute::Float2, 8},
            {1, 3, QRhiVertexInputAttribute::Float4, 16},
            {1, 4, QRhiVertexInputAttribute::Float4, 32},
            {1, 5, QRhiVertexInputAttribute::Float4, 48},
        });

        const QRhiShaderStage vert(QRhiShaderStage::Vertex, loadShader("terminal.vert"));
        const QRhiShaderStage bgFrag(QRhiShaderStage::Fragment, loadShader("terminal_bg.frag"));
        const QRhiShaderStage glyphFrag(QRhiShaderStage::Fragment,
                                        loadShader("terminal_glyph.frag"));

        QRhiGraphicsPipeline::TargetBlend opaque;
        QRhiGraphicsPipeline::TargetBlend alphaBlend;
        alphaBlend.enable = true;
        alphaBlend.srcColor = QRhiGraphicsPipeline::SrcAlpha;
        alphaBlend.dstColor = QRhiGraphicsPipeline::OneMinusSrcAlpha;
        alphaBlend.srcAlpha = QRhiGraphicsPipeline::SrcAlpha;
        alphaBlend.dstAlpha = QRhiGraphicsPipeline::OneMinusSrcAlpha;

        m_bgPipeline.reset(m_rhi->newGraphicsPipeline());
        m_bgPipeline->setShaderStages({vert, bgFrag});
        m_bgPipeline->setVertexInputLayout(inputLayout);
        m_bgPipeline->setShaderResourceBindings(m_bgSrb.get());
        m_bgPipeline->setTopology(QRhiGraphicsPipeline::TriangleStrip);
        m_bgPipeline->setTargetBlends({opaque});
        m_bgPipeline->setSampleCount(m_rt->sampleCount());
        m_bgPipeline->setRenderPassDescriptor(m_rt->renderPassDescriptor());
        if (!m_bgPipeline->create())
            qWarning("TerminalRenderer: 背景管线创建失败");

        m_glyphPipeline.reset(m_rhi->newGraphicsPipeline());
        m_glyphPipeline->setShaderStages({vert, glyphFrag});
        m_glyphPipeline->setVertexInputLayout(inputLayout);
        m_glyphPipeline->setShaderResourceBindings(m_glyphSrb.get());
        m_glyphPipeline->setTopology(QRhiGraphicsPipeline::TriangleStrip);
        m_glyphPipeline->setTargetBlends({alphaBlend});
        m_glyphPipeline->setSampleCount(m_rt->sampleCount());
        m_glyphPipeline->setRenderPassDescriptor(m_rt->renderPassDescriptor());
        if (!m_glyphPipeline->create())
            qWarning("TerminalRenderer: 字形管线创建失败");
    }
}

bool TerminalRenderer::ensureInstanceCapacity(qsizetype instanceCount)
{
    const qsizetype needBytes = instanceCount * qsizetype(sizeof(TerminalCellInstance));
    if (m_instanceVbuf && needBytes <= m_instanceCapacity)
        return false;
    const qsizetype cap = qMax(needBytes, kInitialInstanceCapacity);
    m_instanceVbuf.reset(m_rhi->newBuffer(QRhiBuffer::Dynamic, QRhiBuffer::VertexBuffer, cap));
    m_instanceVbuf->create();
    m_instanceCapacity = cap;
    return true;
}

void TerminalRenderer::appendAtlasUploads(QRhiResourceUpdateBatch *batch)
{
    if (!m_atlasTexture || !m_atlas)
        return;
    if (m_atlasTextureNeedsFullUpload) {
        batch->uploadTexture(m_atlasTexture.get(), m_atlas->image());
        m_atlasTextureNeedsFullUpload = false;
        m_pendingAtlasUploads.clear();
        return;
    }
    if (m_pendingAtlasUploads.isEmpty())
        return;
    QList<QRhiTextureUploadEntry> entries;
    entries.reserve(m_pendingAtlasUploads.size());
    for (const GlyphAtlas::Region &region : std::as_const(m_pendingAtlasUploads)) {
        QRhiTextureSubresourceUploadDescription sub(region.image);
        sub.setDestinationTopLeft(region.rect.topLeft());
        entries.append(QRhiTextureUploadEntry(0, 0, sub));
    }
    QRhiTextureUploadDescription desc;
    desc.setEntries(entries.cbegin(), entries.cend());
    batch->uploadTexture(m_atlasTexture.get(), desc);
    m_pendingAtlasUploads.clear();
}

QMatrix4x4 TerminalRenderer::frameMvp(const QSize &pixelSize, QRhi *rhi)
{
    // 像素坐标（y 向下）→ NDC：QMatrix4x4::ortho(QRectF) 的 top/bottom 取
    // QRectF 语义（top=0 → NDC +1），本身就是「y 向下」约定，不再手动翻 y；
    // 后端差异（Vulkan/D3D 的 y-down NDC）由 clipSpaceCorrMatrix 统一修正
    QMatrix4x4 ortho;
    ortho.ortho(QRectF(0, 0, pixelSize.width(), pixelSize.height()));
    return rhi->clipSpaceCorrMatrix() * ortho;
}

void TerminalRenderer::prepareForTarget(QRhi *rhi, QRhiRenderTarget *rt)
{
    if (m_rhi == rhi && m_rt == rt)
        return;
    releaseGpuResources();
    m_rhi = rhi;
    m_rt = rt;
    ensureGpuResources();
}

void TerminalRenderer::drawFrame(QRhi *rhi, QRhiCommandBuffer *cb, QRhiRenderTarget *rt,
                                 const TerminalFrameData &frame)
{
    if (!rhi || !cb || !rt)
        return;
    prepareForTarget(rhi, rt);
    ensureGpuResources(); // atlas 扩容后纹理/管线补建（幂等）
    if (!m_bgPipeline || !m_glyphPipeline)
        return; // shader 资源缺失（qsb 未打包），防御

    QRhiResourceUpdateBatch *u = rhi->nextResourceUpdateBatch();
    if (!m_quadUploaded) {
        u->uploadStaticBuffer(m_quadVbuf.get(), kQuadVerts);
        m_quadUploaded = true;
    }
    appendAtlasUploads(u);
    const QSize pixelSize = rt->pixelSize();
    const QMatrix4x4 mvp = frameMvp(pixelSize, rhi);
    u->updateDynamicBuffer(m_ubuf.get(), 0, 64, mvp.constData());

    const qsizetype instanceCount = frame.instances.size();
    if (instanceCount > 0) {
        // 实例缓冲按需扩容（重建不触碰 srb——顶点输入不在 srb 里）
        ensureInstanceCapacity(instanceCount);
        u->updateDynamicBuffer(m_instanceVbuf.get(), 0,
                               quint32(instanceCount * qsizetype(sizeof(TerminalCellInstance))),
                               frame.instances.constData());
    }

    // 两趟 draw：背景（不透明）→ 字形（blending）。v1 背景趟把所有实例都
    // 画一遍（含默认背景格），clear color 已是背景，正确性无碍，增量优化
    // 与 PARTIAL dirty 一起留 PR4b
    cb->beginPass(rt, frame.bgColor, QRhiDepthStencilClearValue(1.0f, 0), u);
    cb->setViewport(QRhiViewport(0, 0, float(pixelSize.width()), float(pixelSize.height())));
    if (instanceCount > 0) {
        const QRhiCommandBuffer::VertexInput bindings[2] = {
            {m_quadVbuf.get(), 0}, {m_instanceVbuf.get(), 0}};
        cb->setGraphicsPipeline(m_bgPipeline.get());
        cb->setShaderResources(m_bgSrb.get());
        cb->setVertexInput(0, 2, bindings);
        cb->draw(4, quint32(instanceCount));

        cb->setGraphicsPipeline(m_glyphPipeline.get());
        cb->setShaderResources(m_glyphSrb.get());
        cb->setVertexInput(0, 2, bindings);
        cb->draw(4, quint32(instanceCount));
    }
    cb->endPass();
}

// ---- QQuickRhiItemRenderer 框架接线 ----

void TerminalRenderer::initialize(QRhiCommandBuffer *cb)
{
    prepareForTarget(rhi(), renderTarget());
    ensureGpuResources();
    // quad 静态上传 / atlas 全量上传都并入首个 drawFrame 的资源批次，
    // initialize 无需自备批次
    Q_UNUSED(cb);
}

void TerminalRenderer::synchronize(QQuickRhiItem *rhiItem)
{
    auto *item = static_cast<TerminalItem *>(rhiItem);
    m_atlas = item->glyphAtlas();
    // PR4b：建帧携带 item 侧输入状态（IME preedit overlay + 光标闪烁相位）
    if (!buildTerminalFrame(item->session()->renderState(), m_atlas, &m_frame,
                            item->frameOptions())) {
        m_hasFrame = false;
        return;
    }
    m_hasFrame = true;
    // 完整一帧已从快照建出：消脏只能在这里（markFrameConsumed 是 GUI 线程
    // 私有 API，synchronize 在 GUI 阻塞期执行，唯一合法时机）。帧回传给
    // item 同步光标状态（ImCursorRectangle 定位 + 闪烁计时跟随 vt 模式）
    item->consumeFrame(m_frame);
    collectAtlasUpdates();
}

void TerminalRenderer::render(QRhiCommandBuffer *cb)
{
    if (!m_hasFrame) {
        // session 未就绪/无快照：只清屏等下一帧
        cb->beginPass(renderTarget(), QColor(0, 0, 0), QRhiDepthStencilClearValue(1.0f, 0));
        cb->endPass();
        return;
    }
    drawFrame(rhi(), cb, renderTarget(), m_frame);
}
