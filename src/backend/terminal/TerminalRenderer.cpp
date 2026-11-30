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

bool buildTerminalFrame(GhosttyRenderState state, GlyphAtlas *atlas, TerminalFrameData *out)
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

    int row = 0;
    while (row < out->rows && ghostty_render_state_row_iterator_next(rowIt)) {
        if (ghostty_render_state_row_get(rowIt, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells)
            == GHOSTTY_SUCCESS) {
            int col = 0;
            bool cursorHeadIsWide = false;
            while (col < out->cols && ghostty_render_state_row_cells_next(cells)) {
                const float px = float(col) * cw;
                const float py = float(row) * ch;

                // 光标覆盖（block；宽字符头格连着尾格一起盖）：块内字形用
                // 该格背景色画（经典反色块），块本身用光标色
                const bool cursorCovered = out->cursor.visible && out->cursor.inViewport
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
                if (col == cursorHeadX)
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
                // 粗体提亮/下划线/删除线/选区 PR4b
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

                float fgAlpha = 1.0f;
                if (invisible)
                    fgAlpha = 0.0f;
                else if (faint)
                    fgAlpha = 0.45f;

                const QColor instanceBg = cursorCovered ? out->cursorColor : bgColor;
                const QColor instanceFg = cursorCovered ? bgColor : fgColor;

                // 空白格 + 默认背景 + 无光标：整格跳过（clear color 已是背景）
                const bool cellIsEmpty = text.isEmpty() && !cursorCovered && !hasBg
                    && !inverse && instanceBg == out->bgColor;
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
    if (!buildTerminalFrame(item->session()->renderState(), m_atlas, &m_frame)) {
        m_hasFrame = false;
        return;
    }
    m_hasFrame = true;
    // 完整一帧已从快照建出：消脏只能在这里（markFrameConsumed 是 GUI 线程
    // 私有 API，synchronize 在 GUI 阻塞期执行，唯一合法时机）
    item->consumeFrame();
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
