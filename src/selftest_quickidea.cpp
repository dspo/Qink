// 自检 QUICKIDEA 组合：QuickIdea 子应用端到端（真 sidecar + 真 Sheet QML）。
// 覆盖：manifest/spec、controller 初始化与设置默认值、真实文件树、打开/编辑
// 即时自动保存、Markdown 解析、共享文档多 pane、FindBar、范围搜索/替换入口、
// Search Everywhere、Git 变更与 Diff、worktree 列表/切换、graceful 关闭 flush
// 与 sidecar 停进程。
#include <quickmirror/view/editor_view.h>

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QKeyEvent>
#include <QKeySequence>
#include <QProcess>
#include <QProcessEnvironment>
#include <QQuickItem>
#include <cmath>

#include "QuickIdeaEditorLayout.h"
#include "boundary/qt_ownership.h"
#include "file_tree_model.h"
#include "git_controller.h"
#include "ide_server_host.h"
#include "markdown_document.h"
#include "quick_idea_controller.h"
#include "search_results_model.h"
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

[[nodiscard]] bool writeText(const QString &path, const QByteArray &data) {
    QFile f(path);
    if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return false;
    return f.write(data) == data.size();
}

[[nodiscard]] QString readText(const QString &path) {
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly)) return {};
    return QString::fromUtf8(f.readAll());
}

[[nodiscard]] QString nullDevice() {
#ifdef Q_OS_WIN
    return QStringLiteral("NUL");
#else
    return QStringLiteral("/dev/null");
#endif
}

[[nodiscard]] int runGit(const QString &dir, const QStringList &args) {
    QProcess process;
    process.setWorkingDirectory(dir);
    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    env.insert(QStringLiteral("GIT_CONFIG_GLOBAL"), nullDevice());
    env.insert(QStringLiteral("GIT_CONFIG_SYSTEM"), nullDevice());
    process.setProcessEnvironment(env);
    QStringList isolatedArgs = {QStringLiteral("-c"), QStringLiteral("commit.gpgsign=false"),
                                QStringLiteral("-c"),
                                QStringLiteral("core.hooksPath=") + nullDevice()};
    isolatedArgs += args;
    process.start(QStringLiteral("git"), isolatedArgs);
    if (!process.waitForFinished(15000)) return -1;
    return process.exitCode();
}

QQuickItem *findQuickItemByObjectName(QQuickItem *root, const QString &objectName) {
    if (root == nullptr) {
        return nullptr;
    }
    if (root->objectName() == objectName) {
        return root;
    }
    for (QQuickItem *child : root->childItems()) {
        if (QQuickItem *found = findQuickItemByObjectName(child, objectName)) {
            return found;
        }
    }
    return nullptr;
}

void sendStandardKey(QQuickWindow *window, QKeySequence::StandardKey key) {
    const QKeySequence sequence(key);
    if (window == nullptr || sequence.isEmpty()) {
        return;
    }
    const QKeyCombination combo = sequence[0];
    QKeyEvent press(QEvent::KeyPress, combo.key(), combo.keyboardModifiers());
    QKeyEvent release(QEvent::KeyRelease, combo.key(), combo.keyboardModifiers());
    QCoreApplication::sendEvent(window, &press);
    QCoreApplication::sendEvent(window, &release);
}

void runFakeServerChecks(const QString &stateRoot) {
    const QString fakePath = QStringLiteral(STEER_SOURCE_DIR "/tests/quickidea/fake_server.py");
    check(QFileInfo::exists(fakePath), "fake server：夹具存在");
    if (!QFileInfo::exists(fakePath)) {
        return;
    }
    const QString fakeRoot = stateRoot + QStringLiteral("/quickidea-fake-project");
    QDir(fakeRoot).removeRecursively();
    QDir().mkpath(fakeRoot);
    const QString fakeFile = fakeRoot + QStringLiteral("/main.cpp");
    const QString renameFile = fakeRoot + QStringLiteral("/rename.cpp");
    const QString conflictFile = fakeRoot + QStringLiteral("/conflict.cpp");
    if (!writeText(fakeFile, "int main() { return 0; }\n") ||
        !writeText(renameFile,
                   "int alpha = 1;\nint beta = alpha + 2;\n// alpha comment\n"
                   "const char* msg = \"alpha string\";\n") ||
        !writeText(conflictFile, "line1\nline2\n")) {
        check(false, "fake server：写夹具文件失败");
        return;
    }
    quickidea::IdeServerHost host;
    host.setServerHome(stateRoot + QStringLiteral("/quickidea-fake-home"));
    host.setExecutableOverride(fakePath);
    qputenv("FAKE_DOC_EDIT_FAILURES", "1");
    quickidea::QuickIdeaController controller(&host, QStringLiteral("fake-doc-edit"));
    qunsetenv("FAKE_DOC_EDIT_FAILURES");
    check(waitUntil([&] { return controller.serverReady(); }, 6000),
          "fake server：doc_edit 失败夹具握手就绪");
    controller.openProject(fakeRoot);
    check(waitUntil([&] { return controller.projectOpen(); }, 6000),
          "fake server：open_project 完成");
    controller.openFile(fakeFile);
    check(waitUntil(
              [&] { return controller.activePath() == QFileInfo(fakeFile).canonicalFilePath(); },
              5000),
          "fake server：打开 main.cpp");
    quickmirror::view::EditorView view;
    controller.attachPaneEditor(QStringLiteral("pane-1"), &view);
    check(waitUntil([&] { return controller.activeEditor() == &view; }, 2000),
          "fake server：无 QML 的 EditorView 绑定到活动文档");
    view.insertAt(0, QStringLiteral("// fake-fail\n"));
    check(waitUntil(
              [&] { return controller.saveErrorText().contains(QStringLiteral("同步编辑失败")); },
              5000),
          "fake server：doc_edit 非 outOfSync 失败上报且保留本地编辑");
    controller.retrySave();
    check(waitUntil([&] { return readText(fakeFile).startsWith(QStringLiteral("// fake-fail\n")); },
                    5000),
          "fake server：失败编辑放回队列，重试 doc_edit 后成功落盘");
    check(waitUntil([&] { return !controller.activeDirty(); }, 4000),
          "fake server：重试后文档恢复已保存态");

    // 文件重命名取消请求参数键必须是 id（sidecar cancel_request 读 id）。
    controller.requestFileRename(fakeFile);
    check(controller.renameFileDialogVisible(), "fake server：文件重命名对话框打开");
    controller.submitFileRenameDialog(QStringLiteral("renamed.cpp"));
    controller.cancelFileRenameDialog();
    QJsonValue cancelIdsResult;
    bool cancelIdsDone = false;
    controller.client()->invoke(
        QStringLiteral("fake_cancel_ids"), {},
        [&cancelIdsResult, &cancelIdsDone](const quickidea::RpcResult &result) {
            if (result.ok) {
                cancelIdsResult = result.result;
            }
            cancelIdsDone = true;
        });
    check(waitUntil([&] { return cancelIdsDone; }, 4000), "fake server：查询 cancel_request 记录");
    const QJsonArray cancelIds = cancelIdsResult.toArray();
    bool numericIds = cancelIds.size() >= 2;
    for (const auto &value : cancelIds) {
        if (!value.isDouble()) {
            numericIds = false;
        }
    }
    check(numericIds, "fake server：重命名取消发送 cancel_request{id} 参数键正确");

    // 符号重命名：LSP 结果跳过注释/字符串，客户端补充的额外 TextEdit 必须是 new_text；
    // fake server 会拒绝缺少 new_text 的 apply_workspace_edit。
    controller.openFile(renameFile);
    check(waitUntil(
              [&] {
                  return controller.activePath() == QFileInfo(renameFile).canonicalFilePath() &&
                         view.text().contains(QStringLiteral("alpha"));
              },
              4000),
          "fake server：打开 rename.cpp");
    controller.clearError();
    view.setCursorPosition(4);
    controller.requestRename();
    check(waitUntil(
              [&] { return controller.renameInPlaceActive() || controller.renameDialogVisible(); },
              4000),
          "fake server：prepare_rename 进入重命名态");
    if (controller.renameInPlaceActive()) {
        controller.openRenameDialogFromInPlace();
    }
    controller.submitRenameDialog(QStringLiteral("omega"));
    check(waitUntil(
              [&] {
                  return view.text().contains(QStringLiteral("// omega comment")) &&
                         view.text().contains(QStringLiteral("omega string")) &&
                         controller.errorMessage().isEmpty();
              },
              5000),
          "fake server：注释/字符串重命名额外编辑使用 new_text 并被接受");

    // 文档冲突：docPatched 与本地未同步编辑相遇 → 冲突态提供保留本地/重新加载并恢复保存。
    controller.openFile(conflictFile);
    check(waitUntil(
              [&] {
                  return controller.activePath() == QFileInfo(conflictFile).canonicalFilePath() &&
                         view.text() == QStringLiteral("line1\nline2\n") &&
                         controller.activeEditor() == &view;
              },
              4000),
          "fake server：打开 conflict.cpp");
    const QVariantList openDocs = controller.openDocuments();
    const int conflictDocId =
        openDocs.at(controller.activeIndex()).toMap().value(QStringLiteral("docId")).toInt();
    auto fakeExternalEdit = [&controller, conflictDocId](const QString &insert) {
        bool done = false;
        controller.client()->invoke(QStringLiteral("fake_external_edit"),
                                    QJsonObject{{QStringLiteral("doc"), conflictDocId},
                                                {QStringLiteral("from"), 0},
                                                {QStringLiteral("to"), 0},
                                                {QStringLiteral("insert"), insert}},
                                    [&done](const quickidea::RpcResult &) { done = true; });
        return waitUntil([&done] { return done; }, 3000);
    };
    view.insertAt(static_cast<int>(view.text().size()), QStringLiteral("\nlocal\n"));
    check(fakeExternalEdit(QStringLiteral("// external\n")),
          "fake server：注入外部 docPatched 编辑");
    check(waitUntil([&] { return controller.conflictActive(); }, 4000) &&
              !controller.conflictMessage().isEmpty(),
          "fake server：docPatched 冲突进入提示态");
    controller.resolveConflictReload();
    check(waitUntil(
              [&] {
                  return !controller.conflictActive() && !controller.activeDirty() &&
                         view.text().startsWith(QStringLiteral("// external\n")) &&
                         !view.text().contains(QStringLiteral("local")) &&
                         readText(conflictFile).startsWith(QStringLiteral("// external\n"));
              },
              5000),
          "fake server：冲突重新加载同步全部视图并恢复保存");
    view.insertAt(0, QStringLiteral("// keep-local\n"));
    check(fakeExternalEdit(QStringLiteral("// remote-again\n")) &&
              waitUntil([&] { return controller.conflictActive(); }, 4000),
          "fake server：再次注入 docPatched 冲突");
    controller.resolveConflictKeepLocal();
    check(waitUntil(
              [&] {
                  const QString disk = readText(conflictFile);
                  return !controller.conflictActive() && !controller.activeDirty() &&
                         disk.startsWith(QStringLiteral("// keep-local\n")) &&
                         !disk.contains(QStringLiteral("remote-again"));
              },
              5000),
          "fake server：冲突保留本地覆盖服务端并恢复保存");

    // Git 冲突对话框取消：仅关闭，不得把 MERGED 版本写回文件。
    const QString beforeCancel = readText(conflictFile);
    controller.git()->loadConflictVersions(conflictFile);
    check(waitUntil([&] { return controller.git()->conflictVisible(); }, 3000),
          "fake server：Git 冲突版本载入");
    controller.git()->resolveConflict(QString());
    check(!controller.git()->conflictVisible(), "fake server：Git 冲突取消关闭对话框");
    pump(60);
    check(readText(conflictFile) == beforeCancel, "fake server：Git 冲突取消不改写工作区文件");

    // 目录覆盖方向：右→左后仍保持左右根顺序，后续左→右不得反转。
    const QString leftDir = fakeRoot + QStringLiteral("/merge-left");
    const QString rightDir = fakeRoot + QStringLiteral("/merge-right");
    QDir().mkpath(leftDir);
    QDir().mkpath(rightDir);
    (void)writeText(leftDir + QStringLiteral("/a.txt"), QByteArrayLiteral("L1\n"));
    (void)writeText(rightDir + QStringLiteral("/a.txt"), QByteArrayLiteral("R1\n"));
    controller.git()->mergeDirectoryPath(QStringLiteral("a.txt"), false, leftDir, rightDir);
    check(
        waitUntil(
            [&] { return readText(leftDir + QStringLiteral("/a.txt")) == QStringLiteral("R1\n"); },
            4000),
        "fake server：目录覆盖右→左方向正确");
    pump(60);
    (void)writeText(leftDir + QStringLiteral("/a.txt"), QByteArrayLiteral("L2\n"));
    controller.git()->mergeDirectoryPath(QStringLiteral("a.txt"), true, leftDir, rightDir);
    check(
        waitUntil(
            [&] { return readText(rightDir + QStringLiteral("/a.txt")) == QStringLiteral("L2\n"); },
            4000),
        "fake server：目录覆盖左→右方向未反转");

    // 保存阻塞后继续输入再关闭标签页：flush 闸门必须 fail-fast，不得永久挂起。
    const QString blockedRoot = stateRoot + QStringLiteral("/quickidea-fake-blocked-project");
    QDir(blockedRoot).removeRecursively();
    QDir().mkpath(blockedRoot);
    const QString blockedFile = blockedRoot + QStringLiteral("/main.cpp");
    if (writeText(blockedFile, QByteArrayLiteral("int main() { return 0; }\n"))) {
        quickidea::IdeServerHost blockedHost;
        blockedHost.setServerHome(stateRoot + QStringLiteral("/quickidea-fake-blocked-home"));
        blockedHost.setExecutableOverride(fakePath);
        qputenv("FAKE_DOC_EDIT_UNAVAILABLE", "1");
        quickidea::QuickIdeaController blockedController(&blockedHost,
                                                         QStringLiteral("fake-doc-blocked"));
        qunsetenv("FAKE_DOC_EDIT_UNAVAILABLE");
        check(waitUntil([&] { return blockedController.serverReady(); }, 6000),
              "fake server：unavailable 失败夹具握手就绪");
        blockedController.openProject(blockedRoot);
        check(waitUntil([&] { return blockedController.projectOpen(); }, 6000),
              "fake server：阻塞夹具 open_project 完成");
        blockedController.openFile(blockedFile);
        check(waitUntil(
                  [&] {
                      return blockedController.activePath() ==
                             QFileInfo(blockedFile).canonicalFilePath();
                  },
                  5000),
              "fake server：阻塞夹具打开 main.cpp");
        quickmirror::view::EditorView blockedView;
        blockedController.attachPaneEditor(QStringLiteral("pane-1"), &blockedView);
        check(waitUntil([&] { return blockedController.activeEditor() == &blockedView; }, 2000),
              "fake server：阻塞夹具绑定 EditorView");
        blockedView.insertAt(0, QStringLiteral("// blocked-1\n"));
        check(waitUntil(
                  [&] {
                      return blockedController.saveErrorText().contains(
                          QStringLiteral("同步编辑失败"));
                  },
                  5000),
              "fake server：unavailable doc_edit 失败进入阻塞保存态");
        blockedView.insertAt(0, QStringLiteral("// blocked-2\n"));
        blockedController.clearError();
        const int docsBeforeClose = static_cast<int>(blockedController.openDocuments().size());
        blockedController.closeActiveTab();
        check(waitUntil(
                  [&] {
                      return static_cast<int>(blockedController.openDocuments().size()) <
                                 docsBeforeClose ||
                             !blockedController.errorMessage().isEmpty();
                  },
                  1500),
              "fake server：阻塞后继续输入再 closeActiveTab 关闭成功或报错（不挂起）");
    } else {
        check(false, "fake server：阻塞夹具写文件失败");
    }
}

}  // namespace

int runQuickIdea(QQuickWindow *window, QQuickItem *selfTest) {
    const QString stateRoot = qEnvironmentVariable("STEER_STATE_ROOT");
    const QString projectDir = stateRoot + QStringLiteral("/quickidea-project");
    const QString worktreeDir = stateRoot + QStringLiteral("/quickidea-worktree");
    QDir(projectDir).removeRecursively();
    QDir(worktreeDir).removeRecursively();
    QDir().mkpath(projectDir);

    const QString mainPath = projectDir + QStringLiteral("/main.cpp");
    const QString readmePath = projectDir + QStringLiteral("/README.md");
    if (!writeText(mainPath,
                   "// foo comment\n"
                   "int main() {   \n"
                   "  int foo = 1;   \n"
                   "  const char* note = \"foo in string\";\n"
                   "  return foo;\n"
                   "}\n") ||
        !writeText(readmePath,
                   "# Demo\n\nhello foo world\nsecond foo line\n\n```cpp\nint code = 0;\n```\n")) {
        check(false, "QUICKIDEA 夹具：写项目文件失败");
        return 1;
    }
    int gitSetup = 0;
    gitSetup += runGit(projectDir, {QStringLiteral("init"), QStringLiteral("-q"),
                                    QStringLiteral("-b"), QStringLiteral("main")});
    gitSetup += runGit(projectDir, {QStringLiteral("config"), QStringLiteral("user.email"),
                                    QStringLiteral("qi@example.com")});
    gitSetup += runGit(projectDir, {QStringLiteral("config"), QStringLiteral("user.name"),
                                    QStringLiteral("QuickIdea Test")});
    gitSetup += runGit(projectDir, {QStringLiteral("add"), QStringLiteral(".")});
    gitSetup += runGit(projectDir,
                       {QStringLiteral("commit"), QStringLiteral("-qm"), QStringLiteral("init")});
    check(gitSetup == 0, "QUICKIDEA 夹具：临时 git 仓库初始化/提交");
    const int wtCreate =
        runGit(projectDir, {QStringLiteral("worktree"), QStringLiteral("add"),
                            QStringLiteral("-qb"), QStringLiteral("feature"), worktreeDir});
    check(wtCreate == 0 && QFileInfo::exists(worktreeDir + QStringLiteral("/main.cpp")),
          "QUICKIDEA 夹具：临时 git 项目 + feature worktree");

    // spec：正式 QuickIdea 注册元数据
    const QJsonObject quickSpec =
        QJsonDocument::fromJson(
            call(selfTest, "sheetSpecJson", QStringLiteral("quickidea"), {}, 1).toString().toUtf8())
            .object();
    check(quickSpec.value(QStringLiteral("hosting")).toString() == QLatin1String("qml") &&
              quickSpec.value(QStringLiteral("restore")).toString() == QLatin1String("auto") &&
              quickSpec.value(QStringLiteral("termination")).toString() ==
                  QLatin1String("graceful") &&
              quickSpec.value(QStringLiteral("graceMs")).toInt() == 2000,
          "注册：quickidea qml / restore auto / graceful(2000)");

    const QString sheetId = call(selfTest, "setupQuickIdea", projectDir, {}, 1).toString();
    check(!sheetId.isEmpty() &&
              call(selfTest, "sheetKind", sheetId, {}, 1).toString() == QLatin1String("quickidea"),
          "入口：instantiate quickidea 成功登记");
    check(call(selfTest, "hasOpenSheet", sheetId, {}, 1).toBool(),
          "注册：常驻 body 层登记 QuickIdea sheet");

    QPointer<QQuickItem> body;
    check(waitUntil(
              [&] {
                  body = findSheetBody(window, QStringLiteral("quickIdeaSheet"), sheetId);
                  return body != nullptr;
              },
              5000),
          "body 就位：QuickIdeaSheet");
    if (!body) return 1;
    auto *controller = qobject_cast<quickidea::QuickIdeaController *>(
        body->property("controller").value<QObject *>());
    check(controller != nullptr, "controller：QuickIdeaController 可从 Sheet 取得");
    if (!controller) return 1;
    check(call(selfTest, "terminalForceHooked", sheetId, {}, 1).toBool(),
          "契约：QuickIdea forceHook 已登记（graceful 义务）");

    const bool started = waitUntil(
        [&] {
            return controller->property("serverReady").toBool() &&
                   controller->property("projectOpen").toBool();
        },
        20000);
    check(started, "sidecar：握手就绪并打开项目（真实 openidea-server）");
    if (!started) return 1;

    check(controller->editorFontSize() == 13 &&
              qFuzzyCompare(controller->editorLineHeight(), 1.55) && controller->gutterVisible(),
          "设置：默认字号 13 / 行高 1.55 / 行号 true（SettingsStore quickidea 缺省值）");
    check(controller->activeEditor() == nullptr && controller->layout()->panes().size() == 1 &&
              controller->layout()->paneActiveDoc(QStringLiteral("pane-1")).isEmpty(),
          "布局：初始单 pane 空工作区");

    check(waitUntil([&] { return controller->fileTree()->rowCount() >= 2; }, 5000),
          "文件树：fs_read_dir 懒加载根目录（≥2 项）");

    // 打开 main.cpp → 真实 EditorView 绑定
    controller->openFile(mainPath);
    check(waitUntil(
              [&] {
                  return controller->activePath() == QFileInfo(mainPath).canonicalFilePath() &&
                         controller->activeEditor() != nullptr;
              },
              8000),
          "打开文档：main.cpp 激活并绑定 EditorView");
    auto *editor = qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor());
    check(editor != nullptr && editor->text().contains(QStringLiteral("int main")),
          "编辑器：QuickMirror EditorView 载入真实文本");
    if (!editor) return 1;

    // 即时保存：本地编辑 → doc_edit → doc_save 自动落盘（无需保存动作）
    editor->insertAt(0, QStringLiteral("// autosave\n"));
    check(waitUntil([&] { return readText(mainPath).startsWith(QStringLiteral("// autosave\n")); },
                    6000),
          "即时保存：本地编辑自动写盘（无保存动作）");
    check(controller->saveErrorText().isEmpty(), "状态：自动保存成功静默（无 saveError）");

    // LSP format：真实 sidecar 的 TextEdit 线格式是 new_text；应用后文本不得被清空。
    const bool lspReady =
        waitUntil([&] { return controller->lspStatusTone() == QLatin1String("ok"); }, 15000);
    if (lspReady) {
        controller->assist()->formatDocument();
        check(waitUntil(
                  [&] {
                      auto *current =
                          qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor());
                      return current != nullptr &&
                             current->text().contains(QStringLiteral("int main")) &&
                             !current->text().contains(QStringLiteral("int foo = 1;   ")) &&
                             !current->text().isEmpty();
                  },
                  10000),
              "LSP format：new_text 应用后文档非空且去除行尾空白");
    } else {
        check(false, "LSP format：语言服务器就绪（需要 clangd）");
    }

    // 重命名：真 sidecar 应用客户端补充的注释/字符串编辑（new_text 协议）
    if (lspReady) {
        auto *renameEditor =
            qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor());
        const int codePos =
            renameEditor != nullptr
                ? static_cast<int>(renameEditor->text().indexOf(QStringLiteral("int foo")))
                : -1;
        if (renameEditor != nullptr && codePos >= 0) {
            renameEditor->setCursorPosition(codePos + 4);
            controller->requestRename();
            const bool renameReady = waitUntil(
                [&] {
                    return controller->renameInPlaceActive() || controller->renameDialogVisible();
                },
                8000);
            if (renameReady) {
                if (controller->renameInPlaceActive()) {
                    controller->openRenameDialogFromInPlace();
                }
                controller->submitRenameDialog(QStringLiteral("fooRenamed"));
            }
            check(renameReady && waitUntil(
                                     [&] {
                                         auto *current =
                                             qobject_cast<quickmirror::view::EditorView *>(
                                                 controller->activeEditor());
                                         return current != nullptr &&
                                                current->text().contains(
                                                    QStringLiteral("// fooRenamed comment")) &&
                                                current->text().contains(
                                                    QStringLiteral("\"fooRenamed in string\"")) &&
                                                controller->errorMessage().isEmpty();
                                     },
                                     8000),
                  "重命名：注释/字符串补充编辑以 new_text 被真 sidecar 接受");
            controller->saveActive();
            check(waitUntil(
                      [&] {
                          const QString disk = readText(mainPath);
                          return disk.contains(QStringLiteral("// fooRenamed comment")) &&
                                 disk.contains(QStringLiteral("\"fooRenamed in string\""));
                      },
                      5000),
                  "重命名：真 sidecar 接受后保存落盘");
        } else {
            check(false, "重命名：活动编辑器文本可定位 foo");
        }
    }

    // 打开 Markdown 文档 → Markdown 解析块（预览可见时才解析）
    controller->openFile(readmePath);
    check(waitUntil(
              [&] {
                  return controller->activePath() == QFileInfo(readmePath).canonicalFilePath() &&
                         controller->activeEditor() != nullptr;
              },
              8000),
          "打开文档：README.md 激活");
    controller->setMarkdownPreviewVisible(true);
    check(waitUntil([&] { return controller->markdown()->blocks().size() >= 2; }, 4000),
          "Markdown：预览可见时解析产出标题/段落块");
    controller->setMarkdownPreviewVisible(false);

    // 多 pane 共享文档：把 main.cpp 复制拆出右 pane，编辑同步
    const QString mainKey = QFileInfo(mainPath).canonicalFilePath();
    const QString paneId = controller->layout()->activePaneId();
    auto *viewBeforeSwitch =
        qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor());
    controller->layout()->activateTab(paneId, mainKey);
    check(waitUntil([&] { return controller->activePath() == mainKey; }, 4000) &&
              viewBeforeSwitch != nullptr &&
              qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor()) ==
                  viewBeforeSwitch,
          "分屏：切换 tab 不重建 EditorView（Repeater 只跟随 pane 结构）");
    check(controller->layout()->duplicateOnEdge(mainKey, paneId, QStringLiteral("right")),
          "分屏：duplicateOnEdge 把当前文档拆入新 pane");
    check(waitUntil([&] { return controller->layout()->panes().size() == 2; }, 2000),
          "分屏：panes 模型更新为 2 个 pane");
    check(controller->layout()->containsDoc(mainKey), "共享文档：两个 pane 同时持有 main.cpp");
    auto editorViews = [&]() {
        QVector<quickmirror::view::EditorView *> views;
        std::function<void(QQuickItem *)> walk = [&](QQuickItem *item) {
            if (auto *view = qobject_cast<quickmirror::view::EditorView *>(item)) {
                views.append(view);
            }
            for (QQuickItem *child : item->childItems()) walk(child);
        };
        walk(window->contentItem());
        return views;
    };
    int sharedViewCount = 0;
    waitUntil(
        [&] {
            sharedViewCount = 0;
            for (quickmirror::view::EditorView *view : editorViews()) {
                if (view->text().startsWith(QStringLiteral("// autosave\n"))) ++sharedViewCount;
            }
            return sharedViewCount >= 2;
        },
        4000);
    check(sharedViewCount >= 2, "共享文档：两 pane EditorView 文本一致（SharedEditorState）");
    editor = qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor());
    if (editor != nullptr) {
        editor->insertAt(0, QStringLiteral("// shared\n"));
        bool synced = false;
        waitUntil(
            [&] {
                int count = 0;
                for (quickmirror::view::EditorView *view : editorViews()) {
                    if (view->text().startsWith(QStringLiteral("// shared\n// autosave\n"))) {
                        ++count;
                    }
                }
                synced = count >= 2;
                return synced;
            },
            4000);
        check(synced, "共享文档：任一 pane 编辑同步到另一 pane");
    } else {
        check(false, "共享文档：活动编辑器可取得");
    }

    // 分屏中缝绑定：setSplitRatio 后中缝 delegate 必须随 geometryRevision 重算，
    // 中心与 paneRects 给出的分屏边界一致（防止 invokable 读取丢失绑定依赖）。
    if (QQuickItem *paneItem = findQuickItemByObjectName(window->contentItem(),
                                                         QStringLiteral("quickIdeaEditorPane"))) {
        const QVariantList splitIds = controller->layout()->splitIds();
        const QString splitId = splitIds.isEmpty() ? QString() : splitIds.first().toString();
        QQuickItem *seam = splitId.isEmpty()
                               ? nullptr
                               : findQuickItemByObjectName(
                                     paneItem, QStringLiteral("quickIdeaEditorSeam:") + splitId);
        if (paneItem->width() > 0 && seam != nullptr) {
            controller->layout()->setSplitRatio(splitId, 0.3);
            const bool seamAligned = waitUntil(
                [&] {
                    const QVariantMap split = controller->layout()->splitGeometry(splitId);
                    if (split.isEmpty()) {
                        return false;
                    }
                    const bool horizontal =
                        split.value(QStringLiteral("orientation")).toString() == QLatin1String("h");
                    const double ratio = split.value(QStringLiteral("ratio")).toDouble();
                    const double boundaryNorm =
                        horizontal ? split.value(QStringLiteral("x")).toDouble() +
                                         split.value(QStringLiteral("w")).toDouble() * ratio
                                   : split.value(QStringLiteral("y")).toDouble() +
                                         split.value(QStringLiteral("h")).toDouble() * ratio;
                    double boundary = -1.0;
                    for (const QVariant &value : controller->layout()->paneRects()) {
                        const QVariantMap rect = value.toMap();
                        const double edge = horizontal
                                                ? rect.value(QStringLiteral("x")).toDouble() +
                                                      rect.value(QStringLiteral("w")).toDouble()
                                                : rect.value(QStringLiteral("y")).toDouble() +
                                                      rect.value(QStringLiteral("h")).toDouble();
                        if (std::abs(edge - boundaryNorm) < 1e-6) {
                            boundary = edge;
                            break;
                        }
                    }
                    if (boundary < 0.0) {
                        return false;
                    }
                    const QPointF origin = seam->mapToItem(paneItem, QPointF(0, 0));
                    const double seamCenter = horizontal ? origin.x() + seam->width() / 2.0
                                                         : origin.y() + seam->height() / 2.0;
                    const double paneSpan = horizontal ? paneItem->width() : paneItem->height();
                    return std::abs(seamCenter - boundary * paneSpan) < 1.0;
                },
                2000);
            check(seamAligned, "分屏中缝：setSplitRatio 后中缝 delegate 与 paneRects 边界一致");
            controller->layout()->setSplitRatio(splitId, 0.5);
        } else {
            check(false, "分屏中缝：可定位 editorPane 与 split seam delegate");
        }
    } else {
        check(false, "分屏中缝：可定位 quickIdeaEditorPane");
    }

    // FindBar
    controller->openFind(false);
    controller->setFindQuery(QStringLiteral("foo"));
    check(waitUntil([&] { return controller->findMatchCount() >= 2; }, 2000),
          "FindBar：当前文档查询匹配计数");
    controller->findNext();
    controller->closeFind();
    check(!controller->findVisible() && controller->findMatchCount() == 0,
          "FindBar：关闭清理匹配状态");

    // Cmd+F 快捷键：WindowShortcut + 焦点在 Sheet 子树内才激活（offscreen 合成按键）。
    if (QQuickItem *editorFocus = qobject_cast<QQuickItem *>(controller->activeEditor())) {
        controller->closeFind();
        if (QQuickItem *content = window->contentItem()) {
            content->forceActiveFocus();
        }
        pump(40);
        sendStandardKey(window, QKeySequence::Find);
        pump(40);
        check(!controller->findVisible(),
              "Shortcut：焦点不在 QuickIdea Sheet 内时 Cmd+F 不打开 FindBar");
        editorFocus->forceActiveFocus();
        pump(40);
        sendStandardKey(window, QKeySequence::Find);
        check(waitUntil([&] { return controller->findVisible(); }, 2000),
              "Shortcut：编辑器焦点下 Cmd+F 打开 FindBar（offscreen）");
        controller->closeFind();
    } else {
        check(false, "Shortcut：活动 EditorView 可取得用于焦点测试");
    }

    // 范围搜索：file / directory / project
    controller->searchInFile(readmePath);
    controller->startSearch(QStringLiteral("foo"), false, false, false, QString(), QString());
    check(
        waitUntil(
            [&] { return !controller->searching() && controller->searchResults()->rowCount() > 0; },
            8000),
        "搜索：file scope 流式结果命中 README.md");
    const QString fileScopeSummary = controller->searchSummary();
    controller->searchInDirectory(projectDir);
    controller->startSearch(QStringLiteral("foo"), false, false, false, QString(), QString());
    check(waitUntil(
              [&] {
                  return !controller->searching() &&
                         controller->searchSummary() != fileScopeSummary;
              },
              8000),
          "搜索：directory scope 查询完成");
    controller->searchProject();
    controller->startSearch(QStringLiteral("foo"), false, false, false, QString(), QString());
    check(waitUntil(
              [&] {
                  return !controller->searching() &&
                         controller->searchSummary().contains(QStringLiteral("个文件"));
              },
              8000),
          "搜索：project scope 查询完成并生成摘要");
    controller->clearSearchScope();

    // Search Everywhere
    controller->openSearchEverywhere(QStringLiteral("files"));
    controller->setSearchEverywhereQuery(QStringLiteral("main"));
    check(waitUntil([&] { return !controller->searchEverywhereResults().empty(); }, 5000),
          "Search Everywhere：find_files 返回结果");
    controller->closeSearchEverywhere();

    // Git：自动保存后可刷新出变更，Diff 查看器有数据
    controller->git()->refresh();
    check(waitUntil([&] { return controller->git()->changes()->count() > 0; }, 5000),
          "Git：检查到工作区变更");
    controller->git()->openDiff(mainPath, false);
    check(waitUntil([&] { return controller->git()->diffVisible(); }, 5000),
          "Git Diff：openDiff 打开查看器");
    controller->git()->closeDiff();

    // Worktree 列表 / 切换当前 Sheet
    controller->refreshWorktrees();
    check(waitUntil([&] { return controller->worktrees().size() >= 2; }, 5000),
          "worktree：vcs_worktrees 列出主树 + feature");
    bool hasFeature = false;
    bool mainCurrent = false;
    for (const QVariant &entry : controller->worktrees()) {
        const QVariantMap map = entry.toMap();
        if (map.value(QStringLiteral("branch")).toString() == QLatin1String("feature")) {
            hasFeature = true;
        }
        if (map.value(QStringLiteral("current")).toBool()) {
            mainCurrent = map.value(QStringLiteral("branch")).toString() == QLatin1String("main");
        }
    }
    check(hasFeature && mainCurrent, "worktree：列表含 feature 且当前标 main");

    // 设置写回：SettingsStore -> quickidea -> controller 同步
    controller->setEditorFontSize(15);
    check(waitUntil([&] { return controller->editorFontSize() == 15; }, 2000),
          "设置：字号写回 SettingsStore 并同步 controller");
    check(!controller->setShortcut(QStringLiteral("hover"), QStringLiteral("F12")),
          "设置：快捷键冲突（F12 已用于跳转定义）被拒绝");
    check(controller->setShortcut(QStringLiteral("hover"), QString()),
          "设置：快捷键空序列允许禁用命令");
    controller->setShortcut(QStringLiteral("hover"), QStringLiteral("F1"));

    // 悬浮修饰键状态机的 QML 事件投递级验证（对标 OpenIDEA navigationModifier.ts：修饰键由
    // 键盘事件显式推送，指针静止时按/松 ⌘ 也必须迁移状态）。真实 QKeyEvent 经窗口 →
    // 焦点 EditorView → keyHandler → handleEditorKey → HoverController::modifiersChanged。
    {
        check(editor != nullptr, "悬浮状态机：取得活动 EditorView");
        auto *hoverCtl = controller->hover();
        check(hoverCtl != nullptr, "悬浮状态机：取得 HoverController");
        if (editor != nullptr && hoverCtl != nullptr) {
            editor->forceActiveFocus();
            check(waitUntil([editor] { return editor->hasActiveFocus(); }, 1000),
                  "悬浮状态机：编辑器取得焦点");
            // 主修饰键（macOS ⌘ / 其它 Ctrl）按下：经窗口投递 KeyPress（isAutoRepeat=false）。
            const Qt::Key primaryKey =
#ifdef Q_OS_MACOS
                Qt::Key_Meta;
#else
                Qt::Key_Control;
#endif
            const Qt::KeyboardModifiers primaryMod =
#ifdef Q_OS_MACOS
                Qt::MetaModifier;
#else
                Qt::ControlModifier;
#endif
            // 指针停在编辑器内（pointerMoved 由 HoverHandler 产生；此处直接推 C++ 以隔离指针
            // 注入——键盘投递路径才是本用例要证实的）。
            hoverCtl->pointerMoved(4);
            // 按下主修饰键：经窗口投递 KeyPress。断言用请求计数而非 hoverVisible——
            // 服务端对该位置可能返回空 hover（关键字处），状态机要证实的是「让位」与「恢复」
            // 是否由键盘事件驱动，而非服务端是否给出内容。
            const int beforePress = hoverCtl->hoverRequestCount();
            QKeyEvent metaPress(QEvent::KeyPress, primaryKey, primaryMod);
            QCoreApplication::sendEvent(window, &metaPress);
            check(waitUntil(
                      [&hoverCtl, beforePress] {
                          return !hoverCtl->hoverVisible() &&
                                 hoverCtl->hoverRequestCount() == beforePress;
                      },
                      700),
                  "悬浮状态机：按主修饰键（KeyPress 经窗口投递，指针静止）→ "
                  "文档弹窗让位且不再发悬浮请求");
            // 按住期间 500ms 计时器不得触发 hover 请求（跑事件循环 650ms，而非 sleep——
            // sleep 会阻塞 QTimer 派发，使断言失真）。
            pump(650);
            check(hoverCtl->hoverRequestCount() == beforePress,
                  "悬浮状态机：按住期间不发起普通悬浮请求");
            // 松开：KeyRelease 经窗口投递到 HoverController 的窗口级 eventFilter（modifiersChanged
            // 驱动状态迁移），500ms 后重新发起 hover 请求（无需移动鼠标）。
            QKeyEvent metaRelease(QEvent::KeyRelease, primaryKey, primaryMod);
            QCoreApplication::sendEvent(window, &metaRelease);
            check(waitUntil([&hoverCtl,
                             beforePress] { return hoverCtl->hoverRequestCount() > beforePress; },
                            2000),
                  "悬浮状态机：松开主修饰键（KeyRelease 经窗口投递，指针静止）→ 普通悬浮自动重启");
            // 窗口级跟踪（对标 OpenIDEA window-wide navigationModifier）：焦点切到非编辑器
            // 控件（Sheet 根）后按主修饰键，仍应进入链接态（HoverHandler 不依赖焦点）。
            auto *focusSink = steer::boundary::qt::createQt<QQuickItem>(window->contentItem());
            focusSink->forceActiveFocus();
            check(waitUntil([editor] { return !editor->hasActiveFocus(); }, 1000),
                  "悬浮状态机：焦点移出编辑器（窗口级跟踪前置）");
            hoverCtl->pointerMoved(4);
            const int beforePress2 = hoverCtl->hoverRequestCount();
            QKeyEvent metaPress2(QEvent::KeyPress, primaryKey, primaryMod);
            QCoreApplication::sendEvent(window, &metaPress2);
            pump(650);
            check(hoverCtl->hoverRequestCount() == beforePress2,
                  "悬浮状态机：焦点不在编辑器时按住主修饰键期间不发起悬浮请求（窗口级跟踪生效）");
            QKeyEvent metaRelease2(QEvent::KeyRelease, primaryKey, primaryMod);
            QCoreApplication::sendEvent(window, &metaRelease2);
            check(waitUntil([&hoverCtl,
                             beforePress2] { return hoverCtl->hoverRequestCount() > beforePress2; },
                            2000),
                  "悬浮状态机：焦点不在编辑器时松开主修饰键 → 悬浮重启（窗口级跟踪生效）");
            editor->forceActiveFocus();
            hoverCtl->pointerLeft();
        }
    }

    // 截图（可选）
    const QString shotDir = qEnvironmentVariable("STEER_SELFTEST_SHOT_DIR");
    if (!shotDir.isEmpty()) {
        QDir().mkpath(shotDir);
        check(window->grabWindow().save(shotDir + QStringLiteral("/quickidea_sheet.png")),
              "截图：quickidea_sheet.png 落盘");
    }

    // 恢复到单 pane 后切换 worktree（flush → open_project 新根 → 清空布局）
    controller->switchWorktree(worktreeDir);
    check(waitUntil(
              [&] {
                  return controller->projectRoot() == QFileInfo(worktreeDir).canonicalFilePath() &&
                         controller->layout()->panes().size() == 1 &&
                         controller->layout()->paneActiveDoc(QStringLiteral("pane-1")).isEmpty();
              },
              12000),
          "worktree 切换：同 window open_project 到 feature，旧文档/布局清理");
    check(waitUntil([&] { return controller->titleHint().contains(QStringLiteral("feature")); },
                    5000),
          "worktree 切换：标题提示跟随分支 feature");
    controller->openFile(worktreeDir + QStringLiteral("/main.cpp"));
    check(waitUntil(
              [&] {
                  return controller->activePath() ==
                             QFileInfo(worktreeDir + QStringLiteral("/main.cpp"))
                                 .canonicalFilePath() &&
                         controller->activeEditor() != nullptr;
              },
              5000),
          "worktree 切换：新 worktree 中打开文档");
    check(waitUntil([&] { return controller->lspStatusTone() == QLatin1String("ok"); }, 15000),
          "worktree 切换：新 worktree 复用信任流程且 LSP 就绪（可补全/悬浮）");
    controller->switchWorktree(projectDir);
    check(
        waitUntil(
            [&] { return controller->projectRoot() == QFileInfo(projectDir).canonicalFilePath(); },
            10000),
        "worktree 切换：可切回主树");

    // graceful 关闭：flush 自动保存 → 摘常驻 body → 最后 window 退出 sidecar
    if (controller->activeEditor() == nullptr) {
        controller->openFile(mainPath);
        waitUntil([&] { return controller->activeEditor() != nullptr; }, 5000);
    }
    auto *editorAgain = qobject_cast<quickmirror::view::EditorView *>(controller->activeEditor());
    if (editorAgain != nullptr) {
        editorAgain->insertAt(0, QStringLiteral("// before-close\n"));
    } else {
        check(false, "生命周期：关闭前活动编辑器在场");
    }
    call(selfTest, "closeOnlySheet", {}, {}, 0);
    check(
        waitUntil([&] { return !call(selfTest, "hasOpenSheet", sheetId, {}, 1).toBool(); }, 10000),
        "生命周期：graceful drain 完成并摘除常驻 sheet");
    check(readText(mainPath).startsWith(QStringLiteral("// before-close\n")),
          "生命周期：关闭前 flush 在途自动保存落盘");
    check(waitUntil(
              [] {
                  return quickidea::IdeServerHost::instance()->stateName() ==
                             QLatin1String("stopped") &&
                         quickidea::IdeServerHost::instance()->windowCount() == 0;
              },
              5000),
          "生命周期：最后一个 QuickIdea window 释放后 sidecar 停止（无残留进程）");

    runFakeServerChecks(stateRoot);

    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
