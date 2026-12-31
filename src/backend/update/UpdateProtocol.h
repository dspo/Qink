#pragma once

// 更新协议纯逻辑：endpoint、GitHub Releases 兼容路径、清单校验、版本比较与
// Ed25519 签名验证。全部无网络/无磁盘副作用，便于表驱动单测；网络与平台动作归
// UpdateController / SteerUpdater。
//
// 契约（docs/local-release-update.md）：
//   GET <endpoint>/releases/latest/download/steer-update.json
//   GET <endpoint>/releases/download/<tag>/<asset>
// 默认 endpoint = https://github.com/dspo/Qink；STEER_RELEASE_ENDPOINT 可覆盖为
// 仓库根 URL（loopback 允许 http，其它必须 https）。

#include <QByteArray>
#include <QList>
#include <QString>
#include <QUrl>
#include <optional>

namespace steer::update {

inline constexpr const char *kDefaultEndpoint = "https://github.com/dspo/Qink";
inline constexpr const char *kManifestAsset = "steer-update.json";
// schema 1 = 旧协议（dmg/tar-zst 整包）；schema 2 = 已安装树差分协议
//（macOS zip / Linux 多帧 tar-zst + tree manifest）。桥接版本同时支持两者。
inline constexpr int kManifestSchemaVersionLegacy = 1;
inline constexpr int kManifestSchemaVersion2 = 2;

struct UpdateTree {
    QString file;
    qint64 size = 0;
    QString sha256;
    QString signature;
};

struct UpdatePackage {
    QString platform;
    QString arch;
    QString kind;
    QString file;
    qint64 size = 0;
    QString sha256;
    QString signature;
    std::optional<UpdateTree> tree;
};

struct UpdateManifest {
    int schemaVersion = 0;
    QString tag;
    QString version;
    QString notes;
    QList<UpdatePackage> packages;
};

struct ReleaseEndpoint {
    QUrl baseUrl;
    bool loopback = false;

    [[nodiscard]] QUrl manifestUrl() const;
    [[nodiscard]] QUrl assetUrl(const QString &tag, const QString &file) const;
};

[[nodiscard]] QString defaultReleaseEndpoint();
[[nodiscard]] std::optional<ReleaseEndpoint> parseReleaseEndpoint(const QString &raw,
                                                                  QString *error = nullptr);
[[nodiscard]] bool isLoopbackHost(const QString &host);
[[nodiscard]] bool isStrictReleaseTag(const QString &tag);
[[nodiscard]] bool isValidAssetName(const QString &file);
[[nodiscard]] bool isValidPlatformKind(const QString &platform, const QString &kind);
[[nodiscard]] bool isValidPlatformKindForSchema(int schemaVersion, const QString &platform,
                                                const QString &kind);
[[nodiscard]] bool isNewerVersion(const QString &candidateTag, const QString &installedVersion);

// 更新说明展示归一化：把清单 notes（可能是 Markdown）收敛为更新卡片可直接显示的
// 纯文本——剥强调/行内代码标记、标题前缀、列表符号转 •，并去掉与卡片标题重复的
// 首行版本号与 “Changes since …” 抬头；幂等、确定性。
[[nodiscard]] QString formatUpdateNotes(const QString &raw, const QString &tag = QString());

[[nodiscard]] std::optional<UpdateManifest> parseUpdateManifest(const QByteArray &json,
                                                                QString *error = nullptr);
[[nodiscard]] std::optional<UpdatePackage> selectUpdatePackage(const UpdateManifest &manifest,
                                                               const QString &platform,
                                                               const QString &arch,
                                                               const QString &kind,
                                                               QString *error = nullptr);
[[nodiscard]] QString canonicalSigningPayload(const QString &tag, const UpdatePackage &package);
[[nodiscard]] bool verifyPackageSignature(const QString &tag, const UpdatePackage &package,
                                          const QString &publicKeyBase64);
[[nodiscard]] QString canonicalTreeSigningPayload(const QString &tag, const UpdatePackage &package,
                                                  const UpdateTree &tree);
[[nodiscard]] bool verifyTreeSignature(const QString &tag, const UpdatePackage &package,
                                       const UpdateTree &tree, const QString &publicKeyBase64);
[[nodiscard]] QString defaultUpdatePublicKeyBase64();

[[nodiscard]] QString currentPlatform();
[[nodiscard]] QString currentArch();
[[nodiscard]] QString expectedPackageKind();
[[nodiscard]] QString expectedPackageKindForSchema(int schemaVersion,
                                                   const QString &platform = QString());

}  // namespace steer::update
