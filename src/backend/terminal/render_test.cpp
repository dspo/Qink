// render_test：PR4a 渲染核心 headless 像素回归（docs/terminal-architecture.md
// §11 PR4、§12）。纯离屏，绝不打开桌面窗口：
//   * 进程级兜底：QT_QPA_PLATFORM 未显式指定时强制 offscreen。
//   * 路径 A（主验，不依赖 QML 窗口）：TerminalSession（真 Pty + printf 夹具）
//     → buildTerminalFrame 建帧 → 自建 QRhi（macOS 默认 Metal，其余 OpenGL）
//     + QRhiTextureRenderTarget → TerminalRenderer::drawFrame（与 QQuickRhiItem
//     路径同一份 draw 核心）→ beginOffscreenFrame 保证读回在帧末就绪 →
//     QRhiReadbackResult 读回像素断言（背景精确、字形墨水、光标块、sendKey
//     退格、CJK 双格）。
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

// ---- 路径 B：QQuickWindow 直挂 TerminalItem + grabWindow ----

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

    g_rhi.rhi = createTestRhi();
    if (g_rhi.rhi) {
        runDirectRhiTests(&atlas, cwd);
        destroyTestRhi();
    } else {
        ++g_failures;
        std::printf("FAIL rhi 创建（路径 A 不可用）\n");
    }

    runWindowGrabTests(&atlas, cwd);

    if (g_failures == 0)
        std::printf("ALL PASS\n");
    else
        std::printf("FAILURES: %d\n", g_failures);
    return g_failures == 0 ? 0 : 1;
}
