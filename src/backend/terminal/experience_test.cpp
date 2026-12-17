// experience_test：终端主题跟随 + 选中即拷贝 headless 回归。
// QGuiApplication + offscreen；夹具走 TerminalSession 真 PTY + 快照契约。
//   1. 主题跟随：默认暗色 opencodeDark → setTheme(opencodeLight) → setTheme(host
//      fromPal 语义色) 快照 fg/bg/selection_alpha 与 SGR 单元格颜色跟随；
//      Paper 固定主题已移除（不再作为默认）。
//   2. #1 选中即拷贝：拖拽（"hello"）/ 双击选词（"world"）/ 三击选行
//      （"second line"）写剪贴板。
//   3. #1 边界：selectAll 不自动拷、clearSelection 不碰剪贴板。
#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QGuiApplication>
#include <QProcessEnvironment>
#include <QThread>
#include <QTimer>
#include <QVariantMap>
#include <cstdio>
#include <functional>
#include <utility>
#include <vector>

#include "TerminalSession.h"
#include "Theme.h"

namespace {

constexpr int kGlobalWatchdogMs = 120 * 1000;

bool sameRgb(const Rgb &a, uint8_t r, uint8_t g, uint8_t b) {
    return a.r == r && a.g == g && a.b == b;
}

QString rgbText(const Rgb &c) {
    return QStringLiteral("#%1%2%3")
        .arg(c.r, 2, 16, QLatin1Char('0'))
        .arg(c.g, 2, 16, QLatin1Char('0'))
        .arg(c.b, 2, 16, QLatin1Char('0'));
}

template <typename Pred>
bool waitUntil(Pred pred, int timeoutMs = 3000) {
    QElapsedTimer t;
    t.start();
    while (t.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        if (pred()) return true;
        QThread::msleep(2);
    }
    return pred();
}

}  // namespace

class Runner : public QObject {
public:
    explicit Runner(QVariantMap env, QString cwd) : m_env(std::move(env)), m_cwd(std::move(cwd)) {
        m_phases = {
            std::function<void()>([this] { phaseThemeFollow(); }),
            [this] { phaseCopyOnSelect(); },
            [this] { phaseCopyNegative(); },
        };
        std::fprintf(stdout, "experience_test: 终端主题跟随 + 选中即拷贝 headless 回归开始\n");
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    int failures = 0;

private:
    void beginPhase(const char *name, int timeoutMs) {
        m_name = name;
        m_phaseDone = false;
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone) fail(QStringLiteral("超时（单相位看门狗）"));
        });
    }

    void pass(const QString &detail) {
        if (m_phaseDone) return;
        m_phaseDone = true;
        std::fprintf(stdout, "[PASS] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void fail(const QString &detail) {
        if (m_phaseDone) return;
        m_phaseDone = true;
        ++failures;
        std::fprintf(stdout, "[FAIL] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void runNext() {
        if (m_index >= m_phases.size()) {
            std::fprintf(stdout, "RESULT: %d/%d PASS\n",
                         static_cast<int>(m_phases.size()) - failures,
                         static_cast<int>(m_phases.size()));
            std::fflush(stdout);
            QCoreApplication::exit(failures == 0 ? 0 : 1);
            return;
        }
        m_phases.at(m_index++)();
    }

    TerminalSession *newSession() {
        auto *s = new TerminalSession(this);
        connect(s, &TerminalSession::failed, this, [this, s](const QString &reason) {
            fail(QStringLiteral("启动失败：%1").arg(reason));
            s->deleteLater();
        });
        return s;
    }

    void phaseThemeFollow() {
        beginPhase("1. 主题跟随（暗/亮 + 宿主语义色）", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            // setTheme 走 worker 命令队列；轮询快照直到配色落定。
            auto snapMatches = [s](std::function<bool(const TerminalSnapshot &)> pred) {
                return waitUntil(
                    [&] {
                        auto snap = s->snapshot();
                        return snap && pred(*snap);
                    },
                    3000);
            };
            bool darkOk = code == 0 && snapMatches([](const TerminalSnapshot &sn) {
                              return sameRgb(sn.fg, 0xd4, 0xd4, 0xd4) &&
                                     sameRgb(sn.bg, 0x19, 0x15, 0x15) &&
                                     sn.selection_alpha > 0.24f && sn.selection_alpha < 0.26f;
                          });
            auto darkSnap = s->snapshot();
            bool redDark = darkSnap && !darkSnap->screen_rows.empty() && darkSnap->screen_rows[0] &&
                           !darkSnap->screen_rows[0]->cells.empty() &&
                           sameRgb(darkSnap->screen_rows[0]->cells[0].fg, 0xe0, 0x6c, 0x75);

            s->setTheme(TerminalTheme::opencodeLight());
            bool lightOk = snapMatches([](const TerminalSnapshot &sn) {
                return sameRgb(sn.fg, 0x21, 0x1e, 0x1e) && sameRgb(sn.bg, 0xfc, 0xfc, 0xfc) &&
                       sn.selection_alpha > 0.19f && sn.selection_alpha < 0.21f;
            });
            auto lightSnap = s->snapshot();
            bool redLight = lightSnap && !lightSnap->screen_rows.empty() &&
                            lightSnap->screen_rows[0] &&
                            !lightSnap->screen_rows[0]->cells.empty() &&
                            sameRgb(lightSnap->screen_rows[0]->cells[0].fg, 0xc9, 0x3b, 0x43);

            const Rgb hostFg{0x12, 0x34, 0x56};
            const Rgb hostBg{0xab, 0xcd, 0xef};
            const Rgb hostDanger{0xfe, 0x10, 0x20};
            s->setTheme(TerminalTheme::fromPal(true, hostFg, hostBg, hostFg, Rgb{0x11, 0x22, 0x33},
                                               Rgb{0x22, 0x44, 0x11}, hostDanger));
            bool hostOk = snapMatches([&](const TerminalSnapshot &sn) {
                return sameRgb(sn.fg, hostFg.r, hostFg.g, hostFg.b) &&
                       sameRgb(sn.bg, hostBg.r, hostBg.g, hostBg.b);
            });
            auto hostSnap = s->snapshot();
            bool redHost = hostSnap && !hostSnap->screen_rows.empty() && hostSnap->screen_rows[0] &&
                           !hostSnap->screen_rows[0]->cells.empty() &&
                           sameRgb(hostSnap->screen_rows[0]->cells[0].fg, hostDanger.r,
                                   hostDanger.g, hostDanger.b);

            // palette 16+ 由 libghostty 内建扩展；前 16 槽位随主题
            const auto fullPalette = terminalFullPalette(TerminalTheme::opencodeLight());
            bool paletteOk = sameRgb(fullPalette[1], 0xc9, 0x3b, 0x43) &&
                             sameRgb(fullPalette[2], 0x2e, 0x7d, 0x32);

            if (darkOk && redDark && lightOk && redLight && hostOk && redHost && paletteOk)
                pass(QStringLiteral(
                    "暗→亮→宿主语义色切换：fg/bg/alpha 与 SGR 红槽位跟随；Paper 不再默认"));
            else
                fail(QStringLiteral("code=%1 darkOk=%2 redDark=%3 lightOk=%4 redLight=%5 "
                                    "hostOk=%6 redHost=%7 paletteOk=%8 darkFg=%9 hostBg=%10")
                         .arg(code)
                         .arg(darkOk)
                         .arg(redDark)
                         .arg(lightOk)
                         .arg(redLight)
                         .arg(hostOk)
                         .arg(redHost)
                         .arg(paletteOk)
                         .arg(darkSnap ? rgbText(darkSnap->fg) : QStringLiteral("-"),
                              hostSnap ? rgbText(hostSnap->bg) : QStringLiteral("-")));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf '\\033[31mRED\\033[0m'")});
    }

    void phaseCopyOnSelect() {
        beginPhase("2. 选中即拷贝（拖拽/双击/三击）", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            QClipboard *clipboard = QGuiApplication::clipboard();
            clipboard->setText(QString());

            s->selectionPress(0, 0, static_cast<qint64>(1000), QPointF(0, 0));
            s->selectionDrag(5, 0, static_cast<qint64>(1100), QPointF(55, 5), 800, 240);
            s->selectionRelease(5, 0);
            waitUntil([&] { return clipboard->text() == QStringLiteral("hello"); }, 1500);
            const QString dragged = clipboard->text();

            s->selectWordAt(6, 0);
            waitUntil([&] { return clipboard->text() == QStringLiteral("world"); }, 1500);
            const QString word = clipboard->text();

            s->selectLineAt(0, 1);
            waitUntil([&] { return clipboard->text() == QStringLiteral("second line"); }, 1500);
            const QString line = clipboard->text();

            const bool hasSel = waitUntil([&] { return s->hasSelection(); }, 1000);
            const bool ok = code == 0 && hasSel && dragged == QStringLiteral("hello") &&
                            word == QStringLiteral("world") &&
                            line == QStringLiteral("second line");
            if (ok)
                pass(QStringLiteral("exited=0 拖拽→%1 双击→%2 三击→%3").arg(dragged, word, line));
            else
                fail(QStringLiteral("exited=%1 hasSel=%2 拖拽=%3 双击=%4 三击=%5")
                         .arg(code)
                         .arg(hasSel)
                         .arg(dragged, word, line));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf 'hello world\\r\\nsecond line'")});
    }

    void phaseCopyNegative() {
        beginPhase("3. 拷贝边界（selectAll 不拷、clearSelection 不碰剪贴板）", 15000);
        auto *s = newSession();
        connect(s, &TerminalSession::exited, this, [this, s](int code) {
            QClipboard *clipboard = QGuiApplication::clipboard();
            clipboard->setText(QStringLiteral("sentinel"));
            s->selectAll();
            waitUntil([&] { return s->hasSelection(); }, 1500);
            const QString afterSelectAll = clipboard->text();
            s->clearSelection();
            waitUntil([&] { return !s->hasSelection(); }, 1500);
            const QString afterClear = clipboard->text();
            const bool hasSel = s->hasSelection();
            const bool ok = code == 0 && afterSelectAll == QStringLiteral("sentinel") &&
                            afterClear == QStringLiteral("sentinel") && !hasSel;
            if (ok)
                pass(QStringLiteral(
                    "exited=0 selectAll 后剪贴板保持哨兵、clearSelection 后仍原样且选区归空"));
            else
                fail(QStringLiteral("exited=%1 afterSelectAll=%2 afterClear=%3 hasSel=%4")
                         .arg(code)
                         .arg(afterSelectAll, afterClear)
                         .arg(hasSel));
            s->deleteLater();
        });
        s->start(QStringLiteral("/bin/sh"), m_cwd, m_env, 80, 24,
                 {QStringLiteral("-c"), QStringLiteral("printf 'copy me'")});
    }

    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    QElapsedTimer m_elapsed;
    QVariantMap m_env;
    QString m_cwd;
};

int main(int argc, char *argv[]) {
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

#if !defined(Q_OS_UNIX)
    std::fprintf(stdout, "experience_test: 非 Unix 平台，测试矩阵跳过\n");
    return 0;
#else
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    for (const QString &k : systemEnv.keys()) env.insert(k, systemEnv.value(k));
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();
    Runner runner(env, cwd);
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms）\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });
    return QGuiApplication::exec();
#endif
}
