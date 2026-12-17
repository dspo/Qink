// TerminalSession：libghostty-vt 仿真层与 Pty 的编排（docs/terminal-architecture.md
// §5、§8，PR3）。全部状态 GUI 线程持有：vt_write 是纯内存操作（SIMD 解析），
// 默认不拆仿真线程（profiling 后再说）；Pty 的读线程只搬字节，经背压合并的
// readyRead 批次进入本类，喂食节奏由 consumeFeed 的预算控制。
//
// 回调红线（vendored 头文件 terminal.h 明言）：所有 vt 回调在 vt_write 调用栈
// 内同步触发，回调里绝不能再 vt_write 同一 terminal（不可重入，库不检查）。
// WRITE_PTY → Pty.write 是纯字节搬运，TITLE/PWD_CHANGED → Qt 信号同样安全。
#include "TerminalSession.h"

#include "LoginShellEnv.h"
#include "Pty.h"
#include "TermProfile.h"

#include <QDebug>
#include <QFileInfo>
#include <QGuiApplication>
#include <QClipboard>
#include <QProcessEnvironment>
#include <QUrl>

#include <algorithm>
#include <cstdint>
#include <iterator>

namespace {

// 单块喂食上限（§5.2：64KB 初始预算）与单轮块数预算（一轮 1 MiB，超出让出
// 事件循环，键鼠/关闭插队）。PR3 压测基线，后续 profiling 可调
constexpr int kFeedChunkBytes = 64 * 1024;
constexpr int kFeedRoundChunks = 16;

// 滚回字节预算：库默认只有约一页（头文件 GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES
// 文档：默认 10,000 字节向上取整到一页），桌面终端给 64 MiB——按压缩页后的
// resident 字节计，量级与主流终端相当
constexpr size_t kScrollbackMaxBytes = size_t(64) * 1024 * 1024;

// ---- 双击取词的词边界码点集（select_word / 选区手势 PRESS·DRAG 三处消费）----
// 上游 vendored libghostty-vt 1.0.2 的内建默认边界是**精确 17 个 ASCII**：
// space " $ ' ( ) , : ; < > [ ] ` { | }（黑盒逐码点提取；非 ASCII 一律词内
// ——连全角空格 U+3000 都不分词）。传入集合是**替换**而非追加：这张表一旦
// 缺 0x0020，双击退化成整行选中。基线与库默认的等价关系不是口头事实，
// item_test 组 4e 用内容断言钉死（逐码点对照裸库默认），升库腐烂在此暴露；
// 升级流程另见 third_party/ghostty-vt/README.md 的「重探默认边界」步骤。
//
// 扩展规则（按优先级，后规则不得覆盖前规则）：
//   1. CJK 句读/句子终止符进边界（。！？、；：等）——全角形式不是 POSIX
//      路径/URI 字符集成员，「镜像 ASCII」在这批码点上换不来任何文件名
//      语义，只换来中文散文分句失效（！？曾因镜像漏收，太好了！我们赢了
//      会整句巨词），故不问镜像直接收；
//   2. 其余全角标点按 ASCII 对应物归类——ASCII 边界的全角镜像（（）［］
//      ｛｝｜＂＄＇｀＜＞）进边界，ASCII 词内字符的全角镜像（＃％＆＊＋－
//      ．／＝＠＿）保持词内。注意这批只对纯 ASCII 形态的路径/URL 语义
//      有意义：含全角标点的 CJK 文件名（报告（终稿）.md）会被这些标点
//      切开——中文分句优先于整名双击，有意取舍（render_test 有文档性
//      用例钉住）；
//   3. 排版标点进边界：弯引号/破折号/省略号/间隔号/NBSP/度/参考记号等
//      （NBSP 与全角空格同属空白类，空白必分词）；
//   4. 文字类保持词内（连续文字整词选中）：汉字/假名/谚文、々〇ー、
//      全角字母数字。
// 残余边界（勿把「CJK 友好」读成「中文按词选」）：本表是**标点分词**，
// 不是 UAX #29 词切分——无标点的纯中文长句仍整句选中（终端复制路径/
// 日志行往往正想要这个）；emoji 与相邻汉字同属词内会粘连。混排行
// （中文 + ASCII 词）的跨半行巨词已被本表消灭。
constexpr uint32_t kWordBoundaryCodepoints[] = {
    // ASCII 基线（= 上游默认边界，逐字对齐；item_test 4e 内容断言守卫）
    0x0020, 0x0022, 0x0024, 0x0027, 0x0028, 0x0029, 0x002C, 0x003A,
    0x003B, 0x003C, 0x003E, 0x005B, 0x005D, 0x0060, 0x007B, 0x007C,
    0x007D,
    // 排版标点 + 空白类（NBSP、§ «» ° · –—― ‘’‚ ""„ • ‥ … ‹› ※）
    0x00A0, 0x00A7, 0x00AB, 0x00B0, 0x00B7, 0x2013, 0x2014, 0x2015,
    0x2018, 0x2019, 0x201A, 0x201C, 0x201D, 0x201E, 0x2022, 0x2025,
    0x2026, 0x2039, 0x203A, 0x203B,
    // CJK 符号（全角空格、顿号句号、〈〉《》「」『』【】〖〗、浪线、间隔号）
    0x3000, 0x3001, 0x3002, 0x3008, 0x3009, 0x300A, 0x300B, 0x300C,
    0x300D, 0x300E, 0x300F, 0x3010, 0x3011, 0x3016, 0x3017, 0x301C,
    0x3030, 0x30FB,
    // 全角形式：句子终止符 ！？（规则 1）与 ASCII 边界字符的全角镜像
    // （规则 2）；半角片假名标点 ｡｢｣､･ 同批
    0xFF01, 0xFF02, 0xFF04, 0xFF07, 0xFF08, 0xFF09, 0xFF0C, 0xFF1A,
    0xFF1B, 0xFF1C, 0xFF1E, 0xFF1F, 0xFF3B, 0xFF3D, 0xFF40, 0xFF5B,
    0xFF5C, 0xFF5D, 0xFF5E, 0xFF61, 0xFF62, 0xFF63, 0xFF64, 0xFF65,
};

// 表必须严格递增：防重复/错序（th_2Q8BPF），给将来的二分查找留前提
constexpr bool wordBoundaryTableSorted()
{
    for (size_t i = 1; i < std::size(kWordBoundaryCodepoints); ++i) {
        if (kWordBoundaryCodepoints[i] <= kWordBoundaryCodepoints[i - 1])
            return false;
    }
    return true;
}
static_assert(wordBoundaryTableSorted(), "词边界表必须严格递增且无重复");

// ---- Paper 默认主题（#8）：唯一主题、无配置入口 ----
// 色值是本仓库的主题事实数据：取自 Otty Paper 主题的 RGB 取值（clean-room
// 协作——只采集色值事实与观感目标，不参考、不移植任何主题实现代码）。
// 前景近黑、背景暖纸白；16 色 ANSI 调色板按同族低饱和度重调。256 色高位
// （16–255）保持 vt 内建默认（标准 xterm 扩展色，见 applyPaperColors）；
// 光标色不单独设（缺省即跟前景）。经 vt 选项铸入，渲染层读 render-state
// DATA_COLOR_* 自动画 Paper，零渲染改动
constexpr char kPaperForegroundHex[] = "#1A1A1A";
constexpr char kPaperBackgroundHex[] = "#FCFBF9";
struct PaperPaletteEntry
{
    int index;
    const char *hex;
};
constexpr PaperPaletteEntry kPaperPalette[16] = {
    {0, "#1A1A1A"},  {1, "#A33A3A"},  {2, "#2B5A38"},  {3, "#A85A20"},
    {4, "#4A7A8A"},  {5, "#4A3A6A"},  {6, "#3A7A6A"},  {7, "#474646"},
    {8, "#8C8A80"},  {9, "#C36A6A"},  {10, "#6B9A78"}, {11, "#C88A50"},
    {12, "#7A9AAA"}, {13, "#8A7A9A"}, {14, "#6ABAAA"}, {15, "#2F2E2E"},
};

// cwd → 缺省标题（§7.5）：取 basename；OSC 7 常见发 file:// URI，先落本地
// 路径再取名字。根目录等 basename 为空的形态回退整条路径，保证标题源非空
// （路径拿不到才算空——上层缺省「终端」由 sheet 侧给）
QString cwdTitleFromPath(const QString &path)
{
    if (path.isEmpty())
        return {};
    QString local = path;
    if (local.startsWith(QLatin1String("file:"))) {
        const QUrl url(local);
        local = url.isValid() && !url.toLocalFile().isEmpty() ? url.toLocalFile() : local;
    }
    while (local.size() > 1 && local.endsWith(QLatin1Char('/')))
        local.chop(1);
    const qsizetype slash = local.lastIndexOf(QLatin1Char('/'));
    const QString name = slash >= 0 ? local.mid(slash + 1) : local;
    return name.isEmpty() ? local : name;
}

// 通知文本卫生（§4.7 parity：OSC 9/777 是进程外文本——terminal.h 程序状态
// 契约同款忠告，出终端显示前剥 C0/C1 控制符与 Cf 格式字符（含双向排版覆盖，
// 防假名/排版注入），去首尾空白，超长截断加省略号）
QString sanitizeNotificationText(const GhosttyString &s, int maxLen)
{
    QString text = QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len));
    QString out;
    out.reserve(text.size());
    for (const QChar &ch : text) {
        const QChar::Category category = ch.category();
        if (category == QChar::Other_Control || category == QChar::Other_Format)
            continue;
        out.append(ch);
    }
    out = out.trimmed();
    if (out.size() > maxLen)
        out = out.left(maxLen) + QStringLiteral("…");
    return out;
}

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
    // 前台命令追踪（#5）：Unix 有信号（命令名/空串），Windows 恒不发——
    // 两种路径在标题合成里自然收敛，见 publishTitleIfChanged
    connect(m_pty, &Pty::foregroundChanged, this,
        [this](const QString &command) {
            const bool wasRunning = !m_foregroundCommand.isEmpty();
            m_foregroundCommand = command;
            // 跳变双向清 OSC 源（归因启发式）：运行→空闲时，命令在跑期间 vt
            // 收到的 OSC 0/2 多半是该命令（vim 等）设的，命令退出其标题一并
            // 作废，有效标题回落 cwd 缺省；空闲→运行时，空闲期入库的 OSC
            // 多半是 shell precmd 标题钩子设的，不属于即将跑的命令——不清则
            // 带标题钩子的 shell 里跑 sleep 会外显 precmd 标题而非命令行。
            // 命令自己在跑期间发的 OSC 照常入库并优先外显。
            // 谓词注意：跳变 = 「运行/空闲状态翻转」，即 wasRunning 与
            // command.isEmpty() 同值（运行→空闲：true==true；空闲→运行：
            // false==false）；两者不同值是运行中的改名（vim→less），不清。
            // foregroundChanged 只在名字变化时发，所以此谓词就是跳变检测
            if (wasRunning == command.isEmpty())
                m_oscTitle.clear();
            // 前台命令结束（运行→空闲：shell 提示符返回）：终端自己清除运行状态与
            // 进度态（issues-1210 issue_1）——不依赖程序发 REMOVE（被 ⌃C 打断 /
            // 崩溃 / 工具不发「完成」都可能没有）。与 handleProgressReport 同值去重
            // 口径；改名（vim→less，运行→运行）不清。
            if (wasRunning && command.isEmpty()
                    && (m_progressState != 0 || m_progressPercent != -1)) {
                m_progressState = 0;
                m_progressPercent = -1;
                emit progressChanged();
            }
            publishTitleIfChanged();
        });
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
    // 置空防散落的 queued consumeFeed 落进来再摸尸。
    // 选区手势要先于 terminal 释放并带上 terminal（手势内部持有指向本
    // terminal 的 tracked refs，selection.h 的释放契约——传 NULL 只在
    // terminal 已释放时才允许）
    if (m_selectionGesture)
        ghostty_selection_gesture_free(m_selectionGesture, m_terminal);
    if (m_gesturePressEvent)
        ghostty_selection_gesture_event_free(m_gesturePressEvent);
    if (m_gestureDragEvent)
        ghostty_selection_gesture_event_free(m_gestureDragEvent);
    if (m_gestureReleaseEvent)
        ghostty_selection_gesture_event_free(m_gestureReleaseEvent);
    m_selectionGesture = nullptr;
    m_gesturePressEvent = nullptr;
    m_gestureDragEvent = nullptr;
    m_gestureReleaseEvent = nullptr;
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
    m_cols = cols;
    m_rows = rows;

    // cwd 缺省标题（§7.5 合成的第三优先级）：以启动目录 basename 起底，
    // OSC 7 到来后由 handlePwdChanged 跟随更新。立即发布一次——页签在
    // shell 输出第一行之前就该显示「在哪」，不等 OSC/前台事件
    m_cwdTitle = cwdTitleFromPath(cwd);
    publishTitleIfChanged();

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

    // Paper 默认主题（#8）：铸 vt 后立即设 fg/bg/16 色 palette，先于 Pty 起
    // 跑——任何早期输出都按 Paper 渲染
    applyPaperColors();

    // 回调接线：USERDATA 先设（后续回调都经它路由回实例），WRITE_PTY 承担
    // DA/光标报告等终端应答回写；TITLE/PWD_CHANGED 对应 OSC 0/2、OSC 7；
    // 应用层能力接线（§4.7 parity，PR6）：BELL / CLIPBOARD_WRITE /
    // CLIPBOARD_READ / DESKTOP_NOTIFICATION / PROGRESS_REPORT
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_USERDATA, this);
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_WRITE_PTY,
        reinterpret_cast<const void *>(&TerminalSession::trampolineWritePty));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_TITLE_CHANGED,
        reinterpret_cast<const void *>(&TerminalSession::trampolineTitleChanged));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_PWD_CHANGED,
        reinterpret_cast<const void *>(&TerminalSession::trampolinePwdChanged));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_BELL,
        reinterpret_cast<const void *>(&TerminalSession::trampolineBell));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE,
        reinterpret_cast<const void *>(&TerminalSession::trampolineClipboardWrite));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_CLIPBOARD_READ,
        reinterpret_cast<const void *>(&TerminalSession::trampolineClipboardRead));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_DESKTOP_NOTIFICATION,
        reinterpret_cast<const void *>(&TerminalSession::trampolineDesktopNotification));
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_PROGRESS_REPORT,
        reinterpret_cast<const void *>(&TerminalSession::trampolineProgressReport));
    // XTWINOPS 尺寸应答（CSI 14/16/18/19 t 与 mode 2048，OPT_SIZE）：嵌入式
    // 侧职责——不装则这些查询零应答，真实 TUI（窗口尺寸协商）与 esctest2
    // 都依赖；应答网格读内核当前值（见 handleSize）
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_SIZE,
        reinterpret_cast<const void *>(&TerminalSession::trampolineSize));
    // RESIZE_WINDOW（CSI 8 t / DECSET_DECCOLM 的程序化改网格请求）：接受
    // 并只动网格 + PTY（item 像素尺寸不动，渲染层 letterbox；用户改视图
    // 尺寸时网格按视图重折算，即视图文始终有最终裁量权）。回调只暂存，
    // consumeFeed 落定后应用（见 handleResizeWindow/consumeFeed）
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_RESIZE_WINDOW,
        reinterpret_cast<const void *>(&TerminalSession::trampolineResizeWindow));
    // DA 身份（CSI c / CSI > c / CSI = c 应答源）：显式认领 VT520，见
    // handleDeviceAttributes——不认领则内核默认 62，与内核 VT4+ 语义脱节
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES,
        reinterpret_cast<const void *>(&TerminalSession::trampolineDeviceAttributes));
    // RESET（RIS / ESC c）：vt 已重置完才回调（terminal.h：TITLE/PWD_CHANGED
    // 不为清空补发），外显状态在这里自己跟上（见 handleReset）
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_RESET,
        reinterpret_cast<const void *>(&TerminalSession::trampolineReset));
    // DECRQCRA（XTCHECKSUM）屏幕校验和应答：库默认关，理由是安全边界——
    // 头文件明说这是屏幕回读通道（程序可逐格 checksum 读回整屏，包括先前
    // 程序的输出）。我们选择对齐 xterm 默认开（扩展位 23 = checksumExtension
    // 默认资源）：终端页签每页独立 PTY，回读泄漏面限于本会话先前输出的
    // 可见面，不跨页签/会话；esctest2 的 DECRQCRA 对账与 xterm 语义脚本
    // 都依赖它。明知并接受这条边界；若未来要做严格隔离，收紧点是这里
    const bool xtChecksumReport = true;
    ghostty_terminal_set(m_terminal,
        GHOSTTY_TERMINAL_OPT_XT_CHECKSUM_REPORT, &xtChecksumReport);
    const uint8_t xtChecksumExtension = 23;
    ghostty_terminal_set(m_terminal,
        GHOSTTY_TERMINAL_OPT_XT_CHECKSUM_EXTENSION, &xtChecksumExtension);

    // 帧快照：与 terminal 同生命周期，GUI 线程私有（PR4 synchronize 直读）
    GhosttyRenderState state = nullptr;
    if (ghostty_render_state_new(nullptr, &state) != GHOSTTY_SUCCESS) {
        ghostty_terminal_free(m_terminal);
        m_terminal = nullptr;
        emit failed(QStringLiteral("ghostty_render_state_new 失败"));
        return;
    }
    m_renderState = state;

    // 环境解析策略（§4.1/§4.7）：env 与 args 都为空 = TerminalItem 的真实
    // 终端场景，先异步解析登录 shell 环境（GUI 线程不等它，started 随之异步），
    // 再等 TERM/terminfo 探针（TermProfile；启动时已 warmUp 预热，多数直接
    // 就绪）——两探齐了才起 shell，TERM 与环境块同批定版，子进程只经历一次
    // spawn；其余组合（脚手架/测试）同步起，行为与 PR3 之前一致
    if (env.isEmpty() && args.isEmpty()) {
        m_pendingShellPath = shellPath;
        m_pendingCwd = cwd;
        m_pendingArgs = args;
        LoginShellEnv::requestEnvironment(this, [this](const QMap<QString, QString> &probed) {
            TermProfile::ensureResolved(this, [this, probed] {
                launchShell(probed, m_pendingShellPath, m_pendingCwd, m_pendingArgs);
            });
        });
        return;
    }

    QMap<QString, QString> base;
    for (auto it = env.cbegin(); it != env.cend(); ++it)
        base.insert(it.key(), it.value().toString());
    launchShell(base, shellPath, cwd, args);
}

// Pty.start 的就绪侧（§4.7）。基底 = 应用继承环境 ⊕ 登录 shell 环境（两边都
// 有的变量以登录 shell 为准，对齐 VS Code 的 { ...process.env, ...shellEnv }）；
// base 为空（探针失败/超时/禁用，或脚手架没传 env）时只剩继承环境。
// locale 全缺时 LANG=en_US.UTF-8 兜底（zsh 进多字节模式是 CJK 交互的前提）；
// args 为空的真实终端以登录 shell 起（zsh/bash 有 tty 自动进交互，加 -l 即可；
// csh/tcsh 无单独登录参数，用 -i）。TERM/COLORTERM 仍由 Pty 注入盖写
void TerminalSession::launchShell(const QMap<QString, QString> &base,
                                  const QString &shellPath, const QString &cwd,
                                  const QStringList &args)
{
    // XTGETTCAP TN 查询应答身份（terminal.h OPT_TERMINFO_NAME，数据被库拷贝
    // 入终端，栈上 QByteArray 存活到调用返回即可）：与应用经 TERM 广播的名字
    // 一致（Pty::start 注入的就是 TermProfile::term()）——程序按 TN 查到与
    // TERM 相同的条目名，能力表两边对齐。不设则库对 TN 查询零应答
    const QByteArray termName = TermProfile::term().toUtf8();
    const GhosttyString termInfoName = {
        reinterpret_cast<const uint8_t *>(termName.constData()),
        size_t(termName.size()),
    };
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_TERMINFO_NAME,
        &termInfoName);

    const QProcessEnvironment inherited = QProcessEnvironment::systemEnvironment();
    // 先在 QString 映射上合并 + locale 兜底，再转 QVariantMap 喂 Pty
    QMap<QString, QString> merged;
    const QStringList keys = inherited.keys();
    for (const QString &k : keys)
        merged.insert(k, inherited.value(k));
    for (auto it = base.cbegin(); it != base.cend(); ++it)
        merged.insert(it.key(), it.value());
    LoginShellEnv::ensureLocale(merged);

    QVariantMap env;
    for (auto it = merged.cbegin(); it != merged.cend(); ++it)
        env.insert(it.key(), it.value());

    QStringList spawnArgs = args;
#ifdef Q_OS_UNIX
    if (spawnArgs.isEmpty()) {
        const QString baseName = QFileInfo(shellPath).fileName();
        if (baseName == QLatin1String("csh") || baseName == QLatin1String("tcsh"))
            spawnArgs << QLatin1String("-i");
        else
            spawnArgs << QLatin1String("-l");
    }
#endif
    m_pty->start(shellPath, cwd, env, m_cols, m_rows, spawnArgs);
}

// Paper 默认主题铸入（#8）。palette 是整体替换的（OPT_COLOR_PALETTE 契约：
// 256 项整组设入、NULL 才回内建默认），「只设 0–15、高位保持 vt 默认」因此
// 先取 ghostty_color_palette_default（头文件文档：写的正是内建默认调色板
// ——base16 默认 + xterm 6×6×6 cube + 灰阶），再覆写 0–15 为 Paper 色。
// 光标色不设 OPT_COLOR_CURSOR：缺省即跟前景（#1A1A1A），render-state 的
// COLOR_CURSOR 因此保持无显式值
void TerminalSession::applyPaperColors()
{
    if (!m_terminal)
        return;
    auto parseColor = [](const char *hex, GhosttyColorRgb *out) {
        return ghostty_color_parse(hex, qstrlen(hex), out) == GHOSTTY_SUCCESS;
    };
    GhosttyColorRgb fg = {};
    if (parseColor(kPaperForegroundHex, &fg))
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg);
    GhosttyColorRgb bg = {};
    if (parseColor(kPaperBackgroundHex, &bg))
        ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg);

    GhosttyColorRgb palette[256];
    ghostty_color_palette_default(palette);
    for (const PaperPaletteEntry &entry : kPaperPalette) {
        GhosttyColorRgb rgb = {};
        if (parseColor(entry.hex, &rgb))
            palette[entry.index] = rgb;
    }
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, palette);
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
    m_cols = cols;
    m_rows = rows;
    if (qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE")) {
        qDebug().noquote() << QStringLiteral("[term] session resize %1x%2 cell=%3x%4")
            .arg(cols).arg(rows).arg(m_cellWidthPx).arg(m_cellHeightPx);
    }
    // vt 侧 resize（reflow + FULL dirty）；整数去重在 Pty 侧（§4.6 第一道闸）
    ghostty_terminal_resize(m_terminal, uint16_t(cols), uint16_t(rows),
        uint32_t(m_cellWidthPx), uint32_t(m_cellHeightPx));
    m_pty->resize(cols, rows);
    // resize 本身消费 dirty（同步输出解除、整屏重排），立即刷新快照发帧，
    // 不等下一次 drain——拖拽 resize 时输出可能长时间静默
    updateRenderState();
}

void TerminalSession::sendKey(const TerminalKeyEvent &event)
{
    if (!m_terminal || !m_keyEncoder || !m_keyEvent)
        return;
    // IME 组合守卫的最后一道（composing 事件属于输入法通道，绝不编码）。
    // 在边界显式做、不交给库：composing 位对输出有无抑制，头文件没有承诺
    //（当前库对 composing 事件零输出，input_test 有行为记录）——守卫不
    // 依赖它，库行为变了组合中的键照样进不了 Pty
    if (event.composing)
        return;

    // 跟随终端当前模式（Kitty 协议 flags、cursor key 应用模式等），
    // 每事件前同步一次，代价可忽略且保证不漂移
    ghostty_key_encoder_set_from_terminal(m_keyEncoder, m_terminal);
    ghostty_key_event_set_action(m_keyEvent, event.action);
    ghostty_key_event_set_key(m_keyEvent, event.key);
    // 文本生成消费掉的修饰（AltGr/Option 产文本）按 effective mods 送：
    // kitty 路径本就按 consumed 掩码（探针：altgr'@' consumed=CA 两态皆
    // 0x40），但 vendored legacy 路径的 ctrl 映射不采纳 consumed（探针：
    // mods=CTRL|ALT + consumed=CA + text '@' → 0x00 ctrl 映射垃圾）——
    // 在边界统一掩掉才能让德语 AltGr+Q 在 legacy 模式也送 "@" 而非 NUL。
    // consumedMods 照常上报给 encoder（kitty 模式的掩码依据）
    const GhosttyMods effectiveMods = event.mods & ~event.consumedMods;
    ghostty_key_event_set_mods(m_keyEvent, effectiveMods);
    ghostty_key_event_set_consumed_mods(m_keyEvent, event.consumedMods);
    ghostty_key_event_set_unshifted_codepoint(m_keyEvent,
                                              event.unshiftedCodepoint);
    // composing 不设：组合中的事件已在上面整体拒收，走到这里的 composing
    // 恒为 false（事件对象复用，不会残留上一次的位）
    const GhosttyString text = {
        reinterpret_cast<const uint8_t *>(event.utf8.constData()),
        size_t(event.utf8.size()),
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

void TerminalSession::sendFocus(bool gained)
{
    if (!m_terminal)
        return;
    // 模式门（terminal.h DATA_MODE 契约：先填 mode 再 get）：程序没开
    // DECSET 1004 时绝不写 CSI I/O——对 shell 命令行这是纯垃圾注入
    GhosttyTerminalModeConfig mode = {};
    mode.mode = GHOSTTY_MODE_FOCUS_EVENT;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_MODE, &mode)
            != GHOSTTY_SUCCESS
        || !mode.value)
        return;
    // CSI I / CSI O 共 4 字节，栈上缓冲绰绰有余
    uint8_t buf[8];
    size_t written = 0;
    if (ghostty_focus_encode(
            gained ? GHOSTTY_FOCUS_GAINED : GHOSTTY_FOCUS_LOST, buf,
            sizeof(buf), &written)
        == GHOSTTY_SUCCESS
        && written > 0) {
        handleWritePty(QByteArray(reinterpret_cast<const char *>(buf),
            int(written)));
    }
}

void TerminalSession::sendMouse(GhosttyMouseAction action,
                                GhosttyMouseButton button, GhosttyMods mods,
                                const QPointF &surfacePos,
                                const QSizeF &surfaceSize, const QSizeF &cellSize)
{
    const QByteArray encoded =
        encodeMouse(action, button, mods, surfacePos, surfaceSize, cellSize);
    if (!encoded.isEmpty())
        handleWritePty(encoded);
}

QByteArray TerminalSession::encodeMouse(GhosttyMouseAction action,
                                        GhosttyMouseButton button,
                                        GhosttyMods mods,
                                        const QPointF &surfacePos,
                                        const QSizeF &surfaceSize,
                                        const QSizeF &cellSize)
{
    if (!m_terminal || !m_mouseEncoder || !m_mouseEvent)
        return {};
    if (cellSize.width() <= 0 || cellSize.height() <= 0)
        return {}; // 几何未就绪（字形度量未设置），编码不了格子坐标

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
    // 事件都从本类过手，状态不会漂。计数而非布尔翻转：中/右/侧键与左键
    // 并按时，先释放的键不得把「任一按下」提前清掉
    if (action == GHOSTTY_MOUSE_ACTION_PRESS)
        ++m_mousePressedCount;
    else if (action == GHOSTTY_MOUSE_ACTION_RELEASE)
        m_mousePressedCount = (std::max)(0, m_mousePressedCount - 1);
    const bool anyPressed = m_mousePressedCount > 0;
    ghostty_mouse_encoder_set(m_mouseEncoder,
        GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED, &anyPressed);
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

    // 128B 覆盖一切鼠标序列（头文件同款建议）；无输出事件返回空字节串，
    // 调用方（sendMouse 静默 / sendMouseWheel 落本地滚回）各自处置
    uint8_t buf[128];
    size_t written = 0;
    if (ghostty_mouse_encoder_encode(m_mouseEncoder, m_mouseEvent, buf,
                sizeof(buf), &written) == GHOSTTY_SUCCESS
            && written > 0) {
        return QByteArray(reinterpret_cast<const char *>(buf), int(written));
    }
    return {};
}

bool TerminalSession::sendMouseWheel(bool up, GhosttyMods mods,
                                     const QPointF &surfacePos,
                                     const QSizeF &surfaceSize,
                                     const QSizeF &cellSize)
{
    return sendMouseWheel(up ? MouseWheelFlow::Up : MouseWheelFlow::Down, mods,
        surfacePos, surfaceSize, cellSize);
}

bool TerminalSession::sendMouseWheel(MouseWheelFlow flow, GhosttyMods mods,
                                     const QPointF &surfacePos,
                                     const QSizeF &surfaceSize,
                                     const QSizeF &cellSize)
{
    // wheel 约定映射（xterm 语义，编码器同款）：button 4/5 = 垂直上/下，
    // button 6/7 = 水平左/右。press+release 成对（SGR 协议要求成对报告）；
    // release 编码要无条件跑——encodeMouse 在 PRESS 后把按下计数 +1，提前
    // 返回会把状态残留成「按着」，后续 motion 事件全部带错位标记
    GhosttyMouseButton wheelButton = GHOSTTY_MOUSE_BUTTON_FOUR;
    switch (flow) {
    case MouseWheelFlow::Up:
        wheelButton = GHOSTTY_MOUSE_BUTTON_FOUR;
        break;
    case MouseWheelFlow::Down:
        wheelButton = GHOSTTY_MOUSE_BUTTON_FIVE;
        break;
    case MouseWheelFlow::Left:
        wheelButton = GHOSTTY_MOUSE_BUTTON_SIX;
        break;
    case MouseWheelFlow::Right:
        wheelButton = GHOSTTY_MOUSE_BUTTON_SEVEN;
        break;
    }
    const QByteArray press = encodeMouse(GHOSTTY_MOUSE_ACTION_PRESS, wheelButton,
        mods, surfacePos, surfaceSize, cellSize);
    const QByteArray release = encodeMouse(GHOSTTY_MOUSE_ACTION_RELEASE,
        wheelButton, mods, surfacePos, surfaceSize, cellSize);
    if (press.isEmpty())
        return false; // tracking NONE：终端没要鼠标，调用方落本地滚回
    handleWritePty(press);
    if (!release.isEmpty())
        handleWritePty(release);
    return true;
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

// ---- 选区 / 剪贴板（PR4b）----

GhosttyGridRef TerminalSession::makeGridRef(int col, int row) const
{
    // viewport 坐标系（跟手势/鼠标事件同一坐标语义）；越界钳到网格内，
    // 防 resize 竞态下的越界 ref
    const int c = qBound(0, col, qMax(0, m_cols - 1));
    const int r = qBound(0, row, qMax(0, m_rows - 1));
    GhosttyGridRef ref = {};
    GhosttyPoint point = {};
    point.tag = GHOSTTY_POINT_TAG_VIEWPORT;
    point.value.coordinate.x = uint16_t(c);
    point.value.coordinate.y = uint32_t(r);
    if (m_terminal)
        ghostty_terminal_grid_ref(m_terminal, point, &ref);
    return ref;
}

void TerminalSession::ensureSelectionGesture()
{
    if (m_selectionGesture)
        return;
    if (ghostty_selection_gesture_new(nullptr, &m_selectionGesture)
            != GHOSTTY_SUCCESS) {
        m_selectionGesture = nullptr;
        return;
    }
    // 事件对象类型建对象时定型：press/drag/release 各一，反复 set 选项复用
    ghostty_selection_gesture_event_new(nullptr, &m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_PRESS);
    ghostty_selection_gesture_event_new(nullptr, &m_gestureDragEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_DRAG);
    ghostty_selection_gesture_event_new(nullptr, &m_gestureReleaseEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_RELEASE);
    // 词边界不变量在事件创建处一次设死：set() 把码点拷进事件自有存储
    // （selection.h 契约），事件对象复用期间常驻。不随 press/drag 每帧
    // 重复 set（DRAG 在 mouse-move 频率上）；将来补 AUTOSCROLL_TICK /
    // DEEP_PRESS 事件时同样在创建处设，别漏（见 terminal-architecture §选区）
    const GhosttyCodepoints boundaries = wordBoundaryCodepoints();
    ghostty_selection_gesture_event_set(m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_WORD_BOUNDARY_CODEPOINTS,
        &boundaries);
    ghostty_selection_gesture_event_set(m_gestureDragEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_WORD_BOUNDARY_CODEPOINTS,
        &boundaries);
}

void TerminalSession::installSelection(const GhosttySelection &selection)
{
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_SELECTION, &selection);
    // 选区不弄脏格子（多半 dirty=FALSE），快照里的 ROW_DATA_SELECTION 必须
    // 立即可读——渲染层与测试都直接建帧，不等 frameReady
    updateRenderState();
}

void TerminalSession::selectionPress(int col, int row, qint64 timeMs,
                                     const QPointF &posPx)
{
    if (!m_terminal)
        return;
    ensureSelectionGesture();
    if (!m_selectionGesture || !m_gesturePressEvent)
        return;
    const GhosttyGridRef ref = makeGridRef(col, row);
    ghostty_selection_gesture_event_set(m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REF, &ref);
    // 连击识别：同一位置的按下在间隔阈值内计数 +1，手势按
    // 单击=cell/双击=word/三击=line 的默认行为表选语义（头文件默认表）。
    // 重复点击距离取一格宽（按错一两格不算连击的宽容量）
    const uint64_t timeNs = uint64_t(timeMs) * 1000000ull;
    const uint64_t repeatIntervalNs = 400'000'000ull; // 400ms 双击窗口
    const double repeatDistancePx =
        double(qMax(m_cellWidthPx, 1));
    ghostty_selection_gesture_event_set(m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_TIME_NS, &timeNs);
    ghostty_selection_gesture_event_set(m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REPEAT_INTERVAL_NS,
        &repeatIntervalNs);
    ghostty_selection_gesture_event_set(m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REPEAT_DISTANCE,
        &repeatDistancePx);
    const GhosttySurfacePosition position = { double(posPx.x()), double(posPx.y()) };
    ghostty_selection_gesture_event_set(m_gesturePressEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_POSITION, &position);

    GhosttySelection selection = {};
    if (ghostty_selection_gesture_event(m_selectionGesture, m_terminal,
                m_gesturePressEvent, &selection) == GHOSTTY_SUCCESS) {
        installSelection(selection);
    }
}

void TerminalSession::selectionDrag(int col, int row, qint64 timeMs,
                                    const QPointF &posPx, qreal surfaceWidthPx,
                                    qreal surfaceHeightPx)
{
    Q_UNUSED(surfaceWidthPx);
    if (!m_terminal)
        return;
    ensureSelectionGesture();
    if (!m_selectionGesture || !m_gestureDragEvent)
        return;
    // DRAG 必需 REF + GEOMETRY（selection.h 契约）；position 可选，供
    // 手势内部做拖拽方向/autoscroll 判定
    const GhosttyGridRef ref = makeGridRef(col, row);
    ghostty_selection_gesture_event_set(m_gestureDragEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REF, &ref);
    GhosttySelectionGestureGeometry geometry = {};
    geometry.columns = uint32_t(qMax(1, m_cols));
    geometry.cell_width = uint32_t(qMax(1, m_cellWidthPx));
    geometry.padding_left = 0; // 视口原点即格子原点
    geometry.screen_height = uint32_t(qMax(0.0, surfaceHeightPx));
    ghostty_selection_gesture_event_set(m_gestureDragEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_GEOMETRY, &geometry);
    const GhosttySurfacePosition position = { double(posPx.x()), double(posPx.y()) };
    ghostty_selection_gesture_event_set(m_gestureDragEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_POSITION, &position);
    const uint64_t timeNs = uint64_t(timeMs) * 1000000ull;
    ghostty_selection_gesture_event_set(m_gestureDragEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_TIME_NS, &timeNs);

    GhosttySelection selection = {};
    if (ghostty_selection_gesture_event(m_selectionGesture, m_terminal,
                m_gestureDragEvent, &selection) == GHOSTTY_SUCCESS) {
        installSelection(selection);
    }
}

void TerminalSession::selectionRelease(int col, int row)
{
    if (!m_terminal)
        return;
    ensureSelectionGesture();
    if (!m_selectionGesture || !m_gestureReleaseEvent)
        return;
    // RELEASE 的 REF 可选（selection.h：未设则记「指针不在有效格」）；
    // release 不产生选区（返回 NO_VALUE），只结束拖拽/连击序列
    const GhosttyGridRef ref = makeGridRef(col, row);
    ghostty_selection_gesture_event_set(m_gestureReleaseEvent,
        GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REF, &ref);
    ghostty_selection_gesture_event(m_selectionGesture, m_terminal,
                                    m_gestureReleaseEvent, nullptr);
    // 选中即拷贝（#1）：选区在 drag 期间已形成，release 后 hasSelection
    // 反映拖拽结果——拖拽结束即拷，不必再按 Cmd+C
    copySelectionIfAny();
}

bool TerminalSession::hasSelection() const
{
    if (!m_terminal)
        return false;
    GhosttySelection selection = {};
    return ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_SELECTION,
                                &selection)
        == GHOSTTY_SUCCESS;
}

QString TerminalSession::selectionText() const
{
    if (!m_terminal)
        return {};
    GhosttySelection selection = {};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_SELECTION,
                             &selection)
            != GHOSTTY_SUCCESS)
        return {};
    // formatter 按库文档取「与 Ghostty 复制到剪贴板相同的文本」：plain
    // 输出 + unwrap（软换行行拼接）+ trim（行尾空白去除）
    GhosttyFormatter formatter = nullptr;
    if (ghostty_formatter_terminal_new(nullptr, &formatter, m_terminal)
            != GHOSTTY_SUCCESS)
        return {};
    const bool unwrap = true;
    const bool trim = true;
    ghostty_formatter_set(formatter, GHOSTTY_FORMATTER_OPT_UNWRAP, &unwrap);
    ghostty_formatter_set(formatter, GHOSTTY_FORMATTER_OPT_TRIM, &trim);
    ghostty_formatter_set(formatter, GHOSTTY_FORMATTER_OPT_SELECTION, &selection);

    QString text;
    uint8_t *buffer = nullptr;
    size_t len = 0;
    if (ghostty_formatter_format_alloc(formatter, nullptr, &buffer, &len)
            == GHOSTTY_SUCCESS
        && buffer) {
        text = QString::fromUtf8(reinterpret_cast<const char *>(buffer),
                                 qsizetype(len));
        ghostty_free(nullptr, buffer, len);
    }
    ghostty_formatter_free(formatter);
    return text;
}

void TerminalSession::clearSelection()
{
    if (!m_terminal)
        return;
    // NULL = 清除活动选区（OPT_SELECTION 契约）
    ghostty_terminal_set(m_terminal, GHOSTTY_TERMINAL_OPT_SELECTION, nullptr);
    updateRenderState();
}

// 选中即拷贝（#1）的共用收尾：有非空选区才写剪贴板（文本按 formatter 的
// unwrap+trim 形态，与 Cmd+C 复制的内容一致）。无 GUI 应用（headless 测试
// 进程）没有剪贴板可写，跳过——不给纯 QCoreApplication 测试埋雷
void TerminalSession::copySelectionIfAny()
{
    if (!qobject_cast<QGuiApplication *>(QCoreApplication::instance()))
        return;
    if (!hasSelection())
        return;
    const QString text = selectionText();
    if (!text.isEmpty())
        QGuiApplication::clipboard()->setText(text);
}

// 词边界码点表（唯一事实源在 kWordBoundaryCodepoints 的注释块）。三个取词
// 入口（selectWordAt / 手势 PRESS / 手势 DRAG）必须同源，别绕过本 helper
// 直取表——将来表变成运行时派生时只有 helper 一处要改
GhosttyCodepoints TerminalSession::wordBoundaryCodepoints()
{
    GhosttyCodepoints codepoints = {};
    codepoints.ptr = kWordBoundaryCodepoints;
    codepoints.len = std::size(kWordBoundaryCodepoints);
    return codepoints;
}

void TerminalSession::selectWordAt(int col, int row)
{
    if (!m_terminal)
        return;
    GhosttyTerminalSelectWordOptions options =
        GHOSTTY_INIT_SIZED(GhosttyTerminalSelectWordOptions);
    options.ref = makeGridRef(col, row);
    // 词边界用本仓集合（见 kWordBoundaryCodepoints 注释），不落上游
    // 纯 ASCII 默认（中文输出里 CJK 标点不分词，词选跨半行）
    const GhosttyCodepoints boundaries = wordBoundaryCodepoints();
    options.boundary_codepoints = boundaries.ptr;
    options.boundary_codepoints_len = boundaries.len;
    GhosttySelection selection = {};
    if (ghostty_terminal_select_word(m_terminal, &options, &selection)
            == GHOSTTY_SUCCESS) {
        installSelection(selection);
        copySelectionIfAny(); // 选中即拷贝（#1）：双击选词落定即拷
    }
}

void TerminalSession::selectLineAt(int col, int row)
{
    if (!m_terminal)
        return;
    GhosttyTerminalSelectLineOptions options =
        GHOSTTY_INIT_SIZED(GhosttyTerminalSelectLineOptions);
    options.ref = makeGridRef(col, row);
    GhosttySelection selection = {};
    if (ghostty_terminal_select_line(m_terminal, &options, &selection)
            == GHOSTTY_SUCCESS) {
        installSelection(selection);
        copySelectionIfAny(); // 选中即拷贝（#1）：三击选行落定即拷
    }
}

void TerminalSession::selectAll()
{
    if (!m_terminal)
        return;
    GhosttySelection selection = {};
    if (ghostty_terminal_select_all(m_terminal, &selection) == GHOSTTY_SUCCESS)
        installSelection(selection);
}

bool TerminalSession::pasteText(const QString &text)
{
    if (!m_terminal || text.isEmpty())
        return false;
    const QByteArray utf8 = text.toUtf8();
    if (utf8.isEmpty())
        return false;

    // MIME 回调的借用上下文：仅 ghostty_terminal_paste 调用栈内存活
    PasteContextView context{ &utf8, 0 };

    // mime 串约定：GhosttyString 按精确字节匹配、不含 NUL（离屏探针实证：
    // len=9 截断串 / len=11 带 NUL 都不匹配 → pasted=false；len=10 精确
    // "text/plain" 才命中）。与 title 等「读出的」GhosttyString 同一套约定，
    // 长度用 qstrlen 现算防手数错
    static const char kTextPlainMime[] = "text/plain";
    GhosttyString mime = {
        reinterpret_cast<const uint8_t *>(kTextPlainMime),
        qstrlen(kTextPlainMime),
    };
    const GhosttyString mimes[1] = { mime };
    GhosttyPaste paste = GHOSTTY_INIT_SIZED(GhosttyPaste);
    paste.location = GHOSTTY_CLIPBOARD_LOCATION_STANDARD;
    paste.source = GHOSTTY_PASTE_SOURCE_CLIPBOARD;
    paste.mimes = mimes;
    paste.mimes_len = 1;
    paste.reader.read = &TerminalSession::trampolineMimeRead;
    paste.reader.userdata = &context;
    // v1 无确认 UI：危险文本（可注入命令）直接放行。保护不靠这条——
    // bracketed paste 模式与转义清洗由 vt 层按当前模式处理（paste.h 契约），
    // 与主流终端默认行为一致；确认对话框留 sheet 集成期再议
    paste.allow_unsafe = true;

    bool pasted = false;
    const GhosttyResult result =
        ghostty_terminal_paste(m_terminal, &paste, &pasted);
    if (result != GHOSTTY_SUCCESS) {
        qWarning() << "TerminalSession::pasteText 失败 result=" << int(result)
                   << "（REJECTED=" << int(GHOSTTY_REJECTED)
                   << " INVALID_VALUE=" << int(GHOSTTY_INVALID_VALUE) << "）";
        return false;
    }
    return pasted;
}

bool TerminalSession::trampolineMimeRead(void *userdata, GhosttyString mime,
                                         GhosttyWriter writer)
{
    Q_UNUSED(mime); // 只登记了 text/plain 一种表示，按字节直通
    auto *context = static_cast<TerminalSession::PasteContextView *>(userdata);
    if (!context || !context->data)
        return false;
    const qsizetype remaining = context->data->size() - qsizetype(context->pos);
    if (remaining > 0) {
        const uint8_t *bytes = reinterpret_cast<const uint8_t *>(
            context->data->constData() + context->pos);
        if (!writer.write(writer.userdata, bytes, size_t(remaining)))
            return false;
        context->pos += size_t(remaining);
    }
    return true;
}

void TerminalSession::terminate(int graceMs)
{
    m_pty->terminate(graceMs);
}

qint64 TerminalSession::pid() const
{
    return m_pty ? m_pty->pid() : -1;
}

QString TerminalSession::title() const
{
    // 有效标题（#5 合成）：与 titleChanged 上报同源（sheet 初始化兜底读的
    // 就是这个值，不再单独读 vt DATA_TITLE——那是合成的一个输入而非结果）
    return m_effectiveTitle;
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

bool TerminalSession::trampolineSize(GhosttyTerminal terminal,
                                     void *userdata,
                                     GhosttySizeReportSize *outSize)
{
    Q_UNUSED(terminal);
    return static_cast<TerminalSession *>(userdata)->handleSize(outSize);
}

void TerminalSession::trampolineResizeWindow(
    GhosttyTerminal terminal, void *userdata,
    const GhosttyTerminalResizeWindow *request)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleResizeWindow(request);
}

bool TerminalSession::trampolineDeviceAttributes(GhosttyTerminal terminal,
                                                 void *userdata,
                                                 GhosttyDeviceAttributes *outAttrs)
{
    Q_UNUSED(terminal);
    return static_cast<TerminalSession *>(userdata)->handleDeviceAttributes(outAttrs);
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

bool TerminalSession::handleSize(GhosttySizeReportSize *outSize)
{
    // 网格读内核当前值（DECCOLM 类内核内 resize 必须如实反映，不用本类
    // 缓存）；像素尺寸取字形度量（未设置时库已置零，应答 0 像素）。
    // 查不到网格即压制应答（回调契约：false = suppress）
    uint16_t cols = 0;
    uint16_t rows = 0;
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_COLS, &cols)
                != GHOSTTY_SUCCESS
        || ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_ROWS, &rows)
                != GHOSTTY_SUCCESS)
        return false;
    outSize->rows = rows;
    outSize->columns = cols;
    outSize->cell_width = m_cellWidthPx > 0 ? uint32_t(m_cellWidthPx) : 0u;
    outSize->cell_height = m_cellHeightPx > 0 ? uint32_t(m_cellHeightPx) : 0u;
    return true;
}

void TerminalSession::handleResizeWindow(
    const GhosttyTerminalResizeWindow *request)
{
    // 只认 GRID 标（头文件契约：新 tag 未来再扩，不认识的忽略）；0 = 维持
    // 现值（合法契约，非空请求），在途判定靠 m_hasPendingProgramResize 而非
    // 维度值。只暂存不内联 resize（回调在 vt_write 调用栈内，内联
    // ghostty_terminal_resize 不可取——nsh-pi 同款暂存-后应用）
    if (request->tag != GHOSTTY_TERMINAL_RESIZE_WINDOW_GRID)
        return;
    m_hasPendingProgramResize = true;
    m_pendingProgramCols = int(request->value.grid.columns);
    m_pendingProgramRows = int(request->value.grid.rows);
}

bool TerminalSession::handleDeviceAttributes(GhosttyDeviceAttributes *outAttrs)
{
    // DA 身份显式认领 VT520（nsh-pi 同款）：conformance 65 + ANSI 颜色特性，
    // device_type 64。内核的应答行为（如 DECXCPR 带 page、DECRQCRA 语义）
    // 本就是 VT 等级 4+ 的语义，身份对齐后下游按等级分支的程序
    // （esctest2 的 getVTLevel、ncurses 的能力协商）与内核行为一致，
    // 不认领则默认 62（level 2）与内核行为脱节
    outAttrs->primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT520;
    outAttrs->primary.features[0] = GHOSTTY_DA_FEATURE_ANSI_COLOR;
    outAttrs->primary.num_features = 1;
    outAttrs->secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT520;
    return true;
}

void TerminalSession::handleTitleChanged()
{
    // 回调内 get DATA_TITLE 读新值（借用串，只在本次调用有效——立即转
    // QString）。存为 OSC 源后走合成出口（#5）——OSC 只是一个输入，前台
    // 命令在跑时它不直接外显
    GhosttyString s = {};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_TITLE, &s)
            != GHOSTTY_SUCCESS)
        return;
    m_oscTitle = QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len));
    publishTitleIfChanged();
}

// 标题合成（#5，重做）：显式 OSC 0/2 > 前台命令行 > cwd 缺省。OSC 最优先的
// 依据是显式性——程序/用户明写的标题就是意图（htop/vim 的动态标题），前台
// 命令只是「现在跑着什么」的推断，不该盖掉明写的；cwd 是两者皆缺时的
// 「我这在哪」兜底。前后台跳变时 OSC 源被清（foregroundChanged 的双向
// 归因启发式：只认当前主体在场期间发的 OSC），合成自然回落 cwd 缺省。
// 仲裁是 body 内部策略
// （sheet-handle-protocol.md §4：handle.title 仍 last-writer-wins，本类是
// 唯一写者）。三源变化都经这里出口且结果变化才发——信号序列与 handle.title
// 可见状态严格一致
void TerminalSession::publishTitleIfChanged()
{
    QString effective = m_cwdTitle;
    if (!m_foregroundCommand.isEmpty())
        effective = m_foregroundCommand;
    if (!m_oscTitle.isEmpty())
        effective = m_oscTitle;
    if (effective == m_effectiveTitle)
        return;
    m_effectiveTitle = effective;
    emit titleChanged(effective);
}

void TerminalSession::handlePwdChanged()
{
    GhosttyString s = {};
    if (ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_PWD, &s)
            != GHOSTTY_SUCCESS)
        return;
    const QString pwd = QString::fromUtf8(reinterpret_cast<const char *>(s.ptr),
        qsizetype(s.len));
    // OSC 7 即 cwd 事实：更新缺省标题源（第三优先级）后照常上报路径原样
    m_cwdTitle = cwdTitleFromPath(pwd);
    publishTitleIfChanged();
    emit pwdChanged(pwd);
}

// ---- 应用层能力接线（§4.7 parity，PR6）：bell / OSC52 / 通知 / 进度 ----
// 回调红线同上：vt_write 调用栈内同步触发，禁止再 vt_write 同一 terminal；
// clipboard 回调另有同步契约——reply 必须在回调返回前给出

void TerminalSession::trampolineBell(GhosttyTerminal terminal, void *userdata)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleBell();
}

void TerminalSession::trampolineClipboardWrite(GhosttyTerminal terminal,
                                               void *userdata,
                                               const GhosttyClipboardWrite *write)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleClipboardWrite(write);
}

void TerminalSession::trampolineClipboardRead(GhosttyTerminal terminal,
                                              void *userdata,
                                              const GhosttyClipboardRead *read)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleClipboardRead(read);
}

void TerminalSession::trampolineDesktopNotification(
    GhosttyTerminal terminal, void *userdata,
    const GhosttyTerminalDesktopNotification *notification)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleDesktopNotification(notification);
}

void TerminalSession::trampolineProgressReport(GhosttyTerminal terminal,
                                               void *userdata,
                                               const GhosttyTerminalProgressReport *report)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleProgressReport(report);
}

void TerminalSession::trampolineReset(GhosttyTerminal terminal, void *userdata)
{
    Q_UNUSED(terminal);
    static_cast<TerminalSession *>(userdata)->handleReset();
}

void TerminalSession::handleBell()
{
    // 听觉半边（系统提示音）在 TerminalItem::attentionBeep——纯仿真层不碰
    // QApplication；视觉半边（页签脉冲）由 sheet 侧写 handle.bellAt
    emit bellReceived();
}

namespace {

// QClipboard 的 GUI 前提：headless 测试进程（纯 QCoreApplication）没有平台
// 剪贴板——统一在入口挡掉，回调契约照常答（写 UNSUPPORTED / 读 DENIED）
QClipboard *guiClipboard()
{
    if (!qobject_cast<QGuiApplication *>(QCoreApplication::instance()))
        return nullptr;
    return QGuiApplication::clipboard();
}

} // namespace

void TerminalSession::handleClipboardWrite(const GhosttyClipboardWrite *write)
{
    // OSC 52 / iTerm2 OSC 1337 Copy / kitty 5522 写（terminal.h：协议目的地
    // 归一化后到达）。策略对齐 Ghostty clipboard-write=allow 默认：直接执行
    // 不询问；reply 必须在回调内给出（不 reply 即视同拒绝）
    auto finish = [write](GhosttyClipboardWriteResult result) {
        GhosttyClipboardWriteReply reply =
            GHOSTTY_INIT_SIZED(GhosttyClipboardWriteReply);
        reply.result = result;
        write->reply(write, &reply);
    };

    QClipboard *clipboard = guiClipboard();
    if (!clipboard) {
        finish(GHOSTTY_CLIPBOARD_WRITE_RESULT_UNSUPPORTED);
        return;
    }

    // 目的地按 X11 语义映射：STANDARD = 系统剪贴板；SELECTION/PRIMARY 都是
    // X11 primary selection（QClipboard::Selection 一站）——枚举在协议侧是
    // 两个归一化桶，X11 语义下指同一 PRIMARY 选区；无选区概念的平台
    // （macOS/Windows：supportsSelection=false）落 UNSUPPORTED
    QClipboard::Mode mode = QClipboard::Clipboard;
    if (write->location != GHOSTTY_CLIPBOARD_LOCATION_STANDARD) {
        if (!clipboard->supportsSelection()) {
            finish(GHOSTTY_CLIPBOARD_WRITE_RESULT_UNSUPPORTED);
            return;
        }
        mode = QClipboard::Selection;
    }

    // contents_len == 0 = 清空目的地（契约：与「零长度表示」是两回事）
    if (write->contents_len == 0) {
        clipboard->setText(QString(), mode);
        finish(GHOSTTY_CLIPBOARD_WRITE_RESULT_SUCCESS);
        return;
    }

    // 只接文本表示：首个 text/* 落剪贴板（OSC 52 约定 UTF-8）；纯二进制
    // 表示（图片等）不在 v1 支持面，落 UNSUPPORTED
    for (size_t i = 0; i < write->contents_len; ++i) {
        const GhosttyClipboardContent &content = write->contents[i];
        const QByteArray mime(reinterpret_cast<const char *>(content.mime.ptr),
            qsizetype(content.mime.len));
        if (!mime.startsWith("text/"))
            continue;
        const QString text = QString::fromUtf8(
            reinterpret_cast<const char *>(content.data.ptr),
            qsizetype(content.data.len));
        clipboard->setText(text, mode);
        finish(GHOSTTY_CLIPBOARD_WRITE_RESULT_SUCCESS);
        return;
    }
    finish(GHOSTTY_CLIPBOARD_WRITE_RESULT_UNSUPPORTED);
}

void TerminalSession::handleClipboardRead(const GhosttyClipboardRead *read)
{
    // fail-closed（§4.7 parity 记录缺口：Ghostty 默认 ask，询问 UI 未做前
    // 未授权读一律 DENIED——OSC 52 答空剪贴板 / OSC 5522 答 EPERM）。唯一
    // 例外 granted=true：kitty 粘贴流（用户刚粘贴完，terminal.h：后续读带
    // granted）与会话口令授权——拒绝会打破用户明示动作的粘贴，照契约照单
    // 供读，不构成未授权泄漏
    auto finish = [read](GhosttyClipboardReadResult result) {
        GhosttyClipboardReadReply reply =
            GHOSTTY_INIT_SIZED(GhosttyClipboardReadReply);
        reply.result = result;
        read->reply(read, &reply);
    };

    if (!read->granted) {
        finish(GHOSTTY_CLIPBOARD_READ_RESULT_DENIED);
        return;
    }

    QClipboard *clipboard = guiClipboard();
    if (!clipboard) {
        finish(GHOSTTY_CLIPBOARD_READ_RESULT_DENIED);
        return;
    }

    // 只持一种表示：text/plain（文本 MIME 逐个请求都答它——契约：按请求的
    // MIME 逐项给「剪贴板上有的」表示）。数组与串存活到 reply 返回，作用域
    // 即契约
    const QByteArray utf8 = clipboard->text().toUtf8();
    static const char kTextPlainMime[] = "text/plain";
    const GhosttyString mime = {
        reinterpret_cast<const uint8_t *>(kTextPlainMime),
        qstrlen(kTextPlainMime),
    };

    QVector<GhosttyClipboardContent> contents;
    for (size_t i = 0; i < read->mimes_len; ++i) {
        const QByteArray requested(reinterpret_cast<const char *>(read->mimes[i].ptr),
            qsizetype(read->mimes[i].len));
        if (!requested.startsWith("text/"))
            continue;
        contents.append(GhosttyClipboardContent{
            .mime = mime,
            .data = {
                reinterpret_cast<const uint8_t *>(utf8.constData()),
                size_t(utf8.size()),
            },
        });
    }

    GhosttyClipboardReadReply reply =
        GHOSTTY_INIT_SIZED(GhosttyClipboardReadReply);
    reply.result = GHOSTTY_CLIPBOARD_READ_RESULT_SUCCESS;
    if (!contents.isEmpty()) {
        reply.contents = contents.constData();
        reply.contents_len = size_t(contents.size());
    }
    // targets 列举（kitty 粘贴协商用）：我们只有文本一种 MIME，有文本才列
    GhosttyString available[1] = { mime };
    if (read->list && !utf8.isEmpty()) {
        reply.available = available;
        reply.available_len = 1;
    }
    read->reply(read, &reply);
}

void TerminalSession::handleDesktopNotification(
    const GhosttyTerminalDesktopNotification *notification)
{
    // OSC 9 / OSC 777 → 品牌 tray 气泡（TerminalSheet → ShellStore →
    // Main.qml 托盘；跨平台最小实现）。借用串即拷即转，卫生在
    // sanitizeNotificationText 集中做
    emit notificationReceived(sanitizeNotificationText(notification->title, 120),
        sanitizeNotificationText(notification->body, 400));
}

void TerminalSession::handleProgressReport(
    const GhosttyTerminalProgressReport *report)
{
    // OSC 9;4（ConEmu 语义）→ 进度态。枚举语义直通（0 移除 / 1 确定 /
    // 2 错误 / 3 不确定 / 4 暂停），percent 库已钳 -1…100；同值重发不刷
    // 信号（TUI 循环重发同序列是常态）
    if (int(report->state) == m_progressState
            && int(report->progress) == m_progressPercent)
        return;
    m_progressState = int(report->state);
    m_progressPercent = int(report->progress);
    emit progressChanged();
}

void TerminalSession::handleReset()
{
    // RIS（ESC c）落在 vt 全量重置之后（terminal.h 契约：TITLE/PWD_CHANGED
    // 不为清空补发、PROGRESS_REPORT 的 REMOVE 先于本回调）。标题 OSC 源随
    // 重置作废——TUI 崩溃后 reset，页签不该残留它设的标题，回落合成链
    // （前台命令 > cwd）；cwd 是进程事实，重置不改变它，源保留
    m_oscTitle.clear();
    publishTitleIfChanged();
    // 进度态不在此处动：库在 RESET 前已发 REMOVE 的 PROGRESS_REPORT 回调，
    // handleProgressReport 按「同值去重」落定并按需发信号（残留的忙碌指示
    // 由那条路径解除）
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
        m_fedSinceRender = true;
        ++chunks;
        // CSI 8 t 可能在本块中途触发 RESIZE_WINDOW 暂存：块落定即应用，
        // 后续字节按新网格解释（流序语义，esctest 的 XtermWinops/DECCOLM
        // 组对「resize 同步生效」有假设；拖到整轮落定会把竞态窗口拉到
        // 整批字节的到达时序上，偶发吞掉紧随其后的 TAB/边距计算）。
        // resize() 自身刷快照；块间 reflow 的代价与用户拖拽同量级
        if (m_hasPendingProgramResize)
            applyPendingProgramResize();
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
    // 兜底：在途请求（理论上不可能——设置它的那块已在循环内应用过）
    if (m_hasPendingProgramResize) {
        applyPendingProgramResize();
        return;
    }
    // drain 落定才做一次 render_state_update，不是每块一次（§5.2 帧节拍）
    updateRenderState();
}

void TerminalSession::applyPendingProgramResize()
{
    // 0 维 = 维持现值（按内核当前网格补齐）；resize() 自身会刷快照。
    // 只在 GUI 线程 consumeFeed 调（暂存与应用同线程，无竞态）
    if (!m_terminal || !m_hasPendingProgramResize)
        return;
    m_hasPendingProgramResize = false;
    uint16_t cols = 0;
    uint16_t rows = 0;
    ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_COLS, &cols);
    ghostty_terminal_get(m_terminal, GHOSTTY_TERMINAL_DATA_ROWS, &rows);
    resize(m_pendingProgramCols > 0 ? m_pendingProgramCols : int(cols),
        m_pendingProgramRows > 0 ? m_pendingProgramRows : int(rows));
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
    // 发帧判据 = dirty != FALSE ∨ 喂过字节。库的 dirty 是给增量渲染器用的
    //「哪些行变了」，对只动光标态/默认色的序列恒报 FALSE（探针：单独的
    // DECSCUSR、CSI ?25l/h、OSC 12、OSC 10 之后 update 的 dirty 都是 0，
    // 快照里的 blinking/visible/前景色却已翻）——只认它，这类变化要等下
    // 一段可见输出才顺带进帧。喂过字节即「快照可能变了」，宁可多建
    // 一帧（隐藏时 refresh 本就早退，不付代价）
    const bool changed =
        m_fedSinceRender || dirty != GHOSTTY_RENDER_STATE_DIRTY_FALSE;
    m_fedSinceRender = false;
    if (changed)
        emit frameReady();
}
