// TerminalSession：libghostty-vt 仿真层与 Pty 的编排（docs/terminal-architecture.md
// §5、§8，PR3）。全部状态 GUI 线程持有：vt_write 是纯内存操作（SIMD 解析），
// 默认不拆仿真线程（profiling 后再说）；Pty 的读线程只搬字节，经背压合并的
// readyRead 批次进入本类，喂食节奏由 consumeFeed 的预算控制。
//
// 回调红线（vendored 头文件 terminal.h 明言）：所有 vt 回调在 vt_write 调用栈
// 内同步触发，回调里绝不能再 vt_write 同一 terminal（不可重入，库不检查）。
// WRITE_PTY → Pty.write 是纯字节搬运，TITLE/PWD_CHANGED → Qt 信号同样安全。
#include "TerminalSession.h"

#include "Pty.h"

#include <QDebug>

namespace {

// 单块喂食上限（§5.2：64KB 初始预算）与单轮块数预算（一轮 1 MiB，超出让出
// 事件循环，键鼠/关闭插队）。PR3 压测基线，后续 profiling 可调
constexpr int kFeedChunkBytes = 64 * 1024;
constexpr int kFeedRoundChunks = 16;

// 滚回字节预算：库默认只有约一页（头文件 GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES
// 文档：默认 10,000 字节向上取整到一页），桌面终端给 64 MiB——按压缩页后的
// resident 字节计，量级与主流终端相当
constexpr size_t kScrollbackMaxBytes = size_t(64) * 1024 * 1024;

} // namespace

TerminalSession::TerminalSession(QObject *parent)
    : QObject(parent)
{
    // Pty 是子对象：session 析构时 QObject 基类析构链自动收尸
    // （Pty 析构内部 join 读线程 + 有界强杀，§4.4 兜底）
    m_pty = new Pty(this);
    connect(m_pty, &Pty::started, this, &TerminalSession::started);
    connect(m_pty, &Pty::failed, this, &TerminalSession::failed);
    connect(m_pty, &Pty::readyRead, this, &TerminalSession::drainOutput);
    connect(m_pty, &Pty::exited, this, [this](int code) {
        // Pty 保证最后一批 readyRead 经队列先于 exited 到达（同一 GUI 队列
        // 保序），此处 feed 必已落定；补一次快照让渲染层画到子进程的最后画面
        updateRenderState();
        emit exited(code);
    });

    // 键鼠编码器随会话建一次（编码前 set_from_terminal 跟随终端模式，
    // 不需要按事件重建）
    ghostty_key_encoder_new(nullptr, &m_keyEncoder);
    ghostty_key_event_new(nullptr, &m_keyEvent);
    ghostty_mouse_encoder_new(nullptr, &m_mouseEncoder);
    ghostty_mouse_event_new(nullptr, &m_mouseEvent);
}

TerminalSession::~TerminalSession()
{
    // 释放顺序无耦合：render state / terminal / 编码器互不引用；free 后句柄
    // 置空防散落的 queued consumeFeed 落进来再摸尸
    if (m_keyEvent)
        ghostty_key_event_free(m_keyEvent);
    if (m_keyEncoder)
        ghostty_key_encoder_free(m_keyEncoder);
    if (m_mouseEvent)
        ghostty_mouse_event_free(m_mouseEvent);
    if (m_mouseEncoder)
        ghostty_mouse_encoder_free(m_mouseEncoder);
    if (m_renderState)
        ghostty_render_state_free(m_renderState);
    if (m_terminal)
        ghostty_terminal_free(m_terminal);
    m_renderState = nullptr;
    m_terminal = nullptr;
    m_keyEvent = nullptr;
    m_keyEncoder = nullptr;
    m_mouseEvent = nullptr;
    m_mouseEncoder = nullptr;
}

void TerminalSession::start(const QString &shellPath, const QString &cwd,
                            const QVariantMap &env, int cols, int rows,
                            const QStringList &args)
{
    if (m_startCalled) {
        qWarning() << "TerminalSession::start：每实例只 start 一次，忽略重复调用";
        return;
    }
    m_startCalled = true;

    if (cols <= 0 || rows > int(uint16_t(-1)) / 2 || rows <= 0
            || cols > int(uint16_t(-1)) / 2) {
        emit failed(QStringLiteral("非法格子尺寸 %1x%2").arg(cols).arg(rows));
        return;
    }

    // vt 状态机：默认 allocator（NULL），格子尺寸即 Pty 初始 winsize
    GhosttyTerminal terminal = nullptr;
    if (ghostty_terminal_new(nullptr, &terminal, uint16_t(cols), uint16_t(rows))
            != GHOSTTY_SUCCESS) {
        emit failed(QStringLiteral("ghostty_terminal_new 失败"));
        return;
    }
    m_terminal = terminal;

    const size_t scrollbackMaxBytes = kScrollbackMaxBytes;
    ghostty_terminal_set(m_terminal,
        GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &scrollbackMaxBytes);
#if defined(Q_OS_WIN)
    // ConPTY 自持屏幕缓冲、resize 不回拉 scrollback（头文件点名的 motivating
    // case）——不关这条，resize 后 vt 与 ConPTY 对画面内容各说各话
    const bool pullScrollback = false;
    ghostty_terminal_set(m_terminal,
        GHOSTTY_TERMINAL_OPT_RESIZE_PULL_SCROLLBACK, &pullScrollback);
#endif

    // 回调接线：USERDATA 先设（后续回调都经它路由回实例），WRITE_PTY 承担
    // DA/光标报告等终端应答回写；TITLE/PWD_CHANGED 对应 OSC 0/2、OSC 7
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_USERDATA, this);
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_WRITE_PTY,
        reinterpret_cast<const void *>(&TerminalSession::trampolineWritePty));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_TITLE_CHANGED,
        reinterpret_cast<const void *>(&TerminalSession::trampolineTitleChanged));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_PWD_CHANGED,
        reinterpret_cast<const void *>(&TerminalSession::trampolinePwdChanged));

    // 帧快照：与 terminal 同生命周期，GUI 线程私有（PR4 synchronize 直读）
    GhosttyRenderState state = nullptr;
    if (ghostty_render_state_new(nullptr, &state) != GHOSTTY_SUCCESS) {
        ghostty_terminal_free(m_terminal);
        m_terminal = nullptr;
        emit failed(QStringLiteral("ghostty_render_state_new 失败"));
        return;
    }
    m_renderState = state;

    // Pty 注入 TERM/COLORTERM（§4.7）；started/failed 透传
    m_pty->start(shellPath, cwd, env, cols, rows, args);
}

void TerminalSession::setCellPixelSize(int widthPx, int heightPx)
{
    if (widthPx >= 0)
        m_cellWidthPx = widthPx;
    if (heightPx >= 0)
        m_cellHeightPx = heightPx;
}

void TerminalSession::resize(int cols, int rows)
{
    if (!m_terminal || cols <= 0 || rows <= 0)
        return;
    // vt 侧 resize（reflow + FULL dirty）；整数去重在 Pty 侧（§4.6 第一道闸）
    ghostty_terminal_resize(m_terminal, uint16_t(cols), uint16_t(rows),
        uint32_t(m_cellWidthPx), uint32_t(m_cellHeightPx));
    m_pty->resize(cols, rows);
    // resize 本身消费 dirty（同步输出解除、整屏重排），立即刷新快照发帧，
    // 不等下一次 drain——拖拽 resize 时输出可能长时间静默
    updateRenderState();
}

void TerminalSession::sendKey(GhosttyKeyAction action, GhosttyKey key,
                              GhosttyMods mods, const QByteArray &utf8Text)
{
    if (!m_terminal || !m_keyEncoder || !m_keyEvent)
        return;

    // 跟随终端当前模式（Kitty 协议 flags、cursor key 应用模式等），
    // 每事件前同步一次，代价可忽略且保证不漂移
    ghostty_key_encoder_set_from_terminal(m_keyEncoder, m_terminal);
    ghostty_key_event_set_action(m_keyEvent, action);
    ghostty_key_event_set_key(m_keyEvent, key);
    ghostty_key_event_set_mods(m_keyEvent, mods);
    const GhosttyString text = {
        reinterpret_cast<const uint8_t *>(utf8Text.constData()),
        size_t(utf8Text.size()),
    };
    ghostty_key_event_set_utf8(m_keyEvent, text);

    // 绝大多数转义序列 ≤128B（vendored 头文件同款建议）；超长先探所需大小
    // 再堆上编码（探底调用不产生输出）
    uint8_t stackBuf[128];
    size_t written = 0;
    GhosttyResult result = ghostty_key_encoder_encode(
        m_keyEncoder, m_keyEvent, stackBuf, sizeof(stackBuf), &written);
    if (result == GHOSTTY_OUT_OF_SPACE) {
        size_t needed = 0;
        ghostty_key_encoder_encode(m_keyEncoder, m_keyEvent, nullptr, 0, &needed);
        QByteArray heap(int(needed), Qt::Uninitialized);
        result = ghostty_key_encoder_encode(m_keyEncoder, m_keyEvent,
            reinterpret_cast<uint8_t *>(heap.data()), needed, &written);
        if (result == GHOSTTY_SUCCESS && written > 0)
            handleWritePty(QByteArray(heap.constData(), int(written)));
        return;
    }
    if (result == GHOSTTY_SUCCESS && written > 0) {
        handleWritePty(QByteArray(reinterpret_cast<const char *>(stackBuf),
            int(written)));
    }
    // 无输出的修饰键等：written==0，静默
}

void TerminalSession::sendMouse(GhosttyMouseAction action,
                                GhosttyMouseButton button, GhosttyMods mods,
                                const QPointF &surfacePos,
                                const QSizeF &surfaceSize, const QSizeF &cellSize)
{
    if (!m_terminal || !m_mouseEncoder || !m_mouseEvent)
        return;
    if (cellSize.width() <= 0 || cellSize.height() <= 0)
        return; // 几何未就绪（PR4 尚未设置字形度量），编码不了格子坐标

    // 跟随终端跟踪模式（X10/normal/button/any）与输出格式（SGR 等）
    ghostty_mouse_encoder_set_from_terminal(m_mouseEncoder, m_terminal);
    GhosttyMouseEncoderSize size = GHOSTTY_INIT_SIZED(GhosttyMouseEncoderSize);
    size.screen_width = uint32_t(surfaceSize.width());
    size.screen_height = uint32_t(surfaceSize.height());
    size.cell_width = uint32_t(cellSize.width());
    size.cell_height = uint32_t(cellSize.height());
    // padding 全 0：终端视口坐标原点即格子原点，无内边距
    ghostty_mouse_encoder_set(m_mouseEncoder,
        GHOSTTY_MOUSE_ENCODER_OPT_SIZE, &size);
    // 「任一按键按下」随 press/release 在本地维护（motion 拖拽报告需要）；
    // 事件都从本类过手，状态不会漂
    if (action == GHOSTTY_MOUSE_ACTION_PRESS)
        m_mouseAnyPressed = true;
    else if (action == GHOSTTY_MOUSE_ACTION_RELEASE)
        m_mouseAnyPressed = false;
    ghostty_mouse_encoder_set(m_mouseEncoder,
        GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED, &m_mouseAnyPressed);
    // 同格 motion 去重（xterm/Ghostty 默认行为，头文件建议开）
    const bool trackLastCell = true;
    ghostty_mouse_encoder_set(m_mouseEncoder,
        GHOSTTY_MOUSE_ENCODER_OPT_TRACK_LAST_CELL, &trackLastCell);

    ghostty_mouse_event_set_action(m_mouseEvent, action);
    // BUTTON_UNKNOWN 约定为「无按键」（motion 事件），映射 clear_button
    if (button != GHOSTTY_MOUSE_BUTTON_UNKNOWN)
        ghostty_mouse_event_set_button(m_mouseEvent, button);
    else
        ghostty_mouse_event_clear_button(m_mouseEvent);
    ghostty_mouse_event_set_mods(m_mouseEvent, mods);
    const GhosttyMousePosition position = {
        float(surfacePos.x()),
        float(surfacePos.y()),
    };
    ghostty_mouse_event_set_position(m_mouseEvent, position);

    // 128B 覆盖一切鼠标序列（头文件同款建议）；无输出事件静默
    uint8_t buf[128];
    size_t written = 0;
    if (ghostty_mouse_encoder_encode(m_mouseEncoder, m_mouseEvent, buf,
                sizeof(buf), &written) == GHOSTTY_SUCCESS
            && written > 0) {
        handleWritePty(QByteArray(reinterpret_cast<const char *>(buf),
            int(written)));
    }
}

void TerminalSession::scrollViewport(int delta)
{
    if (!m_terminal)
        return;
    GhosttyTerminalScrollViewport behavior = {};
    behavior.tag = GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA;
    behavior.value.delta = delta; // intptr_t：负值向上，正值向下
    ghostty_terminal_scroll_viewport(m_terminal, behavior);
    // 视口换了行集合与行身份，快照立即跟上；repaint 由发起滚动的 PR4 自己
    // 触发（滚动不弄脏格子，dirty 多半是 FALSE，frameReady 不会代劳）
    updateRenderState();
}

void TerminalSession::terminate(int graceMs)
{
    m_pty->terminate(graceMs);
}

QString TerminalSession::title() const
{
    GhosttyString s = {};
    if (!m_terminal
            || ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_TITLE, &s)
                != GHOSTTY_SUCCESS)
        return QString();
    return QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len));
}

QString TerminalSession::pwd() const
{
    GhosttyString s = {};
    if (!m_terminal
            || ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_PWD, &s)
                != GHOSTTY_SUCCESS)
        return QString();
    return QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len));
}

// ---- vt 回调蹦床（vt_write 调用栈内同步触发）----

void TerminalSession::trampolineWritePty(GhosttyTerminal terminal,
                                         void *userdata, const uint8_t *data,
                                         size_t len)
{
    Q_UNUSED(terminal);
    // data 仅回调期间有效：立即拷贝成 QByteArray。只搬字节给 Pty，
    // 不触碰 vt——回调内禁止 vt_write 同一 terminal（不可重入）
    static_cast<TerminalSession *>(userdata)->handleWritePty(
        QByteArray(reinterpret_cast<const char *>(data), qint64(len)));
}

void TerminalSession::trampolineTitleChanged(GhosttyTerminal terminal,
                                             void *userdata)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleTitleChanged();
}

void TerminalSession::trampolinePwdChanged(GhosttyTerminal terminal,
                                           void *userdata)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handlePwdChanged();
}

void TerminalSession::handleWritePty(const QByteArray &data)
{
    // Pty.write 同步写 master / 输入管道；未运行时 Pty 侧静默丢弃。
    // 应答与终端自身应答同序（回调在 vt_write 期间触发，天然保序）
    m_pty->write(data);
}

void TerminalSession::handleTitleChanged()
{
    // 回调内 get DATA_TITLE 读新值（借用串，只在本次调用有效——立即转 QString）
    GhosttyString s = {};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_TITLE, &s)
            != GHOSTTY_SUCCESS)
        return;
    emit titleChanged(QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len)));
}

void TerminalSession::handlePwdChanged()
{
    GhosttyString s = {};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_PWD, &s)
            != GHOSTTY_SUCCESS)
        return;
    emit pwdChanged(QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len)));
}

// ---- 背压消费（§5.2）：≤64KB 一块，预算让出，落定刷快照 ----

void TerminalSession::drainOutput(const QByteArray &batch)
{
    m_feed += batch;
    consumeFeed();
}

void TerminalSession::consumeFeed()
{
    if (!m_terminal) {
        m_feed.clear();
        m_feedPos = 0;
        return;
    }

    // 单轮预算内逐块喂食。vt_write 可能在块中途触发 WRITE_PTY 等回调，
    // 它们只写 Pty 不回摸 m_feed（无重入），游标推进是安全的
    const char *base = m_feed.constData();
    int chunks = 0;
    while (m_feedPos < m_feed.size() && chunks < kFeedRoundChunks) {
        const qsizetype n = qMin<qsizetype>(kFeedChunkBytes,
            m_feed.size() - m_feedPos);
        ghostty_terminal_vt_write(m_terminal,
            reinterpret_cast<const uint8_t *>(base + m_feedPos), size_t(n));
        m_feedPos += n;
        ++chunks;
    }

    if (m_feedPos < m_feed.size()) {
        // 预算用尽：压实缓冲（游标归零，避免逐块 remove 的 O(n²) 搬移），
        // 再投一次 queued 消费让事件循环喘口气——键鼠/关闭插得进来
        m_feed.remove(0, m_feedPos);
        m_feedPos = 0;
        QMetaObject::invokeMethod(this, &TerminalSession::consumeFeed,
            Qt::QueuedConnection);
        return;
    }

    m_feed.clear();
    m_feedPos = 0;
    // drain 落定才做一次 render_state_update，不是每块一次（§5.2 帧节拍）
    updateRenderState();
}

void TerminalSession::updateRenderState()
{
    if (!m_terminal || !m_renderState)
        return;
    if (ghostty_render_state_update(m_renderState, m_terminal)
            != GHOSTTY_SUCCESS) {
        qWarning() << "TerminalSession: ghostty_render_state_update 失败";
        return;
    }
    GhosttyRenderStateDirty dirty = GHOSTTY_RENDER_STATE_DIRTY_FALSE;
    ghostty_render_state_get(m_renderState, GHOSTTY_RENDER_STATE_DATA_DIRTY,
        &dirty);
    if (dirty != GHOSTTY_RENDER_STATE_DIRTY_FALSE)
        emit frameReady();
}
