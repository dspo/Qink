#pragma once

#include <QtQuick/QQuickRhiItem>

#include <QColor>
#include <QMatrix4x4>
#include <QRect>
#include <QSize>
#include <QVector>

#include <memory>

#include "GlyphAtlas.h"
#include <ghostty/vt/render.h>

class QRhi;
class QRhiBuffer;
class QRhiCommandBuffer;
class QRhiGraphicsPipeline;
class QRhiRenderTarget;
class QRhiSampler;
class QRhiShaderResourceBindings;
class QRhiTexture;

// ---- 帧数据（GUI 线程产出，渲染线程/直接 QRhi 消费）----

// 每 cell 一个实例，64 字节定长。顶点输入布局见 shaders/terminal.vert：
//   binding 0（PerVertex）：aPos          Float2, offset 0
//   binding 1（PerInstance，stepRate 1）：
//     aInstPos Float2 offset 0 / aInstSize Float2 offset 8
//     aInstUv  Float4 offset 16 / aInstFg Float4 offset 32 / aInstBg Float4 offset 48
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
static_assert(sizeof(TerminalCellInstance) == 64, "实例布局与 shaders/terminal.vert 顶点输入偏移必须一致");

// 一帧快照：由 buildTerminalFrame 从 GhosttyRenderState 读出（GUI 线程、
// synchronize 期），此后与 vt 状态解耦，可安全在渲染线程/直接 QRhi 消费。
struct TerminalFrameData
{
    int cols = 0;
    int rows = 0;
    QSize cellPx;            // 单格像素尺寸（设备像素）
    QColor bgColor;          // 终端默认背景（clear color）
    QColor fgColor;          // 终端默认前景（缺省字形色）
    struct Cursor {
        bool visible = false;
        bool inViewport = false;
        int x = 0;           // 光标列（viewport 格坐标）
        int y = 0;
        bool wideTail = false; // 光标停在宽字符尾格（光标块实际横跨头尾两格）
        bool blinking = false; // vt 模式要求闪烁（CSI ?12h / DECSCUSR blink 位）
        GhosttyCursorStyle style = GHOSTTY_CURSOR_STYLE_BLOCK; // DECSCUSR 样式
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
};

// 建帧时的调用方附加状态（默认值即「无 preedit、闪烁相位可见」——既有
// 调用点零改动）
struct TerminalFrameOptions
{
    TerminalPreedit preedit;
    bool cursorBlinkOn = true; // blinking 光标的当前相位；false = 半周期 off，
                               // 光标整体隐藏（TerminalItem 的 500ms 计时器）
};

// 从 render-state 快照构建一帧（含经 atlas 光栅化取得字形 UV——miss 时光栅化，
// 因此必须在 GUI 线程调用；行/格数据只在下一次 render_state_update 前有效，
// 读完即走）。state 为空或 atlas 未 configure 时返回 false。
bool buildTerminalFrame(GhosttyRenderState state, GlyphAtlas *atlas,
                        TerminalFrameData *out,
                        const TerminalFrameOptions &options = {});

// 光标样式 → 相对光标块原点的 quad 矩形列表（设备像素；宽字符头尾合并成块）。
// BLOCK 走「整格背景反色」路径（复用格子实例，无独立 quad），返回空表；
// BAR = 左缘竖条、UNDERLINE = 底缘横条、BLOCK_HOLLOW = 四边描边（4 条）。
// 纯函数，headless 测试直接断言几何。
QVector<QRectF> terminalCursorQuads(const TerminalFrameData::Cursor &cursor,
                                    const QSize &cellPx);

// 渲染器（PR4a 渲染核心 + PR4b 输入与视觉，docs/terminal-architecture.md §6.1）：
//   * QQuickRhiItemRenderer 子类——框架路径：synchronize（GUI 阻塞期）从
//     TerminalItem 读快照建帧（携带 preedit overlay 与闪烁相位）+ 收 atlas
//     增量，render 在渲染线程两趟实例化 draw（背景不透明趟 + 字形 blending 趟）。
//   * 同时暴露解耦 draw 核心 prepareForTarget + drawFrame（接收显式 QRhi /
//     QRhiCommandBuffer / QRhiRenderTarget + 帧数据）——headless 测试绕过
//     QML 窗口直接驱动并读回像素，不依赖 QQuickRhiItem。
//   * dirty 策略 v1 = FULL：每次 synchronize 全量重建实例缓冲（PARTIAL 的
//     逐行增量留后续，接口面 render-state 已给 row dirty/next_dirty）。
//   * QRhi 半私有：链接 Qt6::GuiPrivate、include <rhi/qrhi.h>；本类与其
//     shader 是唯一直接触点，隔离在 terminal 子目录（§6.3）。
//   * v1 范围：光标 block/bar/underline/hollow + 闪烁相位、选区反色高亮、
//     preedit overlay；无下划线/删除线样式、无 kitty 图片。
class TerminalRenderer final : public QQuickRhiItemRenderer
{
public:
    // 构造/析构都落 cpp：成员里有 QRhi 前置声明类型的 unique_ptr，内联的
    // 特殊成员函数会在头文件实例化删除器（要求完整类型）
    TerminalRenderer();
    ~TerminalRenderer() override;

    // ---- 解耦 draw 核心（headless 测试与 QQuickRhiItem 框架共用）----

    // 帧消费方拿到的 atlas（框架路径由 synchronize 设置；headless 直接 set）
    void setAtlas(GlyphAtlas *atlas) { m_atlas = atlas; }

    // RHI / render target 变更时重建整族 GPU 资源（幂等）
    void prepareForTarget(QRhi *rhi, QRhiRenderTarget *rt);

    // 完整一帧：atlas/实例/均匀缓冲上传 → beginPass（clear = 帧背景色）→
    // 背景趟 → 字形趟 → endPass。headless 直接调；框架路径 render() 转发。
    void drawFrame(QRhi *rhi, QRhiCommandBuffer *cb, QRhiRenderTarget *rt,
                   const TerminalFrameData &frame);

    // 收 atlas 增量（脏区子图拷贝，拷贝发生在调用线程）。必须在 GUI 线程
    // 被阻塞的窗口（synchronize 或 headless 主线程）调用——QImage/QFont
    // 契约。render() 侧只消费已收集的拷贝，不碰 atlas 本体。
    void collectAtlasUpdates();

    // 框架路径：由 synchronize 填帧（headless 路径测试自建帧后直接 drawFrame）
    void setFrame(TerminalFrameData frame);

protected:
    void initialize(QRhiCommandBuffer *cb) override;
    void synchronize(QQuickRhiItem *item) override;
    void render(QRhiCommandBuffer *cb) override;

private:
    void releaseGpuResources();
    void ensureGpuResources();
    bool syncAtlasTexture();     // atlas 扩容 → 纹理重建 + srb 重建
    void rebuildShaderResourceBindings();
    void appendAtlasUploads(class QRhiResourceUpdateBatch *batch);
    bool ensureInstanceCapacity(qsizetype instanceCount);
    static QMatrix4x4 frameMvp(const QSize &pixelSize, QRhi *rhi);

    GlyphAtlas *m_atlas = nullptr;
    TerminalFrameData m_frame;
    bool m_hasFrame = false;

    // GPU 资源全部跟随 (m_rhi, m_rt) 对；任一变化即整体重建（v1 简单可靠）
    QRhi *m_rhi = nullptr;
    QRhiRenderTarget *m_rt = nullptr;
    std::unique_ptr<QRhiBuffer> m_quadVbuf;
    bool m_quadUploaded = false;
    std::unique_ptr<QRhiBuffer> m_ubuf;
    std::unique_ptr<QRhiBuffer> m_instanceVbuf;
    qsizetype m_instanceCapacity = 0;
    std::unique_ptr<QRhiSampler> m_sampler;
    std::unique_ptr<QRhiTexture> m_atlasTexture;
    bool m_atlasTextureNeedsFullUpload = false;
    std::unique_ptr<QRhiShaderResourceBindings> m_bgSrb;
    std::unique_ptr<QRhiShaderResourceBindings> m_glyphSrb;
    std::unique_ptr<QRhiGraphicsPipeline> m_bgPipeline;
    std::unique_ptr<QRhiGraphicsPipeline> m_glyphPipeline;
    QList<GlyphAtlas::Region> m_pendingAtlasUploads;
    quint64 m_atlasVersion = 0;
};
