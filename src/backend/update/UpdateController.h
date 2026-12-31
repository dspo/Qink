#pragma once

// 自动更新控制器：QML 唯一更新状态源（QML 只做显式 phase 渲染）。
// 职责：检查 GitHub 兼容清单、异步下载并校验 size/sha256/Ed25519 签名、落地 ready
// 包、锁定安装目标、写 apply job、复制并启动独立 SteerUpdater helper、随后正常退出。
// helper 在应用退出后完成替换/解包/原子切换/回滚/重启；主应用不依赖 helper 存活
// 期间继续运行。状态机与持久化边界见 docs/local-release-update.md。
//
// 测试可注入 endpoint/平台/架构/state root/安装目录/apply 启动回调；生产默认构造
// 读取 STEER_RELEASE_ENDPOINT、当前版本（CMake STEER_APP_VERSION）与平台。打包态
// 标记 STEER_PACKAGED_BUILD 缺省为开发构建（不自动检查；STEER_UPDATE_FORCE=1 可
// 供显式本地调试，self-test 下强制关闭自动检查）。

#include <QtQml/qqml.h>

#include <QCryptographicHash>
#include <QFutureWatcher>
#include <QNetworkReply>
#include <QObject>
#include <QPointer>
#include <QString>
#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include <vector>

#include "TreeManifest.h"
#include "UpdateProtocol.h"

class QNetworkAccessManager;
class QNetworkReply;
class QSaveFile;
class QTimer;

namespace steer::update {

// macOS 安装根推导：由 applicationDirPath 规范化出 .app bundle，并校验其为
// appsRoot（生产为 /Applications）下已存在的 .app 目录。失败返回 nullopt 并写 error。
[[nodiscard]] std::optional<QString> resolveMacInstallRoot(const QString &appDir,
                                                           const QString &appsRoot,
                                                           QString *error = nullptr);

class UpdateController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    Q_PROPERTY(QString phase READ phase NOTIFY stateChanged)
    Q_PROPERTY(QString currentVersion READ currentVersion CONSTANT)
    Q_PROPERTY(QString targetVersion READ targetVersion NOTIFY stateChanged)
    Q_PROPERTY(QString notes READ notes NOTIFY stateChanged)
    Q_PROPERTY(qreal progress READ progress NOTIFY progressChanged)
    Q_PROPERTY(qint64 receivedBytes READ receivedBytes NOTIFY progressChanged)
    Q_PROPERTY(qint64 totalBytes READ totalBytes NOTIFY progressChanged)
    Q_PROPERTY(QString errorMessage READ errorMessage NOTIFY stateChanged)
    Q_PROPERTY(QString installResultMessage READ installResultMessage NOTIFY stateChanged)
    Q_PROPERTY(bool installResultOk READ installResultOk NOTIFY stateChanged)
    Q_PROPERTY(bool promptVisible READ promptVisible NOTIFY stateChanged)
    Q_PROPERTY(bool supported READ supported CONSTANT)
    Q_PROPERTY(bool canRetryInstall READ canRetryInstall NOTIFY stateChanged)

public:
    struct Options {
        QString endpoint;
        QString platform;
        QString arch;
        QString kind;
        QString currentVersion;
        QString stateRoot;
        QString helperPath;
        QString installRoot;
        bool packagedBuild = false;
        bool forceSupported = false;
        bool autoCheck = true;
        int metadataTimeoutMs = 15000;
        int downloadTimeoutMs = 60000;
        // 测试注入：提供时替代真实 detached helper 启动（仍写 job/复制 helper）。
        std::function<bool(const QString &jobPath)> spawnApply;
        bool quitAfterSpawn = true;
    };

    explicit UpdateController(QObject *parent = nullptr);
    explicit UpdateController(Options options, QObject *parent = nullptr);
    ~UpdateController() override;

    UpdateController(const UpdateController &) = delete;
    UpdateController &operator=(const UpdateController &) = delete;

    static QObject *create(class QQmlEngine *qmlEngine, class QJSEngine *jsEngine);

    QString phase() const { return m_phase; }
    QString currentVersion() const { return m_options.currentVersion; }
    QString targetVersion() const { return m_targetVersion; }
    QString notes() const { return m_notes; }
    qreal progress() const { return m_progress; }
    qint64 receivedBytes() const { return m_receivedBytes; }
    qint64 totalBytes() const { return m_totalBytes; }
    QString errorMessage() const { return m_errorMessage; }
    QString installResultMessage() const { return m_installResultMessage; }
    bool installResultOk() const { return m_installResultOk; }
    bool promptVisible() const { return m_promptVisible; }
    bool supported() const { return m_supported; }
    bool canRetryInstall() const;

    Q_INVOKABLE void startAutoCheck();
    Q_INVOKABLE void checkNow();
    Q_INVOKABLE void download();
    Q_INVOKABLE void cancelDownload();
    Q_INVOKABLE void restartAndInstall();
    Q_INVOKABLE void skipVersion();
    Q_INVOKABLE void dismissPrompt();

signals:
    void stateChanged();
    void progressChanged();

private:
    void initializeState();
    void startCheck(bool manual);
    void onCheckFinished(QNetworkReply *reply);
    void setCheckError(const QString &message, bool manual);
    void consumeDownloadData(QNetworkReply *reply);
    void onDownloadFinished(QNetworkReply *reply);
    void failDownload(const QString &message);
    void cleanupDownload();
    void beginFullPackageDownload();
    void startTreeDownload();
    void handleTreeFinished(QNetworkReply *reply, int status, QNetworkReply::NetworkError error);
    void startInstalledTreePlan();
    void onPlanFinished();
    void sendNextDeltaFile();
    void handleDeltaFileFinished(QNetworkReply *reply, int status,
                                 QNetworkReply::NetworkError error);
    void onDecodeFinished();
    void finishDeltaReady();
    void abortDownloadToAvailable();
    void clearUnreadyDeltaState();
    void cleanupDeltaTemp();
    QString installedTreeRoot(QString *error) const;
    QString updatesTagDir() const;
    QString treeFilePathFor(const QString &tag) const;
    QString overlayDirFor(const QString &tag) const;
    void resetPromptState();
    void setPhase(const QString &phase);
    void persistDismissedTag(const QString &tag) const;
    QString loadDismissedTag() const;
    void persistPendingPackage() const;
    void loadPendingPackage();
    void removePendingPackage() const;
    void cleanupOldUpdateDirs(const QString &keepTag) const;
    void consumeApplyResult();
    bool prepareInstallJob(QString *jobPath, QString *helperIntent, QString *error);
    QString resolveInstallRoot(QString *error) const;
    void writeApplyJob(const QString &path) const;

    Options m_options;
    ReleaseEndpoint m_endpoint;
    bool m_endpointValid = false;
    QString m_endpointError;
    bool m_supported = false;
    QString m_phase = QStringLiteral("disabled");
    QString m_targetVersion;
    QString m_notes;
    QString m_errorMessage;
    QString m_installResultMessage;
    bool m_installResultOk = true;
    bool m_promptVisible = false;
    bool m_manualCheck = false;
    bool m_autoCheckStarted = false;
    bool m_quitAfterApplyResult = false;

    UpdateManifest m_manifest;
    UpdatePackage m_package;
    bool m_hasManifest = false;
    bool m_hasPackage = false;
    QString m_packagePath;
    QString m_savePath;
    qreal m_progress = 0.0;
    qint64 m_receivedBytes = 0;
    qint64 m_totalBytes = 0;
    bool m_cancelRequested = false;
    QString m_abortReason;
    QString m_downloadFailure;

    struct DownloadPlan {
        bool fallbackFull = false;
        QString error;
        QList<int> downloadIndices;
        qint64 totalDownloadBytes = 0;
        quint64 generation = 0;
    };

    QNetworkAccessManager *m_network = nullptr;
    QTimer *m_timeout = nullptr;
    QPointer<QNetworkReply> m_reply;
    enum class ReplyKind { None, Check, Download, Tree, DeltaFile };
    ReplyKind m_replyKind = ReplyKind::None;
    std::unique_ptr<QSaveFile> m_saveFile;
    std::unique_ptr<QCryptographicHash> m_hash;
    QFutureWatcher<DownloadPlan> *m_planWatcher = nullptr;
    std::shared_ptr<std::atomic_bool> m_planCancel;
    quint64 m_planGeneration = 0;

    struct DecodeResult {
        bool ok = false;
        QString error;
        quint64 generation = 0;
    };
    QFutureWatcher<DecodeResult> *m_decodeWatcher = nullptr;
    std::shared_ptr<std::atomic_bool> m_decodeCancel;
    quint64 m_decodeGeneration = 0;
    bool m_deltaRangeFallback = false;

    // schema 2（已安装树差分）状态：ready 时保留 tree 路径 / overlay 目录 / 应用模式。
    QString m_treePath;
    QString m_overlayDir;
    QString m_overlayTempDir;
    QString m_applyMode;     // "full" | "delta"（schema 2 ready 态）
    QString m_downloadMode;  // 本次下载目标模式（"full" | "delta"）
    std::shared_ptr<const std::vector<steer::update::tree::Entry>> m_treeEntries =
        std::make_shared<const std::vector<steer::update::tree::Entry>>();
    QList<int> m_deltaIndices;
    int m_deltaPos = 0;
    int m_deltaEntryIndex = -1;
    QByteArray m_deltaBuffer;
    QByteArray m_treeText;
};

}  // namespace steer::update
