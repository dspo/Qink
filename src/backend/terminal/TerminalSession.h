#pragma once

#include <QByteArray>
#include <QMap>
#include <QObject>
#include <QPointF>
#include <QSizeF>
#include <QString>
#include <QStringList>
#include <QVariantMap>

// vendored 1.0.2 的 key/mouse 模块头漏了 extern "C" 包裹（其余头都有，库符号
// 本身是纯 C——链接器报「possibly missing extern "C"」实证）。vendored 安装树
// 不动，在消费侧包一层；上游修复后可拆掉这层。
// allocator.h 同病（无包裹），且 render/terminal 等头把它 include 在各自
// guard 之外——本块必须排在所有 vendored 头之前，借 include guard 让全 TU
// 拿到 C 链接声明（PR4b 的 ghostty_free 消费首次暴露）
extern "C" {
#include <ghostty/vt/allocator.h>
#include <ghostty/vt/key.h>
#include <ghostty/vt/mouse.h>
// 选区/格式化/粘贴模块头自带 extern "C" 包裹，直接 include
// （选区手势/文本提取/bracketed paste 的 API 面，PR4b 消费）
#include <ghostty/vt/formatter.h>
#include <ghostty/vt/paste.h>
#include <ghostty/vt/point.h>
#include <ghostty/vt/selection.h>
// 颜色解析/默认调色板（同样自带 extern "C" 包裹；Paper 默认主题的铸入面）
#include <ghostty/vt/color.h>
}

// 焦点上报编码（mode 1004 的 CSI I / CSI O；focus.h 自带 extern "C" 包裹，
// 与 modes.h 一样直接 include——本块只兜 key/mouse 等漏包裹的头）
#include <ghostty/vt/focus.h>
// 模式号打包（GHOSTTY_MODE_FOCUS_EVENT 的查询与 DEC/ANSI 归类）
#include <ghostty/vt/modes.h>
#include <ghostty/vt/render.h>
#include <ghostty/vt/terminal.h>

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
//      SIZE（XTWINOPS 尺寸查询 CSI 14/16/18/19 t 与 mode 2048 的应答源——
//      嵌入式侧职责，不装则查询零应答，真实 TUI 与 esctest2 都依赖；网格
//      读内核当前值，DECCOLM 类内核内 resize 如实反映）；XT_CHECKSUM_REPORT
//      （DECRQCRA 屏幕校验和应答，默认关、对齐 xterm 默认开 + 扩展位 23）；
//      RESIZE_WINDOW（程序请求改网格，CSI 8 t / DECSET_DECCOLM 的载体——
//      只暂存，喂食块落定即应用（流序语义），渲染层 letterbox，用户改视图
//      时重折算）；
//      DEVICE_ATTRIBUTES（DA 身份显式认领 VT520：conformance 65 + 特性 22，
//      device_type 64——内核应答本就是 VT520 级语义，身份对齐后下游按
//      等级分支的程序与内核行为一致，esctest2 的等级推导也依赖它）
//      TITLE_CHANGED / PWD_CHANGED（OSC 0/2、OSC 7）转 Qt 信号；RESET
//      （RIS/ESC c）清 OSC 标题源重发布（cwd 源保留，进度态由库前置的
//      REMOVE 回调落定）；TERMINFO_NAME 铸成 TermProfile::term()——
//      XTGETTCAP TN 查询应答与 TERM 环境变量同一身份。标题
//      三源合成（#5 重做）：OSC 源 + Pty 前台命令行源 + cwd 缺省源，
//      有效标题=OSC>前台命令>cwd，合成结果变才发 titleChanged（Windows 无
//      追踪源即 OSC>cwd）。应用层能力接线（§4.7 parity，PR6）：BELL 转
//      bellReceived；CLIPBOARD_WRITE（OSC 52/1337 Copy/kitty 5522）落
//      QClipboard（clipboard-write=allow 语义）；CLIPBOARD_READ fail-closed
//      ——granted（kitty 粘贴流等用户明示授权）照契约供读，其余 DENIED；
//      DESKTOP_NOTIFICATION（OSC 9/777）卫生后转信号；PROGRESS_REPORT
//      （OSC 9;4）存进度态发信号。注意：装 CLIPBOARD_READ 即启用 kitty
//      paste 事件（mode 5522）——paste 到开了该模式的 TUI 改送事件、程序
//      后续经 granted 读回剪贴板（terminal.h 契约），非 granted 读不受影响；
//   4. render-state 暴露给渲染层（PR4）：frameReady() 通知 + renderState()
//      访问器，TerminalItem 在 updatePolish()（GUI 线程）读快照建帧，
//      建完整帧后 markFrameConsumed() 消脏。
//   5. 选区/粘贴（PR4b）：ghostty_selection_gesture_* 解释左键手势（单击
//      cell 拖拽、双击词、三击行），formatter 提取选区文本供 Cmd+C 复制，
//      ghostty_terminal_paste 承担 Cmd+V（bracketed paste/危险文本清洗由
//      vt 层按当前模式处理）；滚轮优先按鼠标事件编码（TUI 跟踪模式），
//      无跟踪才落本地滚回。
// 不做渲染、不做 sheet 生命周期——依赖方向单向
// （TerminalSheet → TerminalItem → TerminalSession → Pty）。
class TerminalSession : public QObject {
    Q_OBJECT

public:
    // 键盘事件的编码入参（Qt 侧映射的产物，TerminalItem::mapKeyEvent 产出）。
    // 原 sendKey 5 个叠加默认参的形态到 5 为止——再添字段一律走本 struct
    //（注释承诺的兑现），调用方用指定初始化器按字段名给值
    struct TerminalKeyEvent
    {
        GhosttyKeyAction action = GHOSTTY_KEY_ACTION_PRESS;
        GhosttyKey key = GHOSTTY_KEY_UNIDENTIFIED; // 物理键位（W3C code 语义）
        GhosttyMods mods = 0;
        // 被文本生成消费掉的修饰（kitty 规范 consumed 语义：产了文本的
        // 修饰不再上报）。TerminalItem::mapKeyEvent 判定：macOS Option 产字
        // → ALT；Windows/Linux AltGr → CTRL|ALT；Shift 把字符变了（Shift+A
        // 的 "A"）→ SHIFT（Shift+Space 文本同字，不消费）。sendKey 边界按
        // mods & ~consumedMods 送编码器
        GhosttyMods consumedMods = 0;
        QByteArray utf8;                 // 平台布局生成的文本（可为空）
        uint32_t unshiftedCodepoint = 0; // kitty CSI u 字面码点；0 = 缺席
        bool composing = false;          // IME 组合中（事件属于输入法通道）
    };

    explicit TerminalSession(QObject *parent = nullptr);
    ~TerminalSession() override;

    // 起 shell + 铸仿真状态：ghostty_terminal_new（默认 allocator）→ 设回调
    // （USERDATA=this / WRITE_PTY / TITLE_CHANGED / PWD_CHANGED）→ Pty.start。
    // env 是子进程环境基底（TERM/COLORTERM 由 Pty 注入）；args 供
    // `sh -c "…"` 脚手架与测试用。成功发 started()，失败发 failed(reason)。
    // 每实例只 start 一次（sheet 生命周期一页一实例，重启由上层新建）。
    //
    // 环境与登录态（§4.1/§4.7，复用 LoginShellEnv 共享 helper）：
    //   * env 为空且 args 为空（TerminalItem 的真实终端场景）：先异步解析
    //     登录 shell 环境（不阻塞 GUI），就绪后再起；基底 = 应用继承环境 ⊕
    //     探针结果（用户 PATH/HOME/LANG），探针失败/超时/禁用沿用继承环境；
    //     argv 追加 -l 以登录 shell 起（csh/tcsh 用 -i）——.zprofile/.zshrc
    //     正常加载；locale 全缺时 LANG=en_US.UTF-8 兜底（zsh 多字节模式前提）。
    //     此时 started() 异步发出
    //   * 其余组合（显式 env 或 args 非空的脚手架/测试）：同步起，env 原样
    //     为基底（env 为空则用继承环境），不改 argv
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd,
                           const QVariantMap &env, int cols, int rows,
                           const QStringList &args = {});

    // 格子尺寸变化：ghostty_terminal_resize + Pty.resize（整数去重在 Pty 侧）。
    // cellPixelSize() 未设时按 0 像素传（vt 层仅图片协议/尺寸报告用到像素尺寸，
    // PR4 接入后在拿到字形度量时设置一次即可）。
    Q_INVOKABLE void resize(int cols, int rows);

    // 键盘事件编码：encoder 先 set_from_terminal 跟随终端模式（Kitty 协议
    // flags、cursor key 模式等），再编码成转义序列写 Pty。utf8 是平台侧按
    // 当前布局生成的文本（可为空；功能键传空由编码器用逻辑键推导）；
    // unshiftedCodepoint 是无 shift 的字面 Unicode 码点（kitty CSI u 编码
    // 必需；0 = 缺席，功能键/表外键位）。仅 C++ 消费（TerminalItem 的
    // KeyPress 路径），不走 QML。
    void sendKey(const TerminalKeyEvent &event);

    // 焦点上报（mode 1004）：先查终端的 FOCUS_EVENT 模式，开了才把
    // gained/lost 经 ghostty_focus_encode 写回 Pty（CSI I / CSI O）。没开
    // 模式的程序收到这两个序列是往命令行注入垃圾，必须门住。有效焦点的
    // 判定（item 有 active focus 且窗口活动）在 TerminalItem，这里只管
    // 「模式门 + 编码 + 写回」
    void sendFocus(bool gained);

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

    // ---- 选区 / 剪贴板（PR4b）----

    // 是否有活动选区（GHOSTTY_TERMINAL_DATA_SELECTION 有值即有）。
    Q_INVOKABLE bool hasSelection() const;

    // 选区文本提取：formatter（plain + unwrap + trim）按库文档取「与 Ghostty
    // 复制到剪贴板相同的文本」。无选区返回空串。仅 C++ 消费（PR4b Cmd+C）。
    Q_INVOKABLE QString selectionText() const;

    // 清除活动选区（普通击键时调用，主流终端语义）。内部刷新一次快照；
    // repaint 由调用方触发。
    Q_INVOKABLE void clearSelection();

    // 选词 / 选行 / 全选：按 viewport 格坐标定位（双击/三击/Cmd+A 的语义入口；
    // 结果安装为 terminal 的活动选区并刷快照）。
    Q_INVOKABLE void selectWordAt(int col, int row);
    Q_INVOKABLE void selectLineAt(int col, int row);
    Q_INVOKABLE void selectAll();

    // 取词边界码点表（词分词语义的唯一事实源，表与策略见
    // TerminalSession.cpp 的 kWordBoundaryCodepoints 注释）。公开给测试：
    // item_test 组 4e 用它把「ASCII 基线 == 库内建默认」钉成逐码点内容
    // 断言——升库时上游若改默认边界，在此暴露而不是静默腐烂
    static GhosttyCodepoints wordBoundaryCodepoints();

    // 选区手势（左键按下/拖拽/释放，docs/terminal-architecture.md §5.1）。
    // 内部经 ghostty_selection_gesture_* 维护点击序列状态：press 携带事件
    // 时间戳与重复点击距离/间隔阈值，同一位置的连击由手势识别为双击（词
    // 行为）/三击（行行为），单击为 cell 粒度拖拽。产生的选区快照安装为
    // terminal 活动选区并刷快照；release 只更新手势状态不产生选区。
    // col/row 为 viewport 格坐标（越界自动钳到网格内），posPx 为 surface
    // 设备像素位置，timeMs 为事件时间戳（QMouseEvent::timestamp()）。
    void selectionPress(int col, int row, qint64 timeMs, const QPointF &posPx);
    void selectionDrag(int col, int row, qint64 timeMs, const QPointF &posPx,
                       qreal surfaceWidthPx, qreal surfaceHeightPx);
    void selectionRelease(int col, int row);

    // 剪贴板文本 → ghostty_terminal_paste（bracketed paste 框架、危险文本
    // 转义清洗、Kitty paste 事件分流都由 vt 层按当前模式处理）。返回是否
    // 真有内容写进 Pty。
    bool pasteText(const QString &text);

    // 滚轮方向（sendMouseWheel 的编码约定，xterm 语义）：Up/Down = button
    // 4/5（垂直滚轮），Left/Right = button 6/7（水平滚轮，TUI 横向滚动的
    // 标准载体）；编码器按按下位置加 64/66 偏移出 SGR 协议按钮
    enum class MouseWheelFlow { Up, Down, Left, Right };

    // 滚轮：优先按鼠标事件编码（TUI 跟踪模式下 wheel = button 4/5（或 6/7）
    // 的 press+release 对）。tracking NONE 时编码器零输出 → 返回 false，调用
    // 方落本地滚回（scrollViewport，仅垂直滚轮有本地滚回；水平滚轮零动作）；
    // 有输出返回 true（已写 Pty）。bool 形式是既有垂直滚轮入口（Up/Down）
    bool sendMouseWheel(bool up, GhosttyMods mods, const QPointF &surfacePos,
                        const QSizeF &surfaceSize, const QSizeF &cellSize);
    bool sendMouseWheel(MouseWheelFlow flow, GhosttyMods mods,
                        const QPointF &surfacePos, const QSizeF &surfaceSize,
                        const QSizeF &cellSize);

    // vt terminal 句柄（选区手势 free 时要传最近一次用的 terminal——
    // selection.h 的手势释放契约；仅析构编排用）
    GhosttyTerminal terminalHandle() const { return m_terminal; }

    // 按 §4.4 顺序销毁子进程（透传 Pty::terminate；graceMs=0 立即强释）。
    Q_INVOKABLE void terminate(int graceMs);

    // 子进程 pid（透传 Pty；未起时 -1。诊断/自检探针用）
    qint64 pid() const;

    // ---- render-state 暴露（PR4 TerminalItem::updatePolish 消费）----

    // 当前帧快照句柄（GUI 线程持有，只许 GUI 线程读；行/格数据只在下一次
    // update 之前有效——建完帧即走）。dirty 三态、行迭代器、光标、调色板
    // 都经 ghostty_render_state_get 读。
    GhosttyRenderState renderState() const { return m_renderState; }

    // 完整一帧建完后消脏（ghostty_render_state_clean）：全局 dirty 归 FALSE、
    // 清逐行 dirty 旗。部分消费者不要调，改用 render_state_set/row_set。
    void markFrameConsumed() { ghostty_render_state_clean(m_renderState); }

    // 单格像素尺寸（PR4 拿到字形度量后设置；resize 用它喂 vt 层的像素尺寸）。
    void setCellPixelSize(int widthPx, int heightPx);

    // 当前有效标题（#5 合成：OSC 0/2 显式 > 前台命令行 > cwd 缺省，缺省
    // 「终端」由 sheet 侧给）与工作目录（OSC 7 路径原样）。变化经
    // titleChanged / pwdChanged 信号上报，读接口供 sheet 初始化兜底用
    // （与上报同源）。
    Q_INVOKABLE QString title() const;
    Q_INVOKABLE QString pwd() const;

    // OSC 9;4 进度态（应用层接线，§4.7 parity）：0–4 = REMOVE/SET/ERROR/
    // INDETERMINATE/PAUSE（GhosttyTerminalProgressState 直通），percent 为
    // 库已钳制的 -1（未给）…100；progressChanged 与二者同源
    int progressState() const { return m_progressState; }
    int progressPercent() const { return m_progressPercent; }

signals:
    void started();
    void failed(const QString &reason);
    // BEL（OPT_BELL，§4.7 parity）：页签注意力脉冲由 sheet 侧画
    // （handle.bellAt），系统提示音由 TerminalItem::attentionBeep 承担
    void bellReceived();
    // OSC 9 / OSC 777 桌面通知（OPT_DESKTOP_NOTIFICATION）：借用串即拷即转，
    // 标题/正文已做控制符剥离 + 截断卫生（标题 120 / 正文 400）
    void notificationReceived(const QString &title, const QString &body);
    // OSC 9;4 进度（OPT_PROGRESS_REPORT，ConEmu 语义）：与 progressState()/
    // progressPercent() 同源；同值序列不发（TUI 循环重发不刷信号）
    void progressChanged();
    // 有效标题变化（#5：三源合成，优先级 OSC 0/2 显式 > Pty 前台命令行
    // （仅 Unix）> cwd 缺省；任一来源变化且合成结果变才发。前后台跳变双向
    // 清 OSC 源（归因启发式：只认当前主体在场期间发的 OSC——命令在跑期间
    // 发的照常入库并优先外显；空闲期 shell 发的空闲期生效，起跑命令时清除
    // 不带入运行期），跳变后回落 cwd 缺省。终端 body 据此写 handle.title
    // （last-writer-wins 不变））
    void titleChanged(const QString &title);
    // OSC 7 / OSC 9 / OSC 1337 工作目录变化（路径原样，可能是 file:// URI）
    void pwdChanged(const QString &pwd);
    // render-state 更新且「快照可能变了」——渲染层该画新帧了。判据是
    // dirty!=FALSE **或** 自上次通知后喂过字节：库的 dirty 只是增量渲染
    // 提示，不是快照变化的完备信号（DECSCUSR/光标显隐/OSC 10/12 改了帧
    // 内容却 dirty=FALSE，探针实证）。TerminalItem 接 frameReady →
    // refresh()（GUI 线程 polish 建帧，不直接 update）。
    void frameReady();
    // 子进程退出确认（exitCode 约定与 Pty 一致：0 正常，>0 退出码/信号号，-1 异常）
    void exited(int code);

private:
    // vt 回调蹦床：userdata 路由回实例（GHOSTTY_TERMINAL_OPT_USERDATA）。
    // 均在 vt_write 调用栈内同步触发，禁止在其中再 vt_write 同一 terminal。
    static void trampolineWritePty(GhosttyTerminal terminal, void *userdata,
                                   const uint8_t *data, size_t len);
    static bool trampolineSize(GhosttyTerminal terminal, void *userdata,
                               GhosttySizeReportSize *outSize);
    static void trampolineResizeWindow(GhosttyTerminal terminal, void *userdata,
                                       const GhosttyTerminalResizeWindow *request);
    static bool trampolineDeviceAttributes(GhosttyTerminal terminal,
                                           void *userdata,
                                           GhosttyDeviceAttributes *outAttrs);
    static void trampolineTitleChanged(GhosttyTerminal terminal, void *userdata);
    static void trampolinePwdChanged(GhosttyTerminal terminal, void *userdata);
    static void trampolineBell(GhosttyTerminal terminal, void *userdata);
    static void trampolineClipboardWrite(GhosttyTerminal terminal,
                                         void *userdata,
                                         const GhosttyClipboardWrite *write);
    static void trampolineClipboardRead(GhosttyTerminal terminal,
                                        void *userdata,
                                        const GhosttyClipboardRead *read);
    static void trampolineDesktopNotification(GhosttyTerminal terminal,
                                              void *userdata,
                                              const GhosttyTerminalDesktopNotification *notification);
    static void trampolineProgressReport(GhosttyTerminal terminal,
                                         void *userdata,
                                         const GhosttyTerminalProgressReport *report);
    static void trampolineReset(GhosttyTerminal terminal, void *userdata);
    // ghostty_terminal_paste 的 MIME 读取回调与它的借用上下文（仅 paste
    // 调用栈内存活：data 指向 pasteText 栈上的 QByteArray，pos 是已读游标）
    struct PasteContextView
    {
        const QByteArray *data = nullptr;
        size_t pos = 0;
    };
    static bool trampolineMimeRead(void *userdata, GhosttyString mime,
                                   GhosttyWriter writer);
    void handleWritePty(const QByteArray &data);
    bool handleSize(GhosttySizeReportSize *outSize);
    void handleResizeWindow(const GhosttyTerminalResizeWindow *request);
    bool handleDeviceAttributes(GhosttyDeviceAttributes *outAttrs);
    // 暂存的程序化 resize 落地（consumeFeed 块落定即调；0 维按内核现值补齐）
    void applyPendingProgramResize();
    void handleTitleChanged();
    void handlePwdChanged();
    void handleBell();
    void handleClipboardWrite(const GhosttyClipboardWrite *write);
    void handleClipboardRead(const GhosttyClipboardRead *read);
    void handleDesktopNotification(
        const GhosttyTerminalDesktopNotification *notification);
    void handleProgressReport(const GhosttyTerminalProgressReport *report);
    // RIS（ESC c）后的外显状态收尾：清 OSC 标题源并重发布合成标题（cwd
    // 源保留——重置不改变进程所在目录）；进度态由库在 RESET 前先发的
    // REMOVE 回调落定（terminal.h 契约），此处不再动
    void handleReset();
    // 标题合成（#5 重做）：有效标题 = OSC 非空 ? 它 :（前台命令非空 ? 它 :
    // cwd 缺省）；合成结果变化才 emit titleChanged（三个来源共用这一个出口）
    void publishTitleIfChanged();

private Q_SLOTS:
    // Pty::readyRead 批次入口：并入待喂缓冲后跑一轮消费
    void drainOutput(const QByteArray &batch);

private:
    // 一轮消费：按 kFeedChunkBytes 一块喂 vt_write，最多 kFeedRoundChunks 块，
    // 超预算把剩余排队让出事件循环（键鼠/关闭插队），落定才刷快照
    void consumeFeed();
    // ghostty_render_state_update + 读 dirty；dirty!=FALSE 或本轮喂过字节
    // （m_fedSinceRender）时 emit frameReady。只在 GUI 线程调（§8：渲染
    // 线程只 synchronize 读快照，不 update）。
    void updateRenderState();
    // 鼠标事件编码为转义序列（sendMouse / sendMouseWheel 共用；零输出 =
    // 跟踪模式不上报，调用方据此区分）
    QByteArray encodeMouse(GhosttyMouseAction action, GhosttyMouseButton button,
                           GhosttyMods mods, const QPointF &surfacePos,
                           const QSizeF &surfaceSize, const QSizeF &cellSize);
    // viewport 格坐标 → grid ref（越界钳到网格；terminal 未就绪返回零 ref，
    // 选区 API 对零 ref 一律回 GHOSTTY_INVALID_VALUE，天然安全）
    GhosttyGridRef makeGridRef(int col, int row) const;
    // 选区快照安装为 terminal 活动选区 + 刷快照（手势与 select* 共用收尾）
    void installSelection(const GhosttySelection &selection);
    // 选区手势句柄惰性创建（press 首次触达才分配，纯查看不付构造成本）
    void ensureSelectionGesture();
    // Paper 默认主题（#8）：铸 vt 后立即经 OPT_COLOR_FOREGROUND/BACKGROUND/
    // PALETTE 设配色（16 色 ANSI 调色板 + 近黑前景 + 暖纸白背景；256 色高位
    // 保持 vt 内建默认）。先于 Pty 起跑调用，任何早期输出都按 Paper 渲染；
    // 渲染层读 render-state DATA_COLOR_* 自动画 Paper，零渲染改动
    void applyPaperColors();
    // 选中即拷贝（#1，默认开无开关）：拖拽/双击/三击形成选区后自动写系统
    // 剪贴板。无选区或无 GUI 应用（headless 测试进程）时静默跳过；Cmd+C
    // 原有路径（TerminalItem 键盘快捷路径）保留共存
    void copySelectionIfAny();

    // Pty.start 的就绪侧：基底（应用继承环境 ⊕ 探针结果）→ locale 兜底 →
    // 登录态 argv（args 为空时，§4.7）→ Pty.start（TERM/COLORTERM 仍由 Pty
    // 注入）。探针路径在 start 之后回调，start 参数暂存于下面 pending 组
    void launchShell(const QMap<QString, QString> &base, const QString &shellPath,
                     const QString &cwd, const QStringList &args);

    Pty *m_pty = nullptr;                   // 子对象：析构由 QObject 层收尸
    GhosttyTerminal m_terminal = nullptr;   // vt 仿真状态机（opaque 句柄）
    GhosttyRenderState m_renderState = nullptr; // 帧快照（GUI 线程私有）

    GhosttyKeyEncoder m_keyEncoder = nullptr;
    GhosttyKeyEvent m_keyEvent = nullptr;
    GhosttyMouseEncoder m_mouseEncoder = nullptr;
    GhosttyMouseEvent m_mouseEvent = nullptr;

    // 选区手势与三类事件（事件类型在建对象时定型，press/drag/release 各一）
    GhosttySelectionGesture m_selectionGesture = nullptr;
    GhosttySelectionGestureEvent m_gesturePressEvent = nullptr;
    GhosttySelectionGestureEvent m_gestureDragEvent = nullptr;
    GhosttySelectionGestureEvent m_gestureReleaseEvent = nullptr;

    // 待喂 vt 的字节缓冲与消费游标（GUI 线程私有；游标避免逐块 remove 的
    // O(n²) 搬移，一轮结束统一压实一次）
    QByteArray m_feed;
    qsizetype m_feedPos = 0;
    // 自上次 updateRenderState 后喂过 vt 字节：快照可能变了，dirty=FALSE
    // 也要发帧。库对「只动光标态/默认色」的序列不置 dirty（DECSCUSR、
    // DECTCEM、OSC 10/12 实测），只认 dirty 会让这类变化卡到下一次输出
    // 才进帧——blinking 光标的节拍器因此起不来、光标藏了还画在屏上
    bool m_fedSinceRender = false;

    int m_cellWidthPx = 0;
    int m_cellHeightPx = 0;
    int m_cols = 0; // 最近一次 resize/start 的网格尺寸（选区坐标钳制用）
    int m_rows = 0;
    // 程序请求的程序化 resize（RESIZE_WINDOW 回调暂存，喂食块落定即应用——
    // 回调在 vt_write 调用栈内，内联 ghostty_terminal_resize 不可取，
    // nsh-pi 同款暂存-后应用，应用点在 consumeFeed 块循环内）。哨兵与请求分离：
    // has 标志才是在途判定，
    // 0 = 维持现值是库的合法契约（terminal.h GhosttyTerminalResizeWindowGrid：
    // "or 0 to keep the current height"，xterm 语义「该向最大化」）——
    // 不能用 QSize::isEmpty() 当哨兵（宽或高 ≤0 即真，单轴请求会被吞）
    bool m_hasPendingProgramResize = false;
    int m_pendingProgramCols = 0;
    int m_pendingProgramRows = 0;
    bool m_startCalled = false;
    // encoder ANY_BUTTON_PRESSED 选项的本地追踪：按下的键位数（press 计入
    // release 计出）。多键并按时「任一键按下」要保持 true，不能像原先布尔
    // 翻转那样被后释放的键提前清掉
    int m_mousePressedCount = 0;

    // start 参数暂存（探针路径）：登录 shell 环境解析就绪后 launchShell 用
    QString m_pendingShellPath;
    QString m_pendingCwd;
    QStringList m_pendingArgs;

    // 标题三源（#5 重做，全 GUI 线程），优先级 OSC > 前台命令 > cwd 缺省：
    // OSC 0/2 原样值（handleTitleChanged 更新；命令退出的空闲跳变时清）、
    // Pty 前台命令追踪值（归一化命令行，Windows 恒空）、cwd 缺省（start 的
    // 目录 basename 起底，OSC 7 经 handlePwdChanged 跟随）。m_effectiveTitle
    // 是上次上报的合成结果（title() 与 titleChanged 同源）
    QString m_oscTitle;
    QString m_foregroundCommand;
    QString m_cwdTitle;
    QString m_effectiveTitle;

    // OSC 9;4 进度态（handleProgressReport 维护；前台命令结束——foregroundChanged
    // 运行→空闲——时复位为 REMOVE 并 emit progressChanged；progressChanged 同源）
    int m_progressState = 0;    // REMOVE（无可见进度）
    int m_progressPercent = -1; // 未给百分比
};
