#include "update/UpdateController.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDebug>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkAccessManager>
#include <QNetworkProxy>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QProcess>
#include <QRegularExpression>
#include <QSaveFile>
#include <QTimer>
#include <QUrl>
#include <QVersionNumber>
#include <algorithm>
#include <utility>

#include "boundary/qt_ownership.h"
#include "host/StateRoot.h"
#include "update/UpdateProtocol.h"

#ifndef STEER_APP_VERSION
#define STEER_APP_VERSION "v0.0.0"
#endif
#ifndef STEER_PACKAGED_BUILD
#define STEER_PACKAGED_BUILD 0
#endif

namespace steer::update {
namespace {

QString hexOf(const QString &value) { return QString::fromLatin1(value.toUtf8().toHex()); }

QString unhexOf(const QString &hex) {
    const QByteArray bytes = QByteArray::fromHex(hex.toLatin1());
    return QString::fromUtf8(bytes);
}

bool runningInsideFlatpak() {
    return !qEnvironmentVariable("FLATPAK_ID").isEmpty() ||
           QFileInfo::exists(QStringLiteral("/.flatpak-info"));
}

UpdateController::Options makeDefaultOptions() {
    UpdateController::Options options;
    const bool selftest = qEnvironmentVariableIsSet("STEER_SELFTEST");
    options.endpoint = qEnvironmentVariable("STEER_RELEASE_ENDPOINT");
    options.stateRoot = steer::host::stateRoot();
    options.currentVersion = QStringLiteral(STEER_APP_VERSION);
    options.platform = currentPlatform();
    options.arch = currentArch();
    options.kind = expectedPackageKind();
    options.packagedBuild = STEER_PACKAGED_BUILD != 0 && !selftest;
    if (qEnvironmentVariableIsSet("STEER_UPDATE_FORCE")) {
        const QString force = qEnvironmentVariable("STEER_UPDATE_FORCE").trimmed();
        options.forceSupported = !selftest && force != QLatin1String("0") && !force.isEmpty();
    }
    options.autoCheck = true;
    return options;
}

}  // namespace

UpdateController::UpdateController(QObject *parent)
    : UpdateController(makeDefaultOptions(), parent) {}

UpdateController::UpdateController(Options options, QObject *parent)
    : QObject(parent), m_options(std::move(options)) {
    if (m_options.currentVersion.isEmpty())
        m_options.currentVersion = QStringLiteral(STEER_APP_VERSION);
    if (m_options.platform.isEmpty()) m_options.platform = currentPlatform();
    if (m_options.arch.isEmpty()) m_options.arch = currentArch();
    if (m_options.kind.isEmpty()) m_options.kind = expectedPackageKind();
    if (m_options.stateRoot.isEmpty()) m_options.stateRoot = steer::host::stateRoot();
    const std::optional<ReleaseEndpoint> parsedEndpoint =
        parseReleaseEndpoint(m_options.endpoint, &m_endpointError);
    m_endpointValid = parsedEndpoint.has_value();
    if (parsedEndpoint) m_endpoint = *parsedEndpoint;
    const bool flatpakSandbox =
        m_options.platform == QLatin1String("linux") && runningInsideFlatpak();
    m_supported =
        !flatpakSandbox &&
        (m_options.forceSupported ||
         (m_options.packagedBuild && isValidPlatformKind(m_options.platform, m_options.kind)));
    initializeState();
}

void UpdateController::initializeState() {
    m_network = steer::boundary::qt::createQt<QNetworkAccessManager>(this);
    if (m_endpointValid && m_endpoint.loopback) m_network->setProxy(QNetworkProxy::NoProxy);
    m_timeout = steer::boundary::qt::createQt<QTimer>(this);
    m_timeout->setSingleShot(false);
    connect(m_timeout, &QTimer::timeout, this, [this]() {
        if (m_reply && m_replyKind == ReplyKind::Download) {
            m_abortReason = QStringLiteral("下载超时");
            m_reply->abort();
        }
    });
    m_phase = m_supported ? QStringLiteral("idle") : QStringLiteral("disabled");
    loadPendingPackage();
    consumeApplyResult();
}

UpdateController::~UpdateController() = default;

QObject *UpdateController::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<UpdateController>();
}

void UpdateController::setPhase(const QString &phase) {
    if (m_phase == phase) return;
    m_phase = phase;
    emit stateChanged();
}

void UpdateController::resetPromptState() {
    m_targetVersion.clear();
    m_notes.clear();
    m_errorMessage.clear();
    m_manifest = UpdateManifest{};
    m_package = UpdatePackage{};
    m_hasManifest = false;
    m_hasPackage = false;
    m_packagePath.clear();
    m_progress = 0.0;
    m_receivedBytes = 0;
    m_totalBytes = 0;
    m_promptVisible = false;
    emit progressChanged();
    emit stateChanged();
}

void UpdateController::startAutoCheck() {
    if (m_autoCheckStarted) return;
    m_autoCheckStarted = true;
    if (!m_supported || !m_options.autoCheck) return;
    const QString autoCheck = qEnvironmentVariable("STEER_UPDATE_AUTOCHECK").trimmed();
    if (!autoCheck.isEmpty() &&
        (autoCheck == QLatin1String("0") || autoCheck.compare("false", Qt::CaseInsensitive) == 0))
        return;
    if (m_quitAfterApplyResult) return;
    QTimer::singleShot(1200, this, [this]() {
        if (!m_supported || m_phase != QLatin1String("idle")) return;
        startCheck(false);
    });
}

void UpdateController::checkNow() {
    if (m_phase == QLatin1String("downloading") || m_phase == QLatin1String("installing")) return;
    if (!m_supported) {
        m_errorMessage = QStringLiteral("当前构建未启用自动更新");
        m_manualCheck = true;
        m_promptVisible = true;
        setPhase(QStringLiteral("error"));
        emit stateChanged();
        return;
    }
    if (!m_endpointValid) {
        m_manualCheck = true;
        m_errorMessage =
            m_endpointError.isEmpty() ? QStringLiteral("无效的更新源地址") : m_endpointError;
        m_promptVisible = true;
        setPhase(QStringLiteral("error"));
        emit stateChanged();
        return;
    }
    startCheck(true);
}

void UpdateController::startCheck(bool manual) {
    if (m_phase == QLatin1String("downloading") || m_phase == QLatin1String("installing")) return;
    if (!m_endpointValid) {
        setCheckError(
            m_endpointError.isEmpty() ? QStringLiteral("无效的更新源地址") : m_endpointError,
            manual);
        return;
    }
    if (m_reply) {
        m_reply->abort();
        m_reply = nullptr;
        m_replyKind = ReplyKind::None;
    }
    m_manualCheck = manual;
    m_downloadFailure.clear();
    m_abortReason.clear();
    m_cancelRequested = false;
    m_errorMessage.clear();
    m_targetVersion.clear();
    m_notes.clear();
    m_manifest = UpdateManifest{};
    m_package = UpdatePackage{};
    m_hasManifest = false;
    m_hasPackage = false;
    m_packagePath.clear();
    m_progress = 0.0;
    m_receivedBytes = 0;
    m_totalBytes = 0;
    m_promptVisible = manual;
    setPhase(QStringLiteral("checking"));

    QNetworkRequest request(m_endpoint.manifestUrl());
    request.setHeader(QNetworkRequest::UserAgentHeader,
                      QStringLiteral("Steer/%1").arg(m_options.currentVersion).toUtf8());
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,
                         QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setMaximumRedirectsAllowed(5);
    QNetworkReply *reply = m_network->get(request);
    m_reply = reply;
    m_replyKind = ReplyKind::Check;
    QTimer::singleShot(m_options.metadataTimeoutMs, reply, [reply]() {
        if (reply && reply->isRunning()) reply->abort();
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply]() { onCheckFinished(reply); });
}

void UpdateController::setCheckError(const QString &message, bool manual) {
    if (manual) {
        m_errorMessage = message;
        m_promptVisible = true;
        setPhase(QStringLiteral("error"));
    } else {
        m_errorMessage.clear();
        m_promptVisible = false;
        setPhase(QStringLiteral("idle"));
    }
    emit stateChanged();
}

void UpdateController::onCheckFinished(QNetworkReply *reply) {
    if (m_reply != reply) return;
    m_reply = nullptr;
    m_replyKind = ReplyKind::None;
    reply->deleteLater();
    const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    const QNetworkReply::NetworkError error = reply->error();
    if (error != QNetworkReply::NoError && status == 0) {
        const QString detail = reply->errorString();
        setCheckError(m_manualCheck ? QStringLiteral("检查更新失败：%1").arg(detail) : QString(),
                      m_manualCheck);
        return;
    }
    if (status == 404) {
        m_errorMessage.clear();
        m_targetVersion.clear();
        m_notes.clear();
        m_manifest = UpdateManifest{};
        m_package = UpdatePackage{};
        m_hasManifest = false;
        m_hasPackage = false;
        m_promptVisible = m_manualCheck;
        setPhase(QStringLiteral("up-to-date"));
        emit stateChanged();
        return;
    }
    if (error != QNetworkReply::NoError || status != 200) {
        const QString detail = error != QNetworkReply::NoError
                                   ? reply->errorString()
                                   : QStringLiteral("HTTP %1").arg(status);
        setCheckError(m_manualCheck ? QStringLiteral("检查更新失败：%1").arg(detail) : QString(),
                      m_manualCheck);
        return;
    }
    QString parseError;
    const std::optional<UpdateManifest> parsedManifest =
        parseUpdateManifest(reply->readAll(), &parseError);
    if (!parsedManifest) {
        setCheckError(
            m_manualCheck ? QStringLiteral("更新清单无效：%1").arg(parseError) : QString(),
            m_manualCheck);
        return;
    }
    const UpdateManifest &manifest = *parsedManifest;
    if (!isNewerVersion(manifest.tag, m_options.currentVersion)) {
        m_targetVersion.clear();
        m_notes.clear();
        m_manifest = UpdateManifest{};
        m_package = UpdatePackage{};
        m_hasManifest = false;
        m_hasPackage = false;
        m_promptVisible = m_manualCheck;
        setPhase(QStringLiteral("up-to-date"));
        emit stateChanged();
        return;
    }
    QString selectError;
    const std::optional<UpdatePackage> package = selectUpdatePackage(
        manifest, m_options.platform, m_options.arch, m_options.kind, &selectError);
    if (!package) {
        if (m_manualCheck) {
            setCheckError(QStringLiteral("该版本没有适用于当前平台的安装包"), true);
        } else {
            m_promptVisible = false;
            setPhase(QStringLiteral("idle"));
            emit stateChanged();
        }
        return;
    }
    const QString dismissed = loadDismissedTag();
    if (!m_manualCheck && dismissed == manifest.tag) {
        m_promptVisible = false;
        setPhase(QStringLiteral("idle"));
        emit stateChanged();
        return;
    }
    m_manifest = manifest;
    m_hasManifest = true;
    const UpdatePackage &selectedPackage = *package;
    m_package = selectedPackage;
    m_hasPackage = true;
    m_targetVersion = manifest.tag;
    m_notes = formatUpdateNotes(manifest.notes, manifest.tag);
    m_packagePath.clear();
    m_errorMessage.clear();
    m_progress = 0.0;
    m_receivedBytes = 0;
    m_totalBytes = selectedPackage.size;
    m_promptVisible = true;
    emit progressChanged();
    setPhase(QStringLiteral("available"));
    emit stateChanged();
}

void UpdateController::download() {
    if (!m_endpointValid || !m_hasManifest || !m_hasPackage) {
        m_errorMessage = QStringLiteral("没有可下载的更新");
        m_promptVisible = true;
        setPhase(QStringLiteral("error"));
        emit stateChanged();
        return;
    }
    if (m_phase == QLatin1String("downloading") || m_phase == QLatin1String("installing")) return;
    if (m_phase != QLatin1String("available") && m_phase != QLatin1String("error")) return;
    if (m_reply) m_reply->abort();

    cleanupOldUpdateDirs(m_manifest.tag);
    const QDir updatesDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")));
    const QString tagDir = updatesDir.filePath(m_manifest.tag);
    if (!QDir().mkpath(tagDir)) {
        failDownload(QStringLiteral("无法创建更新暂存目录"));
        return;
    }
    m_savePath = QDir(tagDir).filePath(m_package.file);
    m_saveFile = std::make_unique<QSaveFile>(m_savePath);
    if (!m_saveFile->open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        failDownload(QStringLiteral("无法写入更新暂存文件：%1").arg(m_saveFile->errorString()));
        return;
    }
    m_hash = std::make_unique<QCryptographicHash>(QCryptographicHash::Sha256);
    m_receivedBytes = 0;
    m_totalBytes = m_package.size;
    m_progress = 0.0;
    m_abortReason.clear();
    m_downloadFailure.clear();
    m_cancelRequested = false;
    m_errorMessage.clear();
    m_promptVisible = true;
    setPhase(QStringLiteral("downloading"));
    emit progressChanged();

    QNetworkRequest request(m_endpoint.assetUrl(m_manifest.tag, m_package.file));
    request.setHeader(QNetworkRequest::UserAgentHeader,
                      QStringLiteral("Steer/%1").arg(m_options.currentVersion).toUtf8());
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,
                         QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setMaximumRedirectsAllowed(5);
    QNetworkReply *reply = m_network->get(request);
    m_reply = reply;
    m_replyKind = ReplyKind::Download;
    m_timeout->start(m_options.downloadTimeoutMs);
    connect(reply, &QNetworkReply::readyRead, this, [this, reply]() {
        if (m_reply != reply || m_replyKind != ReplyKind::Download) return;
        m_timeout->start(m_options.downloadTimeoutMs);
        consumeDownloadData(reply);
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply]() { onDownloadFinished(reply); });
}

void UpdateController::consumeDownloadData(QNetworkReply *reply) {
    if (!m_saveFile || !m_hash || !m_hasPackage) return;
    const QByteArray chunk = reply->readAll();
    if (chunk.isEmpty()) return;
    if (m_receivedBytes + chunk.size() > m_package.size) {
        m_abortReason = QStringLiteral("下载内容超过清单声明的大小");
        reply->abort();
        return;
    }
    const qint64 written = m_saveFile->write(chunk);
    if (written != chunk.size()) {
        m_abortReason = QStringLiteral("写入更新暂存文件失败");
        reply->abort();
        return;
    }
    m_hash->addData(QByteArrayView(chunk));
    m_receivedBytes += chunk.size();
    m_progress = m_totalBytes > 0
                     ? static_cast<qreal>(m_receivedBytes) / static_cast<qreal>(m_totalBytes)
                     : 0.0;
    m_progress = std::min(m_progress, 1.0);
    emit progressChanged();
}

void UpdateController::cleanupDownload() {
    m_timeout->stop();
    if (m_saveFile) {
        m_saveFile->cancelWriting();
        m_saveFile = nullptr;
    }
    m_hash = nullptr;
}

void UpdateController::failDownload(const QString &message) {
    cleanupDownload();
    // 若当前下载路径就是此前已校验 ready 包，QSaveFile cancelWriting 保留原文件，
    // 绝不能把已校验包删掉；只有尚未成为 ready 包的暂存路径才清理。
    if (!m_savePath.isEmpty() && m_savePath != m_packagePath) QFile::remove(m_savePath);
    m_errorMessage = message;
    m_downloadFailure = message;
    m_progress = 0.0;
    m_receivedBytes = 0;
    if (m_reply) {
        m_reply->deleteLater();
        m_reply = nullptr;
        m_replyKind = ReplyKind::None;
    }
    m_promptVisible = true;
    setPhase(QStringLiteral("error"));
    emit progressChanged();
    emit stateChanged();
}

void UpdateController::cancelDownload() {
    if (m_phase != QLatin1String("downloading") || !m_reply) return;
    m_cancelRequested = true;
    m_reply->abort();
}

void UpdateController::onDownloadFinished(QNetworkReply *reply) {
    if (m_reply != reply) return;
    m_reply = nullptr;
    m_replyKind = ReplyKind::None;
    m_timeout->stop();
    reply->deleteLater();
    const QNetworkReply::NetworkError error = reply->error();
    const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();

    if (m_cancelRequested) {
        cleanupDownload();
        if (!m_savePath.isEmpty() && m_savePath != m_packagePath) QFile::remove(m_savePath);
        m_progress = 0.0;
        m_receivedBytes = 0;
        m_errorMessage.clear();
        m_promptVisible = true;
        setPhase(QStringLiteral("available"));
        emit progressChanged();
        emit stateChanged();
        return;
    }
    if (error == QNetworkReply::NoError && status == 200) {
        consumeDownloadData(reply);
        if (!m_abortReason.isEmpty()) {
            failDownload(m_abortReason);
            return;
        }
    } else if (!m_abortReason.isEmpty()) {
        failDownload(m_abortReason);
        return;
    } else {
        const QString detail = error != QNetworkReply::NoError
                                   ? reply->errorString()
                                   : QStringLiteral("HTTP %1").arg(status);
        failDownload(QStringLiteral("下载更新失败：%1").arg(detail));
        return;
    }
    if (!m_saveFile || !m_hash || !m_hasPackage || !m_hasManifest) {
        failDownload(QStringLiteral("下载状态异常"));
        return;
    }
    if (m_receivedBytes != m_package.size) {
        failDownload(QStringLiteral("下载文件大小与清单不一致"));
        return;
    }
    const QString actualSha = QString::fromLatin1(m_hash->result().toHex());
    if (actualSha.compare(m_package.sha256, Qt::CaseInsensitive) != 0) {
        failDownload(QStringLiteral("下载文件 SHA-256 校验失败"));
        return;
    }
    if (!verifyPackageSignature(m_manifest.tag, m_package, defaultUpdatePublicKeyBase64())) {
        failDownload(QStringLiteral("更新包签名校验失败"));
        return;
    }
    if (!m_saveFile->commit()) {
        failDownload(QStringLiteral("提交更新暂存文件失败"));
        return;
    }
    m_saveFile = nullptr;
    m_hash = nullptr;
    m_packagePath = m_savePath;
    m_progress = 1.0;
    m_receivedBytes = m_package.size;
    m_errorMessage.clear();
    m_promptVisible = true;
    persistPendingPackage();
    setPhase(QStringLiteral("ready"));
    emit progressChanged();
    emit stateChanged();
}

std::optional<QString> resolveMacInstallRoot(const QString &appDir, const QString &appsRoot,
                                             QString *error) {
    // absoluteFilePath("../..") 只拼接不规范化，必须先 cleanPath，否则末尾为 ".."，
    // fileName() 恒不等于 *.app。
    const QString bundle = QDir::cleanPath(QDir(appDir).absoluteFilePath(QStringLiteral("../..")));
    const QFileInfo info(bundle);
    if (!info.isDir() || !info.fileName().endsWith(QLatin1String(".app")) ||
        QDir::cleanPath(info.absolutePath()) != QDir::cleanPath(appsRoot)) {
        if (error) {
            *error = QStringLiteral("自动更新仅支持安装在 %1 下的 Steer.app").arg(appsRoot);
        }
        return std::nullopt;
    }
    return info.absoluteFilePath();
}

QString UpdateController::resolveInstallRoot(QString *error) const {
    if (!m_options.installRoot.isEmpty()) return m_options.installRoot;
    const QString platform = m_options.platform;
    if (platform == QLatin1String("macos")) {
        const std::optional<QString> bundle = resolveMacInstallRoot(
            QCoreApplication::applicationDirPath(), QStringLiteral("/Applications"), error);
        return bundle.value_or(QString());
    }
    if (platform == QLatin1String("linux")) {
        QString root = QDir(QDir::homePath()).filePath(QStringLiteral(".local/opt/Steer"));
        if (!QFileInfo(root).isDir()) {
            if (error) *error = QStringLiteral("未检测到用户级安装树 ~/.local/opt/Steer");
            return QString();
        }
        return root;
    }
    if (error) *error = QStringLiteral("当前平台不支持自动更新");
    return QString();
}

void UpdateController::writeApplyJob(const QString &path) const {
    QStringList lines;
    lines << QStringLiteral("schema=1") << QStringLiteral("tag=%1").arg(hexOf(m_manifest.tag))
          << QStringLiteral("version=%1").arg(hexOf(m_manifest.version))
          << QStringLiteral("platform=%1").arg(hexOf(m_package.platform))
          << QStringLiteral("arch=%1").arg(hexOf(m_package.arch))
          << QStringLiteral("kind=%1").arg(hexOf(m_package.kind))
          << QStringLiteral("file=%1").arg(hexOf(m_package.file))
          << QStringLiteral("package=%1").arg(hexOf(m_packagePath))
          << QStringLiteral("sha256=%1").arg(hexOf(m_package.sha256))
          << QStringLiteral("size=%1").arg(m_package.size)
          << QStringLiteral("signature=%1").arg(hexOf(m_package.signature))
          << QStringLiteral("install_root=%1")
                 .arg(hexOf(m_options.installRoot.isEmpty() ? resolveInstallRoot(nullptr)
                                                            : m_options.installRoot))
          << QStringLiteral("relaunch=1")
          << QStringLiteral("old_pid=%1").arg(QCoreApplication::applicationPid());
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) return;
    file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner);
    file.write((lines.join(QLatin1Char('\n')) + QLatin1Char('\n')).toUtf8());
    file.commit();
}

bool UpdateController::prepareInstallJob(QString *jobPath, QString *helperDest, QString *error) {
    if (!m_supported || !m_hasManifest || !m_hasPackage || m_packagePath.isEmpty()) {
        if (error) *error = QStringLiteral("当前没有可安装的更新");
        return false;
    }
    const QFileInfo packageInfo(m_packagePath);
    if (!packageInfo.isFile() || packageInfo.size() != m_package.size) {
        if (error) *error = QStringLiteral("已下载的安装包不存在或大小不符");
        return false;
    }
    const QString helperSource =
        m_options.helperPath.isEmpty()
            ? QFileInfo(QDir(QCoreApplication::applicationDirPath())
                            .filePath(QStringLiteral("../Helpers/SteerUpdater")))
                  .absoluteFilePath()
            : m_options.helperPath;
    const QFileInfo helperInfo(helperSource);
    if (!helperInfo.isFile()) {
        if (error) *error = QStringLiteral("缺少更新 helper：%1").arg(helperSource);
        return false;
    }
    QString rootError;
    const QString installRoot = resolveInstallRoot(&rootError);
    if (installRoot.isEmpty()) {
        if (error) *error = rootError;
        return false;
    }
    if (!QFileInfo(installRoot).isDir()) {
        if (error) *error = QStringLiteral("安装目录不存在：%1").arg(installRoot);
        return false;
    }
    const QString updatesDir = QDir(m_options.stateRoot).filePath(QStringLiteral("updates"));
    if (!QDir().mkpath(updatesDir)) {
        if (error) *error = QStringLiteral("无法创建更新状态目录");
        return false;
    }
    const QString dest = QDir(updatesDir).filePath(QStringLiteral("SteerUpdater"));
    QFile::remove(dest);
    if (!QFile::copy(helperSource, dest)) {
        if (error) *error = QStringLiteral("无法暂存更新 helper");
        return false;
    }
    QFile::setPermissions(dest,
                          QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner);
    m_options.installRoot = installRoot;
    *helperDest = dest;
    *jobPath = QDir(updatesDir).filePath(QStringLiteral("apply-job.txt"));
    writeApplyJob(*jobPath);
    if (!QFileInfo(*jobPath).isFile()) {
        if (error) *error = QStringLiteral("无法写入更新任务文件");
        return false;
    }
    return true;
}

bool UpdateController::canRetryInstall() const {
    return m_hasManifest && m_hasPackage && !m_packagePath.isEmpty() &&
           QFileInfo(m_packagePath).isFile();
}

void UpdateController::restartAndInstall() {
    if (m_phase != QLatin1String("ready") && m_phase != QLatin1String("error")) return;
    if (!m_supported || !m_hasManifest || !m_hasPackage || !canRetryInstall()) return;
    QString jobPath;
    QString helperDest;
    QString error;
    if (!prepareInstallJob(&jobPath, &helperDest, &error)) {
        m_errorMessage = error;
        m_promptVisible = true;
        setPhase(QStringLiteral("error"));
        emit stateChanged();
        return;
    }
    m_errorMessage.clear();
    m_promptVisible = true;
    setPhase(QStringLiteral("installing"));
    bool spawned = false;
    if (m_options.spawnApply) {
        spawned = m_options.spawnApply(jobPath);
    } else {
        spawned =
            QProcess::startDetached(helperDest, QStringList{QStringLiteral("--job"), jobPath});
    }
    if (!spawned) {
        m_errorMessage = QStringLiteral("无法启动更新 helper");
        m_promptVisible = true;
        setPhase(QStringLiteral("error"));
        emit stateChanged();
        return;
    }
    emit stateChanged();
    if (m_options.quitAfterSpawn) {
        QTimer::singleShot(0, QCoreApplication::instance(), []() { QCoreApplication::quit(); });
    }
}

void UpdateController::persistDismissedTag(const QString &tag) const {
    const QString dir = QDir(m_options.stateRoot).filePath(QStringLiteral("updates"));
    if (!QDir().mkpath(dir)) return;
    QJsonObject obj;
    obj.insert(QStringLiteral("dismissedTag"), tag);
    QSaveFile file(QDir(dir).filePath(QStringLiteral("state.json")));
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) return;
    file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    file.commit();
}

QString UpdateController::loadDismissedTag() const {
    QFile file(QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
                   .filePath(QStringLiteral("state.json")));
    if (!file.open(QIODevice::ReadOnly)) return QString();
    const QJsonObject obj = QJsonDocument::fromJson(file.readAll()).object();
    return obj.value(QStringLiteral("dismissedTag")).toString();
}

void UpdateController::persistPendingPackage() const {
    if (!m_hasManifest || !m_hasPackage) return;
    const QString dir = QDir(m_options.stateRoot).filePath(QStringLiteral("updates"));
    if (!QDir().mkpath(dir)) return;
    const QJsonObject pkg{
        {QStringLiteral("platform"), m_package.platform},
        {QStringLiteral("arch"), m_package.arch},
        {QStringLiteral("kind"), m_package.kind},
        {QStringLiteral("file"), m_package.file},
        {QStringLiteral("size"), static_cast<double>(m_package.size)},
        {QStringLiteral("sha256"), m_package.sha256},
        {QStringLiteral("signature"), m_package.signature},
    };
    const QJsonObject rootObj{
        {QStringLiteral("schemaVersion"), 1},
        {QStringLiteral("tag"), m_manifest.tag},
        {QStringLiteral("notes"), m_manifest.notes},
        {QStringLiteral("package"), pkg},
    };
    QSaveFile file(QDir(dir).filePath(QStringLiteral("pending.json")));
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) return;
    file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner);
    file.write(QJsonDocument(rootObj).toJson(QJsonDocument::Compact));
    file.commit();
}

void UpdateController::removePendingPackage() const {
    QFile::remove(QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
                      .filePath(QStringLiteral("pending.json")));
}

void UpdateController::loadPendingPackage() {
    if (!m_supported) return;
    QFile file(QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
                   .filePath(QStringLiteral("pending.json")));
    if (!file.open(QIODevice::ReadOnly)) return;
    const QJsonObject rootObj = QJsonDocument::fromJson(file.readAll()).object();
    file.close();
    const QJsonValue pkgValue = rootObj.value(QStringLiteral("package"));
    if (!pkgValue.isObject()) {
        removePendingPackage();
        return;
    }
    const QJsonObject manifestObj{
        {QStringLiteral("schemaVersion"), 1},
        {QStringLiteral("tag"), rootObj.value(QStringLiteral("tag")).toString()},
        {QStringLiteral("version"), rootObj.value(QStringLiteral("tag")).toString()},
        {QStringLiteral("notes"), rootObj.value(QStringLiteral("notes")).toString()},
        {QStringLiteral("packages"), QJsonArray{pkgValue.toObject()}},
    };
    QString parseError;
    const std::optional<UpdateManifest> manifest =
        parseUpdateManifest(QJsonDocument(manifestObj).toJson(QJsonDocument::Compact), &parseError);
    if (!manifest || !isNewerVersion(manifest->tag, m_options.currentVersion)) {
        removePendingPackage();
        return;
    }
    const std::optional<UpdatePackage> package =
        selectUpdatePackage(*manifest, m_options.platform, m_options.arch, m_options.kind);
    if (!package) {
        removePendingPackage();
        return;
    }
    const QString packagePath = QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
                                    .filePath(manifest->tag + QLatin1Char('/') + package->file);
    const QFileInfo info(packagePath);
    if (!info.isFile() || info.size() != package->size) {
        removePendingPackage();
        return;
    }
    const UpdateManifest &restoredManifest = *manifest;
    const UpdatePackage &restoredPackage = *package;
    m_manifest = restoredManifest;
    m_hasManifest = true;
    m_package = restoredPackage;
    m_hasPackage = true;
    m_targetVersion = restoredManifest.tag;
    m_notes = formatUpdateNotes(restoredManifest.notes, restoredManifest.tag);
    m_packagePath = packagePath;
    m_receivedBytes = restoredPackage.size;
    m_totalBytes = restoredPackage.size;
    m_progress = 1.0;
    m_promptVisible = true;
    m_phase = QStringLiteral("ready");
}

void UpdateController::cleanupOldUpdateDirs(const QString &keepTag) const {
    const QDir updatesDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")));
    if (!updatesDir.exists()) return;
    static const QRegularExpression tagRe(QStringLiteral("^v\\d+\\.\\d+\\.\\d+$"));
    const QFileInfoList entries = updatesDir.entryInfoList(QDir::AllEntries | QDir::NoDotAndDotDot);
    for (const QFileInfo &info : entries) {
        if (!tagRe.match(info.fileName()).hasMatch() || info.fileName() == keepTag) continue;
        bool removed = false;
        if (info.isSymLink()) {
            // 只删链接本身，绝不沿 symlink 删除 updates 之外的目标。
            removed = QFile::remove(info.absoluteFilePath());
        } else if (info.isDir()) {
            removed = QDir(info.absoluteFilePath()).removeRecursively();
        }
        if (!removed) {
            qWarning().noquote() << "UpdateController: failed to remove old update path"
                                 << info.absoluteFilePath();
        }
    }
}

void UpdateController::skipVersion() {
    if (m_targetVersion.isEmpty()) return;
    persistDismissedTag(m_targetVersion);
    m_promptVisible = false;
    m_errorMessage.clear();
    setPhase(QStringLiteral("idle"));
    emit stateChanged();
}

void UpdateController::dismissPrompt() {
    if (m_phase == QLatin1String("downloading") || m_phase == QLatin1String("installing")) return;
    m_promptVisible = false;
    m_installResultMessage.clear();
    emit stateChanged();
}

void UpdateController::consumeApplyResult() {
    const QString path = QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
                             .filePath(QStringLiteral("apply-result.txt"));
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) return;
    QString status;
    QString message;
    QString version;
    for (const QByteArray &rawLine : file.readAll().split('\n')) {
        const QString line = QString::fromUtf8(rawLine).trimmed();
        const qsizetype eq = line.indexOf(QLatin1Char('='));
        if (eq <= 0) continue;
        const QString key = line.left(eq);
        const QString value = line.mid(eq + 1);
        if (key == QLatin1String("status")) {
            status = value;
        } else if (key == QLatin1String("message")) {
            message = unhexOf(value);
        } else if (key == QLatin1String("version")) {
            version = unhexOf(value);
        }
    }
    file.close();
    QFile::remove(path);
    if (status.isEmpty()) return;
    m_installResultOk = status == QLatin1String("ok");
    m_installResultMessage = message.isEmpty()
                                 ? (m_installResultOk ? QStringLiteral("已更新到 %1").arg(version)
                                                      : QStringLiteral("更新安装失败"))
                                 : message;
    m_promptVisible = true;
    m_quitAfterApplyResult = true;
    if (!m_installResultOk) {
        m_errorMessage = m_installResultMessage;
        setPhase(QStringLiteral("error"));
    } else {
        removePendingPackage();
        cleanupOldUpdateDirs(QString());
        m_hasManifest = false;
        m_hasPackage = false;
        m_packagePath.clear();
        m_targetVersion.clear();
        setPhase(QStringLiteral("idle"));
    }
    emit stateChanged();
}

}  // namespace steer::update
