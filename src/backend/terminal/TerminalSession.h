#pragma once

#include <QByteArray>
#include <QObject>
#include <QPointF>
#include <QSizeF>
#include <QString>
#include <QVariantMap>
#include <QtQml/qqml.h>

#include <ghostty/vt/render.h>
#include <ghostty/vt/terminal.h>

// vendored 1.0.2 的 key/mouse 模块头漏了 extern "C" 包裹（其余头都有，库符号
// 本身是纯 C——链接器报「possibly missing extern "C"」实证）。vendored 安装树
// 不动，在消费侧包一层；上游修复后可拆掉这层
extern "C" {
#include <ghostty/vt/key.h>
#include <ghostty/vt/mouse.h>
}

class Pty;

// 集成终端的仿真编排层（docs/terminal-architecture.md §5/§8，PR3）：
// 每终端一个实例，串起「Pty 字节流 → libghostty-vt 仿真 → render-state 快照」：
//   1. 拥有 Pty（子对象）+ GhosttyTerminal + GhosttyRenderState + 键鼠编码器，
//      全部 GUI 线程持有（§5.2——vt_write 是纯内存操作，默认不拆仿真线程）；
//   2. 消费背压：Pty::readyRead 的批次按 ≤64KB 一块喂 vt_write，单轮消费到
//      预算上限就让出事件循环（剩余再投一次 queued 消费），让键鼠/关闭事件
//      插得进来；drain 落定才做一次 render_state_update，不是每块一次；
//   3. 回调接线：WRITE_PTY（终端应答写回 Pty，回调在 vt_write 期间触发，
//      绝不在回调里再 vt_write 同一 terminal——头文件明言不可重入）；
//      TITLE_CHANGED / PWD_CHANGED（OSC 0/2、OSC 7）转 Qt 信号；
//   4. render-state 暴露给渲染层（PR4）：frameReady() 通知 + renderState()
//      访问器，TerminalItem 在 synchronize()（GUI 线程阻塞）里读快照建行
//      缓冲，画完整帧后 markFrameConsumed() 消脏。
// 不做渲染、不做 sheet 生命周期——依赖方向单向
// （TerminalSheet → TerminalItem → TerminalSession → Pty）。
class TerminalSession : public QObject {
    Q_OBJECT
    QML_ELEMENT

public:
    explicit TerminalSession(QObject *parent = nullptr);
    ~TerminalSession() override;

    // 起 shell + 铸仿真状态：ghostty_terminal_new（默认 allocator）→ 设回调
    // （USERDATA=this / WRITE_PTY / TITLE_CHANGED / PWD_CHANGED）→ Pty.start。
    // env 是子进程环境基底（TERM/COLORTERM 由 Pty 注入）；args 供
    // `sh -c "…"` 脚手架与测试用。成功发 started()，失败发 failed(reason)。
    // 每实例只 start 一次（sheet 生命周期一页一实例，重启由上层新建）。
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd,
                           const QVariantMap &env, int cols, int rows,
                           const QStringList &args = {});

    // 格子尺寸变化：ghostty_terminal_resize + Pty.resize（整数去重在 Pty 侧）。
    // cellPixelSize() 未设时按 0 像素传（vt 层仅图片协议/尺寸报告用到像素尺寸，
    // PR4 接入后在拿到字形度量时设置一次即可）。
    Q_INVOKABLE void resize(int cols, int rows);

    // 键盘事件编码：encoder 先 set_from_terminal 跟随终端模式（Kitty 协议
    // flags、cursor key 模式等），再编码成转义序列写 Pty。utf8Text 是平台
    // 侧按当前布局生成的文本（可为空；功能键传空由编码器用逻辑键推导）。
    // 仅 C++ 消费（PR4 TerminalItem 的 KeyPress 路径），不走 QML。
    void sendKey(GhosttyKeyAction action, GhosttyKey key, GhosttyMods mods,
                 const QByteArray &utf8Text = {});

    // 鼠标事件编码：encoder 先 set_from_terminal 跟随跟踪模式与格式（SGR 等），
    // 再按 surface 几何把像素位置折算成格子坐标编码写 Pty。surfaceSize 是
    // 终端视口的像素尺寸，cellSize 是单格像素尺寸（PR4 从字形度量来）。
    // button 传 GHOSTTY_MOUSE_BUTTON_UNKNOWN 表示无按键（motion 事件）。
    // 任一按键按下状态由本类随 press/release 维护（encoder 的
    // ANY_BUTTON_PRESSED 选项需要）。仅 C++ 消费（PR4）。
    void sendMouse(GhosttyMouseAction action, GhosttyMouseButton button,
                   GhosttyMods mods, const QPointF &surfacePos,
                   const QSizeF &surfaceSize, const QSizeF &cellSize);

    // 滚回滚动：delta 负值向上、正值向下（格子行数）。滚动本身不弄脏格子，
    // 但视口换了行——本方法内部刷新一次 render-state 快照让行集合与行身份
    // 立即可读；repaint 由发起滚动的调用方（PR4）自己触发，不依赖 frameReady。
    Q_INVOKABLE void scrollViewport(int delta);

    // 按 §4.4 顺序销毁子进程（透传 Pty::terminate；graceMs=0 立即强释）。
    Q_INVOKABLE void terminate(int graceMs);

    // ---- render-state 暴露（PR4 TerminalItem::synchronize 消费）----

    // 当前帧快照句柄（GUI 线程持有，synchronize 同在 GUI 线程所以直读安全；
    // 行/格数据只在下一次 update 之前有效——synchronize 里建完行缓冲即走）。
    // dirty 三态、行迭代器、光标、调色板都经 ghostty_render_state_get 读。
    GhosttyRenderState renderState() const { return m_renderState; }

    // 完整一帧画完后消脏（ghostty_render_state_clean）：全局 dirty 归 FALSE、
    // 清逐行 dirty 旗。部分消费者不要调，改用 render_state_set/row_set。
    void markFrameConsumed() { ghostty_render_state_clean(m_renderState); }

    // 单格像素尺寸（PR4 拿到字形度量后设置；resize 用它喂 vt 层的像素尺寸）。
    void setCellPixelSize(int widthPx, int heightPx);

    // 当前标题 / 工作目录（OSC 0/2、OSC 7 路径原样；缺省为空串）。变化经
    // titleChanged / pwdChanged 信号上报，读接口供 sheet 初始化兜底用。
    Q_INVOKABLE QString title() const;
    Q_INVOKABLE QString pwd() const;

signals:
    void started();
    void failed(const QString &reason);
    // OSC 0/2 标题变化（vt 回调 → get DATA_TITLE → 本信号）
    void titleChanged(const QString &title);
    // OSC 7 / OSC 9 / OSC 1337 工作目录变化（路径原样，可能是 file:// URI）
    void pwdChanged(const QString &pwd);
    // drain 落定（或 resize/exited）后 render-state 更新且 dirty!=FALSE——
    // 渲染层该画新帧了。PR4 接 frameReady → item.update()。
    void frameReady();
    // 子进程退出确认（exitCode 约定与 Pty 一致：0 正常，>0 退出码/信号号，-1 异常）
    void exited(int code);

private:
    // vt 回调蹦床：userdata 路由回实例（GHOSTTY_TERMINAL_OPT_USERDATA）。
    // 均在 vt_write 调用栈内同步触发，禁止在其中再 vt_write 同一 terminal。
    static void trampolineWritePty(GhosttyTerminal terminal, void *userdata,
                                   const uint8_t *data, size_t len);
    static void trampolineTitleChanged(GhosttyTerminal terminal, void *userdata);
    static void trampolinePwdChanged(GhosttyTerminal terminal, void *userdata);
    void handleWritePty(const QByteArray &data);
    void handleTitleChanged();
    void handlePwdChanged();

private Q_SLOTS:
    // Pty::readyRead 批次入口：并入待喂缓冲后跑一轮消费
    void drainOutput(const QByteArray &batch);

private:
    // 一轮消费：按 kFeedChunkBytes 一块喂 vt_write，最多 kFeedRoundChunks 块，
    // 超预算把剩余排队让出事件循环（键鼠/关闭事件插进来），落定才刷快照
    void consumeFeed();
    // ghostty_render_state_update + 读 dirty；!=FALSE 时 emit frameReady。
    // 只在 GUI 线程调（§8：渲染线程只 synchronize 读快照，不 update）。
    void updateRenderState();

    Pty *m_pty = nullptr;                   // 子对象：析构由 QObject 层收尸
    GhosttyTerminal m_terminal = nullptr;   // vt 仿真状态机（opaque 句柄）
    GhosttyRenderState m_renderState = nullptr; // 帧快照（GUI 线程私有）

    GhosttyKeyEncoder m_keyEncoder = nullptr;
    GhosttyKeyEvent m_keyEvent = nullptr;
    GhosttyMouseEncoder m_mouseEncoder = nullptr;
    GhosttyMouseEvent m_mouseEvent = nullptr;

    // 待喂 vt 的字节缓冲与消费游标（GUI 线程私有；游标避免逐块 remove 的
    // O(n²) 搬移，一轮结束统一压实一次）
    QByteArray m_feed;
    qsizetype m_feedPos = 0;

    int m_cellWidthPx = 0;
    int m_cellHeightPx = 0;
    bool m_startCalled = false;
    bool m_mouseAnyPressed = false; // encoder ANY_BUTTON_PRESSED 选项的本地追踪
};
