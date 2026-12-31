// terminal_ui_test：终端 UI 纯逻辑 + shell integration + 4 级行缓存 headless 回归。
// 覆盖：ShellIntegration（Shell::of / launch argv / scriptFile / wslenv / marks 设置 /
// applyToLaunch）、TerminalUx（粘贴保护判据与预览 / FindBar / 右键菜单 / 滚动条几何 /
// CursorBlink / marks 文案）、TerminalLinks（URL 括号剥离 / 文件引用 / 软换行 /
// shellFolder / OSC8 策略与展示 / HoverSpanCache 命中失效）、TerminalRowCache
// （Tier0..3 / 样式失效 / 尺寸失效 / 裁剪 / LRU 上限）、InputEncode / Theme。
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTemporaryDir>
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "InputEncode.h"
#include "Selection.h"
#include "ShellIntegration.h"
#include "Theme.h"
#include "Types.h"
#include "ui/TerminalLinks.h"
#include "ui/TerminalRowCache.h"
#include "ui/TerminalUx.h"

namespace {

int g_checks = 0;
int g_fail = 0;

void check(bool ok, const std::string &what) {
    ++g_checks;
    if (!ok) {
        ++g_fail;
        std::fprintf(stderr, "FAIL: %s\n", what.c_str());
    } else {
        std::printf("PASS: %s\n", what.c_str());
    }
    std::fflush(stdout);
    std::fflush(stderr);
}

std::shared_ptr<TerminalRow> asciiRow(uint64_t idLo, const std::string &text,
                                      uint64_t hashSalt = 0) {
    auto r = std::make_shared<TerminalRow>();
    r->id = RowId{idLo, 0xabc};
    r->text = text;
    r->ascii_1to1 = true;
    uint64_t h = 0xcbf29ce484222325ull ^ hashSalt;
    for (char ch : text) {
        const auto c = static_cast<unsigned char>(ch);
        RenderedCell cell;
        cell.grapheme = Grapheme{static_cast<uint32_t>(c)};
        cell.width = 1;
        cell.fg = {0xd4, 0xd4, 0xd4};
        r->cells.push_back(cell);
        h ^= c;
        h *= 1099511628211ull;
    }
    r->content_hash = h;
    return r;
}

std::shared_ptr<TerminalRow> utf8Row(uint64_t idLo, const std::string &text,
                                     uint64_t hashSalt = 0) {
    auto r = std::make_shared<TerminalRow>();
    r->id = RowId{idLo, 0xabc};
    r->ascii_1to1 = false;
    r->text = text;
    uint64_t h = 0xcbf29ce484222325ull ^ hashSalt;
    for (size_t i = 0; i < text.size();) {
        const auto c = static_cast<unsigned char>(text[i]);
        uint32_t cp = c;
        size_t len = 1;
        if ((c & 0xE0) == 0xC0 && i + 1 < text.size()) {
            cp = ((c & 0x1Fu) << 6) | (static_cast<unsigned char>(text[i + 1]) & 0x3Fu);
            len = 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < text.size()) {
            cp = ((c & 0x0Fu) << 12) | ((static_cast<unsigned char>(text[i + 1]) & 0x3Fu) << 6) |
                 (static_cast<unsigned char>(text[i + 2]) & 0x3Fu);
            len = 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < text.size()) {
            cp = ((c & 0x07u) << 18) | ((static_cast<unsigned char>(text[i + 1]) & 0x3Fu) << 12) |
                 ((static_cast<unsigned char>(text[i + 2]) & 0x3Fu) << 6) |
                 (static_cast<unsigned char>(text[i + 3]) & 0x3Fu);
            len = 4;
        }
        for (size_t k = 0; k < len; ++k) {
            h ^= static_cast<unsigned char>(text[i + k]);
            h *= 1099511628211ull;
        }
        const bool wide = (cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF) ||
                          (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF) ||
                          (cp >= 0xFF00 && cp <= 0xFF60);
        RenderedCell cell;
        cell.grapheme = Grapheme{cp};
        cell.width = wide ? 2 : 1;
        cell.fg = {0xd4, 0xd4, 0xd4};
        if (wide) cell.flags.set(CellFlags::Wide);
        r->cells.push_back(cell);
        if (wide) {
            RenderedCell tail;
            tail.flags.set(CellFlags::WideSpacerTail);
            r->cells.push_back(tail);
        }
        i += len;
    }
    r->content_hash = h;
    return r;
}

TerminalSnapshot makeSnap(int cols, std::vector<std::string> lines, const std::string &pwd = {}) {
    TerminalSnapshot s;
    s.cols = static_cast<uint16_t>(cols);
    s.rows = static_cast<uint16_t>(lines.size());
    s.fg = {0xd4, 0xd4, 0xd4};
    s.bg = {0x19, 0x15, 0x15};
    s.pwd = pwd;
    for (size_t i = 0; i < lines.size(); ++i) s.screen_rows.push_back(asciiRow(i + 1, lines[i]));
    return s;
}

// ---- ShellIntegration ----

void testShellIntegration() {
    using ShellIntegration::allShells;
    using ShellIntegration::applyToLaunch;
    using ShellIntegration::applyZshEnv;
    using ShellIntegration::configuredMarks;
    using ShellIntegration::defaultDataDir;
    using ShellIntegration::id;
    using ShellIntegration::isConfigured;
    using ShellIntegration::label;
    using ShellIntegration::Launch;
    using ShellIntegration::launch;
    using ShellIntegration::of;
    using ShellIntegration::readsFile;
    using ShellIntegration::scriptFile;
    using ShellIntegration::settingKey;
    using ShellIntegration::Shell;
    using ShellIntegration::shellIntegrationDir;
    using ShellIntegration::wslenv;
    using ShellIntegration::zshDotDir;
    using ShellIntegration::zshScriptFile;
    check(of("/bin/bash") == Shell::GitBash, "Shell::of(/bin/bash) → GitBash");
    check(of("C:\\Windows\\System32\\bash.exe") == Shell::Wsl,
          "Shell::of(System32\\bash.exe) → Wsl");
    check(of("/usr/bin/pwsh") == Shell::Pwsh && of("powershell.exe") == Shell::PowerShell &&
              of("cmd.exe") == Shell::Cmd && of("wsl.exe") == Shell::Wsl,
          "Shell::of 5 壳识别");
    check(of("/bin/zsh") == Shell::Zsh && of("/usr/local/bin/zsh") == Shell::Zsh,
          "Shell::of(/bin/zsh) → Zsh");
    check(!of("/usr/bin/fish") && !of("nu"), "Shell::of 未知/Nushell 不处理");
    check(id(Shell::Pwsh) == "pwsh" && id(Shell::GitBash) == "gitbash" && id(Shell::Wsl) == "wsl" &&
              id(Shell::Zsh) == "zsh" && label(Shell::Cmd) == "cmd" && label(Shell::Zsh) == "zsh",
          "Shell id / label");
    check(allShells().size() == 6 && readsFile(Shell::GitBash) && readsFile(Shell::Wsl) &&
              !readsFile(Shell::Cmd) && !readsFile(Shell::Zsh),
          "allShells / readsFile");

    QTemporaryDir tmp;
    check(tmp.isValid(), "临时目录创建");
    const QString dir = tmp.path();

    auto cmdLaunch = launch(Shell::Cmd, "cmd.exe", dir);
    check(cmdLaunch && cmdLaunch->command == "cmd.exe" && cmdLaunch->args.size() == 3 &&
              cmdLaunch->args[0] == "/S" && cmdLaunch->args[1] == "/K" &&
              cmdLaunch->args[2].contains("133;A") && cmdLaunch->args[2].contains("PROMPT"),
          "Cmd launch /S /K prompt marks");

    auto pwshLaunch = launch(Shell::Pwsh, "pwsh.exe", dir);
    check(pwshLaunch && pwshLaunch->args.size() == 3 && pwshLaunch->args[0] == "-NoExit" &&
              pwshLaunch->args[1] == "-EncodedCommand",
          "Pwsh launch -NoExit -EncodedCommand");
    if (pwshLaunch) {
        const QByteArray raw = QByteArray::fromBase64(pwshLaunch->args[2].toLatin1());
        QString decoded;
        for (int i = 0; i + 1 < raw.size(); i += 2) {
            const ushort ch = static_cast<ushort>(
                static_cast<unsigned>(static_cast<unsigned char>(raw[i])) |
                (static_cast<unsigned>(static_cast<unsigned char>(raw[i + 1])) << 8));
            decoded += QChar(ch);
        }
        check(decoded.contains("133;") && decoded.contains("PSConsoleHostReadLine"),
              "Pwsh EncodedCommand UTF-16LE 可解码回脚本");
    }

    // scriptFile：首次写、幂等、内容漂移重写、LF
    auto script = scriptFile(dir);
    check(script.has_value(), "scriptFile 写出成功");
    if (script) {
        QFile f(*script);
        check(f.open(QIODevice::ReadOnly), "bash.sh 可读");
        const QByteArray first = f.readAll();
        f.close();
        check(first.contains("PROMPT_COMMAND") && first.contains("133;A") && !first.contains('\r'),
              "bash.sh 含 marks 且为 LF");
    }
    if (script) {
        QFile f(*script);
        check(f.open(QIODevice::WriteOnly | QIODevice::Truncate), "scriptFile 覆盖写打开");
        f.write("junk");
        f.close();
        auto again = scriptFile(dir);
        check(again.has_value() && QFile(*again).size() > 10, "scriptFile 漂移重写");
        QFile f2(again.value_or(QString{}));
        check(f2.open(QIODevice::ReadOnly), "漂移后脚本可读");
        check(!f2.readAll().contains("junk"), "漂移后内容恢复");
    }
    // 写失败：目录路径本身是文件
    {
        QFile blocker(dir + "/blocker");
        check(blocker.open(QIODevice::WriteOnly), "blocker 打开");
        blocker.write("x");
        blocker.close();
        check(!scriptFile(dir + "/blocker/sub").has_value(), "scriptFile 写失败返回 nullopt");
    }

    auto gitBash = launch(Shell::GitBash, "/bin/bash", dir);
    check(gitBash && gitBash->args.size() == 2 && gitBash->args[0] == "--init-file" &&
              gitBash->args[1] == dir + "/bash.sh",
          "Git Bash --init-file 路径");

    const QString quoteDir = dir + "/q'uote";
    auto wsl = launch(Shell::Wsl, "C:\\Windows\\System32\\bash.exe", quoteDir);
    check(wsl && wsl->command == "wsl.exe" && wsl->args.size() == 4 && wsl->args[0] == "-e" &&
              wsl->args[1] == "sh" && wsl->args[2] == "-c" && wsl->args[3].contains("wslpath -u") &&
              wsl->args[3].contains("'\\''"),
          "WSL launch bash.exe→wsl.exe + 单引号转义");
    auto wsl2 = launch(Shell::Wsl, "/usr/bin/wsl.exe", dir);
    check(wsl2 && wsl2->command == "/usr/bin/wsl.exe", "WSL 保留非 bash.exe 程序名");

    // zsh：prompt-redraw 集成常开，经由 ZDOTDIR 链式包装 .zshenv/.zprofile/.zshrc/.zlogin
    auto zshLaunch = launch(Shell::Zsh, "/bin/zsh", dir);
    check(zshLaunch && zshLaunch->command == "/bin/zsh" && zshLaunch->args == QStringList{"-l"},
          "Zsh launch 保留程序并带 -l");
    const QString zshEnvFile = zshDotDir(dir) + "/.zshenv";
    const QString zshProfileFile = zshDotDir(dir) + "/.zprofile";
    const QString zshRcFile = zshDotDir(dir) + "/.zshrc";
    const QString zshLoginFile = zshDotDir(dir) + "/.zlogin";
    {
        QFile f(zshEnvFile);
        check(f.open(QIODevice::ReadOnly), "zsh .zshenv 可读");
        const QByteArray body = f.readAll();
        check(body.contains("STEER_ZSH_ZDOTDIR") &&
                  body.contains("STEER_ZSH_ZDOTDIR=\"$ZDOTDIR\"") && body.contains(".zshenv") &&
                  !body.contains('\r'),
              "zsh .zshenv 链入用户启动文件并传播最终 ZDOTDIR 且为 LF");
    }
    {
        QFile f(zshProfileFile);
        check(f.open(QIODevice::ReadOnly), "zsh .zprofile 可读");
        const QByteArray body = f.readAll();
        check(body.contains(".zprofile") && body.contains("ZDOTDIR") &&
                  body.contains("STEER_ZSH_ZDOTDIR") && !body.contains('\r'),
              "zsh .zprofile 转发用户 profile 并传播 ZDOTDIR 且为 LF");
    }
    {
        QFile f(zshRcFile);
        check(f.open(QIODevice::ReadOnly), "zsh .zshrc 可读");
        const QByteArray body = f.readAll();
        check(body.contains("133;A;redraw=1") && body.contains("133;B") && body.contains("133;C") &&
                  body.contains("133;A;redraw=0;k=c") && body.contains("STEER_ZSH_MARKS") &&
                  body.contains("${precmd_functions[@]:#_steer_precmd_wrap}") &&
                  body.contains("_steer_install_hooks") && body.contains(".zshrc") &&
                  !body.contains('\r'),
              "zsh .zshrc 链入用户配置并含 prompt-redraw 标记与 KSH_ARRAYS 安全重排且为 LF");
    }
    {
        QFile f(zshLoginFile);
        check(f.open(QIODevice::ReadOnly), "zsh .zlogin 可读");
        const QByteArray body = f.readAll();
        check(body.contains(".zlogin") && body.contains("_steer_install_hooks") &&
                  body.contains("STEER_ZSH_ZDOTDIR") && !body.contains('\r'),
              "zsh .zlogin 链入用户登录文件并幂等重装 hooks 且为 LF");
    }
    {
        for (const QString &file : {zshEnvFile, zshProfileFile, zshRcFile, zshLoginFile}) {
            QFile f(file);
            if (f.open(QIODevice::WriteOnly | QIODevice::Truncate)) f.write("junk");
            f.close();
        }
        const auto rewritten = zshScriptFile(dir);
        bool restored = rewritten.has_value();
        if (restored) {
            for (const QString &file :
                 {rewritten.value(), zshProfileFile, zshRcFile, zshLoginFile}) {
                QFile f(file);
                if (!f.open(QIODevice::ReadOnly) || f.readAll().contains("junk")) {
                    restored = false;
                }
            }
        }
        check(restored, "zsh 包装脚本漂移重写");
    }
    {
        QMap<QString, QString> env;
        env.insert(QStringLiteral("ZDOTDIR"), QStringLiteral("/home/u/.config/zsh"));
        applyZshEnv(&env, dir, false);
        check(env.value(QStringLiteral("ZDOTDIR")) == zshDotDir(dir) &&
                  env.value(QStringLiteral("STEER_ZSH_ZDOTDIR")) ==
                      QStringLiteral("/home/u/.config/zsh") &&
                  !env.contains(QStringLiteral("STEER_ZSH_MARKS")),
              "applyZshEnv 保存原 ZDOTDIR 且默认不发命令 marks");
        applyZshEnv(&env, dir, true);
        check(env.value(QStringLiteral("STEER_ZSH_MARKS")) == QStringLiteral("1"),
              "applyZshEnv commandMarks=1 设置 STEER_ZSH_MARKS");
        QMap<QString, QString> bare;
        applyZshEnv(&bare, dir, false);
        check(!bare.contains(QStringLiteral("STEER_ZSH_ZDOTDIR")) &&
                  bare.value(QStringLiteral("ZDOTDIR")) == zshDotDir(dir),
              "applyZshEnv 原环境无 ZDOTDIR 时不虚构 STEER_ZSH_ZDOTDIR");
    }

    check(wslenv("") == "COLORTERM", "wslenv 空 → COLORTERM");
    check(wslenv("FOO") == "FOO:COLORTERM", "wslenv 追加");
    check(wslenv("COLORTERM:FOO") == "COLORTERM:FOO", "wslenv 去重");
    check(wslenv("FOO:COLORTERM/u") == "FOO:COLORTERM/u", "wslenv 已含带 flags 项");

    // 设置读取
    const QString oldRoot = qEnvironmentVariable("STEER_STATE_ROOT");
    const QString stateDir = dir + "/state";
    QDir().mkpath(stateDir);
    qputenv("STEER_STATE_ROOT", stateDir.toUtf8());
    {
        QJsonObject terminal;
        terminal.insert("marks", QJsonArray{"pwsh", "gitbash", "zsh"});
        QJsonObject root;
        root.insert("terminal", terminal);
        QFile f(stateDir + "/settings.json");
        check(f.open(QIODevice::WriteOnly | QIODevice::Truncate), "settings.json 写打开");
        f.write(QJsonDocument(root).toJson());
        f.close();
    }
    const auto configured = configuredMarks();
    check(configured.size() == 3 && configured[0] == Shell::Pwsh &&
              configured[1] == Shell::GitBash && configured[2] == Shell::Zsh,
          "configuredMarks 读 terminal.marks");
    check(isConfigured(stateDir + "/settings.json", Shell::Pwsh) &&
              isConfigured(stateDir + "/settings.json", Shell::Zsh) &&
              !isConfigured(stateDir + "/settings.json", Shell::Cmd),
          "isConfigured 单壳判断");
    QString prog = "/bin/bash";
    QStringList args;
    check(applyToLaunch(&prog, &args, dir, configured), "applyToLaunch 命中标记重写 argv");
    check(args.size() == 2 && args[0] == "--init-file", "applyToLaunch 注入 --init-file");
    QString prog2 = "/bin/bash";
    QStringList args2{"-l"};
    check(!applyToLaunch(&prog2, &args2, dir, configured), "applyToLaunch 已有 args 不重写");
    QString prog3 = "/usr/bin/fish";
    QStringList args3;
    check(!applyToLaunch(&prog3, &args3, dir, configured), "applyToLaunch 未配置 shell 不改写");
    QString zprog = "/bin/zsh";
    QStringList zargs;
#if defined(Q_OS_WIN)
    check(!applyToLaunch(&zprog, &zargs, dir, {}), "Windows 不注入 zsh（ZDOTDIR 路径未适配）");
#else
    check(applyToLaunch(&zprog, &zargs, dir, {}), "applyToLaunch zsh 不依赖 marks 常开");
    check(zargs == QStringList{"-l"}, "applyToLaunch zsh 注入 -l");
#endif
    if (oldRoot.isEmpty())
        qunsetenv("STEER_STATE_ROOT");
    else
        qputenv("STEER_STATE_ROOT", oldRoot.toUtf8());
}

// ---- TerminalUx ----

void testUx() {
    using TerminalUx::buildContextMenu;
    using TerminalUx::ContextAction;
    using TerminalUx::ContextMenuItem;
    using TerminalUx::CursorBlink;
    using TerminalUx::FindBar;
    using TerminalUx::markColor;
    using TerminalUx::markLabel;
    using TerminalUx::PasteGuard;
    using TerminalUx::PasteJudge;
    using TerminalUx::PastePreview;
    using TerminalUx::RgbColor;
    using TerminalUx::ScrollbarGeometry;
    using TerminalUx::scrollbarGeometry;
    using TerminalUx::scrollbarThumbY;
    using TerminalUx::scrollRowForPointer;
    using TerminalUx::shouldShowContextMenu;
    using TerminalUx::took;
    using D = PasteJudge::Decision;
    auto judged = [](const std::string &t, bool b) { return PasteGuard::judge(t, b); };

    check(PasteGuard::withoutLastBreak("a\n") == "a" &&
              PasteGuard::withoutLastBreak("a\r\n") == "a" &&
              PasteGuard::withoutLastBreak("a\n\n") == "a\n" &&
              PasteGuard::withoutLastBreak("abc") == "abc",
          "withoutLastBreak 剥一个尾换行");
    {
        auto j = judged("hello", false);
        check(j.decision == D::Send && j.text == "hello", "粘贴判定：单行直接发");
        j = judged("cmd\n", false);
        check(j.decision == D::Send && j.text == "cmd", "粘贴判定：单行尾换行剥掉后直接发");
        j = judged("cmd\n", true);
        check(j.decision == D::Send && j.text == "cmd\n", "粘贴判定：bracketed 单行尾换行原样发");
        j = judged("a\nb\n", false);
        check(j.decision == D::Ask && j.text == "a\nb",
              "粘贴判定：多行未 bracketed 询问并去尾换行");
        j = judged("a\nb\n", true);
        check(j.decision == D::Send && j.text == "a\nb\n", "粘贴判定：bracketed 多行直接发");
        j = judged("a\x01b", false);
        check(j.decision == D::Ask, "粘贴判定：控制符未 bracketed 询问");
        j = judged("a\x01b", true);
        check(j.decision == D::Send, "粘贴判定：bracketed 控制符直接发");
        j = judged("a\x1b[201~b", false);
        check(j.decision == D::Ask && j.text == "a\x1b[201~b", "粘贴判定：含 ESC[201~ 必询问");
        j = judged("a\x1b[201~b\n", false);
        check(j.decision == D::Ask && j.text == "a\x1b[201~b", "粘贴判定：含终止符去尾换行");
    }
    {
        std::string text;
        for (int i = 0; i < 10; ++i) text += "line" + std::to_string(i) + "\n";
        auto p = PasteGuard::preview(text);
        check(p.lines.size() == 8 && p.totalLines == 10 && p.moreLines && !p.truncatedLine,
              "粘贴预览：8 行截断 + moreLines");
        std::string longLine(130, 'a');
        longLine += "\n";
        auto lp = PasteGuard::preview(longLine);
        check(lp.lines.size() == 1 && lp.truncatedLine && lp.lines[0].contains("\xE2\x80\xA6"),
              "粘贴预览：超 120 字符截断加省略号");
        auto cp = PasteGuard::preview(std::string("a\t\x01\n"));
        check(cp.lines.size() == 1 && cp.lines[0].starts_with("a ") &&
                  cp.lines[0].contains("\xE2\x90\x81"),
              "粘贴预览：tab 展空格、控制符可视化");
    }

    check(!FindBar::prefillQuery(std::nullopt).has_value() &&
              !FindBar::prefillQuery(std::optional<std::string>("")).has_value(),
          "FindBar prefill：空不预填");
    check(FindBar::prefillQuery(std::optional<std::string>("hello")) ==
              std::optional<std::string>("hello"),
          "FindBar prefill：单行短选区预填");
    check(!FindBar::prefillQuery(std::optional<std::string>("a\nb")).has_value() &&
              !FindBar::prefillQuery(std::optional<std::string>(std::string(201, 'x'))).has_value(),
          "FindBar prefill：多行/超 200 不预填");
    {
        FindView f;
        f.total = 5;
        check(FindBar::countText(&f) == "0/5", "FindBar count 无 selected");
        f.selected = 2;
        check(FindBar::countText(&f) == "3/5", "FindBar count selected+1/total");
        check(FindBar::countText(nullptr).empty(), "FindBar count 空");
    }
    check(FindBar::openAllowed(false, false, true) && FindBar::openAllowed(true, true, true) &&
              !FindBar::openAllowed(true, false, true) && !FindBar::openAllowed(false, true, false),
          "FindBar openAllowed：alt-screen 需 Shift，无 primary 禁");

    const auto menu = buildContextMenu(false);
    check(menu.size() == 5 && menu[0].id == "copy" && menu[1].id == "paste" &&
              menu[2].id == "select-all" && menu[3].id == "find" && menu[4].id == "clear",
          "右键菜单 5 项顺序");
    check(!menu[0].enabled && menu[1].enabled && menu[2].enabled && menu[3].enabled &&
              menu[4].enabled && menu[3].separatorBefore && menu[4].separatorBefore,
          "右键菜单 enabled/separator 语义");
    const auto menuSel = buildContextMenu(true);
    check(menuSel[0].enabled, "右键菜单有选区 Copy enabled");
    check(shouldShowContextMenu(false, false) && shouldShowContextMenu(true, true) &&
              !shouldShowContextMenu(true, false),
          "右键菜单触发：非 tracking 或 Shift tracking");

    {
        ScrollbarSnapshot sb;
        sb.total = 100;
        sb.len = 20;
        sb.offset = 40;
        const auto g = scrollbarGeometry(sb, 10, 20, 8, 200);
        check(g.visible && g.thumbHeight == 40.0 && g.thumbY == 80.0 && g.maxRow == 80.0 &&
                  g.thumbWidth == 4.0 && g.thumbX == 12.0,
              "滚动条几何：thumb 高/位置/轨道");
        check(scrollRowForPointer(g, 20.0) == 0.0 && scrollRowForPointer(g, 200.0 - 20.0) == 80.0,
              "滚动条：指针映射到行");
        sb.total = 20;
        sb.len = 20;
        check(!scrollbarGeometry(sb, 0, 0, 8, 200).visible, "滚动条：total==len 隐藏");
    }
    {
        CursorBlink b;
        b.restart(1000);
        check(b.isLit(1000) && b.isLit(1499) && !b.isLit(1500) && b.isLit(2000),
              "CursorBlink：半周期 500ms 相位");
        check(b.nextEdgeMs(1200) == std::optional<uint64_t>(1500) &&
                  b.nextEdgeMs(1600) == std::optional<uint64_t>(2000),
              "CursorBlink nextEdge");
        check(!b.resting(60999) && b.resting(61000) && b.isLit(70000), "CursorBlink：60s 闲置常亮");
        check(!b.nextEdgeMs(61000).has_value(), "CursorBlink：resting 无下一跳");
        CursorBlink shortIdle;
        shortIdle.setIdleMs(700);
        shortIdle.restart(1000);
        check(!shortIdle.resting(1699) && shortIdle.resting(1700) && shortIdle.isLit(1700) &&
                  shortIdle.nextEdgeMs(1699) == std::optional<uint64_t>(1700) &&
                  !shortIdle.nextEdgeMs(1700).has_value(),
              "CursorBlink：自定义闲置阈值生效");
    }
    check(took(340) == "340 ms" && took(2400) == "2.4 s" && took(185000) == "3 min 5 s",
          "took 文案格式化");
    {
        CommandMark m;
        m.exit = 0;
        m.ms = 340;
        check(markLabel(m) == "Exit 0 \xC2\xB7 340 ms", "markLabel exit 0");
        check(markColor(m).r == 0x2e && markColor(m).g == 0x9e, "markColor success");
        m.exit = 130;
        check(markLabel(m) == "Exit 130 \xC2\xB7 340 ms", "markLabel exit 130");
        check(markColor(m).r == 0xd9 && markColor(m).g == 0x38, "markColor danger");
        m.exit.reset();
        check(markLabel(m) == "Finished \xC2\xB7 340 ms", "markLabel finished");
        check(markColor(m).r == 0x8b, "markColor muted");
    }
}

// ---- TerminalLinks ----

void testLinks() {
    using TerminalLinks::at;
    using TerminalLinks::cellIsPlainStop;
    using TerminalLinks::formatOsc8Target;
    using TerminalLinks::HoverSpanCache;
    using TerminalLinks::isHttpWithCredentials;
    using TerminalLinks::isLocalOsc7Host;
    using TerminalLinks::isRawUncHref;
    using TerminalLinks::isTokenStop;
    using TerminalLinks::isUrlAt;
    using TerminalLinks::looksLikePath;
    using TerminalLinks::osc8NeedsConfirm;
    using TerminalLinks::osc8VisibleText;
    using TerminalLinks::ParsedFile;
    using TerminalLinks::parseFile;
    using TerminalLinks::percentDecode;
    using TerminalLinks::resolveFilePath;
    using TerminalLinks::shellFolder;
    using TerminalLinks::span;
    using TerminalLinks::urlSlice;
    check(isTokenStop(' ') && isTokenStop('\t') && isTokenStop('"') && isTokenStop('|') &&
              !isTokenStop('a') && !isTokenStop('/') && !isTokenStop(':') && isTokenStop(0x3000),
          "isTokenStop");
    check(looksLikePath("src/a.rs") && looksLikePath("a.rs") && looksLikePath("dir\\file") &&
              !looksLikePath("https://example.com") && !looksLikePath("plainword") &&
              !looksLikePath("1.2"),
          "looksLikePath");

    auto u = urlSlice("https://example.com/foo).");
    check(u && u->second == "https://example.com/foo", "urlSlice 剥尾 ) 与 .");
    u = urlSlice("see https://en.wikipedia.org/wiki/Foo_(bar),");
    check(u && u->second == "https://en.wikipedia.org/wiki/Foo_(bar)", "urlSlice 保留配对括号");
    u = urlSlice("http://localhost:8080/x?a=1&b=2");
    check(u && u->second == "http://localhost:8080/x?a=1&b=2", "urlSlice 保留 query");
    check(!urlSlice("ftp://example.com/x").has_value() && !urlSlice("plain").has_value(),
          "urlSlice 仅 http/https/file");

    auto f = parseFile("src/a.rs:12:5", "");
    check(f && f->path == "src/a.rs" && f->line == 12, "parseFile path:line:col");
    f = parseFile("app.py:12", "");
    check(f && f->path == "app.py" && f->line == 12, "parseFile path:line");
    f = parseFile("src\\a.ts(12,5)", "");
    check(f && f->path == "src\\a.ts" && f->line == 12, "parseFile path(line,col)");
    f = parseFile("File", " \"a.py\", line 9");
    check(f && f->path == "a.py" && f->line == 9, "parseFile File \"x\", line 9");
    f = parseFile("a.py", "\", line 9");
    check(f && f->path == "a.py" && f->line == 9, "parseFile 尾引号后 line N");
    f = parseFile("./README.md,", "");
    check(f && f->path == "./README.md", "parseFile 裸路径剥尾标点");
    check(!parseFile("word", "").has_value(), "parseFile 普通词不误判");

    check(percentDecode("/tmp/a%20b") == "/tmp/a b" && percentDecode("bad%ZZ") == "bad%ZZ",
          "percentDecode");
    check(isLocalOsc7Host("localhost") && isLocalOsc7Host("127.0.0.1") && isLocalOsc7Host("::1") &&
              isLocalOsc7Host("myhost.local", "MYHOST") &&
              !isLocalOsc7Host("remote.example", "myhost"),
          "isLocalOsc7Host");
    {
        TerminalSnapshot s = makeSnap(20, {"x"}, "file://myhost/tmp/a%20b");
        check(shellFolder(s, "/start", true, "myhost") == "/tmp/a b",
              "shellFolder 本机 OSC7 % 解码");
        check(shellFolder(s, "/start", true, "otherhost") == "/start",
              "shellFolder 非本机 host 回退 startedIn");
        TerminalSnapshot s2 = makeSnap(20, {"x"}, "file://localhost/tmp");
        check(shellFolder(s2, "/start", true) == "/tmp", "shellFolder localhost");
        TerminalSnapshot s3 = makeSnap(20, {"x"}, "~relative");
        check(shellFolder(s3, "/start", true) == "~relative", "shellFolder 非 file:// 原样");
        TerminalSnapshot s4 = makeSnap(20, {"x"}, "");
        check(shellFolder(s4, "/start", true) == "/start", "shellFolder 空回退 startedIn");
    }
    {
        LinkTarget t;
        t.kind = LinkTarget::Kind::File;
        t.path = "./src/a.rs";
        t.line = 12;
        check(resolveFilePath(t, "/repo/") == "/repo/src/a.rs:12",
              "resolveFilePath 相对拼接 + line");
        LinkTarget abs;
        abs.kind = LinkTarget::Kind::File;
        abs.path = "/abs/b.rs";
        check(resolveFilePath(abs, "/repo") == "/abs/b.rs", "resolveFilePath 绝对路径");
        LinkTarget win;
        win.kind = LinkTarget::Kind::File;
        win.path = "src\\c.rs";
        check(resolveFilePath(win, "C:/proj") == "C:/proj/src/c.rs", "resolveFilePath 反斜杠归一");
    }
    check(isHttpWithCredentials("https://user:pass@example.com/x") &&
              isHttpWithCredentials("http://user@host") &&
              !isHttpWithCredentials("https://example.com/x") &&
              !isHttpWithCredentials("https://example.com/@me") &&
              !isHttpWithCredentials("file:///a"),
          "isHttpWithCredentials");
    check(isRawUncHref("//server/share") && isRawUncHref("\\\\server\\share") &&
              isRawUncHref("file://server/share") && !isRawUncHref("file:///tmp/a") &&
              !isRawUncHref("https://example.com/x"),
          "isRawUncHref");
    {
        auto d = formatOsc8Target("https://user:pass@sub.example.co.uk:8443/path?q");
        check(d.hasUserinfo && d.hostPrefix == "sub.example." && d.host == "co.uk" &&
                  d.hostSuffix == ":8443",
              "formatOsc8Target 注册域名拆分/用户信息");
        auto idn = formatOsc8Target(
            "https://b\xC3\xBC"
            "cher.example/x");
        check(idn.hasIdn, "formatOsc8Target IDN 标记");
        auto ctrl = formatOsc8Target(
            "https://example.com/a\x01"
            "b");
        check(ctrl.hadUnsafeChars, "formatOsc8Target 控制符标记");
        check(!osc8NeedsConfirm("https://example.com/x", "https://example.com/x"),
              "osc8NeedsConfirm：可见文本==URL 不确认");
        check(osc8NeedsConfirm("click", "https://example.com/x"),
              "osc8NeedsConfirm：文本与目标不一致需确认");
        check(osc8NeedsConfirm("file:///etc/passwd", "file:///etc/passwd"),
              "osc8NeedsConfirm：非 http(s) 需确认");
        check(osc8NeedsConfirm("https://bücher.example/x", "https://bücher.example/x"),
              "osc8NeedsConfirm：IDN 需确认");
        check(osc8NeedsConfirm("https://example.com/x", "https://u:p@example.com/x"),
              "osc8NeedsConfirm：凭据 URL 需确认");
    }
    {
        TerminalSnapshot s = makeSnap(48, {
                                              "go https://example.com/a). next README.md:12 end",
                                              "plain word only",
                                          });
        auto t = at(s, 5, 0);
        check(t && t->kind == LinkTarget::Kind::Url && t->url == "https://example.com/a",
              "links at：URL 括号/尾标点剥离");
        auto fileAt = at(s, 33, 0);
        check(fileAt && fileAt->kind == LinkTarget::Kind::File && fileAt->path == "README.md" &&
                  fileAt->line == 12,
              "links at：文件引用 path:line");
        check(!at(s, 2, 1).has_value(), "links at：普通词无链接");
        check(cellIsPlainStop(s, 5, 1) && !cellIsPlainStop(s, 0, 0), "cellIsPlainStop");
        const auto runs = span(s, 5, 0);
        check(
            !runs.empty() && runs[0].row == 0 && runs[0].startCol == 3 && runs[0].endCol == 3 + 21,
            "links span：URL run 范围");
        check(isUrlAt(s, 5, 0) && !isUrlAt(s, 33, 0), "links isUrlAt URL true / 文件 false");
    }
    {
        // 非 ASCII 前缀（3 字节 prompt 符号）：URL 字节索引与列坐标之间曾整体
        // 右移 2 格，漏掉开头 "ht" 并多覆盖尾部引号。
        TerminalSnapshot s;
        s.cols = 40;
        s.rows = 1;
        s.fg = {0xd4, 0xd4, 0xd4};
        s.bg = {0x19, 0x15, 0x15};
        s.screen_rows.push_back(utf8Row(1, "\xE2\x9D\xAF echo 'https://localhost:8080'"));
        auto t = at(s, 12, 0);
        check(t && t->kind == LinkTarget::Kind::Url && t->url == "https://localhost:8080",
              "links at：非 ASCII prompt 前缀后 URL 识别正确");
        auto runs = span(s, 12, 0);
        check(runs.size() == 1 && runs[0].row == 0 && runs[0].startCol == 8 && runs[0].endCol == 30,
              "links span：非 ASCII prompt 前缀后 URL 列映射不错位");
    }
    {
        // 中文宽字符前缀（每个汉字 3 字节 / 2 列）：逐字节映射覆盖全部列。
        TerminalSnapshot s;
        s.cols = 40;
        s.rows = 1;
        s.fg = {0xd4, 0xd4, 0xd4};
        s.bg = {0x19, 0x15, 0x15};
        s.screen_rows.push_back(utf8Row(2, "\xE6\x9F\xA5\xE7\x9C\x8B https://example.com/a"));
        auto t = at(s, 10, 0);
        check(t && t->kind == LinkTarget::Kind::Url && t->url == "https://example.com/a",
              "links at：中文宽字符前缀后 URL 识别正确");
        auto runs = span(s, 10, 0);
        check(runs.size() == 1 && runs[0].row == 0 && runs[0].startCol == 5 && runs[0].endCol == 26,
              "links span：中文宽字符前缀后 URL 列映射不错位");
    }
    {
        TerminalSnapshot s;
        s.cols = 10;
        s.fg = {0xd4, 0xd4, 0xd4};
        s.bg = {0x19, 0x15, 0x15};
        s.screen_rows.push_back(asciiRow(1, "see https:", 1));
        s.screen_rows[0]->wrapped = true;
        s.screen_rows.push_back(asciiRow(2, "//a.co/x", 2));
        s.rows = 2;
        auto t = at(s, 5, 0);
        check(t && t->kind == LinkTarget::Kind::Url && t->url == "https://a.co/x",
              "links at：跨软换行 URL 拼接");
        auto runs = span(s, 5, 0);
        check(runs.size() >= 2 && runs[0].row == 0 && runs.back().row == 1,
              "links span：跨软换行分段");
    }
    {
        TerminalSnapshot s = makeSnap(30, {"see https://a.co/x now"});
        HoverSpanCache cache;
        auto r1 = cache.spans(s, 8, 0);
        check(!r1.empty() && cache.misses() == 1 && cache.hits() == 0, "HoverSpanCache：首查 miss");
        auto r2 = cache.spans(s, 8, 0);
        check(r2 == r1 && cache.misses() == 1 && cache.hits() == 1, "HoverSpanCache：同 key hit");
        auto rMove = cache.spans(s, 12, 0);
        check(rMove == r1 && cache.misses() == 1 && cache.hits() == 2,
              "HoverSpanCache：同链接横向移动 hit（按逻辑行缓存）");
        check(cache.spans(s, 3, 0).empty() && cache.misses() == 1,
              "HoverSpanCache：plain-stop 廉价拒绝不触发 miss");
        check(cache.isUrlAt(s, 8, 0) && cache.isUrlAt(s, 8, 0), "HoverSpanCache isUrlAt");
        // 行内容变（hash 变）→ key 失效
        auto s2 = s;
        s2.screen_rows[0] = asciiRow(1, "see https://a.co/x now", 99);
        cache.spans(s2, 8, 0);
        check(cache.misses() == 2, "HoverSpanCache：行 hash 变失效");
        check(cache.estimatedBytes() > 0, "HoverSpanCache estimatedBytes");
        cache.reset();
        check(cache.hits() == 0 && cache.misses() == 0, "HoverSpanCache reset");
    }
}

// ---- TerminalRowCache ----

void testRowCache() {
    TerminalSnapshot snap;
    snap.cols = 20;
    snap.rows = 4;
    snap.screen_rows = {asciiRow(1, "row0"), asciiRow(2, "row1"), asciiRow(3, "row2"),
                        asciiRow(4, "row3")};
    RowStyleSig sig;
    sig.styleKey = 7;
    sig.fontEpoch = 1;
    TerminalRowCache cache;

    std::vector<TerminalCellInstance> tiny{TerminalCellInstance{}};
    cache.beginFrame(snap, 10, sig);
    for (size_t i = 0; i < 4; ++i) {
        auto lk = cache.lookup(i, *snap.screen_rows[i]);
        if (lk.tier == TerminalRowCache::Tier::Miss)
            cache.store(i, *snap.screen_rows[i], {},
                        QVector<TerminalCellInstance>(tiny.begin(), tiny.end()));
    }
    cache.endFrame();
    auto st = cache.stats();
    check(st.misses == 4 && st.rebuilds == 4 && st.entries == 4, "RowCache 首帧 4 miss/4 rebuild");

    // Tier0：同快照同 gen 同 sig
    cache.beginFrame(snap, 10, sig);
    bool tier0All = true;
    for (size_t i = 0; i < 4; ++i)
        tier0All =
            tier0All && cache.lookup(i, *snap.screen_rows[i]).tier == TerminalRowCache::Tier::Tier0;
    cache.endFrame();
    check(tier0All && cache.stats().rebuilds == 4, "RowCache Tier0 同帧零重建");

    // Tier1：新 gen 同行身份 → 槽位命中
    cache.beginFrame(snap, 11, sig);
    bool tier1All = true;
    for (size_t i = 0; i < 4; ++i)
        tier1All =
            tier1All && cache.lookup(i, *snap.screen_rows[i]).tier == TerminalRowCache::Tier::Tier1;
    cache.endFrame();
    check(tier1All, "RowCache Tier1 同 gen 变槽位命中");

    // 行 2 hash 变：只重建该行，其余 Tier1
    TerminalSnapshot changed = snap;
    changed.screen_rows[2] = asciiRow(3, "row2", 5);
    cache.beginFrame(changed, 12, sig);
    bool row2Miss = false;
    int tier1Hits = 0;
    for (size_t i = 0; i < 4; ++i) {
        auto lk = cache.lookup(i, *changed.screen_rows[i]);
        if (i == 2) {
            row2Miss = lk.tier == TerminalRowCache::Tier::Miss;
            if (lk.tier == TerminalRowCache::Tier::Miss)
                cache.store(i, *changed.screen_rows[i], {},
                            QVector<TerminalCellInstance>{TerminalCellInstance{}});
        } else if (lk.tier == TerminalRowCache::Tier::Tier1) {
            ++tier1Hits;
        }
    }
    cache.endFrame();
    check(row2Miss && tier1Hits == 3 && cache.stats().rebuilds == 5, "RowCache hash 变只重建该行");

    // Tier2：滚动位移
    {
        TerminalRowCache scrollCache;
        scrollCache.beginFrame(snap, 1, sig);
        for (size_t i = 0; i < 4; ++i)
            scrollCache.store(i, *snap.screen_rows[i], {},
                              QVector<TerminalCellInstance>{TerminalCellInstance{}});
        scrollCache.endFrame();
        TerminalSnapshot scrolled;
        scrolled.cols = 20;
        scrolled.rows = 4;
        scrolled.screen_rows = {snap.screen_rows[1], snap.screen_rows[2], snap.screen_rows[3],
                                asciiRow(5, "new4")};
        scrollCache.beginFrame(scrolled, 2, sig);
        auto h0 = scrollCache.lookup(0, *scrolled.screen_rows[0]);
        auto h1 = scrollCache.lookup(1, *scrolled.screen_rows[1]);
        check(h0.tier == TerminalRowCache::Tier::Tier2 && h1.tier == TerminalRowCache::Tier::Tier2,
              "RowCache Tier2 滚动位移命中");
        // 新行 miss 后 store
        auto h3 = scrollCache.lookup(3, *scrolled.screen_rows[3]);
        check(h3.tier == TerminalRowCache::Tier::Miss, "RowCache 新行 miss");
        scrollCache.store(3, *scrolled.screen_rows[3], {},
                          QVector<TerminalCellInstance>{TerminalCellInstance{}});
        scrollCache.endFrame();
    }

    // 样式变化全失效
    {
        TerminalRowCache styleCache;
        styleCache.beginFrame(snap, 1, sig);
        for (size_t i = 0; i < 4; ++i)
            styleCache.store(i, *snap.screen_rows[i], {},
                             QVector<TerminalCellInstance>{TerminalCellInstance{}});
        styleCache.endFrame();
        RowStyleSig sig2 = sig;
        sig2.fontEpoch = 2;
        styleCache.beginFrame(snap, 1, sig2);
        auto lk = styleCache.lookup(0, *snap.screen_rows[0]);
        check(lk.tier == TerminalRowCache::Tier::Miss && styleCache.stats().entries == 0,
              "RowCache 样式变全清");
        styleCache.endFrame();
    }

    // 尺寸变化：槽位失效但 map 作 Tier3 兜底
    {
        TerminalRowCache dimCache;
        dimCache.beginFrame(snap, 1, sig);
        for (size_t i = 0; i < 4; ++i)
            dimCache.store(i, *snap.screen_rows[i], {},
                           QVector<TerminalCellInstance>{TerminalCellInstance{}});
        dimCache.endFrame();
        TerminalSnapshot resized = snap;
        resized.cols = 30;
        resized.rows = 6;
        dimCache.beginFrame(resized, 2, sig);
        auto lk = dimCache.lookup(0, *resized.screen_rows[0]);
        check(lk.tier == TerminalRowCache::Tier::Tier3, "RowCache 尺寸变走 Tier3 兜底");
        dimCache.endFrame();
    }

    // 槽位裁剪：不在本帧槽位的行丢弃
    {
        TerminalRowCache trimCache;
        trimCache.beginFrame(snap, 1, sig);
        for (size_t i = 0; i < 4; ++i)
            trimCache.store(i, *snap.screen_rows[i], {},
                            QVector<TerminalCellInstance>{TerminalCellInstance{}});
        trimCache.endFrame();
        TerminalSnapshot small = snap;
        small.rows = 2;
        small.screen_rows = {snap.screen_rows[0], snap.screen_rows[1]};
        trimCache.beginFrame(small, 2, sig);
        trimCache.lookup(0, *small.screen_rows[0]);
        trimCache.lookup(1, *small.screen_rows[1]);
        trimCache.endFrame();
        trimCache.trimHiddenRows();
        check(trimCache.stats().entries == 2, "RowCache trimHiddenRows 释放在外行");
    }

    // clearIdleRows / 上限
    {
        TerminalRowCache capCache;
        TerminalSnapshot big;
        big.cols = 10;
        big.rows = 1;
        capCache.beginFrame(big, 1, sig);
        for (int i = 0; i < 1100; ++i) {
            auto r = asciiRow(static_cast<uint64_t>(i) + 1000, "x" + std::to_string(i));
            capCache.store(0, *r, {}, QVector<TerminalCellInstance>{TerminalCellInstance{}});
        }
        capCache.endFrame();
        check(capCache.stats().entries <= TerminalRowCache::kMaxEntries,
              "RowCache 上限淘汰（<=1024）");
        capCache.clearIdleRows();
        check(capCache.stats().entries == 0 && capCache.estimatedBytes() > 0,
              "RowCache clearIdleRows 释放");
    }
}

// ---- InputEncode / Theme / Selection ----

void testCoreAux() {
    const std::string plain = InputEncode::encodePaste(false, "hello\nworld");
    check(!plain.empty() && plain.contains("world"), "InputEncode 非 bracketed 编码");
    const std::string br = InputEncode::encodePaste(true, "hello");
    check(br == "\x1b[200~hello\x1b[201~", "InputEncode bracketed 包裹");
    check(InputEncode::isPasteSafe("hello") && !InputEncode::isPasteSafe("a\nb") &&
              !InputEncode::isPasteSafe("a\x1b[201~b"),
          "InputEncode isPasteSafe 严格检查");

    const Rgb fg{0x12, 0x34, 0x56};
    const Rgb bg{0xab, 0xcd, 0xef};
    const Rgb danger{0xfe, 0x10, 0x20};
    const TerminalTheme light =
        TerminalTheme::fromPal(false, fg, bg, fg, Rgb{1, 2, 3}, Rgb{4, 5, 6}, danger);
    check(!light.dark && light.fg == fg && light.bg == bg && light.selectionAlpha < 0.21f &&
              light.ansiBase[1] == danger && light.ansiBase[9] == danger,
          "Theme fromPal 亮色 + 危险色映射");
    const TerminalTheme dark =
        TerminalTheme::fromPal(true, fg, bg, fg, Rgb{1, 2, 3}, Rgb{4, 5, 6}, danger);
    check(dark.dark && dark.selectionAlpha > 0.24f && dark.ansiBase[1] == danger,
          "Theme fromPal 暗色 alpha 0.25");
    const auto full = terminalFullPalette(dark);
    const auto baseFull = terminalFullPalette(TerminalTheme::opencodeDark());
    bool highSame = true;
    for (size_t i = 16; i < 256; ++i) highSame = highSame && full[i] == baseFull[i];
    check(full[1] == danger && full[15] == dark.ansiBase[15] && highSame,
          "terminalFullPalette 前 16 主题色 + 高位内建默认");

    const auto &bounds = Selection::wordBoundaryCodepoints();
    bool sorted = !bounds.empty();
    for (size_t i = 1; i < bounds.size(); ++i) sorted = sorted && bounds[i] > bounds[i - 1];
    check(sorted && bounds.size() >= 70 &&
              std::find(bounds.begin(), bounds.end(), 0x3002u) != bounds.end() &&
              std::find(bounds.begin(), bounds.end(), 0x3001u) != bounds.end() &&
              std::find(bounds.begin(), bounds.end(), 0x41u) == bounds.end(),
          "Selection 词边界表严格递增且含 CJK 标点");
    check(Selection::escapeHtml("a<b>&\"'") == "a&lt;b&gt;&amp;&quot;&#39;",
          "Selection escapeHtml");
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    testShellIntegration();
    testUx();
    testLinks();
    testRowCache();
    testCoreAux();
    std::printf("ALL SECTIONS DONE\n");
    std::fflush(stdout);
    std::printf("\n%d checks, %d failures\n", g_checks, g_fail);
    return g_fail == 0 ? 0 : 1;
}
