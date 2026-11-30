// render_test：渲染核心 headless 像素回归（PR4a + PR4b，
// docs/terminal-architecture.md §11 PR4、§12）。纯离屏，绝不打开桌面窗口：
//   * 进程级兜底：QT_QPA_PLATFORM 未显式指定时强制 offscreen。
//   * 路径 A（主验，不依赖 QML 窗口）：TerminalSession（真 Pty + printf 夹具）
//     → buildTerminalFrame 建帧 → 自建 QRhi（macOS 默认 Metal，其余 OpenGL）
//     + QRhiTextureRenderTarget → TerminalRenderer::drawFrame（与 QQuickRhiItem
//     路径同一份 draw 核心）→ beginOffscreenFrame 保证读回在帧末就绪 →
//     QRhiReadbackResult 读回像素断言（背景精确、字形墨水、光标块、sendKey
//     退格、CJK 双格；PR4b 追加：选区反色高亮、复制粘贴闭环、选区手势、
//     鼠标 SGR 编码闭环、视口滚动、光标 bar/underline/blink 相位、preedit
//     overlay 墨水）。
//   * PR4b 纯逻辑组：光标样式 quad 几何（terminalCursorQuads）、standalone
//     item 的 ImCursorRectangle / ImHints / 闪烁半周期翻转。
//   * 路径 B（窗口链路）：QQuickWindow 直挂 TerminalItem（覆盖 createRenderer
//     / synchronize / render 框架路径）→ grabWindow() 读回同一组像素断言。
// 逐条 PASS/FAIL，任一失败退出码非 0。后端可用环境变量覆盖：
//   STEER_RENDER_TEST_BACKEND = metal | opengl | null（默认按平台选）
//   STEER_RENDER_TEST_SKIP_WINDOW = 1（跳过路径 B，用于纯 headless CI）
#include "GlyphAtlas.h"
#include "TerminalItem.h"
#include "TerminalRenderer.h"
#include "TerminalSession.h"

#include <QColor>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFontDatabase>
#include <QGuiApplication>
#include <QImage>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QPainter>
#include <QQuickWindow>
#include <QStringList>
#include <QTextLayout>
#include <QThread>
#include <QTimer>

#include <rhi/qrhi.h>
#include <rhi/qrhi_platform.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <memory>

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;
constexpr int kWaitTimeoutMs = 20 * 1000;

int g_failures = 0;

void check(bool ok, const char *name, const QString &detail = {})
{
    if (ok) {
        std::printf("PASS %s\n", name);
        return;
    }
    ++g_failures;
    const QByteArray detailBytes = detail.toUtf8();
    if (detailBytes.isEmpty())
        std::printf("FAIL %s\n", name);
    else
        std::printf("FAIL %s（%s）\n", name, detailBytes.constData());
}

// render-state 快照读成文本行（一次性读完即走；同 session_test 的读法）
QStringList readRows(GhosttyRenderState state)
{
    QStringList rows;
    GhosttyRenderStateRowIterator it = nullptr;
    GhosttyRenderStateRowCells cells = nullptr;
    if (ghostty_render_state_row_iterator_new(nullptr, &it) != GHOSTTY_SUCCESS)
        return rows;
    ghostty_render_state_row_cells_new(nullptr, &cells);
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &it);
    while (ghostty_render_state_row_iterator_next(it)) {
        QString line;
        if (ghostty_render_state_row_get(it, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells)
            == GHOSTTY_SUCCESS) {
            while (ghostty_render_state_row_cells_next(cells)) {
                uint8_t buf[128];
                GhosttyBuffer utf8 = { buf, sizeof(buf), 0 };
                if (ghostty_render_state_row_cells_get(
                        cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, &utf8)
                        == GHOSTTY_SUCCESS
                    && utf8.len > 0)
                    line += QString::fromUtf8(reinterpret_cast<const char *>(buf),
                                              qsizetype(utf8.len));
                else
                    line += QLatin1Char(' ');
            }
        }
        rows.append(line);
    }
    ghostty_render_state_row_cells_free(cells);
    ghostty_render_state_row_iterator_free(it);
    return rows;
}

bool waitForRowText(TerminalSession *session, const QString &needle)
{
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(kWaitTimeoutMs)) {
        const QStringList rows = readRows(session->renderState());
        for (const QString &row : rows) {
            // 宽字符尾格在行文本里是空格（spacer 不产字形），先压掉再比
            if (QString(row).remove(QLatin1Char(' ')).contains(needle))
                return true;
        }
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    const QStringList rows = readRows(session->renderState());
    for (int i = 0; i < rows.size(); ++i) {
        const QString trimmed = rows[i];
        if (!trimmed.trimmed().isEmpty())
            qWarning("row[%d] = %s", i, qPrintable(trimmed));
    }
    return false;
}

// ---- 路径 A 基建：直接 QRhi ----

struct DirectRhi {
    QRhi *rhi = nullptr;
    QOffscreenSurface *glSurface = nullptr; // 仅 OpenGL 路径持有
};

DirectRhi g_rhi;

QRhi *createTestRhi()
{
    QString requested =
        qEnvironmentVariable("STEER_RENDER_TEST_BACKEND").toLower();
#if defined(Q_OS_MACOS)
    const QString defaultBackend = QStringLiteral("metal");
#else
    const QString defaultBackend = QStringLiteral("opengl");
#endif
    if (requested.isEmpty())
        requested = defaultBackend;

    if (requested == QLatin1String("null")) {
        QRhiNullInitParams params;
        return QRhi::create(QRhi::Null, &params);
    }
    if (requested == QLatin1String("metal")) {
        QRhiMetalInitParams params;
        return QRhi::create(QRhi::Metal, &params);
    }
    if (requested == QLatin1String("opengl")) {
        QSurfaceFormat format = QSurfaceFormat::defaultFormat();
        format.setDepthBufferSize(0);
        format.setStencilBufferSize(0);
        g_rhi.glSurface = new QOffscreenSurface();
        g_rhi.glSurface->setFormat(format);
        g_rhi.glSurface->create();
        // window 留空：GL 后端自建 context 并绑到 fallbackSurface（离屏用法）
        QRhiGles2InitParams params;
        params.format = format;
        params.fallbackSurface = g_rhi.glSurface;
        params.window = nullptr;
        return QRhi::create(QRhi::OpenGLES2, &params);
    }
    qWarning("未知后端 %s（metal|opengl|null）", qPrintable(requested));
    return nullptr;
}

void destroyTestRhi()
{
    if (g_rhi.rhi)
        g_rhi.rhi->releaseCachedResources();
    delete g_rhi.rhi;
    g_rhi.rhi = nullptr;
    delete g_rhi.glSurface;
    g_rhi.glSurface = nullptr;
}

struct OffscreenTarget {
    std::unique_ptr<QRhiTexture> color;
    // 纹理 RT 的 render pass descriptor 要显式建（swapchain RT 才由框架给）
    std::unique_ptr<QRhiRenderPassDescriptor> rp;
    std::unique_ptr<QRhiTextureRenderTarget> rt;
};

bool createOffscreenTarget(QRhi *rhi, const QSize &size, OffscreenTarget *out)
{
    out->color.reset(rhi->newTexture(QRhiTexture::RGBA8, size, 1,
                                     QRhiTexture::RenderTarget | QRhiTexture::UsedAsTransferSource));
    if (!out->color->create())
        return false;
    QRhiTextureRenderTargetDescription desc({ QRhiColorAttachment(out->color.get()) });
    out->rt.reset(rhi->newTextureRenderTarget(desc));
    out->rp.reset(out->rt->newCompatibleRenderPassDescriptor());
    out->rt->setRenderPassDescriptor(out->rp.get());
    return out->rt->create();
}

// 帧画进目标并读回像素（beginOffscreenFrame 保证帧末读回就绪）
QImage drawAndReadback(TerminalRenderer &renderer, const TerminalFrameData &frame,
                       const OffscreenTarget &target)
{
    // headless 版 synchronize：收 atlas 增量（GUI 线程=本线程）后再画
    renderer.collectAtlasUpdates();
    QRhi *rhi = g_rhi.rhi;
    QRhiCommandBuffer *cb = nullptr;
    if (rhi->beginOffscreenFrame(&cb) != QRhi::FrameOpSuccess)
        return {};
    renderer.drawFrame(rhi, cb, target.rt.get(), frame);
    QRhiReadbackResult rb;
    QRhiResourceUpdateBatch *u = rhi->nextResourceUpdateBatch();
    u->readBackTexture(QRhiReadbackDescription(target.color.get()), &rb);
    cb->resourceUpdate(u);
    rhi->endOffscreenFrame();
    if (rb.data.isEmpty() || !rb.pixelSize.isValid())
        return {};

    QImage::Format format = QImage::Format_RGBA8888;
    if (rb.format == QRhiTexture::BGRA8)
        format = QImage::Format_ARGB32; // GL 桌面核心档可能报 BGRA（字节序 B,G,R,A）
    QImage image(rb.pixelSize, format);
    if (image.isNull())
        return {};
    std::memcpy(image.bits(), rb.data.constData(),
                std::min<qsizetype>(image.sizeInBytes(), rb.data.size()));
    if (rb.format == QRhiTexture::BGRA8)
        image = image.convertToFormat(QImage::Format_RGBA8888);
    return image;
}

bool colorNear(const QColor &a, const QColor &b, int tolerance = 6)
{
    return qAbs(a.red() - b.red()) <= tolerance && qAbs(a.green() - b.green()) <= tolerance
        && qAbs(a.blue() - b.blue()) <= tolerance;
}

// 区域内「显著异于背景」的像素数（墨水/反色块的存在性度量）
int countInkPixels(const QImage &image, const QRect &region, const QColor &bg, int threshold = 24)
{
    int count = 0;
    const QRect clipped = region.intersected(image.rect());
    for (int y = clipped.top(); y <= clipped.bottom(); ++y) {
        for (int x = clipped.left(); x <= clipped.right(); ++x) {
            const QColor px = image.pixelColor(x, y);
            if (qAbs(px.red() - bg.red()) > threshold || qAbs(px.green() - bg.green()) > threshold
                || qAbs(px.blue() - bg.blue()) > threshold)
                ++count;
        }
    }
    return count;
}

// 帧的格子像素度量（float 折算帮手，测试里反复用）
float cellW(const TerminalFrameData &frame) { return float(frame.cellPx.width()); }
float cellH(const TerminalFrameData &frame) { return float(frame.cellPx.height()); }

// 区域内「接近指定色」的像素数（选区 fg 块 / 光标块的存在性度量）
int countColorPixels(const QImage &image, const QRect &region, const QColor &color,
                     int tolerance = 16)
{
    int count = 0;
    const QRect clipped = region.intersected(image.rect());
    for (int y = clipped.top(); y <= clipped.bottom(); ++y) {
        for (int x = clipped.left(); x <= clipped.right(); ++x) {
            if (colorNear(image.pixelColor(x, y), color, tolerance))
                ++count;
        }
    }
    return count;
}

// ---- 夹具 session ----

struct FixtureSession {
    std::unique_ptr<TerminalSession> session;
    bool ok = false;
};

// start() 在调用栈内同步发 started()/failed()——信号先接好再启动，失败带原因
FixtureSession startFixture(int cols, int rows, const char *cmd, const QString &cwd)
{
    FixtureSession f;
    f.session = std::make_unique<TerminalSession>();
    bool started = false;
    QString failReason;
    QObject::connect(f.session.get(), &TerminalSession::started,
                     [&started] { started = true; });
    QObject::connect(f.session.get(), &TerminalSession::failed,
                     [&failReason](const QString &reason) { failReason = reason; });
    f.session->start(QStringLiteral("/bin/sh"), cwd, {}, cols, rows,
                     { QStringLiteral("-c"), QString::fromUtf8(cmd) });
    f.ok = started;
    if (!failReason.isEmpty())
        qWarning("session 启动失败：%s", qPrintable(failReason));
    return f;
}

// ---- 路径 A 断言 ----

void runDirectRhiTests(GlyphAtlas *atlas, const QString &cwd)
{
    QRhi *rhi = g_rhi.rhi;
    check(rhi != nullptr, "rhi 创建");

    // 夹具 1：printf 'HELLO' 后 cat 常驻（退格回显要活的行纪律）
    FixtureSession hello = startFixture(80, 24, "printf 'HELLO'; cat", cwd);
    check(hello.ok, "session HELLO 启动");
    if (!hello.ok)
        return;
    check(waitForRowText(hello.session.get(), QStringLiteral("HELLO")),
          "vt 收全 HELLO 行");

    TerminalFrameData frame;
    check(buildTerminalFrame(hello.session->renderState(), atlas, &frame),
          "buildTerminalFrame");
    check(frame.cols == 80 && frame.rows == 24, "网格 80x24",
          QStringLiteral("%1x%2").arg(frame.cols).arg(frame.rows));
    check(frame.cellPx.width() > 0 && frame.cellPx.height() > 0, "cell 像素度量有效");
    const float cw = float(frame.cellPx.width());
    const float ch = float(frame.cellPx.height());

    // 空白格整格跳过：5 个字形 + 光标块（cursor 默认可见，落 (5,0)）
    check(frame.instances.size() == 6, "实例数 = 5 字形 + 1 光标块",
          QString::number(frame.instances.size()));
    const bool cursorInstanceFound = std::any_of(
        frame.instances.cbegin(), frame.instances.cend(), [&](const TerminalCellInstance &i) {
            return i.x == 5 * cw && i.y == 0 && colorNear(QColor::fromRgbF(i.bg[0], i.bg[1], i.bg[2]),
                                                          frame.fgColor, 16);
        });
    check(cursorInstanceFound, "光标块实例（bg = 默认前景色）");

    check(frame.cursor.visible && frame.cursor.inViewport && frame.cursor.x == 5
              && frame.cursor.y == 0,
          "光标位置 (5,0)",
          QStringLiteral("v=%1 vp=%2 x=%3 y=%4")
              .arg(frame.cursor.visible)
              .arg(frame.cursor.inViewport)
              .arg(frame.cursor.x)
              .arg(frame.cursor.y));

    // atlas 源图墨水自检：H 槽位区域内应有非零 alpha 像素（区分「光栅化空」
    // 与「上传/采样问题」）
    {
        const GlyphAtlas::Rect hSlot =
            atlas->glyph(QStringLiteral("H"), false, false, false);
        int sourceInk = 0;
        const QImage &atlasImage = atlas->image();
        for (int y = hSlot.y; y < hSlot.y + hSlot.h; ++y) {
            for (int x = hSlot.x; x < hSlot.x + hSlot.w; ++x)
                sourceInk += qAlpha(atlasImage.pixel(x, y)) > 32 ? 1 : 0;
        }
        check(sourceInk > 10, "atlas 源图墨水（H 槽位）", QString::number(sourceInk));
    }

    OffscreenTarget target;
    const QSize renderSize(int(80 * cw), int(24 * ch));
    check(createOffscreenTarget(rhi, renderSize, &target), "离屏 render target 创建");
    if (!target.rt)
        return;

    TerminalRenderer renderer;
    renderer.setAtlas(atlas);

    // 变换断言：单个 200x100 红矩形在 (300,200)，读回后扫描落点必须落在
    // 期望区域（防 MVP 失真/镜像回潮——全屏矩形镜像后自我覆盖看不出错）
    {
        TerminalFrameData probe;
        probe.cols = 80;
        probe.rows = 24;
        probe.cellPx = frame.cellPx;
        probe.bgColor = QColor(255, 0, 255);
        probe.fgColor = frame.fgColor;
        TerminalCellInstance rect;
        rect.x = 300;
        rect.y = 200;
        rect.w = 200;
        rect.h = 100;
        rect.bg[0] = 1;
        rect.bg[3] = 1;
        probe.instances.append(rect);
        const QImage probeImg = drawAndReadback(renderer, probe, target);
        QRect found;
        if (!probeImg.isNull()) {
            for (int y = 0; y < probeImg.height(); y += 4) {
                for (int x = 0; x < probeImg.width(); x += 4) {
                    if (probeImg.pixelColor(x, y) == QColor(255, 0, 0))
                        found = found.united(QRect(x, y, 1, 1));
                }
            }
        }
        const QRect expected(300, 200, 200, 100);
        const bool inPlace = !found.isNull() && expected.contains(found);
        check(inPlace, "实例几何变换（红矩形落点 (300,200) 200x100）",
              QStringLiteral("实际 (%1,%2 %3x%4)")
                  .arg(found.x())
                  .arg(found.y())
                  .arg(found.width())
                  .arg(found.height()));
    }

    QImage image = drawAndReadback(renderer, frame, target);
    check(!image.isNull(), "drawFrame + 读回", QStringLiteral("rhi=%1")
                                                     .arg(QString::fromLatin1(rhi->backendName())));
    if (image.isNull())
        return;

    // 背景精确（角落 = 默认背景，clear color 路径）
    const QColor corner = image.pixelColor(2, 2);
    check(colorNear(corner, frame.bgColor), "背景色精确（clear color）",
          QStringLiteral("读回 %1 vs 期望 %2").arg(corner.name(), frame.bgColor.name()));
    check(colorNear(image.pixelColor(image.width() - 3, image.height() - 3), frame.bgColor),
          "背景色精确（右下角）");
    check(!colorNear(frame.fgColor, frame.bgColor, 16), "默认 fg/bg 可区分");

    // 字形墨水：HELLO 五格区域有显著异于背景的像素
    const int ink = countInkPixels(image, QRect(0, 0, int(5 * cw), int(ch)), frame.bgColor);
    check(ink > 30, "字形墨水存在（HELLO 区域）", QString::number(ink));

    // 光标块：cell(5,0) 中心 = 光标色（= 默认前景色），无墨水处也应为实心块
    const QColor cursorCenter =
        image.pixelColor(int(5 * cw + cw / 2), int(ch / 2));
    check(colorNear(cursorCenter, frame.cursorColor), "光标块存在",
          QStringLiteral("读回 %1 vs 期望 %2").arg(cursorCenter.name(),
                                                   frame.cursorColor.name()));

    // sendKey 键盘闭环：'a' 写 Pty → 行纪律回显 → vt 格子 'a' + 光标 6；
    // 随后 BACKSPACE（0x7f）→ 行纪律擦除回显 → 光标 5 且 'a' 被空格覆盖
    //（macOS 行纪律下 ERASE 空缓冲区不回显，所以先打可打印键再退格）
    hello.session->sendKey(GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, 0, QByteArray("a"));
    bool typedSeen = false;
    bool backspaceSent = false;
    bool backspaceSeen = false;
    QElapsedTimer settle;
    settle.start();
    while (settle.elapsed() < kWaitTimeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        const QStringList rows = readRows(hello.session->renderState());
        const QString row0 = rows.value(0);
        if (row0.startsWith(QLatin1String("HELLOa")))
            typedSeen = true;
        if (typedSeen && !backspaceSent) {
            // 打入 'a' 后立即抓一帧像素：cell(5,0) 应出现 'a' 的墨水
            TerminalFrameData typedFrame;
            if (buildTerminalFrame(hello.session->renderState(), atlas, &typedFrame)) {
                const QImage typedImg = drawAndReadback(renderer, typedFrame, target);
                const int aInk = typedImg.isNull()
                    ? 0
                    : countInkPixels(typedImg, QRect(int(5 * cw), 0, int(cw), int(ch)),
                                     typedFrame.bgColor);
                check(aInk > 12, "sendKey 'a' 回显墨水进入 (5,0) 格子（像素）",
                      QString::number(aInk));
            }
            backspaceSent = true;
            hello.session->sendKey(GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_BACKSPACE, 0);
        }
        if (typedSeen && row0.startsWith(QLatin1String("HELLO ")))
            backspaceSeen = true;
        TerminalFrameData nextFrame;
        buildTerminalFrame(hello.session->renderState(), atlas, &nextFrame);
        if (backspaceSeen && nextFrame.cursor.x == 5)
            break;
        QThread::msleep(10);
    }
    TerminalFrameData afterBackspace;
    check(buildTerminalFrame(hello.session->renderState(), atlas, &afterBackspace)
              && afterBackspace.cursor.x == 5,
          "sendKey BACKSPACE → vt 光标回 (5,0)",
          QStringLiteral("cursor=%1").arg(afterBackspace.cursor.x));
    check(backspaceSeen, "BACKSPACE 经行纪律回显（'a' 被擦除）");
    image = drawAndReadback(renderer, afterBackspace, target);
    check(!image.isNull()
              && colorNear(image.pixelColor(int(5 * cw + cw / 2), int(ch / 2)),
                           afterBackspace.cursorColor),
          "退格后光标块仍在 (5,0)（像素）");

    // 夹具 2：CJK 宽字符（双格 quad；尾格 spacer 不产字形实例；光标落 (4,0)）
    FixtureSession cjk = startFixture(80, 24, "printf '世界'", cwd);
    check(cjk.ok, "session CJK 启动");
    if (!cjk.ok)
        return;
    check(waitForRowText(cjk.session.get(), QStringLiteral("世界")), "vt 收全 CJK 行");
    TerminalFrameData cjkFrame;
    check(buildTerminalFrame(cjk.session->renderState(), atlas, &cjkFrame),
          "buildTerminalFrame CJK");
    int wideCount = 0;
    for (const TerminalCellInstance &i : std::as_const(cjkFrame.instances))
        wideCount += qFuzzyCompare(i.w, 2 * cw) ? 1 : 0;
    check(cjkFrame.instances.size() == 3 && wideCount == 2,
          "CJK 实例 = 2 双格头 + 1 光标（spacer 跳过）",
          QStringLiteral("size=%1 wide=%2")
              .arg(cjkFrame.instances.size())
              .arg(wideCount));
    image = drawAndReadback(renderer, cjkFrame, target);
    check(!image.isNull()
              && countInkPixels(image, QRect(0, 0, int(4 * cw), int(ch)), cjkFrame.bgColor) > 30,
          "CJK 墨水存在（世界 区域）");
}

void runKeyMapTests()
{
    check(TerminalItem::mapKey(Qt::Key_A) == GHOSTTY_KEY_A, "mapKey Key_A");
    check(TerminalItem::mapKey(Qt::Key_5) == GHOSTTY_KEY_DIGIT_5, "mapKey Key_5");
    check(TerminalItem::mapKey(Qt::Key_Enter) == GHOSTTY_KEY_ENTER, "mapKey Key_Enter");
    check(TerminalItem::mapKey(Qt::Key_Backspace) == GHOSTTY_KEY_BACKSPACE, "mapKey Backspace");
    check(TerminalItem::mapKey(Qt::Key_Escape) == GHOSTTY_KEY_ESCAPE, "mapKey Escape");
    check(TerminalItem::mapKey(Qt::Key_Up) == GHOSTTY_KEY_ARROW_UP, "mapKey Up");
    check(TerminalItem::mapKey(Qt::Key_F1) == GHOSTTY_KEY_F1, "mapKey F1");
    check(TerminalItem::mapKey(Qt::Key_unknown) == GHOSTTY_KEY_UNIDENTIFIED, "mapKey unknown");
    check(TerminalItem::mapModifiers(Qt::ControlModifier | Qt::AltModifier)
              == (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT),
          "mapModifiers Ctrl|Alt");
    check(TerminalItem::mapModifiers(Qt::NoModifier) == 0, "mapModifiers 无修饰");
}

// ---- PR4b：光标样式 quad 几何（纯函数，无 GPU）----

void runCursorQuadsTests()
{
    const QSize cell(10, 20);

    TerminalFrameData::Cursor block;
    block.visible = true;
    block.inViewport = true;
    check(terminalCursorQuads(block, cell).isEmpty(), "光标 quad：block 无独立 quad（整格反色）");

    TerminalFrameData::Cursor bar = block;
    bar.style = GHOSTTY_CURSOR_STYLE_BAR;
    const QVector<QRectF> barQuads = terminalCursorQuads(bar, cell);
    check(barQuads.size() == 1 && barQuads[0].x() == 0 && barQuads[0].y() == 0
              && barQuads[0].height() == 20 && barQuads[0].width() >= 2,
          "光标 quad：bar 左缘竖条",
          QStringLiteral("%1 个 %2x%3").arg(barQuads.size()).arg(barQuads.value(0).width())
              .arg(barQuads.value(0).height()));

    TerminalFrameData::Cursor underline = block;
    underline.style = GHOSTTY_CURSOR_STYLE_UNDERLINE;
    const QVector<QRectF> underQuads = terminalCursorQuads(underline, cell);
    check(underQuads.size() == 1 && underQuads[0].y() + underQuads[0].height() == 20
              && underQuads[0].width() == 10 && underQuads[0].height() >= 2,
          "光标 quad：underline 底缘横条",
          QStringLiteral("y+h=%1").arg(underQuads.value(0).y() + underQuads.value(0).height()));

    TerminalFrameData::Cursor hollow = block;
    hollow.style = GHOSTTY_CURSOR_STYLE_BLOCK_HOLLOW;
    const QVector<QRectF> hollowQuads = terminalCursorQuads(hollow, cell);
    check(hollowQuads.size() == 4, "光标 quad：hollow 四边描边", QString::number(hollowQuads.size()));
    bool hollowEdgesOk = hollowQuads.size() == 4;
    if (hollowEdgesOk) {
        // 上边贴顶、下边贴底、左边贴左、右边贴右，并集覆盖整格四角
        bool hasTop = false, hasBottom = false, hasLeft = false, hasRight = false;
        for (const QRectF &q : hollowQuads) {
            hasTop = hasTop || (q.y() == 0 && q.width() == 10);
            hasBottom = hasBottom || (q.y() + q.height() == 20 && q.width() == 10);
            hasLeft = hasLeft || (q.x() == 0 && q.height() == 20);
            hasRight = hasRight || (q.x() + q.width() == 10 && q.height() == 20);
        }
        hollowEdgesOk = hasTop && hasBottom && hasLeft && hasRight;
    }
    check(hollowEdgesOk, "光标 quad：hollow 四边落位（上/下/左/右）");

    // 宽字符尾格：块含头格（x=5 wideTail → 块起点 4 格）
    TerminalFrameData::Cursor wide = block;
    wide.x = 5;
    wide.wideTail = true;
    wide.style = GHOSTTY_CURSOR_STYLE_BAR;
    const QVector<QRectF> wideQuads = terminalCursorQuads(wide, cell);
    check(wideQuads.size() == 1 && wideQuads[0].x() == 40,
          "光标 quad：宽字符尾格锚定头格",
          QStringLiteral("x=%1").arg(wideQuads.value(0).x()));

    // 不可见/不在视口：无 quad
    TerminalFrameData::Cursor hidden = block;
    hidden.visible = false;
    check(terminalCursorQuads(hidden, cell).isEmpty(), "光标 quad：不可见无 quad");
    TerminalFrameData::Cursor offscreen = block;
    offscreen.inViewport = false;
    check(terminalCursorQuads(offscreen, cell).isEmpty(), "光标 quad：不在视口无 quad");
}

// ---- PR4b：IME 光标矩形 + 闪烁计时（standalone item，无窗口）----

void runInputMethodItemTests()
{
    TerminalItem item;
    check(item.cellWidth() > 0 && item.cellHeight() > 0, "IME item：默认字体度量就绪");
    const qreal cw = item.cellWidth(); // 无窗口 → dpr 1，逻辑坐标=设备像素
    const qreal ch = item.cellHeight();

    check(item.inputMethodQuery(Qt::ImEnabled).toBool(), "IME：ImEnabled");
    check(item.inputMethodQuery(Qt::ImHints).toInt()
              == int(Qt::ImhNoAutoUppercase | Qt::ImhNoPredictiveText),
          "IME：ImHints（关自动大写/联想）");

    // ImCursorRectangle：consumeFrame 回传帧 → 光标 cell 相对 item 的矩形
    TerminalFrameData frame;
    frame.cols = 80;
    frame.rows = 24;
    frame.cellPx = QSize(item.cellWidth(), item.cellHeight());
    frame.cursor.visible = true;
    frame.cursor.inViewport = true;
    frame.cursor.x = 5;
    frame.cursor.y = 2;
    frame.cursor.blinking = true;
    item.consumeFrame(frame);
    const QRectF rect = item.inputMethodQuery(Qt::ImCursorRectangle).toRectF();
    check(rect == QRectF(5 * cw, 2 * ch, cw, ch), "IME：ImCursorRectangle = 光标 cell 矩形",
          QStringLiteral("实际 %1,%2 %3x%4")
              .arg(rect.x())
              .arg(rect.y())
              .arg(rect.width())
              .arg(rect.height()));
    check(item.cursorBlinkOn() == true, "IME：闪烁起始亮相位");

    // 闪烁半周期翻转：500ms 相位在 ~1.2s 观察窗内必然出现两种相位
    bool seenOn = false;
    bool seenOff = false;
    QElapsedTimer watch;
    watch.start();
    while (watch.elapsed() < 1200) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        if (item.cursorBlinkOn())
            seenOn = true;
        else
            seenOff = true;
        QThread::msleep(20);
    }
    check(seenOn && seenOff, "IME：blinking 光标 500ms 半周期翻转",
          QStringLiteral("on=%1 off=%2").arg(seenOn).arg(seenOff));

    // vt 关 blink：计时器停，常亮
    frame.cursor.blinking = false;
    item.consumeFrame(frame);
    bool stayedOn = true;
    watch.restart();
    while (watch.elapsed() < 600) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        stayedOn = stayedOn && item.cursorBlinkOn();
        QThread::msleep(20);
    }
    check(stayedOn, "IME：blink 关闭后常亮（计时器停）");

    // 光标不在视口：ImCursorRectangle 空（候选框无从跟随）
    TerminalFrameData offscreenFrame;
    offscreenFrame.cellPx = QSize(item.cellWidth(), item.cellHeight());
    offscreenFrame.cursor.inViewport = false;
    item.consumeFrame(offscreenFrame);
    check(item.inputMethodQuery(Qt::ImCursorRectangle).toRectF().isNull(),
          "IME：光标不在视口 → ImCursorRectangle 空");
}

// ---- PR4b：选区/复制粘贴/手势/鼠标编码/滚动/光标样式/preedit（路径 A 像素）----

void runPr4bTests(GlyphAtlas *atlas, const QString &cwd)
{
    QRhi *rhi = g_rhi.rhi;
    OffscreenTarget target;
    const QSize renderSize(640, 400);
    check(createOffscreenTarget(rhi, renderSize, &target), "PR4b：离屏 render target 创建");
    if (!target.rt)
        return;
    TerminalRenderer renderer;
    renderer.setAtlas(atlas);

    // ---- 夹具：printf 'HELLO'; cat（选区/粘贴/preedit 的稳定底板）----
    FixtureSession hello = startFixture(80, 24, "printf 'HELLO'; cat", cwd);
    check(hello.ok, "PR4b：HELLO 会话启动");
    if (!hello.ok)
        return;
    check(waitForRowText(hello.session.get(), QStringLiteral("HELLO")),
          "PR4b：vt 收全 HELLO 行");
    TerminalSession *session = hello.session.get();
    // 与 TerminalItem::applyFontMetrics 同款：字形度量喂给 session
    // （选区手势 DRAG 的 geometry、vt 像素尺寸都依赖它）
    session->setCellPixelSize(atlas->cellWidth(), atlas->cellHeight());

    // ---- 选区反色高亮：selectLineAt → 帧实例反转 + 像素 ----
    session->selectLineAt(0, 0);
    check(session->hasSelection(), "PR4b：selectLineAt 建选区");
    check(session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：选区文本提取 = HELLO",
          session->selectionText());
    TerminalFrameData selFrame;
    check(buildTerminalFrame(session->renderState(), atlas, &selFrame),
          "PR4b：选区帧构建");
    bool selectionSwapFound = false;
    for (const TerminalCellInstance &inst : std::as_const(selFrame.instances)) {
        if (inst.x == 0 && inst.y == 0
            && colorNear(QColor::fromRgbF(inst.bg[0], inst.bg[1], inst.bg[2]),
                         selFrame.fgColor, 16))
            selectionSwapFound = true;
    }
    check(selectionSwapFound, "PR4b：选中格实例反转（bg=fg）");
    {
        const QImage selImg = drawAndReadback(renderer, selFrame, target);
        if (!selImg.isNull()) {
            // 选区行（cells 0-4「HELLO」）= fg 色实底大块（字形墨水以 bg 色
            // 反画，其余全为 fg）；统计区域内的 fg 像素量做存在性度量
            const QRect selectedRegion(0, 0, int(5 * cellW(selFrame)), int(cellH(selFrame)));
            const int fgPixels = countColorPixels(selImg, selectedRegion, selFrame.fgColor);
            check(fgPixels > selectedRegion.width() * selectedRegion.height() / 4,
                  "PR4b：选区高亮像素（选中行 fg 实底块）", QString::number(fgPixels));
            // 未选中的 cell(6,0)（空格 + 无选区）保持默认背景
            const QColor untouched =
                selImg.pixelColor(int(6 * cellW(selFrame) + cellW(selFrame) / 2),
                                  int(cellH(selFrame) / 2));
            check(colorNear(untouched, selFrame.bgColor), "PR4b：未选中格保持默认背景");
        }
    }
    session->clearSelection();
    check(!session->hasSelection(), "PR4b：clearSelection 清选区");

    // ---- 选区手势：press → drag → release（cell 粒度拖拽；拖拽位置取
    // cell 3/4 深处——手势按半格精度判定端点，压线不并格）----
    session->selectionPress(0, 0, 100, QPointF(0, 0));
    if (session->hasSelection())
        check(session->selectionText().trimmed() == QLatin1String("H"),
              "PR4b：手势单击选中单格", session->selectionText());
    else
        std::printf("INFO 手势单击未即时产生选区（库行为：拖拽才产出）\n");
    session->selectionDrag(4, 0, 150,
                           QPointF(4 * atlas->cellWidth() + atlas->cellWidth() * 0.75,
                                   atlas->cellHeight() / 2.0),
                           640, 400);
    check(session->hasSelection()
              && session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：手势拖拽 (0,0)→(4,0) = HELLO",
          session->selectionText());
    session->selectionRelease(4, 0);
    check(session->hasSelection(), "PR4b：release 不清选区");
    session->clearSelection();

    // ---- 双击选词 / 三击选行：同格连击 400ms 内 → 词/行行为 ----
    session->selectionPress(0, 0, 1000, QPointF(0, 0));
    session->selectionRelease(0, 0);
    session->selectionPress(0, 0, 1250, QPointF(0, 0));
    check(session->hasSelection()
              && session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：双击选词 = HELLO",
          session->selectionText());
    session->selectionRelease(0, 0);
    session->selectionPress(0, 0, 1500, QPointF(0, 0));
    check(session->hasSelection()
              && session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：三击选行 = HELLO",
          session->selectionText());
    session->clearSelection();

    // ---- selectAll：全屏选区 ----
    session->selectAll();
    check(session->hasSelection()
              && session->selectionText().contains(QLatin1String("HELLO")),
          "PR4b：selectAll 覆盖 HELLO");
    session->clearSelection();

    // ---- 复制粘贴闭环：pasteText → cat 回显 → 格子/光标 ----
    session->selectLineAt(0, 0);
    check(session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：复制前选区就绪");
    check(session->pasteText(QStringLiteral("XYZ")), "PR4b：pasteText 写入 Pty");
    bool pastedSeen = false;
    {
        QElapsedTimer settle;
        settle.start();
        TerminalFrameData pastedFrame;
        while (settle.elapsed() < kWaitTimeoutMs) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            if (buildTerminalFrame(session->renderState(), atlas, &pastedFrame)
                && pastedFrame.cursor.x == 8) {
                const QStringList rows = readRows(session->renderState());
                if (rows.value(0).startsWith(QLatin1String("HELLOXYZ"))) {
                    pastedSeen = true;
                    break;
                }
            }
            QThread::msleep(10);
        }
        check(pastedSeen, "PR4b：粘贴回显 HELLOXYZ（bracketed paste 闭环）");
        check(pastedFrame.cursor.x == 8, "PR4b：粘贴后光标到 (8,0)",
              QString::number(pastedFrame.cursor.x));
    }

    // ---- preedit overlay：光标处叠画组合中文本（像素）----
    {
        TerminalFrameOptions options;
        options.preedit.visible = true;
        options.preedit.cursorX = 8; // 光标 cell
        options.preedit.cursorY = 0;
        options.preedit.text = QStringLiteral("中a");
        TerminalFrameData preeditFrame;
        check(buildTerminalFrame(session->renderState(), atlas, &preeditFrame, options),
              "PR4b：preedit 帧构建");
        const float cw = cellW(preeditFrame);
        const float ch = cellH(preeditFrame);
        // 中（宽，cells 8-9）+ a（cell 10）→ 3 格区域有墨水
        const QImage preeditImg = drawAndReadback(renderer, preeditFrame, target);
        if (!preeditImg.isNull()) {
            const int ink = countInkPixels(preeditImg, QRect(int(8 * cw), 0, int(3 * cw), int(ch)),
                                           preeditFrame.bgColor);
            check(ink > 30, "PR4b：preedit overlay 墨水（中a 区域）", QString::number(ink));
            // 下划线：preedit 块底缘 = fg 色
            const QColor underline =
                preeditImg.pixelColor(int(8 * cw + cw / 2), int(ch) - 1);
            check(colorNear(underline, preeditFrame.fgColor), "PR4b：preedit 下划线（底缘 fg）",
                  QStringLiteral("读回 %1 vs fg %2").arg(underline.name(),
                                                         preeditFrame.fgColor.name()));
            // overlay 压住光标块：cell(8,0) 中部 = 背景而非光标色（erase 底生效）
            const QColor covered = preeditImg.pixelColor(int(9 * cw + cw / 2), int(ch / 2));
            check(colorNear(covered, preeditFrame.bgColor), "PR4b：preedit 底擦除（压住底下内容）");
            // 邻格 'O'（cell 4，HELLO 末字符）墨水完好——overlay 不越界
            const int oInk = countInkPixels(preeditImg, QRect(int(4 * cellW(preeditFrame)), 0, int(cellW(preeditFrame)), int(cellH(preeditFrame))),
                                            preeditFrame.bgColor);
            check(oInk > 8, "PR4b：preedit 不越界（邻格 O 墨水完好）", QString::number(oInk));
        }
    }

    // ---- 光标样式：bar/underline（DECSCUSR）+ 闪烁相位（像素）----
    {
        FixtureSession bar = startFixture(80, 24, "printf '\\033[6 q'; cat", cwd);
        check(bar.ok, "PR4b：bar 光标会话启动");
        if (bar.ok) {
            TerminalFrameData barFrame;
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < kWaitTimeoutMs) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                if (buildTerminalFrame(bar.session->renderState(), atlas, &barFrame)
                    && barFrame.cursor.style == GHOSTTY_CURSOR_STYLE_BAR)
                    break;
                QThread::msleep(10);
            }
            check(barFrame.cursor.style == GHOSTTY_CURSOR_STYLE_BAR,
                  "PR4b：DECSCUSR 6 → bar 样式（vt → 帧）");
            check(!barFrame.cursor.blinking, "PR4b：steady bar 不闪烁");
            const float cw = cellW(barFrame);
            const float ch = cellH(barFrame);
            const QImage barImg = drawAndReadback(renderer, barFrame, target);
            if (!barImg.isNull()) {
                // 光标 (0,0)：左缘竖条 = cursor 色；格中 = 背景
                const QColor barEdge = barImg.pixelColor(1, int(ch / 2));
                check(colorNear(barEdge, barFrame.cursorColor), "PR4b：bar 竖条像素（左缘）",
                      QStringLiteral("读回 %1 vs 光标 %2").arg(barEdge.name(),
                                                               barFrame.cursorColor.name()));
                const QColor barCenter = barImg.pixelColor(int(cw / 2), int(ch / 2));
                check(colorNear(barCenter, barFrame.bgColor), "PR4b：bar 不填满格（中部=背景）");
            }
        }
    }
    {
        FixtureSession blink = startFixture(80, 24, "printf '\\033[5 q'; cat", cwd);
        check(blink.ok, "PR4b：blink bar 会话启动");
        if (blink.ok) {
            TerminalFrameData blinkFrame;
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < kWaitTimeoutMs) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                if (buildTerminalFrame(blink.session->renderState(), atlas, &blinkFrame)
                    && blinkFrame.cursor.blinking)
                    break;
                QThread::msleep(10);
            }
            check(blinkFrame.cursor.blinking, "PR4b：DECSCUSR 5 → blinking（vt → 帧）");
            TerminalFrameOptions offPhase;
            offPhase.cursorBlinkOn = false;
            TerminalFrameData offFrame;
            check(buildTerminalFrame(blink.session->renderState(), atlas, &offFrame, offPhase),
                  "PR4b：blink off 相位帧构建");
            check(offFrame.instances.isEmpty(), "PR4b：blink off 相位无光标实例");
            const QImage offImg = drawAndReadback(renderer, offFrame, target);
            if (!offImg.isNull()) {
                const float ch = cellH(offFrame);
                check(colorNear(offImg.pixelColor(1, int(ch / 2)), offFrame.bgColor),
                      "PR4b：blink off 相位像素（光标消失）");
            }
            TerminalFrameData onFrame;
            check(buildTerminalFrame(blink.session->renderState(), atlas, &onFrame),
                  "PR4b：blink on 相位帧构建");
            check(onFrame.instances.size() == 1, "PR4b：blink on 相位 1 条 bar 实例",
                  QString::number(onFrame.instances.size()));
        }
    }
    {
        FixtureSession underline = startFixture(80, 24, "printf '\\033[4 q'; cat", cwd);
        check(underline.ok, "PR4b：underline 光标会话启动");
        if (underline.ok) {
            TerminalFrameData ulFrame;
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < kWaitTimeoutMs) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                if (buildTerminalFrame(underline.session->renderState(), atlas, &ulFrame)
                    && ulFrame.cursor.style == GHOSTTY_CURSOR_STYLE_UNDERLINE)
                    break;
                QThread::msleep(10);
            }
            check(ulFrame.cursor.style == GHOSTTY_CURSOR_STYLE_UNDERLINE,
                  "PR4b：DECSCUSR 4 → underline 样式（vt → 帧）");
            const float cw = cellW(ulFrame);
            const float ch = cellH(ulFrame);
            const QImage ulImg = drawAndReadback(renderer, ulFrame, target);
            if (!ulImg.isNull()) {
                // 光标 (0,0)：底缘横条 = cursor 色；格中 = 背景
                const QColor ulBottom = ulImg.pixelColor(int(cw / 2), int(ch) - 1);
                check(colorNear(ulBottom, ulFrame.cursorColor), "PR4b：underline 底缘像素",
                      QStringLiteral("读回 %1 vs 光标 %2").arg(ulBottom.name(),
                                                               ulFrame.cursorColor.name()));
                const QColor ulCenter = ulImg.pixelColor(int(cw / 2), int(ch / 3));
                check(colorNear(ulCenter, ulFrame.bgColor), "PR4b：underline 不填满格（中部=背景）");
            }
        }
    }

    // ---- 鼠标编码闭环：tracking + SGR 模式 → cat -v 原样回显 → vt 文本 ----
    {
        // ?1002h = button-event 跟踪，?1006h = SGR 格式；cat -v 把回传的
        // 转义序列显示成可见文本（ESC → ^[），构成编码器→Pty→shell→vt 闭环。
        // 先打标记 'M' 并等到它可见——同一 printf 批次里的模式序列必然已
        // 被 vt 处理，避免「tracking 尚未生效时 press 零输出」的竞态
        FixtureSession mouse =
            startFixture(80, 24, "printf 'M\\033[?1002h\\033[?1006h'; cat -v", cwd);
        check(mouse.ok, "PR4b：鼠标跟踪会话启动");
        if (mouse.ok) {
            TerminalSession *ms = mouse.session.get();
            check(waitForRowText(ms, QStringLiteral("M")), "PR4b：鼠标夹具 tracking 就绪");
            const float cw = float(atlas->cellWidth());
            const float ch = float(atlas->cellHeight());
            const QPointF posPx(2 * cw + cw / 2, 3 * ch + ch / 2); // cell (2,3)
            const QSizeF surface(80 * cw, 24 * ch);
            const QSizeF cell(cw, ch);
            ms->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, GHOSTTY_MOUSE_BUTTON_LEFT, 0,
                          posPx, surface, cell);
            // SGR press：ESC[<0;3;4M（1-based 坐标）；cat -v 显示 ^[[<0;3;4M
            bool pressSeen = false;
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < kWaitTimeoutMs && !pressSeen) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                pressSeen = readRows(ms->renderState())
                                .join(QLatin1Char('\n'))
                                .contains(QLatin1String("<0;3;4M"));
                if (!pressSeen)
                    QThread::msleep(10);
            }
            check(pressSeen, "PR4b：鼠标 press SGR 编码闭环（<0;3;4M 回显）");
            ms->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, GHOSTTY_MOUSE_BUTTON_LEFT, 0,
                          posPx, surface, cell);
            bool releaseSeen = false;
            settle.restart();
            while (settle.elapsed() < kWaitTimeoutMs && !releaseSeen) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                releaseSeen = readRows(ms->renderState())
                                  .join(QLatin1Char('\n'))
                                  .contains(QLatin1String("<0;3;4m"));
                if (!releaseSeen)
                    QThread::msleep(10);
            }
            check(releaseSeen, "PR4b：鼠标 release SGR 编码闭环（<0;3;4m 回显）");

            // wheel：跟踪模式下 wheel → button 4（上）press+release 对
            const bool wheelEncoded =
                ms->sendMouseWheel(true, 0, posPx, surface, cell);
            check(wheelEncoded, "PR4b：wheel 走鼠标编码（跟踪模式）");
            bool wheelSeen = false;
            settle.restart();
            while (settle.elapsed() < kWaitTimeoutMs && !wheelSeen) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                wheelSeen = readRows(ms->renderState())
                                .join(QLatin1Char('\n'))
                                .contains(QLatin1String("<64;"));
                if (!wheelSeen)
                    QThread::msleep(10);
            }
            check(wheelSeen, "PR4b：wheel SGR 编码闭环（button 64 回显）");
        }
    }

    // ---- 滚动：视口行整体平移 + 恢复；无跟踪时 wheel 落本地滚回 ----
    {
        FixtureSession scroll =
            startFixture(80, 24,
                         "i=1; while [ $i -le 120 ]; do printf 'L%03d\\n' \"$i\";"
                         " i=$((i+1)); done; cat",
                         cwd);
        check(scroll.ok, "PR4b：滚动会话启动");
        if (scroll.ok) {
            TerminalSession *ss = scroll.session.get();
            QElapsedTimer settle;
            settle.start();
            QStringList before;
            while (settle.elapsed() < kWaitTimeoutMs) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                before = readRows(ss->renderState());
                if (before.join(QLatin1Char('\n')).contains(QLatin1String("L120")))
                    break;
                QThread::msleep(10);
            }
            check(before.join(QLatin1Char('\n')).contains(QLatin1String("L120")),
                  "PR4b：120 行输出落定");

            // 无跟踪（plain cat）：wheel 编码零输出 → 本地滚回路径
            const bool wheelLocal =
                !ss->sendMouseWheel(true, 0, QPointF(0, 0), QSizeF(640, 400),
                                    QSizeF(atlas->cellWidth(), atlas->cellHeight()));
            check(wheelLocal, "PR4b：无跟踪时 wheel 零输出（落本地滚回）");

            // 视口上移 10 行：原视口行 p 滑到 p+10（after[i+10] == before[i]）；
            // 下移回滚恢复原样
            ss->scrollViewport(-10);
            const QStringList after = readRows(ss->renderState());
            bool shiftedOk = after.size() == before.size();
            for (int i = 0; shiftedOk && i + 10 < after.size(); ++i)
                shiftedOk = shiftedOk && after[i + 10] == before[i];
            check(shiftedOk, "PR4b：scrollViewport(-10) 视口行整体上移",
                  QStringLiteral("after.size=%1 before.size=%2")
                      .arg(after.size())
                      .arg(before.size()));
            ss->scrollViewport(10);
            const QStringList restored = readRows(ss->renderState());
            check(restored == before, "PR4b：scrollViewport(+10) 恢复原视口");
        }
    }
}

void runWindowGrabTests(GlyphAtlas *atlas, const QString &cwd)
{
    if (qEnvironmentVariableIsSet("STEER_RENDER_TEST_SKIP_WINDOW")) {
        std::printf("SKIP window-grab（STEER_RENDER_TEST_SKIP_WINDOW=1）\n");
        return;
    }

    QQuickWindow window;
    window.resize(360, 240);
    window.setColor(QColor(16, 16, 16));

    TerminalItem item(window.contentItem());
    item.setObjectName("term");
    item.setSize(QSizeF(360, 240));

    window.show();
    // 等 scene graph 就绪 + item 网格折算完成
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(kWaitTimeoutMs)
           && (item.cols() < 2 || item.rows() < 2 || item.session()->renderState() == nullptr))
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    check(item.cols() >= 2 && item.rows() >= 2, "窗口链：网格折算",
          QStringLiteral("%1x%2").arg(item.cols()).arg(item.rows()));
    if (item.cols() < 2 || item.rows() < 2)
        return;

    // 先连接后启动（start 同步发 started/failed）
    bool sessionStarted = false;
    QObject::connect(item.session(), &TerminalSession::started,
                     [&sessionStarted] { sessionStarted = true; });
    item.session()->start(QStringLiteral("/bin/sh"), cwd, {}, item.cols(), item.rows(),
                          { QStringLiteral("-c"), QStringLiteral("printf 'HELLO'") });
    check(sessionStarted, "窗口链：session 启动");
    check(waitForRowText(item.session(), QStringLiteral("HELLO")), "窗口链：vt 收全 HELLO 行");

    // grabWindow 强制同步帧：先渲染一帧让 scene graph 定型，再看实际在用的
    // API——offscreen 平台把 Quick 锁死在 software 场景图（§6.3 的既定边界，
    // QQuickRhiItem 在 software 下不工作，PR5 落占位），此时像素断言无从做
    // 起，SKIP 并靠路径 A 的解耦 draw 核心覆盖同一渲染代码
    window.grabWindow();
    const auto actualApi = window.rendererInterface()->graphicsApi();
    if (actualApi == QSGRendererInterface::GraphicsApi::Software
        || actualApi == QSGRendererInterface::GraphicsApi::Unknown) {
        std::printf("SKIP 窗口链像素断言（scene graph 实际在用 software 后备，api=%d；"
                    "像素验证由路径 A 的直接 QRhi 读回覆盖）\n",
                    int(actualApi));
        return;
    }

    TerminalFrameData frame;
    check(buildTerminalFrame(item.session()->renderState(), atlas, &frame),
          "窗口链：buildTerminalFrame");

    const QImage grab = window.grabWindow();
    check(!grab.isNull(), "窗口链：grabWindow 读回非空");
    if (grab.isNull())
        return;
    // grabWindow 产出设备无关位图；offscreen 平台 dpr=1 时与格子坐标 1:1
    const float cw = float(frame.cellPx.width());
    const float ch = float(frame.cellPx.height());
    const int ink = countInkPixels(grab, QRect(0, 0, int(5 * cw), int(ch)), frame.bgColor);
    check(ink > 30, "窗口链：字形墨水存在（HELLO 区域）", QString::number(ink));
}

} // namespace

int main(int argc, char **argv)
{
    // 绝不开桌面窗口：平台未显式指定时强制 offscreen
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM"))
        qputenv("QT_QPA_PLATFORM", "offscreen");
    // 尝试把 Quick 场景图拉到 RHI（路径 B 需要）；offscreen 平台仍会强制
    // software 场景图（见 runWindowGrabTests 的 SKIP 分支），届时像素验证
    // 由路径 A 覆盖
#if defined(Q_OS_MACOS)
    if (!qEnvironmentVariableIsSet("QSG_RHI_BACKEND"))
        qputenv("QSG_RHI_BACKEND", "metal");
#else
    if (!qEnvironmentVariableIsSet("QSG_RHI_BACKEND"))
        qputenv("QSG_RHI_BACKEND", "opengl");
#endif

    QGuiApplication app(argc, argv);
    // offscreen 平台插件把 Quick 默认 graphicsApi 设成 Software——建首窗前
    // 用官方 API 改回 RHI（能否生效随平台/版本，路径 B 有实际 API 兜底）
#if defined(Q_OS_MACOS)
    if (!qEnvironmentVariableIsSet("QT_QUICK_BACKEND"))
        QQuickWindow::setGraphicsApi(QSGRendererInterface::GraphicsApi::Metal);
#else
    if (!qEnvironmentVariableIsSet("QT_QUICK_BACKEND"))
        QQuickWindow::setGraphicsApi(QSGRendererInterface::GraphicsApi::OpenGL);
#endif

    QTimer watchdog;
    watchdog.setSingleShot(true);
    QObject::connect(&watchdog, &QTimer::timeout, [] {
        qWarning("render_test 全局看门狗超时（%dms），退出", kGlobalWatchdogMs);
        std::exit(2);
    });
    watchdog.start(kGlobalWatchdogMs);

    const QString cwd =
        QDir(QDir::tempPath()).filePath(QStringLiteral("steer-render-test"));
    QDir().mkpath(cwd);

    GlyphAtlas atlas;
    atlas.configure(QFontDatabase::systemFont(QFontDatabase::FixedFont), 1.0);
    check(atlas.cellWidth() > 0 && atlas.cellHeight() > 0, "atlas 度量");
    {
        // atlas 单元：同键二次命中复用槽位
        const GlyphAtlas::Rect first = atlas.glyph(QStringLiteral("A"), false, false, false);
        const GlyphAtlas::Rect second = atlas.glyph(QStringLiteral("A"), false, false, false);
        check(first.x == second.x && first.y == second.y, "atlas 同键命中复用");
        const GlyphAtlas::Rect blank = atlas.glyph(QStringLiteral("  "), false, false, false);
        check(blank.x == 0 && blank.y == 0 && blank.w <= 2, "atlas 空白簇落保留透明区");
    }

    runKeyMapTests();
    runCursorQuadsTests();

    g_rhi.rhi = createTestRhi();
    if (g_rhi.rhi) {
        runDirectRhiTests(&atlas, cwd);
        // PR4b：选区/复制粘贴/手势/鼠标编码/滚动/光标样式/preedit（同一
        // rhi 存活期内自建 target，与路径 A 同一读回框架）
        runPr4bTests(&atlas, cwd);
        destroyTestRhi();
    } else {
        ++g_failures;
        std::printf("FAIL rhi 创建（路径 A 不可用）\n");
    }

    runInputMethodItemTests();

    runWindowGrabTests(&atlas, cwd);

    if (g_failures == 0)
        std::printf("ALL PASS\n");
    else
        std::printf("FAILURES: %d\n", g_failures);
    return g_failures == 0 ? 0 : 1;
}
