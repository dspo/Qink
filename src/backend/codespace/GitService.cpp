#include "GitService.h"

#include <QDir>
#include <QFileInfo>
#include <QProcess>
#include <QProcessEnvironment>
#include <QStandardPaths>
#include <QStringList>
#include <algorithm>

namespace {
// 徽标裁决：优先工作树态（Y），再看暂存态（X）；冲突优先于一切
QString badgeOf(const QString &xy)
{
    const QChar x = xy.size() > 0 ? xy[0] : QChar(' ');
    const QChar y = xy.size() > 1 ? xy[1] : QChar(' ');
    if (x == QLatin1Char('U') || y == QLatin1Char('U')
        || (x == QLatin1Char('A') && y == QLatin1Char('A'))
        || (x == QLatin1Char('D') && y == QLatin1Char('D')))
        return QStringLiteral("conflicted");
    if (y == QLatin1Char('D') || x == QLatin1Char('D'))
        return QStringLiteral("deleted");
    if (x == QLatin1Char('R') || y == QLatin1Char('R'))
        return QStringLiteral("renamed");
    if (y == QLatin1Char('M') || x == QLatin1Char('M'))
        return QStringLiteral("modified");
    if (x == QLatin1Char('A'))
        return QStringLiteral("added");
    if (y == QLatin1Char('A'))
        return QStringLiteral("added");
    return QStringLiteral("modified");
}
} // namespace

QString GitService::gitExe()
{
    const QString found = QStandardPaths::findExecutable(QStringLiteral("git"));
    if (!found.isEmpty())
        return found;
    // GUI 启动 PATH 可能不全：兜底常见安装位（macOS CLT / Homebrew / Linux）
    const QStringList candidates = {
        QStringLiteral("/usr/bin/git"),
        QStringLiteral("/opt/homebrew/bin/git"),
        QStringLiteral("/usr/local/bin/git"),
    };
    for (const auto &c : candidates) {
        if (QFileInfo::exists(c))
            return c;
    }
    return {};
}

QVariantMap GitService::run(const QString &workDir, const QStringList &args, int timeoutMs)
{
    const QString exe = gitExe();
    if (exe.isEmpty())
        return {{"ok", false}, {"error", "git executable not found"}};
    QProcess proc;
    // LC_ALL=C：git 走 gettext 本地化，中文 locale 下 stderr 文案会变（如「还没有
    // 任何提交」），钉住 C locale 稳定一切 stderr 解析（D-1）
    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    env.insert(QStringLiteral("LC_ALL"), QStringLiteral("C"));
    proc.setProcessEnvironment(env);
    proc.setWorkingDirectory(workDir);
    proc.start(exe, args);
    if (!proc.waitForStarted(timeoutMs))
        return {{"ok", false}, {"error", "git failed to start"}};
    if (!proc.waitForFinished(timeoutMs)) {
        proc.kill();
        proc.waitForFinished(1000);
        return {{"ok", false}, {"error", "git timed out"}};
    }
    const QString out = QString::fromUtf8(proc.readAllStandardOutput());
    const QString err = QString::fromUtf8(proc.readAllStandardError());
    return {{"ok", proc.exitCode() == 0},
            {"stdout", out},
            {"stderr", err},
            {"exitCode", proc.exitCode()}};
}

QVariantMap GitService::status(const QString &root)
{
    const QVariantMap top = run(root, {QStringLiteral("rev-parse"), QStringLiteral("--show-toplevel")});
    if (!top["ok"].toBool())
        return {{"ok", true}, {"isRepo", false}};
    const QString repoTop = top["stdout"].toString().trimmed();

    const QVariantMap res = run(root, {QStringLiteral("status"), QStringLiteral("--porcelain=v2"),
                                       QStringLiteral("-z"), QStringLiteral("--branch")});
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};

    QString branch;
    QVariantList files;
    // -z：记录以 NUL 分隔；重命名（2）的 path 与 origPath 是两个 NUL 字段
    const QStringList parts = res["stdout"].toString().split(QChar('\0'), Qt::SkipEmptyParts);
    for (int i = 0; i < parts.size(); ++i) {
        const QString rec = parts[i];
        if (rec.startsWith(QLatin1String("# branch.head "))) {
            branch = rec.mid(14);
            if (branch == QLatin1String("(detached)"))
                branch.clear();
            continue;
        }
        if (rec.startsWith(QLatin1String("# ")))
            continue;
        QString xy, path;
        if (rec.startsWith(QLatin1String("1 "))) {
            xy = rec.section(' ', 1, 1);
            path = rec.section(' ', 8);
        } else if (rec.startsWith(QLatin1String("2 "))) {
            xy = rec.section(' ', 1, 1);
            path = rec.section(' ', 9);
            if (i + 1 < parts.size())
                ++i; // origPath（NUL 分隔的下一字段），本期不用
        } else if (rec.startsWith(QLatin1String("u "))) {
            xy = rec.section(' ', 1, 1);
            path = rec.section(' ', 10);
        } else if (rec.startsWith(QLatin1String("? "))) {
            xy = QStringLiteral("??");
            path = rec.mid(2);
        } else {
            continue; // ! ignored 等跳过
        }
        if (path.isEmpty())
            continue;
        const QString abs = QDir::cleanPath(repoTop + QLatin1Char('/') + path);
        const QChar x = xy.size() > 0 ? xy[0] : QChar(' ');
        const QChar y = xy.size() > 1 ? xy[1] : QChar(' ');
        files.append(QVariantMap{
            {"path", abs},
            {"status", xy == QLatin1String("??") ? QStringLiteral("untracked") : badgeOf(xy)},
            {"index", QString(x)},
            {"worktree", QString(y)},
            {"staged", x != QLatin1Char(' ') && x != QLatin1Char('?')},
        });
    }
    return {{"ok", true}, {"isRepo", true}, {"branch", branch}, {"repoTop", repoTop}, {"files", files}};
}

QVariantMap GitService::diff(const QString &root, const QString &path, bool staged)
{
    QStringList args = {QStringLiteral("diff"), QStringLiteral("--no-color")};
    if (staged)
        args << QStringLiteral("--cached");
    args << QStringLiteral("--") << path;
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    return {{"ok", true}, {"diff", res["stdout"].toString()}};
}

QVariantMap GitService::log(const QString &root, const QString &path, int limit)
{
    const int n = std::clamp(limit, 1, 500);
    QStringList args = {QStringLiteral("log"), QStringLiteral("-n"), QString::number(n),
                     QStringLiteral("--format=%H%x00%an%x00%aI%x00%s%x01")};
    if (!path.isEmpty())
        args << QStringLiteral("--") << path;
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool()) {
        // 无提交的新仓库：git log 报 fatal，视为空历史而非错误
        const QString err = res["stderr"].toString();
        if (err.contains(QLatin1String("does not have any commits")))
            return {{"ok", true}, {"commits", QVariantList{}}};
        return {{"ok", false}, {"error", err.trimmed()}};
    }
    QVariantList commits;
    const QStringList records = res["stdout"].toString().split(QChar('\x01'), Qt::SkipEmptyParts);
    for (const auto &rec : records) {
        const QStringList fields = rec.split(QChar('\0'));
        if (fields.size() < 4)
            continue;
        commits.append(QVariantMap{
            {"hash", fields[0]},
            {"author", fields[1]},
            {"date", fields[2]},
            {"subject", fields[3]},
        });
    }
    return {{"ok", true}, {"commits", commits}};
}
