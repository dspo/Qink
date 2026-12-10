// session_test：TerminalSession（vt 仿真编排）headless 回归
// （docs/terminal-architecture.md §11 PR3、§12）。纯控制台 QCoreApplication，
// 绝不打开 GUI。事件循环 + QTimer 看门狗驱动，逐条 PASS/FAIL，任一失败退出
// 码非 0。测试矩阵（Unix 路径，macOS/Linux 可跑；夹具确定性，不依赖真实
// shell 的输出 timing——内容断言全部落在 vt 状态或逐字节回显上）：
//   1. 字节流→格子：printf 'hello\r\nworld' → render-state 行迭代器断言行内容
//   2. OSC 标题/目录：OSC 2 + OSC 7 → titleChanged/pwdChanged + title()/pwd()
//   3. resize：resize(120,40) → render-state COLS/ROWS 断言 + frameReady
//   4. WRITE_PTY 应答：DA1 查询 → vt 应答经 Pty.write 回写，tty 回显可见
//   5. 背压洪泛：yes|head 20 万行——字节收全、心跳不饿死、frameReady 到达
//   6. 键鼠编码：退格（0x7f）与 SGR 鼠标按下序列经 cat -v 逐字节回显断言
//   7. 程序化 resize：CSI 8;30;100t → RESIZE_WINDOW 暂存 → drain 落定应用，
//      网格断言 100x30（esctest2 的 ResizeChars 组是恒等比较，测不出未生效）
//   8. 程序化 resize 单轴：CSI 8;0;100t → 只有列变（rows 维持 24），
//      0=维持现值是库契约，哨兵不得用「宽或高≤0」语义判定在途
//   9. 只动光标态/默认色的输出也发帧：DECSCUSR / DECTCEM / OSC 12 / OSC 10
//      在库里不置 dirty（update 后 dirty=FALSE，快照却已翻）——每步必须
//      等到 frameReady 且快照字段到位（只认 dirty 的节拍会把它们吞掉）
#include "TerminalSession.h"

#include "Pty.h"

#include <QCoreApplication>
#include <QElapsedTimer>
#include <QTimer>
#include <QVariantMap>
#include <QProcessEnvironment>
#include <QDir>
#include <QFileInfo>

#include <cstdio>
#include <functional>
#include <iterator>
#include <unistd.h>

namespace {

constexpr int kGlobalWatchdogMs = 240 * 1000;

// 相位 9 的步进表：每步一段「只动光标态/默认色」的序列与它在快照里的
// 落点（步 0 是基线文字）。夹具每收到一个确认字节才发下一步（dd 读
// 1 字节），步与步之间确定性分隔
struct InvisibleStep {
    const char *seq;
    const char *name;
};

constexpr InvisibleStep kInvisibleSteps[] = {
    {"A", "基线文字"},
    {"\033[5 q", "DECSCUSR 5（blinking 光标）"},
    {"\033[?25l", "DECTCEM 关（藏光标）"},
    {"\033[?25h", "DECTCEM 开（显光标）"},
    {"\033]12;#ff0000\007", "OSC 12（光标色）"},
    {"\033]10;#0000ff\007", "OSC 10（默认前景色）"},
};
constexpr int kInvisibleStepMs = 1500;

// DA1 应答的核心字节（TerminalSession 显式认领 VT520 身份后实证整串
// ESC[?65;22c 共 9 字节；conformance 65 + 特性 22，handleDeviceAttributes）。
// 回显断言取「原始回显（ECHOCTL 把 ESC 展成 ^[）与 cat -v 形态共有」的
// 核心子串，WRITE_PTY → Pty.write 链路正确的活证
const char *kDaReplyCore = "?65;22c";

// render-state 快照读成文本行：行迭代器 + 逐格 UTF-8 字素编码。
// 只在 render state 未 update 期间有效——本 helper 一次性读完即走
QStringList readRows(GhosttyRenderState state)
{
    QStringList rows;
    GhosttyRenderStateRowIterator it = nullptr;
    if (ghostty_render_state_row_iterator_new(nullptr, &it) != GHOSTTY_SUCCESS)
        return rows;
    GhosttyRenderStateRowCells cells = nullptr;
    ghostty_render_state_row_cells_new(nullptr, &cells);
    // ROW_ITERATOR 的 out 同样是指向句柄的指针（句柄本身是 opaque 指针）
    ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &it);
    while (ghostty_render_state_row_iterator_next(it)) {
        QString line;
        // CELLS 的 out 是指向句柄的指针（同 ROW_ITERATOR；句柄本身是 opaque
        // 指针，库往槽里写引用）
        if (ghostty_render_state_row_get(it,
                    GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells)
                == GHOSTTY_SUCCESS) {
            while (ghostty_render_state_row_cells_next(cells)) {
                uint8_t buf[64];
                GhosttyBuffer utf8 = { buf, sizeof(buf), 0 };
                if (ghostty_render_state_row_cells_get(cells,
                            GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                            &utf8) == GHOSTTY_SUCCESS
                        && utf8.len > 0) {
                    line += QString::fromUtf8(
                        reinterpret_cast<const char *>(buf), qsizetype(utf8.len));
                } else {
                    line += QLatin1Char(' ');
                }
            }
        }
        rows.append(line);
    }
    ghostty_render_state_row_cells_free(cells);
    ghostty_render_state_row_iterator_free(it);
    return rows;
}

} // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect，不声明信号槽），相位串行推进：
// finish →（0ms 定时器）→ runNext，事件循环全程保持运转
class Runner : public QObject {
public:
    explicit Runner(const QVariantMap &env, const QString &cwd)
        : m_env(env), m_cwd(cwd)
    {
        // 全局心跳：洪泛相位用它证明事件循环没被 vt_write 预算外的洪泛饿死
        m_heart = new QTimer(this);
        connect(m_heart, &QTimer::timeout, this, [this] { ++m_ticks; });
        m_heart->start(50);

        m_phases = {
            std::function<void()>([this] { phaseGrid(); }),
            [this] { phaseOsc(); },
            [this] { phaseResize(); },
            [this] { phaseWritePty(); },
            [this] { phaseFlood(); },
            [this] { phaseKeyMouse(); },
            [this] { phaseProgramResizeBoth(); },
            [this] { phaseProgramResizeSingleAxis(); },
            [this] { phaseInvisibleChanges(); },
        };

        std::fprintf(stdout, "session_test: TerminalSession headless 回归开始（Unix 路径，QCoreApplication 无 GUI）\n");
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    int failures = 0;

private:
    // ---- 相位脚手架 ----
    void beginPhase(const char *name, int timeoutMs)
    {
        m_name = name;
        m_phaseDone = false;
        m_acc.clear();
        m_batches = 0;
        m_frames = 0;
        m_startedSeen = false;
        m_title.clear();
        m_pwd.clear();
        m_ticksAtStart = m_ticks;
        m_step = 0;
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone)
                fail(QStringLiteral("超时（单相位看门狗）bytes=%1 batches=%2 frames=%3 started=%4")
                         .arg(m_acc.size()).arg(m_batches).arg(m_frames)
                         .arg(m_startedSeen));
        });
    }

    void pass(const QString &detail)
    {
        if (m_phaseDone)
            return;
        m_phaseDone = true;
        std::fprintf(stdout, "[PASS] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void fail(const QString &detail)
    {
        if (m_phaseDone)
            return;
        m_phaseDone = true;
        ++failures;
        std::fprintf(stdout, "[FAIL] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void runNext()
    {
        if (m_index >= m_phases.size()) {
            std::fprintf(stdout, "RESULT: %d/%d PASS\n",
                         int(m_phases.size()) - failures, int(m_phases.size()));
            std::fflush(stdout);
            QCoreApplication::exit(failures == 0 ? 0 : 1);
            return;
        }
        m_phases.at(m_index++)();
    }

    TerminalSession *newSession()
    {
        auto *s = new TerminalSession(this);
        connect(s, &TerminalSession::started, this, [this] { m_startedSeen = true; });
        connect(s, &TerminalSession::frameReady, this, [this] { ++m_frames; });
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        return s;
    }

    // 测试观测 Pty::readyRead 的旁路（TerminalSession 不转发原始字节，
    // 测试经 QObject 父子关系找到内部 Pty 挂 spy，不为此扩公开面）
    Pty *spyPty(TerminalSession *s)
    {
        Pty *p = s->findChild<Pty *>();
        Q_ASSERT(p);
        return p;
    }

    // ---- 测试矩阵 ----

    // 1. 字节流→格子：确定性内容，不依赖 timing——exited 时最终批次必已
    //    drain 落定（Pty 保序：最后一批 readyRead 先于 exited）
    void phaseGrid()
    {
        beginPhase("1. 字节流→格子", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            const QStringList rows = readRows(s->renderState());
            const bool ok = code == 0 && m_frames >= 1 && rows.size() == 24
                && rows.at(0).startsWith(QStringLiteral("hello"))
                && rows.at(1).startsWith(QStringLiteral("world"));
            if (ok)
                pass(QStringLiteral("exited=0 frameReady=%1 行0=%2 行1=%3（%4 行视口）")
                         .arg(m_frames)
                         .arg(rows.at(0).left(16))
                         .arg(rows.at(1).left(16))
                         .arg(rows.size()));
            else
                fail(QStringLiteral("exited=%1 frames=%2 rows=%3 r0=%4 r1=%5")
                         .arg(code).arg(m_frames).arg(rows.size())
                         .arg(rows.value(0).left(16))
                         .arg(rows.value(1).left(16)));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("printf 'hello\\r\\nworld'")});
    }

    // 2. OSC 标题/目录：OSC 2（BEL 终止）+ OSC 7（file:// URI 原样保存）
    void phaseOsc()
    {
        beginPhase("2. OSC 标题/目录", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::titleChanged, this,
            [this](const QString &t) { m_title = t; });
        connect(s, &TerminalSession::pwdChanged, this,
            [this](const QString &p) { m_pwd = p; });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            const bool ok = code == 0 && m_title == QStringLiteral("MyTitle")
                && m_pwd == QStringLiteral("file:///tmp/steer-test")
                && s->title() == QStringLiteral("MyTitle")
                && s->pwd() == QStringLiteral("file:///tmp/steer-test");
            if (ok)
                pass(QStringLiteral("exited=0 title=%1 pwd=%2（信号与 title()/pwd() 一致）")
                         .arg(m_title, m_pwd));
            else
                fail(QStringLiteral("exited=%1 title=%2 pwd=%3")
                         .arg(code).arg(m_title, m_pwd));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"),
                QStringLiteral("printf '\\033]2;MyTitle\\007\\033]7;file:///tmp/steer-test\\007'")});
    }

    // 3. resize：vt 侧格子数变化立即可读（resize 内部同步刷新快照），
    //    同尺寸重复调用由 Pty 去重（§4.6 第一道闸）。注意 started 在
    //    start() 内同步发出——所有 started 挂钩必须先 connect 再 start
    void phaseResize()
    {
        beginPhase("3. resize", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::started, this, [s] {
            QTimer::singleShot(200, s, [s] {
                s->resize(120, 40);
                s->resize(120, 40); // 相同尺寸：Pty 侧必须 no-op
            });
            QTimer::singleShot(600, s, [s] { s->terminate(500); });
        });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            uint16_t cols = 0;
            uint16_t rows = 0;
            GhosttyRenderState st = s->renderState();
            ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_COLS, &cols);
            ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_ROWS, &rows);
            const bool ok = code != 0 && cols == 120 && rows == 40 && m_frames >= 1;
            if (ok)
                pass(QStringLiteral("exited=%1 cols=%2 rows=%3 frameReady=%4")
                         .arg(code).arg(cols).arg(rows).arg(m_frames));
            else
                fail(QStringLiteral("exited=%1 cols=%2 rows=%3 frames=%4")
                         .arg(code).arg(cols).arg(rows).arg(m_frames));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("sleep 30")});
    }

    // 4. WRITE_PTY 应答：DA1 查询进 vt → handleDeviceAttributes 显式认领的
    //    VT520 身份应答 ESC[?65;22c（conformance 65 + 特性 22）
    //    经 WRITE_PTY → Pty.write 回写 master → tty 回显（ECHO+ECHOCTL 默认
    //    开，回显在字节到达时由行纪律完成，不依赖子进程是否读走；ESC 被
    //    回显成两字符 "^["，故断言两种形态共有的核心 "?65;22c"）
    void phaseWritePty()
    {
        beginPhase("4. WRITE_PTY 应答回写", 12000);
        auto *s = newSession();
        connect(spyPty(s), &Pty::readyRead, this, [this, s](const QByteArray &b) {
            m_acc += b;
            ++m_batches;
            if (!m_phaseDone && m_acc.contains(kDaReplyCore))
                s->terminate(500); // 拿到活证即收尾（子进程是常驻 cat）
        });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            const bool ok = m_acc.contains(kDaReplyCore);
            if (ok)
                pass(QStringLiteral("exited=%1 bytes=%2 回显含 VT520 DA 应答 ?65;22c")
                         .arg(code).arg(m_acc.size()));
            else {
                QString hex;
                for (char c : m_acc.left(64))
                    hex += QStringLiteral("%1 ").arg(uint8_t(c), 2, 16, QLatin1Char('0'));
                fail(QStringLiteral("exited=%1 bytes=%2 未见到应答（hex：%3）")
                         .arg(code).arg(m_acc.size()).arg(hex));
            }
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"),
                QStringLiteral("printf '\\033[c'; sleep 0.5; exec cat")});
    }

    // 5. 背压洪泛：300 万行 yes（ONLCR 后 9MB，真实越过 Pty 累积缓冲的 4MB
    //    软上限，踩到读线程条件变量等待路径）——字节收全证明背压不丢数据、
    //    心跳证明事件循环未被 vt_write 吃满饿死、frameReady 证明 drain 落定
    //    刷帧在跑
    void phaseFlood()
    {
        beginPhase("5. 背压洪泛", 60000);
        auto *s = newSession();
        connect(spyPty(s), &Pty::readyRead, this, [this](const QByteArray &b) {
            m_acc += b;
            ++m_batches;
        });
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            const int ticks = m_ticks - m_ticksAtStart;
            const QStringList rows = readRows(s->renderState());
            // ONLCR 把 "y\n" 翻成 "y\r\n" → 3 字节/行 = 9000000
            // 滚动稳态："y" 打满 24 行后再遇 \r\n 必滚动一次——末尾三字节
            // 处理完的定格是 23 行 y + 底行空白（vt 滚动语义的正确预期）
            const bool ok = code == 0 && m_acc.size() >= 8700000
                && m_acc.size() <= 9300000 && m_batches >= 2 && ticks >= 4
                && m_frames >= 1 && rows.size() == 24
                && rows.at(22).contains(QLatin1Char('y'))
                && rows.last().trimmed().isEmpty();
            if (ok)
                pass(QStringLiteral("exited=0 bytes=%1 batches=%2 心跳=%3 拍 frames=%4 尾二行=y 底行空白（4MB 软上限背压往返）")
                         .arg(m_acc.size()).arg(m_batches).arg(ticks).arg(m_frames));
            else {
                uint16_t cx = 0, cy = 0;
                GhosttyRenderState st = s->renderState();
                ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_CURSOR_VIEWPORT_X, &cx);
                ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_CURSOR_VIEWPORT_Y, &cy);
                QString rowsDump;
                for (int i : {0, 11, 22, 23})
                    rowsDump += QStringLiteral("[%1]=%2 ").arg(i)
                        .arg(rows.value(i).left(12));
                fail(QStringLiteral("exited=%1 bytes=%2 batches=%3 ticks=%4 frames=%5 rows=%6 cursor=(%7,%8) %9")
                         .arg(code).arg(m_acc.size()).arg(m_batches).arg(ticks)
                         .arg(m_frames).arg(rows.size()).arg(cx).arg(cy)
                         .arg(rowsDump));
            }
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("yes | head -n 3000000")});
    }

    // 6. 键鼠编码：set_from_terminal 跟随终端模式后编码写回 Pty，
    //    经 cat -v 逐字节回显断言。夹具 stty -echo -icanon：关行纪律回显
    //    与行缓冲（不然无换行的转义序列永远到不了 cat）；退格编码为 0x7f
    //    不受 ICRNL 影响（ENTER 的 \r 会被 ICRNL 吃掉，不选它）
    void phaseKeyMouse()
    {
        beginPhase("6. 键鼠编码", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::started, this, [s] {
            QTimer::singleShot(300, s, [s] {
                s->sendKey({ .action = GHOSTTY_KEY_ACTION_PRESS,
                    .key = GHOSTTY_KEY_BACKSPACE });
            });
        });
        // 轮询推进（步进存成员：相位函数立即返回，局部量不能被延时 lambda 引用）
        // 原始字节观测走 Pty 旁路（同相位 4）：回显断言落在行纪律之后
        connect(spyPty(s), &Pty::readyRead, this, [this](const QByteArray &b) {
            m_acc += b;
            ++m_batches;
        });
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this, [this, s] {
            if (m_phaseDone)
                return;
            if (m_step == 0 && m_acc.contains("^?")) {
                m_step = 1;
                // SGR 鼠标：pos(25,30) ÷ cell(10,20) = 第 2 列第 1 行 →
                // 1 基 ESC[<0;3;2M（按钮 0=左键按下）
                s->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, GHOSTTY_MOUSE_BUTTON_LEFT,
                    0, QPointF(25, 30), QSizeF(800, 480), QSizeF(10, 20));
            } else if (m_step == 1 && m_acc.contains("<0;3;2M")) {
                m_step = 2;
                s->terminate(500);
            }
        });
        poll->start(50);
        connect(s, &TerminalSession::exited, this, [this, s, poll](int code) {
            poll->stop();
            const bool ok = m_acc.contains("^?") && m_acc.contains("<0;3;2M");
            if (ok)
                pass(QStringLiteral("exited=%1 退格→^? 左键按下→ESC[<0;3;2M 全链回显")
                         .arg(code));
            else
                fail(QStringLiteral("exited=%1 backspaceEcho=%2 mouseEcho=%3")
                         .arg(code).arg(m_acc.contains("^?"))
                         .arg(m_acc.contains("<0;3;2M")));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"),
                QStringLiteral("printf '\\033[?1000h\\033[?1006h'; stty -echo -icanon; exec cat -v")});
    }

    // 7. 程序化 resize（CSI 8 ; rows ; cols t）：RESIZE_WINDOW 回调暂存、
    //    drain 落定后应用（TerminalSession::consumeFeed）——网格真的变了，
    //    不是只回了查询。esctest2 的 XtermWinops_ResizeChars 组测不出这条
    //    （它的 desired 取自本终端应答的当前网格，恒等比较），必须有
    //    自己的回归。exited 前最后一次 drain 已应用（Pty 保序：最后一批
    //    readyRead 先于 exited）
    void phaseProgramResizeBoth()
    {
        beginPhase("7. 程序化 resize 双参数", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            uint16_t cols = 0;
            uint16_t rows = 0;
            ghostty_render_state_get(s->renderState(),
                GHOSTTY_RENDER_STATE_DATA_COLS, &cols);
            ghostty_render_state_get(s->renderState(),
                GHOSTTY_RENDER_STATE_DATA_ROWS, &rows);
            const bool ok = code == 0 && cols == 100 && rows == 30;
            if (ok)
                pass(QStringLiteral("exited=0 CSI 8;30;100t → 网格 %1x%2")
                         .arg(cols).arg(rows));
            else
                fail(QStringLiteral("exited=%1 期望 100x30，实得 %2x%3")
                         .arg(code).arg(cols).arg(rows));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("printf '\\033[8;30;100t'")});
    }

    // 8. 程序化 resize 单轴：rows=0 是库的合法契约（terminal.h："or 0 to
    //    keep the current height"），在途判定靠标志位而非维度值——
    //    QSize::isEmpty() 哨兵会把单轴请求静默吞掉的回归锚
    void phaseProgramResizeSingleAxis()
    {
        beginPhase("8. 程序化 resize 单轴（0=维持现值）", 10000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            uint16_t cols = 0;
            uint16_t rows = 0;
            ghostty_render_state_get(s->renderState(),
                GHOSTTY_RENDER_STATE_DATA_COLS, &cols);
            ghostty_render_state_get(s->renderState(),
                GHOSTTY_RENDER_STATE_DATA_ROWS, &rows);
            const bool ok = code == 0 && cols == 100 && rows == 24;
            if (ok)
                pass(QStringLiteral("exited=0 CSI 8;0;100t → 网格 %1x%2（行数维持 24）")
                         .arg(cols).arg(rows));
            else
                fail(QStringLiteral("exited=%1 期望 100x24，实得 %2x%3（单轴请求被吞则 cols=80）")
                         .arg(code).arg(cols).arg(rows));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("printf '\\033[8;0;100t'")});
    }

    // 9. 只动光标态/默认色的输出也发帧：库对 DECSCUSR、DECTCEM、OSC 12、
    //    OSC 10 不置 dirty（update 后 dirty=FALSE，快照里的 blinking /
    //    visible / 光标色 / 默认前景却已翻），只认 dirty 的帧节拍会把这类
    //    变化卡到下一段可见输出才顺带进帧——blinking 光标的节拍器起不
    //    来、光标藏了还画在屏上。夹具逐步发（确认字节触发下一步），每步
    //    必须等到 frameReady 且快照字段到位；帧消费（markFrameConsumed）
    //    照 TerminalItem::consumeFrame 的样子做，不让上一步的 dirty 蒙混
    void phaseInvisibleChanges()
    {
        beginPhase("9. 光标态/默认色变化也发帧（dirty=FALSE）", 20000);
        auto *s = newSession();
        connect(spyPty(s), &Pty::readyRead, this, [this](const QByteArray &b) {
            m_acc += b;
        });
        QString script = QStringLiteral(
            "stty -echo -icanon; printf 'R'; "
            "step() { dd bs=1 count=1 2>/dev/null >/dev/null; printf \"$1\"; }; ");
        for (const InvisibleStep &step : kInvisibleSteps)
            script += QStringLiteral("step '%1'; ").arg(QLatin1String(step.seq));
        script += QStringLiteral("sleep 30");
        // 快照落点：本步的序列必须在 render-state 里留下预期字段
        auto snapshotOk = [s](int step) -> bool {
            GhosttyRenderState st = s->renderState();
            GhosttyRenderStateCursor cursor = {};
            cursor.size = sizeof(GhosttyRenderStateCursor);
            ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor);
            switch (step) {
            case 1: return cursor.blinking;
            case 2: return !cursor.visible;
            case 3: return cursor.visible;
            case 4: {
                bool hasColor = false;
                ghostty_render_state_get(st,
                    GHOSTTY_RENDER_STATE_DATA_COLOR_CURSOR_HAS_VALUE, &hasColor);
                return hasColor;
            }
            case 5: {
                GhosttyColorRgb fg = {};
                ghostty_render_state_get(st,
                    GHOSTTY_RENDER_STATE_DATA_COLOR_FOREGROUND, &fg);
                return fg.r == 0 && fg.g == 0 && fg.b == 0xff;
            }
            default: return true;
            }
        };
        auto *poll = new QTimer(s);
        connect(poll, &QTimer::timeout, this, [this, s, poll, snapshotOk] {
            if (m_phaseDone)
                return;
            if (m_stepPending == -1) {
                // 夹具就绪（R 在 stty 之后打印）：起第一步
                if (!m_acc.contains('R'))
                    return;
                m_stepPending = 0;
                s->markFrameConsumed();
                m_framesAtStep = m_frames;
                m_stepStartMs = m_elapsed.elapsed();
                TerminalSession::TerminalKeyEvent advance;
                advance.key = GHOSTTY_KEY_A;
                advance.utf8 = "x";
                s->sendKey(advance);
                return;
            }
            if (m_frames == m_framesAtStep) {
                if (m_elapsed.elapsed() - m_stepStartMs < kInvisibleStepMs)
                    return;
                GhosttyRenderStateDirty dirty = GHOSTTY_RENDER_STATE_DIRTY_FALSE;
                ghostty_render_state_get(s->renderState(),
                    GHOSTTY_RENDER_STATE_DATA_DIRTY, &dirty);
                fail(QStringLiteral("步 %1/%2（%3）%4ms 内无 frameReady（dirty=%5）")
                         .arg(m_stepPending + 1)
                         .arg(int(std::size(kInvisibleSteps)))
                         .arg(QLatin1String(kInvisibleSteps[m_stepPending].name))
                         .arg(kInvisibleStepMs)
                         .arg(int(dirty)));
                s->terminate(500);
                return;
            }
            const int step = m_stepPending;
            if (!snapshotOk(step)) {
                fail(QStringLiteral("步 %1（%2）：frameReady 到了但快照字段没翻")
                         .arg(step + 1)
                         .arg(QLatin1String(kInvisibleSteps[step].name)));
                s->terminate(500);
                return;
            }
            s->markFrameConsumed();
            m_stepPending = step + 1;
            if (m_stepPending == int(std::size(kInvisibleSteps))) {
                s->terminate(500);
                return;
            }
            m_framesAtStep = m_frames;
            m_stepStartMs = m_elapsed.elapsed();
            TerminalSession::TerminalKeyEvent advance;
            advance.key = GHOSTTY_KEY_A;
            advance.utf8 = "x";
            s->sendKey(advance);
        });
        poll->start(20);
        connect(s, &TerminalSession::exited, this, [this, s, poll](int code) {
            poll->stop();
            const bool ok = m_stepPending == int(std::size(kInvisibleSteps));
            if (ok)
                pass(QStringLiteral("exited=%1 %2 步各自触发 frameReady 且快照字段到位")
                         .arg(code)
                         .arg(int(std::size(kInvisibleSteps))));
            else
                fail(QStringLiteral("exited=%1 只走到步 %2/%3")
                         .arg(code)
                         .arg(m_stepPending + 1)
                         .arg(int(std::size(kInvisibleSteps))));
            s->deleteLater();
        });
        m_stepPending = -1;
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), script});
    }

    // ---- 状态 ----
    QTimer *m_heart = nullptr;
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    QByteArray m_acc;
    int m_batches = 0;
    int m_frames = 0;
    int m_ticks = 0;
    int m_ticksAtStart = 0;
    int m_step = 0; // keyMouse 相位的轮询步进
    int m_stepPending = 0; // 相位 9：正在等帧的步号（-1 = 夹具未就绪）
    int m_framesAtStep = 0;
    qint64 m_stepStartMs = 0;
    bool m_startedSeen = false;
    QString m_title;
    QString m_pwd;
    QElapsedTimer m_elapsed;
    QVariantMap m_env;
    QString m_cwd;
};

int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "session_test: 非 Unix 平台，PR3 测试矩阵（Unix 路径）跳过\n");
    std::fflush(stdout);
    return 0;
#else
    // env 基底：当前进程环境原样传下去（TERM/COLORTERM 由 Pty 注入盖写）
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    const QStringList keys = systemEnv.keys();
    for (const QString &k : keys)
        env.insert(k, systemEnv.value(k));

    // cwd 用规范路径（macOS /var → /private/var 符号链接）
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();

    Runner runner(env, cwd);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return app.exec();
#endif
}
