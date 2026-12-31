#include "update/UpdateProtocol.h"

#include <openssl/evp.h>

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QJsonValue>
#include <QRegularExpression>
#include <QSysInfo>
#include <QVersionNumber>
#include <cmath>
#include <memory>

#ifndef STEER_UPDATE_PUBLIC_KEY_B64
#define STEER_UPDATE_PUBLIC_KEY_B64 "y0aK8niQgZRLC/j+VBufwUPfkge4133n1gCfvYEOhMo="
#endif

namespace steer::update {
namespace {

constexpr double kMaxPackageBytes = 4.0 * 1024.0 * 1024.0 * 1024.0;

bool fail(QString *error, const QString &message) {
    if (error) *error = message;
    return false;
}

bool requireString(const QJsonObject &object, const QString &key, QString *out, QString *error) {
    const QJsonValue value = object.value(key);
    if (!value.isString())
        return fail(error, QStringLiteral("manifest field '%1' must be a string").arg(key));
    const QString text = value.toString();
    if (text.isEmpty())
        return fail(error, QStringLiteral("manifest field '%1' must not be empty").arg(key));
    *out = text;
    return true;
}

bool isHexSha256(const QString &value) {
    static const QRegularExpression re(QStringLiteral("^[0-9a-fA-F]{64}$"));
    return re.match(value).hasMatch();
}

bool decodeSignature(const QString &text, QByteArray *out) {
    if (text.isEmpty()) return false;
    const QByteArray latin = text.toLatin1();
    const QByteArray decoded = QByteArray::fromBase64(latin);
    if (decoded.size() != 64) return false;
    if (decoded.toBase64() != latin) return false;
    *out = decoded;
    return true;
}

}  // namespace

QString defaultReleaseEndpoint() { return QString::fromLatin1(kDefaultEndpoint); }

bool isLoopbackHost(const QString &host) {
    const QString h = host.toLower();
    return h == QLatin1String("127.0.0.1") || h == QLatin1String("localhost") ||
           h == QLatin1String("::1");
}

std::optional<ReleaseEndpoint> parseReleaseEndpoint(const QString &raw, QString *error) {
    const QString input = raw.trimmed().isEmpty() ? defaultReleaseEndpoint() : raw.trimmed();
    if (input.contains(QLatin1Char('#')) || input.contains(QLatin1Char('?'))) {
        fail(error, QStringLiteral("endpoint must not contain query or fragment"));
        return std::nullopt;
    }
    QUrl url(input, QUrl::StrictMode);
    if (!url.isValid() || url.host().isEmpty()) {
        fail(error, QStringLiteral("endpoint is not a valid HTTP(S) repository URL"));
        return std::nullopt;
    }
    if (!url.userInfo().isEmpty()) {
        fail(error, QStringLiteral("endpoint must not contain credentials"));
        return std::nullopt;
    }
    const QString scheme = url.scheme().toLower();
    const bool loopback = isLoopbackHost(url.host());
    if (scheme != QLatin1String("https") && scheme != QLatin1String("http")) {
        fail(error, QStringLiteral("endpoint scheme must be https (http only for loopback)"));
        return std::nullopt;
    }
    if (scheme == QLatin1String("http") && !loopback) {
        fail(error, QStringLiteral("plain http endpoint is only allowed for loopback hosts"));
        return std::nullopt;
    }
    QString path = url.path();
    while (path.size() > 1 && path.endsWith(QLatin1Char('/'))) path.chop(1);
    if (path == QLatin1String("/")) path.clear();
    url.setPath(path);
    url.setFragment(QString());
    url.setQuery(QString());
    ReleaseEndpoint endpoint;
    endpoint.baseUrl = url;
    endpoint.loopback = loopback;
    return endpoint;
}

QUrl ReleaseEndpoint::manifestUrl() const {
    QUrl target = baseUrl;
    QString path = target.path();
    if (path.endsWith(QLatin1Char('/'))) path.chop(1);
    target.setPath(path + QStringLiteral("/releases/latest/download/") +
                   QString::fromLatin1(kManifestAsset));
    return target;
}

QUrl ReleaseEndpoint::assetUrl(const QString &tag, const QString &file) const {
    QUrl target = baseUrl;
    QString path = target.path();
    if (path.endsWith(QLatin1Char('/'))) path.chop(1);
    target.setPath(path + QStringLiteral("/releases/download/") + tag + QLatin1Char('/') + file);
    return target;
}

bool isStrictReleaseTag(const QString &tag) {
    static const QRegularExpression re(QStringLiteral("^v\\d+\\.\\d+\\.\\d+$"));
    return re.match(tag).hasMatch();
}

bool isValidAssetName(const QString &file) {
    static const QRegularExpression re(QStringLiteral("^[A-Za-z0-9][A-Za-z0-9._-]*$"));
    return file != QLatin1String(kManifestAsset) && re.match(file).hasMatch();
}

bool isValidPlatformKind(const QString &platform, const QString &kind) {
    return (platform == QLatin1String("macos") && kind == QLatin1String("dmg")) ||
           (platform == QLatin1String("linux") && kind == QLatin1String("tar-zst"));
}

bool isValidPlatformKindForSchema(int schemaVersion, const QString &platform, const QString &kind) {
    if (schemaVersion == kManifestSchemaVersionLegacy) {
        return isValidPlatformKind(platform, kind);
    }
    if (schemaVersion == kManifestSchemaVersion2) {
        return (platform == QLatin1String("macos") && kind == QLatin1String("zip")) ||
               (platform == QLatin1String("linux") && kind == QLatin1String("tar-zst"));
    }
    return false;
}

bool isNewerVersion(const QString &candidateTag, const QString &installedVersion) {
    static const QRegularExpression strict(QStringLiteral("^v(\\d+\\.\\d+\\.\\d+)$"));
    const QRegularExpressionMatch match = strict.match(candidateTag);
    if (!match.hasMatch()) return false;
    QString installed = installedVersion.trimmed();
    if (installed.startsWith(QLatin1Char('v')) || installed.startsWith(QLatin1Char('V'))) {
        installed.remove(0, 1);
    }
    const qsizetype suffix = installed.indexOf(QRegularExpression(QStringLiteral("[-+]")));
    if (suffix >= 0) installed.truncate(suffix);
    static const QRegularExpression numeric(QStringLiteral("^\\d+(\\.\\d+)*$"));
    if (!numeric.match(installed).hasMatch()) return false;
    const QVersionNumber candidate = QVersionNumber::fromString(match.captured(1));
    const QVersionNumber current = QVersionNumber::fromString(installed);
    if (candidate.isNull() || current.isNull()) return false;
    return QVersionNumber::compare(candidate, current) > 0;
}

QString formatUpdateNotes(const QString &raw, const QString &tag) {
    QString text = raw;
    text.replace(QLatin1String("\r\n"), QLatin1String("\n"));
    text.replace(QLatin1Char('\r'), QLatin1Char('\n'));

    static const QRegularExpression heading(QStringLiteral("^\\s{0,3}#{1,6}\\s+"));
    static const QRegularExpression bullet(QStringLiteral("^(\\s*)[-*+]\\s+"));
    static const QRegularExpression changesSince(QStringLiteral("^Changes since\\s+\\S+:$"),
                                                 QRegularExpression::CaseInsensitiveOption);

    const QStringList rawLines = text.split(QLatin1Char('\n'));
    QStringList lines;
    lines.reserve(rawLines.size());
    for (QString line : rawLines) {
        line.remove(heading);
        line.replace(bullet, QStringLiteral("\\1• "));
        line.remove(QLatin1String("**"));
        line.remove(QLatin1Char('`'));
        while (!line.isEmpty() &&
               (line.endsWith(QLatin1Char(' ')) || line.endsWith(QLatin1Char('\t'))))
            line.chop(1);
        lines.append(line);
    }

    // 卡片标题已带版本号：去掉首行版本号及紧随其后的 “Changes since …:” 抬头行。
    qsizetype first = 0;
    const auto skipBlank = [&lines, &first]() {
        while (first < lines.size() && lines.at(first).isEmpty()) ++first;
    };
    skipBlank();
    if (first < lines.size() && !tag.isEmpty() && lines.at(first).trimmed() == tag) {
        ++first;
        skipBlank();
    }
    if (first < lines.size() && changesSince.match(lines.at(first).trimmed()).hasMatch()) {
        ++first;
        skipBlank();
    }

    // 压掉多余空行（连续空行只留一行），并去掉首尾空白行。
    QStringList out;
    bool pendingBlank = false;
    for (qsizetype i = first; i < lines.size(); ++i) {
        const QString &line = lines.at(i);
        if (line.isEmpty()) {
            if (!out.isEmpty()) pendingBlank = true;
            continue;
        }
        if (pendingBlank) {
            out.append(QString());
            pendingBlank = false;
        }
        out.append(line);
    }
    return out.join(QLatin1Char('\n'));
}

std::optional<UpdateManifest> parseUpdateManifest(const QByteArray &json, QString *error) {
    QJsonParseError parseError{};
    const QJsonDocument doc = QJsonDocument::fromJson(json, &parseError);
    if (parseError.error != QJsonParseError::NoError || !doc.isObject()) {
        fail(error, QStringLiteral("update manifest is not valid JSON object"));
        return std::nullopt;
    }
    const QJsonObject obj = doc.object();
    const QJsonValue schemaValue = obj.value(QStringLiteral("schemaVersion"));
    if (!schemaValue.isDouble() ||
        (schemaValue.toInt(-1) != kManifestSchemaVersionLegacy &&
         schemaValue.toInt(-1) != kManifestSchemaVersion2) ||
        std::floor(schemaValue.toDouble()) != schemaValue.toDouble()) {
        fail(error, QStringLiteral("unsupported update manifest schemaVersion"));
        return std::nullopt;
    }
    UpdateManifest manifest;
    manifest.schemaVersion = schemaValue.toInt(-1);
    if (!requireString(obj, QStringLiteral("tag"), &manifest.tag, error) ||
        !requireString(obj, QStringLiteral("version"), &manifest.version, error)) {
        return std::nullopt;
    }
    if (!isStrictReleaseTag(manifest.tag) || manifest.version != manifest.tag) {
        fail(error, QStringLiteral("manifest tag/version must be equal strict release tags"));
        return std::nullopt;
    }
    const QJsonValue notesValue = obj.value(QStringLiteral("notes"));
    if (!notesValue.isUndefined() && !notesValue.isNull()) {
        if (!notesValue.isString()) {
            fail(error, QStringLiteral("manifest notes must be a string"));
            return std::nullopt;
        }
        manifest.notes = notesValue.toString();
    }
    const QJsonValue packagesValue = obj.value(QStringLiteral("packages"));
    if (!packagesValue.isArray() || packagesValue.toArray().isEmpty()) {
        fail(error, QStringLiteral("manifest packages must be a non-empty array"));
        return std::nullopt;
    }
    for (const QJsonValue entry : packagesValue.toArray()) {
        if (!entry.isObject()) {
            fail(error, QStringLiteral("manifest package entry must be an object"));
            return std::nullopt;
        }
        const QJsonObject pkgObj = entry.toObject();
        UpdatePackage pkg;
        if (!requireString(pkgObj, QStringLiteral("platform"), &pkg.platform, error) ||
            !requireString(pkgObj, QStringLiteral("arch"), &pkg.arch, error) ||
            !requireString(pkgObj, QStringLiteral("kind"), &pkg.kind, error) ||
            !requireString(pkgObj, QStringLiteral("file"), &pkg.file, error) ||
            !requireString(pkgObj, QStringLiteral("sha256"), &pkg.sha256, error) ||
            !requireString(pkgObj, QStringLiteral("signature"), &pkg.signature, error)) {
            return std::nullopt;
        }
        if (!isValidPlatformKindForSchema(manifest.schemaVersion, pkg.platform, pkg.kind)) {
            fail(error, QStringLiteral("manifest package platform/kind mismatch"));
            return std::nullopt;
        }
        if ((pkg.platform == QLatin1String("macos") && pkg.arch != QLatin1String("arm64") &&
             pkg.arch != QLatin1String("x86_64")) ||
            (pkg.platform == QLatin1String("linux") && pkg.arch != QLatin1String("x86_64") &&
             pkg.arch != QLatin1String("arm64"))) {
            fail(error, QStringLiteral("unsupported manifest architecture"));
            return std::nullopt;
        }
        if (!isValidAssetName(pkg.file)) {
            fail(error, QStringLiteral("invalid manifest asset file name"));
            return std::nullopt;
        }
        if (!isHexSha256(pkg.sha256)) {
            fail(error, QStringLiteral("manifest sha256 must be 64 hex characters"));
            return std::nullopt;
        }
        pkg.sha256 = pkg.sha256.toLower();
        QByteArray decoded;
        if (!decodeSignature(pkg.signature, &decoded)) {
            fail(error, QStringLiteral("manifest signature must be a base64 Ed25519 signature"));
            return std::nullopt;
        }
        const QJsonValue sizeValue = pkgObj.value(QStringLiteral("size"));
        if (!sizeValue.isDouble()) {
            fail(error, QStringLiteral("manifest package size must be an integer"));
            return std::nullopt;
        }
        const double rawSize = sizeValue.toDouble();
        if (!std::isfinite(rawSize) || rawSize <= 0.0 || rawSize > kMaxPackageBytes ||
            std::floor(rawSize) != rawSize) {
            fail(error, QStringLiteral("manifest package size out of range"));
            return std::nullopt;
        }
        pkg.size = static_cast<qint64>(rawSize);
        if (manifest.schemaVersion == kManifestSchemaVersion2) {
            const QJsonValue treeValue = pkgObj.value(QStringLiteral("tree"));
            if (!treeValue.isObject()) {
                fail(error, QStringLiteral("schema 2 package missing tree metadata"));
                return std::nullopt;
            }
            const QJsonObject treeObj = treeValue.toObject();
            UpdateTree tree;
            if (!requireString(treeObj, QStringLiteral("file"), &tree.file, error) ||
                !requireString(treeObj, QStringLiteral("sha256"), &tree.sha256, error) ||
                !requireString(treeObj, QStringLiteral("signature"), &tree.signature, error)) {
                return std::nullopt;
            }
            if (!isValidAssetName(tree.file) || !isHexSha256(tree.sha256)) {
                fail(error,
                     QStringLiteral("schema 2 tree metadata has invalid asset name or sha256"));
                return std::nullopt;
            }
            tree.sha256 = tree.sha256.toLower();
            QByteArray treeSig;
            if (!decodeSignature(tree.signature, &treeSig)) {
                fail(error,
                     QStringLiteral("schema 2 tree signature must be base64 Ed25519 signature"));
                return std::nullopt;
            }
            const QJsonValue treeSizeValue = treeObj.value(QStringLiteral("size"));
            if (!treeSizeValue.isDouble()) {
                fail(error, QStringLiteral("schema 2 tree size must be an integer"));
                return std::nullopt;
            }
            const double treeRawSize = treeSizeValue.toDouble();
            if (!std::isfinite(treeRawSize) || treeRawSize <= 0.0 ||
                treeRawSize > kMaxPackageBytes || std::floor(treeRawSize) != treeRawSize) {
                fail(error, QStringLiteral("schema 2 tree size out of range"));
                return std::nullopt;
            }
            tree.size = static_cast<qint64>(treeRawSize);
            pkg.tree = tree;
        }
        for (const UpdatePackage &existing : manifest.packages) {
            if (existing.platform == pkg.platform && existing.arch == pkg.arch &&
                existing.kind == pkg.kind) {
                fail(error, QStringLiteral("duplicate manifest package for platform/arch/kind"));
                return std::nullopt;
            }
        }
        manifest.packages.append(pkg);
    }
    return manifest;
}

std::optional<UpdatePackage> selectUpdatePackage(const UpdateManifest &manifest,
                                                 const QString &platform, const QString &arch,
                                                 const QString &kind, QString *error) {
    for (const UpdatePackage &pkg : manifest.packages) {
        if (pkg.platform == platform && pkg.arch == arch && pkg.kind == kind) return pkg;
    }
    fail(error, QStringLiteral("no update package for current platform/arch/kind"));
    return std::nullopt;
}

QString canonicalSigningPayload(const QString &tag, const UpdatePackage &package) {
    return QStringList{
        QStringLiteral("steer-update-v1"),
        tag,
        package.platform,
        package.arch,
        package.kind,
        package.file,
        QString::number(package.size),
        package.sha256,
    }
        .join(QLatin1Char('\n'));
}

namespace {

bool verifyEd25519Payload(const QByteArray &payload, const QString &signatureBase64,
                          const QString &publicKeyBase64) {
    const QByteArray publicKey = QByteArray::fromBase64(publicKeyBase64.toLatin1());
    QByteArray signatureBytes;
    if (publicKey.size() != 32 || !decodeSignature(signatureBase64, &signatureBytes)) return false;
    using PkeyPtr = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
    using MdCtxPtr = std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)>;
    const void *publicPtr = publicKey.constData();
    const auto *publicBytes = static_cast<const unsigned char *>(publicPtr);
    PkeyPtr pkey(EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr, publicBytes,
                                             static_cast<size_t>(publicKey.size())),
                 &EVP_PKEY_free);
    if (!pkey) return false;
    MdCtxPtr ctx(EVP_MD_CTX_new(), &EVP_MD_CTX_free);
    if (!ctx) return false;
    if (EVP_DigestVerifyInit(ctx.get(), nullptr, nullptr, nullptr, pkey.get()) != 1) return false;
    const void *sigPtr = signatureBytes.constData();
    const void *payloadPtr = payload.constData();
    return EVP_DigestVerify(ctx.get(), static_cast<const unsigned char *>(sigPtr),
                            static_cast<size_t>(signatureBytes.size()),
                            static_cast<const unsigned char *>(payloadPtr),
                            static_cast<size_t>(payload.size())) == 1;
}

}  // namespace

bool verifyPackageSignature(const QString &tag, const UpdatePackage &package,
                            const QString &publicKeyBase64) {
    if (!isStrictReleaseTag(tag) || !isValidAssetName(package.file)) return false;
    return verifyEd25519Payload(canonicalSigningPayload(tag, package).toUtf8(), package.signature,
                                publicKeyBase64);
}

QString canonicalTreeSigningPayload(const QString &tag, const UpdatePackage &package,
                                    const UpdateTree &tree) {
    return QStringList{
        QStringLiteral("steer-update-tree-v1"),
        tag,
        package.platform,
        package.arch,
        package.kind,
        package.file,
        QString::number(package.size),
        package.sha256,
        tree.file,
        QString::number(tree.size),
        tree.sha256,
    }
        .join(QLatin1Char('\n'));
}

bool verifyTreeSignature(const QString &tag, const UpdatePackage &package, const UpdateTree &tree,
                         const QString &publicKeyBase64) {
    if (!isStrictReleaseTag(tag) || !isValidAssetName(package.file) ||
        !isValidAssetName(tree.file)) {
        return false;
    }
    return verifyEd25519Payload(canonicalTreeSigningPayload(tag, package, tree).toUtf8(),
                                tree.signature, publicKeyBase64);
}

QString defaultUpdatePublicKeyBase64() { return QString::fromLatin1(STEER_UPDATE_PUBLIC_KEY_B64); }

QString currentPlatform() {
#if defined(Q_OS_MACOS)
    return QStringLiteral("macos");
#elif defined(Q_OS_LINUX)
    return QStringLiteral("linux");
#else
    return QString();
#endif
}

QString currentArch() {
    QString arch = QSysInfo::currentCpuArchitecture().toLower();
    if (arch == QLatin1String("arm64") || arch == QLatin1String("aarch64")) {
        return QStringLiteral("arm64");
    }
    if (arch == QLatin1String("x86_64") || arch == QLatin1String("amd64")) {
        return QStringLiteral("x86_64");
    }
    return arch;
}

QString expectedPackageKind() {
    return expectedPackageKindForSchema(kManifestSchemaVersionLegacy, currentPlatform());
}

QString expectedPackageKindForSchema(int schemaVersion, const QString &platform) {
    const QString resolvedPlatform = platform.isEmpty() ? currentPlatform() : platform;
    if (resolvedPlatform == QLatin1String("macos")) {
        return schemaVersion == kManifestSchemaVersion2 ? QStringLiteral("zip")
                                                        : QStringLiteral("dmg");
    }
    if (resolvedPlatform == QLatin1String("linux")) return QStringLiteral("tar-zst");
    return QString();
}

}  // namespace steer::update
