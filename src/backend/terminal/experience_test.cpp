// experience_test：终端体验批 B 的 headless 回归（#8 Paper 默认主题、
// #1 选中即拷贝）。QGuiApplication + offscreen 平台（不弹任何窗口、不占
// 桌面 GUI；剪贴板断言需要 QClipboard，纯 QCoreApplication 没有平台剪贴板
// ——TerminalSession::copySelectionIfAny 对无 GUI 应用静默跳过，故本测试
// 必须以 QGuiApplication 起步）。事件循环 + QTimer 看门狗驱动，逐条
// PASS/FAIL，任一失败退出码非 0。测试矩阵（Unix 路径，夹具确定性）：
//   1. #8 Paper 主题铸入：session 退出后读 render-state——fg=#1A1A1A、
//      bg=#FCFBF9、palette 0–15 = Paper 16 色、palette 16–255 = vt 内建
//      默认（标准 xterm 扩展色）、光标无显式色（缺省跟前景）
//   2. #1 选中即拷贝：拖拽选区（press+drag+release）/ 双击选词 / 三击选行
//      落定后剪贴板读回 == 选区文本（formatter unwrap+trim 形态）
//   3. #1 边界：selectAll 不在拷贝钩子清单（不自动拷）、clearSelection 不
//      触碰剪贴板
// 验证命令：cmake --build build && ./build/experience_test
#include "TerminalSession.h"

#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QGuiApplication>
#include <QProcessEnvironment>
#include <QTimer>
#include <QVariantMap>

#include <cstdio>
#include <functional>
#include <vector>

#if defined(Q_OS_UNIX)
#include <unistd.h>
#endif

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;

// Paper 主题的期望值（独立于 TerminalSession.cpp 的铸入常量——测试按规格
// 事实自证，铸入侧改动逃不过这里的精确断言）。源自 Otty Paper 的 RGB 事实
// 数据（clean-room，只取色值事实）
struct PaperExpectation
{
    int index;
    uint8_t r;
    uint8_t g;
    uint8_t b;
};
constexpr PaperExpectation kPaperPalette[16] = {
    {0, 26, 26, 26},    {1, 163, 58, 58},   {2, 43, 90, 56},    {3, 168, 90, 32},
    {4, 74, 122, 138},  {5, 74, 58, 106},   {6, 58, 122, 106},  {7, 71, 70, 70},
    {8, 140, 138, 128}, {9, 195, 106, 106}, {10, 107, 154, 120},{11, 200, 138, 80},
    {12, 122, 154, 170},{13, 138, 122, 154},{14, 106, 186, 170},{15, 47, 46, 46},
};
constexpr uint8_t kPaperFg[3] = {26, 26, 26};      // #1A1A1A
constexpr uint8_t kPaperBg[3] = {252, 251, 249};   // #FCFBF9

bool sameRgb(const GhosttyColorRgb &c, const uint8_t rgb[3])
{
    return c.r == rgb[0] && c.g == rgb[1] && c.b == rgb[2];
}

QString rgbText(const GhosttyColorRgb &c)
{
    return QStringLiteral("#%1%2%3")
        .arg(c.r, 2, 16, QLatin1Char('0'))
        .arg(c.g, 2, 16, QLatin1Char('0'))
        .arg(c.b, 2, 16, QLatin1Char('0'));
}

} // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect），相位串行推进：
// finish →（0ms 定时器）→ runNext，事件循环全程保持运转
class Runner : public QObject {
public:
    explicit Runner(const QVariantMap &env, const QString &cwd)
        : m_env(env), m_cwd(cwd)
    {
        m_phases = {
            std::function<void()>([this] { phasePaperTheme(); }),
            [this] { phaseCopyOnSelect(); },
            [this] { phaseCopyNegative(); },
        };
        std::fprintf(stdout, "experience_test: 终端体验批 B headless 回归开始"
                             "（QGuiApplication offscreen，无窗口）\n");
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
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone)
                fail(QStringLiteral("超时（单相位看门狗）"));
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
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        return s;
    }

    // ---- 测试矩阵 ----

    // 1. #8 Paper 默认主题：exited 时快照必已刷新（TerminalSession exited
    //    侧先 updateRenderState 再发信号）——颜色四断言：fg / bg /
    //    palette 0–15 / palette 16–255 = 内建默认；光标保持无显式色
    //   （不设 OPT_COLOR_CURSOR，缺省跟前景，由渲染层落笔画出）
    void phasePaperTheme()
    {
        beginPhase("1. Paper 默认主题（render-state）", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            GhosttyRenderState st = s->renderState();

            GhosttyColorRgb fg = {};
            GhosttyColorRgb bg = {};
            bool colorsOk = code == 0
                && ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_COLOR_FOREGROUND, &fg)
                    == GHOSTTY_SUCCESS
                && ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_COLOR_BACKGROUND, &bg)
                    == GHOSTTY_SUCCESS
                && sameRgb(fg, kPaperFg) && sameRgb(bg, kPaperBg);

            GhosttyColorRgb palette[256] = {};
            const bool paletteRead =
                ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_COLOR_PALETTE, palette)
                    == GHOSTTY_SUCCESS;
            QString paletteBad;
            if (paletteRead) {
                for (const PaperExpectation &e : kPaperPalette) {
                    if (palette[e.index].r != e.r || palette[e.index].g != e.g
                            || palette[e.index].b != e.b) {
                        paletteBad += QStringLiteral(" [%1]=%2").arg(e.index)
                            .arg(rgbText(palette[e.index]));
                    }
                }
            }
            // 高位（16–255）保持 vt 内建默认（标准 xterm 扩展色）：与
            // ghostty_color_palette_default（头文件文档：写的正是内建默认
            // 调色板）逐项一致
            QString highBad;
            if (paletteRead) {
                GhosttyColorRgb builtin[256];
                ghostty_color_palette_default(builtin);
                for (int i = 16; i < 256; ++i) {
                    if (palette[i].r != builtin[i].r || palette[i].g != builtin[i].g
                            || palette[i].b != builtin[i].b) {
                        highBad += QStringLiteral(" [%1]").arg(i);
                        break; // 报首个偏差即可，断言本身要求全等
                    }
                }
            }

            bool cursorHasValue = true;
            ghostty_render_state_get(st, GHOSTTY_RENDER_STATE_DATA_COLOR_CURSOR_HAS_VALUE,
                                     &cursorHasValue);

            const bool ok = colorsOk && paletteRead && paletteBad.isEmpty()
                && highBad.isEmpty() && !cursorHasValue;
            if (ok)
                pass(QStringLiteral("exited=0 fg=%1 bg=%2 palette 0–15=Paper、16–255=内建默认、"
                                    "光标无显式色（跟前景）")
                         .arg(rgbText(fg), rgbText(bg)));
            else
                fail(QStringLiteral("exited=%1 fg=%2 bg=%3 paletteRead=%4 偏差：%5 高位偏差：%6 "
                                    "cursorHasValue=%7")
                         .arg(code).arg(rgbText(fg), rgbText(bg))
                         .arg(paletteRead).arg(paletteBad, highBad)
                         .arg(cursorHasValue));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("exit 0")});
    }

    // 2. #1 选中即拷贝：内容落格后按手势三入口逐一断言剪贴板——拖拽
    //   （press+drag+release 选 "hello"）、双击选词（"world"）、三击选行
    //   （"second line"）。选区文本与 Cmd+C 同款（formatter unwrap+trim）
    void phaseCopyOnSelect()
    {
        beginPhase("2. 选中即拷贝（拖拽/双击/三击）", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            QClipboard *clipboard = QGuiApplication::clipboard();
            clipboard->setText(QString()); // 清残留：断言只认本次选区产物

            // 拖拽：第 0 行 "hello world" → "hello"。手势 DRAG 的 ref 是
            // 独占端点（半开区间 [anchor, ref)，探针实证 dragRef=5 → "hello"、
            // dragRef=6（落在空格）formatter trim 后同为 "hello"）；release
            // 本身不产生选区，拷的是 drag 形成、release 后仍活动的选区
            s->selectionPress(0, 0, qint64(1000), QPointF(0, 0));
            s->selectionDrag(5, 0, qint64(1100), QPointF(55, 5), 800, 240);
            s->selectionRelease(5, 0);
            const QString dragged = clipboard->text();

            // 双击选词：col 6 = "world" 词首
            s->selectWordAt(6, 0);
            const QString word = clipboard->text();

            // 三击选行：第 1 行 → "second line"
            s->selectLineAt(0, 1);
            const QString line = clipboard->text();

            const bool ok = code == 0 && s->hasSelection()
                && dragged == QStringLiteral("hello")
                && word == QStringLiteral("world")
                && line == QStringLiteral("second line");
            if (ok)
                pass(QStringLiteral("exited=0 拖拽→%1 双击→%2 三击→%3（剪贴板读回全中）")
                         .arg(dragged, word, line));
            else
                fail(QStringLiteral("exited=%1 hasSel=%2 拖拽=%3 双击=%4 三击=%5")
                         .arg(code).arg(s->hasSelection())
                         .arg(dragged, word, line));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"),
                QStringLiteral("printf 'hello world\\r\\nsecond line'")});
    }

    // 3. #1 边界与负路径：拷贝钩子只有拖拽/双击/三击——Cmd+A（selectAll）
    //    不自动拷贝（选区留给 Cmd+C 走原有路径，主流 copy-on-select 终端的
    //    同款边界）；clearSelection 不触碰剪贴板
    void phaseCopyNegative()
    {
        beginPhase("3. 拷贝边界（selectAll 不拷、clearSelection 不碰剪贴板）", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            QClipboard *clipboard = QGuiApplication::clipboard();
            clipboard->setText(QStringLiteral("sentinel"));
            s->selectAll(); // 有选区产生，但 selectAll 不在拷贝钩子清单
            const QString afterSelectAll = clipboard->text();
            s->clearSelection();
            const QString afterClear = clipboard->text();
            const bool ok = code == 0
                && afterSelectAll == QStringLiteral("sentinel")
                && afterClear == QStringLiteral("sentinel")
                && !s->hasSelection();
            if (ok)
                pass(QStringLiteral("exited=0 selectAll 后剪贴板保持哨兵（不自动拷）、"
                                    "clearSelection 后仍原样且选区归空"));
            else
                fail(QStringLiteral("exited=%1 afterSelectAll=%2 afterClear=%3 hasSel=%4")
                         .arg(code).arg(afterSelectAll, afterClear)
                         .arg(s->hasSelection()));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("printf 'copy me'")});
    }

    // ---- 状态 ----
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    QElapsedTimer m_elapsed;
    QVariantMap m_env;
    QString m_cwd;
};

int main(int argc, char *argv[])
{
    // offscreen 平台（不弹窗口、不连窗口服务器）；外部显式指定时尊重外部
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM"))
        qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "experience_test: 非 Unix 平台，测试矩阵（Unix 路径）跳过\n");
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
