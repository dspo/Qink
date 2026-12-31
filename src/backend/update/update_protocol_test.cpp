// update_protocol_test：endpoint / 清单 / 版本比较 / Ed25519 签名纯逻辑 headless 回归。
// 验证：ctest -R update_protocol 或 ./build/update_protocol_test
#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStringList>
#include <cstdio>

#include "update/TreeManifest.h"
#include "update/UpdateProtocol.h"

using steer::update::canonicalSigningPayload;
using steer::update::canonicalTreeSigningPayload;
using steer::update::currentArch;
using steer::update::currentPlatform;
using steer::update::defaultReleaseEndpoint;
using steer::update::defaultUpdatePublicKeyBase64;
using steer::update::expectedPackageKind;
using steer::update::expectedPackageKindForSchema;
using steer::update::formatUpdateNotes;
using steer::update::isNewerVersion;
using steer::update::isStrictReleaseTag;
using steer::update::isValidAssetName;
using steer::update::parseReleaseEndpoint;
using steer::update::parseUpdateManifest;
using steer::update::selectUpdatePackage;
using steer::update::UpdateManifest;
using steer::update::UpdatePackage;
using steer::update::UpdateTree;
using steer::update::verifyPackageSignature;
using steer::update::verifyTreeSignature;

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

constexpr auto kPkgSha2 = "3e2b640c4a45777e3e885018961a7f04d722259075f43de7d0b0511d1547b2d8";
constexpr auto kTreeSha2 = "87170a61e7f01a0cb60b328f4811352c0fdfa14aaba22ec4e0c23ead833abfbe";
constexpr auto kPkgSig2 =
    "4v8OfG+HlUFeIEJqj2MtJLDnTVc+G2pTawZHsmTdZxi+KFwK3kkwhJrPxbl+rRAf6oUIaoR7xIV/"
    "d5194wrECQ==";
constexpr auto kTreeSig2 =
    "oV0AI9W9AOaAqwtSxAbHRIDDU/crf/K+XYMP35yDqkilnwcu+hooeY28MZDlr6VZs2tSPOk4BKijbcG+"
    "NfdNDQ==";

const char *kSchema2TreeText =
    "steer-tree-v1\n"
    "dir\t755\t436f6e74656e7473\n"
    "file\t644\t8\tbdb76a222a49ddc0189065b7c0ecce50681728aa7f72a5a19ecaf485239b5fe1\t0\t8"
    "\tnone\t436f6e74656e74732f496e666f2e706c697374\n"
    "dir\t755\t436f6e74656e74732f4d61634f53\n"
    "file\t755\t10\t3e2b640c4a45777e3e885018961a7f04d722259075f43de7d0b0511d1547b2d8\t0\t10"
    "\tnone\t436f6e74656e74732f4d61634f532f5374656572\n";

QJsonObject validTreeObj() {
    return QJsonObject{
        {QStringLiteral("file"), QStringLiteral("Steer-v0.1.9-macos-arm64.zip.tree")},
        {QStringLiteral("size"), 328},
        {QStringLiteral("sha256"), QString::fromLatin1(kTreeSha2)},
        {QStringLiteral("signature"), QString::fromLatin1(kTreeSig2)},
    };
}

QJsonObject validSchema2Package() {
    return QJsonObject{
        {QStringLiteral("platform"), QStringLiteral("macos")},
        {QStringLiteral("arch"), QStringLiteral("arm64")},
        {QStringLiteral("kind"), QStringLiteral("zip")},
        {QStringLiteral("file"), QStringLiteral("Steer-v0.1.9-macos-arm64.zip")},
        {QStringLiteral("size"), 10},
        {QStringLiteral("sha256"), QString::fromLatin1(kPkgSha2)},
        {QStringLiteral("signature"), QString::fromLatin1(kPkgSig2)},
        {QStringLiteral("tree"), validTreeObj()},
    };
}

QJsonObject validSchema2Manifest() {
    return QJsonObject{
        {QStringLiteral("schemaVersion"), 2},
        {QStringLiteral("tag"), QStringLiteral("v0.1.9")},
        {QStringLiteral("version"), QStringLiteral("v0.1.9")},
        {QStringLiteral("notes"), QStringLiteral("schema 2 notes")},
        {QStringLiteral("packages"), QJsonArray{validSchema2Package()}},
    };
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
        bad.insert(QStringLiteral("schemaVersion"), 3);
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
    // ---- schema 2 ----
    {
        auto parsed2 = parseUpdateManifest(bytesOf(validSchema2Manifest()), &err);
        bool schema2TreeOk = false;
        if (parsed2 && parsed2->schemaVersion == 2 && parsed2->packages.size() == 1) {
            const auto &firstPkg = parsed2->packages[0];
            if (const auto &firstTree = firstPkg.tree) schema2TreeOk = firstTree->size == 328;
        }
        check(schema2TreeOk, QStringLiteral("schema 2 清单解析（含 tree 元数据）"));
        if (parsed2) {
            const UpdatePackage &p2 = parsed2->packages[0];
            auto selected2 = selectUpdatePackage(*parsed2, QStringLiteral("macos"),
                                                 QStringLiteral("arm64"), QStringLiteral("zip"));
            check(selected2.has_value(), QStringLiteral("schema 2 按 zip kind 选包"));
            if (const auto &tree = p2.tree) {
                const QString payload = canonicalTreeSigningPayload(parsed2->tag, p2, *tree);
                check(payload ==
                          QStringLiteral("steer-update-tree-v1\nv0.1.9\nmacos\narm64\nzip\n"
                                         "Steer-v0.1.9-macos-arm64.zip\n10\n%1\n"
                                         "Steer-v0.1.9-macos-arm64.zip.tree\n328\n%2")
                              .arg(QString::fromLatin1(kPkgSha2), QString::fromLatin1(kTreeSha2)),
                      QStringLiteral("tree 签名 canonical payload 字段顺序锁定"));
                check(verifyPackageSignature(parsed2->tag, p2, defaultUpdatePublicKeyBase64()),
                      QStringLiteral("schema 2 package 签名校验通过"));
                check(verifyTreeSignature(parsed2->tag, p2, *tree, defaultUpdatePublicKeyBase64()),
                      QStringLiteral("schema 2 tree 签名校验通过"));
                UpdateTree tamperedTree = *tree;
                tamperedTree.sha256 = QString(64, QLatin1Char('0'));
                check(!verifyTreeSignature(parsed2->tag, p2, tamperedTree,
                                           defaultUpdatePublicKeyBase64()),
                      QStringLiteral("篡改 tree sha256 后 tree 签名校验失败"));
                UpdatePackage tamperedPkg = p2;
                tamperedPkg.sha256 = QString(64, QLatin1Char('0'));
                check(!verifyTreeSignature(parsed2->tag, tamperedPkg, *tree,
                                           defaultUpdatePublicKeyBase64()),
                      QStringLiteral("篡改 package sha256 后 tree 签名校验失败"));
                check(!verifyTreeSignature(QStringLiteral("v0.2.0"), p2, *tree,
                                           defaultUpdatePublicKeyBase64()),
                      QStringLiteral("错误 tag 的 tree 签名校验失败"));
            }
        }
        QJsonObject noTree = validSchema2Manifest();
        QJsonObject noTreePkg = validSchema2Package();
        noTreePkg.remove(QStringLiteral("tree"));
        noTree.insert(QStringLiteral("packages"), QJsonArray{noTreePkg});
        check(!parseUpdateManifest(bytesOf(noTree), &err),
              QStringLiteral("schema 2 缺 tree 元数据拒绝"));
        QJsonObject badTreePkg = validSchema2Package();
        QJsonObject badTree = validTreeObj();
        badTree.insert(QStringLiteral("size"), 0);
        badTreePkg.insert(QStringLiteral("tree"), badTree);
        QJsonObject badTreeManifest = validSchema2Manifest();
        badTreeManifest.insert(QStringLiteral("packages"), QJsonArray{badTreePkg});
        check(!parseUpdateManifest(bytesOf(badTreeManifest), &err),
              QStringLiteral("schema 2 非正 tree size 拒绝"));
        QJsonObject badKindPkg = validSchema2Package();
        badKindPkg.insert(QStringLiteral("kind"), QStringLiteral("dmg"));
        QJsonObject badKindManifest = validSchema2Manifest();
        badKindManifest.insert(QStringLiteral("packages"), QJsonArray{badKindPkg});
        check(!parseUpdateManifest(bytesOf(badKindManifest), &err),
              QStringLiteral("schema 2 macos/dmg kind 拒绝"));
        QJsonObject badKindPkg2 = validSchema2Package();
        badKindPkg2.insert(QStringLiteral("platform"), QStringLiteral("linux"));
        badKindPkg2.insert(QStringLiteral("kind"), QStringLiteral("zip"));
        QJsonObject badKindManifest2 = validSchema2Manifest();
        badKindManifest2.insert(QStringLiteral("packages"), QJsonArray{badKindPkg2});
        check(!parseUpdateManifest(bytesOf(badKindManifest2), &err),
              QStringLiteral("schema 2 linux/zip kind 拒绝"));
        QJsonObject schema3 = validSchema2Manifest();
        schema3.insert(QStringLiteral("schemaVersion"), 3);
        check(!parseUpdateManifest(bytesOf(schema3), &err), QStringLiteral("schemaVersion 3 拒绝"));
        QJsonObject schema1Zip = validManifest();
        QJsonObject zipPkg = validPackage();
        zipPkg.insert(QStringLiteral("kind"), QStringLiteral("zip"));
        schema1Zip.insert(QStringLiteral("packages"), QJsonArray{zipPkg});
        check(!parseUpdateManifest(bytesOf(schema1Zip), &err),
              QStringLiteral("schema 1 拒绝 zip kind"));
    }
    // ---- tree manifest parser ----
    {
        std::string treeErr;
        const auto parsedTree =
            steer::update::tree::parseTreeManifest(std::string(kSchema2TreeText), 10, &treeErr);
        check(parsedTree && parsedTree->entries.size() == 4 &&
                  parsedTree->entries[0].type == steer::update::tree::EntryType::Directory &&
                  parsedTree->entries[1].type == steer::update::tree::EntryType::File &&
                  parsedTree->entries[1].sha256 ==
                      "bdb76a222a49ddc0189065b7c0ecce50681728aa7f72a5a19ecaf485239b5fe1" &&
                  parsedTree->entries[2].path == "Contents/MacOS" &&
                  parsedTree->entries[3].compression == steer::update::tree::Compression::None,
              QStringLiteral("tree manifest 解析成功"));
        check(!steer::update::tree::parseTreeManifest(std::string(kSchema2TreeText), 5, &treeErr),
              QStringLiteral("tree manifest pack 区间越界拒绝"));
        check(!steer::update::tree::parseTreeManifest("wrong-header\n", 10, &treeErr),
              QStringLiteral("tree manifest 头不匹配拒绝"));
        check(!steer::update::tree::parseTreeManifest("steer-tree-v1\ndir\t755\t62\ndir\t755\t61\n",
                                                      10, &treeErr),
              QStringLiteral("tree manifest 未排序拒绝"));
        check(!steer::update::tree::parseTreeManifest(
                  "steer-tree-v1\nfile\t644\t1\t" + std::string(64, '0') +
                      "\t0\t1\tnone\t436f6e74656e74732f4d61634f532f5374656572\n",
                  10, &treeErr),
              QStringLiteral("tree manifest 缺父目录拒绝"));
        check(!steer::update::tree::parseTreeManifest("steer-tree-v1\ndir\t755\t2e2e2f6576696c\n",
                                                      10, &treeErr),
              QStringLiteral("tree manifest 路径穿越拒绝"));
        check(!steer::update::tree::parseTreeManifest(
                  "steer-tree-v1\ndir\t755\t436f6e74656e7473\n\n", 10, &treeErr),
              QStringLiteral("tree manifest 空行拒绝"));
        const std::string xattrTree =
            "steer-tree-v1\n"
            "dir\t755\t61\n"
            "file\t644\t1\t" +
            std::string(64, '0') +
            "\t0\t1\tnone\t612f62\t636f6d2e6170706c652e63732e54657374=00ff\n";
        const auto parsedXattr = steer::update::tree::parseTreeManifest(xattrTree, 10, &treeErr);
        check(parsedXattr && parsedXattr->entries.size() == 2 &&
                  parsedXattr->entries[1].xattrs.size() == 1 &&
                  parsedXattr->entries[1].xattrs[0].name == "com.apple.cs.Test" &&
                  parsedXattr->entries[1].xattrs[0].value.size() == 2 &&
                  static_cast<unsigned char>(parsedXattr->entries[1].xattrs[0].value[0]) == 0x00 &&
                  static_cast<unsigned char>(parsedXattr->entries[1].xattrs[0].value[1]) == 0xff,
              QStringLiteral("tree manifest xattr 字段解析成功"));
        const std::string badXattrTree =
            "steer-tree-v1\n"
            "dir\t755\t61\n"
            "file\t644\t1\t" +
            std::string(64, '0') + "\t0\t1\tnone\t612f62\tzz\n";
        check(!steer::update::tree::parseTreeManifest(badXattrTree, 10, &treeErr),
              QStringLiteral("tree manifest 坏 xattr 编码拒绝"));
    }
    check(!currentPlatform().isEmpty() && !currentArch().isEmpty() &&
              !expectedPackageKind().isEmpty() && !expectedPackageKindForSchema(2).isEmpty(),
          QStringLiteral("当前平台/架构/kind 探测非空"));

    qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                           : QStringLiteral("%1 FAILURES").arg(s_failures));
    return s_failures == 0 ? 0 : 1;
}
