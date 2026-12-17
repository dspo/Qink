// conformance_test：终端一致性驱动（docs/terminal-architecture.md §12）
//
// 把业界标准的终端行为测试套件当**普通终端程序**跑在产品同款
// Pty + TerminalSession 上——它推转义序列、发设备查询，终端按真实协议
// 应答，过的每一项就是产品的真实行为，不是对内核的单独测试：
//   * esctest2（Ghostty 官方同款，ThomasDickey/esctest2，pin + sha256 由
//     script/conformance.mjs 管理下载缓存）：567 项 VT 行为断言，依赖的
//     设备查询（CSI 18 t / DA / DECRQCRA / CSI 8 t）全部经 TerminalSession
//     的 WRITE_PTY 接线应答（session_test 第 4 条已验证的同一条链路）；
//   * ucs-detect（jquast/ucs-detect）：宽字符 / emoji 宽度测量，record-only
//     ——结果只进 evidence，从不拦门禁；本机没有该工具时打印跳过提示。
//
// 本可执行只负责「跑完并打机器可读标记」，计分（基线切分 / P0 门禁 /
// evidence JSON）归 script/conformance.mjs：
//   ./build/conformance_test esctest   # 需环境变量 STEER_ESCTEST_DIR
//   ./build/conformance_test ucs       # 可无 ucs-detect（打印 SKIPPED）
// 退出码：0 = 跑完并打全标记；2 = 框架失败（缺目录 / 无 summary / 无结果）；
// 3 = 全局看门狗超时。
//
// 纯控制台 QCoreApplication，绝不打开 GUI；Unix 路径（PTY + sh），非 Unix
// 平台打印跳过（vendored ghostty-vt 切片与 ConPTY TERM 语义都不支持 v1 口径）。
#include <QCoreApplication>
#include <QDateTime>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QProcessEnvironment>
#include <QStandardPaths>
#include <QThread>
#include <QTimer>
#include <cstdio>
#include <optional>

#include "Pty.h"
#include "TerminalSession.h"

namespace {

constexpr int kGlobalWatchdogMs = 15 * 60 * 1000;
// 结果文件轮询上限：esctest/ucs-detect 在「最后一批可见字节」与「退出」
// 之间才落 summary/JSON（逐行 flush 的报告文件滞后于进程退出观测），
// 与 nsh-pi 同款：退出后再重读文件片刻。跑套件本身另有 esctest 自身的
// --timeout 每查询应答时限（0.3s，真 PTY 往返比官方 in-process pty 慢）。
constexpr int kPollLimitMs = 12 * 60 * 1000;
constexpr int kPollIntervalMs = 200;

// esctest 的固定参数（与 nsh-pi 同款口径）：按 xterm 语义对账；checksum
// 与 reverse-wrap 的 411 是 esctest 自带的 xterm 基线编号。
constexpr const char *kEsctestArgs[] = {
    "--expected-terminal=xterm",
    "--xterm-checksum=411",
    "--xterm-reverse-wrap=411",
};
// 每查询应答时限：本地 0.3s（nsh-pi 同款，真 PTY 往返比官方 in-process pty
// 慢，比上游默认 1.0 紧——114 个基线失败靠超时推进，紧时钟是跑全量的速度
// 前提）；共享 runner（CI 口径）经 STEER_ESCTEST_TIMEOUT 放宽到 1.0，
// 避免 P0 类被偶发慢拍误伤红

// ucs-detect 的固定上限（Ghostty test/ucs-detect.sh 同款）；2.3+ 的
// --limit-words 已更名 --limit-graphemes
constexpr const char *kUcsDetectArgs =
    "--limit-codepoints=5000 --limit-graphemes=5000 --limit-errors=1000"
    " --stream=stderr";

void out(const QString &text) {
    std::fprintf(stdout, "%s\n", text.toUtf8().constData());
    std::fflush(stdout);
}

// ---- esctest 报告解析（口径与 nsh-pi 一致，.mjs 有交叉校验兜底）----

// 尾行 `*** 411 tests passed, 42 known bugs, 114 TESTS FAILED ***`：
// 三段计数各自带单复数（无失败时小写 failed），只认数字
struct EsctestSummary {
    qint64 passed = 0;
    qint64 known = 0;
    qint64 failed = 0;
};

bool parseCount(const QString &part, qint64 &value) {
    // 段前有空格（"…, 42 known bugs"）：先 trim 再取首词，
    // 等价 nsh-pi 的 split_whitespace().next()
    const QString token = part.trimmed().section(QLatin1Char(' '), 0, 0);
    bool ok = false;
    const qint64 parsed = token.toLongLong(&ok);
    if (!ok) return false;
    value = parsed;
    return true;
}

std::optional<EsctestSummary> parseSummary(const QString &log) {
    const QStringList lines = log.split(QLatin1Char('\n'));
    for (const QString &line : lines) {
        if (!line.contains(QLatin1String("***")) || !line.contains(QLatin1String("passed,")))
            continue;
        QString inner = line;
        inner.remove(QLatin1Char('*'));
        inner = inner.trimmed();
        const QStringList parts = inner.split(QLatin1Char(','));
        if (parts.size() != 3) return std::nullopt;
        EsctestSummary summary;
        if (!parseCount(parts.at(0), summary.passed) || !parseCount(parts.at(1), summary.known) ||
            !parseCount(parts.at(2), summary.failed))
            continue;  // 形似而非是（调试行等），继续扫下一行
        return summary;
    }
    return std::nullopt;
}

// `Failing tests:` 之后、形如 SomeClass.test_Some_Case 的行（每项一行；
// 该标记之后的 per-op 调试行不含 .test_，天然滤除）
QStringList failingNames(const QString &log) {
    QStringList names;
    bool inList = false;
    for (const QString &line : log.split(QLatin1Char('\n'))) {
        const QString trimmed = line.trimmed();
        if (trimmed == QLatin1String("Failing tests:")) {
            inList = true;
        } else if (inList && trimmed.contains(QLatin1String(".test_"))) {
            names.append(trimmed);
        }
    }
    return names;
}

// 读文件到 QString（整读；报告文件几 MB 量级，一次性读完即走）
QString readFileBounded(const QString &path) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) return {};
    return QString::fromUtf8(file.readAll());
}

// 轮询结果文件直到 accept（默认每 200ms 一拍，上限 kPollLimitMs）。
// accept 返回 true 即回调完整内容
template <typename Accept>
std::optional<QString> pollFile(const QString &path, Accept accept) {
    QElapsedTimer elapsed;
    elapsed.start();
    for (;;) {
        QString content = readFileBounded(path);
        if (accept(content)) return content;
        if (elapsed.elapsed() > kPollLimitMs) return std::nullopt;
        QCoreApplication::processEvents(QEventLoop::AllEvents, kPollIntervalMs);
        QThread::msleep(kPollIntervalMs);
    }
}

// 路径作单个 shell 词（ucs-detect 经 sh -c 起，路径可能含空格）
QString shellQuoted(const QString &path) {
    QString quoted = path;
    quoted.replace(QLatin1Char('\''), QLatin1String("'\\''"));
    return QLatin1Char('\'') + quoted + QLatin1Char('\'');
}

QString tempPathFor(const char *stem) {
    return QDir::tempPath() + QLatin1String("/steer-") + QLatin1String(stem) + QLatin1Char('-') +
           QString::number(QCoreApplication::applicationPid());
}

// ucs-detect 定位（nsh-pi 同款顺序）：显式 env → PATH → 用户 pip 安装点
QString locateUcsDetect() {
    const QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    QString given = env.value(QStringLiteral("STEER_UCS_DETECT"));
    if (!given.isEmpty() && QFileInfo::exists(given)) return given;
    QString fromPath = QStandardPaths::findExecutable(QStringLiteral("ucs-detect"));
    if (!fromPath.isEmpty()) return fromPath;
    const QString home = QDir::homePath();
    const QStringList candidates = {
        home + QLatin1String("/.local/bin/ucs-detect"),
    };
    for (const QString &candidate : candidates) {
        if (QFileInfo::exists(candidate)) return candidate;
    }
    const QDir pythonDir(home + QLatin1String("/Library/Python"));
    const QStringList versions = pythonDir.entryList(QDir::Dirs | QDir::NoDotAndDotDot);
    for (const QString &version : versions) {
        const QString candidate = pythonDir.filePath(version) + QLatin1String("/bin/ucs-detect");
        if (QFileInfo::exists(candidate)) return candidate;
    }
    return {};
}

QString findPython3() {
    const QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    QString override_ = env.value(QStringLiteral("STEER_CONFORMANCE_PYTHON"));
    if (!override_.isEmpty() && QFileInfo::exists(override_)) return override_;
    // posix_spawn 不做 PATH 搜索（PtyPosix 直接 exec 绝对路径），
    // 这里必须解析出绝对路径
    return QStandardPaths::findExecutable(QStringLiteral("python3"));
}

// ---- 会话驱动：起真程序、等退出（两端共用）----

// 跑 argv 于全新 TerminalSession（与产品同一构造路径：80x25，显式 args =
// 同步起 + 继承环境，TERM/COLORTERM 由 Pty 注入盖写）。返回 true = 程序
// 在时限内自然退出；false = 启动失败或超时（framework failure）
bool runInSession(const QStringList &argv, const QString &cwd, qint64 *exitCode) {
    TerminalSession *session = new TerminalSession(nullptr);
    bool failedSeen = false;
    QString failureReason;
    qint64 code = -1;
    bool exitedSeen = false;

    QObject::connect(session, &TerminalSession::failed,
                     [&failedSeen, &failureReason](const QString &reason) {
                         failedSeen = true;
                         failureReason = reason;
                     });
    QObject::connect(session, &TerminalSession::exited, [&exitedSeen, &code](int exited) {
        exitedSeen = true;
        code = exited;
    });

    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    const QStringList keys = systemEnv.keys();
    for (const QString &key : keys) env.insert(key, systemEnv.value(key));

    session->start(argv.first(), cwd, env, 80, 25, argv.mid(1));

    QElapsedTimer elapsed;
    elapsed.start();
    while (!exitedSeen && !failedSeen) {
        if (elapsed.elapsed() > kPollLimitMs) {
            out(QStringLiteral("conformance_test: 程序 %1 分钟内未退出").arg(kPollLimitMs / 60000));
            session->terminate(0);
            session->deleteLater();
            return false;
        }
        QCoreApplication::processEvents(QEventLoop::AllEvents, 100);
    }
    session->deleteLater();
    if (failedSeen) {
        out(QStringLiteral("conformance_test: 启动失败：%1").arg(failureReason));
        return false;
    }
    if (exitCode) *exitCode = code;
    return true;
}

// esctest 模式：跑全套件，打 ESCTEST-SUMMARY / ESCTEST-FAILED 标记。
// 0 = 有 summary；2 = 框架失败
int runEsctest() {
    const QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    const QString esctestDir = env.value(QStringLiteral("STEER_ESCTEST_DIR")).trimmed();
    if (esctestDir.isEmpty()) {
        out(
            QStringLiteral("conformance_test: STEER_ESCTEST_DIR 未设——"
                           "请经 script/conformance.mjs（make conformance）运行"));
        return 2;
    }
    const QString script = esctestDir + QLatin1String("/esctest/esctest.py");
    if (!QFileInfo::exists(script)) {
        out(QStringLiteral("conformance_test: esctest2 不在 %1——缓存损坏，重跑 make conformance")
                .arg(script));
        return 2;
    }
    const QString python = findPython3();
    if (python.isEmpty()) {
        out(QStringLiteral("conformance_test: 找不到 python3（PATH 或 STEER_CONFORMANCE_PYTHON）"));
        return 2;
    }

    const QString logfile = tempPathFor("esctest");
    QStringList argv{python, script};
    for (const char *arg : kEsctestArgs) argv.append(QString::fromUtf8(arg));
    const QString timeout =
        env.value(QStringLiteral("STEER_ESCTEST_TIMEOUT"), QStringLiteral("0.3"));
    argv.append(QStringLiteral("--timeout=%1").arg(timeout));
    argv.append(QStringLiteral("--logfile=%1").arg(logfile));
    // 单测 triage：STEER_ESCTEST_INCLUDE=<regex> 只跑匹配的测试
    // （例：STEER_ESCTEST_INCLUDE="DECDSRTests.test_DECDSR_DECXCPR"）
    const QString include = env.value(QStringLiteral("STEER_ESCTEST_INCLUDE"));
    if (!include.isEmpty()) argv.append(QStringLiteral("--include=%1").arg(include));

    out(QStringLiteral("conformance_test: esctest2 开跑（python=%1 全程约 1 分钟）").arg(python));
    qint64 exitCode = -1;
    if (!runInSession(argv, esctestDir, &exitCode)) return 2;

    // summary 落在日志文件（进程退出观测与文件 flush 之间有竞态，轮询兜底）
    const std::optional<QString> log =
        pollFile(logfile, [](const QString &content) { return parseSummary(content).has_value(); });
    if (!log.has_value()) {
        out(QStringLiteral("conformance_test: esctest2 日志无 summary：%1").arg(logfile));
        return 2;
    }
    const QString logText = log.value_or(QString{});
    const EsctestSummary summary = parseSummary(logText).value_or(EsctestSummary{});
    const QStringList names = failingNames(logText);
    out(logText);
    out(QStringLiteral("ESCTEST-SUMMARY passed=%1 known=%2 failed=%3 total=%4")
            .arg(summary.passed)
            .arg(summary.known)
            .arg(summary.failed)
            .arg(summary.passed + summary.known + summary.failed));
    for (const QString &name : names) out(QStringLiteral("ESCTEST-FAILED %1").arg(name));
    return 0;
}

// ucs 模式：宽度测量，record-only。无 ucs-detect 时 SKIPPED（退出 0），
// .mjs 据此在 evidence 里记 skipped
int runUcs() {
    const QString ucsDetect = locateUcsDetect();
    if (ucsDetect.isEmpty()) {
        out(QStringLiteral("UCS-DETECT-SKIPPED 本机无 ucs-detect"));
        out(QStringLiteral("pipx install ucs-detect（或 pip3 install --user ucs-detect）后重跑"));
        return 0;
    }

    // ucs-detect 的自绘 UI 与其依赖的设备查询必须留在终端上（stderr 不重定向）；
    // 测量数据走 --save-json 侧门
    const QString results = tempPathFor("ucs");
    const QString command = shellQuoted(ucsDetect) + QLatin1Char(' ') +
                            QString::fromUtf8(kUcsDetectArgs) +
                            QStringLiteral(" --save-json=%1").arg(shellQuoted(results));
    const QStringList argv{QStringLiteral("/bin/sh"), QStringLiteral("-c"), command};

    out(QStringLiteral("conformance_test: ucs-detect 开跑（%1）").arg(ucsDetect));
    if (!runInSession(argv, QString(), nullptr)) return 2;

    const std::optional<QString> report = pollFile(results, [](const QString &content) {
        return !QJsonDocument::fromJson(content.toUtf8()).isNull();
    });
    if (!report.has_value()) {
        out(QStringLiteral("conformance_test: ucs-detect 无结果文件：%1").arg(results));
        return 2;
    }
    const QJsonDocument doc = QJsonDocument::fromJson(report->toUtf8());
    const QJsonObject obj = doc.object();
    const auto text = [&obj](const char *key) -> QString {
        return obj.value(QLatin1String(key)).toString(QStringLiteral("?"));
    };
    // 版本键以 ucs-detect 2.3.13 为准（旧版落 software_version），工具版本
    // 与测量所依 Unicode 版本都进 evidence
    const QString version = !obj.value(QLatin1String("ucs_detect_version")).toString().isEmpty()
                                ? obj.value(QLatin1String("ucs_detect_version")).toString()
                                : obj.value(QLatin1String("software_version")).toString();
    out(QStringLiteral("UCS-DETECT-SUMMARY software=%1 ucs_detect_version=%2 unicode_version=%3 "
                       "ambiguous_width=%4 size=%5x%6 seconds=%7")
            .arg(text("software_name"), version, text("unicode_version"))
            .arg(obj.value(QLatin1String("ambiguous_width")).toInt(0))
            .arg(obj.value(QLatin1String("width")).toInt(0))
            .arg(obj.value(QLatin1String("height")).toInt(0))
            .arg(static_cast<qint64>(obj.value(QLatin1String("seconds_elapsed")).toDouble(0.0))));
    out(QStringLiteral("UCS-DETECT-JSON"));
    out(*report);
    return 0;
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);

    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        out(QStringLiteral("conformance_test: 全局看门狗超时（15 分钟）"));
        QCoreApplication::exit(3);
    });

    const QStringList args = QCoreApplication::arguments();
    const QString mode = args.size() > 1 ? args.at(1) : QString();

#if !defined(Q_OS_UNIX)
    Q_UNUSED(mode);
    out(QStringLiteral("conformance_test: 非 Unix 平台（PTY + sh 路径）跳过"));
    return 0;
#else
    if (mode == QLatin1String("esctest")) return runEsctest();
    if (mode == QLatin1String("ucs")) return runUcs();
    out(
        QStringLiteral("用法：conformance_test esctest|ucs"
                       "（日常经 make conformance / script/conformance.mjs 运行）"));
    return 2;
#endif
}
