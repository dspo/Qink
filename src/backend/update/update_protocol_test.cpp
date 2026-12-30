// update_protocol_test：endpoint / 清单 / 版本比较 / Ed25519 签名纯逻辑 headless 回归。
// 验证：ctest -R update_protocol 或 ./build/update_protocol_test
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStringList>
#include <cstdio>

#include "update/UpdateProtocol.h"

using steer::update::canonicalSigningPayload;
using steer::update::currentArch;
using steer::update::currentPlatform;
using steer::update::defaultReleaseEndpoint;
using steer::update::defaultUpdatePublicKeyBase64;
using steer::update::expectedPackageKind;
using steer::update::formatUpdateNotes;
using steer::update::isNewerVersion;
using steer::update::isStrictReleaseTag;
using steer::update::isValidAssetName;
using steer::update::parseReleaseEndpoint;
using steer::update::parseUpdateManifest;
using steer::update::selectUpdatePackage;
using steer::update::UpdateManifest;
using steer::update::UpdatePackage;
using steer::update::verifyPackageSignature;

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

constexpr auto kSha = "827b99e6814643c7216369fdc79f8028a26aad14a5f4b8c4bc789239c44a1f21";
constexpr auto kSig =
    "N/V5RIBzxev9h4xbtel9JqGpmdHQtPV0NtNuHBeVm78W+fF0bxs+I+k6VquYdNAeQngzfzN3TZoYY8gX/R8wBA==";

QJsonObject validPackage() {
    return QJsonObject{
        {QStringLiteral("platform"), QStringLiteral("macos")},
        {QStringLiteral("arch"), QStringLiteral("arm64")},
        {QStringLiteral("kind"), QStringLiteral("dmg")},
        {QStringLiteral("file"), QStringLiteral("Steer-v0.1.9-macos-arm64.dmg")},
        {QStringLiteral("size"), 26},
        {QStringLiteral("sha256"), QString::fromLatin1(kSha)},
        {QStringLiteral("signature"), QString::fromLatin1(kSig)},
    };
}

QJsonObject validManifest() {
    return QJsonObject{
        {QStringLiteral("schemaVersion"), 1},
        {QStringLiteral("tag"), QStringLiteral("v0.1.9")},
        {QStringLiteral("version"), QStringLiteral("v0.1.9")},
        {QStringLiteral("notes"), QStringLiteral("release notes")},
        {QStringLiteral("packages"), QJsonArray{validPackage()}},
    };
}

QByteArray bytesOf(const QJsonObject &obj) {
    return QJsonDocument(obj).toJson(QJsonDocument::Compact);
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);

    // ---- endpoint ----
    check(defaultReleaseEndpoint() == QStringLiteral("https://github.com/dspo/Qink"),
          QStringLiteral("默认 endpoint 指向 dspo/Qink"));
    auto def = parseReleaseEndpoint(QString());
    check(def && def->baseUrl.toString() == QStringLiteral("https://github.com/dspo/Qink") &&
              !def->loopback &&
              def->manifestUrl().toString() ==
                  QStringLiteral(
                      "https://github.com/dspo/Qink/releases/latest/download/steer-update.json"),
          QStringLiteral("空值回落默认 GitHub 并拼 latest 清单 URL"));
    auto local = parseReleaseEndpoint(QStringLiteral("http://127.0.0.1:3314/dspo/Qink/"));
    check(local && local->loopback &&
              local->baseUrl.toString() == QStringLiteral("http://127.0.0.1:3314/dspo/Qink") &&
              local->assetUrl(QStringLiteral("v0.1.9"),
                              QStringLiteral("Steer-v0.1.9-macos-arm64.dmg"))
                      .toString() == QStringLiteral("http://127.0.0.1:3314/dspo/Qink/releases/"
                                                    "download/v0.1.9/Steer-v0.1.9-macos-arm64.dmg"),
          QStringLiteral("loopback 覆盖允许 http 并生成版本化资产 URL"));
    QString err;
    check(!parseReleaseEndpoint(QStringLiteral("http://example.com/dspo/Qink"), &err) &&
              !err.isEmpty(),
          QStringLiteral("非回环 http 被拒绝"));
    check(!parseReleaseEndpoint(QStringLiteral("file:///tmp/repo"), &err),
          QStringLiteral("file scheme 被拒绝"));
    check(!parseReleaseEndpoint(QStringLiteral("https://user:pass@github.com/dspo/Qink"), &err),
          QStringLiteral("带凭据 URL 被拒绝"));
    check(!parseReleaseEndpoint(QStringLiteral("https://github.com/dspo/Qink?x=1"), &err),
          QStringLiteral("带 query URL 被拒绝"));
    check(!parseReleaseEndpoint(QStringLiteral("https://github.com/dspo/Qink#frag"), &err),
          QStringLiteral("带 fragment URL 被拒绝"));
    check(parseReleaseEndpoint(QStringLiteral("http://localhost:3314/dspo/Qink")).has_value() &&
              parseReleaseEndpoint(QStringLiteral("http://[::1]:3314/dspo/Qink")).has_value(),
          QStringLiteral("localhost 与 IPv6 loopback 允许 http"));

    // ---- version ----
    check(isStrictReleaseTag(QStringLiteral("v0.1.9")) &&
              !isStrictReleaseTag(QStringLiteral("0.1.9")) &&
              !isStrictReleaseTag(QStringLiteral("v0.1.9-rc1")) &&
              !isStrictReleaseTag(QStringLiteral("v0.1.9-dirty")),
          QStringLiteral("严格 release tag 规则"));
    check(isNewerVersion(QStringLiteral("v0.1.10"), QStringLiteral("v0.1.9")),
          QStringLiteral("v0.1.10 大于 v0.1.9"));
    check(!isNewerVersion(QStringLiteral("v0.1.9"), QStringLiteral("v0.1.9")),
          QStringLiteral("同版本不算更新"));
    check(!isNewerVersion(QStringLiteral("v0.1.9"), QStringLiteral("v0.1.9-abc123-dirty")),
          QStringLiteral("安装版本带工作区后缀时同 tag 不反向提示"));
    check(isNewerVersion(QStringLiteral("v0.2.0"), QStringLiteral("v0.1.9-abc123-dirty")),
          QStringLiteral("安装版本带工作区后缀时高版本仍提示"));
    check(!isNewerVersion(QStringLiteral("v0.1.9-dirty"), QStringLiteral("v0.1.8")),
          QStringLiteral("脏候选 tag 不被接受"));

    // ---- formatUpdateNotes ----
    check(formatUpdateNotes(QString()) == QString(), QStringLiteral("空 notes 仍为空"));
    check(formatUpdateNotes(QStringLiteral("v0.1.9 release")) == QStringLiteral("v0.1.9 release"),
          QStringLiteral("纯文本 notes 原样保留"));
    check(formatUpdateNotes(QStringLiteral("## What's Changed\n* item one by @a\n"
                                           "**Full Changelog**: https://example.com/compare")) ==
              QStringLiteral("What's Changed\n• item one by @a\n"
                             "Full Changelog: https://example.com/compare"),
          QStringLiteral("Markdown 轻标记收敛为纯文本"));
    check(formatUpdateNotes(QStringLiteral("v0.2.0\n\nChanges since v0.1.15:\n\n"
                                           "- (Piano) one\n- two `code` **bold**\n"),
                            QStringLiteral("v0.2.0")) ==
              QStringLiteral("• (Piano) one\n• two code bold"),
          QStringLiteral("去掉 tag / Changes since 抬头并收敛列表"));
    check(formatUpdateNotes(QStringLiteral("\n\n- a\r\n\r\n\r\n- b  \n\n")) ==
              QStringLiteral("• a\n\n• b"),
          QStringLiteral("CRLF 归一、空行折叠与尾空白收敛"));

    // ---- manifest ----
    auto parsed = parseUpdateManifest(bytesOf(validManifest()), &err);
    check(parsed && parsed->tag == QStringLiteral("v0.1.9") && parsed->packages.size() == 1 &&
              parsed->notes == QStringLiteral("release notes"),
          QStringLiteral("合法清单解析"));
    if (!parsed) {
        qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                               : QStringLiteral("%1 FAILURES").arg(s_failures));
        return 1;
    }
    const UpdateManifest &manifest = *parsed;
    {
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("schemaVersion"), 2);
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("schemaVersion 不符拒绝"));
    }
    {
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("version"), QStringLiteral("v0.1.8"));
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("tag/version 不一致拒绝"));
    }
    {
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("tag"), QStringLiteral("v0.1.9-dirty"));
        bad.insert(QStringLiteral("version"), QStringLiteral("v0.1.9-dirty"));
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("脏 tag 清单拒绝"));
    }
    {
        QJsonObject badPkg = validPackage();
        badPkg.insert(QStringLiteral("file"), QStringLiteral("../evil.dmg"));
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{badPkg});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("路径穿越文件名拒绝"));
    }
    {
        QJsonObject badPkg = validPackage();
        badPkg.insert(QStringLiteral("kind"), QStringLiteral("tar-zst"));
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{badPkg});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("platform/kind 不匹配拒绝"));
    }
    {
        QJsonObject badPkg = validPackage();
        badPkg.insert(QStringLiteral("sha256"), QStringLiteral("short"));
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{badPkg});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("坏 sha256 拒绝"));
    }
    {
        QJsonObject badPkg = validPackage();
        badPkg.insert(QStringLiteral("signature"), QStringLiteral("not-base64"));
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{badPkg});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("坏签名编码拒绝"));
    }
    {
        QJsonObject badPkg = validPackage();
        badPkg.insert(QStringLiteral("size"), 0);
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{badPkg});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("非正大小拒绝"));
    }
    {
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{validPackage(), validPackage()});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("重复平台条目拒绝"));
    }
    {
        QJsonObject bad = validManifest();
        bad.insert(QStringLiteral("packages"), QJsonArray{});
        check(!parseUpdateManifest(bytesOf(bad), &err), QStringLiteral("空 packages 拒绝"));
    }
    check(!parseUpdateManifest(QByteArray("{bad json"), &err), QStringLiteral("坏 JSON 拒绝"));
    {
        auto pkg = selectUpdatePackage(manifest, QStringLiteral("macos"), QStringLiteral("arm64"),
                                       QStringLiteral("dmg"));
        check(pkg.has_value(), QStringLiteral("按平台/架构/kind 选中安装包"));
        check(!selectUpdatePackage(manifest, QStringLiteral("macos"), QStringLiteral("x86_64"),
                                   QStringLiteral("dmg")),
              QStringLiteral("架构不匹配不选包"));
        check(!selectUpdatePackage(manifest, QStringLiteral("linux"), QStringLiteral("x86_64"),
                                   QStringLiteral("tar-zst")),
              QStringLiteral("平台不匹配不选包"));
        if (!pkg) return 1;
        const UpdatePackage &selected = *pkg;
        const QString payload = canonicalSigningPayload(manifest.tag, selected);
        check(payload == QStringLiteral("steer-update-v1\nv0.1.9\nmacos\narm64\ndmg\n"
                                        "Steer-v0.1.9-macos-arm64.dmg\n26\n%1")
                             .arg(QString::fromLatin1(kSha)),
              QStringLiteral("签名 canonical payload 字段顺序锁定"));
        check(verifyPackageSignature(manifest.tag, selected, defaultUpdatePublicKeyBase64()),
              QStringLiteral("Ed25519 签名校验通过"));
        UpdatePackage tampered = selected;
        tampered.sha256 = QString(64, QLatin1Char('0'));
        check(!verifyPackageSignature(manifest.tag, tampered, defaultUpdatePublicKeyBase64()),
              QStringLiteral("篡改 sha256 后签名校验失败"));
        check(!verifyPackageSignature(QStringLiteral("v0.2.0"), selected,
                                      defaultUpdatePublicKeyBase64()),
              QStringLiteral("错误 tag 签名校验失败"));
        check(
            !verifyPackageSignature(manifest.tag, selected,
                                    QStringLiteral("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")),
            QStringLiteral("错误公钥签名校验失败"));
        check(isValidAssetName(QStringLiteral("Steer-v0.1.9-macos-arm64.dmg")) &&
                  !isValidAssetName(QStringLiteral("../x")),
              QStringLiteral("资产文件名白名单"));
    }
    check(!currentPlatform().isEmpty() && !currentArch().isEmpty() &&
              !expectedPackageKind().isEmpty(),
          QStringLiteral("当前平台/架构/kind 探测非空"));

    qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                           : QStringLiteral("%1 FAILURES").arg(s_failures));
    return s_failures == 0 ? 0 : 1;
}
