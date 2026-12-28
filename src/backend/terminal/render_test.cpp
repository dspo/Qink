// render_test：渲染核心 headless 像素回归（PR4a + PR4b + QSG 迁移，
// docs/terminal-architecture.md §11 PR4、§12）。纯离屏，绝不打开桌面窗口：
//   * 进程级兜底：QT_QPA_PLATFORM 未显式指定时强制 offscreen。注意：
//     offscreen 平台插件不支持创建 GL 上下文（createPlatformOpenGLContext
//     不支持），像素组需要真实平台（macOS 默认 cocoa 的隐藏窗口，从不
//     show()）——要跑像素组时显式 QT_QPA_PLATFORM=cocoa。
//   * 帧逻辑（无 GPU，主验）：TerminalSession（真 Pty + printf 夹具）→
//     buildTerminalFrame 建帧 → 实例级断言（实例数/光标块/选区反转/CJK
//     双格/blink 相位/preedit 实例/backspace 光标），外加 sendKey 键盘闭环、
//     选区手势、复制粘贴、鼠标 SGR 编码闭环、视口滚动。纯函数组：光标样式
//     quad 几何（terminalCursorQuads）、键位映射、standalone item 的
//     ImCursorRectangle / ImHints / 闪烁半周期翻转。
//   * 像素（窗口链）：QQuickRenderControl + OpenGL 离屏 FBO。offscreen 平台
//     的默认场景图是 software（自定义 QSGMaterial 不可渲染，§6.3），公开 API
//     里驱动真实管线的离屏途径是 render control：自备 QOpenGLContext +
//     纹理 render target，帧末 glReadPixels 读回断言。OpenGL 三大桌面都在。
//     场景图配置关闭 2D 深度缓冲（纹理渲染目标没有深度附件，深度读值在
//     Metal-GL 上未定义），渲染按提交顺序画家算法进行。断言含 #6 padding
//     内缩：边缘留白 ≥ padding、底色满幅、边缘格鼠标映射（坐标 +pad 取样）。
// 逐条 PASS/FAIL，任一失败退出码非 0。环境变量：
//   STEER_RENDER_TEST_SKIP_PIXELS = 1（跳过像素组，用于无 GL 的 CI）
// DPR 腿（make terminal-tests / 像素回归）：--dpr N 把有效 DPR 钉在恰为 N
//   （1 或 2）——不等于时 re-exec 自身并改写 QT_SCALE_FACTOR（cocoa 实测：
//   QScreen::devicePixelRatio 已把 scale 合成在内，故新 scale = 旧 scale ×
//   N ÷ 屏幕 dpr），父进程不跑测试只透传退出码；像素组打印实跑 DPR 并
//   断言等于请求值，宿主显示器 1×/2× 都跑得出同结论。
#include <QClipboard>
#include <QColor>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QFontInfo>
#include <QGuiApplication>
#include <QImage>
#include <QInputMethodEvent>
#include <QJsonDocument>
#include <QJsonObject>
#include <QKeyEvent>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFunctions>
#include <QProcess>
#include <QQuickGraphicsConfiguration>
#include <QQuickGraphicsDevice>
#include <QQuickRenderControl>
#include <QQuickRenderTarget>
#include <QQuickWindow>
#include <QScopeGuard>
#include <QScreen>
#include <QStringList>
#include <QThread>
#include <QTimer>
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <functional>
#include <memory>

#include "GlyphAtlas.h"
#include "TerminalFont.h"
#include "TerminalItem.h"
#include "TerminalRenderer.h"
#include "TerminalSession.h"
#include "ui/TerminalRowCache.h"

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;
constexpr int kWaitTimeoutMs = 20 * 1000;

int g_failures = 0;

void check(bool ok, const char *name, const QString &detail = {}) {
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
QStringList readRows(TerminalSession *session) {
    QStringList rows;
    auto snap = session ? session->snapshot() : nullptr;
    if (!snap) return rows;
    for (const auto &row : snap->screen_rows) {
        QString line;
        if (row) {
            for (const RenderedCell &cell : row->cells) {
                const std::string t = row->cellString(cell);
                if (t.empty())
                    line += QLatin1Char(' ');
                else
                    line += QString::fromStdString(t);
            }
        }
        while (line.size() < static_cast<int>(snap->cols)) line += QLatin1Char(' ');
        rows.append(line);
    }
    return rows;
}

bool buildFrameForSession(TerminalSession *session, GlyphAtlas *atlas, TerminalFrameData *out,
                          const TerminalFrameOptions &options = {}) {
    auto snap = session ? session->snapshot() : nullptr;
    if (!snap) return false;
    return buildTerminalFrame(*snap, atlas, out, options);
}
bool waitForRowText(TerminalSession *session, const QString &needle) {
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(kWaitTimeoutMs)) {
        const QStringList rows = readRows(session);
        for (const QString &row : rows) {
            // 宽字符尾格在行文本里是空格（spacer 不产字形），先压掉再比
            if (QString(row).remove(QLatin1Char(' ')).contains(needle)) return true;
        }
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    const QStringList rows = readRows(session);
    for (int i = 0; i < rows.size(); ++i) {
        const QString &trimmed = rows[i];
        if (!trimmed.trimmed().isEmpty()) qWarning("row[%d] = %s", i, qPrintable(trimmed));
    }
    return false;
}

// 轮询到「帧谓词成立」（光标样式等非文本 vt 状态）
bool waitForFrameCondition(TerminalSession *session, GlyphAtlas *atlas,
                           const std::function<bool(const TerminalFrameData &)> &predicate,
                           TerminalFrameData *out = nullptr) {
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(kWaitTimeoutMs)) {
        TerminalFrameData frame;
        if (buildFrameForSession(session, atlas, &frame) && predicate(frame)) {
            if (out) *out = frame;
            return true;
        }
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    if (out) {
        TerminalFrameData last;
        buildFrameForSession(session, atlas, &last);
        *out = last;
    }
    return false;
}

bool colorNear(const QColor &a, const QColor &b, int tolerance = 6) {
    return qAbs(a.red() - b.red()) <= tolerance && qAbs(a.green() - b.green()) <= tolerance &&
           qAbs(a.blue() - b.blue()) <= tolerance;
}

// 区域内「显著异于背景」的像素数（墨水/反色块的存在性度量）
int countInkPixels(const QImage &image, const QRect &region, const QColor &bg, int threshold = 24) {
    int count = 0;
    const QRect clipped = region.intersected(image.rect());
    for (int y = clipped.top(); y <= clipped.bottom(); ++y) {
        for (int x = clipped.left(); x <= clipped.right(); ++x) {
            const QColor px = image.pixelColor(x, y);
            if (qAbs(px.red() - bg.red()) > threshold ||
                qAbs(px.green() - bg.green()) > threshold ||
                qAbs(px.blue() - bg.blue()) > threshold)
                ++count;
        }
    }
    return count;
}

// 帧的格子像素度量（float 折算帮手，测试里反复用）
float cellW(const TerminalFrameData &frame) { return static_cast<float>(frame.cellPx.width()); }
float cellH(const TerminalFrameData &frame) { return static_cast<float>(frame.cellPx.height()); }

// 区域内「接近指定色」的像素数（选区 fg 块 / 光标块的存在性度量）
int countColorPixels(const QImage &image, const QRect &region, const QColor &color,
                     int tolerance = 16) {
    int count = 0;
    const QRect clipped = region.intersected(image.rect());
    for (int y = clipped.top(); y <= clipped.bottom(); ++y) {
        for (int x = clipped.left(); x <= clipped.right(); ++x) {
            if (colorNear(image.pixelColor(x, y), color, tolerance)) ++count;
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
FixtureSession startFixture(int cols, int rows, const char *cmd, const QString &cwd) {
    FixtureSession f;
    f.session = std::make_unique<TerminalSession>();
    bool started = false;
    QString failReason;
    QObject::connect(f.session.get(), &TerminalSession::started, [&started] { started = true; });
    QObject::connect(f.session.get(), &TerminalSession::failed,
                     [&failReason](const QString &reason) { failReason = reason; });
    f.session->start(QStringLiteral("/bin/sh"), cwd, {}, cols, rows,
                     {QStringLiteral("-c"), QString::fromUtf8(cmd)});
    {
        QElapsedTimer waitStart;
        waitStart.start();
        while (!started && failReason.isEmpty() && waitStart.elapsed() < 5000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(5);
        }
    }
    f.ok = started;
    if (!failReason.isEmpty()) qWarning("session 启动失败：%s", qPrintable(failReason));
    return f;
}

// ---- 像素验证基建：QQuickRenderControl + OpenGL 离屏 FBO ----
// offscreen 平台的默认场景图是 software（自定义 QSGMaterial 不可渲染）；
// render control 自备 GL 环境驱动真实管线，全程公开 API（无 GuiPrivate）。

struct GlHarness {
    QQuickRenderControl *control = nullptr;
    QQuickWindow *window = nullptr;
    QOpenGLContext *gl = nullptr;
    QOffscreenSurface *surface = nullptr;
    QOpenGLFunctions *fns = nullptr;
    TerminalItem *item = nullptr;
    GLuint colorTex = 0;
    GLuint fbo = 0;
    QSize size;        // item 逻辑尺寸
    QSize deviceSize;  // 渲染目标尺寸 = size × dpr（readback 同尺寸）
    bool initialized = false;

    bool create(const QSize &sz) {
        size = sz;
        // 静态场景图 API 钉在 OpenGL：与下面的 GL 设备/纹理 render target
        // 同一 API 族（不钉时 macOS 默认 Metal，与 GL 资源不一致 → 黑帧）
        QQuickWindow::setGraphicsApi(QSGRendererInterface::GraphicsApi::OpenGL);
        // 关闭 2D 深度缓冲：纹理渲染目标没有深度附件，而批渲染器的 2D 深度
        // 路径（zorder + depthTest）假定有深度——缺失时 Metal-GL 深度读值
        // 未定义，随机吞片段（整帧黑屏）。深度关闭后场景按提交顺序画家算法
        // 渲染（对终端：背景 quad → 背景 cells → 字形，顺序天然正确）
        QQuickGraphicsConfiguration conf;
        conf.setDepthBufferFor2D(false);
        control = new QQuickRenderControl;
        window = new QQuickWindow(control);
        window->setGraphicsConfiguration(conf);
        window->setGeometry(0, 0, sz.width(), sz.height());

        QSurfaceFormat format = QSurfaceFormat::defaultFormat();
        format.setDepthBufferSize(0);
        format.setStencilBufferSize(0);
        gl = new QOpenGLContext;
        gl->setFormat(format);
        if (!gl->create()) return false;
        surface = new QOffscreenSurface;
        surface->setFormat(format);
        surface->create();
        if (!gl->makeCurrent(surface)) return false;
        fns = gl->functions();

        // 官方 rendercontrol_opengl 示例流程：纹理 + render target 挂在
        // sceneGraphInitialized（initialize 内部同步发）；graphics device 在
        // initialize 前。纹理尺寸 = window size × dpr（官方示例同款）
        QObject::connect(window, &QQuickWindow::sceneGraphInitialized, window, [this] {
            const qreal dpr = window->effectiveDevicePixelRatio();
            deviceSize =
                QSize(static_cast<int>(size.width() * dpr), static_cast<int>(size.height() * dpr));
            fns->glGenTextures(1, &colorTex);
            fns->glBindTexture(GL_TEXTURE_2D, colorTex);
            fns->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, deviceSize.width(), deviceSize.height(), 0,
                              GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
            fns->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
            fns->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
            // RT 携带 dpr：否则场景图投影按 1× 画，内容只占
            // 目标左上 1/4（本 harness 实证）
            QQuickRenderTarget rt = QQuickRenderTarget::fromOpenGLTexture(colorTex, deviceSize);
            rt.setDevicePixelRatio(window->effectiveDevicePixelRatio());
            window->setRenderTarget(rt);
        });
        window->setGraphicsDevice(QQuickGraphicsDevice::fromOpenGLContext(gl));
        initialized = control->initialize();
        if (!initialized) return false;

        // 读回用 FBO：挂同一张纹理（场景图自己包一层 FBO 渲染）
        if (!gl->makeCurrent(surface)) return false;
        fns->glGenFramebuffers(1, &fbo);
        fns->glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        fns->glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, colorTex,
                                    0);
        if (fns->glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) return false;

        item = new TerminalItem(window->contentItem());
        item->setSize(QSizeF(size));
        return true;
    }

    // 完整一轮：polish / begin / sync / render / end。顺序对齐官方
    // rendercontrol_opengl 示例（makeCurrent → begin → polish → sync →
    // render → end）；sync/render 契约要求 frame 内
    void renderFrame() const {
        // 先泵一拍 GUI 事件：session worker 的 frameReady 经 queued 投递后才
        // 调 refresh()->polish()；真实事件循环常驻，render harness 需手动补。
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        if (!gl->makeCurrent(surface)) return;
        control->polishItems();
        control->beginFrame();
        control->sync();
        control->render();
        control->endFrame();
    }

    QImage grabPixels() const {
        if (!gl->makeCurrent(surface)) return {};
        QImage image(deviceSize, QImage::Format_RGBA8888);
        fns->glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        fns->glReadPixels(0, 0, deviceSize.width(), deviceSize.height(), GL_RGBA, GL_UNSIGNED_BYTE,
                          image.bits());
        gl->doneCurrent();
        // GL 读回原点在左下 → 翻回 UI 坐标（顶行在前）；镜像/翻转回归由
        // 「HELLO 落左上 + 红块落已知格」的非对称落点断言兜住
        return image.flipped(Qt::Orientation::Vertical);
    }

    // 帧外重建渲染目标（全屏 TUI 阶段的缩放腿）：窗口逻辑尺寸变化后 RT 纹理
    // 与读回 FBO 按新 deviceSize 重开。与 create 的 sceneGraphInitialized
    // 路径同一套折算/装配；setRenderTarget 只许在 beginFrame 之外调（调用
    // 点都在两次 renderFrame 之间，天然帧外）
    void resize(const QSize &sz) {
        size = sz;
        window->setGeometry(0, 0, sz.width(), sz.height());
        if (!gl->makeCurrent(surface)) return;
        if (fbo) fns->glDeleteFramebuffers(1, &fbo);
        if (colorTex) fns->glDeleteTextures(1, &colorTex);
        const qreal dpr = window->effectiveDevicePixelRatio();
        deviceSize =
            QSize(static_cast<int>(size.width() * dpr), static_cast<int>(size.height() * dpr));
        fns->glGenTextures(1, &colorTex);
        fns->glBindTexture(GL_TEXTURE_2D, colorTex);
        fns->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, deviceSize.width(), deviceSize.height(), 0,
                          GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
        fns->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        fns->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        fns->glGenFramebuffers(1, &fbo);
        fns->glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        fns->glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, colorTex,
                                    0);
        if (fns->glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) return;
        // RT 携带 dpr（create 同款注释）：否则场景图投影按 1× 画
        QQuickRenderTarget rt = QQuickRenderTarget::fromOpenGLTexture(colorTex, deviceSize);
        rt.setDevicePixelRatio(dpr);
        window->setRenderTarget(rt);
    }

    void destroy() {
        delete item;
        item = nullptr;
        control->invalidate();
        delete window;
        window = nullptr;
        delete control;
        control = nullptr;
        // 节点析构里 QSGTexture::deleteLater 已入队：排干延迟删除再拆 GL
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        if (gl && gl->makeCurrent(surface)) {
            if (colorTex) fns->glDeleteTextures(1, &colorTex);
            if (fbo) fns->glDeleteFramebuffers(1, &fbo);
            gl->doneCurrent();
        }
        delete surface;
        surface = nullptr;
        delete gl;
        gl = nullptr;
        fns = nullptr;
        colorTex = 0;
        fbo = 0;
    }
};

// Stage item：独立 session（printf 夹具）+ 独立渲染 item（窗口复用）。
// ESC 序列注入不走 sendKey/pasteText（key encoder 拒绝控制字节、paste 路径
// 安全净化——终端输入语义如此），样式统一烤进 printf 夹具从 shell 输出正门
// 进入 vt
TerminalItem *spawnStageItem(GlHarness &harness, const char *cmd, const QString &cwd, bool *okOut,
                             QQuickItem *parentItem = nullptr) {
    delete harness.item;  // 上一阶段 item（QQuickItem 析构经 SG 正常回收其节点树）
    harness.item = nullptr;
    QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);

    auto *item = new TerminalItem(parentItem ? parentItem : harness.window->contentItem());
    harness.item = item;
    item->setSize(QSizeF(harness.size));
    // 真窗里 TerminalSheet shown 时 forceActiveFocus；独立 render harness 也
    // 模拟聚焦态（否则「未聚焦空心 cursor」会让聚焦态像素断言全落空）。
    item->forceActiveFocus();

    bool started = false;
    QString failed;
    QObject::connect(item->session(), &TerminalSession::started, [&started] { started = true; });
    QObject::connect(item->session(), &TerminalSession::failed,
                     [&failed](const QString &reason) { failed = reason; });
    item->session()->start(QStringLiteral("/bin/sh"), cwd, {}, item->cols(), item->rows(),
                           {QStringLiteral("-c"), QString::fromUtf8(cmd)});
    {
        QElapsedTimer waitStart;
        waitStart.start();
        while (!started && failed.isEmpty() && waitStart.elapsed() < 5000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(5);
        }
    }
    if (!started) {
        ++g_failures;
        std::printf("FAIL 像素：stage session 启动（%s）\n", qPrintable(failed));
        if (okOut) *okOut = false;
        return nullptr;
    }
    if (okOut) *okOut = true;
    return item;
}

// ---- 键位映射（纯函数，headless）----

void runKeyMapTests() {
    check(TerminalItem::mapKey(Qt::Key_A) == GHOSTTY_KEY_A, "mapKey Key_A");
    check(TerminalItem::mapKey(Qt::Key_5) == GHOSTTY_KEY_DIGIT_5, "mapKey Key_5");
    check(TerminalItem::mapKey(Qt::Key_Enter) == GHOSTTY_KEY_ENTER, "mapKey Key_Enter");
    check(TerminalItem::mapKey(Qt::Key_Backspace) == GHOSTTY_KEY_BACKSPACE, "mapKey Backspace");
    check(TerminalItem::mapKey(Qt::Key_Escape) == GHOSTTY_KEY_ESCAPE, "mapKey Escape");
    check(TerminalItem::mapKey(Qt::Key_Up) == GHOSTTY_KEY_ARROW_UP, "mapKey Up");
    check(TerminalItem::mapKey(Qt::Key_F1) == GHOSTTY_KEY_F1, "mapKey F1");
    check(TerminalItem::mapKey(Qt::Key_unknown) == GHOSTTY_KEY_UNIDENTIFIED, "mapKey unknown");
#if defined(Q_OS_MACOS)
    // macOS Qt 默认交换物理 ⌘/⌃（#11 同源平台事实）：ControlModifier=物理 ⌘、
    // MetaModifier=物理 ⌃。mapModifiers 必须补偿回物理键位语义，否则
    // 物理 ⌃ 组合被编成 SUPER（上游 legacy 编码零输出，readline 全家失效）、
    // 物理 ⌘ 组合被编成 CTRL（C0 误码伤 shell）
    check(TerminalItem::mapModifiers(Qt::MetaModifier) == GHOSTTY_MODS_CTRL,
          "mapModifiers macOS 物理 ⌃（报 Meta）→ CTRL（readline 行首/行尾）");
    check(TerminalItem::mapModifiers(Qt::ControlModifier) == GHOSTTY_MODS_SUPER,
          "mapModifiers macOS 物理 ⌘（报 Control）→ SUPER");
    check(TerminalItem::mapModifiers(Qt::MetaModifier | Qt::AltModifier) ==
              (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT),
          "mapModifiers macOS 物理 ⌃⌥ → CTRL|ALT");
    check(TerminalItem::mapModifiers(Qt::ControlModifier | Qt::AltModifier) ==
              (GHOSTTY_MODS_SUPER | GHOSTTY_MODS_ALT),
          "mapModifiers macOS 物理 ⌘⌥ → SUPER|ALT");
    check(TerminalItem::mapModifiers(Qt::MetaModifier | Qt::ShiftModifier) ==
              (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_SHIFT),
          "mapModifiers macOS 物理 ⌃⇧ → CTRL|SHIFT");
    // 修饰键本体 Key 随同交换（Qt 源 qnsview_keys.mm 实证）：mapKey 出口
    // 换回物理键位，kitty report_all 下修饰键事件才 key/mods 一致
    check(TerminalItem::mapKey(Qt::Key_Meta) == GHOSTTY_KEY_CONTROL_LEFT,
          "mapKey macOS Key_Meta（物理 ⌃）→ CONTROL_LEFT");
    check(TerminalItem::mapKey(Qt::Key_Control) == GHOSTTY_KEY_META_LEFT,
          "mapKey macOS Key_Control（物理 ⌘）→ META_LEFT");
#else
    check(TerminalItem::mapModifiers(Qt::ControlModifier | Qt::AltModifier) ==
              (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT),
          "mapModifiers Ctrl|Alt");
    check(TerminalItem::mapModifiers(Qt::MetaModifier) == GHOSTTY_MODS_SUPER,
          "mapModifiers 物理 Super（Meta）→ SUPER");
#endif
    check(TerminalItem::mapModifiers(Qt::NoModifier) == 0, "mapModifiers 无修饰");
    // unshifted codepoint：mapKey 同一张 US 布局表的字面值（kitty CSI u 用）
    check(TerminalItem::unshiftedCodepoint(Qt::Key_A) == static_cast<uint32_t>('a'),
          "unshiftedCodepoint Key_A → 'a'");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_Z) == static_cast<uint32_t>('z'),
          "unshiftedCodepoint Key_Z → 'z'");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_5) == static_cast<uint32_t>('5'),
          "unshiftedCodepoint Key_5 → '5'");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_Minus) == static_cast<uint32_t>('-'),
          "unshiftedCodepoint Key_Minus → '-'");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_BracketLeft) == static_cast<uint32_t>('['),
          "unshiftedCodepoint Key_BracketLeft → '['");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_Space) == 0x20,
          "unshiftedCodepoint Key_Space → 0x20");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_yen) == 0xA5,
          "unshiftedCodepoint Key_yen → U+00A5（JIS 円号字面）");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_Enter) == 0 &&
              TerminalItem::unshiftedCodepoint(Qt::Key_Up) == 0,
          "unshiftedCodepoint 功能键 → 0（走编码器内建表）");
    check(TerminalItem::unshiftedCodepoint(Qt::Key_unknown) == 0, "unshiftedCodepoint 表外 → 0");
}

// ---- 剪贴板快捷键平台映射（#11，纯函数，headless）----
// 断言按「Qt 事件里实际出现的修饰位」写：macOS 物理 ⌘ 报 ControlModifier、
// 物理 ⌃ 报 MetaModifier（Qt 默认交换）；非 macOS 物理 Ctrl 即 ControlModifier。
void runClipboardShortcutTests() {
    using CS = TerminalItem::ClipboardShortcut;
    auto key = [](Qt::Key k, Qt::KeyboardModifiers mods) {
        return QKeyEvent(QEvent::KeyPress, k, mods);
    };
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_Insert, Qt::ShiftModifier)) == CS::Paste,
          "快捷键：Shift+Insert 粘贴别名");
    check(TerminalItem::matchClipboardShortcut(
              key(Qt::Key_Insert, Qt::ControlModifier | Qt::ShiftModifier)) == CS::None,
          "快捷键：Ctrl+Shift+Insert 不误触（别名只认 Shift+Insert）");

#if defined(Q_OS_MACOS)
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_C, Qt::ControlModifier)) == CS::Copy,
          "快捷键：物理 ⌘C（Qt::ControlModifier）→ 复制（#11 回归）");
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_V, Qt::ControlModifier)) == CS::Paste,
          "快捷键：物理 ⌘V（Qt::ControlModifier）→ 粘贴（#11 回归）");
    check(
        TerminalItem::matchClipboardShortcut(key(Qt::Key_A, Qt::ControlModifier)) == CS::SelectAll,
        "快捷键：物理 ⌘A → 全选");
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_V, Qt::MetaModifier)) == CS::None,
          "快捷键：物理 ⌃V（Qt::MetaModifier）不是粘贴");
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_C, Qt::MetaModifier)) == CS::None,
          "快捷键：物理 ⌃C（Qt::MetaModifier）不是复制（继续送 SIGINT）");
    check(TerminalItem::matchClipboardShortcut(
              key(Qt::Key_C, Qt::ControlModifier | Qt::ShiftModifier)) == CS::None,
          "快捷键：⌘⇧C 不误触复制");
#else
    check(TerminalItem::matchClipboardShortcut(
              key(Qt::Key_C, Qt::ControlModifier | Qt::ShiftModifier)) == CS::Copy,
          "快捷键：Ctrl+Shift+C → 复制");
    check(TerminalItem::matchClipboardShortcut(
              key(Qt::Key_V, Qt::ControlModifier | Qt::ShiftModifier)) == CS::Paste,
          "快捷键：Ctrl+Shift+V → 粘贴");
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_C, Qt::ControlModifier)) == CS::None,
          "快捷键：Ctrl+C 不拦截（必须继续送 SIGINT）");
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_V, Qt::ControlModifier)) == CS::None,
          "快捷键：Ctrl+V 不拦截（物理 Ctrl+V 不误触粘贴）");
    check(TerminalItem::matchClipboardShortcut(key(Qt::Key_A, Qt::ControlModifier)) == CS::None,
          "快捷键：Ctrl+A 不拦截（shell 行首）");
#endif
}

// ---- 光标样式 quad 几何（纯函数，无 GPU）----

void runCursorQuadsTests() {
    const QSize cell(10, 20);

    TerminalFrameData::Cursor block;
    block.visible = true;
    block.inViewport = true;
    check(terminalCursorQuads(block, cell).isEmpty(),
          "光标 quad：block 无独立 quad（42% 混色走 cursorTint 层）");

    TerminalFrameData::Cursor bar = block;
    bar.style = GHOSTTY_TERMINAL_CURSOR_STYLE_BAR;
    const QVector<QRectF> barQuads = terminalCursorQuads(bar, cell);
    check(barQuads.size() == 1 && barQuads[0].x() == 0 && barQuads[0].y() == 0 &&
              barQuads[0].height() == 20 && barQuads[0].width() >= 2,
          "光标 quad：bar 左缘竖条",
          QStringLiteral("%1 个 %2x%3")
              .arg(barQuads.size())
              .arg(barQuads.value(0).width())
              .arg(barQuads.value(0).height()));

    TerminalFrameData::Cursor underline = block;
    underline.style = GHOSTTY_TERMINAL_CURSOR_STYLE_UNDERLINE;
    const QVector<QRectF> underQuads = terminalCursorQuads(underline, cell);
    check(underQuads.size() == 1 && underQuads[0].y() + underQuads[0].height() == 20 &&
              underQuads[0].width() == 10 && underQuads[0].height() >= 2,
          "光标 quad：underline 底缘横条",
          QStringLiteral("y+h=%1").arg(underQuads.value(0).y() + underQuads.value(0).height()));

    TerminalFrameData::Cursor hollow = block;
    hollow.style = GHOSTTY_TERMINAL_CURSOR_STYLE_BLOCK_HOLLOW;
    const QVector<QRectF> hollowQuads = terminalCursorQuads(hollow, cell);
    check(hollowQuads.size() == 4, "光标 quad：hollow 四边描边",
          QString::number(hollowQuads.size()));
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
    wide.style = GHOSTTY_TERMINAL_CURSOR_STYLE_BAR;
    const QVector<QRectF> wideQuads = terminalCursorQuads(wide, cell);
    check(wideQuads.size() == 1 && wideQuads[0].x() == 40, "光标 quad：宽字符尾格锚定头格",
          QStringLiteral("x=%1").arg(wideQuads.value(0).x()));

    // 不可见/不在视口：无 quad
    TerminalFrameData::Cursor hidden = block;
    hidden.visible = false;
    check(terminalCursorQuads(hidden, cell).isEmpty(), "光标 quad：不可见无 quad");
    TerminalFrameData::Cursor offscreen = block;
    offscreen.inViewport = false;
    check(terminalCursorQuads(offscreen, cell).isEmpty(), "光标 quad：不在视口无 quad");
}

// ---- 帧逻辑断言（真 Pty session，无 GPU）----

void runFrameLogicTests(GlyphAtlas *atlas, const QString &cwd) {
    // 夹具 1：printf 'HELLO' 后 cat 常驻（退格回显要活的行纪律）
    FixtureSession hello = startFixture(80, 24, "printf 'HELLO'; cat", cwd);
    check(hello.ok, "session HELLO 启动");
    if (!hello.ok) return;
    check(waitForRowText(hello.session.get(), QStringLiteral("HELLO")), "vt 收全 HELLO 行");
    TerminalSession *session = hello.session.get();

    TerminalFrameData frame;
    check(buildFrameForSession(session, atlas, &frame), "buildTerminalFrame");
    check(frame.cols == 80 && frame.rows == 24, "网格 80x24",
          QStringLiteral("%1x%2").arg(frame.cols).arg(frame.rows));
    check(frame.cellPx.width() > 0 && frame.cellPx.height() > 0, "cell 像素度量有效");
    const float cw = static_cast<float>(frame.cellPx.width());
    const float ch = static_cast<float>(frame.cellPx.height());

    // P0-1 分流：默认底色格不产背景实例；5 个字形；光标（默认 bar）在
    // overlay 实体trip。
    check(frame.bgInstances.isEmpty(), "P0-1：默认底色格零背景实例",
          QString::number(frame.bgInstances.size()));
    check(frame.glyphInstances.size() == 5, "字形实例数 = 5",
          QString::number(frame.glyphInstances.size()));
    check(frame.cursorTintInstances.isEmpty(), "bar 光标不产 block 混色实例");
    check(frame.overlayBgInstances.size() == 1, "P0-2：bar 光标在 overlay 实体层",
          QString::number(frame.overlayBgInstances.size()));
    const bool cursorInstanceFound = std::any_of(
        frame.overlayBgInstances.cbegin(), frame.overlayBgInstances.cend(),
        [&](const TerminalCellInstance &i) {
            return i.x == 5 * cw && i.y == 0 &&
                   colorNear(QColor::fromRgbF(i.bg[0], i.bg[1], i.bg[2]), frame.fgColor, 16);
        });
    check(cursorInstanceFound, "光标 bar 实例（bg = 默认前景色）");

    check(frame.cursor.visible && frame.cursor.inViewport && frame.cursor.x == 5 &&
              frame.cursor.y == 0,
          "光标位置 (5,0)",
          QStringLiteral("v=%1 vp=%2 x=%3 y=%4")
              .arg(frame.cursor.visible)
              .arg(frame.cursor.inViewport)
              .arg(frame.cursor.x)
              .arg(frame.cursor.y));

    // atlas 源图墨水自检：H 槽位区域内应有非零 alpha 像素（区分「光栅化空」
    // 与「上传/采样问题」）
    {
        const GlyphAtlas::Rect hSlot = atlas->glyph(QStringLiteral("H"), false, false, false);
        int sourceInk = 0;
        const QImage &atlasImage = atlas->image();
        for (int y = hSlot.y; y < hSlot.y + hSlot.h; ++y) {
            for (int x = hSlot.x; x < hSlot.x + hSlot.w; ++x)
                sourceInk += qAlpha(atlasImage.pixel(x, y)) > 32 ? 1 : 0;
        }
        check(sourceInk > 10, "atlas 源图墨水（H 槽位）", QString::number(sourceInk));
    }

    // sendKey 键盘闭环：'a' 写 Pty → 行纪律回显 → vt 格子 'a' + 光标 6；
    // BACKSPACE → 行纪律擦除 → 光标回 5 且 'a' 被空格覆盖
    session->sendKey(
        {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_A, .utf8 = QByteArray("a")});
    bool typedSeen = false;
    bool backspaceSent = false;
    bool backspaceSeen = false;
    QElapsedTimer settle;
    settle.start();
    while (settle.elapsed() < kWaitTimeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        const QStringList rows = readRows(session);
        const QString row0 = rows.value(0);
        if (row0.startsWith(QLatin1String("HELLOa"))) typedSeen = true;
        if (typedSeen && !backspaceSent) {
            backspaceSent = true;
            session->sendKey(
                {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_BACKSPACE, .utf8 = {}});
        }
        if (typedSeen && row0.startsWith(QLatin1String("HELLO "))) backspaceSeen = true;
        TerminalFrameData nextFrame;
        buildFrameForSession(session, atlas, &nextFrame);
        if (backspaceSeen && nextFrame.cursor.x == 5) break;
        QThread::msleep(10);
    }
    TerminalFrameData afterBackspace;
    check(buildFrameForSession(session, atlas, &afterBackspace) && afterBackspace.cursor.x == 5,
          "sendKey BACKSPACE → vt 光标回 (5,0)",
          QStringLiteral("cursor=%1").arg(afterBackspace.cursor.x));
    check(backspaceSeen, "BACKSPACE 经行纪律回显（'a' 被擦除）");

    // 夹具 2：CJK 宽字符（双格 quad；尾格 spacer 不产字形实例；光标落 (4,0)）
    FixtureSession cjk = startFixture(80, 24, "printf '世界'", cwd);
    check(cjk.ok, "session CJK 启动");
    if (!cjk.ok) return;
    check(waitForRowText(cjk.session.get(), QStringLiteral("世界")), "vt 收全 CJK 行");
    TerminalFrameData cjkFrame;
    check(buildFrameForSession(cjk.session.get(), atlas, &cjkFrame), "buildTerminalFrame CJK");
    int wideCount = 0;
    for (const TerminalCellInstance &i : std::as_const(cjkFrame.glyphInstances))
        wideCount += qFuzzyCompare(i.w, 2 * cw) ? 1 : 0;
    check(cjkFrame.glyphInstances.size() == 2 && wideCount == 2 &&
              cjkFrame.overlayBgInstances.size() == 1,
          "CJK 实例 = 2 双格头（spacer 跳过）+ 1 overlay 光标",
          QStringLiteral("glyph=%1 wide=%2 overlay=%3")
              .arg(cjkFrame.glyphInstances.size())
              .arg(wideCount)
              .arg(cjkFrame.overlayBgInstances.size()));

    // ---- PR4b：选区实例反转（session 级）----
    session->setCellPixelSize(atlas->cellWidth(), atlas->cellHeight());
    session->selectLineAt(0, 0);
    check(session->hasSelection(), "PR4b：selectLineAt 建选区");
    check(session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：选区文本提取 = HELLO", session->selectionText());
    TerminalFrameData selFrame;
    check(buildFrameForSession(session, atlas, &selFrame), "PR4b：选区帧构建");
    bool selectionSwapFound = false;
    {
        auto selSnap = session->snapshot();
        const qreal alpha = selSnap ? selSnap->selection_alpha : 0.25;
        auto mix = [alpha](const QColor &dst, const QColor &src) {
            return QColor::fromRgbF(
                static_cast<float>(dst.redF() * (1.0 - alpha) + src.redF() * alpha),
                static_cast<float>(dst.greenF() * (1.0 - alpha) + src.greenF() * alpha),
                static_cast<float>(dst.blueF() * (1.0 - alpha) + src.blueF() * alpha));
        };
        const QColor expect = mix(selFrame.bgColor, selFrame.fgColor);
        for (const TerminalCellInstance &inst : std::as_const(selFrame.bgInstances)) {
            if (inst.x == 0 && inst.y == 0 &&
                colorNear(QColor::fromRgbF(inst.bg[0], inst.bg[1], inst.bg[2]), expect, 16))
                selectionSwapFound = true;
        }
    }
    check(selectionSwapFound, "PR4b：选中格实例底色按 selection_alpha 混色");
    session->clearSelection();
    check(!session->hasSelection(), "PR4b：clearSelection 清选区");

    // ---- PR4b：选区手势 / 双击词 / 三击行 / selectAll（session 级）----
    session->selectionPress(0, 0, 100, QPointF(0, 0));
    if (session->hasSelection())
        check(session->selectionText().trimmed() == QLatin1String("H"), "PR4b：手势单击选中单格",
              session->selectionText());
    else
        std::printf("INFO 手势单击未即时产生选区（库行为：拖拽才产出）\n");
    session->selectionDrag(
        4, 0, 150,
        QPointF(4 * atlas->cellWidth() + atlas->cellWidth() * 0.75, atlas->cellHeight() / 2.0), 640,
        400);
    check(session->hasSelection() && session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：手势拖拽 (0,0)→(4,0) = HELLO", session->selectionText());
    session->selectionRelease(4, 0);
    check(session->hasSelection(), "PR4b：release 不清选区");
    session->clearSelection();

    session->selectionPress(0, 0, 1000, QPointF(0, 0));
    session->selectionRelease(0, 0);
    session->selectionPress(0, 0, 1250, QPointF(0, 0));
    check(session->hasSelection() && session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：双击选词 = HELLO", session->selectionText());
    session->selectionRelease(0, 0);
    session->selectionPress(0, 0, 1500, QPointF(0, 0));
    check(session->hasSelection() && session->selectionText().trimmed() == QLatin1String("HELLO"),
          "PR4b：三击选行 = HELLO", session->selectionText());
    session->clearSelection();

    session->selectAll();
    check(session->hasSelection() && session->selectionText().contains(QLatin1String("HELLO")),
          "PR4b：selectAll 覆盖 HELLO");
    session->clearSelection();

    // ---- 双击取词的 CJK 词边界回归（#双击 address 选中半行）----
    // 判别性用例 = 全角冒号分词、全角 ！ 分词、CJK 文件名、左/右漂并集四条
    // （上游默认表下它们全红）；address/approve-with-comments 两条在默认表
    // 下同样通过，价值是 ASCII 语义不回退护栏。上游默认边界是纯 ASCII——
    // 「结论：approve-with-comments」粘成 27 列巨词，双击选词与双击拖拽的
    // 词并集都跨半行。残余边界见 TerminalSession kWordBoundaryCodepoints
    // 注释（本表是标点分词，非 UAX #29）
    FixtureSession wordSel =
        startFixture(80, 24,
                     "printf '结论：approve-with-comments (address comments and self-merge)"
                     "\\n太好了！我们赢了。\\n报告（终稿）.md'; cat",
                     cwd);
    check(wordSel.ok, "session CJK 取词启动");
    if (wordSel.ok) {
        check(waitForRowText(wordSel.session.get(), QStringLiteral("approve-with-comments")),
              "vt 收全 CJK 取词行");
        TerminalSession *wsSession = wordSel.session.get();
        wsSession->setCellPixelSize(atlas->cellWidth(), atlas->cellHeight());
        // 行位（视口顶起）：取词行 0 / 太好了行 1 / 报告行 2。列位：
        // 结论：=0-5（宽字符双格），approve-with-comments=6-26，空格 27，
        // '(' 28，address=29-35，comments=37-44；太好了！=0-7（！6-7），
        // 我们=8-11；报告=0-3，（终稿）=4-11，.md=12-14
        const int wordRow = 0;
        wsSession->selectWordAt(31, wordRow);
        check(wsSession->selectionText().trimmed() == QLatin1String("address"),
              "CJK 行双击取词：address 单词（ASCII 不回退护栏，非判别用例）",
              wsSession->selectionText());
        wsSession->selectWordAt(0, wordRow);
        check(wsSession->selectionText().trimmed() == QStringLiteral("结论"),
              "CJK 行双击取词：全角冒号是边界 → 结论（判别用例）", wsSession->selectionText());
        wsSession->selectWordAt(6, wordRow);
        check(wsSession->selectionText().trimmed() == QLatin1String("approve-with-comments"),
              "CJK 行双击取词：连字符保持词内（ASCII 不回退护栏）", wsSession->selectionText());
        // 手势双击 + 释放前左漂 3 格（真实误触路径，判别用例）：词并集必须
        // 止于相邻词（approve-with-comments (address），不得吞进「结论：」
        wsSession->selectionPress(31, wordRow, 1000,
                                  QPointF(31 * cw + cw / 2.0, wordRow * ch + ch / 2.0));
        wsSession->selectionRelease(31, wordRow);
        wsSession->selectionPress(31, wordRow, 1250,
                                  QPointF(31 * cw + cw / 2.0, wordRow * ch + ch / 2.0));
        check(wsSession->hasSelection() &&
                  wsSession->selectionText().trimmed() == QLatin1String("address"),
              "CJK 行手势双击 = address", wsSession->selectionText());
        wsSession->selectionDrag(26, wordRow, 1300,
                                 QPointF(26 * cw + cw / 2.0, wordRow * ch + ch / 2.0), 640, 400);
        check(
            wsSession->selectionText().trimmed() == QLatin1String("approve-with-comments (address"),
            "CJK 行双击左漂：词并集止于相邻词（不吞「结论：」）", wsSession->selectionText());
        wsSession->selectionRelease(26, wordRow);
        // 右漂对称用例（判别用例，钉并集上界）：向右漂进 comments，
        // 并集 = address comments，不得越过空格吞进更远内容
        wsSession->selectionPress(31, wordRow, 2000,
                                  QPointF(31 * cw + cw / 2.0, wordRow * ch + ch / 2.0));
        wsSession->selectionRelease(31, wordRow);
        wsSession->selectionPress(31, wordRow, 2250,
                                  QPointF(31 * cw + cw / 2.0, wordRow * ch + ch / 2.0));
        wsSession->selectionDrag(38, wordRow, 2300,
                                 QPointF(38 * cw + cw / 2.0, wordRow * ch + ch / 2.0), 640, 400);
        check(wsSession->selectionText().trimmed() == QLatin1String("address comments"),
              "CJK 行双击右漂：词并集上界 = address comments", wsSession->selectionText());
        wsSession->selectionRelease(38, wordRow);
        // 全角句子终止符分词（判别用例，th_04PQK4）：！是边界，双击不吞
        // 「太好了」；「我们赢了」整段取到是连续汉字无标点的既定残余边界
        // （标点分词非 UAX #29，见 kWordBoundaryCodepoints 注释）
        wsSession->selectWordAt(8, wordRow + 1);
        check(wsSession->selectionText().trimmed() == QStringLiteral("我们赢了"),
              "全角 ！ 分词：左边界生效不吞 太好了（汉字连续段整段取=残余边界）",
              wsSession->selectionText());
        // CJK 文件名文档性用例（th_3NGNM4）：含全角括号的文件名被（）
        // 切开——中文分句优先于整名双击的有意取舍
        wsSession->selectWordAt(0, wordRow + 2);
        check(wsSession->selectionText().trimmed() == QStringLiteral("报告"),
              "CJK 文件名取舍：报告（终稿）.md 双击 = 报告（有意取舍）",
              wsSession->selectionText());
        wsSession->clearSelection();
    }

    // ---- PR4b：复制粘贴闭环（bracketed paste）----
    session->selectLineAt(0, 0);
    check(session->selectionText().trimmed() == QLatin1String("HELLO"), "PR4b：复制前选区就绪");
    check(session->pasteText(QStringLiteral("XYZ")), "PR4b：pasteText 写入 Pty");
    bool pastedSeen = false;
    {
        QElapsedTimer pasteTimer;
        pasteTimer.start();
        TerminalFrameData pastedFrame;
        while (pasteTimer.elapsed() < kWaitTimeoutMs) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            if (buildFrameForSession(session, atlas, &pastedFrame) && pastedFrame.cursor.x == 8) {
                const QStringList rows = readRows(session);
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

    // ---- PR4b：preedit 实例级（overlay 三实例结构）----
    {
        TerminalFrameData baseFrame;
        check(buildFrameForSession(session, atlas, &baseFrame), "PR4b：preedit 基线帧构建");
        TerminalFrameOptions options;
        options.preedit.visible = true;
        options.preedit.cursorX = 8;
        options.preedit.cursorY = 0;
        options.preedit.text = QStringLiteral("中a");
        TerminalFrameData preeditFrame;
        check(buildFrameForSession(session, atlas, &preeditFrame, options), "PR4b：preedit 帧构建");
        check(preeditFrame.gridSignature == baseFrame.gridSignature &&
                  preeditFrame.bgInstances.size() == baseFrame.bgInstances.size() &&
                  preeditFrame.glyphInstances.size() == baseFrame.glyphInstances.size(),
              "PR4b：preedit 不改变主网格（P0-2）");
        check(preeditFrame.overlayGlyphInstances.size() == 2 &&
                  preeditFrame.overlayBgInstances.size() >= 6,
              "PR4b：preedit 每簇三实例（中=2格簇 + a=1格簇）",
              QStringLiteral("overlayGlyph=%1 overlayBg=%2")
                  .arg(preeditFrame.overlayGlyphInstances.size())
                  .arg(preeditFrame.overlayBgInstances.size()));
    }

    // ---- PR4b：光标样式 vt → 帧（DECSCUSR）+ 闪烁相位 ----
    {
        FixtureSession bar = startFixture(80, 24, "printf '\\033[6 q'; cat", cwd);
        check(bar.ok, "PR4b：bar 光标会话启动");
        if (bar.ok) {
            TerminalFrameData barFrame;
            const bool ok = waitForFrameCondition(
                bar.session.get(), atlas,
                [](const TerminalFrameData &f) {
                    return f.cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_BAR &&
                           !f.cursor.blinking;
                },
                &barFrame);
            check(ok, "PR4b：DECSCUSR 6 → steady bar 样式（vt → 帧）");
            check(!barFrame.cursor.blinking, "PR4b：steady bar 不闪烁");
            check(terminalCursorQuads(barFrame.cursor, barFrame.cellPx).size() == 1,
                  "PR4b：bar 光标 quad 1 条");
        }
    }
    {
        FixtureSession blink = startFixture(80, 24, "printf '\\033[5 q'; cat", cwd);
        check(blink.ok, "PR4b：blink bar 会话启动");
        if (blink.ok) {
            TerminalFrameData blinkFrame;
            const bool ok = waitForFrameCondition(
                blink.session.get(), atlas,
                [](const TerminalFrameData &f) { return f.cursor.blinking; }, &blinkFrame);
            check(ok, "PR4b：DECSCUSR 5 → blinking（vt → 帧）");
            TerminalFrameOptions offPhase;
            offPhase.cursorBlinkOn = false;
            TerminalFrameData offFrame;
            check(buildFrameForSession(blink.session.get(), atlas, &offFrame, offPhase),
                  "PR4b：blink off 相位帧构建");
            check(offFrame.bgInstances.isEmpty() && offFrame.glyphInstances.isEmpty() &&
                      offFrame.cursorTintInstances.isEmpty() &&
                      offFrame.overlayBgInstances.isEmpty() &&
                      offFrame.overlayGlyphInstances.isEmpty(),
                  "PR4b：blink off 相位无光标实例");
            TerminalFrameData onFrame;
            check(buildFrameForSession(blink.session.get(), atlas, &onFrame),
                  "PR4b：blink on 相位帧构建");
            check(onFrame.overlayBgInstances.size() == 1 && onFrame.bgInstances.isEmpty() &&
                      onFrame.glyphInstances.isEmpty() &&
                      onFrame.gridSignature == offFrame.gridSignature,
                  "PR4b：blink on 相位 1 条 bar overlay 实例且主网格不变",
                  QString::number(onFrame.overlayBgInstances.size()));
        }
    }
    {
        FixtureSession underline = startFixture(80, 24, "printf '\\033[4 q'; cat", cwd);
        check(underline.ok, "PR4b：underline 光标会话启动");
        if (underline.ok) {
            TerminalFrameData ulFrame;
            const bool ok = waitForFrameCondition(
                underline.session.get(), atlas,
                [](const TerminalFrameData &f) {
                    return f.cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_UNDERLINE;
                },
                &ulFrame);
            check(ok, "PR4b：DECSCUSR 4 → underline 样式（vt → 帧）");
            check(terminalCursorQuads(ulFrame.cursor, ulFrame.cellPx).size() == 1,
                  "PR4b：underline 光标 quad 1 条");
        }
    }

    // ---- PR4b：鼠标编码闭环（SGR → cat -v 回显）----
    {
        FixtureSession mouse =
            startFixture(80, 24, "printf 'M\\033[?1002h\\033[?1006h'; cat -v", cwd);
        check(mouse.ok, "PR4b：鼠标跟踪会话启动");
        if (mouse.ok) {
            TerminalSession *ms = mouse.session.get();
            check(waitForRowText(ms, QStringLiteral("M")), "PR4b：鼠标夹具 tracking 就绪");
            const float mcw = static_cast<float>(atlas->cellWidth());
            const float mch = static_cast<float>(atlas->cellHeight());
            const QPointF posPx(2 * mcw + mcw / 2, 3 * mch + mch / 2);  // cell (2,3)
            const QSizeF surface(80 * mcw, 24 * mch);
            const QSizeF cell(mcw, mch);
            ms->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, GHOSTTY_MOUSE_BUTTON_LEFT, 0, posPx, surface,
                          cell);
            bool pressSeen = false;
            QElapsedTimer mouseTimer;
            mouseTimer.start();
            while (mouseTimer.elapsed() < kWaitTimeoutMs && !pressSeen) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                pressSeen = readRows(ms).join(QLatin1Char('\n')).contains(QLatin1String("<0;3;4M"));
                if (!pressSeen) QThread::msleep(10);
            }
            check(pressSeen, "PR4b：鼠标 press SGR 编码闭环（<0;3;4M 回显）");
            ms->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, GHOSTTY_MOUSE_BUTTON_LEFT, 0, posPx,
                          surface, cell);
            bool releaseSeen = false;
            mouseTimer.restart();
            while (mouseTimer.elapsed() < kWaitTimeoutMs && !releaseSeen) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                releaseSeen =
                    readRows(ms).join(QLatin1Char('\n')).contains(QLatin1String("<0;3;4m"));
                if (!releaseSeen) QThread::msleep(10);
            }
            check(releaseSeen, "PR4b：鼠标 release SGR 编码闭环（<0;3;4m 回显）");

            const bool wheelEncoded = ms->sendMouseWheel(true, 0, posPx, surface, cell);
            check(wheelEncoded, "PR4b：wheel 走鼠标编码（跟踪模式）");
            bool wheelSeen = false;
            mouseTimer.restart();
            while (mouseTimer.elapsed() < kWaitTimeoutMs && !wheelSeen) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                wheelSeen = readRows(ms).join(QLatin1Char('\n')).contains(QLatin1String("<64;"));
                if (!wheelSeen) QThread::msleep(10);
            }
            check(wheelSeen, "PR4b：wheel SGR 编码闭环（button 64 回显）");
        }
    }

    // ---- PR4b：视口滚动 ----
    {
        FixtureSession scroll =
            startFixture(80, 24,
                         "i=1; while [ $i -le 120 ]; do printf 'L%03d\\n' \"$i\";"
                         " i=$((i+1)); done; cat",
                         cwd);
        check(scroll.ok, "PR4b：滚动会话启动");
        if (scroll.ok) {
            TerminalSession *ss = scroll.session.get();
            QElapsedTimer scrollTimer;
            scrollTimer.start();
            QStringList before;
            while (scrollTimer.elapsed() < kWaitTimeoutMs) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                before = readRows(ss);
                if (before.join(QLatin1Char('\n')).contains(QLatin1String("L120"))) break;
                QThread::msleep(10);
            }
            check(before.join(QLatin1Char('\n')).contains(QLatin1String("L120")),
                  "PR4b：120 行输出落定");

            const bool wheelLocal =
                !ss->sendMouseWheel(true, 0, QPointF(0, 0), QSizeF(640, 400),
                                    QSizeF(atlas->cellWidth(), atlas->cellHeight()));
            check(wheelLocal, "PR4b：无跟踪时 wheel 零输出（落本地滚回）");

            ss->scrollViewport(-10);
            QStringList after;
            auto shifted = [&] {
                after = readRows(ss);
                bool ok = after.size() == before.size();
                for (int i = 0; ok && i + 10 < after.size(); ++i) ok = after[i + 10] == before[i];
                return ok;
            };
            bool shiftedOk = false;
            {
                QElapsedTimer t;
                t.start();
                while (t.elapsed() < kWaitTimeoutMs) {
                    if (shifted()) {
                        shiftedOk = true;
                        break;
                    }
                    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                    QThread::msleep(10);
                }
            }
            check(shiftedOk, "PR4b：scrollViewport(-10) 视口行整体上移",
                  QStringLiteral("after.size=%1 before.size=%2")
                      .arg(after.size())
                      .arg(before.size()));
            ss->scrollViewport(10);
            QStringList restored;
            bool restoreOk = false;
            {
                QElapsedTimer t;
                t.start();
                while (t.elapsed() < kWaitTimeoutMs) {
                    restored = readRows(ss);
                    if (restored == before) {
                        restoreOk = true;
                        break;
                    }
                    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                    QThread::msleep(10);
                }
            }
            check(restoreOk, "PR4b：scrollViewport(+10) 恢复原视口");
        }
    }
}

// ---- PR4b：IME 光标矩形 + 闪烁计时（standalone item，无窗口）----

void runInputMethodItemTests() {
    TerminalItem item;
    check(item.cellWidth() > 0 && item.cellHeight() > 0, "IME item：默认字体度量就绪");
    const qreal cw = item.cellWidth();  // 无窗口 → dpr 1，逻辑坐标=设备像素
    const qreal ch = item.cellHeight();
    check(item.padding() == TerminalItem::kDefaultPadding && item.padding() > 0,
          "padding：默认内缩就位（逻辑像素）", QString::number(item.padding()));

    check(item.inputMethodQuery(Qt::ImEnabled).toBool(), "IME：ImEnabled");
    check(item.inputMethodQuery(Qt::ImHints).toInt() ==
              static_cast<int>(Qt::ImhNoAutoUppercase | Qt::ImhNoPredictiveText),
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
    check(rect == QRectF(item.padding() + 5 * cw, item.padding() + 2 * ch, cw, ch),
          "IME：ImCursorRectangle = padding 偏移 + 光标 cell 矩形",
          QStringLiteral("实际 %1,%2 %3x%4")
              .arg(rect.x())
              .arg(rect.y())
              .arg(rect.width())
              .arg(rect.height()));
    check(item.cursorBlinkOn(), "IME：闪烁起始亮相位");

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

    // 隐藏跨闲置阈值回场：隐藏时若处灭半相位且跨过 resting，回场必须立即常亮
    //（回归：syncBlinkTimer 旧实现 resting 分支只停表、不把相位同步回亮）
    item.setCursorBlinkIdleMsForTest(700);
    frame.cursor.blinking = true;
    item.consumeFrame(frame);
    bool sawOff = false;
    watch.restart();
    while (watch.elapsed() < 1500) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        if (!item.cursorBlinkOn()) {
            sawOff = true;
            break;
        }
        QThread::msleep(5);
    }
    check(sawOff, "光标：隐藏跨闲置回归夹具进入灭半相位");
    item.setVisible(false);
    watch.restart();
    while (watch.elapsed() < 350) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(10);
    }
    item.setVisible(true);
    check(item.cursorBlinkOn() && item.frameOptions().cursorBlinkOn,
          "光标：隐藏跨闲置阈值回场立即常亮（不冻结在灭相位）");
    item.setCursorBlinkIdleMsForTest(0);
    frame.cursor.blinking = false;
    item.consumeFrame(frame);

    // 光标不在视口：ImCursorRectangle 空（候选框无从跟随）
    TerminalFrameData offscreenFrame;
    offscreenFrame.cellPx = QSize(item.cellWidth(), item.cellHeight());
    offscreenFrame.cursor.inViewport = false;
    item.consumeFrame(offscreenFrame);
    check(item.inputMethodQuery(Qt::ImCursorRectangle).toRectF().isNull(),
          "IME：光标不在视口 → ImCursorRectangle 空");
}

// ---- #11：剪贴板快捷键端到端（offscreen 平台，进程内剪贴板）----
// 只在 offscreen 平台跑：macOS 的 cocoa 平台下 QClipboard 是系统剪贴板，
// 测试写入会覆盖用户内容（像素组用 cocoa 跑，这里显式 SKIP）。
void runClipboardShortcutIntegration(const QString &cwd) {
    if (QGuiApplication::platformName() != QLatin1String("offscreen")) {
        std::printf("SKIP 快捷键集成（平台 %s 用系统剪贴板，不触碰）\n",
                    qPrintable(QGuiApplication::platformName()));
        return;
    }

    TerminalItem item;
    item.setSize(QSizeF(640, 400));
    bool started = false;
    QString failed;
    QObject::connect(item.session(), &TerminalSession::started, [&started] { started = true; });
    QObject::connect(item.session(), &TerminalSession::failed,
                     [&failed](const QString &reason) { failed = reason; });
    item.session()->start(QStringLiteral("/bin/sh"), cwd, {}, item.cols(), item.rows(),
                          {QStringLiteral("-c"), QStringLiteral("printf 'HELLO'; cat")});
    {
        QElapsedTimer waitStart;
        waitStart.start();
        while (!started && failed.isEmpty() && waitStart.elapsed() < 5000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(5);
        }
    }
    check(started, "快捷键：夹具会话启动", failed);
    if (!started) return;
    check(waitForRowText(item.session(), QStringLiteral("HELLO")), "快捷键：HELLO 就绪");

#if defined(Q_OS_MACOS)
    const Qt::KeyboardModifiers copyMods = Qt::ControlModifier;   // 物理 ⌘
    const Qt::KeyboardModifiers pasteMods = Qt::ControlModifier;  // 物理 ⌘
    const Qt::KeyboardModifiers selectAllMods = Qt::ControlModifier;
    const Qt::KeyboardModifiers physicalCtrlMods = Qt::MetaModifier;  // 物理 ⌃
#else
    const Qt::KeyboardModifiers copyMods = Qt::ControlModifier | Qt::ShiftModifier;
    const Qt::KeyboardModifiers pasteMods = Qt::ControlModifier | Qt::ShiftModifier;
    const Qt::KeyboardModifiers physicalCtrlMods = Qt::ControlModifier;
#endif

    auto sendShortcut = [](TerminalItem &target, Qt::Key key, Qt::KeyboardModifiers mods) {
        QKeyEvent press(QEvent::KeyPress, key, mods);
        QCoreApplication::sendEvent(&target, &press);
        QKeyEvent release(QEvent::KeyRelease, key, mods);
        QCoreApplication::sendEvent(&target, &release);
    };

    // 粘贴：快捷键 → ghostty paste → Pty → cat 回显
    QGuiApplication::clipboard()->setText(QStringLiteral("PASTED42"));
    sendShortcut(item, Qt::Key_V, pasteMods);
    check(waitForRowText(item.session(), QStringLiteral("PASTED42")),
          "快捷键：粘贴快捷键把剪贴板写进 Pty（cat 回显 PASTED42）");

    // 物理 Ctrl+V 不得误触粘贴（#11 根因回归）：剪贴板内容不能出现在 vt
    QGuiApplication::clipboard()->setText(QStringLiteral("PHYSCTRLV"));
    sendShortcut(item, Qt::Key_V, physicalCtrlMods);
    QElapsedTimer probeTimer;
    probeTimer.start();
    bool leaked = false;
    while (probeTimer.elapsed() < 400) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        const QStringList rows = readRows(item.session());
        leaked = leaked || rows.join(QLatin1Char('\n')).contains(QStringLiteral("PHYSCTRLV"));
        QThread::msleep(10);
    }
    check(!leaked, "快捷键：物理 Ctrl+V 不触发粘贴（#11 回归）");
    // 物理 Ctrl+V 已作为终端输入进 tty（canonical literal-next，修复后三平台
    // 同款——macOS 物理 ⌃ 此前被误编 SUPER 静默丢弃），发一个普通字符消费
    // 它，避免把后面的 Ctrl+C 也当成被引用的字面量
    item.session()->sendKey(
        {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_X, .utf8 = QByteArray("x")});

#if defined(Q_OS_MACOS)
    // 物理 Ctrl 组合进 shell（修复回归，直接验用户场景）：物理 ⌃A（Qt 报
    // Meta）经 CTRL 编码为 0x01，canonical ECHOCTL 回显 "^A"
    sendShortcut(item, Qt::Key_A, physicalCtrlMods);
    bool ctrlAEchoed = false;
    QElapsedTimer echoTimer;
    echoTimer.start();
    while (!ctrlAEchoed && echoTimer.elapsed() < 1000) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        const QStringList rows = readRows(item.session());
        ctrlAEchoed = rows.join(QLatin1Char('\n')).contains(QLatin1String("^A"));
        QThread::msleep(10);
    }
    check(ctrlAEchoed, "快捷键：物理 ⌃A 经 CTRL 编码进 tty（ECHOCTL 回显 ^A）");

    // ⌘A 全选 → ⌘C 有选区复制
    sendShortcut(item, Qt::Key_A, selectAllMods);
    check(item.session()->hasSelection(), "快捷键：⌘A 全选（selectAll）");
#else
    // 非 macOS 没有全选快捷键（Ctrl+A 是 shell 行首），直接建选区验证复制
    item.session()->selectAll();
#endif
    QGuiApplication::clipboard()->setText(QString());
    sendShortcut(item, Qt::Key_C, copyMods);
    check(QGuiApplication::clipboard()->text().contains(QStringLiteral("HELLO")),
          "快捷键：复制快捷键把有选区文本写进剪贴板", QGuiApplication::clipboard()->text());

    // 无选区复制快捷键仍走 SIGINT：macOS ⌘C 无选区直接送 Ctrl+C；非 macOS
    // 用物理 Ctrl+C（Ctrl+Shift+C 无选区按约定回落普通编码）
    item.session()->clearSelection();
    bool exited = false;
    QObject::connect(item.session(), &TerminalSession::exited, [&exited](int) { exited = true; });
#if defined(Q_OS_MACOS)
    sendShortcut(item, Qt::Key_C, copyMods);
#else
    sendShortcut(item, Qt::Key_C, Qt::ControlModifier);
#endif
    QElapsedTimer exitTimer;
    exitTimer.start();
    while (!exited && exitTimer.elapsed() < kWaitTimeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    check(exited, "快捷键：无选区复制快捷键仍送 Ctrl+C（SIGINT，cat 退出）");

    // ---- kitty 键盘协议路径（codepoint 接线的端到端，review 必修项配套）：
    // fixture 先 push 协议再 exec cat，同一物理 ⌃A 应改按 CSI u 编码——缺
    // codepoint 即零输出（正是本 PR 修的那类静默失效，legacy 测试碰不到）
    TerminalItem kittyItem;
    kittyItem.setSize(QSizeF(640, 400));
    bool kittyStarted = false;
    QString kittyFailed;
    QObject::connect(kittyItem.session(), &TerminalSession::started,
                     [&kittyStarted] { kittyStarted = true; });
    QObject::connect(kittyItem.session(), &TerminalSession::failed,
                     [&kittyFailed](const QString &reason) { kittyFailed = reason; });
    kittyItem.session()->start(
        QStringLiteral("/bin/sh"), cwd, {}, kittyItem.cols(), kittyItem.rows(),
        {QStringLiteral("-c"),
         QStringLiteral("printf '\\033[>1u'; printf 'KITTYON\\n'; exec cat")});
    {
        QElapsedTimer waitStart;
        waitStart.start();
        while (!kittyStarted && kittyFailed.isEmpty() && waitStart.elapsed() < 5000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(5);
        }
    }
    check(kittyStarted, "kitty：夹具会话启动", kittyFailed);
    if (!kittyStarted) return;
    // KITTYON 可见 = CSI > 1u 已被 vt 消费（串行解析，顺序即序）
    check(waitForRowText(kittyItem.session(), QStringLiteral("KITTYON")),
          "kitty：协议 push 后 cat 就绪");

    sendShortcut(kittyItem, Qt::Key_A, physicalCtrlMods);
    auto kittyEchoContains = [&kittyItem](const char *needle) {
        QElapsedTimer timer;
        timer.start();
        while (timer.elapsed() < 1000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            const QStringList rows = readRows(kittyItem.session());
            if (rows.join(QLatin1Char('\n')).contains(QLatin1String(needle))) return true;
            QThread::msleep(10);
        }
        return false;
    };
    check(kittyEchoContains("97;5u"), "kitty：物理 ⌃A 按 CSI 97;5u 编码（codepoint 接线端到端）");

#if defined(Q_OS_MACOS)
    // 合成 Ctrl+C（⌘C 无选区）漏 codepoint 的回归钉：kitty 协议下应按
    // CSI 99;5u 编码（缺 cp 即零输出静默）
    sendShortcut(kittyItem, Qt::Key_C, copyMods);
    check(kittyEchoContains("99;5u"), "kitty：合成 Ctrl+C（⌘C 无选区）按 CSI 99;5u 编码");
#endif
}

// ---- 隐藏期/网格折算断言的帮手 ----

// 实例逐字段相等（隐藏期「帧未变」断言；memcmp 不行——float 字段之外的
// padding 字节在两份独立构建的实例里不保证一致）
bool instanceEqual(const TerminalCellInstance &a, const TerminalCellInstance &b) {
    return a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h && a.u0 == b.u0 && a.v0 == b.v0 &&
           a.u1 == b.u1 && a.v1 == b.v1 && a.fg[0] == b.fg[0] && a.fg[1] == b.fg[1] &&
           a.fg[2] == b.fg[2] && a.fg[3] == b.fg[3] && a.bg[0] == b.bg[0] && a.bg[1] == b.bg[1] &&
           a.bg[2] == b.bg[2] && a.bg[3] == b.bg[3];
}

bool gridBandEqual(const TerminalFrameData::GridBand &a, const TerminalFrameData::GridBand &b) {
    return a.bgStart == b.bgStart && a.bgCount == b.bgCount && a.glyphStart == b.glyphStart &&
           a.glyphCount == b.glyphCount && a.signature == b.signature;
}

// 帧快照相等：TerminalFrameData 无 operator==，逐字段比（隐藏期任何偷跑的
// 重建都会在这里现形）
bool frameEqual(const TerminalFrameData &a, const TerminalFrameData &b) {
    auto vecEqual = [](const QVector<TerminalCellInstance> &x,
                       const QVector<TerminalCellInstance> &y) {
        return x.size() == y.size() && std::equal(x.cbegin(), x.cend(), y.cbegin(), instanceEqual);
    };
    return a.cols == b.cols && a.rows == b.rows && a.cellPx == b.cellPx && a.bgColor == b.bgColor &&
           a.fgColor == b.fgColor && a.cursorColor == b.cursorColor &&
           a.cursor.visible == b.cursor.visible && a.cursor.inViewport == b.cursor.inViewport &&
           a.cursor.x == b.cursor.x && a.cursor.y == b.cursor.y &&
           a.cursor.wideTail == b.cursor.wideTail && a.cursor.blinking == b.cursor.blinking &&
           a.cursor.style == b.cursor.style && a.gridSignature == b.gridSignature &&
           a.overlaySignature == b.overlaySignature && a.gridBands.size() == b.gridBands.size() &&
           std::equal(a.gridBands.cbegin(), a.gridBands.cend(), b.gridBands.cbegin(),
                      gridBandEqual) &&
           vecEqual(a.bgInstances, b.bgInstances) && vecEqual(a.glyphInstances, b.glyphInstances) &&
           vecEqual(a.cursorTintInstances, b.cursorTintInstances) &&
           vecEqual(a.overlayBgInstances, b.overlayBgInstances) &&
           vecEqual(a.overlayGlyphInstances, b.overlayGlyphInstances);
}

// 帧摘要（失败消息用：一行读出网格/光标/实例数/atlas 代数）
QString describeFrame(const TerminalFrameData &frame, quint64 atlasVersion) {
    return QStringLiteral("grid %1x%2 cursor(%3,%4) bg %5 glyph %6 tint %7 ov %8/%9 atlas v%10")
        .arg(frame.cols)
        .arg(frame.rows)
        .arg(frame.cursor.x)
        .arg(frame.cursor.y)
        .arg(frame.bgInstances.size())
        .arg(frame.glyphInstances.size())
        .arg(frame.cursorTintInstances.size())
        .arg(frame.overlayBgInstances.size())
        .arg(frame.overlayGlyphInstances.size())
        .arg(atlasVersion);
}

// DPR 双算回归钉（像素组通用）：item 的网格折算必须满足
//   cols·cellW ≤ (itemWidth·dpr − 2·pad) < (cols+1)·cellW（rows 同式）。
// 全部量纲是设备像素（cellW/pad 已折过 dpr）：宽度再乘一次 dpr 即双算，
// 网格必然偏大、右下角采样越界——--dpr 1 / --dpr 2 两腿全量像素组各跑
// 一遍，与全屏 TUI 阶段的 resize 腿一起把这个错夹死
void checkGridMath(const TerminalItem *item, qreal dpr, const char *name) {
    const qreal cw = item->cellWidth();
    const qreal ch = item->cellHeight();
    const qreal pad = item->padding() * dpr;
    const qreal gridW = item->width() * dpr - 2 * pad;
    const qreal gridH = item->height() * dpr - 2 * pad;
    const int cols = item->cols();
    const int rows = item->rows();
    const bool colsOk = cols * cw <= gridW && gridW < (cols + 1) * cw;
    const bool rowsOk = rows * ch <= gridH && gridH < (rows + 1) * ch;
    check(colsOk && rowsOk, name,
          QStringLiteral("cols=%1 rows=%2 cell=%3x%4 pad=%5 item=%6x%7 dpr=%8 grid=%9x%10")
              .arg(cols)
              .arg(rows)
              .arg(cw)
              .arg(ch)
              .arg(pad, 0, 'f', 1)
              .arg(item->width())
              .arg(item->height())
              .arg(dpr)
              .arg(gridW, 0, 'f', 1)
              .arg(gridH, 0, 'f', 1));
}

// ---- 像素断言（QQuickRenderControl + OpenGL，全公开 API）----

void runPixelTests(GlyphAtlas *atlas, const QString &cwd, int requestedDpr) {
    Q_UNUSED(atlas);
    GlHarness harness;
    if (!harness.create(QSize(360, 240))) {
        ++g_failures;
        std::printf("FAIL 像素：GL render control 初始化（OpenGL 不可用？）\n");
        harness.destroy();
        return;
    }
    std::printf("INFO 像素：GL render control 初始化成功\n");

    // 阶段游标 + 作用域守卫：像素组里任何提前退出（夹具未就绪、item 没起
    // 来……）都先留一行 SKIP 说明从哪个阶段起没跑，再拆除 harness（GL
    // 上下文 / FBO 不泄漏）——不能让失败路径既跳过后半段又看不出跳过了
    // 什么。全部阶段跑完时游标清空，只留拆除的 INFO
    const char *stageRunning = "Stage A";
    const auto teardown = qScopeGuard([&] {
        if (stageRunning)
            std::printf("SKIP 像素：自「%s」起的阶段未执行（前面有失败或夹具未就绪）\n",
                        stageRunning);
        harness.destroy();
        std::printf("INFO 像素：harness 已拆除\n");
    });

    // DPR 腿的实跑锚点：渲染目标尺寸是 size × effectiveDevicePixelRatio 折出
    // 的（sceneGraphInitialized 路径），这里的窗口 DPR 就是像素断言的权威
    // 量纲——打印 + 断言与 --dpr 请求一致，宿主显示器的原生 DPR 无关紧要
    const qreal windowDpr = harness.window->effectiveDevicePixelRatio();
    std::printf("INFO 像素：窗口有效 DPR %g，读回目标 %dx%d\n", windowDpr,
                harness.deviceSize.width(), harness.deviceSize.height());
    if (requestedDpr > 0)
        check(qAbs(windowDpr - requestedDpr) < 0.01, "像素：窗口有效 DPR 等于请求腿",
              QStringLiteral("请求 %1 实际 %2（读回目标 %3x%4）")
                  .arg(requestedDpr)
                  .arg(windowDpr)
                  .arg(harness.deviceSize.width())
                  .arg(harness.deviceSize.height()));

    check(harness.window->rendererInterface()->graphicsApi() ==
              QSGRendererInterface::GraphicsApi::OpenGL,
          "像素：场景图落在 OpenGL（render control 生效）",
          QStringLiteral("实际 api=%1")
              .arg(static_cast<int>(harness.window->rendererInterface()->graphicsApi())));

    auto snap = [&](const char *name) -> QImage {
        harness.renderFrame();
        QImage grab = harness.grabPixels();
        if (grab.isNull()) {
            ++g_failures;
            std::printf("FAIL 像素：%s（读回为空）\n", name);
            return {};
        }
        return grab;
    };

    // ---- Stage A：HELLO + ANSI 红块 + 光标块 + 选区 + preedit + 键入/退格 ----
    {
        bool ok = true;
        // 默认光标口径为 Bar+blink（对齐 OpenCode）；Stage A 显式 DECSCUSR 2
        // 钉成 steady block 以验整格混合覆盖，Stage B/C 再切 bar/underline。
        TerminalItem *item =
            spawnStageItem(harness, "printf '\\033[2 qHELLO\\033[41m  \\033[0m'; cat", cwd, &ok);
        if (!ok || !item) return;
        check(waitForRowText(item->session(), QStringLiteral("HELLO")), "像素：vt 收全 HELLO 行");

        TerminalFrameData frame;
        check(buildFrameForSession(item->session(), item->glyphAtlas(), &frame),
              "像素：buildTerminalFrame");
        const float cw = cellW(frame);
        const float ch = cellH(frame);
        // padding 折设备像素（#6）：网格相对 item 边缘内缩，像素取样一律
        // 以「格原点 = pad」计；底色满幅不受影响
        const int pad =
            static_cast<int>(item->padding() * harness.window->effectiveDevicePixelRatio());
        check(pad > 0, "像素：padding 折设备像素就位", QString::number(pad));
        checkGridMath(item, harness.window->effectiveDevicePixelRatio(),
                      "像素：Stage A 网格折算恰为 floor（DPR 双算回归钉）");

        const QImage grab = snap("Stage A 基板");
        {
            const TerminalItem::FrameProfile prof = item->frameProfile();
            check(prof.frames >= 1 && prof.buildNs > 0 && prof.totalNs >= prof.buildNs &&
                      prof.budgetNs == TerminalItem::kFrameBudgetNs && prof.atlasFullSnapshot,
                  "像素：建帧剖析与帧预算就位（GUI 线程建帧 + 首帧整幅 atlas）",
                  QStringLiteral("frames=%1 build=%2us total=%3us budget=%4us full=%5")
                      .arg(prof.frames)
                      .arg(static_cast<double>(prof.buildNs) / 1000.0, 0, 'f', 1)
                      .arg(static_cast<double>(prof.totalNs) / 1000.0, 0, 'f', 1)
                      .arg(static_cast<double>(prof.budgetNs) / 1000.0, 0, 'f', 1)
                      .arg(prof.atlasFullSnapshot));
        }
        if (!grab.isNull()) {
            const QColor corner = grab.pixelColor(2, 2);
            check(colorNear(corner, frame.bgColor), "像素：背景精确（左上角）",
                  QStringLiteral("读回 %1 vs 期望 %2").arg(corner.name(), frame.bgColor.name()));
            check(colorNear(grab.pixelColor(grab.width() - 3, grab.height() - 3), frame.bgColor),
                  "像素：背景精确（右下角）——整幅背景 quad 覆盖全区");
            check(!colorNear(frame.fgColor, frame.bgColor, 16), "像素：默认 fg/bg 可区分");

            // 边缘留白 ≥ padding（#6 核心断言）：四条边带内零墨水——文字
            // 内缩、底色满幅，边缘字符不贴 item 边
            check(countInkPixels(grab, QRect(0, 0, pad, grab.height()), frame.bgColor) == 0,
                  "像素：左缘留白 ≥ padding（边带零墨水）");
            check(countInkPixels(grab, QRect(0, 0, grab.width(), pad), frame.bgColor) == 0,
                  "像素：顶缘留白 ≥ padding（边带零墨水）");
            check(countInkPixels(grab, QRect(grab.width() - pad, 0, pad, grab.height()),
                                 frame.bgColor) == 0,
                  "像素：右缘留白 ≥ padding（边带零墨水）");
            check(countInkPixels(grab, QRect(0, grab.height() - pad, grab.width(), pad),
                                 frame.bgColor) == 0,
                  "像素：底缘留白 ≥ padding（边带零墨水）");

            // 字形墨水落首行（格原点 = pad）；右下区干净（防翻转/镜像回潮）
            const int ink = countInkPixels(
                grab, QRect(pad, pad, static_cast<int>(5 * cw), static_cast<int>(ch)),
                frame.bgColor);
            check(ink > 30, "像素：字形墨水存在（HELLO 落首行）", QString::number(ink));
            const int bottomInk =
                countInkPixels(grab,
                               QRect(grab.width() - static_cast<int>(4 * cw),
                                     grab.height() - static_cast<int>(4 * ch),
                                     static_cast<int>(4 * cw), static_cast<int>(4 * ch)),
                               frame.bgColor);
            check(bottomInk == 0, "像素：右下区干净（无翻转/镜像）", QString::number(bottomInk));

            // ANSI 红块落 (5,0)-(6,0)（+pad 偏移）：GL 读回翻转正确 + 几何无
            // 镜像。SGR 41 走 vt 调色板红（#CC6666 类柔和红，非纯红），按
            // 「红主导」判定（r 显著高于 g/b）
            int redCount = 0;
            for (int y = pad; y < pad + static_cast<int>(ch); ++y)
                for (int x = pad + static_cast<int>(5 * cw); x < pad + static_cast<int>(7 * cw);
                     ++x) {
                    const QColor px = grab.pixelColor(x, y);
                    if (px.red() > 120 && px.red() > px.green() + 50 && px.red() > px.blue() + 50)
                        ++redCount;
                }
            check(redCount > (2 * static_cast<int>(cw) * static_cast<int>(ch)) / 3,
                  "像素：红块落在 (5,0)-(6,0)（变换/翻转防回潮）", QString::number(redCount));

            // 光标块：shell 停在 col 7；block = 整格按 cursorColor 混 42%
            check(frame.cursor.x == 7, "像素：光标位置 (7,0)", QString::number(frame.cursor.x));
            const QColor blockBg = QColor::fromRgbF(
                static_cast<float>(frame.bgColor.redF() * 0.58 + frame.cursorColor.redF() * 0.42),
                static_cast<float>(frame.bgColor.greenF() * 0.58 +
                                   frame.cursorColor.greenF() * 0.42),
                static_cast<float>(frame.bgColor.blueF() * 0.58 +
                                   frame.cursorColor.blueF() * 0.42));
            const QColor cursorCenter = grab.pixelColor(pad + static_cast<int>(7 * cw + cw / 2),
                                                        pad + static_cast<int>(ch / 2));
            check(colorNear(cursorCenter, blockBg), "像素：光标块存在（block 42% 混色）",
                  QStringLiteral("读回 %1 vs 期望 %2").arg(cursorCenter.name(), blockBg.name()));
        }

        // 键入 'a' → 墨水进 (7,0)；BACKSPACE → 光标回位
        item->session()->sendKey(
            {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_A, .utf8 = QByteArray("a")});
        const bool typed =
            waitForFrameCondition(item->session(), item->glyphAtlas(),
                                  [](const TerminalFrameData &f) { return f.cursor.x == 8; });
        check(typed, "像素：sendKey 'a' 回显进 vt");
        if (typed) {
            const QImage typedGrab = snap("键入 'a'");
            if (!typedGrab.isNull()) {
                const int aInk = countInkPixels(typedGrab,
                                                QRect(pad + static_cast<int>(7 * cw), pad,
                                                      static_cast<int>(cw), static_cast<int>(ch)),
                                                frame.bgColor);
                check(aInk > 12, "像素：'a' 墨水进入光标格", QString::number(aInk));
            }
        }
        item->session()->sendKey(
            {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_BACKSPACE, .utf8 = {}});
        const bool backspaced =
            waitForFrameCondition(item->session(), item->glyphAtlas(),
                                  [](const TerminalFrameData &f) { return f.cursor.x == 7; });
        check(backspaced, "像素：BACKSPACE 光标回位");
        if (backspaced) {
            const QImage afterGrab = snap("退格后");
            if (!afterGrab.isNull()) {
                TerminalFrameData afterFrame;
                buildFrameForSession(item->session(), item->glyphAtlas(), &afterFrame);
                const QColor center = afterGrab.pixelColor(pad + static_cast<int>(7 * cw + cw / 2),
                                                           pad + static_cast<int>(ch / 2));
                const QColor blockBg =
                    QColor::fromRgbF(static_cast<float>(afterFrame.bgColor.redF() * 0.58 +
                                                        afterFrame.cursorColor.redF() * 0.42),
                                     static_cast<float>(afterFrame.bgColor.greenF() * 0.58 +
                                                        afterFrame.cursorColor.greenF() * 0.42),
                                     static_cast<float>(afterFrame.bgColor.blueF() * 0.58 +
                                                        afterFrame.cursorColor.blueF() * 0.42));
                check(colorNear(center, blockBg), "像素：退格后光标块仍在原位",
                      QStringLiteral("读回 %1 vs 期望 %2").arg(center.name(), blockBg.name()));
            }
        }

        // 选区高亮：选中格底色 = bg 与 fg 按 snapshot.selection_alpha 混色
        // （opencode 口径，不再旧式 fg/bg 互换）；远端空格保持默认背景
        item->session()->selectLineAt(0, 0);
        check(item->session()->hasSelection(), "像素：选区建立");
        {
            const QImage selGrab = snap("选区");
            if (!selGrab.isNull()) {
                TerminalFrameData selFrame;
                buildFrameForSession(item->session(), item->glyphAtlas(), &selFrame);
                const auto selSnap = item->session()->snapshot();
                const qreal alpha = selSnap ? selSnap->selection_alpha : 0.25;
                const auto mix = [alpha](const QColor &dst, const QColor &src) {
                    return QColor::fromRgbF(
                        static_cast<float>(dst.redF() * (1.0 - alpha) + src.redF() * alpha),
                        static_cast<float>(dst.greenF() * (1.0 - alpha) + src.greenF() * alpha),
                        static_cast<float>(dst.blueF() * (1.0 - alpha) + src.blueF() * alpha));
                };
                const QColor selBg = mix(selFrame.bgColor, selFrame.fgColor);
                const QRect rowRegion(pad, pad, static_cast<int>(7 * cw), static_cast<int>(ch));
                const int selPixels = countColorPixels(selGrab, rowRegion, selBg);
                check(selPixels > static_cast<int>(5 * cw * ch / 4),
                      "像素：选区高亮（选中行 selection_alpha 混色底）",
                      QStringLiteral("pixels=%1 alpha=%2 expect=%3")
                          .arg(selPixels)
                          .arg(alpha)
                          .arg(selBg.name()));
                const QColor untouched = selGrab.pixelColor(
                    pad + static_cast<int>(14 * cw + cw / 2), pad + static_cast<int>(ch / 2));
                check(colorNear(untouched, selFrame.bgColor), "像素：未选中格保持默认背景");
            }
        }
        item->session()->clearSelection();

        // preedit overlay（IME 事件路径，锚定光标 (7,0)）
        {
            QInputMethodEvent preedit(QStringLiteral("中a"), {});
            item->inputMethodEvent(&preedit);
            const QImage preGrab = snap("preedit");
            {
                const TerminalItem::FrameProfile prof = item->frameProfile();
                check(!prof.atlasFullSnapshot && prof.atlasPatchCount > 0,
                      "像素：冷字形走 atlas 增量补丁上传（不整幅重建纹理）",
                      QStringLiteral("full=%1 patches=%2 misses=%3")
                          .arg(prof.atlasFullSnapshot)
                          .arg(prof.atlasPatchCount)
                          .arg(prof.atlasMisses));
            }
            if (!preGrab.isNull()) {
                const int ink =
                    countInkPixels(preGrab,
                                   QRect(pad + static_cast<int>(7 * cw), pad,
                                         static_cast<int>(3 * cw), static_cast<int>(ch)),
                                   frame.bgColor);
                check(ink > 30, "像素：preedit overlay 墨水（中a 区域）", QString::number(ink));
                const QColor underline = preGrab.pixelColor(pad + static_cast<int>(7 * cw + cw / 2),
                                                            pad + static_cast<int>(ch) - 1);
                check(
                    colorNear(underline, frame.fgColor), "像素：preedit 下划线（底缘 fg）",
                    QStringLiteral("读回 %1 vs fg %2").arg(underline.name(), frame.fgColor.name()));
                // overlay 擦除底：'a' 之后无字形区应为背景（压住底下内容）
                const QColor erased = preGrab.pixelColor(pad + static_cast<int>(10 * cw + cw / 2),
                                                         pad + static_cast<int>(ch / 2));
                check(colorNear(erased, frame.bgColor), "像素：preedit 底擦除");
            }
            QInputMethodEvent clearPreedit({}, {});
            item->inputMethodEvent(&clearPreedit);
        }
    }

    stageRunning = "Stage B（bar 光标）";
    // ---- Stage B：DECSCUSR bar 光标 ----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf '\\033[6 qXYZ'; cat", cwd, &ok);
        if (!ok || !item) return;
        TerminalFrameData barFrame;
        const bool settled = waitForFrameCondition(
            item->session(), item->glyphAtlas(),
            [](const TerminalFrameData &f) {
                return f.cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_BAR && f.cursor.x == 3;
            },
            &barFrame);
        check(settled, "像素：DECSCUSR 6 → bar（vt → 帧，光标 (3,0)）");
        if (settled) {
            const QImage barGrab = snap("bar");
            if (!barGrab.isNull()) {
                const float cw = cellW(barFrame);
                const float ch = cellH(barFrame);
                const int pad =
                    static_cast<int>(item->padding() * harness.window->effectiveDevicePixelRatio());
                const QColor barEdge = barGrab.pixelColor(pad + static_cast<int>(3 * cw) + 1,
                                                          pad + static_cast<int>(ch / 2));
                check(colorNear(barEdge, barFrame.cursorColor), "像素：bar 竖条（左缘 = 光标色）",
                      QStringLiteral("读回 %1 vs 光标 %2")
                          .arg(barEdge.name(), barFrame.cursorColor.name()));
                const QColor barCenter = barGrab.pixelColor(pad + static_cast<int>(3 * cw + cw / 2),
                                                            pad + static_cast<int>(ch / 2));
                check(colorNear(barCenter, barFrame.bgColor), "像素：bar 不填满格（中部=背景）");
            }
        }
    }

    stageRunning = "Stage B2（光标闪烁 0→N 几何回升）";
    // ---- Stage B2：光标亮（初态）→ 灭（测试缝）→ 亮几何节点往返 ----
    // 0 顶点 QSGGeometry 会被场景图移出批次，之后同节点数顶点回升时只标
    // DirtyGeometry 不会重新入批：真实窗口表现为光标在第一次灭半周期后
    // 永不出现。这里用真实渲染链路验证初态可见、灭相位撤下、0→N 重新可见。
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf '\\033[6 qZ'; cat", cwd, &ok);
        if (!ok || !item) return;
        TerminalFrameData blinkFrame;
        const bool settled = waitForFrameCondition(
            item->session(), item->glyphAtlas(),
            [](const TerminalFrameData &f) {
                return f.cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_BAR && f.cursor.x == 1 &&
                       f.cursor.y == 0;
            },
            &blinkFrame);
        check(settled, "像素：闪烁回归夹具就位（bar 光标 (1,0)）");
        if (settled) {
            const float cw = cellW(blinkFrame);
            const float ch = cellH(blinkFrame);
            const int pad =
                static_cast<int>(item->padding() * harness.window->effectiveDevicePixelRatio());
            const int sampleX =
                pad + static_cast<int>(static_cast<float>(blinkFrame.cursor.x) * cw) + 1;
            const int sampleY =
                pad + static_cast<int>(static_cast<float>(blinkFrame.cursor.y) * ch + ch / 2.0f);

            const QImage initialGrab = snap("blink-on-initial");
            item->setCursorBlinkPhaseForTest(false);
            const QImage offGrab = snap("blink-off");
            item->setCursorBlinkPhaseForTest(true);
            const QImage onGrab = snap("blink-on");
            if (!initialGrab.isNull() && !offGrab.isNull() && !onGrab.isNull()) {
                const QColor initialPixel = initialGrab.pixelColor(sampleX, sampleY);
                check(colorNear(initialPixel, blinkFrame.cursorColor), "像素：初态亮相位光标可见",
                      QStringLiteral("读回 %1 vs 光标 %2")
                          .arg(initialPixel.name(), blinkFrame.cursorColor.name()));
                const QColor offPixel = offGrab.pixelColor(sampleX, sampleY);
                check(colorNear(offPixel, blinkFrame.bgColor), "像素：灭半相位光标撤下",
                      QStringLiteral("读回 %1 vs 背景 %2")
                          .arg(offPixel.name(), blinkFrame.bgColor.name()));
                const QColor onPixel = onGrab.pixelColor(sampleX, sampleY);
                check(colorNear(onPixel, blinkFrame.cursorColor),
                      "像素：亮半相位光标重新可见（0→N 几何回升）",
                      QStringLiteral("读回 %1 vs 光标 %2")
                          .arg(onPixel.name(), blinkFrame.cursorColor.name()));
            }
        }
    }

    stageRunning = "Stage C（underline 光标）";
    // ---- Stage C：DECSCUSR underline 光标 ----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf '\\033[4 qQ'; cat", cwd, &ok);
        if (!ok || !item) return;
        TerminalFrameData ulFrame;
        const bool settled = waitForFrameCondition(
            item->session(), item->glyphAtlas(),
            [](const TerminalFrameData &f) {
                return f.cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_UNDERLINE && f.cursor.x == 1;
            },
            &ulFrame);
        check(settled, "像素：DECSCUSR 4 → underline（vt → 帧，光标 (1,0)）");
        if (settled) {
            const QImage ulGrab = snap("underline");
            if (!ulGrab.isNull()) {
                const float cw = cellW(ulFrame);
                const float ch = cellH(ulFrame);
                const int pad =
                    static_cast<int>(item->padding() * harness.window->effectiveDevicePixelRatio());
                const QColor ulBottom = ulGrab.pixelColor(pad + static_cast<int>(1 * cw + cw / 2),
                                                          pad + static_cast<int>(ch) - 1);
                check(colorNear(ulBottom, ulFrame.cursorColor), "像素：underline 底缘",
                      QStringLiteral("读回 %1 vs 光标 %2")
                          .arg(ulBottom.name(), ulFrame.cursorColor.name()));
                const QColor ulCenter = ulGrab.pixelColor(pad + static_cast<int>(1 * cw + cw / 2),
                                                          pad + static_cast<int>(ch / 3));
                check(colorNear(ulCenter, ulFrame.bgColor), "像素：underline 不填满格");
            }
        }
    }

    stageRunning = "Stage H（URL hover 下划线）";
    // ---- Stage H：纯文本 URL hover 下划线（跨色段 / DPR 逻辑 1px）----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(
            harness, "printf '  \\033[33mhttp://127.0.0.1\\033[0m\\033[32m:8080\\033[0m\\n'; cat",
            cwd, &ok);
        if (!ok || !item) return;
        check(waitForRowText(item->session(), QStringLiteral("http://127.0.0.1:8080")),
              "像素：hover URL 文本落屏");
        {
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < 250) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                QThread::msleep(5);
            }
        }
        harness.renderFrame();  // polishItems：让 item 持有当前快照（hover 依赖 m_snap）
        TerminalFrameData hFrame;
        check(buildFrameForSession(item->session(), item->glyphAtlas(), &hFrame),
              "像素：hover 帧构建");
        const float cw = cellW(hFrame);
        const float ch = cellH(hFrame);
        const qreal dpr = harness.window->effectiveDevicePixelRatio();
        const qreal pad = item->padding() * dpr;
        const QPointF pos(item->padding() + 8.5 * cw / dpr, item->padding() + 0.5 * ch / dpr);
        QHoverEvent hover(QEvent::HoverMove, pos, pos, pos, Qt::NoModifier);
        QCoreApplication::sendEvent(item, &hover);
        {
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < 150) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                QThread::msleep(5);
            }
        }
        const TerminalFrameOptions fo = item->frameOptions();
        check(fo.hoverLinks.size() == 1 && fo.hoverLinks[0].row == 0 &&
                  fo.hoverLinks[0].startCol == 2 && fo.hoverLinks[0].endCol == 23,
              "像素：hoverLinks 生成（row0 col2..23）",
              QStringLiteral("n=%1").arg(fo.hoverLinks.size()));
        const QImage hGrab = snap("hover");
        if (!hGrab.isNull() && !fo.hoverLinks.isEmpty()) {
            const TerminalFrameOptions::HoverLink &hl = fo.hoverLinks[0];
            const qreal lineH = qMax<qreal>(1.0, dpr);
            const qreal lineTop = pad + static_cast<qreal>(hl.row + 1) * ch - 2.0 * lineH;
            const int yTop = static_cast<int>(lineTop + 0.01);
            const int yLast = static_cast<int>(lineTop + lineH - 0.01);
            const int yAbove = static_cast<int>(lineTop - 2.0);
            const int yBelow = static_cast<int>(lineTop + lineH + 1.0);
            const int x0 = static_cast<int>(pad + static_cast<qreal>(hl.startCol) * cw);
            const int x1 = static_cast<int>(pad + static_cast<qreal>(hl.endCol) * cw);
            int topColored = 0;
            int lastColored = 0;
            int aboveColored = 0;
            int belowColored = 0;
            for (int xx = x0; xx < x1; ++xx) {
                if (colorNear(hGrab.pixelColor(xx, yTop), hl.color, 24)) ++topColored;
                if (colorNear(hGrab.pixelColor(xx, yLast), hl.color, 24)) ++lastColored;
                if (colorNear(hGrab.pixelColor(xx, yAbove), hl.color, 24)) ++aboveColored;
                if (colorNear(hGrab.pixelColor(xx, yBelow), hl.color, 24)) ++belowColored;
            }
            const int span = x1 - x0;
            check(topColored > span / 2 && lastColored > span / 2,
                  "像素：hover 下划线按逻辑 1px 着色（DPR 厚度）",
                  QStringLiteral("dpr=%1 lineH=%2 top=%3 last=%4 span=%5 color=%6")
                      .arg(dpr)
                      .arg(lineH)
                      .arg(topColored)
                      .arg(lastColored)
                      .arg(span)
                      .arg(hl.color.name()));
            check(aboveColored < span / 4 && belowColored < span / 4,
                  "像素：hover 下划线仅占底缘 1 逻辑 px",
                  QStringLiteral("above=%1 below=%2 span=%3")
                      .arg(aboveColored)
                      .arg(belowColored)
                      .arg(span));
        }

        // P2：同一链接内横向移动不触发 refresh；移到普通空白格才清 hover 刷新
        const quint64 framesBeforeMove = item->frameProfile().frames;
        const QPointF sameLinkPos(item->padding() + 15.5 * cw / dpr,
                                  item->padding() + 0.5 * ch / dpr);
        QHoverEvent hoverSame(QEvent::HoverMove, sameLinkPos, sameLinkPos, sameLinkPos,
                              Qt::NoModifier);
        QCoreApplication::sendEvent(item, &hoverSame);
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        harness.renderFrame();
        check(item->frameProfile().frames == framesBeforeMove &&
                  item->frameOptions().hoverLinks.size() == 1 &&
                  item->frameOptions().hoverLinks[0].startCol == 2 &&
                  item->frameOptions().hoverLinks[0].endCol == 23,
              "像素：同一链接内 hover 移动不重建帧（runs 不变）",
              QStringLiteral("frames %1 → %2")
                  .arg(framesBeforeMove)
                  .arg(item->frameProfile().frames));
        const QPointF plainPos(item->padding() + 40.5 * cw / dpr, item->padding() + 0.5 * ch / dpr);
        QHoverEvent hoverPlain(QEvent::HoverMove, plainPos, plainPos, plainPos, Qt::NoModifier);
        QCoreApplication::sendEvent(item, &hoverPlain);
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        harness.renderFrame();
        check(item->frameProfile().frames > framesBeforeMove &&
                  item->frameOptions().hoverLinks.isEmpty(),
              "像素：移到普通空白格 hover 清除并刷新一帧",
              QStringLiteral("frames=%1 hover=%2")
                  .arg(item->frameProfile().frames)
                  .arg(item->frameOptions().hoverLinks.size()));
    }

    stageRunning = "Stage H2（mouse tracking 下保留 hover 下划线）";
    // ---- Stage H2：TUI 开启 mouse tracking 时 hover 下划线/手型仍可用 ----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(
            harness, "printf '\\033[?1000h\\033[?1003h  http://127.0.0.1:8080\\n'; cat", cwd, &ok);
        if (!ok || !item) return;
        check(waitForRowText(item->session(), QStringLiteral("http://127.0.0.1:8080")),
              "像素：tracking URL 文本落屏");
        bool trackingSeen = false;
        {
            QElapsedTimer wait;
            wait.start();
            while (wait.elapsed() < 600) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                if (const auto tsTrack = item->session()->snapshot())
                    trackingSeen = tsTrack->mouse_tracking;
                QThread::msleep(5);
            }
        }
        check(trackingSeen, "像素：mouse tracking 夹具生效（?1000h+?1003h）");
        harness.renderFrame();
        TerminalFrameData tFrame;
        check(buildFrameForSession(item->session(), item->glyphAtlas(), &tFrame),
              "像素：tracking 帧构建");
        const float cw = cellW(tFrame);
        const float ch = cellH(tFrame);
        const qreal dpr = harness.window->effectiveDevicePixelRatio();
        const QPointF pos(item->padding() + 8.5 * cw / dpr, item->padding() + 0.5 * ch / dpr);
        QHoverEvent hover(QEvent::HoverMove, pos, pos, pos, Qt::NoModifier);
        QCoreApplication::sendEvent(item, &hover);
        {
            QElapsedTimer settle;
            settle.start();
            while (settle.elapsed() < 120) {
                QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                QThread::msleep(5);
            }
        }
        check(!item->frameOptions().hoverLinks.isEmpty(),
              "像素：mouse tracking 下 hoverLinks 仍生成");
        check(item->cursor().shape() != Qt::PointingHandCursor,
              "像素：mouse tracking 普通 hover 不换手型");
        QHoverEvent hoverPrimary(QEvent::HoverMove, pos, pos, pos, Qt::ControlModifier);
        QCoreApplication::sendEvent(item, &hoverPrimary);
        check(item->cursor().shape() == Qt::PointingHandCursor,
              "像素：mouse tracking + primary hover → 手型指针");
    }

    stageRunning = "Stage I（光标左移到已有字形格）";
    // ---- Stage I：光标停在已有字形格（echo '' + BS；关联真窗叠加层可见性）----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf 'echo \\047\\047\\b'; cat", cwd, &ok);
        if (!ok || !item) return;
        TerminalFrameData curFrame;
        const bool settled = waitForFrameCondition(
            item->session(), item->glyphAtlas(),
            [](const TerminalFrameData &f) {
                return f.cursor.visible && f.cursor.inViewport &&
                       f.cursor.style == GHOSTTY_TERMINAL_CURSOR_STYLE_BAR && f.cursor.x == 6 &&
                       f.cursor.y == 0;
            },
            &curFrame);
        check(settled, "像素：光标左移到 col6 已有字形格（vt → 帧）");
        if (settled) {
            const QImage grab = snap("cursor-left");
            if (!grab.isNull()) {
                const float cw = cellW(curFrame);
                const float ch = cellH(curFrame);
                const int pad =
                    static_cast<int>(item->padding() * harness.window->effectiveDevicePixelRatio());
                const QColor bar = grab.pixelColor(pad + static_cast<int>(6 * cw) + 1,
                                                   pad + static_cast<int>(ch / 2));
                check(colorNear(bar, curFrame.cursorColor), "像素：左移后光标竖条仍可见",
                      QStringLiteral("读回 %1 vs 光标 %2 (style %3)")
                          .arg(bar.name(), curFrame.cursorColor.name())
                          .arg(static_cast<int>(curFrame.cursor.style)));
            }
        }
    }

    stageRunning = "Stage D（CJK 宽字符）";
    // ---- Stage D：CJK 宽字符 ----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf '世界'; cat", cwd, &ok);
        if (!ok || !item) return;
        const bool cjkSeen = waitForRowText(item->session(), QStringLiteral("世界"));
        check(cjkSeen, "像素：CJK 写入 vt");
        if (cjkSeen) {
            TerminalFrameData cjkFrame;
            check(buildFrameForSession(item->session(), item->glyphAtlas(), &cjkFrame),
                  "像素：CJK 帧构建");
            const float cw = cellW(cjkFrame);
            const float ch = cellH(cjkFrame);
            const int pad =
                static_cast<int>(item->padding() * harness.window->effectiveDevicePixelRatio());
            const QImage cjkGrab = snap("CJK");
            if (!cjkGrab.isNull()) {
                const int ink = countInkPixels(
                    cjkGrab, QRect(pad, pad, static_cast<int>(4 * cw), static_cast<int>(ch)),
                    cjkFrame.bgColor);
                check(ink > 30, "像素：CJK 墨水存在（世界 双格区域）", QString::number(ink));
            }
        }
    }

    stageRunning = "Stage E（padding 鼠标映射）";
    // ---- Stage E：padding 鼠标映射（#6：边缘格点选闭环，合成鼠标事件走
    // TerminalItem 真实事件路径——cellAt 减 padding 折算）----
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf 'HELLO'; cat", cwd, &ok);
        if (!ok || !item) return;
        check(waitForRowText(item->session(), QStringLiteral("HELLO")),
              "像素：鼠标映射夹具 HELLO 就绪");
        const qreal dpr = harness.window->effectiveDevicePixelRatio();
        const qreal padL = item->padding();          // 逻辑像素
        const qreal cwL = item->cellWidth() / dpr;   // 格宽（逻辑）
        const qreal chL = item->cellHeight() / dpr;  // 格高（逻辑）
        auto mouseEvent = [&](QEvent::Type type, const QPointF &pos, Qt::MouseButtons buttons,
                              quint64 timeMs) {
            // button 语义：press/release 都携带左键（item 按 button 过滤），
            // motion 无键（Qt 约定）；buttons 是全键状态。item 本地坐标即
            // 全局坐标（合成事件不跨窗口）
            QMouseEvent ev(type, pos, pos,
                           type == QEvent::MouseMove ? Qt::NoButton : Qt::LeftButton, buttons,
                           Qt::NoModifier);
            ev.setTimestamp(timeMs);
            QCoreApplication::sendEvent(item, &ev);
        };
        // 拖拽 (0,0)→(2,0)：位置按「格原点 = padding」取格子中心起拖、终点
        // 深入格子 0.75（手势库半格精度：终点落格子中线不算入该格，与既有
        // session 级拖拽测试同款）——选区必须精确等于 HEL（若漏减 padding，
        // 采样点会整体右移约一格，选区变 ELL）
        mouseEvent(QEvent::MouseButtonPress, QPointF(padL + 0.5 * cwL, padL + 0.5 * chL),
                   Qt::LeftButton, 1000);
        mouseEvent(QEvent::MouseMove, QPointF(padL + 2.75 * cwL, padL + 0.5 * chL), Qt::LeftButton,
                   1100);
        check(item->session()->hasSelection() &&
                  item->session()->selectionText().trimmed() == QLatin1String("HEL"),
              "像素：padding 鼠标映射拖拽 (0,0)→(2,0) = HEL", item->session()->selectionText());
        mouseEvent(QEvent::MouseButtonRelease, QPointF(padL + 2.75 * cwL, padL + 0.5 * chL),
                   Qt::NoButton, 1200);
        check(item->session()->hasSelection(), "像素：release 不清选区");
        item->session()->clearSelection();

        // padding 区点击（x < padding）：钳回格 (0,0)，拖到 (1,0) = HE
        mouseEvent(QEvent::MouseButtonPress, QPointF(padL / 2, padL + 0.5 * chL), Qt::LeftButton,
                   3000);
        mouseEvent(QEvent::MouseMove, QPointF(padL + 1.75 * cwL, padL + 0.5 * chL), Qt::LeftButton,
                   3100);
        check(item->session()->hasSelection() &&
                  item->session()->selectionText().trimmed() == QLatin1String("HE"),
              "像素：padding 区点击钳回格 0（拖拽 (0,0)→(1,0) = HE）",
              item->session()->selectionText());
        mouseEvent(QEvent::MouseButtonRelease, QPointF(padL + 1.75 * cwL, padL + 0.5 * chL),
                   Qt::NoButton, 3200);
        item->session()->clearSelection();
    }

    stageRunning = "Stage F（全屏 TUI 夹具）";
    // ---- Stage F：全屏 TUI 夹具（真 PTY 回放 fixtures/fullscreen_tui.sh）----
    // 契约：子进程按真实 winsize 画满幅画面、SIGWINCH 整屏重画（Claude Code
    // 一类全屏 TUI 的行为模型）。断言全链一致——子进程眼里的尺寸（水印
    // fixture RxC）== item 网格（rows/cols）== 可视网格（像素采样）：四角
    // 蓝框、侧边绿框、logo 橙块、输入框品红描边、框内与 padding 带默认底。
    // winsize 漏发 / vt 网格 ≠ 可视网格 / DPR 双算，任何一处都让采样色对
    // 不上（尤其右下角 (R−1,C−1)）。缩放两条腿（放大/缩小）重断同一组格子
    // =「全屏 TUI 跟随窗口缩放」。256 色取 vt 默认调色板的标准值
    //（21=#0000FF、46=#00FF00、208=#FF8700、201=#FF00FF）。
    {
        // 夹具路径从源码树推导（__FILE__ 与本文件同目录的 fixtures/）：不
        // 硬编码绝对路径，任何检出位置/CI 都成立。CMake/Ninja 以绝对路径
        // 编译，__FILE__ 即检出树内的绝对路径
        const QString fixturePath = QFileInfo(QStringLiteral(__FILE__))
                                        .dir()
                                        .filePath(QStringLiteral("fixtures/fullscreen_tui.sh"));
        check(QFileInfo::exists(fixturePath), "像素：全屏 TUI 夹具就位", fixturePath);
        if (QFileInfo::exists(fixturePath)) {
            // 900×520 逻辑 px：两条 DPR 腿的网格都远超夹具下限（13 行 × 25
            // 列），logo/输入框/状态行全有富余落位
            harness.resize(QSize(900, 520));
            const QString cmd = QStringLiteral("exec sh '%1'").arg(fixturePath);
            bool ok = true;
            TerminalItem *item = spawnStageItem(harness, cmd.toUtf8().constData(), cwd, &ok);
            if (!ok || !item) return;

            // 等「水印 == 当下 item 网格」：轮询里用实时的 rows/cols 组装期望
            // 水印，两端同一刻相等才算就位（子进程 winsize == 可视网格）。
            // needle 不带空格：readRows 的行匹配口径是剥掉全部空格再 contains
            //（宽字符尾格空格干扰），水印行剥完是 fixture29x110。resize 腿
            // 等 worker 侧 100ms resize debounce 落 session resize，再等 SIGWINCH 重画，
            // kWaitTimeoutMs 足够
            auto tuiSettled = [&](const QString &label) -> bool {
                QElapsedTimer timer;
                timer.start();
                while (!timer.hasExpired(kWaitTimeoutMs)) {
                    const QString needle =
                        QStringLiteral("fixture%1x%2").arg(item->rows()).arg(item->cols());
                    const QStringList rows = readRows(item->session());
                    for (const QString &row : rows) {
                        if (QString(row).remove(QLatin1Char(' ')).contains(needle)) return true;
                    }
                    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
                    QThread::msleep(10);
                }
                const QStringList rows = readRows(item->session());
                QStringList trimmed;
                for (const QString &row : rows) trimmed.append(row.trimmed());
                check(false, QStringLiteral("像素：%1").arg(label).toUtf8().constData(),
                      QStringLiteral("item 网格 %1x%2，vt 里无对应水印；vt=%3")
                          .arg(item->rows())
                          .arg(item->cols())
                          .arg(trimmed.join(QStringLiteral("|"))));
                return false;
            };

            // 256 色按 vt 默认调色板（6 级立方刻度 0/95/135/175/215/255，非
            // 线性 255×n/5）：21=#0000FF、46=#00FF00、208=#FF8700（帧实例
            // bg 实证）、201=#FF00FF
            const QColor kBlue(0x00, 0x00, 0xFF);     // 256 色 21
            const QColor kGreen(0x00, 0xFF, 0x00);    // 256 色 46
            const QColor kOrange(0xFF, 0x87, 0x00);   // 256 色 208
            const QColor kMagenta(0xFF, 0x00, 0xFF);  // 256 色 201

            // 格心像素断言（device px：pad + (格 + 0.5)·cell）。失败消息带
            // 「读回色 / 期望色 / 格位」，日志自含诊断
            auto checkCellColor = [&](const QImage &grab, int row, int col, const QColor &expected,
                                      const QString &name) {
                const qreal padPx = item->padding() * harness.window->effectiveDevicePixelRatio();
                const int x = static_cast<int>(padPx + (col + 0.5) * item->cellWidth());
                const int y = static_cast<int>(padPx + (row + 0.5) * item->cellHeight());
                const QColor actual = grab.pixelColor(x, y);
                check(colorNear(actual, expected), name.toUtf8().constData(),
                      QStringLiteral("cell (%1,%2) 读回 %3 期望 %4")
                          .arg(row)
                          .arg(col)
                          .arg(actual.name(QColor::HexArgb), expected.name(QColor::HexArgb)));
            };

            // 一组完整断言（首尺寸 + 两条缩放腿各跑一遍）
            auto assertTuiFrame = [&](const QString &label) {
                const QImage grab = snap(label.toUtf8().constData());
                if (grab.isNull()) return;
                const int R = item->rows();
                const int C = item->cols();
                const QString tag = QStringLiteral("像素：%1").arg(label);
                checkGridMath(item, harness.window->effectiveDevicePixelRatio(),
                              QStringLiteral("%1 网格折算恰为 floor（DPR 双算回归钉）")
                                  .arg(tag)
                                  .toUtf8()
                                  .constData());
                // 四角蓝底满行（顶/底边框）
                checkCellColor(grab, 0, 0, kBlue, tag + "：角 (0,0) 蓝底");
                checkCellColor(grab, 0, C - 1, kBlue, tag + "：角 (0,C-1) 蓝底");
                checkCellColor(grab, R - 1, 0, kBlue, tag + "：角 (R-1,0) 蓝底");
                checkCellColor(grab, R - 1, C - 1, kBlue,
                               tag + "：右下角 (R-1,C-1) 蓝底（全屏 TUI 满幅钉）");
                // 中行首末格绿底（左右边框）
                checkCellColor(grab, R / 2, 0, kGreen, tag + "：中行首格绿底");
                checkCellColor(grab, R / 2, C - 1, kGreen, tag + "：中行末格绿底");
                // logo 橙块 3×10（rows 2–4 × cols 2–11）：首/中/末三格
                checkCellColor(grab, 2, 2, kOrange, tag + "：logo (2,2) 橙底");
                checkCellColor(grab, 3, 6, kOrange, tag + "：logo (3,6) 橙底");
                checkCellColor(grab, 4, 11, kOrange, tag + "：logo (4,11) 橙底");
                // 输入框品红描边：上沿 R−6 与下沿 R−4 的两角（cols 2 / C−2）
                checkCellColor(grab, R - 6, 2, kMagenta, tag + "：输入框上沿左角品红");
                checkCellColor(grab, R - 6, C - 2, kMagenta, tag + "：输入框上沿右角品红");
                checkCellColor(grab, R - 4, 2, kMagenta, tag + "：输入框下沿左角品红");
                checkCellColor(grab, R - 4, C - 2, kMagenta, tag + "：输入框下沿右角品红");
                // 框内默认底：提示行 R−5，col 18 避开 "> type here"
                //（cols 3…14）与左右竖边（cols 2 / C−2）
                const TerminalFrameData frame = item->frame();
                checkCellColor(grab, R - 5, 18, frame.bgColor, tag + "：输入框内部默认底");
                // padding 带（网格外侧）：底色满幅延伸到边（#6）
                const qreal padPx = item->padding() * harness.window->effectiveDevicePixelRatio();
                const QColor band =
                    grab.pixelColor(static_cast<int>(padPx / 2), static_cast<int>(padPx / 2));
                check(colorNear(band, frame.bgColor),
                      QStringLiteral("%1：padding 带默认底（底色满幅）")
                          .arg(tag)
                          .toUtf8()
                          .constData(),
                      QStringLiteral("读回 %1 期望 %2")
                          .arg(band.name(QColor::HexArgb), frame.bgColor.name(QColor::HexArgb)));
            };

            if (!tuiSettled(QStringLiteral("全屏 TUI 水印与网格一致（900x520）")))
                return;  // 拆除与「SKIP 未执行阶段」留痕由入口的作用域守卫兜底
            assertTuiFrame(QStringLiteral("全屏 TUI 首尺寸 900x520"));

            // 放大腿：窗口 + item 同步变大，SIGWINCH 重画后重断同一组格子
            harness.resize(QSize(1000, 600));
            item->setSize(QSizeF(1000, 600));
            if (!tuiSettled(QStringLiteral("全屏 TUI 水印跟随放大（1000x600）")))
                return;  // 同上：守卫兜住拆除与 SKIP 留痕
            assertTuiFrame(QStringLiteral("全屏 TUI 放大 1000x600"));

            // 缩小腿：仍高于夹具下限（13 行 × 25 列），满幅画面必须收进新网格
            harness.resize(QSize(720, 420));
            item->setSize(QSizeF(720, 420));
            if (!tuiSettled(QStringLiteral("全屏 TUI 水印跟随缩小（720x420）")))
                return;  // 同上：守卫兜住拆除与 SKIP 留痕
            assertTuiFrame(QStringLiteral("全屏 TUI 缩小 720x420"));
        }
    }

    stageRunning = "Stage G（隐藏即不建帧）";
    // ---- Stage G：隐藏即不建帧（refresh 的 !isVisible 闸）----
    // 后台页签的终端持续输出不付 shaping/光栅化：隐藏期间新输出只进 vt，
    // 帧与 atlas 代数都不动；回场下一次 renderFrame 无条件补建
    //（ItemVisibleHasChanged → polish）。直接 setVisible 与祖先隐藏（包一层
    // 父 Item 藏父）两条路径同断言。
    {
        bool ok = true;
        TerminalItem *item = spawnStageItem(harness, "printf 'HELLO'; cat", cwd, &ok);
        if (!ok || !item) return;
        check(waitForRowText(item->session(), QStringLiteral("HELLO")),
              "像素：隐藏夹具 HELLO 就绪");
        harness.renderFrame();  // 建首帧（光标 (5,0)）
        const TerminalFrameData before = item->frame();
        const quint64 atlasBefore = item->glyphAtlas()->version();
        check(before.cursor.x == 5, "像素：隐藏夹具首帧光标 (5,0)",
              QString::number(before.cursor.x));

        item->setVisible(false);
        // 隐藏期间新输出：sendKey 'a' → tty 回显进 vt（frameReady → refresh
        // 早退，不建帧）
        item->session()->sendKey(
            {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_A, .utf8 = QByteArray("a")});
        check(waitForRowText(item->session(), QStringLiteral("HELLOa")),
              "像素：隐藏期间新输出进 vt");
        harness.renderFrame();  // polish 会跑；updatePolish 的 !isVisible 闸跳过建帧
        check(frameEqual(before, item->frame()) && item->glyphAtlas()->version() == atlasBefore,
              "像素：隐藏期不建帧（帧不变 + atlas 代数不进）",
              QStringLiteral("前 %1，后 %2（atlas v%3 → v%4）")
                  .arg(describeFrame(before, atlasBefore),
                       describeFrame(item->frame(), item->glyphAtlas()->version())));

        item->setVisible(true);
        harness.renderFrame();  // ItemVisibleHasChanged → polish → 无条件补建
        check(!frameEqual(before, item->frame()) && item->frame().cursor.x == 6,
              "像素：回场补建帧（'a' 落格、光标 (6,0)）",
              describeFrame(item->frame(), item->glyphAtlas()->version()));

        // 祖先隐藏路径：isVisible 反映有效可见性（祖先不可见即隐藏），同一
        // 套闸。spawnStageItem 会 delete harness.item——这里 nested 随
        // wrapper 一起析构，先把指针摘掉防下一阶段二次 delete
        auto *wrapper = new QQuickItem(harness.window->contentItem());
        ok = true;
        TerminalItem *nested = spawnStageItem(harness, "printf 'BEEF'; cat", cwd, &ok, wrapper);
        if (!ok || !nested) {
            harness.item = nullptr;
            delete wrapper;
            return;
        }
        check(waitForRowText(nested->session(), QStringLiteral("BEEF")),
              "像素：祖先隐藏夹具 BEEF 就绪");
        harness.renderFrame();
        const TerminalFrameData beforeAncestor = nested->frame();
        const quint64 atlasAncestor = nested->glyphAtlas()->version();

        wrapper->setVisible(false);
        nested->session()->sendKey(
            {.action = GHOSTTY_KEY_ACTION_PRESS, .key = GHOSTTY_KEY_B, .utf8 = QByteArray("b")});
        check(waitForRowText(nested->session(), QStringLiteral("BEEFb")),
              "像素：祖先隐藏期间新输出进 vt");
        harness.renderFrame();
        check(frameEqual(beforeAncestor, nested->frame()) &&
                  nested->glyphAtlas()->version() == atlasAncestor,
              "像素：祖先隐藏期不建帧（帧不变 + atlas 代数不进）",
              QStringLiteral("前 %1，后 %2")
                  .arg(describeFrame(beforeAncestor, atlasAncestor),
                       describeFrame(nested->frame(), nested->glyphAtlas()->version())));
        wrapper->setVisible(true);
        harness.renderFrame();
        check(!frameEqual(beforeAncestor, nested->frame()) && nested->frame().cursor.x == 5,
              "像素：祖先回场补建帧（'b' 落格、光标 (5,0)）",
              describeFrame(nested->frame(), nested->glyphAtlas()->version()));

        harness.item = nullptr;  // nested 随 wrapper 析构，别让下一阶段再 delete
        delete wrapper;
    }
    stageRunning = nullptr;  // 全部阶段跑完：守卫只拆除、不留 SKIP
}

std::shared_ptr<TerminalRow> makeSyntheticGlyphRow(uint64_t idLo,
                                                   const std::vector<uint32_t> &codepoints) {
    auto row = std::make_shared<TerminalRow>();
    row->id = RowId{idLo, 0xfeed};
    row->ascii_1to1 = false;
    uint64_t hash = 0xcbf29ce484222325ull;
    for (uint32_t cp : codepoints) {
        const bool wide = cp >= 0x2E80;
        RenderedCell cell;
        cell.grapheme = Grapheme{cp};
        cell.width = wide ? 2 : 1;
        cell.fg = {0xd4, 0xd4, 0xd4};
        if (wide) cell.flags.set(CellFlags::Wide);
        row->cells.push_back(cell);
        if (wide) {
            RenderedCell tail;
            tail.flags.set(CellFlags::WideSpacerTail);
            row->cells.push_back(tail);
        }
        hash = (hash ^ static_cast<uint64_t>(cp)) * 1099511628211ull;
    }
    row->content_hash = hash;
    return row;
}

TerminalSnapshot makeSyntheticSnap(uint16_t cols, uint16_t rows) {
    TerminalSnapshot snap;
    snap.cols = cols;
    snap.rows = rows;
    snap.fg = {0xd4, 0xd4, 0xd4};
    snap.bg = {0x19, 0x15, 0x15};
    snap.cursor_color = {0xd4, 0xd4, 0xd4};
    snap.cursor.visible = false;
    return snap;
}

// 图集扩容（高度翻倍）会改变归一化 UV 的分母；行缓存与在建帧都不得沿用
// 旧 UV。回归两条路径：跨帧扩容后的缓存命中 + 建帧中途扩容的当帧重试。
void runAtlasGrowthUvTest() {
    {
        GlyphAtlas atlas;
        atlas.configure(TerminalFont::create(32.0), 1.0);
        TerminalSnapshot snap = makeSyntheticSnap(24, 2);
        snap.screen_rows = {
            makeSyntheticGlyphRow(1, std::vector<uint32_t>(24, 0x2500)),
            makeSyntheticGlyphRow(2, std::vector<uint32_t>{'H', 'E', 'L', 'L', 'O'}),
        };
        TerminalRowCache cache;
        TerminalFrameData first;
        const bool firstOk = buildTerminalFrame(snap, &atlas, &first, {}, &cache, 1);
        const QSize initialSize = atlas.atlasSize();
        const quint64 initialEpoch = atlas.epoch();
        const auto st1 = cache.stats();
        check(firstOk && st1.rebuilds >= 2, "AtlasGrowth：基线行缓存帧构建");

        int next = 0;
        while (atlas.atlasSize() == initialSize && next < 2000) {
            atlas.glyph(QString(QChar(static_cast<char16_t>(0x4E00 + next))), false, false, true);
            ++next;
        }
        check(atlas.atlasSize().height() > initialSize.height(),
              "AtlasGrowth：手动填充触发图集扩容夹具",
              QStringLiteral("%1x%2 -> %3x%4")
                  .arg(initialSize.width())
                  .arg(initialSize.height())
                  .arg(atlas.atlasSize().width())
                  .arg(atlas.atlasSize().height()));
        check(atlas.epoch() != initialEpoch, "AtlasGrowth：扩容递增布局代数（旧 UV 失效）");

        TerminalFrameData cached;
        TerminalFrameData fresh;
        const bool cachedOk = buildTerminalFrame(snap, &atlas, &cached, {}, &cache, 2);
        const bool freshOk = buildTerminalFrame(snap, &atlas, &fresh, {});
        check(cachedOk && freshOk && frameEqual(cached, fresh),
              "AtlasGrowth：扩容后 RowCache 复用帧与全量帧逐实例一致（UV 分母更新）");
        const auto st2 = cache.stats();
        check(st2.tier1 == 0 && st2.misses >= 2 && st2.rebuilds == st2.misses,
              "AtlasGrowth：扩容后行缓存整体失效并重建");
    }
    {
        GlyphAtlas atlas;
        atlas.configure(TerminalFont::create(32.0), 1.0);
        TerminalSnapshot snap = makeSyntheticSnap(40, 12);
        for (int r = 0; r < 12; ++r) {
            std::vector<uint32_t> cps;
            cps.reserve(20);
            for (int c = 0; c < 20; ++c) cps.push_back(0x4E00u + static_cast<uint32_t>(r * 20 + c));
            snap.screen_rows.push_back(makeSyntheticGlyphRow(static_cast<uint64_t>(r) + 1, cps));
        }
        TerminalRowCache cache;
        TerminalFrameData built;
        TerminalFrameData fresh;
        const QSize before = atlas.atlasSize();
        const bool builtOk = buildTerminalFrame(snap, &atlas, &built, {}, &cache, 3);
        check(builtOk, "AtlasGrowth：建帧中途扩容场景帧构建成功");
        check(atlas.atlasSize().height() > before.height(),
              "AtlasGrowth：建帧中途触发图集扩容夹具命中",
              QStringLiteral("%1x%2 -> %3x%4")
                  .arg(before.width())
                  .arg(before.height())
                  .arg(atlas.atlasSize().width())
                  .arg(atlas.atlasSize().height()));
        const bool freshOk = buildTerminalFrame(snap, &atlas, &fresh, {});
        check(freshOk && frameEqual(built, fresh),
              "AtlasGrowth：中途扩容重试帧与最终 atlas 全量帧逐实例一致");
    }
}

void runRowCacheFrameTest(GlyphAtlas *atlas, const QString &cwd) {
    Q_UNUSED(cwd);
    auto *stream = TerminalSession::spawnStream({}, {}, [] {});
    stream->feedStream(QByteArrayLiteral("hello\r\nworld\r\n!"));
    bool got = false;
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < 2000) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        auto s = stream->snapshot();
        if (s && s->screen_rows.size() > 2 && s->screen_rows[1] &&
            s->screen_rows[1]->trimmedText().contains("world")) {
            got = true;
            break;
        }
        QThread::msleep(5);
    }
    check(got, "RowCache 帧集成：stream 夹具就绪");
    if (!got) {
        delete stream;
        return;
    }
    TerminalRowCache cache;
    TerminalFrameData f1, f2, f3;
    auto snap1 = stream->snapshot();
    check(buildTerminalFrame(*snap1, atlas, &f1, {}, &cache, 77), "RowCache 帧：首帧构建");
    const auto st1 = cache.stats();
    check(st1.misses >= 20 && st1.rebuilds == st1.misses, "RowCache 帧：首帧全 miss/rebuild");
    check(buildTerminalFrame(*snap1, atlas, &f2, {}, &cache, 77), "RowCache 帧：同帧再建");
    const auto st2 = cache.stats();
    check(st2.tier0 >= 20 && st2.rebuilds == st1.rebuilds, "RowCache 帧：Tier0 同快照零重建");
    check(f1.bgInstances.size() == f2.bgInstances.size() &&
              f1.glyphInstances.size() == f2.glyphInstances.size() &&
              f1.gridSignature == f2.gridSignature,
          "RowCache 帧：同帧实例一致");
    stream->feedStream(QByteArrayLiteral("Z"));
    bool changed = false;
    QElapsedTimer t2;
    t2.start();
    while (t2.elapsed() < 2000) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        auto s = stream->snapshot();
        if (s && s->screen_rows.size() > 2 && s->screen_rows[2] &&
            s->screen_rows[2]->trimmedText().contains("!Z")) {
            changed = true;
            break;
        }
        QThread::msleep(5);
    }
    check(changed, "RowCache 帧：新输出快照更新");
    if (changed) {
        auto snap2 = stream->snapshot();
        check(buildTerminalFrame(*snap2, atlas, &f3, {}, &cache, 78), "RowCache 帧：变更帧构建");
        const auto st3 = cache.stats();
        check(st3.rebuilds == st2.rebuilds + 1 && st3.tier1 >= 15,
              "RowCache 帧：hash 变只重建改动行，其余 Tier1 复用");
    }

    // 滚动复用回归（Pi TUI 退出/输出触底滚动即踩此路径）：缓存行实例的 y
    // 是行内相对坐标，跨槽位复用时必须按目标 rowTop 平移；漏平移会把旧行
    // 画在原 y，与新行叠字。
    QByteArray fill;
    for (int i = 0; i < 40; ++i) {
        if (i > 0) fill += "\r\n";
        fill += "fill-" + QByteArray::number(i);
    }
    stream->feedStream(fill);
    bool filled = false;
    QElapsedTimer t3;
    t3.start();
    while (t3.elapsed() < 2000) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        auto s = stream->snapshot();
        if (s && !s->screen_rows.empty() && s->screen_rows.back() &&
            s->screen_rows.back()->trimmedText().contains("fill-39")) {
            filled = true;
            break;
        }
        QThread::msleep(5);
    }
    check(filled, "RowCache 帧：滚动前游标抵底夹具就绪");
    if (filled) {
        auto snapFull = stream->snapshot();
        TerminalFrameData beforeScroll;
        check(buildTerminalFrame(*snapFull, atlas, &beforeScroll, {}, &cache, 79),
              "RowCache 帧：滚动前基线帧构建");
        const auto stBefore = cache.stats();
        stream->feedStream(QByteArrayLiteral("\r\nshift-1"));
        bool shifted = false;
        QElapsedTimer t4;
        t4.start();
        while (t4.elapsed() < 2000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            auto s = stream->snapshot();
            if (s && !s->screen_rows.empty() && s->screen_rows.back() &&
                s->screen_rows.back()->trimmedText().contains("shift-1")) {
                shifted = true;
                break;
            }
            QThread::msleep(5);
        }
        check(shifted, "RowCache 帧：触发一行滚动夹具就绪");
        if (shifted) {
            auto snapShift = stream->snapshot();
            TerminalFrameData cachedShift;
            check(buildTerminalFrame(*snapShift, atlas, &cachedShift, {}, &cache, 80),
                  "RowCache 帧：滚动后缓存帧构建");
            const auto stAfter = cache.stats();
            check(stAfter.tier2 > stBefore.tier2, "RowCache 帧：滚动复用命中 Tier2 位移缓存");
            TerminalFrameData freshShift;
            check(buildTerminalFrame(*snapShift, atlas, &freshShift, {}),
                  "RowCache 帧：滚动后无缓存全量重建");
            check(frameEqual(cachedShift, freshShift),
                  "RowCache 帧：滚动复用帧与全量重建逐实例一致（y 随目标行平移）");
        }
    }
    delete stream;
}

// ---- GPU 渲染基准（report-only / nightly 趋势；--bench 模式）----
// 复用 GlHarness（QQuickRenderControl + OpenGL 离屏 FBO）测完整帧渲染：
// polishItems → beginFrame → sync（updatePaintNode 几何同步）→ render →
// endFrame → glFinish，覆盖 CPU 建帧/几何同步 + GPU 提交与片元完成。
// 不在 PR 门禁里卡毫秒阈值；JSON 落盘供趋势对比（docs/terminal-perf.md）。

struct BenchTiming {
    std::vector<double> samplesNs;
    void add(double ns) { samplesNs.push_back(ns); }
    double percentile(double p) const {
        if (samplesNs.empty()) return 0.0;
        std::vector<double> sorted = samplesNs;
        std::sort(sorted.begin(), sorted.end());
        const size_t idx =
            std::min(sorted.size() - 1,
                     static_cast<size_t>(std::ceil(p * static_cast<double>(sorted.size())) - 1));
        return sorted[idx];
    }
    double mean() const {
        if (samplesNs.empty()) return 0.0;
        double sum = 0;
        for (double v : samplesNs) sum += v;
        return sum / static_cast<double>(samplesNs.size());
    }
    QJsonObject json() const {
        QJsonObject o;
        o.insert(QStringLiteral("samples"), static_cast<qint64>(samplesNs.size()));
        o.insert(QStringLiteral("p50_ns"), percentile(0.50));
        o.insert(QStringLiteral("p95_ns"), percentile(0.95));
        o.insert(QStringLiteral("mean_ns"), mean());
        return o;
    }
};

struct BenchScenario {
    QString name;
    BenchTiming timing;
    QJsonObject extra;
};

double gpuFrameNs(GlHarness &harness) {
    const auto t0 = std::chrono::steady_clock::now();
    harness.renderFrame();
    harness.fns->glFinish();
    const auto t1 = std::chrono::steady_clock::now();
    return static_cast<double>(
        std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count());
}

QString snapshotTextAt(const std::shared_ptr<const TerminalSnapshot> &snap, int row) {
    if (!snap || row < 0 || static_cast<size_t>(row) >= snap->screen_rows.size() ||
        !snap->screen_rows[static_cast<size_t>(row)])
        return {};
    const TerminalRow &tr = *snap->screen_rows[static_cast<size_t>(row)];
    QString text;
    for (const RenderedCell &cell : tr.cells) {
        const std::string t = tr.cellString(cell);
        if (t.empty())
            text += QLatin1Char(' ');
        else
            text += QString::fromStdString(t);
    }
    return text;
}

bool waitSnapshotContains(TerminalSession *session, const QString &needle, int timeoutMs) {
    if (!session) return false;
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(timeoutMs)) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        const auto snap = session->snapshot();
        if (snap) {
            const int rowCount = static_cast<int>(snap->screen_rows.size());
            for (int r = 0; r < rowCount; ++r) {
                if (snapshotTextAt(snap, r).contains(needle)) return true;
            }
        }
        QThread::msleep(1);
    }
    return false;
}

bool waitSnapshotGenerationAfter(TerminalSession *session, uint64_t oldGen, int timeoutMs) {
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(timeoutMs)) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        if (session->generation() != oldGen && session->snapshot()) return true;
        QThread::msleep(1);
    }
    return false;
}

QByteArray makeFullRedrawPayload(int cols, int rows, int frameNo, QString *markerOut) {
    const QString marker = QStringLiteral("ZZEND%1").arg(frameNo);
    if (markerOut) *markerOut = marker;
    QByteArray out;
    out.reserve(cols * rows * 2 + rows * 24 + 64);
    out += "\033[0m\033[2J";
    static const char *kColors[] = {"235", "236", "238", "24", "60", "95", "30", "53"};
    for (int r = 0; r < rows; ++r) {
        out += "\033[";
        out += QByteArray::number(r + 1);
        out += ";1H\033[48;5;";
        out += kColors[static_cast<size_t>(r) % std::size(kColors)];
        out += "m\033[38;5;";
        out += kColors[static_cast<size_t>(r + 3) % std::size(kColors)];
        out += "m";
        QByteArray line;
        line.reserve(cols);
        for (int c = 0; c < cols; ++c) line += static_cast<char>('A' + ((r + c) % 26));
        if (r == rows - 1) {
            const QByteArray mb = marker.toLatin1();
            if (cols >= mb.size()) {
                for (int i = 0; i < mb.size(); ++i) line[line.size() - mb.size() + i] = mb[i];
            }
        }
        out += line;
    }
    out += "\033[0m";
    return out;
}

QJsonObject profileJson(const TerminalItem::FrameProfile &p) {
    QJsonObject o;
    o.insert(QStringLiteral("total_us"), static_cast<double>(p.totalNs) / 1000.0);
    o.insert(QStringLiteral("build_us"), static_cast<double>(p.buildNs) / 1000.0);
    o.insert(QStringLiteral("atlas_raster_us"), static_cast<double>(p.atlasRasterNs) / 1000.0);
    o.insert(QStringLiteral("atlas_misses"), static_cast<qint64>(p.atlasMisses));
    o.insert(QStringLiteral("row_cache_rebuilds"), static_cast<qint64>(p.rowCacheRebuilds));
    o.insert(QStringLiteral("atlas_full_snapshot"), p.atlasFullSnapshot);
    o.insert(QStringLiteral("atlas_patches"), static_cast<qint64>(p.atlasPatchCount));
    o.insert(QStringLiteral("budget_us"), static_cast<double>(p.budgetNs) / 1000.0);
    o.insert(QStringLiteral("over_budget"), p.overBudget);
    o.insert(QStringLiteral("frames"), static_cast<qint64>(p.frames));
    o.insert(QStringLiteral("over_budget_frames"), static_cast<qint64>(p.overBudgetFrames));
    return o;
}

TerminalItem *spawnBenchItem(GlHarness &harness, const char *cmd, const QString &cwd, bool *ok) {
    bool started = false;
    TerminalItem *item = spawnStageItem(harness, cmd, cwd, &started);
    *ok = started && item != nullptr;
    return item;
}

QJsonObject frameInstanceJson(const TerminalFrameData &f) {
    QJsonObject o;
    o.insert(QStringLiteral("cols"), f.cols);
    o.insert(QStringLiteral("rows"), f.rows);
    o.insert(QStringLiteral("bg_instances"), static_cast<qint64>(f.bgInstances.size()));
    o.insert(QStringLiteral("glyph_instances"), static_cast<qint64>(f.glyphInstances.size()));
    o.insert(QStringLiteral("cursor_tint_instances"),
             static_cast<qint64>(f.cursorTintInstances.size()));
    o.insert(QStringLiteral("overlay_bg_instances"),
             static_cast<qint64>(f.overlayBgInstances.size()));
    o.insert(QStringLiteral("overlay_glyph_instances"),
             static_cast<qint64>(f.overlayGlyphInstances.size()));
    o.insert(QStringLiteral("grid_bands"), static_cast<qint64>(f.gridBands.size()));
    return o;
}

int runRenderBench(const QString &cwd, int iterations, const QString &jsonPath) {
    iterations = qMax(5, iterations);
    std::vector<BenchScenario> scenarios;
    bool failed = false;
    QJsonObject result;
    result.insert(QStringLiteral("version"), 1);
    result.insert(QStringLiteral("iterations"), iterations);
    result.insert(QStringLiteral("mode"), QStringLiteral("report-only"));

    auto addScenario = [&](const QString &name, BenchTiming &&timing, QJsonObject extra = {}) {
        BenchScenario sc;
        sc.name = name;
        sc.timing = std::move(timing);
        sc.extra = std::move(extra);
        scenarios.push_back(std::move(sc));
    };

    // ---- 小尺寸（800×480 逻辑）: idle / 单行输出 / hover / preedit / 全屏重绘 ----
    {
        GlHarness h;
        if (!h.create(QSize(800, 480))) {
            std::printf("FAIL GPU bench：GL render control 初始化失败\n");
            h.destroy();
            return 1;
        }
        const qreal dpr = h.window->effectiveDevicePixelRatio();
        auto finishScenario = [&](const QString &name, BenchTiming &&t, TerminalItem *item,
                                  const QJsonObject &extraIn = {}) {
            QJsonObject extra = extraIn;
            extra.insert(QStringLiteral("dpr"), dpr);
            extra.insert(QStringLiteral("device_px_w"), h.deviceSize.width());
            extra.insert(QStringLiteral("device_px_h"), h.deviceSize.height());
            if (item) {
                extra.insert(QStringLiteral("profile"), profileJson(item->frameProfile()));
                extra.insert(QStringLiteral("frame"), frameInstanceJson(item->frame()));
            }
            std::printf("BENCH-GPU %-28s p50=%9.1f us  p95=%9.1f us  n=%d\n",
                        name.toUtf8().constData(), t.percentile(0.50) / 1000.0,
                        t.percentile(0.95) / 1000.0, static_cast<int>(t.samplesNs.size()));
            std::fflush(stdout);
            addScenario(name, std::move(t), extra);
        };

        // 1) idle 帧
        {
            bool ok = false;
            TerminalItem *item = spawnBenchItem(h, "printf 'READY\\n'; cat", cwd, &ok);
            if (!ok) {
                failed = true;
            } else {
                waitSnapshotContains(item->session(), QStringLiteral("READY"), 5000);
                for (int i = 0; i < 4; ++i) h.renderFrame();
                BenchTiming t;
                for (int i = 0; i < iterations; ++i) t.add(gpuFrameNs(h));
                finishScenario(QStringLiteral("idle"), std::move(t), item);
            }
        }
        // 2) 单行输出（PTY cat 回显 → 建帧 + 几何同步 + GPU）
        {
            bool ok = false;
            TerminalItem *item =
                spawnBenchItem(h, "printf 'READY\\n'; stty raw -echo; cat", cwd, &ok);
            if (!ok) {
                failed = true;
            } else {
                waitSnapshotContains(item->session(), QStringLiteral("READY"), 5000);
                h.renderFrame();
                BenchTiming t;
                for (int i = 0; i < iterations; ++i) {
                    const QString marker = QStringLiteral("LINE%1").arg(i, 4, 10, QLatin1Char('0'));
                    const uint64_t gen = item->session()->generation();
                    item->session()->write(
                        (marker + QStringLiteral(" hello terminal\r\n")).toLatin1());
                    if (!waitSnapshotContains(item->session(), marker, 5000) &&
                        !waitSnapshotGenerationAfter(item->session(), gen, 1000)) {
                        failed = true;
                        break;
                    }
                    t.add(gpuFrameNs(h));
                }
                finishScenario(QStringLiteral("single_line_output"), std::move(t), item);
            }
        }
        // 3) hover 两个链接间切换（overlay-only 更新）
        {
            bool ok = false;
            TerminalItem *item = spawnBenchItem(
                h,
                "printf '  \\033[33mhttp://127.0.0.1\\033[0m\\033[32m:8080\\033[0m\\n"
                "http://example.com/other\\n'; cat",
                cwd, &ok);
            if (!ok) {
                failed = true;
            } else {
                waitSnapshotContains(item->session(), QStringLiteral("http://example.com/other"),
                                     5000);
                h.renderFrame();
                const QSize cell(item->glyphAtlas()->cellWidth(), item->glyphAtlas()->cellHeight());
                const qreal cellW = static_cast<qreal>(cell.width()) / dpr;
                const qreal cellH = static_cast<qreal>(cell.height()) / dpr;
                const QPointF posA(item->padding() + 8.5 * cellW, item->padding() + 0.5 * cellH);
                const QPointF posB(item->padding() + 5.5 * cellW, item->padding() + 1.5 * cellH);
                BenchTiming t;
                for (int i = 0; i < iterations; ++i) {
                    const QPointF pos = (i % 2 == 0) ? posA : posB;
                    QHoverEvent hover(QEvent::HoverMove, pos, pos, pos, Qt::NoModifier);
                    QCoreApplication::sendEvent(item, &hover);
                    t.add(gpuFrameNs(h));
                }
                finishScenario(QStringLiteral("overlay_hover_switch"), std::move(t), item);
            }
        }
        // 4) preedit 切换（overlay 字形 + 实体层更新）
        {
            bool ok = false;
            TerminalItem *item = spawnBenchItem(h, "printf 'HELLO'; cat", cwd, &ok);
            if (!ok) {
                failed = true;
            } else {
                waitSnapshotContains(item->session(), QStringLiteral("HELLO"), 5000);
                h.renderFrame();
                BenchTiming t;
                for (int i = 0; i < iterations; ++i) {
                    QInputMethodEvent preedit(
                        (i % 2 == 0) ? QStringLiteral("ab") : QStringLiteral("cd"), {});
                    item->inputMethodEvent(&preedit);
                    t.add(gpuFrameNs(h));
                }
                finishScenario(QStringLiteral("overlay_preedit_toggle"), std::move(t), item);
            }
        }
        // 5) 小尺寸全屏重绘（PTY cat 回放满屏 ANSI）
        {
            bool ok = false;
            TerminalItem *item =
                spawnBenchItem(h, "printf 'READY\\n'; stty raw -echo; cat", cwd, &ok);
            if (!ok) {
                failed = true;
            } else {
                waitSnapshotContains(item->session(), QStringLiteral("READY"), 5000);
                h.renderFrame();
                const int fullIter = qMax(5, iterations / 2);
                const int cols = item->cols();
                const int rows = item->rows();
                BenchTiming t;
                for (int i = 0; i < fullIter; ++i) {
                    QString marker;
                    const QByteArray payload = makeFullRedrawPayload(cols, rows, i, &marker);
                    item->session()->write(payload);
                    if (!waitSnapshotContains(item->session(), marker, 8000)) {
                        failed = true;
                        break;
                    }
                    t.add(gpuFrameNs(h));
                }
                QJsonObject extra;
                extra.insert(QStringLiteral("cols"), cols);
                extra.insert(QStringLiteral("rows"), rows);
                finishScenario(QStringLiteral("full_redraw_800x480"), std::move(t), item, extra);
            }
        }
        const qreal smallDpr = dpr;
        Q_UNUSED(smallDpr);
        h.destroy();
    }

    // ---- 4K@2x 等效（1920×1080 逻辑 × DPR2 = 3840×2160 设备像素）全屏重绘 ----
    {
        GlHarness h;
        if (!h.create(QSize(1920, 1080))) {
            std::printf("FAIL GPU bench 4K：GL render control 初始化失败\n");
            h.destroy();
            failed = true;
        } else {
            const qreal dpr = h.window->effectiveDevicePixelRatio();
            bool ok = false;
            TerminalItem *item =
                spawnBenchItem(h, "printf 'READY\\n'; stty raw -echo; cat", cwd, &ok);
            if (!ok) {
                failed = true;
            } else {
                waitSnapshotContains(item->session(), QStringLiteral("READY"), 5000);
                h.renderFrame();
                const int fullIter = qMax(4, iterations / 3);
                const int cols = item->cols();
                const int rows = item->rows();
                BenchTiming t;
                for (int i = 0; i < fullIter; ++i) {
                    QString marker;
                    const QByteArray payload = makeFullRedrawPayload(cols, rows, 100 + i, &marker);
                    item->session()->write(payload);
                    if (!waitSnapshotContains(item->session(), marker, 15000)) {
                        failed = true;
                        break;
                    }
                    t.add(gpuFrameNs(h));
                }
                QJsonObject extra;
                extra.insert(QStringLiteral("dpr"), dpr);
                extra.insert(QStringLiteral("device_px_w"), h.deviceSize.width());
                extra.insert(QStringLiteral("device_px_h"), h.deviceSize.height());
                extra.insert(QStringLiteral("cols"), cols);
                extra.insert(QStringLiteral("rows"), rows);
                extra.insert(QStringLiteral("profile"), profileJson(item->frameProfile()));
                extra.insert(QStringLiteral("frame"), frameInstanceJson(item->frame()));
                std::printf("BENCH-GPU %-28s p50=%9.1f us  p95=%9.1f us  n=%d\n",
                            "full_redraw_4k_dpr2", t.percentile(0.50) / 1000.0,
                            t.percentile(0.95) / 1000.0, static_cast<int>(t.samplesNs.size()));
                std::fflush(stdout);
                addScenario(QStringLiteral("full_redraw_4k_dpr2"), std::move(t), extra);
            }
            h.destroy();
        }
    }

    QJsonObject scenObj;
    for (const BenchScenario &sc : scenarios) {
        QJsonObject o = sc.extra;
        o.insert(QStringLiteral("timing"), sc.timing.json());
        scenObj.insert(sc.name, o);
    }
    result.insert(QStringLiteral("scenarios"), scenObj);
    result.insert(QStringLiteral("failed"), failed);
    if (!jsonPath.isEmpty()) {
        QFile file(jsonPath);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            std::printf("FAIL GPU bench：无法写 JSON %s\n", qPrintable(jsonPath));
            return 1;
        }
        file.write(QJsonDocument(result).toJson(QJsonDocument::Indented));
    }
    return failed ? 1 : 0;
}

}  // namespace

int main(int argc, char **argv) {
    // ---- DPR 腿参数（--dpr N）：像素断言要求有效 DPR 恰为 N（1 或 2），与
    // 宿主显示器是 1× 还是 2× 无关。合成语义实测钉死（cocoa，Qt high-dpi
    // 文档的「scale × native」在屏幕面）：QScreen::devicePixelRatio() 已把
    // QT_SCALE_FACTOR 合成在内（2× 屏上 scale 0.5 的子代 screen dpr 报
    // 1.0——本测试一次实跑实证），窗口 effectiveDevicePixelRatio() 与之相
    // 等；native = screen dpr ÷ 当前 scale。请求值 ≠ 当前值时 re-exec 自身
    // 并设 QT_SCALE_FACTOR = scale × N / screen dpr。父进程不跑测试、只透
    // 传子进程退出码；--dpr-child 是子代标记（新 scale 是 N 与 native 的纯
    // 函数，不振荡）
    int requestedDpr = 0;
    bool dprChild = false;
    bool benchMode = false;
    int benchIterations = 30;
    QString benchJsonPath;
    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--dpr") == 0 && i + 1 < argc)
            requestedDpr = QString::fromLocal8Bit(argv[++i]).toInt();
        else if (std::strcmp(argv[i], "--dpr-child") == 0)
            dprChild = true;
        else if (std::strcmp(argv[i], "--bench") == 0)
            benchMode = true;
        else if (std::strcmp(argv[i], "--bench-iterations") == 0 && i + 1 < argc)
            benchIterations = QString::fromLocal8Bit(argv[++i]).toInt();
        else if (std::strcmp(argv[i], "--json") == 0 && i + 1 < argc)
            benchJsonPath = QString::fromLocal8Bit(argv[++i]);
    }

    // 绝不开桌面窗口：平台未显式指定时强制 offscreen。注意：offscreen 平台
    // 插件不支持创建 GL 上下文，像素组需要真实平台（macOS 默认 cocoa 的
    // 隐藏窗口，从不 show()）——要跑像素组时显式 QT_QPA_PLATFORM=cocoa
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");

    QGuiApplication app(argc, argv);

    // DPR 腿：当前有效值 ≠ 请求值就 re-exec（父进程不跑测试，等子进程结束
    // 按其退出码退出；看门狗归子进程自己起）
    if (requestedDpr > 0) {
        const QScreen *screen = QGuiApplication::primaryScreen();
        if (!screen) {
            std::printf("FAIL DPR 腿：无主屏幕\n");
            return 2;
        }
        const qreal screenDpr = screen->devicePixelRatio();
        const qreal scale = qEnvironmentVariableIsSet("QT_SCALE_FACTOR")
                                ? qEnvironmentVariable("QT_SCALE_FACTOR").toDouble()
                                : 1.0;
        // screen dpr 已含 scale（见上），它就是有效 DPR
        const qreal effective = screenDpr;
        std::printf(
            "INFO DPR 腿：请求 %d，screen dpr %g（QT_SCALE_FACTOR %g，native %g）= 有效 %g%s\n",
            requestedDpr, screenDpr, scale, screenDpr / scale, effective,
            dprChild ? "（子代）" : "");
        if (qAbs(effective - requestedDpr) > 0.01) {
            if (dprChild) {
                // 子代不再 re-exec：父代设的 scale 是 N 与 native 的纯函数，到
                // 这里说明合成语义与预期不符——让像素组的 DPR 断言带实测值
                // 红出来，不静默跑错腿
                std::printf("FAIL DPR 腿：子代实跑有效 DPR %g ≠ 请求 %d\n", effective,
                            requestedDpr);
                ++g_failures;
            } else {
                QProcess child;
                // 子进程输出直通父进程终端：PASS/FAIL 逐条可见（QProcess 默认
                // 捕获，CI 日志会看不到子代的任何输出）
                child.setProcessChannelMode(QProcess::ForwardedChannels);
                QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
                // 定标 N：native × newScale = N → newScale = scale × N /
                // screen dpr（screen dpr 已含当前 scale）；覆写环境里已有的
                // QT_SCALE_FACTOR
                env.insert(QStringLiteral("QT_SCALE_FACTOR"),
                           QString::number(scale * requestedDpr / screenDpr, 'g', 9));
                child.setProcessEnvironment(env);
                child.setProgram(QCoreApplication::applicationFilePath());
                QStringList childArgs;
                for (int i = 1; i < argc; ++i) childArgs << QString::fromLocal8Bit(argv[i]);
                childArgs << QStringLiteral("--dpr-child");
                child.setArguments(childArgs);
                child.start();
                if (!child.waitForStarted(10 * 1000)) {
                    std::printf("FAIL DPR 腿：re-exec 启动失败\n");
                    return 2;
                }
                if (!child.waitForFinished(10 * 60 * 1000)) {
                    child.kill();
                    child.waitForFinished(5 * 1000);
                    std::printf("FAIL DPR 腿：re-exec 子进程超时（10min）\n");
                    return 2;
                }
                // exitCode() 只在 NormalExit 下有效：被信号收掉的子进程
                //（GL 拆除段崩溃正是这条腿要抓的形态）在 Qt 里返回的是信号
                // 号，直接透传会把崩溃报成绿
                if (child.exitStatus() != QProcess::NormalExit) {
                    std::printf("FAIL DPR 腿：re-exec 子进程被信号收掉（signal %d）\n",
                                child.exitCode());
                    return 2;
                }
                std::printf("INFO DPR 腿：子进程退出码 %d\n", child.exitCode());
                return child.exitCode();  // 走到这里必是 NormalExit（信号退出在上面判掉）
            }
        }
    }

    const QString cwd = QDir(QDir::tempPath()).filePath(QStringLiteral("steer-render-test"));
    if (benchMode) {
        QDir().mkpath(cwd);
        return runRenderBench(cwd, benchIterations, benchJsonPath);
    }
    QDir().mkpath(cwd);

    QTimer watchdog;
    watchdog.setSingleShot(true);
    QObject::connect(&watchdog, &QTimer::timeout, [] {
        qWarning("render_test 全局看门狗超时（%dms），退出", kGlobalWatchdogMs);
        std::exit(2);
    });
    watchdog.start(kGlobalWatchdogMs);

    GlyphAtlas atlas;
    // #8：终端字体走内嵌 JetBrains Mono（13 逻辑像素）；先断言注册成功，
    // 后续帧逻辑/像素组都在这份字体上跑
    check(TerminalFont::bundledRegistered(), "字体：内嵌 JetBrains Mono 注册成功");
    const QFont terminalFont = TerminalFont::create(TerminalFont::kDefaultPixelSize);
    check(terminalFont.pixelSize() == 13, "字体：默认字号 13 逻辑像素",
          QString::number(terminalFont.pixelSize()));
    check(terminalFont.families().value(0) == QLatin1String("JetBrains Mono") &&
              terminalFont.families().value(1) == QLatin1String("Menlo"),
          "字体：family 链 JetBrains Mono → Menlo → monospace",
          terminalFont.families().join(QLatin1String(",")));
    check(QFontInfo(terminalFont).family() == QLatin1String("JetBrains Mono"),
          "字体：解析到内嵌 JetBrains Mono（非系统回退）", QFontInfo(terminalFont).family());
    atlas.configure(terminalFont, 1.0);
    check(atlas.cellWidth() > 0 && atlas.cellHeight() > 0, "atlas 度量");
    {
        // atlas 单元：同键二次命中复用槽位
        const GlyphAtlas::Rect first = atlas.glyph(QStringLiteral("A"), false, false, false);
        const GlyphAtlas::Rect second = atlas.glyph(QStringLiteral("A"), false, false, false);
        check(first.x == second.x && first.y == second.y, "atlas 同键命中复用");
        const GlyphAtlas::Rect bold = atlas.glyph(QStringLiteral("A"), true, false, false);
        const GlyphAtlas::Rect italic = atlas.glyph(QStringLiteral("A"), false, true, false);
        check(bold.w == first.w && bold.h == first.h && (bold.x != first.x || bold.y != first.y),
              "字体：粗体变体独立槽位");
        check(italic.w == first.w && italic.h == first.h &&
                  (italic.x != first.x || italic.y != first.y),
              "字体：斜体变体独立槽位");
        const GlyphAtlas::Rect fastA = atlas.asciiGlyph('A', false, false);
        const GlyphAtlas::Rect fastBold = atlas.asciiGlyph('A', true, false);
        check(fastA.x == first.x && fastA.y == first.y && fastA.w == first.w &&
                  fastBold.x == bold.x && fastBold.y == bold.y,
              "atlas ASCII 快路径与 glyph 同槽位（零分配查表）");
        const GlyphAtlas::Rect blank = atlas.glyph(QStringLiteral("  "), false, false, false);
        check(blank.x == 0 && blank.y == 0 && blank.w <= 2, "atlas 空白簇落保留透明区");
    }

    runKeyMapTests();
    runClipboardShortcutTests();
    runCursorQuadsTests();
    runFrameLogicTests(&atlas, cwd);
    runAtlasGrowthUvTest();
    runRowCacheFrameTest(&atlas, cwd);
    runInputMethodItemTests();
    runClipboardShortcutIntegration(cwd);

    if (qEnvironmentVariableIsSet("STEER_RENDER_TEST_SKIP_PIXELS"))
        std::printf("SKIP 像素组（STEER_RENDER_TEST_SKIP_PIXELS=1）\n");
    else
        runPixelTests(&atlas, cwd, requestedDpr);

    if (g_failures == 0)
        std::printf("ALL PASS\n");
    else
        std::printf("FAILURES: %d\n", g_failures);
    return g_failures == 0 ? 0 : 1;
}
