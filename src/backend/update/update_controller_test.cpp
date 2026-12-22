// update_controller_test：UpdateController 本地 HTTP 端到端回归（无网络）。
// 覆盖：latest 302 → 清单解析 → 可用态/跳过 → 下载流式校验 sha256/Ed25519 → ready →
// apply job 与 helper 暂存 → 取消下载 → 包篡改拒绝 → 上次 apply 失败结果恢复。
// 验证：ctest -R update_controller 或 ./build/update_controller_test
#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QHostAddress>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <QStringList>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTemporaryDir>
#include <chrono>
#include <cstdio>
#include <functional>
#include <thread>

#include "update/UpdateController.h"

using steer::update::resolveMacInstallRoot;
using steer::update::UpdateController;

namespace {

int s_failures = 0;

void check(bool ok, const QString &what) {
    if (ok) {
        qDebug().noquote() << "PASS" << what;
    } else {
        qDebug().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

constexpr auto kAssetText = "test-update-package-v0.1.9";
constexpr auto kSha = "827b99e6814643c7216369fdc79f8028a26aad14a5f4b8c4bc789239c44a1f21";
constexpr auto kSig =
    "N/V5RIBzxev9h4xbtel9JqGpmdHQtPV0NtNuHBeVm78W+fF0bxs+I+k6VquYdNAeQngzfzN3TZoYY8gX/R8wBA==";

QByteArray manifestBytes() {
    const QJsonObject pkg{
        {QStringLiteral("platform"), QStringLiteral("macos")},
        {QStringLiteral("arch"), QStringLiteral("arm64")},
        {QStringLiteral("kind"), QStringLiteral("dmg")},
        {QStringLiteral("file"), QStringLiteral("Steer-v0.1.9-macos-arm64.dmg")},
        {QStringLiteral("size"), 26},
        {QStringLiteral("sha256"), QString::fromLatin1(kSha)},
        {QStringLiteral("signature"), QString::fromLatin1(kSig)},
    };
    const QJsonObject manifest{
        {QStringLiteral("schemaVersion"), 1},
        {QStringLiteral("tag"), QStringLiteral("v0.1.9")},
        {QStringLiteral("version"), QStringLiteral("v0.1.9")},
        {QStringLiteral("notes"), QStringLiteral("v0.1.9 release")},
        {QStringLiteral("packages"), QJsonArray{pkg}},
    };
    return QJsonDocument(manifest).toJson(QJsonDocument::Compact);
}

class Fixture {
public:
    Fixture() {
        QObject::connect(&server, &QTcpServer::newConnection, &server, [this]() {
            while (QTcpSocket *socket = server.nextPendingConnection()) {
                QObject::connect(socket, &QTcpSocket::readyRead, socket, [this, socket]() {
                    const QByteArray buf =
                        socket->property("buf").toByteArray() + socket->readAll();
                    socket->setProperty("buf", buf);
                    if (!buf.contains("\r\n\r\n")) return;
                    const QList<QByteArray> parts = buf.split('\n').value(0).trimmed().split(' ');
                    const QString path =
                        parts.size() >= 2 ? QString::fromLatin1(parts.at(1)) : QString();
                    paths.append(path);
                    handle(socket, path);
                });
            }
        });
    }

    bool listen() { return server.listen(QHostAddress::LocalHost, 0); }
    int port() const { return static_cast<int>(server.serverPort()); }

    QTcpServer server;
    QByteArray manifest;
    QByteArray asset = QByteArray(kAssetText);
    QString tag = QStringLiteral("v0.1.9");
    bool redirectLatest = true;
    bool stallAsset = false;
    bool corruptAsset = false;
    int metadataStatus = 200;
    QStringList paths;

private:
    static void respond(QTcpSocket *socket, int status, const QByteArray &reason,
                        const QByteArray &headers, const QByteArray &body) {
        QByteArray response = "HTTP/1.1 " + QByteArray::number(status) + " " + reason + "\r\n";
        response += "Content-Length: " + QByteArray::number(body.size()) + "\r\n";
        response += "Connection: close\r\n";
        response += headers;
        response += "\r\n";
        response += body;
        socket->write(response);
        socket->flush();
        socket->disconnectFromHost();
    }

    void handle(QTcpSocket *socket, const QString &path) const {
        const QString latestPath =
            QStringLiteral("/dspo/Qink/releases/latest/download/steer-update.json");
        const QString versionedManifest =
            QStringLiteral("/dspo/Qink/releases/download/%1/steer-update.json").arg(tag);
        const QString assetPath =
            QStringLiteral("/dspo/Qink/releases/download/%1/Steer-%1-macos-arm64.dmg").arg(tag);
        if (path == latestPath) {
            if (metadataStatus != 200) {
                respond(socket, metadataStatus, "Status", {}, {});
                return;
            }
            if (redirectLatest) {
                const QByteArray location = QStringLiteral("http://127.0.0.1:%1%2")
                                                .arg(port())
                                                .arg(versionedManifest)
                                                .toUtf8();
                respond(socket, 302, "Found", "Location: " + location + "\r\n", {});
            } else {
                respond(socket, 200, "OK", "Content-Type: application/json\r\n", manifest);
            }
            return;
        }
        if (path == versionedManifest) {
            if (metadataStatus != 200) {
                respond(socket, metadataStatus, "Status", {}, {});
                return;
            }
            respond(socket, 200, "OK", "Content-Type: application/json\r\n", manifest);
            return;
        }
        if (path == assetPath) {
            if (stallAsset) return;
            QByteArray body = asset;
            if (corruptAsset && !body.isEmpty()) body[0] = body[0] == 'X' ? 'Y' : 'X';
            respond(socket, 200, "OK", "Content-Type: application/octet-stream\r\n", body);
            return;
        }
        respond(socket, 404, "Not Found", {}, {});
    }
};

bool waitFor(const std::function<bool()> &predicate, int timeoutMs = 4000) {
    QElapsedTimer timer;
    timer.start();
    while (!predicate() && timer.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    return predicate();
}

QString writeHelper(const QString &dir) {
    const QString path = QDir(dir).filePath(QStringLiteral("SteerUpdater"));
    QFile file(path);
    if (file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        file.write("#!/bin/sh\nexit 0\n");
        file.close();
        QFile::setPermissions(
            path, QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner);
    }
    return path;
}

UpdateController::Options baseOptions(const QString &endpoint, const QString &stateRoot,
                                      const QString &helper, const QString &installRoot) {
    UpdateController::Options options;
    options.endpoint = endpoint;
    options.platform = QStringLiteral("macos");
    options.arch = QStringLiteral("arm64");
    options.kind = QStringLiteral("dmg");
    options.currentVersion = QStringLiteral("v0.1.8");
    options.stateRoot = stateRoot;
    options.helperPath = helper;
    options.installRoot = installRoot;
    options.packagedBuild = true;
    options.forceSupported = true;
    options.autoCheck = false;
    options.metadataTimeoutMs = 3000;
    options.downloadTimeoutMs = 3000;
    options.quitAfterSpawn = false;
    return options;
}

QString decodeJobLine(const QByteArray &job, const QByteArray &key) {
    for (const QByteArray &line : job.split('\n')) {
        if (!line.startsWith(key + "=")) continue;
        return QString::fromUtf8(QByteArray::fromHex(line.mid(key.size() + 1).trimmed()));
    }
    return {};
}

void testHappyPath() {
    QTemporaryDir stateDir;
    QTemporaryDir installDir;
    QTemporaryDir helperDir;
    check(stateDir.isValid() && installDir.isValid() && helperDir.isValid(),
          QStringLiteral("临时目录创建"));
    const QString installRoot = QDir(installDir.path()).filePath(QStringLiteral("Steer.app"));
    QDir().mkpath(installRoot);
    const QString helper = writeHelper(helperDir.path());
    Fixture fixture;
    fixture.manifest = manifestBytes();
    check(fixture.listen(), QStringLiteral("本地夹具 HTTP 服务监听"));
    const QString endpoint = QStringLiteral("http://127.0.0.1:%1/dspo/Qink").arg(fixture.port());
    UpdateController::Options options = baseOptions(endpoint, stateDir.path(), helper, installRoot);
    QString capturedJob;
    bool allowSpawn = false;
    options.spawnApply = [&capturedJob, &allowSpawn](const QString &jobPath) {
        if (!allowSpawn) return false;
        capturedJob = jobPath;
        return true;
    };
    UpdateController controller(options);
    check(controller.supported(), QStringLiteral("测试控制器 supported"));
    check(controller.phase() == QStringLiteral("idle"), QStringLiteral("初始 phase=idle"));
    check(controller.currentVersion() == QStringLiteral("v0.1.8"),
          QStringLiteral("当前版本 v0.1.8"));

    controller.checkNow();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("available"); }),
          QStringLiteral("检查更新：latest 302 → 清单 → available"));
    check(controller.targetVersion() == QStringLiteral("v0.1.9") &&
              controller.notes() == QStringLiteral("v0.1.9 release") &&
              controller.promptVisible() && controller.totalBytes() == 26,
          QStringLiteral("available 字段：目标版本/说明/提示/大小"));
    check(fixture.paths.contains(
              QStringLiteral("/dspo/Qink/releases/latest/download/steer-update.json")) &&
              fixture.paths.contains(
                  QStringLiteral("/dspo/Qink/releases/download/v0.1.9/steer-update.json")),
          QStringLiteral("跟随 latest 重定向请求版本化清单"));

    controller.skipVersion();
    check(controller.phase() == QStringLiteral("idle") && !controller.promptVisible(),
          QStringLiteral("跳过版本回到 idle 并隐藏提示"));
    QFile stateFile(QDir(stateDir.path()).filePath(QStringLiteral("updates/state.json")));
    check(stateFile.open(QIODevice::ReadOnly) && stateFile.readAll().contains("v0.1.9"),
          QStringLiteral("跳过版本落盘 state.json"));
    stateFile.close();

    controller.checkNow();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("available"); }),
          QStringLiteral("手动检查可重新显示已跳过的版本"));

    QDir().mkpath(QDir(stateDir.path()).filePath(QStringLiteral("updates/v0.1.0")));
    const QString externalDir = QDir(stateDir.path()).filePath(QStringLiteral("external-target"));
    QDir().mkpath(externalDir);
    const QString symlinkPath = QDir(stateDir.path()).filePath(QStringLiteral("updates/v0.1.1"));
    check(QFile::link(externalDir, symlinkPath) && QFileInfo(symlinkPath).isSymLink(),
          QStringLiteral("夹具创建旧 tag symlink 目录"));
    controller.download();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("ready"); }),
          QStringLiteral("下载并校验完成进入 ready"));
    check(!QFileInfo::exists(QDir(stateDir.path()).filePath(QStringLiteral("updates/v0.1.0"))) &&
              !QFileInfo(symlinkPath).exists() && QFileInfo(externalDir).isDir(),
          QStringLiteral("下载开始时清理旧 tag 目录与 symlink 本身（不递归外部目标）"));
    check(controller.progress() == 1.0 && controller.receivedBytes() == 26 &&
              controller.errorMessage().isEmpty(),
          QStringLiteral("下载进度字段与清空错误"));
    const QString packagePath =
        controller.property("phase").toString() == QStringLiteral("ready")
            ? QDir(stateDir.path())
                  .filePath(QStringLiteral("updates/v0.1.9/Steer-v0.1.9-macos-arm64.dmg"))
            : QString();
    QFile packageFile(packagePath);
    check(packageFile.open(QIODevice::ReadOnly) && packageFile.readAll() == QByteArray(kAssetText),
          QStringLiteral("暂存安装包字节与夹具一致"));
    packageFile.close();

    controller.restartAndInstall();
    check(controller.phase() == QStringLiteral("error") && controller.canRetryInstall() &&
              controller.errorMessage().contains(QStringLiteral("helper")),
          QStringLiteral("helper 启动失败进入可重试 error 态且保留 ready 包"));
    check(QFileInfo(packagePath).isFile(), QStringLiteral("helper 启动失败不清除已校验安装包"));
    fixture.corruptAsset = true;
    controller.download();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("error"); }),
          QStringLiteral("重下损坏包失败"));
    check(QFileInfo(packagePath).isFile() && controller.canRetryInstall(),
          QStringLiteral("重新下载失败不误删此前已校验的安装包"));
    fixture.corruptAsset = false;
    allowSpawn = true;
    controller.restartAndInstall();
    check(waitFor([&]() { return !capturedJob.isEmpty(); }) &&
              controller.phase() == QStringLiteral("installing"),
          QStringLiteral("restartAndInstall 重试启动注入 helper 并锁定 installing"));
    QFile jobFile(capturedJob);
    check(jobFile.open(QIODevice::ReadOnly), QStringLiteral("apply job 写入"));
    const QByteArray job = jobFile.readAll();
    jobFile.close();
    check(job.contains("schema=1") && job.contains("old_pid=") &&
              decodeJobLine(job, "tag") == QStringLiteral("v0.1.9") &&
              decodeJobLine(job, "platform") == QStringLiteral("macos") &&
              decodeJobLine(job, "arch") == QStringLiteral("arm64") &&
              decodeJobLine(job, "kind") == QStringLiteral("dmg") &&
              decodeJobLine(job, "file") == QStringLiteral("Steer-v0.1.9-macos-arm64.dmg") &&
              decodeJobLine(job, "package") == packagePath &&
              decodeJobLine(job, "install_root") == installRoot &&
              decodeJobLine(job, "sha256") == QString::fromLatin1(kSha) &&
              decodeJobLine(job, "signature") == QString::fromLatin1(kSig),
          QStringLiteral("apply job 字段/签名与 hex 编码"));
    const QFileDevice::Permissions jobPerms = QFileInfo(capturedJob).permissions();
    check((jobPerms & (QFileDevice::ReadOwner | QFileDevice::WriteOwner)) ==
                  (QFileDevice::ReadOwner | QFileDevice::WriteOwner) &&
              (jobPerms &
               (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0,
          QStringLiteral("apply job 权限为 0600"));
    check(QFileInfo::exists(QDir(stateDir.path()).filePath(QStringLiteral("updates/SteerUpdater"))),
          QStringLiteral("helper 已暂存到 state/updates"));
}

void testCancelTamperAndResult() {
    QTemporaryDir stateDir;
    QTemporaryDir installDir;
    QTemporaryDir helperDir;
    const QString installRoot = QDir(installDir.path()).filePath(QStringLiteral("Steer.app"));
    QDir().mkpath(installRoot);
    const QString helper = writeHelper(helperDir.path());
    Fixture fixture;
    fixture.manifest = manifestBytes();
    check(fixture.listen(), QStringLiteral("第二夹具 HTTP 服务监听"));
    const QString endpoint = QStringLiteral("http://127.0.0.1:%1/dspo/Qink").arg(fixture.port());
    UpdateController::Options options = baseOptions(endpoint, stateDir.path(), helper, installRoot);
    options.spawnApply = [](const QString &) { return true; };
    UpdateController controller(options);
    controller.checkNow();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("available"); }),
          QStringLiteral("取消/篡改用例：进入 available"));
    fixture.stallAsset = true;
    controller.download();
    check(controller.phase() == QStringLiteral("downloading"),
          QStringLiteral("下载请求发起进入 downloading"));
    QCoreApplication::processEvents(QEventLoop::AllEvents, 30);
    controller.cancelDownload();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("available"); }),
          QStringLiteral("取消下载回到 available"));
    check(!QFileInfo::exists(
              QDir(stateDir.path())
                  .filePath(QStringLiteral("updates/v0.1.9/Steer-v0.1.9-macos-arm64.dmg"))),
          QStringLiteral("取消下载清理暂存文件"));

    fixture.stallAsset = false;
    fixture.corruptAsset = true;
    controller.download();
    check(waitFor([&]() { return controller.phase() == QStringLiteral("error"); }),
          QStringLiteral("篡改包下载后校验失败进入 error"));
    check(
        controller.errorMessage().contains(QStringLiteral("SHA-256")) && controller.promptVisible(),
        QStringLiteral("哈希失败错误文案与提示可见"));
    check(!QFileInfo::exists(
              QDir(stateDir.path())
                  .filePath(QStringLiteral("updates/v0.1.9/Steer-v0.1.9-macos-arm64.dmg"))),
          QStringLiteral("校验失败不保留伪安装包"));

    // 上次 apply 失败结果：构造时读取并清除文件，展示错误提示。
    QTemporaryDir resultDir;
    const QString updateDir = QDir(resultDir.path()).filePath(QStringLiteral("updates"));
    QDir().mkpath(updateDir);
    QFile resultFile(QDir(updateDir).filePath(QStringLiteral("apply-result.txt")));
    check(resultFile.open(QIODevice::WriteOnly | QIODevice::Truncate),
          QStringLiteral("写 apply 失败夹具"));
    const QByteArray message = QStringLiteral("替换失败已回滚").toUtf8().toHex();
    resultFile.write("status=failed\nmessage=" + message +
                     "\nversion=" + QByteArray("v0.1.9").toHex() + "\n");
    resultFile.close();
    UpdateController::Options resultOptions =
        baseOptions(endpoint, resultDir.path(), helper, installRoot);
    UpdateController resultController(resultOptions);
    check(resultController.phase() == QStringLiteral("error") && resultController.promptVisible() &&
              !resultController.installResultOk() &&
              resultController.installResultMessage() == QStringLiteral("替换失败已回滚") &&
              !QFileInfo::exists(resultFile.fileName()),
          QStringLiteral("启动读取 apply-result 失败并清除标记"));

    UpdateController::Options badEndpoint = baseOptions(
        QStringLiteral("http://example.com/dspo/Qink"), stateDir.path(), helper, installRoot);
    UpdateController badController(badEndpoint);
    badController.checkNow();
    check(badController.phase() == QStringLiteral("error") &&
              badController.errorMessage().contains(QStringLiteral("loopback")),
          QStringLiteral("非回环 http endpoint 在控制器侧报错"));

    // Flatpak 沙箱内必须禁用自动更新（即使 Linux + packaged + forceSupported）。
    qputenv("FLATPAK_ID", "app.steer.desktop");
    UpdateController::Options flatpakOptions =
        baseOptions(endpoint, stateDir.path(), helper, installRoot);
    flatpakOptions.platform = QStringLiteral("linux");
    flatpakOptions.kind = QStringLiteral("tar-zst");
    flatpakOptions.forceSupported = true;
    UpdateController flatpakController(flatpakOptions);
    qunsetenv("FLATPAK_ID");
    check(!flatpakController.supported() && flatpakController.phase() == QStringLiteral("disabled"),
          QStringLiteral("Flatpak 沙箱内 supported=false 不参与自动更新"));
}

void testMacInstallRoot() {
    QTemporaryDir rootDir;
    check(rootDir.isValid(), QStringLiteral("安装根夹具临时目录创建"));
    const QString appsRoot = QDir(rootDir.path()).filePath(QStringLiteral("Applications"));
    const QString bundleDir = QDir(appsRoot).filePath(QStringLiteral("Steer.app"));
    const QString appDir = QDir(bundleDir).filePath(QStringLiteral("Contents/MacOS"));
    check(QDir().mkpath(appDir), QStringLiteral("安装根夹具创建 Steer.app/Contents/MacOS"));
    const QString expectedBundle = QDir::cleanPath(bundleDir);

    QString error;
    const std::optional<QString> resolved = resolveMacInstallRoot(appDir, appsRoot, &error);
    check(resolved.has_value() && QDir::cleanPath(*resolved) == expectedBundle &&
              !resolved->contains(QStringLiteral("..")),
          QStringLiteral("macOS 安装根由 applicationDirPath 规范化推导且不含 .. 残留"));
    check(error.isEmpty(), QStringLiteral("合法安装根不写错误"));

    const std::optional<QString> trailing =
        resolveMacInstallRoot(appDir + QLatin1Char('/'), appsRoot);
    check(trailing.has_value() && QDir::cleanPath(*trailing) == expectedBundle,
          QStringLiteral("尾部斜杠 applicationDirPath 同样规范化"));

    const QString otherAppDir =
        QDir(rootDir.path()).filePath(QStringLiteral("Downloads/Steer.app/Contents/MacOS"));
    check(QDir().mkpath(otherAppDir), QStringLiteral("安装根夹具创建非 Applications bundle"));
    error.clear();
    check(!resolveMacInstallRoot(otherAppDir, appsRoot, &error).has_value() &&
              error.contains(QStringLiteral("自动更新仅支持安装在")),
          QStringLiteral("Applications 之外的 bundle 拒绝并给出提示"));

    const QString nonAppDir = QDir(appsRoot).filePath(QStringLiteral("Steer/Contents/MacOS"));
    check(QDir().mkpath(nonAppDir), QStringLiteral("安装根夹具创建非 .app 目录"));
    check(!resolveMacInstallRoot(nonAppDir, appsRoot).has_value(),
          QStringLiteral("非 .app 目录拒绝"));

    const QString missingAppDir =
        QDir(appsRoot).filePath(QStringLiteral("Missing.app/Contents/MacOS"));
    check(!resolveMacInstallRoot(missingAppDir, appsRoot).has_value(),
          QStringLiteral("不存在的 bundle 拒绝"));
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    testHappyPath();
    testCancelTamperAndResult();
    testMacInstallRoot();
    qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                           : QStringLiteral("%1 FAILURES").arg(s_failures));
    return s_failures == 0 ? 0 : 1;
}
