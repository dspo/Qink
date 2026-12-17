#pragma once

#include <QColor>
#include <QImage>
#include <QRect>
#include <QSize>
#include <QVector>
#include <QtQuick/QSGNode>
#include <memory>
#include <vector>

#include "GhosttyVt.h"
#include "GlyphAtlas.h"
#include "Types.h"

class QQuickWindow;
class QSGGeometryNode;
class QSGMaterial;
class QSGTexture;

// ---- 帧数据（GUI 线程产出，渲染线程消费）----

// 每 cell 一个实例，64 字节定长。这是 CPU 侧的中间表示：TerminalFrameNode
// 把它展开成逐顶点数据（QSG 公共 API 无 instancing）。语义字段见
// shaders/terminal.vert 注释。
struct TerminalCellInstance {
    float x = 0;   // quad 左上角 x（设备像素）
    float y = 0;   // quad 左上角 y（设备像素，向下为正）
    float w = 0;   // quad 宽（宽字符 = 2 格）
    float h = 0;   // quad 高
    float u0 = 0;  // atlas UV 左上（归一化）
    float v0 = 0;
    float u1 = 0;  // atlas UV 右下
    float v1 = 0;
    float fg[4] = {0, 0, 0, 1};  // 前景（字形趟 tint；alpha 0 = 无字形）
    float bg[4] = {0, 0, 0, 1};  // 背景（背景趟实心填充）
};
static_assert(sizeof(TerminalCellInstance) == 64, "实例布局与展开逻辑约定必须一致");

// 一帧快照：由 buildTerminalFrame 从 GhosttyRenderState 读出（GUI 线程、
// updatePolish 期），此后与 vt 状态、GlyphAtlas 都解耦——渲染线程在
// updatePaintNode 只收这份不可变数据（GUI 阻塞期读安全）。
struct TerminalFrameData {
    int cols = 0;
    int rows = 0;
    QSize cellPx;    // 单格像素尺寸（设备像素）
    QColor bgColor;  // 终端默认背景（整幅背景 quad 的填充色）
    QColor fgColor;  // 终端默认前景（缺省字形色）
    struct Cursor {
        bool visible = false;
        bool inViewport = false;
        int x = 0;  // 光标列（viewport 格坐标）
        int y = 0;
        bool wideTail = false;  // 光标停在宽字符尾格（光标块实际横跨头尾两格）
        bool blinking = false;  // vt 模式要求闪烁（CSI ?12h / DECSCUSR blink 位）
        GhosttyTerminalCursorStyle style = GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK;  // DECSCUSR 样式
    };
    Cursor cursor;
    QColor cursorColor;  // 光标填充色（无显式光标色时 = fgColor）
    // 主网格几何（背景/字形分流，P0-1）：
    //   * bgInstances：只含非默认背景格、选区/背景段、装饰线、find 高亮
    //     （默认底色由整幅背景 quad 承担，默认格不再进背景趟）；
    //   * glyphInstances：只含字形；纯背景 quad 不再进字形趟。
    QVector<TerminalCellInstance> bgInstances;
    QVector<TerminalCellInstance> glyphInstances;
    // overlay 几何（P0-2，独立小节点，不随主网格全量重建/上传）：
    //   * cursorTintInstances：block 光标 42% 混色（背景之上、字形之下，
    //     半透明材质）；
    //   * overlayBgInstances：实体叠加层（bar/underline/hollow 光标、
    //     marks 圆点、hover 下划线、preedit 擦除底/下划线/caret）；
    //   * overlayGlyphInstances：preedit 字形（在实体叠加层与主字形之上）。
    QVector<TerminalCellInstance> cursorTintInstances;
    QVector<TerminalCellInstance> overlayBgInstances;
    QVector<TerminalCellInstance> overlayGlyphInstances;
    // 主网格按行带（每带 kGridBandRows 行）切分：实例仍按行顺序连续存放
    // 在 bgInstances/glyphInstances，gridBands 记录每带区间与内容指纹；渲染
    // 节点每带独立几何，单行输出只重建/重传对应带。
    static constexpr int kGridBandRows = 8;
    struct GridBand {
        qsizetype bgStart = 0;
        qsizetype bgCount = 0;
        qsizetype glyphStart = 0;
        qsizetype glyphCount = 0;
        quint64 signature = 0;
    };
    QVector<GridBand> gridBands;
    // 内容指纹：主网格与 overlay 各自独立。渲染线程只在对应指纹变化时
    // 重建/重传该组几何（光标闪烁/hover/marks/preedit 不触碰主网格）。
    quint64 gridSignature = 0;
    quint64 overlaySignature = 0;
};

// atlas 增量上传补丁（GUI 线程裁剪出的脏子图；渲染线程经 QRhi
// uploadTexture 更新既有纹理，不整幅重建纹理）。
struct TerminalAtlasPatch {
    QRect rect;
    QImage image;
};

// IME preedit overlay 描述（PR4b，§6.4）：组合中文本在光标处叠画，不进
// vt 状态。文本由 TerminalItem（GUI 线程）持有，建帧时传入；坐标是光标
// 所在 cell（viewport 格坐标），preedit 从该格起横排铺开。
struct TerminalPreedit {
    bool visible = false;
    int cursorX = 0;
    int cursorY = 0;
    QString text;
    int cursorPos = 0;  // preedit 光标字符下标（caret 位置；默认 0/末尾由调用方给）
};

// 建帧时的调用方附加状态（默认值即「无 preedit、无内缩、闪烁相位可见」
// ——既有直调点零改动）
struct TerminalFrameOptions {
    TerminalPreedit preedit;
    bool cursorBlinkOn = true;  // blinking 光标的当前相位；false = 半周期 off，
                                // 光标整体隐藏（TerminalItem 的 500ms 计时器）
    // 网格相对 item 左上角的内缩 padding（设备像素，TerminalItem 按 DPR
    // 折算）。帧内所有实例坐标（格子/光标 quad/preedit overlay/选区反色）
    // 都以「格原点 = padding」产出；整幅背景 quad 不在此列——TerminalFrameNode
    // 恒画满 item（底色满幅延伸到边）。默认 0 = 无内缩（session 级直调帧
    // 与既有测试的坐标语义不变）
    qreal paddingPx = 0;
    // 设备像素比：hover 下划线等叠加层按「逻辑 1px」折算到帧内设备像素坐标
    //（帧内 cells/overlay 全用设备像素；缺省 1.0 兼容 headless 直调）。
    qreal devicePixelRatio = 1.0;
    // 焦点/叠加层（对齐 opencode qt-rendering ref §5/§6）
    bool cursorFocused = true;  // false = 空心描边 cursor（alpha 0.75）
    struct HoverLink {
        int row = 0;
        int startCol = 0;
        int endCol = 1;  // exclusive
        QColor color;
    };
    QVector<HoverLink> hoverLinks;
    QColor findAccent = QColor(110, 90, 224);
};

// 从 render-state 快照构建一帧（含经 atlas 光栅化取得字形 UV——miss 时光栅化，
// 因此只许 GUI 线程调用：QFont/QTextLayout/QPainter 不是渲染线程安全的，
// Debug 构建入口有线程断言；行/格数据只在下一次 render_state_update 前有效，
// 读完即走）。state 为空或 atlas 未 configure 时返回 false。
bool buildTerminalFrame(const TerminalSnapshot &snapshot, GlyphAtlas *atlas, TerminalFrameData *out,
                        const TerminalFrameOptions &options = {});
bool buildTerminalFrame(const std::shared_ptr<const TerminalSnapshot> &snapshot, GlyphAtlas *atlas,
                        TerminalFrameData *out, const TerminalFrameOptions &options = {});
// 带 4 级行缓存（TerminalItem 路径）：按 RowStyleSig/槽位/滚动位移复用行实例，
// 仅重建变化行（P0：背景/字形分流；block 光标 42% 混色已移到 overlay 混色层，
// 光标所在行不再旁路缓存）。
class TerminalRowCache;
bool buildTerminalFrame(const TerminalSnapshot &snapshot, GlyphAtlas *atlas, TerminalFrameData *out,
                        const TerminalFrameOptions &options, TerminalRowCache *rowCache,
                        uint64_t snapshotGeneration = 0);

// 光标样式 → 相对光标块原点的 quad 矩形列表（设备像素、格原点坐标系
// ——不含 padding 偏移，调用方按 TerminalFrameOptions::paddingPx 平移；
// 宽字符头尾合并成块）。
// BLOCK 返回空表——聚焦 block 的 42% 整格混色走独立 cursorTint 半透明层；
// BAR = 左缘竖条、UNDERLINE = 底缘横条、BLOCK_HOLLOW = 四边描边（4 条）。
// 纯函数，headless 测试直接断言几何。
QVector<QRectF> terminalCursorQuads(const TerminalFrameData::Cursor &cursor, const QSize &cellPx);

// ---- render_test 最小复现辅助（仅测试链接；生产代码勿用）----
// 暴露顶点布局与背景材质的最小构造面，使 render_test 能在 TerminalFrameNode
// 之外以同款材质/几何做隔离诊断
struct TerminalTestVertex {
    float x, y;
    float u, v;
    float fg[4];
    float bg[4];
};
Q_QUICK_EXPORT const QSGGeometry::AttributeSet &terminalCellAttributeSet();
// 背景材质工厂（测试诊断用；调用方拥有返回值）
Q_QUICK_EXPORT QSGMaterial *terminalCreateBgMaterial();

// 渲染器（渲染核心迁移公共 Scene Graph API，docs/terminal-architecture.md
// §6.1/§6.3——GuiPrivate 归零）：
//   * TerminalFrameNode（QSGNode 根）：整幅背景 + 主网格按行带（每带 bg/glyph
//     一对节点，不透明/Blending）+ block 光标混色趟（半透明）+ overlay 实体趟
//     （不透明）+ overlay 字形趟（Blending），提交顺序保证背景在下、字形在
//     光标混色之上、overlay 在最上。
//   * QSG 公共 API 无 instancing：CPU 把每个实例展开为 6 个三角列表顶点
//     （pos2/uv2/fg4/bg4，48B）。背景/字形分流后默认底色格只产字形实例、
//     纯背景/装饰只产背景实例（默认底不再整屏 overdraw，不再同一实例双趟
//     上传）。主网格与 overlay 各自带内容指纹：overlay 变化（光标闪烁、
//     hover、marks、preedit）只重建 overlay 小几何，主网格不重建不重传。
//     节点不携带跨帧状态——屏幕恒等于最近一帧的函数，漏一次同步也不会粘住
//     旧内容。
//   * 线程契约（纯函数化的核心）：帧与 atlas 快照由 GUI 线程在 updatePolish
//     产出（TerminalItem::rebuildFrame），setFrame 只在 updatePaintNode
//     （渲染线程、GUI 阻塞期）收值——不碰 vt 快照、不碰 GlyphAtlas、不启停
//     计时器。真实窗口下 updatePaintNode 是渲染线程（Qt 文档契约），这些
//     事在那里做是越界的。
//   * atlas 纹理：atlasImage 是建帧当刻的 atlas 位图快照（QImage 写时复制，
//     与 frame 的 UV 同代），atlasVersion 变化即整幅重建纹理
//     （createTextureFromImage；公共 API 没有子图更新面）。全量上传代价
//     有界（atlas ≤ 数 MB，仅在键入造成 rasterize 的帧发生），见 §6.3 的
//     权衡记录。
//   * 坐标系：帧数据是设备像素（y 向下），÷ dpr 折成 item 逻辑坐标再进
//     QSGGeometry（QSG 顶点是 item 本地坐标）；整幅背景 quad 取代 QRhi
//     路径的 clear color（视觉等价：原 clear 覆盖的目标区即 item 全区）。
//     dpr 由调用方传入（建帧折算用的那一个），不在渲染线程回读窗口属性。
//   * blending：字形趟按场景图约定输出 premultiplied alpha（着色器内 rgb×a），
//     视觉与 QRhi 路径的 SrcAlpha 混合一致；block 光标混色走独立半透明趟。
//   * v1 范围同前：光标 block/bar/underline/hollow + 闪烁相位、选区反色
//     高亮、preedit overlay；无下划线/删除线样式、无 kitty 图片。
class TerminalFrameNode final : public QSGNode {
public:
    struct Stats {
        quint64 backdropBuilds = 0;  // 整幅背景 quad 重建次数
        quint64 gridBuilds = 0;      // 主网格（背景/字形）同步且至少一带重建次数
        quint64 bandRebuilds = 0;    // 主网格行带几何重建总次数（局部更新观测）
        quint64 overlayBuilds = 0;   // overlay（混色/实体/字形）几何重建次数
        quint64 gridBands = 0;       // 当前主网格行带数
        quint64 bgVertices = 0;      // 以下为最近一次构建后的顶点数
        quint64 glyphVertices = 0;
        quint64 cursorTintVertices = 0;
        quint64 overlayBgVertices = 0;
        quint64 overlayGlyphVertices = 0;
    };

    TerminalFrameNode();
    ~TerminalFrameNode() override;

    // 完整一帧（只在 updatePaintNode 调用——渲染线程、GUI 阻塞期：GUI 线程
    // 此刻不会改写 frame/atlasImage，只读访问安全）。frame 可为空帧（session
    // 未就绪）：只画整幅背景。
    //   itemPx：item 逻辑尺寸（整幅背景 quad 的尺寸输入）
    //   dpr：帧的设备像素 ÷ dpr = item 逻辑坐标（QSG 顶点坐标系）
    //   atlasImage / atlasVersion：atlas 快照与其代数（null = 尚无内容）
    //   frame 的 gridSignature/overlaySignature 与上次相同则跳过对应几何
    //   重建（overlay-only 更新不触碰主网格几何与 GPU 顶点缓冲）。
    void setFrame(const TerminalFrameData &frame, QQuickWindow *window, const QSizeF &itemPx,
                  qreal dpr, const QImage &atlasImage, quint64 atlasVersion,
                  const QVector<TerminalAtlasPatch> &atlasPatches = {});
    Stats stats() const { return m_stats; }

private:
    void ensureNodes();
    // 行带节点按数量增删（行数变化时）；返回是否重建了节点集合。
    bool ensureGridBands(int count);
    void clearGridBands();
    void syncAtlasTexture(QQuickWindow *window, const QImage &atlasImage, quint64 atlasVersion,
                          const QVector<TerminalAtlasPatch> &atlasPatches);
    static qsizetype buildCellGeometry(QSGGeometryNode *node,
                                       const QVector<TerminalCellInstance> &instances,
                                       qsizetype start, qsizetype count, float invDpr);

    struct GridBandNodeState {
        // 声明顺序保证析构先删节点再释放材质（QSGMaterial 每节点一份实例）
        std::unique_ptr<QSGMaterial> bgMaterial;
        std::unique_ptr<QSGMaterial> glyphMaterial;
        std::unique_ptr<QSGGeometryNode> bgNode;
        std::unique_ptr<QSGGeometryNode> glyphNode;
        quint64 signature = 0;
        quint64 bgVertices = 0;
        quint64 glyphVertices = 0;
    };

    // 子节点提交顺序：整幅背景（取代 clear color）→ 主背景行带（按带序）→
    // block 光标混色趟 → 主字形行带（按带序）→ overlay 实体趟 → overlay
    // 字形趟。背景必须独立成节点：与 cells 同批时，「首 quad 覆盖全 item」
    // 会触发合批渲染器的边界优化分支，吞掉后续所有 quad（本机 GL 实证）
    QSGGeometryNode *m_backdropNode = nullptr;
    QSGGeometryNode *m_cursorTintNode = nullptr;
    QSGGeometryNode *m_overlayBgNode = nullptr;
    QSGGeometryNode *m_overlayGlyphNode = nullptr;
    // 材质不被节点持有（OwnsMaterial 默认关）：由本类析构释放
    std::unique_ptr<QSGMaterial> m_backdropMaterial;
    std::unique_ptr<QSGMaterial> m_cursorTintMaterial;
    std::unique_ptr<QSGMaterial> m_overlayBgMaterial;
    std::unique_ptr<QSGMaterial> m_overlayGlyphMaterial;
    std::vector<GridBandNodeState> m_gridBands;
    // atlas 纹理归本节点：整幅重建时旧纹理 deleteLater；增量补丁经 shader
    // 的 updateSampledImage 用 QRhiResourceUpdateBatch 上传子区域。
    QSGTexture *m_atlasTexture = nullptr;
    quint64 m_atlasVersion = 0;  // 上次见到的 atlas 代数
    QVector<TerminalAtlasPatch> m_pendingAtlasPatches;
    bool m_atlasPatchesPending = false;
    // 变更判定输入（句柄/指纹，不持有帧实例缓冲）
    bool m_hasFrame = false;
    bool m_hasBackdrop = false;
    quint64 m_gridSignature = 0;
    quint64 m_overlaySignature = 0;
    qreal m_lastDpr = 1.0;
    QSizeF m_lastItemPx;
    QColor m_lastBgColor;
    Stats m_stats;
};
