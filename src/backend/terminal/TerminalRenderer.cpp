#include "TerminalRenderer.h"

#include <QCoreApplication>
#include <QThread>
#include <QtQuick/QSGGeometry>
#include <QtQuick/QSGGeometryNode>
#include <QtQuick/QSGMaterial>
#include <QtQuick/QSGMaterialShader>
#include <QtQuick/QSGTexture>
#include <QtQuick/QQuickWindow>

#include <algorithm>

namespace {
// 顶点布局：pos2 uv2 fg4 bg4（12 floats，48B）——与 shaders/terminal.vert
// 的 location 0..3 输入一一对应
struct CellVertex
{
    float x, y;
    float u, v;
    float fg[4];
    float bg[4];
};
static_assert(sizeof(CellVertex) == 48, "顶点布局与 shaders/terminal.vert 输入偏移必须一致");

// QSGGeometry 自定义属性集：location 0 必须是顶点坐标（isVertexCoordinate，
// 批处理用它做剔除/包围），其余自定义属性按 location 与着色器输入对齐
const QSGGeometry::AttributeSet &cellAttributeSet()
{
    static const QSGGeometry::Attribute kAttrs[] = {
        QSGGeometry::Attribute::create(0, 2, QSGGeometry::FloatType, true),
        QSGGeometry::Attribute::create(1, 2, QSGGeometry::FloatType, false),
        QSGGeometry::Attribute::create(2, 4, QSGGeometry::FloatType, false),
        QSGGeometry::Attribute::create(3, 4, QSGGeometry::FloatType, false),
    };
    static const QSGGeometry::AttributeSet kSet = {4, int(sizeof(CellVertex)), kAttrs};
    return kSet;
}

// 材质类型单例（批处理器按 type 聚合同材质节点；静态存储期）
QSGMaterialType terminalBgType;
QSGMaterialType terminalGlyphType;

// 建帧的线程护栏（Debug 断言）：vt 快照读取与 atlas 光栅化
//（QFont/QTextLayout/QPainter）都是 GUI 线程私有事。真实窗口下
// updatePaintNode 是渲染线程（Qt 文档契约）——帧从那条路建过：
// consumeFrame 里的 QTimer 启停会报「Timers cannot be started from another
// thread」而静默失效。走错门在这里当场炸出来
void assertGuiThread()
{
    const QCoreApplication *app = QCoreApplication::instance();
    const bool onGuiThread = app && QThread::currentThread() == app->thread();
    Q_ASSERT(onGuiThread);
    Q_UNUSED(onGuiThread); // release 构建断言被编译掉
}

// updateUniformData 共用体：场景图反射出 uniform 块（qt_Matrix，64B），
// 矩阵脏时按偏移 0 写入 combinedMatrix
bool updateCombinedMatrix(QSGMaterialShader::RenderState &state)
{
    if (!state.isMatrixDirty())
        return false;
    QByteArray *buf = state.uniformData();
    std::memcpy(buf->data(), state.combinedMatrix().constData(), 64);
    return true;
}

// 材质先于着色器定义：着色器的 updateSampledImage 需要访问材质成员
class TerminalBgMaterial final : public QSGMaterial
{
public:
    TerminalBgMaterial() { setFlag(Blending, false); }

    QSGMaterialType *type() const override { return &terminalBgType; }
    QSGMaterialShader *createShader(QSGRendererInterface::RenderMode mode) const override;
    // 无状态：compare 恒等（批处理器可任意聚合）
    int compare(const QSGMaterial *) const override { return 0; }
};

class TerminalGlyphMaterial final : public QSGMaterial
{
public:
    TerminalGlyphMaterial() { setFlag(Blending, true); }

    QSGMaterialType *type() const override { return &terminalGlyphType; }
    QSGMaterialShader *createShader(QSGRendererInterface::RenderMode mode) const override;
    // 状态 = atlas 纹理指针：compare 用于批排序/失效
    int compare(const QSGMaterial *other) const override
    {
        return static_cast<const TerminalGlyphMaterial *>(other)->texture == texture ? 0 : 1;
    }

    QSGTexture *texture = nullptr;
};

class TerminalBgShader final : public QSGMaterialShader
{
public:
    TerminalBgShader()
    {
        setShaderFileName(VertexStage, QStringLiteral(":/terminal-render/terminal.vert.qsb"));
        setShaderFileName(FragmentStage, QStringLiteral(":/terminal-render/terminal_bg.frag.qsb"));
    }

    bool updateUniformData(RenderState &state, QSGMaterial *, QSGMaterial *) override
    {
        return updateCombinedMatrix(state);
    }
};

class TerminalGlyphShader final : public QSGMaterialShader
{
public:
    TerminalGlyphShader()
    {
        setShaderFileName(VertexStage, QStringLiteral(":/terminal-render/terminal.vert.qsb"));
        setShaderFileName(FragmentStage,
                          QStringLiteral(":/terminal-render/terminal_glyph.frag.qsb"));
    }

    bool updateUniformData(RenderState &state, QSGMaterial *, QSGMaterial *) override
    {
        return updateCombinedMatrix(state);
    }

    // 纹理数据入队上传由材质侧触发（文档契约：commitTextureOperations；
    // 漏调则纹理永不上传，采样恒黑——本机实证）
    void updateSampledImage(RenderState &state, int binding, QSGTexture **texture,
                            QSGMaterial *newMaterial, QSGMaterial *) override
    {
        if (binding == 1) {
            *texture = static_cast<TerminalGlyphMaterial *>(newMaterial)->texture;
            if (*texture)
                (*texture)->commitTextureOperations(state.rhi(), state.resourceUpdateBatch());
        }
    }
};

// createShader 的 out-of-line 定义（材质先于着色器，着色器类此处才可见）
inline QSGMaterialShader *TerminalBgMaterial::createShader(QSGRendererInterface::RenderMode) const
{
    return new TerminalBgShader;
}

inline QSGMaterialShader *TerminalGlyphMaterial::createShader(QSGRendererInterface::RenderMode) const
{
    return new TerminalGlyphShader;
}

QColor toQColor(const GhosttyColorRgb &rgb)
{
    return QColor(rgb.r, rgb.g, rgb.b);
}
} // namespace

const QSGGeometry::AttributeSet &terminalCellAttributeSet()
{
    return cellAttributeSet();
}

QSGMaterial *terminalCreateBgMaterial()
{
    return new TerminalBgMaterial;
}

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

// 光标 quad 追加成 bg 实例（fg alpha 0——字形趟画空，背景趟实心）。
// quads 是格原点坐标系，按 padX/padY（终端内缩 padding，设备像素）平移
void appendSolidQuads(QVector<TerminalCellInstance> *instances,
                      const QVector<QRectF> &quads, const QColor &color,
                      float padX = 0, float padY = 0)
{
    for (const QRectF &quad : quads) {
        TerminalCellInstance inst;
        inst.x = padX + float(quad.x());
        inst.y = padY + float(quad.y());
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
    assertGuiThread();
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
    // 网格内缩 padding（设备像素）：格原点 = item 左上角 + padding（底色由
    // TerminalFrameNode 的整幅背景 quad 满幅兜底，不随 cells 内缩）
    const float padX = float(options.paddingPx);
    const float padY = padX;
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
                const float px = padX + float(col) * cw;
                const float py = padY + float(row) * ch;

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

                // 空白格 + 默认背景 + 无光标 + 无选区：整格跳过（整幅背景
                // quad 已是背景色）；选区内的空格也要画（fg 色块背景）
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
                         out->cursorColor, padX, padY);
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
            const int cellWidth = wide ? 2 : 1;
            if (px + cellWidth > out->cols) {
                // 折行（行尾放不下）
                px = 0;
                ++py;
                if (py >= out->rows)
                    break;
            }
            const float qx = padX + float(px) * cw;
            const float qy = padY + float(py) * ch;
            const float qCellsW = float(cellWidth) * cw;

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

            px += cellWidth;
            i += charLen;
        }
    }
    return true;
}

// ---- 场景图节点 ----

TerminalFrameNode::~TerminalFrameNode()
{
    // 子节点由 QSGNode 基类析构统一回收；材质不受节点持有，手动释放；
    // 纹理按场景图约定走 deleteLater（跨线程安全的延迟删除）
    delete m_backdropMaterial;
    delete m_bgMaterial;
    delete m_glyphMaterial;
    if (m_atlasTexture)
        m_atlasTexture->deleteLater();
}

void TerminalFrameNode::ensureNodes()
{
    if (m_bgNode)
        return;
    // 每节点一份材质实例：一个 QSGMaterial 同时挂多个节点是未定义行为
    // （渲染器按材质实例维护激活状态）；同类型多实例可正常合批
    m_backdropMaterial = new TerminalBgMaterial;
    m_bgMaterial = new TerminalBgMaterial;
    m_glyphMaterial = new TerminalGlyphMaterial;

    // geometry 由节点持有（OwnsGeometry 显式开）；材质由本类持有
    m_backdropNode = new QSGGeometryNode;
    m_backdropNode->setMaterial(m_backdropMaterial);
    m_backdropNode->setFlag(QSGNode::OwnsGeometry, true);
    appendChildNode(m_backdropNode);

    m_bgNode = new QSGGeometryNode;
    m_bgNode->setMaterial(m_bgMaterial);
    m_bgNode->setFlag(QSGNode::OwnsGeometry, true);
    appendChildNode(m_bgNode);

    m_glyphNode = new QSGGeometryNode;
    m_glyphNode->setMaterial(m_glyphMaterial);
    m_glyphNode->setFlag(QSGNode::OwnsGeometry, true);
    appendChildNode(m_glyphNode); // 后挂者后画：字形叠在背景上
}

void TerminalFrameNode::syncAtlasTexture(QQuickWindow *window,
                                         const QImage &atlasImage, quint64 atlasVersion)
{
    if (!window || atlasImage.isNull() || atlasVersion == m_atlasVersion)
        return;
    m_atlasVersion = atlasVersion;
    // atlasImage 是 GUI 线程建帧当刻留下的位图句柄（QImage 写时复制）：GUI
    // 线程此刻被阻塞，之后即使继续光栅化 atlas 也只会让自己 detach，这里
    // 交给纹理的位不会在脚下变。公共 API 没有子图更新面，代数变化即整幅
    // 重建——全量上传代价有界（atlas ≤ 数 MB，仅键入产生新字形的帧发生），
    // §6.3 权衡记录
    QSGTexture *fresh = window->createTextureFromImage(atlasImage);
    if (!fresh)
        return;
    if (m_atlasTexture)
        m_atlasTexture->deleteLater();
    m_atlasTexture = fresh;
    static_cast<TerminalGlyphMaterial *>(m_glyphMaterial)->texture = m_atlasTexture;
    m_glyphNode->markDirty(QSGNode::DirtyMaterial); // 材质状态变化 → 重新批排序
}

void TerminalFrameNode::buildCellGeometry(QSGGeometryNode *node,
                                          const QVector<TerminalCellInstance> &instances,
                                          float invDpr)
{
    const qsizetype instanceCount = instances.size();
    const int vertexCount = int(instanceCount) * 6;
    QSGGeometry *geometry = node->geometry();
    if (!geometry || geometry->vertexCount() != vertexCount) {
        // 网格规模变化才重建（同一会话内实例数稳定，稳态零分配；QSGGeometry
        // 交给节点释放）。DrawTriangles：批渲染器对 TriangleStrip 的合批
        // 处理在本机实证不可靠（只出首 quad），三角列表无歧义
        geometry = new QSGGeometry(cellAttributeSet(), vertexCount);
        geometry->setDrawingMode(QSGGeometry::DrawTriangles);
        node->setGeometry(geometry);
    }
    // 顶点数据脏标记必须无条件打：节点级 DirtyGeometry 只触发批重建，
    // GPU 缓冲重传由 markVertexDataDirty 驱动——漏标则 GPU 一直用旧缓冲
    //（实证：首帧 6 顶点被后续 54 顶点几何复用，越界钳制成全屏重复）
    geometry->markVertexDataDirty();

    // 实例 → 6 顶点展开（两三角形）。设备像素 ÷ dpr 落 item 逻辑坐标
    //（QSG 顶点 = item 本地坐标，矩阵由场景图供给）
    CellVertex *vertices = static_cast<CellVertex *>(geometry->vertexData());
    for (qsizetype i = 0; i < instanceCount; ++i) {
        const TerminalCellInstance &inst = instances[i];
        const float x = inst.x * invDpr;
        const float y = inst.y * invDpr;
        const float x1 = x + inst.w * invDpr;
        const float y1 = y + inst.h * invDpr;
        const float u0 = inst.u0;
        const float v0 = inst.v0;
        const float u1 = inst.u1;
        const float v1 = inst.v1;
        const float fgr[4] = {inst.fg[0], inst.fg[1], inst.fg[2], inst.fg[3]};
        const float bgr[4] = {inst.bg[0], inst.bg[1], inst.bg[2], inst.bg[3]};
        CellVertex *v = vertices + 6 * i;
        v[0] = {x, y, u0, v0, {fgr[0], fgr[1], fgr[2], fgr[3]},
                {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[1] = {x1, y, u1, v0, {fgr[0], fgr[1], fgr[2], fgr[3]},
                {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[2] = {x, y1, u0, v1, {fgr[0], fgr[1], fgr[2], fgr[3]},
                {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[3] = {x, y1, u0, v1, {fgr[0], fgr[1], fgr[2], fgr[3]},
                {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[4] = {x1, y, u1, v0, {fgr[0], fgr[1], fgr[2], fgr[3]},
                {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[5] = {x1, y1, u1, v1, {fgr[0], fgr[1], fgr[2], fgr[3]},
                {bgr[0], bgr[1], bgr[2], bgr[3]}};
    }
    node->markDirty(QSGNode::DirtyGeometry);
}

void TerminalFrameNode::setFrame(const TerminalFrameData &frame, QQuickWindow *window,
                                 const QSizeF &itemPx, qreal dpr,
                                 const QImage &atlasImage, quint64 atlasVersion)
{
    ensureNodes();
    syncAtlasTexture(window, atlasImage, atlasVersion);

    if (dpr <= 0.0)
        dpr = 1.0;
    const float invDpr = float(1.0 / dpr);

    // 整幅背景 quad（取代 QRhi 路径的 clear color，覆盖 item 全区含网格
    // 折算的零头）独立成节点；cells 进背景/字形两趟节点。背景必须独立成
    // 节点：与 cells 同批时，「首 quad 覆盖全 item」在深度启用路径上会吞掉
    // 后续 quad（合批渲染器的边界优化分支，本机 GL 实证）
    const QColor bgColor = frame.bgColor.isValid() ? frame.bgColor : QColor(0, 0, 0);
    TerminalCellInstance backdrop;
    backdrop.w = float(itemPx.width() * dpr);
    backdrop.h = float(itemPx.height() * dpr);
    backdrop.bg[0] = float(bgColor.redF());
    backdrop.bg[1] = float(bgColor.greenF());
    backdrop.bg[2] = float(bgColor.blueF());
    backdrop.bg[3] = 1.0f;
    const QVector<TerminalCellInstance> backdropCells{backdrop};
    buildCellGeometry(m_backdropNode, backdropCells, invDpr);
    buildCellGeometry(m_bgNode, frame.instances, invDpr);
    buildCellGeometry(m_glyphNode, frame.instances, invDpr);
}
