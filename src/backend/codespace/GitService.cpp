#include "GitService.h"

#include <QDir>
#include <QDateTime>
#include <QFileInfo>
#include <QHash>
#include <QProcess>
#include <QProcessEnvironment>
#include <QRegularExpression>
#include <QSaveFile>
#include <QStandardPaths>
#include <QStringList>
#include <QTemporaryFile>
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
    return runWithInput(workDir, args, {}, timeoutMs);
}

QVariantMap GitService::runWithInput(const QString &workDir, const QStringList &args, const QByteArray &input, int timeoutMs)
{
    return runFull(workDir, args, input, {}, timeoutMs);
}

QVariantMap GitService::runFull(const QString &workDir, const QStringList &args, const QByteArray &input,
                                const QHash<QString, QString> &extraEnv, int timeoutMs)
{
    const QString exe = gitExe();
    if (exe.isEmpty())
        return {{"ok", false}, {"error", "git executable not found"}};
    QProcess proc;
    // LC_ALL=C：git 走 gettext 本地化，中文 locale 下 stderr 文案会变（如「还没有
    // 任何提交」），钉住 C locale 稳定一切 stderr 解析（D-1）
    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    env.insert(QStringLiteral("LC_ALL"), QStringLiteral("C"));
    for (auto it = extraEnv.cbegin(); it != extraEnv.cend(); ++it)
        env.insert(it.key(), it.value());
    proc.setProcessEnvironment(env);
    proc.setWorkingDirectory(workDir);
    proc.start(exe, args);
    if (!proc.waitForStarted(timeoutMs))
        return {{"ok", false}, {"error", "git failed to start"}};
    if (!input.isEmpty()) {
        proc.write(input);
        proc.closeWriteChannel();
    }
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
    // %P 父哈希（DAG 泳道边）+ %D 装饰（HEAD/分支/tag 标签）；--topo-order 保
    // 拓扑序供泳道分配；仓库 log（path 空）用 --all 展全分支 DAG
    QStringList args = {QStringLiteral("log"), QStringLiteral("-n"), QString::number(n),
                     QStringLiteral("--topo-order"),
                     QStringLiteral("--format=%H%x00%an%x00%aI%x00%s%x00%P%x00%D%x01")};
    if (path.isEmpty())
        args << QStringLiteral("--all");
    else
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
        if (fields.size() < 6)
            continue;
        commits.append(QVariantMap{
            {"hash", fields[0]},
            {"author", fields[1]},
            {"date", fields[2]},
            {"subject", fields[3]},
            {"parents", fields[4].split(QLatin1Char(' '), Qt::SkipEmptyParts)},
            {"refs", fields[5]},
        });
    }
    return {{"ok", true}, {"commits", commits}};
}

QVariantMap GitService::blame(const QString &root, const QString &path)
{
    const QVariantMap res = run(root, {QStringLiteral("blame"), QStringLiteral("--porcelain"),
                                       QStringLiteral("--"), path});
    if (!res["ok"].toBool()) {
        const QString err = res["stderr"].toString();
        // 未跟踪 / 无提交：blame 报 fatal，视为空 blame 而非错误
        if (err.contains(QLatin1String("no such path")) || err.contains(QLatin1String("does not have"))
            || err.contains(QLatin1String("not a git repository")))
            return {{"ok", true}, {"lines", QVariantList{}}};
        return {{"ok", false}, {"error", err.trimmed()}};
    }
    // porcelain：每个组以 «hash origLine finalLine [numLines]» 开头，后随 author/
    // author-time/summary 等头，以 \t 内容行结束。同 hash 缓存提交信息（重复组复用）
    static const QRegularExpression header(
        QStringLiteral("^([0-9a-f]{40}) (\\d+) (\\d+)(?: (\\d+))?$"));
    QHash<QString, QVariantMap> byHash;
    QVariantList lines;
    QString hash, author, summary;
    qint64 time = 0;
    int finalLine = 0;
    const QStringList raw = res["stdout"].toString().split(QLatin1Char('\n'));
    for (const auto &line : raw) {
        const auto m = header.match(line);
        if (m.hasMatch()) {
            hash = m.captured(1);
            finalLine = m.captured(3).toInt();
            const auto it = byHash.constFind(hash);
            if (it != byHash.constEnd()) {
                author = it.value()["author"].toString();
                summary = it.value()["summary"].toString();
                time = it.value()["time"].toLongLong();
            } else {
                author.clear();
                summary.clear();
                time = 0;
            }
            continue;
        }
        if (line.startsWith(QLatin1String("author "))) {
            author = line.mid(7);
        } else if (line.startsWith(QLatin1String("author-time "))) {
            time = line.mid(12).toLongLong();
        } else if (line.startsWith(QLatin1String("summary "))) {
            summary = line.mid(8);
        } else if (line.startsWith(QLatin1Char('\t'))) {
            if (!byHash.contains(hash))
                byHash.insert(hash, {{"author", author}, {"summary", summary}, {"time", time}});
            lines.append(QVariantMap{
                {"line", finalLine},
                {"hash", hash},
                {"author", author},
                {"date", QDateTime::fromSecsSinceEpoch(time).toString(Qt::ISODate)},
                {"summary", summary},
            });
            ++finalLine;
        }
    }
    return {{"ok", true}, {"lines", lines}};
}

QVariantMap GitService::show(const QString &root, const QString &hash, const QString &path)
{
    // hash 校验：只接受十六进制（防 «--help» 类选项注入；QProcess 无 shell 仍守边界）
    static const QRegularExpression hex(QStringLiteral("^[0-9a-f]{4,40}$"));
    if (!hex.match(hash).hasMatch())
        return {{"ok", false}, {"error", "invalid commit hash"}};
    QStringList args = {QStringLiteral("show"), QStringLiteral("--format="),
                        QStringLiteral("--no-color"), hash};
    if (!path.isEmpty())
        args << QStringLiteral("--") << path;
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    return {{"ok", true}, {"diff", res["stdout"].toString()}};
}

QVariantMap GitService::stage(const QString &root, const QStringList &paths)
{
    if (paths.isEmpty())
        return {{"ok", false}, {"error", "no paths"}};
    QStringList args = {QStringLiteral("add"), QStringLiteral("--")};
    args << paths;
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    return {{"ok", true}};
}

QVariantMap GitService::unstage(const QString &root, const QStringList &paths)
{
    if (paths.isEmpty())
        return {{"ok", false}, {"error", "no paths"}};
    // restore --staged 仅动暂存区，不碰工作树（安全取消暂存）
    QStringList args = {QStringLiteral("restore"), QStringLiteral("--staged"), QStringLiteral("--")};
    args << paths;
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    return {{"ok", true}};
}

QVariantMap GitService::commit(const QString &root, const QString &message)
{
    const QString msg = message.trimmed();
    if (msg.isEmpty())
        return {{"ok", false}, {"error", "empty commit message"}};
    // 仅提交已暂存（无 -a/--amend/force）；message 经 -m arg 传递（无 shell）
    const QVariantMap res = run(root, {QStringLiteral("commit"), QStringLiteral("-m"), msg});
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    const QVariantMap head = run(root, {QStringLiteral("rev-parse"), QStringLiteral("HEAD")});
    return {{"ok", true}, {"hash", head["stdout"].toString().trimmed()}};
}

QVariantMap GitService::commitPaths(const QString &root, const QString &message, const QStringList &paths)
{
    const QString msg = message.trimmed();
    if (msg.isEmpty())
        return {{"ok", false}, {"error", "empty commit message"}};
    if (paths.isEmpty())
        return {{"ok", false}, {"error", "no paths"}};
    // 先 add 指定路径：未跟踪文件须先入索引（git commit -- <untracked> 会拒
    // pathspec did not match）；add 仅动指定路径，其余暂存改动不受影响
    QStringList addArgs = {QStringLiteral("add"), QStringLiteral("--")};
    addArgs << paths;
    const QVariantMap addRes = run(root, addArgs);
    if (!addRes["ok"].toBool())
        return {{"ok", false}, {"error", addRes["stderr"].toString().trimmed()}};
    // 部分提交：仅提交指定路径的工作树内容，其余暂存改动保留（严格隔离）
    QStringList args = {QStringLiteral("commit"), QStringLiteral("-m"), msg, QStringLiteral("--")};
    args << paths;
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    const QVariantMap head = run(root, {QStringLiteral("rev-parse"), QStringLiteral("HEAD")});
    return {{"ok", true}, {"hash", head["stdout"].toString().trimmed()}};
}

QVariantMap GitService::stageHunk(const QString &root, const QString &path, const QString &hunkText, bool reverse)
{
    if (hunkText.trimmed().isEmpty())
        return {{"ok", false}, {"error", "empty hunk"}};
    const QVariantMap top = run(root, {QStringLiteral("rev-parse"), QStringLiteral("--show-toplevel")});
    if (!top["ok"].toBool())
        return {{"ok", false}, {"error", "not a git repository"}};
    const QString repoTop = top["stdout"].toString().trimmed();
    const QString rel = QDir(repoTop).relativeFilePath(path);
    // 单 hunk 补丁：文件头 + 原始 hunk（@@ 头 + +/-/空格 前缀行）；--recount 容行计数偏差
    QString body = hunkText;
    if (!body.endsWith(QLatin1Char('\n')))
        body += QLatin1Char('\n');
    const QByteArray patch = (QStringLiteral("diff --git a/") + rel + QStringLiteral(" b/") + rel
        + QStringLiteral("\n--- a/") + rel + QStringLiteral("\n+++ b/") + rel + QStringLiteral("\n") + body).toUtf8();
    QStringList args = {QStringLiteral("apply"), QStringLiteral("--cached"), QStringLiteral("--recount")};
    if (reverse)
        args << QStringLiteral("--reverse");
    const QVariantMap res = runWithInput(root, args, patch);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    return {{"ok", true}};
}

QVariantMap GitService::search(const QString &root, const QString &query, bool regex, bool caseInsensitive, int limit)
{
    if (query.trimmed().isEmpty())
        return {{"ok", true}, {"matches", QVariantList{}}, {"truncated", false}};
    const int cap = std::clamp(limit, 1, 2000);
    QStringList args = {QStringLiteral("grep"), QStringLiteral("-n"), QStringLiteral("-I"),
                        QStringLiteral("--no-color"), QStringLiteral("--untracked")};
    args << (regex ? QStringLiteral("-E") : QStringLiteral("-F"));
    if (caseInsensitive)
        args << QStringLiteral("-i");
    args << QStringLiteral("-e") << query;
    const QVariantMap res = run(root, args);
    const int code = res["exitCode"].toInt();
    // git grep：0=有匹配，1=无匹配（非错误），>1=真错误
    if (code > 1)
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    const QString repoTop = QDir(root).canonicalPath();
    QVariantList matches;
    bool truncated = false;
    const QStringList lines = res["stdout"].toString().split(QLatin1Char('\n'), Qt::SkipEmptyParts);
    for (const auto &line : lines) {
        // path:line:text（path 不含冒号；text 可含冒号，取前两个冒号分割）
        const qsizetype c1 = line.indexOf(QLatin1Char(':'));
        const qsizetype c2 = line.indexOf(QLatin1Char(':'), c1 + 1);
        if (c1 <= 0 || c2 <= c1)
            continue;
        if (matches.size() >= cap) {
            truncated = true;
            break;
        }
        const QString rel = line.left(c1);
        const int ln = line.mid(c1 + 1, c2 - c1 - 1).toInt();
        matches.append(QVariantMap{
            {"path", QDir::cleanPath(repoTop + QLatin1Char('/') + rel)},
            {"line", ln},
            {"text", line.mid(c2 + 1)},
        });
    }
    return {{"ok", true}, {"matches", matches}, {"truncated", truncated}};
}

QVariantMap GitService::amend(const QString &root, const QString &message, bool noEdit)
{
    QStringList args = {QStringLiteral("commit"), QStringLiteral("--amend")};
    if (noEdit) {
        args << QStringLiteral("--no-edit");
    } else {
        const QString msg = message.trimmed();
        if (msg.isEmpty())
            return {{"ok", false}, {"error", "empty commit message"}};
        args << QStringLiteral("-m") << msg;
    }
    const QVariantMap res = run(root, args);
    if (!res["ok"].toBool())
        return {{"ok", false}, {"error", res["stderr"].toString().trimmed()}};
    const QVariantMap head = run(root, {QStringLiteral("rev-parse"), QStringLiteral("HEAD")});
    return {{"ok", true}, {"hash", head["stdout"].toString().trimmed()}};
}

QVariantMap GitService::replace(const QString &root, const QString &query, const QString &replacement,
                                bool regex, bool caseInsensitive, const QStringList &paths)
{
    if (query.isEmpty())
        return {{"ok", false}, {"error", "empty query"}};
    QRegularExpression re;
    if (regex) {
        re.setPattern(query);
        if (caseInsensitive)
            re.setPatternOptions(QRegularExpression::CaseInsensitiveOption);
        if (!re.isValid())
            return {{"ok", false}, {"error", "invalid regex: " + re.errorString()}};
    }
    QStringList files;
    if (paths.isEmpty()) {
        QStringList grepArgs = {QStringLiteral("grep"), QStringLiteral("-l"), QStringLiteral("-I"),
                                QStringLiteral("--no-color"), QStringLiteral("--untracked")};
        grepArgs << (regex ? QStringLiteral("-E") : QStringLiteral("-F"));
        if (caseInsensitive)
            grepArgs << QStringLiteral("-i");
        grepArgs << QStringLiteral("-e") << query;
        const QVariantMap g = run(root, grepArgs);
        if (g["exitCode"].toInt() > 1)
            return {{"ok", false}, {"error", g["stderr"].toString().trimmed()}};
        files = g["stdout"].toString().split(QLatin1Char('\n'), Qt::SkipEmptyParts);
    } else {
        files = paths;
    }
    const QString repoTop = QDir(root).canonicalPath();
    const Qt::CaseSensitivity cs = caseInsensitive ? Qt::CaseInsensitive : Qt::CaseSensitive;
    int filesChanged = 0;
    int occurrences = 0;
    for (const auto &rel : files) {
        const QString abs = paths.isEmpty() ? QDir::cleanPath(repoTop + QLatin1Char('/') + rel) : rel;
        QFile f(abs);
        if (!f.open(QIODevice::ReadOnly))
            continue;
        const QString text = QString::fromUtf8(f.readAll());
        f.close();
        int count = 0;
        QString newText = text;
        if (regex) {
            auto it = re.globalMatch(text);
            while (it.hasNext()) {
                it.next();
                ++count;
            }
            newText.replace(re, replacement);
        } else {
            count = static_cast<int>(text.count(query, cs));
            newText.replace(query, replacement, cs);
        }
        if (count == 0)
            continue;
        QSaveFile sf(abs);
        if (!sf.open(QIODevice::WriteOnly))
            continue;
        sf.write(newText.toUtf8());
        if (sf.commit()) {
            ++filesChanged;
            occurrences += count;
        }
    }
    return {{"ok", true}, {"filesChanged", filesChanged}, {"occurrences", occurrences}};
}

QVariantMap GitService::rebase(const QString &root, const QString &base, const QStringList &todo)
{
    if (base.trimmed().isEmpty())
        return {{"ok", false}, {"error", "empty base"}};
    if (todo.isEmpty())
        return {{"ok", false}, {"error", "empty todo"}};
    QTemporaryFile tmp;
    if (!tmp.open())
        return {{"ok", false}, {"error", "cannot create todo file"}};
    tmp.write((todo.join(QLatin1Char('\n')) + QLatin1Char('\n')).toUtf8());
    tmp.flush();
    // GIT_SEQUENCE_EDITOR 以 todo 文件为参调用：cp 我们的 todo 覆写生成物；
    // GIT_EDITOR=true 接受 squash 合并消息（非交互）
    QHash<QString, QString> env;
    env.insert(QStringLiteral("GIT_SEQUENCE_EDITOR"), QStringLiteral("cp '") + tmp.fileName() + QLatin1Char('\''));
    env.insert(QStringLiteral("GIT_EDITOR"), QStringLiteral("true"));
    const QVariantMap res = runFull(root, {QStringLiteral("rebase"), QStringLiteral("-i"), base}, {}, env, 30000);
    if (!res["ok"].toBool()) {
        run(root, {QStringLiteral("rebase"), QStringLiteral("--abort")});
        const QString err = res["stderr"].toString().trimmed();
        return {{"ok", false}, {"error", err.isEmpty() ? QStringLiteral("rebase failed (conflict?)") : err}};
    }
    return {{"ok", true}};
}
