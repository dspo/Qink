#include "TerminalRenderer.h"

#include <rhi/qrhi.h>

#include <QCoreApplication>
#include <QThread>
#include <QtQuick/QQuickWindow>
#include <QtQuick/QSGGeometry>
#include <QtQuick/QSGGeometryNode>
#include <QtQuick/QSGMaterial>
#include <QtQuick/QSGMaterialShader>
#include <QtQuick/QSGTexture>
#include <algorithm>
#include <cstring>
#include <utility>

#include "boundary/qt_ownership.h"
#include "ui/TerminalRowCache.h"

namespace {
// 顶点布局：pos2 uv2 fg4 bg4（12 floats，48B）——与 shaders/terminal.vert
// 的 location 0..3 输入一一对应
struct CellVertex {
    float x, y;
    float u, v;
    float fg[4];
    float bg[4];
};
static_assert(sizeof(CellVertex) == 48, "顶点布局与 shaders/terminal.vert 输入偏移必须一致");

// QSGGeometry 自定义属性集：location 0 必须是顶点坐标（isVertexCoordinate，
// 批处理用它做剔除/包围），其余自定义属性按 location 与着色器输入对齐
const QSGGeometry::AttributeSet &cellAttributeSet() {
    static const QSGGeometry::Attribute kAttrs[] = {
        QSGGeometry::Attribute::create(0, 2, QSGGeometry::FloatType, true),
        QSGGeometry::Attribute::create(1, 2, QSGGeometry::FloatType, false),
        QSGGeometry::Attribute::create(2, 4, QSGGeometry::FloatType, false),
        QSGGeometry::Attribute::create(3, 4, QSGGeometry::FloatType, false),
    };
    static const QSGGeometry::AttributeSet kSet = {4, static_cast<int>(sizeof(CellVertex)), kAttrs};
    return kSet;
}

// 材质类型单例（批处理器按 type 聚合同材质节点；静态存储期）
QSGMaterialType terminalBgType;
QSGMaterialType terminalTintType;
QSGMaterialType terminalGlyphType;

// 建帧的线程护栏（Debug 断言）：vt 快照读取与 atlas 光栅化
//（QFont/QTextLayout/QPainter）都是 GUI 线程私有事。真实窗口下
// updatePaintNode 是渲染线程（Qt 文档契约）——帧从那条路建过：
// consumeFrame 里的 QTimer 启停会报「Timers cannot be started from another
// thread」而静默失效。走错门在这里当场炸出来
void assertGuiThread() {
    const QCoreApplication *app = QCoreApplication::instance();
    const bool onGuiThread = app && QThread::currentThread() == app->thread();
    Q_ASSERT(onGuiThread);
    Q_UNUSED(onGuiThread);  // release 构建断言被编译掉
}

// updateUniformData 共用体：场景图反射出 uniform 块（qt_Matrix，64B），
// 矩阵脏时按偏移 0 写入 combinedMatrix
bool updateCombinedMatrix(QSGMaterialShader::RenderState *state) {
    if (!state->isMatrixDirty()) return false;
    QByteArray *buf = state->uniformData();
    std::memcpy(buf->data(), state->combinedMatrix().constData(), 64);
    return true;
}

// 材质先于着色器定义：着色器的 updateSampledImage 需要访问材质成员
class TerminalBgMaterial final : public QSGMaterial {
public:
    TerminalBgMaterial() { setFlag(Blending, false); }

    QSGMaterialType *type() const override { return &terminalBgType; }
    QSGMaterialShader *createShader(QSGRendererInterface::RenderMode mode) const override;
    // 无状态：compare 恒等（批处理器可任意聚合）
    int compare(const QSGMaterial *) const override { return 0; }
};

// block 光标 42% 混色材质（背景之上、字形之下）：普通 alpha 混合，
// 顶点属性复用同一布局，仅背景分量当作非预乘 RGBA 使用。
class TerminalTintMaterial final : public QSGMaterial {
public:
    TerminalTintMaterial() { setFlag(Blending, true); }

    QSGMaterialType *type() const override { return &terminalTintType; }
    QSGMaterialShader *createShader(QSGRendererInterface::RenderMode mode) const override;
    int compare(const QSGMaterial *) const override { return 0; }
};

class TerminalGlyphMaterial final : public QSGMaterial {
public:
    TerminalGlyphMaterial() { setFlag(Blending, true); }

    QSGMaterialType *type() const override { return &terminalGlyphType; }
    QSGMaterialShader *createShader(QSGRendererInterface::RenderMode mode) const override;
    // 状态 = atlas 纹理指针：compare 用于批排序/失效
    int compare(const QSGMaterial *other) const override {
        return static_cast<const TerminalGlyphMaterial *>(other)->texture == texture ? 0 : 1;
    }

    QSGTexture *texture = nullptr;
    // 指向所属 TerminalFrameNode 的待上传补丁队列（同一帧多个字形材质共享，
    // 首个 updateSampledImage 上传一次后清 pending）。
    QVector<TerminalAtlasPatch> *pendingPatches = nullptr;
    bool *patchesPending = nullptr;
};

class TerminalBgShader final : public QSGMaterialShader {
public:
    TerminalBgShader() {
        setShaderFileName(VertexStage, QStringLiteral(":/terminal-render/terminal.vert.qsb"));
        setShaderFileName(FragmentStage, QStringLiteral(":/terminal-render/terminal_bg.frag.qsb"));
    }

    // BND-QT-OVERRIDE：Qt 虚函数签名要求非 const 引用参数。
    bool updateUniformData(RenderState &state, QSGMaterial *, QSGMaterial *) override {
        return updateCombinedMatrix(&state);
    }
};

class TerminalTintShader final : public QSGMaterialShader {
public:
    TerminalTintShader() {
        setShaderFileName(VertexStage, QStringLiteral(":/terminal-render/terminal.vert.qsb"));
        setShaderFileName(FragmentStage,
                          QStringLiteral(":/terminal-render/terminal_tint.frag.qsb"));
    }

    // BND-QT-OVERRIDE：Qt 虚函数签名要求非 const 引用参数。
    bool updateUniformData(RenderState &state, QSGMaterial *, QSGMaterial *) override {
        return updateCombinedMatrix(&state);
    }
};

class TerminalGlyphShader final : public QSGMaterialShader {
public:
    TerminalGlyphShader() {
        setShaderFileName(VertexStage, QStringLiteral(":/terminal-render/terminal.vert.qsb"));
        setShaderFileName(FragmentStage,
                          QStringLiteral(":/terminal-render/terminal_glyph.frag.qsb"));
    }

    // BND-QT-OVERRIDE：Qt 虚函数签名要求非 const 引用参数。
    bool updateUniformData(RenderState &state, QSGMaterial *, QSGMaterial *) override {
        return updateCombinedMatrix(&state);
    }

    // 纹理数据入队上传由材质侧触发（文档契约：commitTextureOperations；
    // 漏调则纹理永不上传，采样恒黑——本机实证）
    // BND-QT-OVERRIDE：Qt 虚函数签名要求非 const 引用参数。
    void updateSampledImage(RenderState &state, int binding, QSGTexture **texture,
                            QSGMaterial *newMaterial, QSGMaterial *) override {
        if (binding == 1) {
            auto *material = static_cast<TerminalGlyphMaterial *>(newMaterial);
            *texture = material->texture;
            if (*texture) {
                (*texture)->commitTextureOperations(state.rhi(), state.resourceUpdateBatch());
                // P1 atlas 增量更新：仅把 GUI 侧裁好的脏子图经 QRhi 上传到既有
                // 纹理（公共 API，不触碰 GuiPrivate），不再整幅 createTextureFromImage。
                if (material->patchesPending && *material->patchesPending &&
                    material->pendingPatches && !material->pendingPatches->isEmpty()) {
                    QRhiTexture *rhiTex = (*texture)->rhiTexture();
                    QRhiResourceUpdateBatch *batch = state.resourceUpdateBatch();
                    if (rhiTex && batch) {
                        for (const TerminalAtlasPatch &patch : *material->pendingPatches) {
                            QRhiTextureSubresourceUploadDescription desc(patch.image);
                            desc.setDestinationTopLeft(patch.rect.topLeft());
                            const QRhiTextureUploadDescription upload(
                                QRhiTextureUploadEntry(0, 0, desc));
                            batch->uploadTexture(rhiTex, upload);
                        }
                        *material->patchesPending = false;
                    }
                }
            }
        }
    }
};

// createShader 的 out-of-line 定义（材质先于着色器，着色器类此处才可见）
inline QSGMaterialShader *TerminalBgMaterial::createShader(QSGRendererInterface::RenderMode) const {
    return steer::boundary::qt::createQt<TerminalBgShader>();
}

inline QSGMaterialShader *TerminalTintMaterial::createShader(
    QSGRendererInterface::RenderMode) const {
    return steer::boundary::qt::createQt<TerminalTintShader>();
}

inline QSGMaterialShader *TerminalGlyphMaterial::createShader(
    QSGRendererInterface::RenderMode) const {
    return steer::boundary::qt::createQt<TerminalGlyphShader>();
}

// 内容指纹混洗（64-bit，非加密；用于渲染线程跳过未变化几何组）
uint64_t mixSig(uint64_t h, uint64_t v) {
    h ^= v;
    h *= 1099511628211ull;
    return h;
}

uint64_t mixFloat(uint64_t h, float f) {
    uint32_t bits = 0;
    std::memcpy(&bits, &f, sizeof(bits));
    return mixSig(h, bits);
}

uint64_t mixDouble(uint64_t h, double d) {
    uint64_t bits = 0;
    std::memcpy(&bits, &d, sizeof(bits));
    return mixSig(h, bits);
}

uint64_t finalizeSig(uint64_t h) {
    h += 0x9e3779b97f4a7c15ull;
    h = (h ^ (h >> 30)) * 0xbf58476d1ce4e5b9ull;
    h = (h ^ (h >> 27)) * 0x94d049bb133111ebull;
    h ^= h >> 31;
    return h == 0 ? 1 : h;
}

}  // namespace

const QSGGeometry::AttributeSet &terminalCellAttributeSet() { return cellAttributeSet(); }

QSGMaterial *terminalCreateBgMaterial() {
    return steer::boundary::qt::createQt<TerminalBgMaterial>();
}

// ---- 帧构建（GUI 线程；render-state 快照读出 + atlas 光栅化）----

QVector<QRectF> terminalCursorQuads(const TerminalFrameData::Cursor &cursor, const QSize &cellPx) {
    QVector<QRectF> quads;
    if (!cursor.visible || !cursor.inViewport || cellPx.isEmpty()) return quads;
    const qreal cw = cellPx.width();
    const qreal ch = cellPx.height();
    // 光标块原点：停在宽字符尾格时块含头格（光标覆盖整字）
    const int headX = cursor.wideTail ? qMax(0, cursor.x - 1) : cursor.x;
    const int blockCells = cursor.wideTail ? 2 : 1;
    const QRectF block(headX * cw, cursor.y * ch, blockCells * cw, ch);
    // 线宽基准：格短边 1/8，至少 2px（dpr1 下 8px 格的可用最小可辨宽度）
    const qreal t = qMax<qreal>(2.0, qMin(cw, ch) / 8.0);

    switch (cursor.style) {
        case GHOSTTY_TERMINAL_CURSOR_STYLE_BAR:
            // 左缘竖条（插入点指示）
            quads.append(QRectF(block.left(), block.top(), t, block.height()));
            break;
        case GHOSTTY_TERMINAL_CURSOR_STYLE_UNDERLINE:
            // 底缘横条（QRectF 连续坐标：bottom = top + height，quad 取最后 t
            // 像素行 [height-t, height]）
            quads.append(QRectF(block.left(), block.top() + block.height() - t, block.width(), t));
            break;
        case GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK_HOLLOW: {
            // 四边描边（失焦指示）：上下左右四条
            quads.append(QRectF(block.left(), block.top(), block.width(), t));
            quads.append(QRectF(block.left(), block.top() + block.height() - t, block.width(), t));
            quads.append(QRectF(block.left(), block.top(), t, block.height()));
            quads.append(QRectF(block.left() + block.width() - t, block.top(), t, block.height()));
            break;
        }
        case GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK:
        case GHOSTTY_TERMINAL_CURSOR_STYLE_MAX_VALUE:
            break;  // 聚焦 block 的 42% 混色走独立 cursorTint 层，无独立 quad
    }
    return quads;
}

namespace {
// preedit 逐字素铺格的东象形宽度判定（wcwidth 广义范围表；IME 组合文本以
// CJK 为主，这个保守表覆盖汉字/假名/全角形式，组合用拉丁字符走单格）
bool isEastAsianWide(char32_t uc) {
    return (uc >= 0x1100 && uc <= 0x115F)     // Hangul Jamo
           || (uc >= 0x2E80 && uc <= 0x303E)  // CJK 部首 / 康熙部首 / 假名
           || (uc >= 0x3041 && uc <= 0x33FF) || (uc >= 0x3400 && uc <= 0x4DBF) ||
           (uc >= 0x4E00 && uc <= 0x9FFF)                                          // CJK 统一表意
           || (uc >= 0xF900 && uc <= 0xFAFF)                                       // CJK 兼容表意
           || (uc >= 0xFE30 && uc <= 0xFE4F)                                       // CJK 兼容形式
           || (uc >= 0xFF00 && uc <= 0xFF60)                                       // 全角形式
           || (uc >= 0xFFE0 && uc <= 0xFFE6) || (uc >= 0x20000 && uc <= 0x3FFFD);  // CJK 扩展 B+
}

// 一个 preedit 簇的前向宽度（cell 数）：QChar 逐个 + 代理对合一。IME 组合
// 串里的 ZWJ emoji 链按 v1 边界拆开画，接受
qsizetype preeditClusterLength(const QString &text, qsizetype i, bool *wide) {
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
void appendSolidQuads(QVector<TerminalCellInstance> *instances, const QVector<QRectF> &quads,
                      const QColor &color, float padX = 0, float padY = 0) {
    for (const QRectF &quad : quads) {
        TerminalCellInstance inst;
        inst.x = padX + static_cast<float>(quad.x());
        inst.y = padY + static_cast<float>(quad.y());
        inst.w = static_cast<float>(quad.width());
        inst.h = static_cast<float>(quad.height());
        inst.fg[3] = 0.0f;  // 字形趟画空：实心 quad 只走背景趟
        inst.bg[0] = color.redF();
        inst.bg[1] = color.greenF();
        inst.bg[2] = color.blueF();
        inst.bg[3] = 1.0f;
        instances->append(inst);
    }
}
}  // namespace

namespace {

QColor rgbColor(Rgb c) { return QColor(c.r, c.g, c.b); }

QColor blendColor(const QColor &dst, const QColor &src, qreal alpha) {
    const qreal a = qBound(0.0, alpha, 1.0);
    return QColor::fromRgbF(static_cast<float>(dst.redF() * (1.0 - a) + src.redF() * a),
                            static_cast<float>(dst.greenF() * (1.0 - a) + src.greenF() * a),
                            static_cast<float>(dst.blueF() * (1.0 - a) + src.blueF() * a));
}

void appendRect(QVector<TerminalCellInstance> *instances, qreal x, qreal y, qreal w, qreal h,
                const QColor &color) {
    TerminalCellInstance inst;
    inst.x = static_cast<float>(x);
    inst.y = static_cast<float>(y);
    inst.w = static_cast<float>(w);
    inst.h = static_cast<float>(h);
    inst.fg[3] = 0.0f;
    inst.bg[0] = color.redF();
    inst.bg[1] = color.greenF();
    inst.bg[2] = color.blueF();
    inst.bg[3] = 1.0f;
    instances->append(inst);
}

// 行内实例的 y 以本行格顶为基准；复用到目标槽位时按目标行原点平移。
void appendRowShifted(QVector<TerminalCellInstance> *dst, const QVector<TerminalCellInstance> &src,
                      float rowTop) {
    if (src.isEmpty()) return;
    const qsizetype start = dst->size();
    *dst += src;
    if (rowTop == 0.0f) return;
    TerminalCellInstance *data = dst->data();
    for (qsizetype i = start; i < dst->size(); ++i) data[i].y += rowTop;
}

// 盒绘制/块元素矢量图元（U+2500–257F / U+2580–259F）：不走字体字形。
bool drawCellArt(uint32_t cp, qreal x, qreal y, qreal w, qreal h, const QColor &color,
                 QVector<TerminalCellInstance> *instances) {
    if ((cp < 0x2500 || cp > 0x259F)) return false;
    const qreal t = qMax<qreal>(1.0, qMin(w, h) / 8.0);
    const qreal cx = x + w / 2.0;
    const qreal cy = y + h / 2.0;
    struct Seg {
        qreal x, y, w, h;
    };
    auto lineH = [&](qreal fy, qreal thick) { return Seg{x, y + h * fy - thick / 2, w, thick}; };
    auto lineV = [&](qreal fx, qreal thick) { return Seg{x + w * fx - thick / 2, y, thick, h}; };
    QVector<Seg> segs;
    // 线条方向掩码 helper：bits 1=U 2=R 4=D 8=L
    auto drawBox = [&](int mask, bool dbl) {
        const qreal gap = dbl ? qMax<qreal>(1.0, t) : 0.0;
        auto addHoriz = [&](qreal frac, int side) {
            qreal x0 = x, x1 = x + w;
            if (side == 0)
                x0 = cx + gap / 2;
            else if (side == 1)
                x1 = cx - gap / 2;
            if (mask & 2) x1 = x + w;
            if (mask & 8) x0 = x;
            if (side == 0 && !(mask & 2)) x1 = cx - gap / 2;
            if (side == 1 && !(mask & 8)) x0 = cx + gap / 2;
            segs.append({x0, y + h * frac - t / 2, x1 - x0, t});
        };
        auto addVert = [&](qreal frac, int side) {
            qreal y0 = y, y1 = y + h;
            if (side == 0)
                y0 = cy + gap / 2;
            else if (side == 1)
                y1 = cy - gap / 2;
            if (mask & 4) y1 = y + h;
            if (mask & 1) y0 = y;
            if (side == 0 && !(mask & 4)) y1 = cy - gap / 2;
            if (side == 1 && !(mask & 1)) y0 = cy + gap / 2;
            segs.append({x + w * frac - t / 2, y0, t, y1 - y0});
        };
        if (dbl) {
            if (mask & (2 | 8)) {
                addHoriz(0.38, 0);
                addHoriz(0.62, 1);
            }
            if (mask & (1 | 4)) {
                addVert(0.38, 0);
                addVert(0.62, 1);
            }
        } else {
            if (mask & (2 | 8)) segs.append(lineH(0.5, t));
            if (mask & (1 | 4)) segs.append(lineV(0.5, t));
        }
    };
    switch (cp) {
        // block elements
        case 0x2580:
            segs.append({x, y, w, h / 2});
            break;
        case 0x2581:
            segs.append({x, y + h * 7 / 8, w, h / 8});
            break;
        case 0x2582:
            segs.append({x, y + h * 6 / 8, w, h * 2 / 8});
            break;
        case 0x2583:
            segs.append({x, y + h * 5 / 8, w, h * 3 / 8});
            break;
        case 0x2584:
            segs.append({x, y + h / 2, w, h / 2});
            break;
        case 0x2585:
            segs.append({x, y + h * 3 / 8, w, h * 5 / 8});
            break;
        case 0x2586:
            segs.append({x, y + h * 2 / 8, w, h * 6 / 8});
            break;
        case 0x2587:
            segs.append({x, y + h / 8, w, h * 7 / 8});
            break;
        case 0x2588:
        case 0x25A0:
            segs.append({x, y, w, h});
            break;
        case 0x2589:
            segs.append({x, y, w * 7 / 8, h});
            break;
        case 0x258A:
            segs.append({x, y, w * 6 / 8, h});
            break;
        case 0x258B:
            segs.append({x, y, w * 5 / 8, h});
            break;
        case 0x258C:
            segs.append({x, y, w / 2, h});
            break;
        case 0x258D:
            segs.append({x, y, w * 3 / 8, h});
            break;
        case 0x258E:
            segs.append({x, y, w * 2 / 8, h});
            break;
        case 0x258F:
            segs.append({x, y, w / 8, h});
            break;
        case 0x2590:
            segs.append({x + w / 2, y, w / 2, h});
            break;
        case 0x2591:
            segs.append({x + w * 0.25, y + h * 0.25, w * 0.5, h * 0.5});
            break;
        case 0x2592:
            segs.append({x + w * 0.15, y + h * 0.15, w * 0.7, h * 0.7});
            break;
        case 0x2593:
            segs.append({x + w * 0.0, y + h * 0.0, w, h});
            break;
        case 0x2594:
            segs.append({x, y, w, h / 8});
            break;
        case 0x2595:
            segs.append({x + w * 7 / 8, y, w / 8, h});
            break;
        // box drawing single/double common
        case 0x2500:
            drawBox(2 | 8, false);
            break;
        case 0x2502:
            drawBox(1 | 4, false);
            break;
        case 0x250C:
            drawBox(2 | 4, false);
            break;
        case 0x2510:
            drawBox(8 | 4, false);
            break;
        case 0x2514:
            drawBox(2 | 1, false);
            break;
        case 0x2518:
            drawBox(8 | 1, false);
            break;
        case 0x251C:
            drawBox(1 | 2 | 4, false);
            break;
        case 0x2524:
            drawBox(1 | 4 | 8, false);
            break;
        case 0x252C:
            drawBox(2 | 4 | 8, false);
            break;
        case 0x2534:
            drawBox(1 | 2 | 8, false);
            break;
        case 0x253C:
            drawBox(1 | 2 | 4 | 8, false);
            break;
        case 0x2550:
            drawBox(2 | 8, true);
            break;
        case 0x2551:
            drawBox(1 | 4, true);
            break;
        case 0x2554:
            drawBox(2 | 4, true);
            break;
        case 0x2557:
            drawBox(8 | 4, true);
            break;
        case 0x255A:
            drawBox(2 | 1, true);
            break;
        case 0x255D:
            drawBox(8 | 1, true);
            break;
        case 0x2560:
            drawBox(1 | 2 | 4, true);
            break;
        case 0x2563:
            drawBox(1 | 4 | 8, true);
            break;
        case 0x2566:
            drawBox(2 | 4 | 8, true);
            break;
        case 0x2569:
            drawBox(1 | 2 | 8, true);
            break;
        case 0x256C:
            drawBox(1 | 2 | 4 | 8, true);
            break;
        default:
            // 其余盒绘制字符退化为简单十字/横竖线，避免空字形
            if (cp <= 0x257F) {
                if (cp % 2 == 0)
                    drawBox(2 | 8, false);
                else
                    drawBox(1 | 4, false);
            } else {
                return false;
            }
            break;
    }
    for (const Seg &sg : segs) appendRect(instances, sg.x, sg.y, sg.w, sg.h, color);
    return true;
}

}  // namespace

static bool buildTerminalFramePass(const TerminalSnapshot &snap, GlyphAtlas *atlas,
                                   TerminalFrameData *out, const TerminalFrameOptions &options,
                                   TerminalRowCache *rowCache, uint64_t snapshotGeneration) {
    assertGuiThread();
    if (!atlas || !out || atlas->cellWidth() <= 0 || atlas->cellHeight() <= 0) return false;

    *out = TerminalFrameData();
    out->cols = static_cast<int>(snap.cols);
    out->rows = static_cast<int>(snap.rows);
    out->cellPx = QSize(atlas->cellWidth(), atlas->cellHeight());
    out->bgColor = rgbColor(snap.bg);
    out->fgColor = rgbColor(snap.fg);
    out->cursorColor = rgbColor(snap.cursor_color);
    out->cursor.visible = snap.cursor.visible;
    out->cursor.inViewport = snap.cursor.in_viewport;
    out->cursor.x = snap.cursor.col;
    out->cursor.y = snap.cursor.row;
    out->cursor.wideTail = snap.cursor.wide_tail;
    out->cursor.blinking = snap.cursor.blinking;
    switch (snap.cursor.shape) {
        case CursorShape::Block:
            out->cursor.style = GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK;
            break;
        case CursorShape::Underline:
            out->cursor.style = GHOSTTY_TERMINAL_CURSOR_STYLE_UNDERLINE;
            break;
        case CursorShape::HollowBlock:
            out->cursor.style = GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK_HOLLOW;
            break;
        default:
            out->cursor.style = GHOSTTY_TERMINAL_CURSOR_STYLE_BAR;
            break;
    }
    const bool drawCursor = out->cursor.visible && out->cursor.inViewport &&
                            options.cursorBlinkOn && !snap.cursor.password_input;

    const float cw = static_cast<float>(atlas->cellWidth());
    const float ch = static_cast<float>(atlas->cellHeight());
    const float padX = static_cast<float>(options.paddingPx);
    const float padY = padX;
    const float atlasW = static_cast<float>(atlas->atlasSize().width());
    const float atlasH = static_cast<float>(atlas->atlasSize().height());
    const int cursorHeadX = out->cursor.wideTail ? out->cursor.x - 1 : out->cursor.x;
    const QColor selectionTint = out->fgColor;
    const qreal selectionAlpha = snap.selection_alpha;
    const qreal uiDpr = options.devicePixelRatio > 0 ? options.devicePixelRatio : 1.0;

    // 样式签名（行缓存键 + 主网格指纹共同输入）
    RowStyleSig sig;
    uint64_t sk = 1469598103934665603ull;
    auto mix = [&sk](uint64_t v) {
        sk ^= v;
        sk *= 1099511628211ull;
    };
    mix(static_cast<uint64_t>(atlas->cellWidth()));
    mix(static_cast<uint64_t>(atlas->cellHeight()));
    mix(static_cast<uint64_t>(qRound(atlas->devicePixelRatio() * 1000.0)));
    mix(snap.cols);
    mix(snap.rows);
    mix(static_cast<uint64_t>(qRound(options.paddingPx * 1000.0)));
    mix(static_cast<uint64_t>(out->bgColor.rgba()));
    mix(static_cast<uint64_t>(out->fgColor.rgba()));
    mix(static_cast<uint64_t>(out->cursorColor.rgba()));
    sig.styleKey = sk;
    sig.familyTag = 0;
    sig.fontEpoch = atlas->epoch();
    sig.dark = qGray(out->bgColor.rgb()) < 128;
    sig.selectionRgba[0] = selectionTint.redF();
    sig.selectionRgba[1] = selectionTint.greenF();
    sig.selectionRgba[2] = selectionTint.blueF();
    sig.selectionRgba[3] = static_cast<float>(selectionAlpha);
    sig.paletteGeneration = 0;

    const bool cacheActive = rowCache != nullptr;
    if (cacheActive) rowCache->beginFrame(snap, snapshotGeneration, sig);

    // 主网格基础指纹（样式/layout；所有行带共享）。行身份/哈希与 find 高亮
    // 按行带分别混入，渲染线程据此只重建变化的行带。
    uint64_t baseGridHash = 1469598103934665603ull;
    baseGridHash = mixSig(baseGridHash, sig.styleKey);
    baseGridHash = mixSig(baseGridHash, sig.familyTag);
    baseGridHash = mixSig(baseGridHash, sig.fontEpoch);
    baseGridHash = mixSig(baseGridHash, sig.dark ? 1 : 0);
    for (float v : sig.selectionRgba) baseGridHash = mixFloat(baseGridHash, v);
    baseGridHash = mixSig(baseGridHash, sig.paletteGeneration);
    baseGridHash = mixDouble(baseGridHash, options.paddingPx);
    baseGridHash = mixDouble(baseGridHash, uiDpr);
    // find 高亮颜色随主题（dark/light）变化，但可能不以快照颜色变化体现
    baseGridHash = mixSig(baseGridHash, static_cast<uint64_t>(options.findAccent.rgba()));
    const int bandCount = out->rows > 0 ? (out->rows + TerminalFrameData::kGridBandRows - 1) /
                                              TerminalFrameData::kGridBandRows
                                        : 1;
    out->gridBands.resize(bandCount);
    for (auto &band : out->gridBands) band = TerminalFrameData::GridBand{};
    QVector<uint64_t> bandHashes(bandCount, baseGridHash);

    // overlay 内容指纹：决定光标混色/实体/字形实例的全部输入（与主网格
    // 输入解耦；atlas epoch 影响 preedit 字形 UV）。
    uint64_t overlayHash = 1469598103934665603ull;
    auto oMix = [&overlayHash](uint64_t v) { overlayHash = mixSig(overlayHash, v); };
    oMix(static_cast<uint64_t>(atlas->cellWidth()));
    oMix(static_cast<uint64_t>(atlas->cellHeight()));
    oMix(static_cast<uint64_t>(atlas->epoch()));
    oMix(static_cast<uint64_t>(snap.cols));
    oMix(static_cast<uint64_t>(snap.rows));
    overlayHash = mixDouble(overlayHash, options.paddingPx);
    overlayHash = mixDouble(overlayHash, uiDpr);
    oMix(static_cast<uint64_t>(out->bgColor.rgba()));
    oMix(static_cast<uint64_t>(out->fgColor.rgba()));
    oMix(static_cast<uint64_t>(out->cursorColor.rgba()));
    oMix(drawCursor ? 1 : 0);
    oMix(options.cursorFocused ? 1 : 0);
    oMix(out->cursor.visible ? 1 : 0);
    oMix(out->cursor.inViewport ? 1 : 0);
    oMix(static_cast<uint64_t>(out->cursor.x));
    oMix(static_cast<uint64_t>(out->cursor.y));
    oMix(out->cursor.wideTail ? 1 : 0);
    oMix(static_cast<uint64_t>(out->cursor.style));
    oMix(static_cast<uint64_t>(snap.marks.size()));
    for (const auto &[row, mark] : snap.marks) {
        oMix(row);
        oMix(mark.exit.has_value() ? 1 : 0);
        if (mark.exit) oMix(static_cast<uint64_t>(static_cast<uint32_t>(*mark.exit)));
    }
    oMix(static_cast<uint64_t>(options.hoverLinks.size()));
    for (const TerminalFrameOptions::HoverLink &link : options.hoverLinks) {
        oMix(static_cast<uint64_t>(link.row));
        oMix(static_cast<uint64_t>(link.startCol));
        oMix(static_cast<uint64_t>(link.endCol));
        oMix(static_cast<uint64_t>(link.color.isValid() ? link.color.rgba() : 0u));
    }
    oMix(options.preedit.visible ? 1 : 0);
    oMix(static_cast<uint64_t>(options.preedit.cursorX));
    oMix(static_cast<uint64_t>(options.preedit.cursorY));
    oMix(static_cast<uint64_t>(options.preedit.cursorPos));
    oMix(static_cast<uint64_t>(options.preedit.text.size()));
    for (QChar u : options.preedit.text) oMix(static_cast<uint64_t>(u.unicode()));
    out->overlaySignature = finalizeSig(overlayHash);

    for (int row = 0; row < out->rows; ++row) {
        const int bandIndex = row / TerminalFrameData::kGridBandRows;
        if (row % TerminalFrameData::kGridBandRows == 0 && bandIndex < out->gridBands.size()) {
            out->gridBands[bandIndex].bgStart = out->bgInstances.size();
            out->gridBands[bandIndex].glyphStart = out->glyphInstances.size();
        }
        const bool hasRow = static_cast<size_t>(row) < snap.screen_rows.size() &&
                            snap.screen_rows[static_cast<size_t>(row)] != nullptr;
        if (bandIndex < bandHashes.size()) {
            bandHashes[bandIndex] = mixSig(bandHashes[bandIndex], hasRow ? 1 : 0);
            if (hasRow) {
                const TerminalRow &r = *snap.screen_rows[static_cast<size_t>(row)];
                bandHashes[bandIndex] = mixSig(bandHashes[bandIndex], r.id.lo);
                bandHashes[bandIndex] = mixSig(bandHashes[bandIndex], r.id.hi);
                bandHashes[bandIndex] = mixSig(bandHashes[bandIndex], r.content_hash);
            }
        }
        if (!hasRow) continue;
        const TerminalRow &trow = *snap.screen_rows[static_cast<size_t>(row)];
        const float rowTop = padY + static_cast<float>(row) * ch;
        if (cacheActive) {
            auto hit = rowCache->lookup(static_cast<size_t>(row), trow);
            if (hit.row) {
                // 缓存行实例以行顶为基准存 y；默认底色行 bg 为空（稳态热路径）
                appendRowShifted(&out->bgInstances, hit.row->bgInstances, rowTop);
                appendRowShifted(&out->glyphInstances, hit.row->glyphInstances, rowTop);
                continue;
            }
        }
        QVector<TerminalCellInstance> rowBg;
        QVector<TerminalCellInstance> rowGlyph;
        size_t spanIdx = 0;
        // 行尾默认空白格在快照里被裁剪（cells.size() <= cols）：拖尾默认
        // 空白格不产实例（整幅背景已铺底）。
        for (int col = 0; col < out->cols; ++col) {
            if (static_cast<size_t>(col) >= trow.cells.size()) break;
            const RenderedCell &cell = trow.cells[static_cast<size_t>(col)];
            if (cell.flags.contains(CellFlags::WideSpacerTail)) continue;
            while (spanIdx < trow.bg_spans.size() &&
                   trow.bg_spans[spanIdx].end_col <= static_cast<uint16_t>(col))
                ++spanIdx;
            const BgSpan *span = nullptr;
            if (spanIdx < trow.bg_spans.size() &&
                trow.bg_spans[spanIdx].start_col <= static_cast<uint16_t>(col) &&
                trow.bg_spans[spanIdx].end_col > static_cast<uint16_t>(col))
                span = &trow.bg_spans[spanIdx];

            const float px = padX + static_cast<float>(col) * cw;
            const float py = 0.0f;  // 行内实例以本行格顶为 y 原点，出块时统一加 rowTop
            const bool isWide = cell.width >= 2 || cell.flags.contains(CellFlags::Wide);
            const bool selected = cell.selected || (span && span->selected);

            QColor fgColor = rgbColor(cell.fg);
            QColor bgColor = (span && span->color) ? rgbColor(*span->color) : out->bgColor;
            if (selected) bgColor = blendColor(bgColor, selectionTint, selectionAlpha);

            const bool bold = cell.flags.contains(CellFlags::Bold);
            const bool italic = cell.flags.contains(CellFlags::Italic);
            const bool invisible = cell.flags.contains(CellFlags::Invisible);
            const bool faint = cell.flags.contains(CellFlags::Faint);
            const uint32_t cp = cell.grapheme.singleChar().value_or(0);
            // 常见路径免分配：ASCII 空格直接 noGlyph；可打印 ASCII 走
            // GlyphAtlas::asciiGlyph 直接槽位表（不构造 QString/不哈希）。
            const bool fastAscii = cp >= 0x21 && cp <= 0x7E;
            const bool singleSpace = cp == 0x20;
            QString text;
            bool noGlyph = singleSpace;
            if (!fastAscii && !singleSpace) {
                text = QString::fromStdString(trow.cellString(cell));
                noGlyph =
                    text.trimmed().isEmpty() || cell.flags.contains(CellFlags::WideSpacerTail);
            }

            float fgAlpha = 1.0f;
            if (invisible)
                fgAlpha = 0.0f;
            else if (faint)
                fgAlpha = 0.45f;

            const bool hasVisibleBg = bgColor != out->bgColor || selected || span != nullptr;
            const bool hasDecoration = cell.underline != UnderlineKind::None ||
                                       cell.flags.contains(CellFlags::Strikethrough) ||
                                       cell.flags.contains(CellFlags::Overline);
            if (!noGlyph || hasVisibleBg || hasDecoration) {
                if (hasVisibleBg) {
                    // 背景趟实心 quad（fg alpha 0）：默认底色格不进此趟，
                    // 由整幅背景铺底（P0-1：消除整屏背景 overdraw）。
                    TerminalCellInstance bgInst;
                    bgInst.x = px;
                    bgInst.y = py;
                    bgInst.w = (isWide ? 2.0f : 1.0f) * cw;
                    bgInst.h = ch;
                    bgInst.fg[3] = 0.0f;
                    bgInst.bg[0] = bgColor.redF();
                    bgInst.bg[1] = bgColor.greenF();
                    bgInst.bg[2] = bgColor.blueF();
                    bgInst.bg[3] = 1.0f;
                    rowBg.append(bgInst);
                }
                if (!noGlyph) {
                    const GlyphAtlas::Rect slot =
                        fastAscii ? atlas->asciiGlyph(static_cast<unsigned char>(cp), bold, italic)
                                  : atlas->glyph(text, bold, italic, isWide);
                    TerminalCellInstance inst;
                    inst.x = px;
                    inst.y = py;
                    inst.w = static_cast<float>(slot.w);
                    inst.h = ch;
                    inst.u0 = static_cast<float>(slot.x) / atlasW;
                    inst.v0 = static_cast<float>(slot.y) / atlasH;
                    inst.u1 = static_cast<float>(slot.x + slot.w) / atlasW;
                    inst.v1 = static_cast<float>(slot.y + slot.h) / atlasH;
                    inst.fg[0] = fgColor.redF();
                    inst.fg[1] = fgColor.greenF();
                    inst.fg[2] = fgColor.blueF();
                    inst.fg[3] = fgAlpha;
                    inst.bg[0] = bgColor.redF();
                    inst.bg[1] = bgColor.greenF();
                    inst.bg[2] = bgColor.blueF();
                    inst.bg[3] = 1.0f;
                    rowGlyph.append(inst);
                } else if (cp >= 0x2500 && cp <= 0x259F) {
                    drawCellArt(cp, px, py, (isWide ? 2.0 : 1.0) * cw, ch, fgColor, &rowBg);
                }
                // 下划线 / 删除线 / 上划线（背景趟实体）
                const QColor lineColor =
                    cell.underline_color ? rgbColor(*cell.underline_color) : fgColor;
                const qreal lineH = qMax<qreal>(1.0, ch / 14.0);
                const qreal cellW = (isWide ? 2.0 : 1.0) * cw;
                switch (cell.underline) {
                    case UnderlineKind::Single:
                        appendRect(&rowBg, px, py + ch - lineH * 1.5, cellW, lineH, lineColor);
                        break;
                    case UnderlineKind::Double:
                        appendRect(&rowBg, px, py + ch - lineH * 3.0, cellW, lineH, lineColor);
                        appendRect(&rowBg, px, py + ch - lineH, cellW, lineH, lineColor);
                        break;
                    case UnderlineKind::Dotted:
                        for (int i = 0;; ++i) {
                            const qreal dx = i * lineH * 2.0;
                            if (dx >= cellW) break;
                            appendRect(&rowBg, px + dx, py + ch - lineH * 1.5,
                                       qMin(lineH, cellW - dx), lineH, lineColor);
                        }
                        break;
                    case UnderlineKind::Dashed:
                        for (int i = 0;; ++i) {
                            const qreal dx = i * lineH * 4.0;
                            if (dx >= cellW) break;
                            appendRect(&rowBg, px + dx, py + ch - lineH * 1.5,
                                       qMin(lineH * 2.0, cellW - dx), lineH, lineColor);
                        }
                        break;
                    case UnderlineKind::Curly: {
                        const int segs = 4;
                        const qreal sw = cellW / segs;
                        for (int i = 0; i < segs; ++i) {
                            const qreal yy = py + ch - lineH * 2.0 + ((i % 2) ? lineH : 0);
                            appendRect(&rowBg, px + i * sw, yy, sw, lineH, lineColor);
                        }
                        break;
                    }
                    default:
                        break;
                }
                if (cell.flags.contains(CellFlags::Strikethrough))
                    appendRect(&rowBg, px, py + ch * 0.5 - lineH / 2, cellW, lineH, fgColor);
                if (cell.flags.contains(CellFlags::Overline))
                    appendRect(&rowBg, px, py, cellW, lineH, fgColor);
            }
        }
        appendRowShifted(&out->bgInstances, rowBg, rowTop);
        appendRowShifted(&out->glyphInstances, rowGlyph, rowTop);
        if (cacheActive)
            rowCache->store(static_cast<size_t>(row), trow, std::move(rowBg), std::move(rowGlyph));
    }
    if (cacheActive) rowCache->endFrame();

    // Find 高亮（主背景层：字形之下）：非选中 accent 0.28 / 选中 0.5。
    // 实例追加在最后一行带（该带节点在所有主背景带之后提交，仍在字形之下）；
    // find 指纹只混入最后一带，find 变化只重建最后一带。
    uint64_t findHash = 1469598103934665603ull;
    findHash = mixSig(findHash, snap.find.has_value() ? 1 : 0);
    if (snap.find) {
        findHash = mixSig(findHash, static_cast<uint64_t>(snap.find->total));
        findHash = mixSig(findHash, snap.find->selected.has_value() ? 1 : 0);
        if (snap.find->selected)
            findHash = mixSig(findHash, static_cast<uint64_t>(*snap.find->selected));
        findHash = mixSig(findHash, static_cast<uint64_t>(snap.find->hits.size()));
        const QColor accent = options.findAccent;
        for (const FindHit &hit : snap.find->hits) {
            findHash = mixSig(findHash, hit.row);
            findHash = mixSig(findHash, hit.start);
            findHash = mixSig(findHash, hit.end);
            findHash = mixSig(findHash, hit.selected ? 1 : 0);
            if (std::cmp_greater_equal(hit.row, out->rows)) continue;
            const qreal alpha = hit.selected ? 0.5 : 0.28;
            const QColor fill = blendColor(out->bgColor, accent, alpha);
            const qreal x = padX + static_cast<qreal>(hit.start) * cw;
            const qreal w =
                static_cast<qreal>(std::min<int>(static_cast<int>(hit.end) + 1, out->cols) -
                                   static_cast<int>(hit.start)) *
                cw;
            if (w > 0)
                appendRect(&out->bgInstances, x, padY + static_cast<qreal>(hit.row) * ch, w, ch,
                           fill);
        }
    }
    if (!bandHashes.isEmpty())
        bandHashes[bandHashes.size() - 1] = mixSig(bandHashes[bandHashes.size() - 1], findHash);
    uint64_t overallGrid = baseGridHash;
    for (int i = 0; i < bandCount; ++i) {
        TerminalFrameData::GridBand &band = out->gridBands[i];
        if (i + 1 < bandCount) {
            band.bgCount = out->gridBands[i + 1].bgStart - band.bgStart;
            band.glyphCount = out->gridBands[i + 1].glyphStart - band.glyphStart;
        } else {
            band.bgCount = out->bgInstances.size() - band.bgStart;
            band.glyphCount = out->glyphInstances.size() - band.glyphStart;
        }
        band.signature = finalizeSig(bandHashes[i]);
        overallGrid = mixSig(overallGrid, band.signature);
        overallGrid = mixSig(overallGrid, static_cast<uint64_t>(band.bgCount));
        overallGrid = mixSig(overallGrid, static_cast<uint64_t>(band.glyphCount));
    }
    out->gridSignature = finalizeSig(overallGrid);

    // ---- overlay：光标叠加层（独立节点，不触碰主网格）----
    if (drawCursor) {
        const bool blockFocused =
            options.cursorFocused && out->cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK;
        if (blockFocused) {
            // block 光标：整格 42% 光标色混色（背景之上、字形之下；旧路径
            // 逐 cell blend 进主网格底色，现改独立半透明小 quad）。
            const qreal x = padX + static_cast<qreal>(cursorHeadX) * cw;
            const qreal y = padY + static_cast<qreal>(out->cursor.y) * ch;
            const qreal w = (out->cursor.wideTail ? 2.0 : 1.0) * cw;
            TerminalCellInstance tint;
            tint.x = static_cast<float>(x);
            tint.y = static_cast<float>(y);
            tint.w = static_cast<float>(w);
            tint.h = ch;
            tint.fg[3] = 0.0f;
            tint.bg[0] = out->cursorColor.redF();
            tint.bg[1] = out->cursorColor.greenF();
            tint.bg[2] = out->cursorColor.blueF();
            tint.bg[3] = 0.42f;
            out->cursorTintInstances.append(tint);
        } else if (!options.cursorFocused ||
                   out->cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK_HOLLOW) {
            // 失焦 / hollow：1px 四边描边（实体 overlay）
            const QColor outline = blendColor(out->bgColor, out->cursorColor, 0.75);
            const qreal x = padX + static_cast<qreal>(cursorHeadX) * cw;
            const qreal y = padY + static_cast<qreal>(out->cursor.y) * ch;
            const qreal w = (out->cursor.wideTail ? 2.0 : 1.0) * cw;
            const qreal th = 1.0;
            appendRect(&out->overlayBgInstances, x + 0.5, y + 0.5, w - 1.0, th, outline);
            appendRect(&out->overlayBgInstances, x + 0.5, y + ch - 1.5, w - 1.0, th, outline);
            appendRect(&out->overlayBgInstances, x + 0.5, y + 0.5, th, ch - 1.0, outline);
            appendRect(&out->overlayBgInstances, x + w - 1.5, y + 0.5, th, ch - 1.0, outline);
        } else if (out->cursor.style != GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK) {
            // bar / underline：实体 quad
            appendSolidQuads(&out->overlayBgInstances,
                             terminalCursorQuads(out->cursor, out->cellPx), out->cursorColor, padX,
                             padY);
        }
    }

    // Marks 边距圆点（成功/失败/未知）→ overlay 实体层
    for (const auto &[row, mark] : snap.marks) {
        if (std::cmp_greater_equal(row, out->rows)) continue;
        QColor dot;
        if (mark.exit && *mark.exit == 0)
            dot = QColor(0x2e, 0x9e, 0x5b);
        else if (mark.exit)
            dot = QColor(0xd9, 0x38, 0x48);
        else
            dot = QColor(0x8b, 0x8b, 0x91);
        const qreal dotSize = 6.0;
        const qreal dx = std::max<qreal>(0.0, (padX - dotSize) / 2.0);
        const qreal dy = padY + static_cast<qreal>(row) * ch + (ch - dotSize) / 2.0;
        appendRect(&out->overlayBgInstances, dx + 1.0, dy, dotSize - 2.0, 2.0, dot);
        appendRect(&out->overlayBgInstances, dx, dy + 2.0, dotSize, 2.0, dot);
        appendRect(&out->overlayBgInstances, dx + 1.0, dy + 4.0, dotSize - 2.0, 2.0, dot);
    }

    // Hover link 下划线：文档口径「底缘上方 2px、1px 线」按逻辑像素执行
    //（帧内坐标是设备像素，Retina DPR2 下厚 1 设备像素只有 0.5pt，肉眼与
    //  截图都近乎不可见；按 DPR 折成 dpr 设备像素 = 1 逻辑像素并保持同一
    //  逻辑间距）。留在 overlay 实体层（主字形之上，竖向不遮挡文字）。
    const qreal linkLineH = qMax<qreal>(1.0, uiDpr);
    for (const auto &link : options.hoverLinks) {
        if (link.row < 0 || link.row >= out->rows) continue;
        const QColor color = link.color.isValid() ? link.color : out->fgColor;
        appendRect(&out->overlayBgInstances, padX + static_cast<qreal>(link.startCol) * cw,
                   padY + static_cast<qreal>(link.row + 1) * ch - 2.0 * linkLineH,
                   static_cast<qreal>(link.endCol - link.startCol) * cw, linkLineH, color);
    }

    // IME preedit overlay（含 caret）→ overlay 实体层 + overlay 字形层
    if (options.preedit.visible && !options.preedit.text.isEmpty() &&
        options.preedit.cursorY >= 0 && options.preedit.cursorY < out->rows) {
        const QColor &eraseBg = out->bgColor;
        const QColor &inkFg = out->fgColor;
        const qreal underlineHeight = qMax<qreal>(2.0, ch / 12.0);
        int px = qBound(0, options.preedit.cursorX, out->cols - 1);
        int py = options.preedit.cursorY;
        qsizetype i = 0;
        const QString &text = options.preedit.text;
        qreal caretX = padX + static_cast<qreal>(px) * cw;
        qreal caretY = padY + static_cast<qreal>(py) * ch;
        bool caretSet = false;
        while (i < text.size() && py < out->rows) {
            if (!caretSet && i >= options.preedit.cursorPos) {
                caretX = padX + static_cast<qreal>(px) * cw;
                caretY = padY + static_cast<qreal>(py) * ch;
                caretSet = true;
            }
            bool wide = false;
            const qsizetype charLen = preeditClusterLength(text, i, &wide);
            const QString cluster = text.mid(i, charLen);
            const int cells = wide ? 2 : 1;
            if (px + cells > out->cols) {
                px = 0;
                ++py;
                if (py >= out->rows) break;
            }
            const float qx = padX + static_cast<float>(px) * cw;
            const float qy = padY + static_cast<float>(py) * ch;
            const float qCellsW = static_cast<float>(cells) * cw;
            appendRect(&out->overlayBgInstances, qx, qy, qCellsW, ch, eraseBg);
            const GlyphAtlas::Rect slot = atlas->glyph(cluster, false, false, wide);
            TerminalCellInstance glyphInst;
            glyphInst.x = qx;
            glyphInst.y = qy;
            glyphInst.w = static_cast<float>(slot.w);
            glyphInst.h = ch;
            glyphInst.u0 = static_cast<float>(slot.x) / atlasW;
            glyphInst.v0 = static_cast<float>(slot.y) / atlasH;
            glyphInst.u1 = static_cast<float>(slot.x + slot.w) / atlasW;
            glyphInst.v1 = static_cast<float>(slot.y + slot.h) / atlasH;
            glyphInst.fg[0] = inkFg.redF();
            glyphInst.fg[1] = inkFg.greenF();
            glyphInst.fg[2] = inkFg.blueF();
            glyphInst.fg[3] = 1.0f;
            glyphInst.bg[0] = eraseBg.redF();
            glyphInst.bg[1] = eraseBg.greenF();
            glyphInst.bg[2] = eraseBg.blueF();
            glyphInst.bg[3] = 1.0f;
            out->overlayGlyphInstances.append(glyphInst);
            appendRect(&out->overlayBgInstances, qx, qy + ch - underlineHeight, qCellsW,
                       underlineHeight, inkFg);
            px += cells;
            i += charLen;
        }
        if (!caretSet) {
            if (px >= out->cols) {
                px = 0;
                ++py;
            }
            caretX = padX + static_cast<qreal>(px) * cw;
            caretY = padY + static_cast<qreal>(py) * ch;
        }
        if (py < out->rows)
            appendRect(&out->overlayBgInstances, caretX, caretY, 1.0, ch, out->cursorColor);
    }
    return true;
}

// 建帧期间若 atlas 扩容或 LRU 逐出，已写入实例的归一化 UV 立即失效
//（v = y/atlasH 的分母变了，或槽位像素已被复用）；行缓存里刚存的旧 UV
// 也一样。清行缓存并用新的 atlas 几何整帧重试，保证输出帧与当帧 atlas
// 位图同代。至多 4 次覆盖 512→4096 的连续扩容。
static bool buildTerminalFrameImpl(const TerminalSnapshot &snap, GlyphAtlas *atlas,
                                   TerminalFrameData *out, const TerminalFrameOptions &options,
                                   TerminalRowCache *rowCache, uint64_t snapshotGeneration) {
    assertGuiThread();
    if (!atlas || !out || atlas->cellWidth() <= 0 || atlas->cellHeight() <= 0) return false;
    constexpr int kMaxAttempts = 4;
    for (int attempt = 0; attempt < kMaxAttempts; ++attempt) {
        const quint64 epochBefore = atlas->epoch();
        const QSize sizeBefore = atlas->atlasSize();
        TerminalFrameData candidate;
        if (!buildTerminalFramePass(snap, atlas, &candidate, options, rowCache,
                                    snapshotGeneration)) {
            *out = TerminalFrameData();
            return false;
        }
        const bool stable = atlas->epoch() == epochBefore && atlas->atlasSize() == sizeBefore;
        if (stable || attempt + 1 == kMaxAttempts) {
            *out = std::move(candidate);
            return true;
        }
        if (rowCache) rowCache->clear();
    }
    return false;
}

bool buildTerminalFrame(const TerminalSnapshot &snap, GlyphAtlas *atlas, TerminalFrameData *out,
                        const TerminalFrameOptions &options) {
    return buildTerminalFrameImpl(snap, atlas, out, options, nullptr, 0);
}

bool buildTerminalFrame(const TerminalSnapshot &snap, GlyphAtlas *atlas, TerminalFrameData *out,
                        const TerminalFrameOptions &options, TerminalRowCache *rowCache,
                        uint64_t snapshotGeneration) {
    return buildTerminalFrameImpl(snap, atlas, out, options, rowCache, snapshotGeneration);
}

bool buildTerminalFrame(const std::shared_ptr<const TerminalSnapshot> &snapshot, GlyphAtlas *atlas,
                        TerminalFrameData *out, const TerminalFrameOptions &options) {
    if (!snapshot) return false;
    return buildTerminalFrameImpl(*snapshot, atlas, out, options, nullptr, 0);
}

// ---- 场景图节点 ----

TerminalFrameNode::TerminalFrameNode() = default;

TerminalFrameNode::~TerminalFrameNode() {
    // 行带节点已挂在本节点子链表里：先摘除删除再让基类回收核心子节点
    clearGridBands();
    // 纹理按场景图约定走 deleteLater（跨线程安全的延迟删除）
    if (m_atlasTexture) m_atlasTexture->deleteLater();
}

void TerminalFrameNode::ensureNodes() {
    if (m_backdropNode) return;
    // 每节点一份材质实例：一个 QSGMaterial 同时挂多个节点是未定义行为
    // （渲染器按材质实例维护激活状态）；同类型多实例可正常合批
    m_backdropMaterial = std::make_unique<TerminalBgMaterial>();
    m_cursorTintMaterial = std::make_unique<TerminalTintMaterial>();
    m_overlayBgMaterial = std::make_unique<TerminalBgMaterial>();
    m_overlayGlyphMaterial = std::make_unique<TerminalGlyphMaterial>();
    auto *overlayGlyph = static_cast<TerminalGlyphMaterial *>(m_overlayGlyphMaterial.get());
    overlayGlyph->pendingPatches = &m_pendingAtlasPatches;
    overlayGlyph->patchesPending = &m_atlasPatchesPending;

    // geometry 由节点持有（OwnsGeometry 显式开）；材质由本类持有
    auto appendNode = [this](std::unique_ptr<QSGMaterial> &material) -> QSGGeometryNode * {
        auto node = std::make_unique<QSGGeometryNode>();
        node->setMaterial(material.get());
        node->setFlag(QSGNode::OwnsGeometry, true);
        QSGGeometryNode *raw = node.release();
        appendChildNode(raw);
        return raw;
    };
    m_backdropNode = appendNode(m_backdropMaterial);
    m_cursorTintNode = appendNode(m_cursorTintMaterial);
    m_overlayBgNode = appendNode(m_overlayBgMaterial);
    m_overlayGlyphNode = appendNode(m_overlayGlyphMaterial);
}

void TerminalFrameNode::clearGridBands() {
    for (GridBandNodeState &band : m_gridBands) {
        if (band.bgNode) {
            removeChildNode(band.bgNode.get());
            band.bgNode.reset();
        }
        if (band.glyphNode) {
            removeChildNode(band.glyphNode.get());
            band.glyphNode.reset();
        }
    }
    m_gridBands.clear();
}

bool TerminalFrameNode::ensureGridBands(int count) {
    count = qMax(1, count);
    if (m_gridBands.size() == static_cast<size_t>(count)) return false;
    clearGridBands();
    m_gridBands.resize(static_cast<size_t>(count));
    for (GridBandNodeState &band : m_gridBands) {
        band.bgMaterial = std::make_unique<TerminalBgMaterial>();
        band.glyphMaterial = std::make_unique<TerminalGlyphMaterial>();
        auto *glyphMat = static_cast<TerminalGlyphMaterial *>(band.glyphMaterial.get());
        glyphMat->texture = m_atlasTexture;
        glyphMat->pendingPatches = &m_pendingAtlasPatches;
        glyphMat->patchesPending = &m_atlasPatchesPending;

        auto bgNode = std::make_unique<QSGGeometryNode>();
        bgNode->setMaterial(band.bgMaterial.get());
        bgNode->setFlag(QSGNode::OwnsGeometry, true);
        QSGGeometryNode *bgRaw = bgNode.get();
        band.bgNode = std::move(bgNode);
        // 插入点：主背景带在 cursorTint 之前、主字形带在 overlayBg 之前
        insertChildNodeBefore(bgRaw, m_cursorTintNode);

        auto glyphNode = std::make_unique<QSGGeometryNode>();
        glyphNode->setMaterial(band.glyphMaterial.get());
        glyphNode->setFlag(QSGNode::OwnsGeometry, true);
        QSGGeometryNode *glyphRaw = glyphNode.get();
        band.glyphNode = std::move(glyphNode);
        insertChildNodeBefore(glyphRaw, m_overlayBgNode);
    }
    return true;
}

void TerminalFrameNode::syncAtlasTexture(QQuickWindow *window, const QImage &atlasImage,
                                         quint64 atlasVersion,
                                         const QVector<TerminalAtlasPatch> &atlasPatches) {
    if (!window) return;
    if (atlasVersion == m_atlasVersion) return;
    auto markGlyphMaterialsDirty = [this]() {
        for (GridBandNodeState &band : m_gridBands) {
            if (auto *mat = static_cast<TerminalGlyphMaterial *>(band.glyphMaterial.get())) {
                mat->texture = m_atlasTexture;
                if (band.glyphNode) band.glyphNode->markDirty(QSGNode::DirtyMaterial);
            }
        }
        if (auto *mat = static_cast<TerminalGlyphMaterial *>(m_overlayGlyphMaterial.get())) {
            mat->texture = m_atlasTexture;
            if (m_overlayGlyphNode) m_overlayGlyphNode->markDirty(QSGNode::DirtyMaterial);
        }
    };
    if (!atlasImage.isNull()) {
        // 整幅纹理：首帧 / configure 重置 / atlas 扩容 / 脏区过多合并整图
        QSGTexture *fresh = window->createTextureFromImage(atlasImage);
        if (!fresh) return;
        if (m_atlasTexture) m_atlasTexture->deleteLater();
        m_atlasTexture = fresh;
        m_pendingAtlasPatches.clear();
        m_atlasPatchesPending = false;
        markGlyphMaterialsDirty();
        m_atlasVersion = atlasVersion;
        return;
    }
    if (!atlasPatches.isEmpty() && m_atlasTexture) {
        // 增量补丁：只把变化的小子图排队给 shader updateSampledImage 上传
        if (m_atlasPatchesPending) {
            m_pendingAtlasPatches += atlasPatches;
        } else {
            m_pendingAtlasPatches = atlasPatches;
            m_atlasPatchesPending = true;
        }
        markGlyphMaterialsDirty();
        m_atlasVersion = atlasVersion;
    }
}

qsizetype TerminalFrameNode::buildCellGeometry(QSGGeometryNode *node,
                                               const QVector<TerminalCellInstance> &instances,
                                               qsizetype start, qsizetype count, float invDpr) {
    const qsizetype total = instances.size();
    const qsizetype begin = std::clamp<qsizetype>(start, 0, total);
    const qsizetype instanceCount = std::clamp<qsizetype>(count, 0, total - begin);
    const int vertexCount = static_cast<int>(instanceCount) * 6;
    // 空集必须保留退化占位几何（6 个重合顶点 = 0 面积，光栅化不产出像素）：
    // 0 顶点的 QSGGeometry 会被 Qt Quick 批处理移出批次，之后同一节点从
    // 0 增回 N 顶点时 DirtyGeometry 不会让它重回渲染——表现为光标在第一次
    // 灭半周期后永久消失（overlay 帧数据正确但屏幕不再出现光标）。
    const int storageCount = vertexCount > 0 ? vertexCount : 6;
    QSGGeometry *geometry = node->geometry();
    if (!geometry) {
        // 首次创建（QSGGeometry 交给节点释放）。DrawTriangles：
        // 批渲染器对 TriangleStrip 的合批处理在本机实证不可靠（只出首 quad），
        // 三角列表无歧义
        auto fresh = std::make_unique<QSGGeometry>(cellAttributeSet(), 0);
        fresh->setDrawingMode(QSGGeometry::DrawTriangles);
        geometry = fresh.release();
        node->setGeometry(geometry);
    }
    if (geometry->vertexCount() != storageCount) {
        // 复用同一几何对象、只调整容量（不替换指针）；顶点数变化由
        // markVertexDataDirty + DirtyGeometry 驱动重传。
        geometry->allocate(storageCount);
    }
    // 顶点数据脏标记必须无条件打：节点级 DirtyGeometry 只触发批重建，
    // GPU 缓冲重传由 markVertexDataDirty 驱动——漏标则 GPU 一直用旧缓冲
    //（实证：首帧 6 顶点被后续 54 顶点几何复用，越界钳制成全屏重复）
    geometry->markVertexDataDirty();

    // 实例 → 6 顶点展开（两三角形）。设备像素 ÷ dpr 落 item 逻辑坐标
    //（QSG 顶点 = item 本地坐标，矩阵由场景图供给）
    CellVertex *vertices = static_cast<CellVertex *>(geometry->vertexData());
    if (instanceCount == 0) {
        for (int i = 0; i < 6; ++i) vertices[i] = CellVertex{};
        node->markDirty(QSGNode::DirtyGeometry);
        return 0;
    }
    for (qsizetype i = 0; i < instanceCount; ++i) {
        const TerminalCellInstance &inst = instances[begin + i];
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
        v[0] = {x, y, u0, v0, {fgr[0], fgr[1], fgr[2], fgr[3]}, {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[1] = {x1, y, u1, v0, {fgr[0], fgr[1], fgr[2], fgr[3]}, {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[2] = {x, y1, u0, v1, {fgr[0], fgr[1], fgr[2], fgr[3]}, {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[3] = {x, y1, u0, v1, {fgr[0], fgr[1], fgr[2], fgr[3]}, {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[4] = {x1, y, u1, v0, {fgr[0], fgr[1], fgr[2], fgr[3]}, {bgr[0], bgr[1], bgr[2], bgr[3]}};
        v[5] = {x1, y1, u1, v1, {fgr[0], fgr[1], fgr[2], fgr[3]}, {bgr[0], bgr[1], bgr[2], bgr[3]}};
    }
    node->markDirty(QSGNode::DirtyGeometry);
    return instanceCount * 6;
}

void TerminalFrameNode::setFrame(const TerminalFrameData &frame, QQuickWindow *window,
                                 const QSizeF &itemPx, qreal dpr, const QImage &atlasImage,
                                 quint64 atlasVersion,
                                 const QVector<TerminalAtlasPatch> &atlasPatches) {
    ensureNodes();
    const int desiredBands =
        frame.gridBands.isEmpty() ? 1 : static_cast<int>(frame.gridBands.size());
    const bool bandsRecreated = ensureGridBands(desiredBands);
    syncAtlasTexture(window, atlasImage, atlasVersion, atlasPatches);

    if (dpr <= 0.0) dpr = 1.0;
    const float invDpr = static_cast<float>(1.0 / dpr);
    const QColor bgColor = frame.bgColor.isValid() ? frame.bgColor : QColor(0, 0, 0);
    const bool layoutChanged = !m_hasFrame || dpr != m_lastDpr || bandsRecreated;
    const bool gridOverallChanged = layoutChanged || frame.gridSignature != m_gridSignature;
    const bool overlayDirty = layoutChanged || frame.overlaySignature != m_overlaySignature;

    // 整幅背景 quad（取代 QRhi 路径的 clear color，覆盖 item 全区含网格
    // 折算的零头）独立成节点；背景必须独立成节点：与 cells 同批时，
    //「首 quad 覆盖全 item」在深度启用路径上会吞掉后续 quad（合批渲染器
    // 的边界优化分支，本机 GL 实证）
    if (!m_hasBackdrop || layoutChanged || itemPx != m_lastItemPx || bgColor != m_lastBgColor) {
        TerminalCellInstance backdrop;
        backdrop.w = static_cast<float>(itemPx.width() * dpr);
        backdrop.h = static_cast<float>(itemPx.height() * dpr);
        backdrop.bg[0] = bgColor.redF();
        backdrop.bg[1] = bgColor.greenF();
        backdrop.bg[2] = bgColor.blueF();
        backdrop.bg[3] = 1.0f;
        const QVector<TerminalCellInstance> backdropCells{backdrop};
        buildCellGeometry(m_backdropNode, backdropCells, 0, 1, invDpr);
        ++m_stats.backdropBuilds;
    }

    // 主网格：按行带做内容指纹比对；仅重建签名变化的带（局部更新）
    if (gridOverallChanged) {
        bool anyBand = false;
        quint64 sumBg = 0;
        quint64 sumGlyph = 0;
        for (size_t i = 0; i < m_gridBands.size(); ++i) {
            TerminalFrameData::GridBand band;
            if (std::cmp_less(i, frame.gridBands.size())) {
                band = frame.gridBands[static_cast<qsizetype>(i)];
            } else {
                band.bgStart = 0;
                band.bgCount = frame.bgInstances.size();
                band.glyphStart = 0;
                band.glyphCount = frame.glyphInstances.size();
                band.signature = frame.gridSignature;
            }
            GridBandNodeState &state = m_gridBands[i];
            if (layoutChanged || band.signature != state.signature) {
                const qsizetype bgVerts = buildCellGeometry(state.bgNode.get(), frame.bgInstances,
                                                            band.bgStart, band.bgCount, invDpr);
                const qsizetype glyphVerts =
                    buildCellGeometry(state.glyphNode.get(), frame.glyphInstances, band.glyphStart,
                                      band.glyphCount, invDpr);
                state.signature = band.signature;
                state.bgVertices = static_cast<quint64>(bgVerts);
                state.glyphVertices = static_cast<quint64>(glyphVerts);
                anyBand = true;
                ++m_stats.bandRebuilds;
            }
            sumBg += state.bgVertices;
            sumGlyph += state.glyphVertices;
        }
        m_stats.bgVertices = sumBg;
        m_stats.glyphVertices = sumGlyph;
        if (anyBand) ++m_stats.gridBuilds;
        m_gridSignature = frame.gridSignature;
    }
    m_stats.gridBands = static_cast<quint64>(m_gridBands.size());

    // overlay：独立小几何（光标混色/实体/字形），主网格不动
    if (overlayDirty) {
        const qsizetype tintVerts = buildCellGeometry(m_cursorTintNode, frame.cursorTintInstances,
                                                      0, frame.cursorTintInstances.size(), invDpr);
        const qsizetype overlayBgVerts = buildCellGeometry(
            m_overlayBgNode, frame.overlayBgInstances, 0, frame.overlayBgInstances.size(), invDpr);
        const qsizetype overlayGlyphVerts =
            buildCellGeometry(m_overlayGlyphNode, frame.overlayGlyphInstances, 0,
                              frame.overlayGlyphInstances.size(), invDpr);
        m_stats.cursorTintVertices = static_cast<quint64>(tintVerts);
        m_stats.overlayBgVertices = static_cast<quint64>(overlayBgVerts);
        m_stats.overlayGlyphVertices = static_cast<quint64>(overlayGlyphVerts);
        ++m_stats.overlayBuilds;
        m_overlaySignature = frame.overlaySignature;
    }

    m_hasFrame = true;
    m_hasBackdrop = true;
    m_lastDpr = dpr;
    m_lastItemPx = itemPx;
    m_lastBgColor = bgColor;
}
