#pragma once

#include <QtQuick/QSGNode>

#include <QColor>
#include <QImage>
#include <memory>
#include <QRect>
#include <QSize>
#include <QVector>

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
struct TerminalCellInstance
{
    float x = 0;         // quad 左上角 x（设备像素）
    float y = 0;         // quad 左上角 y（设备像素，向下为正）
    float w = 0;         // quad 宽（宽字符 = 2 格）
    float h = 0;         // quad 高
    float u0 = 0;        // atlas UV 左上（归一化）
    float v0 = 0;
    float u1 = 0;        // atlas UV 右下
    float v1 = 0;
    float fg[4] = {0, 0, 0, 1};  // 前景（字形趟 tint；alpha 0 = 无字形）
    float bg[4] = {0, 0, 0, 1};  // 背景（背景趟实心填充）
};
static_assert(sizeof(TerminalCellInstance) == 64, "实例布局与展开逻辑约定必须一致");

// 一帧快照：由 buildTerminalFrame 从 GhosttyRenderState 读出（GUI 线程、
// updatePolish 期），此后与 vt 状态、GlyphAtlas 都解耦——渲染线程在
// updatePaintNode 只收这份不可变数据（GUI 阻塞期读安全）。
struct TerminalFrameData
{
    int cols = 0;
    int rows = 0;
    QSize cellPx;            // 单格像素尺寸（设备像素）
    QColor bgColor;          // 终端默认背景（整幅背景 quad 的填充色）
    QColor fgColor;          // 终端默认前景（缺省字形色）
    struct Cursor {
        bool visible = false;
        bool inViewport = false;
        int x = 0;           // 光标列（viewport 格坐标）
        int y = 0;
        bool wideTail = false; // 光标停在宽字符尾格（光标块实际横跨头尾两格）
        bool blinking = false; // vt 模式要求闪烁（CSI ?12h / DECSCUSR blink 位）
        GhosttyTerminalCursorStyle style = GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK; // DECSCUSR 样式
    };
    Cursor cursor;
    QColor cursorColor;      // 光标填充色（无显式光标色时 = fgColor）
    QVector<TerminalCellInstance> instances;
};

// IME preedit overlay 描述（PR4b，§6.4）：组合中文本在光标处叠画，不进
// vt 状态。文本由 TerminalItem（GUI 线程）持有，建帧时传入；坐标是光标
// 所在 cell（viewport 格坐标），preedit 从该格起横排铺开。
struct TerminalPreedit
{
    bool visible = false;
    int cursorX = 0;
    int cursorY = 0;
    QString text;
    int cursorPos = 0; // preedit 光标字符下标（caret 位置；默认 0/末尾由调用方给）
};

// 建帧时的调用方附加状态（默认值即「无 preedit、无内缩、闪烁相位可见」
// ——既有直调点零改动）
struct TerminalFrameOptions
{
    TerminalPreedit preedit;
    bool cursorBlinkOn = true; // blinking 光标的当前相位；false = 半周期 off，
                               // 光标整体隐藏（TerminalItem 的 500ms 计时器）
    // 网格相对 item 左上角的内缩 padding（设备像素，TerminalItem 按 DPR
    // 折算）。帧内所有实例坐标（格子/光标 quad/preedit overlay/选区反色）
    // 都以「格原点 = padding」产出；整幅背景 quad 不在此列——TerminalFrameNode
    // 恒画满 item（底色满幅延伸到边）。默认 0 = 无内缩（session 级直调帧
    // 与既有测试的坐标语义不变）
    qreal paddingPx = 0;
    // 焦点/叠加层（对齐 opencode qt-rendering ref §5/§6）
    bool cursorFocused = true; // false = 空心描边 cursor（alpha 0.75）
    struct HoverLink
    {
        int row = 0;
        int startCol = 0;
        int endCol = 1; // exclusive
        QColor color;
    };
    QVector<HoverLink> hoverLinks;
    QColor findAccent = QColor(110, 90, 224);
};

// 从 render-state 快照构建一帧（含经 atlas 光栅化取得字形 UV——miss 时光栅化，
// 因此只许 GUI 线程调用：QFont/QTextLayout/QPainter 不是渲染线程安全的，
// Debug 构建入口有线程断言；行/格数据只在下一次 render_state_update 前有效，
// 读完即走）。state 为空或 atlas 未 configure 时返回 false。
bool buildTerminalFrame(const TerminalSnapshot &snapshot, GlyphAtlas *atlas,
                        TerminalFrameData *out,
                        const TerminalFrameOptions &options = {});
bool buildTerminalFrame(const std::shared_ptr<const TerminalSnapshot> &snapshot,
                        GlyphAtlas *atlas, TerminalFrameData *out,
                        const TerminalFrameOptions &options = {});
// 带 4 级行缓存（TerminalItem 路径）：按 RowStyleSig/槽位/滚动位移复用行实例，
// 仅重建变化行（光标块所在行旁路缓存以保证 0.42 混色语义）。
class TerminalRowCache;
bool buildTerminalFrame(const TerminalSnapshot &snapshot, GlyphAtlas *atlas,
                        TerminalFrameData *out, const TerminalFrameOptions &options,
                        TerminalRowCache *rowCache, uint64_t snapshotGeneration = 0);

// 光标样式 → 相对光标块原点的 quad 矩形列表（设备像素、格原点坐标系
// ——不含 padding 偏移，调用方按 TerminalFrameOptions::paddingPx 平移；
// 宽字符头尾合并成块）。
// BLOCK 走「整格背景反色」路径（复用格子实例，无独立 quad），返回空表；
// BAR = 左缘竖条、UNDERLINE = 底缘横条、BLOCK_HOLLOW = 四边描边（4 条）。
// 纯函数，headless 测试直接断言几何。
QVector<QRectF> terminalCursorQuads(const TerminalFrameData::Cursor &cursor,
                                    const QSize &cellPx);

// ---- render_test 最小复现辅助（仅测试链接；生产代码勿用）----
// 暴露顶点布局与背景材质的最小构造面，使 render_test 能在 TerminalFrameNode
// 之外以同款材质/几何做隔离诊断
struct TerminalTestVertex
{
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
//   * TerminalFrameNode（QSGNode 根）挂三个 QSGGeometryNode：整幅背景 +
//     背景趟（不透明材质）+ 字形趟（Blending 材质），提交顺序保证背景在下、
//     字形在上。
//   * QSG 公共 API 无 instancing：CPU 把每个 cell 实例展开为 6 个三角列表
//     顶点（pos2/uv2/fg4/bg4，48B）。dirty 策略 = FULL：每帧全量重建顶点
//     数据（网格 ≤ 数万顶点，两趟两个批，代价可控）。节点不携带跨帧差分
//     状态——屏幕恒等于最近一帧的函数，漏一次同步也不会粘住旧内容。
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
//     视觉与 QRhi 路径的 SrcAlpha 混合一致。
//   * v1 范围同前：光标 block/bar/underline/hollow + 闪烁相位、选区反色
//     高亮、preedit overlay；无下划线/删除线样式、无 kitty 图片。
class TerminalFrameNode final : public QSGNode
{
public:
    TerminalFrameNode();
    ~TerminalFrameNode() override;

    // 完整一帧（只在 updatePaintNode 调用——渲染线程、GUI 阻塞期：GUI 线程
    // 此刻不会改写 frame/atlasImage，只读访问安全）。frame 可为空帧（session
    // 未就绪）：只画整幅背景。
    //   itemPx：item 逻辑尺寸（整幅背景 quad 的尺寸输入）
    //   dpr：帧的设备像素 ÷ dpr = item 逻辑坐标（QSG 顶点坐标系）
    //   atlasImage / atlasVersion：atlas 快照与其代数（null = 尚无内容）
    void setFrame(const TerminalFrameData &frame, QQuickWindow *window,
                  const QSizeF &itemPx, qreal dpr, const QImage &atlasImage,
                  quint64 atlasVersion);

private:
    void ensureNodes();
    void syncAtlasTexture(QQuickWindow *window, const QImage &atlasImage,
                          quint64 atlasVersion);
    static void buildCellGeometry(QSGGeometryNode *node,
                                  const QVector<TerminalCellInstance> &instances,
                                  float invDpr);

    // 三子节点：整幅背景（取代 clear color）→ 背景趟 → 字形趟。
    // 背景必须独立成节点：与 cells 同批时，「首 quad 覆盖全 item」会触发
    // 合批渲染器的边界优化分支，吞掉后续所有 quad（本机 GL 实证）
    QSGGeometryNode *m_backdropNode = nullptr;
    QSGGeometryNode *m_bgNode = nullptr;
    QSGGeometryNode *m_glyphNode = nullptr;
    // 材质不被节点持有（OwnsMaterial 默认关）：由本类析构释放
    std::unique_ptr<QSGMaterial> m_backdropMaterial;
    std::unique_ptr<QSGMaterial> m_bgMaterial;
    std::unique_ptr<QSGMaterial> m_glyphMaterial;
    // atlas 纹理归本节点：代数变化即整幅重建，旧纹理 deleteLater（场景图
    // 线程删除语义）
    QSGTexture *m_atlasTexture = nullptr;
    quint64 m_atlasVersion = 0; // 上次见到的 atlas 代数
};
