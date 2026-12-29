// workspace_file_index_test：工作区文件索引语义锁定（四期 @ 文件补全真源）。
// 覆盖：非仓走查的剪枝口径（隐藏目录/文件、node_modules/build/dist/target、
// 深度封顶）、三角色内容（path/relativePath/name）、query 的 fileItems 同形条目
// 与模糊排序、git 仓内 ls-files 口径（ignored 不入、untracked 入；无 git 环境
// 自动跳过该分支）、root 变更的代际作废（迟到结果不落模型）、清空回就绪空集、
// 不存在的根回空集就绪。worker 结果经事件循环有界轮询等待。纯控制台。
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QProcess>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QThread>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "WorkspaceFileIndex.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

// 建文件（父目录须已存在）。
void writeFile(const QString &path, const QString &content) {
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly)) return;
    file.write(content.toUtf8());
}

void ensureDir(const QString &path) { QDir().mkpath(path); }

QStringList relativePaths(steer::piano::WorkspaceFileIndex &index) {
    QStringList out;
    for (int row = 0; row < index.count(); ++row)
        out.append(
            index.index(row, 0)
                .data(static_cast<int>(steer::piano::WorkspaceFileIndex::Role::RelativePathRole))
                .toString());
    return out;
}

// worker 结果落到模型需要事件循环：有界轮询（20ms 步进、30s 封顶）。
bool waitForReady(steer::piano::WorkspaceFileIndex &index) {
    QElapsedTimer timer;
    timer.start();
    while (!timer.hasExpired(30000)) {
        if (index.ready()) return true;
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    return index.ready();
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    Q_UNUSED(app)

    using steer::piano::WorkspaceFileIndex;
    const bool hasGit = !QStandardPaths::findExecutable(QStringLiteral("git")).isEmpty();

    // ── 非仓走查：剪枝口径 + 三角色 ─────────────────────────────────────
    {
        QTemporaryDir dir;
        dir.setAutoRemove(true);
        const QString root = dir.path();
        writeFile(root + QStringLiteral("/README.md"), QStringLiteral("# walk"));
        ensureDir(root + QStringLiteral("/src/lib"));
        writeFile(root + QStringLiteral("/src/main.cpp"), QStringLiteral("int main() {}"));
        writeFile(root + QStringLiteral("/src/lib/util.h"), QStringLiteral("// util"));
        // 剪枝噪声：隐藏文件、隐藏目录、依赖/构建目录。
        writeFile(root + QStringLiteral("/.hidden.txt"), QStringLiteral("x"));
        ensureDir(root + QStringLiteral("/.hid"));
        writeFile(root + QStringLiteral("/.hid/inside.txt"), QStringLiteral("x"));
        ensureDir(root + QStringLiteral("/node_modules/pkg"));
        writeFile(root + QStringLiteral("/node_modules/pkg/index.js"), QStringLiteral("x"));
        ensureDir(root + QStringLiteral("/build"));
        writeFile(root + QStringLiteral("/build/out.txt"), QStringLiteral("x"));
        ensureDir(root + QStringLiteral("/dist"));
        writeFile(root + QStringLiteral("/dist/x.txt"), QStringLiteral("x"));
        ensureDir(root + QStringLiteral("/target"));
        writeFile(root + QStringLiteral("/target/y.txt"), QStringLiteral("x"));
        // 深度封顶：第 12 层在册、第 13 层剪除（walkDir 每进一层 depth+1）。
        QString d12 = root;
        QString d13 = root;
        for (int i = 0; i < 12; ++i) {
            d12 += QStringLiteral("/d");
            d13 += QStringLiteral("/d");
        }
        ensureDir(d12);
        ensureDir(d13 + QStringLiteral("/d"));
        writeFile(d12 + QStringLiteral("/leaf.txt"), QStringLiteral("edge"));
        writeFile(d13 + QStringLiteral("/d/leaf.txt"), QStringLiteral("beyond"));

        WorkspaceFileIndex index;
        check(index.ready() && index.count() == 0, "walk: 初始即就绪空集");
        index.setRootDir(root);
        check(index.rootDir() == root, "walk: root 属性回读");
        check(!index.ready(), "walk: 重建中 ready 翻 false");
        check(waitForReady(index), "walk: 重建完成 ready 回 true");
        const QStringList files = relativePaths(index);
        check(files.contains(QStringLiteral("README.md")) &&
                  files.contains(QStringLiteral("src/main.cpp")) &&
                  files.contains(QStringLiteral("src/lib/util.h")),
              "walk: 普通文件全部在册");
        check(!files.contains(QStringLiteral(".hidden.txt")) &&
                  !files.contains(QStringLiteral(".hid/inside.txt")),
              "walk: 隐藏文件与隐藏目录不入册");
        check(!files.contains(QStringLiteral("node_modules/pkg/index.js")) &&
                  !files.contains(QStringLiteral("build/out.txt")) &&
                  !files.contains(QStringLiteral("dist/x.txt")) &&
                  !files.contains(QStringLiteral("target/y.txt")),
              "walk: node_modules/build/dist/target 剪除");
        check(files.contains(QStringLiteral("d/d/d/d/d/d/d/d/d/d/d/d/leaf.txt")) &&
                  !files.contains(QStringLiteral("d/d/d/d/d/d/d/d/d/d/d/d/d/leaf.txt")),
              "walk: 第 12 层在册、第 13 层剪除");
        check(index.count() == files.size(), "walk: count 与行数一致");

        // 三角色内容。
        const qsizetype row = files.indexOf(QStringLiteral("src/lib/util.h"));
        const QModelIndex utilIndex = index.index(static_cast<int>(row), 0);
        check(utilIndex.data(static_cast<int>(WorkspaceFileIndex::Role::PathRole)).toString() ==
                  root + QStringLiteral("/src/lib/util.h"),
              "walk: PathRole = root + '/' + 相对路径");
        check(utilIndex.data(static_cast<int>(WorkspaceFileIndex::Role::NameRole)).toString() ==
                  QLatin1String("util.h"),
              "walk: NameRole = basename");
        check(index.roleNames().value(static_cast<int>(
                  WorkspaceFileIndex::Role::RelativePathRole)) == QByteArrayLiteral("relativePath"),
              "walk: 角色名 relativePath");
    }

    // ── query：fileItems 同形条目与模糊排序 ─────────────────────────────
    {
        QTemporaryDir dir;
        const QString root = dir.path();
        ensureDir(root + QStringLiteral("/src/session"));
        writeFile(root + QStringLiteral("/src/session/composer.ts"), QStringLiteral("x"));
        writeFile(root + QStringLiteral("/src/session/suggest.ts"), QStringLiteral("x"));
        writeFile(root + QStringLiteral("/README.md"), QStringLiteral("x"));
        WorkspaceFileIndex index;
        index.setRootDir(root);
        check(waitForReady(index), "query: 就绪");

        const QVariantList hits = index.query(QStringLiteral("composer"), 10);
        check(hits.size() == 1, "query: 模糊命中一条");
        const QVariantMap hit = hits.first().toMap();
        check(hit.value(QStringLiteral("label")).toString() ==
                      QLatin1String("src/session/composer.ts") &&
                  hit.value(QStringLiteral("kind")).toString() == QLatin1String("file") &&
                  !hit.value(QStringLiteral("ranges")).toList().isEmpty() &&
                  hit.value(QStringLiteral("score")).toInt() > 0 &&
                  hit.value(QStringLiteral("rich")).toString().contains(QLatin1String("<b>")),
              "query: 条目 fileItems 同形（label/kind/ranges/score/rich）");
        check(hit.value(QStringLiteral("detail")).toString() == QLatin1String("src/session"),
              "query: detail 为所属目录");

        // 空 query 列全表受 cap 截断；同分按 label 升序。
        const QVariantList capped = index.query(QString(), 2);
        check(capped.size() == 2, "query: 空 query 受 cap 截断");
        check(capped.first().toMap().value(QStringLiteral("label")).toString() <
                  capped.last().toMap().value(QStringLiteral("label")).toString(),
              "query: 同分按 label 升序");
    }

    // ── git 仓：ls-files -co --exclude-standard 口径 ────────────────────
    if (hasGit) {
        QTemporaryDir dir;
        const QString root = dir.path();
        writeFile(root + QStringLiteral("/.gitignore"), QStringLiteral("ignored.txt\n"));
        writeFile(root + QStringLiteral("/tracked.txt"), QStringLiteral("t"));
        writeFile(root + QStringLiteral("/untracked.txt"), QStringLiteral("u"));
        writeFile(root + QStringLiteral("/ignored.txt"), QStringLiteral("i"));
        QProcess git;
        git.setWorkingDirectory(root);
        git.start(QStringLiteral("git"), {QStringLiteral("init"), QStringLiteral("-q")});
        git.waitForFinished(10000);
        check(git.exitCode() == 0, "git: 临时仓初始化");
        QProcess add;
        add.setWorkingDirectory(root);
        add.start(QStringLiteral("git"), {QStringLiteral("add"), QStringLiteral(".gitignore"),
                                          QStringLiteral("tracked.txt")});
        add.waitForFinished(10000);

        WorkspaceFileIndex index;
        index.setRootDir(root);
        check(waitForReady(index), "git: 就绪");
        const QStringList files = relativePaths(index);
        check(files.contains(QStringLiteral("tracked.txt")) &&
                  files.contains(QStringLiteral("untracked.txt")) &&
                  files.contains(QStringLiteral(".gitignore")),
              "git: tracked + untracked + 清单文件在册");
        check(!files.contains(QStringLiteral("ignored.txt")),
              "git: ignored 不入册（exclude-standard）");
        check(!files.contains(QStringLiteral(".git/HEAD")), "git: .git 目录不入册");
    } else {
        std::printf("SKIP git 分支（环境中无 git）\n");
    }

    // ── root 变更：代际作废 + 清空回就绪空集 ────────────────────────────
    {
        QTemporaryDir dirA;
        QTemporaryDir dirB;
        writeFile(dirA.path() + QStringLiteral("/only-a.txt"), QStringLiteral("a"));
        ensureDir(dirB.path() + QStringLiteral("/sub"));
        writeFile(dirB.path() + QStringLiteral("/sub/only-b.txt"), QStringLiteral("b"));

        WorkspaceFileIndex index;
        index.setRootDir(dirA.path());
        index.setRootDir(dirB.path());  // A 的扫描即刻作废（代际号递增）
        check(waitForReady(index), "stale: 连续两次 setRoot 后就绪");
        const QStringList files = relativePaths(index);
        check(files == QStringList{QStringLiteral("sub/only-b.txt")},
              "stale: 只落新 root 的结果，A 的迟到扫描被丢弃");
        check(index.query(QStringLiteral("only-a"), 10).isEmpty() &&
                  index.query(QStringLiteral("only-b"), 10).size() == 1,
              "stale: query 只见新 root");

        index.setRootDir(QString());
        check(index.rootDir().isEmpty() && index.ready() && index.count() == 0,
              "stale: 清空回就绪空集");
        check(relativePaths(index).isEmpty(), "stale: 清空后无行");

        index.setRootDir(QStringLiteral("/nonexistent-path-xyz"));
        check(waitForReady(index) && index.count() == 0, "stale: 不存在的根回空集就绪");

        // 同值 setRoot 等值守卫：不触发重建（ready 不翻 false）。
        index.setRootDir(dirB.path());
        check(waitForReady(index) && index.count() == 1, "stale: 重设旧 root 可重建");
        const bool readyBefore = index.ready();
        index.setRootDir(dirB.path());
        check(index.ready() == readyBefore, "stale: 同值 setRoot 为 no-op");
    }

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
