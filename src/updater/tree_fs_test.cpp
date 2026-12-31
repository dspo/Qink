// SteerUpdater tree 物化/校验/哈希/xattr 纯 POSIX 回归（不链接 Qt）。

#include <sys/stat.h>
#include <sys/types.h>
#include <sys/xattr.h>
#include <unistd.h>

#include <cerrno>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

#include "TreeFs.h"

namespace fs = std::filesystem;
namespace utee = steer::update::tree;

namespace {

int g_failures = 0;

void check(bool ok, const std::string &name) {
    if (!ok) {
        std::cerr << "FAIL " << name << "\n";
        ++g_failures;
    } else {
        std::cout << "PASS " << name << "\n";
    }
}

class TempDir {
public:
    TempDir() {
        static int counter = 0;
        path_ = fs::temp_directory_path() / ("steer-tree-fs-test-" + std::to_string(::getpid()) +
                                             "-" + std::to_string(++counter));
        std::error_code ec;
        fs::remove_all(path_, ec);
        fs::create_directories(path_);
    }
    ~TempDir() {
        std::error_code ec;
        for (auto it = fs::recursive_directory_iterator(
                 path_, fs::directory_options::skip_permission_denied, ec);
             !ec && it != fs::recursive_directory_iterator(); it.increment(ec)) {
            std::error_code statusEc;
            const fs::file_status status = it->symlink_status(statusEc);
            if (!statusEc && fs::is_directory(status) && !fs::is_symlink(status)) {
                std::error_code permEc;
                fs::permissions(it->path(), fs::perms::owner_all, fs::perm_options::add, permEc);
            }
        }
        fs::remove_all(path_, ec);
    }
    const fs::path &path() const { return path_; }

private:
    fs::path path_;
};

bool writeFile(const fs::path &p, const std::string &content, std::uint32_t mode) {
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    std::ofstream out(p, std::ios::binary | std::ios::trunc);
    if (!out) return false;
    out.write(content.data(), static_cast<std::streamsize>(content.size()));
    out.close();
    fs::permissions(p, static_cast<fs::perms>(mode), fs::perm_options::replace, ec);
    return !ec;
}

std::string readFile(const fs::path &p) {
    std::ifstream in(p, std::ios::binary);
    if (!in) return {};
    std::string content((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    return content;
}

std::string shaOf(TempDir &td, const std::string &name, const std::string &content) {
    const fs::path p = td.path() / ("hash-" + name);
    if (!writeFile(p, content, 0644)) return {};
    std::string hex;
    std::string err;
    if (!steer::updater::sha256FileHex(p.string(), &hex, &err)) return {};
    return hex;
}

std::uint32_t modeOf(const fs::path &p) {
    std::error_code ec;
    const fs::file_status status = fs::symlink_status(p, ec);
    if (ec) return 0;
    return static_cast<std::uint32_t>(status.permissions()) & 0777u;
}

utee::Entry makeDir(std::string path, std::uint32_t mode) {
    utee::Entry entry;
    entry.type = utee::EntryType::Directory;
    entry.mode = mode;
    entry.path = std::move(path);
    return entry;
}

utee::Entry makeFile(std::string path, const std::string &content, std::uint32_t mode,
                     const std::string &sha) {
    utee::Entry entry;
    entry.type = utee::EntryType::File;
    entry.mode = mode;
    entry.size = content.size();
    entry.sha256 = sha;
    entry.path = std::move(path);
    return entry;
}

utee::Entry makeSymlink(std::string path, std::string target) {
    utee::Entry entry;
    entry.type = utee::EntryType::Symlink;
    entry.mode = 0777;
    entry.target = std::move(target);
    entry.path = std::move(path);
    return entry;
}

}  // namespace

int main() {
    constexpr const char *kHelloSha =
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    constexpr const char *kAbcSha =
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    TempDir td;

    // ---- SHA-256 ----
    const fs::path helloFile = td.path() / "sha-hello";
    check(writeFile(helloFile, "hello", 0644), "fixture write sha256 file");
    std::string hex;
    std::string err;
    check(steer::updater::sha256FileHex(helloFile.string(), &hex, &err) && hex == kHelloSha,
          "sha256FileHex matches known hello digest");
    std::string upper(kHelloSha);
    for (char &c : upper) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    check(steer::updater::sha256Matches(helloFile.string(), upper, &err),
          "sha256Matches accepts uppercase digest");
    check(!steer::updater::sha256Matches(helloFile.string(), std::string(64, '0'), &err),
          "sha256Matches rejects mismatch");

    const std::string noteSha = shaOf(td, "note", "note");
    check(noteSha.size() == 64, "fixture note sha256 computed");

    utee::Manifest manifest;
    manifest.entries.push_back(makeDir("Contents", 0755));
    manifest.entries.push_back(makeDir("Contents/readonly", 0555));
    manifest.entries.push_back(makeDir("Contents/readonly/nested", 0755));
    manifest.entries.push_back(makeFile("Contents/bin", "abc", 0755, kAbcSha));
    manifest.entries.push_back(makeSymlink("Contents/link", "readonly/data.txt"));
    utee::Entry dataEntry = makeFile("Contents/readonly/data.txt", "hello", 0444, kHelloSha);
#if defined(__APPLE__)
    dataEntry.xattrs.push_back(utee::Xattr{"com.apple.cs.CodeSignature", "new-sig"});
#endif
    manifest.entries.push_back(dataEntry);
    manifest.entries.push_back(
        makeFile("Contents/readonly/nested/note.txt", "note", 0644, noteSha));

    // ---- materializeTree（overlay + 只读目录 + 额外条目清理）----
    const fs::path root = td.path() / "staged";
    check(writeFile(root / "Contents/bin", "abc", 0755), "fixture staged bin");
    check(writeFile(root / "Contents/readonly/data.txt", "old!", 0600), "fixture staged old data");
    std::error_code ec;
    fs::permissions(root / "Contents/readonly", static_cast<fs::perms>(0555),
                    fs::perm_options::replace, ec);
    check(!ec, "fixture staged readonly dir mode");
    fs::create_symlink("old-target", root / "Contents/link", ec);
    check(!ec, "fixture staged old symlink");
    check(writeFile(root / "Contents/stale.txt", "stale", 0644), "fixture staged extra file");
#if defined(__APPLE__)
    const std::string dataPath = (root / "Contents/readonly/data.txt").string();
    check(::setxattr(dataPath.c_str(), "com.apple.cs.CodeSignature", "stale", 5, 0, 0) == 0,
          "fixture staged stale code-signature xattr");
    const std::string binPath = (root / "Contents/bin").string();
    const bool keepSet = ::setxattr(binPath.c_str(), "com.example.keep", "keep", 4, 0, 0) == 0;
#endif

    const fs::path overlay = td.path() / "overlay";
    check(writeFile(overlay / "Contents/readonly/data.txt", "hello", 0644),
          "fixture overlay changed file");
    check(writeFile(overlay / "Contents/readonly/nested/note.txt", "note", 0644),
          "fixture overlay new nested file");

    err.clear();
    const bool materialized = steer::updater::materializeTree(root, manifest, overlay, true, &err);
    if (!materialized) std::cerr << "materializeTree error: " << err << "\n";
    check(materialized, "materializeTree with overlay succeeds");

    err.clear();
    const bool verified = steer::updater::verifyTree(root, manifest, &err);
    if (!verified) std::cerr << "verifyTree error: " << err << "\n";
    check(verified, "verifyTree passes after materialize");
    check(readFile(root / "Contents/readonly/data.txt") == "hello",
          "overlay replaced changed file content");
    check(readFile(root / "Contents/readonly/nested/note.txt") == "note",
          "overlay materialized new nested file");
    check(!fs::exists(root / "Contents/stale.txt"), "materialize removes unexpected entries");
    check(modeOf(root / "Contents/readonly") == 0555u, "readonly directory keeps final 0555 mode");
    check(modeOf(root / "Contents/readonly/data.txt") == 0444u,
          "materialized file applies manifest mode");
    check(modeOf(root / "Contents/readonly/nested/note.txt") == 0644u,
          "new nested file applies manifest mode");
    const fs::file_status linkStatus = fs::symlink_status(root / "Contents/link", ec);
    check(!ec && fs::is_symlink(linkStatus), "materialize keeps symlink type");
    check(
        !ec && fs::read_symlink(root / "Contents/link", ec).generic_string() == "readonly/data.txt",
        "materialize rewrites symlink target");
#if defined(__APPLE__)
    {
        const std::string stagedDataPath = (root / "Contents/readonly/data.txt").string();
        char value[64];
        ssize_t got = ::getxattr(stagedDataPath.c_str(), "com.apple.cs.CodeSignature", value,
                                 sizeof(value), 0, 0);
        check(got == 7 && std::string(value, static_cast<std::size_t>(got)) == "new-sig",
              "materialize replaces code-signature xattr from manifest");
        const std::string stagedBinPath = (root / "Contents/bin").string();
        if (keepSet) {
            got = ::getxattr(stagedBinPath.c_str(), "com.example.keep", value, sizeof(value), 0, 0);
            check(got == 4 && std::string(value, static_cast<std::size_t>(got)) == "keep",
                  "materialize preserves non-code-signature xattrs on unchanged file");
        }
    }
#endif

    // ---- verifyTree 失败路径 ----
    check(writeFile(root / "Contents/unexpected.txt", "x", 0644), "fixture extra unexpected file");
    err.clear();
    check(!steer::updater::verifyTree(root, manifest, &err) && !err.empty(),
          "verifyTree rejects unexpected entry");
    fs::remove(root / "Contents/unexpected.txt", ec);
    check(writeFile(root / "Contents/readonly/nested/note.txt", "tamper", 0644),
          "fixture tamper note content");
    err.clear();
    check(!steer::updater::verifyTree(root, manifest, &err) && !err.empty(),
          "verifyTree rejects content/sha256 mismatch");
    check(writeFile(root / "Contents/readonly/nested/note.txt", "note", 0644),
          "fixture restore note content");
    check(steer::updater::verifyTree(root, manifest, &err),
          "verifyTree passes after restoring content");

    // ---- materializeTree 无 overlay 分支 ----
    const fs::path root2 = td.path() / "staged-no-overlay";
    check(writeFile(root2 / "Contents/bin", "abc", 0755), "fixture no-overlay bin");
    check(writeFile(root2 / "Contents/readonly/data.txt", "hello", 0444),
          "fixture no-overlay data");
    check(writeFile(root2 / "Contents/readonly/nested/note.txt", "note", 0644),
          "fixture no-overlay note");
    fs::permissions(root2 / "Contents/readonly", static_cast<fs::perms>(0555),
                    fs::perm_options::replace, ec);
    fs::create_symlink("old-target", root2 / "Contents/link", ec);
    err.clear();
    const bool materializedNoOverlay =
        steer::updater::materializeTree(root2, manifest, fs::path(), false, &err);
    if (!materializedNoOverlay) std::cerr << "materializeTree no-overlay error: " << err << "\n";
    check(materializedNoOverlay, "materializeTree without overlay succeeds");
    check(steer::updater::verifyTree(root2, manifest, &err),
          "verifyTree passes for no-overlay materialize");

#if defined(__APPLE__)
    // ---- 按前缀清除 com.apple.cs.*，保留其他 xattr ----
    const fs::path xfile = td.path() / "xattr-clear.txt";
    check(writeFile(xfile, "x", 0644), "fixture xattr clear file");
    const std::string xpath = xfile.string();
    char value[64];
    check(::setxattr(xpath.c_str(), "com.apple.cs.CodeDirectory", "a", 1, 0, 0) == 0 &&
              ::setxattr(xpath.c_str(), "com.apple.cs.CodeRequirements", "b", 1, 0, 0) == 0,
          "fixture set multiple code-signature xattrs");
    const bool xKeepSet = ::setxattr(xpath.c_str(), "com.example.keep", "c", 1, 0, 0) == 0;
    check(steer::updater::clearCodeSignatureXattrs(xpath), "clearCodeSignatureXattrs succeeds");
    check(::getxattr(xpath.c_str(), "com.apple.cs.CodeDirectory", value, sizeof(value), 0, 0) < 0 &&
              errno == ENOATTR,
          "clearCodeSignatureXattrs clears CodeDirectory by prefix");
    check(::getxattr(xpath.c_str(), "com.apple.cs.CodeRequirements", value, sizeof(value), 0, 0) <
                  0 &&
              errno == ENOATTR,
          "clearCodeSignatureXattrs clears CodeRequirements by prefix");
    if (xKeepSet) {
        check(::getxattr(xpath.c_str(), "com.example.keep", value, sizeof(value), 0, 0) == 1 &&
                  value[0] == 'c',
              "clearCodeSignatureXattrs preserves non-cs xattrs");
    }
#endif

    if (g_failures != 0) {
        std::cerr << g_failures << " failure(s)\n";
        return 1;
    }
    std::cout << "ALL PASS\n";
    return 0;
}
