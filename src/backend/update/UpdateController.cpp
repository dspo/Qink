#include "update/UpdateController.h"

#include <zlib.h>
#include <zstd.h>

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
#include <QtConcurrent>
#include <algorithm>
#include <atomic>
#include <cstring>
#include <utility>
#include <vector>

#include "boundary/qt_ownership.h"
#include "host/StateRoot.h"
#include "update/TreeManifest.h"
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

bool writeDecodedOverlayFile(const QString &overlayDir, const steer::update::tree::Entry &entry,
                             const QByteArray &compressed, const std::atomic_bool *cancel,
                             QString *error) {
    auto cancelled = [&]() { return cancel && cancel->load(); };
    const QString relativePath = QString::fromUtf8(entry.path);
    const QString targetPath = QDir(overlayDir).filePath(relativePath);
    if (!QDir().mkpath(QFileInfo(targetPath).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建增量更新暂存目录");
        return false;
    }
    QSaveFile file(targetPath);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        if (error) *error = QStringLiteral("无法写入增量更新暂存文件");
        return false;
    }
    QCryptographicHash hash(QCryptographicHash::Sha256);
    quint64 total = 0;
    auto writeChunk = [&](const unsigned char *data, std::size_t size) -> bool {
        if (cancelled()) {
            if (error) *error = QStringLiteral("已取消");
            return false;
        }
        if (size == 0) return true;
        if (total + static_cast<quint64>(size) > entry.size) {
            if (error) *error = QStringLiteral("解压结果超过文件树清单声明的大小");
            return false;
        }
        QByteArray piece;
        piece.resize(static_cast<qsizetype>(size));
        std::memcpy(piece.data(), data, size);
        if (file.write(piece) != piece.size()) {
            if (error) *error = QStringLiteral("写入增量更新暂存文件失败");
            return false;
        }
        hash.addData(QByteArrayView(piece.constData(), piece.size()));
        total += static_cast<quint64>(size);
        return true;
    };

    if (entry.compression == steer::update::tree::Compression::None) {
        if (cancelled()) {
            if (error) *error = QStringLiteral("已取消");
            return false;
        }
        if (std::cmp_not_equal(compressed.size(), entry.size)) {
            if (error) *error = QStringLiteral("未压缩条目大小与清单不一致");
            return false;
        }
        if (file.write(compressed) != compressed.size()) {
            if (error) *error = QStringLiteral("写入增量更新暂存文件失败");
            return false;
        }
        hash.addData(compressed);
        total = static_cast<quint64>(compressed.size());
    } else if (entry.compression == steer::update::tree::Compression::Deflate) {
        z_stream stream{};
        if (inflateInit2(&stream, -MAX_WBITS) != Z_OK) {
            if (error) *error = QStringLiteral("无法初始化 deflate 解压器");
            return false;
        }
        std::vector<Bytef> inputBytes(static_cast<std::size_t>(compressed.size()));
        if (!compressed.isEmpty()) {
            std::memcpy(inputBytes.data(), compressed.constData(),
                        static_cast<std::size_t>(compressed.size()));
        }
        constexpr std::size_t kChunkSize = std::size_t{64} * 1024;
        std::vector<Bytef> chunk(kChunkSize);
        bool finished = false;
        bool failed = false;
        for (;;) {
            if (cancelled()) {
                if (error) *error = QStringLiteral("已取消");
                failed = true;
                break;
            }
            stream.next_in = inputBytes.data() + stream.total_in;
            stream.avail_in = static_cast<uInt>(std::min<qsizetype>(
                static_cast<qsizetype>(inputBytes.size()) - static_cast<qsizetype>(stream.total_in),
                1 << 30));
            stream.next_out = chunk.data();
            stream.avail_out = static_cast<uInt>(chunk.size());
            const int rc = inflate(&stream, Z_NO_FLUSH);
            const qsizetype produced = static_cast<qsizetype>(chunk.size() - stream.avail_out);
            if (produced > 0 && !writeChunk(chunk.data(), static_cast<std::size_t>(produced))) {
                failed = true;
                break;
            }
            if (rc == Z_STREAM_END) {
                finished = true;
                break;
            }
            if (rc != Z_OK) {
                if (error) *error = QStringLiteral("deflate 解压失败（%1）").arg(rc);
                failed = true;
                break;
            }
        }
        const bool consumedAll =
            static_cast<quint64>(inputBytes.size()) == static_cast<quint64>(stream.total_in);
        inflateEnd(&stream);
        if (failed) return false;
        if (!finished) {
            if (error) *error = QStringLiteral("deflate 流未正常结束");
            return false;
        }
        if (!consumedAll) {
            if (error) *error = QStringLiteral("deflate 流含尾随字节");
            return false;
        }
    } else {
        ZSTD_DCtx *dctx = ZSTD_createDCtx();
        if (!dctx) {
            if (error) *error = QStringLiteral("无法初始化 zstd 解压器");
            return false;
        }
        struct DctxGuard {
            ZSTD_DCtx *ctx;
            ~DctxGuard() { ZSTD_freeDCtx(ctx); }
        } guard{dctx};
        ZSTD_inBuffer in{compressed.constData(), static_cast<std::size_t>(compressed.size()), 0};
        constexpr std::size_t kChunkSize = std::size_t{64} * 1024;
        std::vector<unsigned char> chunk(kChunkSize);
        bool finished = false;
        for (;;) {
            if (cancelled()) {
                if (error) *error = QStringLiteral("已取消");
                return false;
            }
            ZSTD_outBuffer out{chunk.data(), chunk.size(), 0};
            const std::size_t rc = ZSTD_decompressStream(dctx, &out, &in);
            if (ZSTD_isError(rc)) {
                if (error) {
                    *error = QStringLiteral("zstd 解压失败：%1")
                                 .arg(QString::fromUtf8(ZSTD_getErrorName(rc)));
                }
                return false;
            }
            if (out.pos > 0 && !writeChunk(chunk.data(), out.pos)) return false;
            if (rc == 0) {
                finished = true;
                break;
            }
            if (in.pos == in.size && out.pos == 0) {
                if (error) *error = QStringLiteral("zstd 帧未正常结束");
                return false;
            }
        }
        if (in.pos != in.size) {
            if (error) *error = QStringLiteral("zstd 帧含尾随字节");
            return false;
        }
        if (!finished) {
            if (error) *error = QStringLiteral("zstd 帧未正常结束");
            return false;
        }
    }
    if (total != entry.size) {
        if (error) *error = QStringLiteral("解压大小与文件树清单不一致");
        return false;
    }
    const QByteArray digest = hash.result().toHex();
    if (QString::fromLatin1(digest).compare(QString::fromStdString(entry.sha256),
                                            Qt::CaseInsensitive) != 0) {
        if (error) *error = QStringLiteral("下载文件 SHA-256 与文件树清单不一致");
        return false;
    }
    if (cancelled()) {
        if (error) *error = QStringLiteral("已取消");
        return false;
    }
    if (!file.commit()) {
        if (error) *error = QStringLiteral("提交增量更新暂存文件失败");
        return false;
    }
    return true;
}

bool deltaContentRangeMatches(const QNetworkReply *reply, const steer::update::tree::Entry &entry,
                              qint64 packageSize) {
    if (!reply) return false;
    if (reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() != 206) return false;
    const QString expected = QStringLiteral("bytes %1-%2/%3")
                                 .arg(entry.packOffset)
                                 .arg(entry.packOffset + entry.packLength - 1)
                                 .arg(packageSize);
    return reply->rawHeader("Content-Range").trimmed() == expected.toLatin1();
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
        if (m_reply && (m_replyKind == ReplyKind::Download || m_replyKind == ReplyKind::Tree ||
                        m_replyKind == ReplyKind::DeltaFile)) {
            m_abortReason = QStringLiteral("下载超时");
            m_reply->abort();
        }
    });
    m_planWatcher = steer::boundary::qt::createQt<QFutureWatcher<DownloadPlan>>(this);
    connect(m_planWatcher, &QFutureWatcher<DownloadPlan>::finished, this,
            [this]() { onPlanFinished(); });
    m_decodeWatcher = steer::boundary::qt::createQt<QFutureWatcher<DecodeResult>>(this);
    connect(m_decodeWatcher, &QFutureWatcher<DecodeResult>::finished, this,
            [this]() { onDecodeFinished(); });
    m_phase = m_supported ? QStringLiteral("idle") : QStringLiteral("disabled");
    loadPendingPackage();
    consumeApplyResult();
}

UpdateController::~UpdateController() {
    if (m_planCancel) m_planCancel->store(true);
    if (m_decodeCancel) m_decodeCancel->store(true);
    if (m_planWatcher && m_planWatcher->isRunning()) m_planWatcher->waitForFinished();
    if (m_decodeWatcher && m_decodeWatcher->isRunning()) m_decodeWatcher->waitForFinished();
}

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
    m_treePath.clear();
    m_overlayDir.clear();
    m_overlayTempDir.clear();
    m_applyMode.clear();
    m_downloadMode.clear();
    m_treeEntries = std::make_shared<std::vector<steer::update::tree::Entry>>();
    m_deltaRangeFallback = false;
    m_deltaIndices.clear();
    m_deltaPos = 0;
    m_deltaEntryIndex = -1;
    m_deltaBuffer.clear();
    m_treeText.clear();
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
    m_treePath.clear();
    m_overlayDir.clear();
    m_overlayTempDir.clear();
    m_applyMode.clear();
    m_downloadMode.clear();
    m_treeEntries = std::make_shared<std::vector<steer::update::tree::Entry>>();
    m_deltaRangeFallback = false;
    m_deltaIndices.clear();
    m_deltaPos = 0;
    m_deltaEntryIndex = -1;
    m_deltaBuffer.clear();
    m_treeText.clear();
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
    const QString selectedKind =
        manifest.schemaVersion == kManifestSchemaVersion2
            ? expectedPackageKindForSchema(kManifestSchemaVersion2, m_options.platform)
            : m_options.kind;
    QString selectError;
    const std::optional<UpdatePackage> package = selectUpdatePackage(
        manifest, m_options.platform, m_options.arch, selectedKind, &selectError);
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

QString UpdateController::updatesTagDir() const {
    return QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
        .filePath(m_manifest.tag);
}

QString UpdateController::treeFilePathFor(const QString &tag) const {
    if (!m_package.tree.has_value()) return QString();
    return QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
        .filePath(tag + QLatin1Char('/') + m_package.tree->file);
}

QString UpdateController::overlayDirFor(const QString &tag) const {
    return QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates")))
        .filePath(tag + QStringLiteral("/overlay"));
}

QString UpdateController::installedTreeRoot(QString *error) const {
    QString rootError;
    const QString installRoot = resolveInstallRoot(&rootError);
    if (installRoot.isEmpty()) {
        if (error) *error = rootError;
        return {};
    }
    if (m_options.platform == QLatin1String("linux")) {
        const QString current = QDir(installRoot).filePath(QStringLiteral("current"));
        QString canonical = QFileInfo(current).canonicalFilePath();
        if (canonical.isEmpty() || !QFileInfo(canonical).isDir()) {
            if (error) *error = QStringLiteral("当前安装树不存在");
            return {};
        }
        return canonical;
    }
    if (!QFileInfo(installRoot).isDir()) {
        if (error) *error = QStringLiteral("当前安装目录不存在");
        return {};
    }
    return QDir(installRoot).canonicalPath();
}

void UpdateController::cleanupDeltaTemp() {
    if (!m_overlayTempDir.isEmpty()) {
        QDir(m_overlayTempDir).removeRecursively();
        m_overlayTempDir.clear();
    }
    m_deltaBuffer.clear();
    m_deltaIndices.clear();
    m_deltaPos = 0;
    m_deltaEntryIndex = -1;
    m_treeText.clear();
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
    if (m_reply) {
        m_reply->abort();
        m_reply = nullptr;
        m_replyKind = ReplyKind::None;
    }
    if (m_planCancel) m_planCancel->store(true);
    if (m_decodeCancel) m_decodeCancel->store(true);
    ++m_planGeneration;
    ++m_decodeGeneration;
    m_deltaRangeFallback = false;

    cleanupOldUpdateDirs(m_manifest.tag);
    const QString tagDir = updatesTagDir();
    if (!QDir().mkpath(tagDir)) {
        failDownload(QStringLiteral("无法创建更新暂存目录"));
        return;
    }
    cleanupDeltaTemp();
    m_abortReason.clear();
    m_downloadFailure.clear();
    m_cancelRequested = false;
    m_receivedBytes = 0;
    m_totalBytes = 0;
    m_progress = 0.0;
    m_errorMessage.clear();
    m_promptVisible = true;
    emit progressChanged();
    setPhase(QStringLiteral("downloading"));
    if (m_manifest.schemaVersion == kManifestSchemaVersion2 && m_package.tree.has_value()) {
        m_downloadMode = QStringLiteral("delta");
        startTreeDownload();
        return;
    }
    m_downloadMode = QStringLiteral("full");
    beginFullPackageDownload();
}

void UpdateController::beginFullPackageDownload() {
    cleanupDownload();
    const QString tagDir = updatesTagDir();
    if (!QDir().mkpath(tagDir)) {
        failDownload(QStringLiteral("无法创建更新暂存目录"));
        return;
    }
    cleanupDeltaTemp();
    m_abortReason.clear();
    m_downloadMode = QStringLiteral("full");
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
    m_errorMessage.clear();
    m_promptVisible = true;
    emit progressChanged();
    setPhase(QStringLiteral("downloading"));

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
        if (m_reply != reply ||
            (m_replyKind != ReplyKind::Download && m_replyKind != ReplyKind::Tree &&
             m_replyKind != ReplyKind::DeltaFile)) {
            return;
        }
        m_timeout->start(m_options.downloadTimeoutMs);
        consumeDownloadData(reply);
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply]() { onDownloadFinished(reply); });
}

void UpdateController::startTreeDownload() {
    if (!m_package.tree.has_value()) {
        failDownload(QStringLiteral("下载状态异常"));
        return;
    }
    cleanupDownload();
    const QString tagDir = updatesTagDir();
    if (!QDir().mkpath(tagDir)) {
        failDownload(QStringLiteral("无法创建更新暂存目录"));
        return;
    }
    m_treeText.clear();
    m_savePath = QDir(tagDir).filePath(m_package.tree->file);
    m_saveFile = std::make_unique<QSaveFile>(m_savePath);
    if (!m_saveFile->open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        failDownload(QStringLiteral("无法写入更新文件树暂存文件"));
        return;
    }
    m_hash = std::make_unique<QCryptographicHash>(QCryptographicHash::Sha256);
    m_receivedBytes = 0;
    m_totalBytes = m_package.tree->size;
    m_progress = 0.0;
    m_errorMessage.clear();
    m_promptVisible = true;
    emit progressChanged();
    setPhase(QStringLiteral("downloading"));

    QNetworkRequest request(m_endpoint.assetUrl(m_manifest.tag, m_package.tree->file));
    request.setHeader(QNetworkRequest::UserAgentHeader,
                      QStringLiteral("Steer/%1").arg(m_options.currentVersion).toUtf8());
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,
                         QNetworkRequest::NoLessSafeRedirectPolicy);
    request.setMaximumRedirectsAllowed(5);
    QNetworkReply *reply = m_network->get(request);
    m_reply = reply;
    m_replyKind = ReplyKind::Tree;
    m_timeout->start(m_options.downloadTimeoutMs);
    connect(reply, &QNetworkReply::readyRead, this, [this, reply]() {
        if (m_reply != reply || m_replyKind != ReplyKind::Tree) return;
        m_timeout->start(m_options.downloadTimeoutMs);
        consumeDownloadData(reply);
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply]() { onDownloadFinished(reply); });
}

void UpdateController::consumeDownloadData(QNetworkReply *reply) {
    if (!m_hasPackage) return;
    if (m_replyKind == ReplyKind::DeltaFile) {
        if (m_deltaEntryIndex < 0 ||
            std::cmp_greater_equal(m_deltaEntryIndex, m_treeEntries->size())) {
            return;
        }
        const auto &entry = (*m_treeEntries)[static_cast<std::size_t>(m_deltaEntryIndex)];
        // 状态码与 Content-Range 必须在任何字节读入/QByteArray 追加之前确认；
        // 200/405/416/错区间直接 abort 并静默回退全量，避免把整包或错区间堆进内存。
        if (!deltaContentRangeMatches(reply, entry, m_package.size)) {
            m_deltaRangeFallback = true;
            reply->abort();
            return;
        }
        const QByteArray chunk = reply->readAll();
        if (chunk.isEmpty()) return;
        if (static_cast<quint64>(m_deltaBuffer.size()) + static_cast<quint64>(chunk.size()) >
            entry.packLength) {
            m_deltaRangeFallback = true;
            reply->abort();
            return;
        }
        m_deltaBuffer.append(chunk);
        m_receivedBytes += chunk.size();
        m_progress = m_totalBytes > 0
                         ? static_cast<qreal>(m_receivedBytes) / static_cast<qreal>(m_totalBytes)
                         : 0.0;
        m_progress = std::min(m_progress, 1.0);
        emit progressChanged();
        return;
    }
    const QByteArray chunk = reply->readAll();
    if (chunk.isEmpty()) return;
    if (!m_saveFile || !m_hash) return;
    const bool isTree = m_replyKind == ReplyKind::Tree;
    if (!isTree && m_replyKind != ReplyKind::Download) return;
    const qint64 limit =
        isTree && m_package.tree.has_value() ? m_package.tree->size : m_package.size;
    if (m_receivedBytes + chunk.size() > limit) {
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
    if (isTree) m_treeText.append(chunk);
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
    if (m_planCancel) m_planCancel->store(true);
    if (m_decodeCancel) m_decodeCancel->store(true);
    ++m_planGeneration;
    ++m_decodeGeneration;
    m_deltaRangeFallback = false;
    if (m_planWatcher && m_planWatcher->isRunning()) m_planWatcher->waitForFinished();
    if (m_decodeWatcher && m_decodeWatcher->isRunning()) m_decodeWatcher->waitForFinished();
    cleanupDownload();
    cleanupDeltaTemp();
    // 若当前下载路径就是此前已校验 ready 包/tree，QSaveFile cancelWriting 保留原文件，
    // 绝不能把已校验内容删掉；只有尚未成为 ready 的暂存路径才清理。
    if (!m_savePath.isEmpty() && m_savePath != m_packagePath && m_savePath != m_treePath) {
        QFile::remove(m_savePath);
    }
    clearUnreadyDeltaState();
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
    if (m_phase != QLatin1String("downloading")) return;
    if (m_reply) {
        m_cancelRequested = true;
        m_reply->abort();
        return;
    }
    // 计划/解码后台任务期间没有 m_reply：直接取消令牌、失效代际并回落 available，
    // 不留下 downloading 但无任何活动任务的僵死态。
    abortDownloadToAvailable();
}

void UpdateController::abortDownloadToAvailable() {
    if (m_planCancel) m_planCancel->store(true);
    if (m_decodeCancel) m_decodeCancel->store(true);
    ++m_planGeneration;
    ++m_decodeGeneration;
    m_deltaRangeFallback = false;
    if (m_planWatcher && m_planWatcher->isRunning()) m_planWatcher->waitForFinished();
    if (m_decodeWatcher && m_decodeWatcher->isRunning()) m_decodeWatcher->waitForFinished();
    cleanupDownload();
    cleanupDeltaTemp();
    if (!m_savePath.isEmpty() && m_savePath != m_packagePath && m_savePath != m_treePath) {
        QFile::remove(m_savePath);
    }
    clearUnreadyDeltaState();
    m_savePath.clear();
    m_downloadMode.clear();
    m_receivedBytes = 0;
    m_totalBytes = 0;
    m_progress = 0.0;
    m_errorMessage.clear();
    m_promptVisible = true;
    m_cancelRequested = false;
    setPhase(QStringLiteral("available"));
    emit progressChanged();
    emit stateChanged();
}

void UpdateController::clearUnreadyDeltaState() {
    if (m_manifest.schemaVersion != kManifestSchemaVersion2) return;
    if (canRetryInstall()) return;
    if (!m_treePath.isEmpty()) {
        QFile::remove(m_treePath);
        m_treePath.clear();
    }
    if (!m_packagePath.isEmpty()) {
        QFile::remove(m_packagePath);
        m_packagePath.clear();
    }
    const QString overlay = overlayDirFor(m_manifest.tag);
    QDir(overlay).removeRecursively();
    QDir(overlay + QStringLiteral(".old")).removeRecursively();
    m_overlayDir.clear();
    m_overlayTempDir.clear();
    m_applyMode.clear();
    m_treeEntries = std::make_shared<std::vector<steer::update::tree::Entry>>();
}

void UpdateController::onDownloadFinished(QNetworkReply *reply) {
    if (m_reply != reply) return;
    m_reply = nullptr;
    const ReplyKind kind = m_replyKind;
    m_replyKind = ReplyKind::None;
    m_timeout->stop();
    reply->deleteLater();
    const QNetworkReply::NetworkError error = reply->error();
    const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();

    if (m_cancelRequested) {
        abortDownloadToAvailable();
        return;
    }
    if (kind == ReplyKind::DeltaFile && m_deltaRangeFallback) {
        m_deltaRangeFallback = false;
        cleanupDownload();
        cleanupDeltaTemp();
        beginFullPackageDownload();
        return;
    }

    if (kind == ReplyKind::Tree) {
        handleTreeFinished(reply, status, error);
        return;
    }
    if (kind == ReplyKind::DeltaFile) {
        handleDeltaFileFinished(reply, status, error);
        return;
    }
    if (kind != ReplyKind::Download) return;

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
    if (m_manifest.schemaVersion == kManifestSchemaVersion2) {
        if (!m_package.tree.has_value()) {
            failDownload(QStringLiteral("更新清单缺少文件树元数据"));
            return;
        }
        const QString treePath = treeFilePathFor(m_manifest.tag);
        const QFileInfo treeInfo(treePath);
        if (!treeInfo.isFile() || treeInfo.size() != m_package.tree->size) {
            failDownload(QStringLiteral("已下载的更新文件树清单缺失或大小不符"));
            return;
        }
        m_treePath = treePath;
        m_applyMode = QStringLiteral("full");
        m_overlayDir.clear();
        QDir(overlayDirFor(m_manifest.tag)).removeRecursively();
    }
    m_progress = 1.0;
    m_receivedBytes = m_package.size;
    m_errorMessage.clear();
    m_promptVisible = true;
    persistPendingPackage();
    setPhase(QStringLiteral("ready"));
    emit progressChanged();
    emit stateChanged();
}

void UpdateController::handleTreeFinished(QNetworkReply *reply, int status,
                                          QNetworkReply::NetworkError error) {
    if (error != QNetworkReply::NoError || status != 200) {
        const QString detail = error != QNetworkReply::NoError
                                   ? reply->errorString()
                                   : QStringLiteral("HTTP %1").arg(status);
        failDownload(QStringLiteral("下载更新文件树清单失败：%1").arg(detail));
        return;
    }
    consumeDownloadData(reply);
    if (!m_abortReason.isEmpty()) {
        failDownload(m_abortReason);
        return;
    }
    if (!m_saveFile || !m_hash || !m_hasPackage || !m_hasManifest || !m_package.tree.has_value()) {
        failDownload(QStringLiteral("下载状态异常"));
        return;
    }
    if (m_receivedBytes != m_package.tree->size) {
        failDownload(QStringLiteral("下载文件大小与清单不一致"));
        return;
    }
    const QString actualSha = QString::fromLatin1(m_hash->result().toHex());
    if (actualSha.compare(m_package.tree->sha256, Qt::CaseInsensitive) != 0) {
        failDownload(QStringLiteral("更新文件树清单 SHA-256 校验失败"));
        return;
    }
    if (!verifyTreeSignature(m_manifest.tag, m_package, *m_package.tree,
                             defaultUpdatePublicKeyBase64())) {
        failDownload(QStringLiteral("更新文件树签名校验失败"));
        return;
    }
    std::string parseError;
    const std::string treeText(m_treeText.constData(), static_cast<std::size_t>(m_treeText.size()));
    const std::optional<tree::Manifest> parsed =
        tree::parseTreeManifest(treeText, static_cast<std::uint64_t>(m_package.size), &parseError);
    if (!parsed) {
        failDownload(
            QStringLiteral("更新文件树清单无效：%1").arg(QString::fromStdString(parseError)));
        return;
    }
    if (!m_saveFile->commit()) {
        failDownload(QStringLiteral("提交更新文件树清单失败"));
        return;
    }
    m_saveFile = nullptr;
    m_hash = nullptr;
    m_treePath = m_savePath;
    m_treeEntries = std::make_shared<std::vector<steer::update::tree::Entry>>(parsed->entries);
    m_receivedBytes = m_package.tree->size;
    m_totalBytes = m_package.tree->size;
    emit progressChanged();
    startInstalledTreePlan();
}

void UpdateController::startInstalledTreePlan() {
    QString rootError;
    const QString root = installedTreeRoot(&rootError);
    if (root.isEmpty()) {
        beginFullPackageDownload();
        return;
    }
    m_downloadMode = QStringLiteral("delta");
    const quint64 generation = ++m_planGeneration;
    auto cancel = std::make_shared<std::atomic_bool>(false);
    m_planCancel = cancel;
    const auto entries = m_treeEntries;
    m_planWatcher->setFuture(QtConcurrent::run([root, entries, cancel, generation]() {
        DownloadPlan plan;
        plan.generation = generation;
        QByteArray buffer;
        constexpr qsizetype kHashChunkSize = 65536;
        buffer.resize(kHashChunkSize);
        for (std::size_t i = 0; i < entries->size(); ++i) {
            if (cancel->load()) return plan;
            const auto &entry = (*entries)[i];
            if (entry.type != tree::EntryType::File) continue;
            const QString path = QDir(root).filePath(QString::fromUtf8(entry.path));
            const QFileInfo info(path);
            bool need = true;
            if (info.exists() && info.isFile() && !info.isSymLink() && info.size() >= 0 &&
                std::cmp_equal(info.size(), entry.size)) {
                QFile file(path);
                if (file.open(QIODevice::ReadOnly)) {
                    QCryptographicHash hash(QCryptographicHash::Sha256);
                    bool readOk = true;
                    for (;;) {
                        if (cancel->load()) return plan;
                        const qint64 n = file.read(buffer.data(), buffer.size());
                        if (n < 0) {
                            readOk = false;
                            break;
                        }
                        if (n == 0) break;
                        hash.addData(QByteArrayView(buffer.constData(), n));
                    }
                    if (readOk && !cancel->load()) {
                        const QString actual = QString::fromLatin1(hash.result().toHex());
                        if (actual.compare(QString::fromStdString(entry.sha256),
                                           Qt::CaseInsensitive) == 0) {
                            need = false;
                        }
                    }
                }
            }
            if (need) {
                plan.downloadIndices.append(static_cast<int>(i));
                plan.totalDownloadBytes += static_cast<qint64>(entry.packLength);
            }
        }
        return plan;
    }));
}

void UpdateController::onPlanFinished() {
    if (!m_planWatcher || !m_planWatcher->isFinished()) return;
    const DownloadPlan plan = m_planWatcher->result();
    if (plan.generation != m_planGeneration) return;
    if (m_phase != QLatin1String("downloading") || m_downloadMode != QLatin1String("delta") ||
        !m_package.tree.has_value()) {
        return;
    }
    if (!plan.error.isEmpty()) {
        failDownload(plan.error);
        return;
    }
    if (plan.fallbackFull) {
        beginFullPackageDownload();
        return;
    }
    m_deltaIndices = plan.downloadIndices;
    m_deltaPos = 0;
    m_totalBytes = m_package.tree->size + plan.totalDownloadBytes;
    m_receivedBytes = m_package.tree->size;
    m_progress = m_totalBytes > 0
                     ? static_cast<qreal>(m_receivedBytes) / static_cast<qreal>(m_totalBytes)
                     : 0.0;
    emit progressChanged();
    if (m_deltaIndices.isEmpty()) {
        finishDeltaReady();
        return;
    }
    m_overlayTempDir = QDir(updatesTagDir()).filePath(QStringLiteral("overlay.tmp"));
    QDir(m_overlayTempDir).removeRecursively();
    if (!QDir().mkpath(m_overlayTempDir)) {
        failDownload(QStringLiteral("无法创建增量更新暂存目录"));
        return;
    }
    sendNextDeltaFile();
}

void UpdateController::sendNextDeltaFile() {
    if (m_phase != QLatin1String("downloading") || m_downloadMode != QLatin1String("delta")) {
        return;
    }
    while (true) {
        if (m_deltaPos >= m_deltaIndices.size()) {
            finishDeltaReady();
            return;
        }
        m_deltaEntryIndex = m_deltaIndices.at(m_deltaPos);
        if (m_deltaEntryIndex < 0 ||
            std::cmp_greater_equal(m_deltaEntryIndex, m_treeEntries->size())) {
            failDownload(QStringLiteral("更新文件树条目越界"));
            return;
        }
        const auto &entry = (*m_treeEntries)[static_cast<std::size_t>(m_deltaEntryIndex)];
        m_deltaBuffer.clear();
        if (entry.packLength == 0) {
            QString error;
            if (!writeDecodedOverlayFile(m_overlayTempDir, entry, QByteArray(), nullptr, &error)) {
                failDownload(error);
                return;
            }
            m_deltaEntryIndex = -1;
            ++m_deltaPos;
            continue;
        }
        QNetworkRequest request(m_endpoint.assetUrl(m_manifest.tag, m_package.file));
        request.setHeader(QNetworkRequest::UserAgentHeader,
                          QStringLiteral("Steer/%1").arg(m_options.currentVersion).toUtf8());
        request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,
                             QNetworkRequest::NoLessSafeRedirectPolicy);
        request.setMaximumRedirectsAllowed(5);
        const qint64 start = static_cast<qint64>(entry.packOffset);
        const qint64 end = start + static_cast<qint64>(entry.packLength) - 1;
        request.setRawHeader("Range", QByteArray("bytes=") + QByteArray::number(start) +
                                          QByteArray("-") + QByteArray::number(end));
        QNetworkReply *reply = m_network->get(request);
        m_reply = reply;
        m_replyKind = ReplyKind::DeltaFile;
        m_timeout->start(m_options.downloadTimeoutMs);
        connect(reply, &QNetworkReply::readyRead, this, [this, reply]() {
            if (m_reply != reply || m_replyKind != ReplyKind::DeltaFile) return;
            m_timeout->start(m_options.downloadTimeoutMs);
            consumeDownloadData(reply);
        });
        connect(reply, &QNetworkReply::finished, this,
                [this, reply]() { onDownloadFinished(reply); });
        return;
    }
}

void UpdateController::handleDeltaFileFinished(QNetworkReply *reply, int status,
                                               QNetworkReply::NetworkError error) {
    if (m_phase != QLatin1String("downloading") || m_downloadMode != QLatin1String("delta")) {
        return;
    }
    if (m_deltaEntryIndex < 0 || std::cmp_greater_equal(m_deltaEntryIndex, m_treeEntries->size())) {
        failDownload(QStringLiteral("下载状态异常"));
        return;
    }
    const auto &entry = (*m_treeEntries)[static_cast<std::size_t>(m_deltaEntryIndex)];
    const auto fallbackToFull = [this]() {
        m_deltaRangeFallback = false;
        cleanupDownload();
        cleanupDeltaTemp();
        beginFullPackageDownload();
    };
    if (status == 200 || status == 405 || status == 416) {
        fallbackToFull();
        return;
    }
    if (error != QNetworkReply::NoError || status != 206) {
        const QString detail = error != QNetworkReply::NoError
                                   ? reply->errorString()
                                   : QStringLiteral("HTTP %1").arg(status);
        failDownload(QStringLiteral("下载更新失败：%1").arg(detail));
        return;
    }
    if (!deltaContentRangeMatches(reply, entry, m_package.size)) {
        fallbackToFull();
        return;
    }
    consumeDownloadData(reply);
    if (m_deltaRangeFallback) {
        fallbackToFull();
        return;
    }
    if (!m_abortReason.isEmpty()) {
        failDownload(m_abortReason);
        return;
    }
    if (std::cmp_not_equal(m_deltaBuffer.size(), entry.packLength)) {
        failDownload(QStringLiteral("下载内容大小与更新清单不一致"));
        return;
    }
    const tree::Entry entryCopy = entry;
    QByteArray compressed = std::move(m_deltaBuffer);
    m_deltaBuffer.clear();
    m_deltaEntryIndex = -1;
    const quint64 generation = ++m_decodeGeneration;
    auto cancel = std::make_shared<std::atomic_bool>(false);
    m_decodeCancel = cancel;
    const QString overlayDir = m_overlayTempDir;
    m_decodeWatcher->setFuture(QtConcurrent::run(
        [overlayDir, entryCopy, compressed = std::move(compressed), cancel, generation]() {
            DecodeResult result;
            result.generation = generation;
            result.ok = writeDecodedOverlayFile(overlayDir, entryCopy, compressed, cancel.get(),
                                                &result.error);
            if (cancel->load()) result.ok = false;
            return result;
        }));
}

void UpdateController::onDecodeFinished() {
    if (!m_decodeWatcher || !m_decodeWatcher->isFinished()) return;
    const DecodeResult result = m_decodeWatcher->result();
    if (result.generation != m_decodeGeneration) return;
    if (m_phase != QLatin1String("downloading") || m_downloadMode != QLatin1String("delta")) {
        return;
    }
    if (!result.ok) {
        failDownload(result.error.isEmpty() ? QStringLiteral("增量更新文件解压校验失败")
                                            : result.error);
        return;
    }
    ++m_deltaPos;
    sendNextDeltaFile();
}

void UpdateController::finishDeltaReady() {
    const QString finalOverlay = overlayDirFor(m_manifest.tag);
    const QString backupOverlay = finalOverlay + QStringLiteral(".old");
    QDir(backupOverlay).removeRecursively();
    const bool hadOld = QFileInfo::exists(finalOverlay);
    if (hadOld && !QDir().rename(finalOverlay, backupOverlay)) {
        failDownload(QStringLiteral("无法替换增量更新暂存目录"));
        return;
    }
    bool committed = false;
    if (!m_overlayTempDir.isEmpty()) {
        committed = QDir().rename(m_overlayTempDir, finalOverlay);
        if (committed) m_overlayTempDir.clear();
    } else {
        committed = QDir().mkpath(finalOverlay);
    }
    if (!committed) {
        if (hadOld) QDir().rename(backupOverlay, finalOverlay);
        failDownload(QStringLiteral("无法提交增量更新暂存目录"));
        return;
    }
    QDir(backupOverlay).removeRecursively();
    m_overlayDir = finalOverlay;
    m_applyMode = QStringLiteral("delta");
    m_packagePath.clear();
    m_progress = 1.0;
    m_receivedBytes = m_totalBytes;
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
    const bool schema2 = m_manifest.schemaVersion == kManifestSchemaVersion2;
    QStringList lines;
    lines << QStringLiteral("schema=%1").arg(schema2 ? 2 : 1)
          << QStringLiteral("tag=%1").arg(hexOf(m_manifest.tag))
          << QStringLiteral("version=%1").arg(hexOf(m_manifest.version))
          << QStringLiteral("platform=%1").arg(hexOf(m_package.platform))
          << QStringLiteral("arch=%1").arg(hexOf(m_package.arch))
          << QStringLiteral("kind=%1").arg(hexOf(m_package.kind))
          << QStringLiteral("file=%1").arg(hexOf(m_package.file));
    QString packagePath = m_packagePath;
    if (schema2 && m_applyMode == QLatin1String("delta")) {
        packagePath = QDir(updatesTagDir()).filePath(m_package.file);
    }
    lines << QStringLiteral("package=%1").arg(hexOf(packagePath))
          << QStringLiteral("sha256=%1").arg(hexOf(m_package.sha256))
          << QStringLiteral("size=%1").arg(m_package.size)
          << QStringLiteral("signature=%1").arg(hexOf(m_package.signature));
    if (schema2 && m_package.tree.has_value()) {
        lines << QStringLiteral("tree_file=%1").arg(hexOf(m_package.tree->file))
              << QStringLiteral("tree_size=%1").arg(m_package.tree->size)
              << QStringLiteral("tree_sha256=%1").arg(hexOf(m_package.tree->sha256))
              << QStringLiteral("tree_signature=%1").arg(hexOf(m_package.tree->signature))
              << QStringLiteral("apply_mode=%1").arg(hexOf(m_applyMode));
    }
    lines << QStringLiteral("install_root=%1")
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
    if (!m_supported || !m_hasManifest || !m_hasPackage) {
        if (error) *error = QStringLiteral("当前没有可安装的更新");
        return false;
    }
    const bool schema2 = m_manifest.schemaVersion == kManifestSchemaVersion2;
    if (schema2) {
        if (!m_package.tree.has_value()) {
            if (error) *error = QStringLiteral("更新清单缺少文件树元数据");
            return false;
        }
        if (m_treePath.isEmpty()) m_treePath = treeFilePathFor(m_manifest.tag);
        const QFileInfo treeInfo(m_treePath);
        if (!treeInfo.isFile() || treeInfo.size() != m_package.tree->size) {
            if (error) *error = QStringLiteral("已下载的更新文件树清单不存在或大小不符");
            return false;
        }
        if (m_applyMode == QLatin1String("delta")) {
            if (m_overlayDir.isEmpty()) m_overlayDir = overlayDirFor(m_manifest.tag);
            if (!QFileInfo(m_overlayDir).isDir()) {
                if (error) *error = QStringLiteral("增量更新暂存目录不存在");
                return false;
            }
        } else if (m_applyMode == QLatin1String("full")) {
            const QFileInfo packageInfo(m_packagePath);
            if (!packageInfo.isFile() || packageInfo.size() != m_package.size) {
                if (error) *error = QStringLiteral("已下载的安装包不存在或大小不符");
                return false;
            }
        } else {
            if (error) *error = QStringLiteral("更新安装模式无效");
            return false;
        }
    } else {
        const QFileInfo packageInfo(m_packagePath);
        if (!packageInfo.isFile() || packageInfo.size() != m_package.size) {
            if (error) *error = QStringLiteral("已下载的安装包不存在或大小不符");
            return false;
        }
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
    if (!m_hasManifest || !m_hasPackage) return false;
    if (m_manifest.schemaVersion == kManifestSchemaVersion2) {
        if (!m_package.tree.has_value()) return false;
        const QString treePath =
            m_treePath.isEmpty() ? treeFilePathFor(m_manifest.tag) : m_treePath;
        const QFileInfo treeInfo(treePath);
        if (!treeInfo.isFile() || treeInfo.size() != m_package.tree->size) return false;
        if (m_applyMode == QLatin1String("delta")) {
            const QString overlay =
                m_overlayDir.isEmpty() ? overlayDirFor(m_manifest.tag) : m_overlayDir;
            return !overlay.isEmpty() && QFileInfo(overlay).isDir();
        }
        if (m_applyMode == QLatin1String("full")) {
            const QFileInfo packageInfo(m_packagePath);
            return packageInfo.isFile() && packageInfo.size() == m_package.size;
        }
        return false;
    }
    return !m_packagePath.isEmpty() && QFileInfo(m_packagePath).isFile();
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
    QJsonObject pkg{
        {QStringLiteral("platform"), m_package.platform},
        {QStringLiteral("arch"), m_package.arch},
        {QStringLiteral("kind"), m_package.kind},
        {QStringLiteral("file"), m_package.file},
        {QStringLiteral("size"), static_cast<double>(m_package.size)},
        {QStringLiteral("sha256"), m_package.sha256},
        {QStringLiteral("signature"), m_package.signature},
    };
    if (m_package.tree.has_value()) {
        pkg.insert(QStringLiteral("tree"),
                   QJsonObject{
                       {QStringLiteral("file"), m_package.tree->file},
                       {QStringLiteral("size"), static_cast<double>(m_package.tree->size)},
                       {QStringLiteral("sha256"), m_package.tree->sha256},
                       {QStringLiteral("signature"), m_package.tree->signature},
                   });
    }
    QJsonObject rootObj{
        {QStringLiteral("schemaVersion"), m_manifest.schemaVersion},
        {QStringLiteral("tag"), m_manifest.tag},
        {QStringLiteral("notes"), m_manifest.notes},
        {QStringLiteral("package"), pkg},
    };
    if (m_manifest.schemaVersion == kManifestSchemaVersion2) {
        rootObj.insert(QStringLiteral("applyMode"),
                       m_applyMode.isEmpty() ? QStringLiteral("full") : m_applyMode);
    }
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
    const int schemaVersion = rootObj.value(QStringLiteral("schemaVersion")).toInt(1);
    const QJsonObject manifestObj{
        {QStringLiteral("schemaVersion"), schemaVersion},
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
    const QString kind =
        manifest->schemaVersion == kManifestSchemaVersion2
            ? expectedPackageKindForSchema(kManifestSchemaVersion2, m_options.platform)
            : m_options.kind;
    const std::optional<UpdatePackage> package =
        selectUpdatePackage(*manifest, m_options.platform, m_options.arch, kind);
    if (!package) {
        removePendingPackage();
        return;
    }
    const QString tagDir =
        QDir(QDir(m_options.stateRoot).filePath(QStringLiteral("updates"))).filePath(manifest->tag);
    const QString packagePath = QDir(tagDir).filePath(package->file);
    QString applyMode;
    QString treePath;
    QString overlayDir;
    if (manifest->schemaVersion == kManifestSchemaVersion2) {
        if (!package->tree.has_value()) {
            removePendingPackage();
            return;
        }
        applyMode = rootObj.value(QStringLiteral("applyMode")).toString(QStringLiteral("full"));
        if (applyMode != QLatin1String("full") && applyMode != QLatin1String("delta")) {
            removePendingPackage();
            return;
        }
        treePath = QDir(tagDir).filePath(package->tree->file);
        const QFileInfo treeInfo(treePath);
        if (!treeInfo.isFile() || treeInfo.size() != package->tree->size) {
            removePendingPackage();
            return;
        }
        if (applyMode == QLatin1String("full")) {
            const QFileInfo packageInfo(packagePath);
            if (!packageInfo.isFile() || packageInfo.size() != package->size) {
                removePendingPackage();
                return;
            }
        } else {
            overlayDir = QDir(tagDir).filePath(QStringLiteral("overlay"));
            if (!QFileInfo(overlayDir).isDir()) {
                removePendingPackage();
                return;
            }
        }
    } else {
        const QFileInfo packageInfo(packagePath);
        if (!packageInfo.isFile() || packageInfo.size() != package->size) {
            removePendingPackage();
            return;
        }
    }
    const UpdateManifest &restoredManifest = *manifest;
    const UpdatePackage &restoredPackage = *package;
    m_manifest = restoredManifest;
    m_hasManifest = true;
    m_package = restoredPackage;
    m_hasPackage = true;
    m_targetVersion = restoredManifest.tag;
    m_notes = formatUpdateNotes(restoredManifest.notes, restoredManifest.tag);
    m_packagePath = applyMode == QLatin1String("delta") ? QString() : packagePath;
    m_treePath = treePath;
    m_overlayDir = overlayDir;
    m_applyMode = applyMode;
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
        m_treePath.clear();
        m_overlayDir.clear();
        m_overlayTempDir.clear();
        m_applyMode.clear();
        m_downloadMode.clear();
        m_treeEntries = std::make_shared<std::vector<steer::update::tree::Entry>>();
        m_targetVersion.clear();
        setPhase(QStringLiteral("idle"));
    }
    emit stateChanged();
}

}  // namespace steer::update
