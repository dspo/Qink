// SteerUpdater 文件树辅助实现（见 TreeFs.h）。原 main.cpp 的匿名实现抽离，
// 供 updater_tree_test 直接覆盖 materialize/verify/hash/xattr 行为。

#include "TreeFs.h"

#include <openssl/evp.h>
#include <sys/xattr.h>

#include <algorithm>
#include <cerrno>
#include <cstring>
#include <fstream>
#include <memory>
#include <set>
#include <string_view>
#include <vector>

namespace fs = std::filesystem;
namespace utee = steer::update::tree;

namespace steer::updater {

bool sha256FileHex(const std::string &path, std::string *outHex, std::string *error) {
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        if (error) *error = "cannot read file for sha256: " + path;
        return false;
    }
    using MdCtxPtr = std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)>;
    MdCtxPtr ctx(EVP_MD_CTX_new(), &EVP_MD_CTX_free);
    if (!ctx || EVP_DigestInit_ex(ctx.get(), EVP_sha256(), nullptr) != 1) {
        if (error) *error = "cannot initialize sha256";
        return false;
    }
    constexpr std::size_t kHashBufferSize = std::size_t{64} * 1024;
    std::vector<char> buffer(kHashBufferSize);
    while (in) {
        in.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
        const std::streamsize got = in.gcount();
        if (got > 0 &&
            EVP_DigestUpdate(ctx.get(), buffer.data(), static_cast<std::size_t>(got)) != 1) {
            if (error) *error = "sha256 update failed";
            return false;
        }
    }
    if (!in.eof()) {
        if (error) *error = "sha256 read failed: " + path;
        return false;
    }
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int digestLen = 0;
    if (EVP_DigestFinal_ex(ctx.get(), digest, &digestLen) != 1) {
        if (error) *error = "sha256 final failed";
        return false;
    }
    static constexpr char kHexDigits[] = "0123456789abcdef";
    std::string hex;
    hex.reserve(static_cast<std::size_t>(digestLen) * 2);
    for (unsigned int i = 0; i < digestLen; ++i) {
        const auto byte = digest[i];
        hex.push_back(kHexDigits[(byte >> 4) & 0x0f]);
        hex.push_back(kHexDigits[byte & 0x0f]);
    }
    *outHex = hex;
    return true;
}

bool sha256Matches(const std::string &path, const std::string &expected, std::string *error) {
    std::string actual;
    if (!sha256FileHex(path, &actual, error)) return false;
    std::string normalized = expected;
    std::transform(normalized.begin(), normalized.end(), normalized.begin(), [](unsigned char c) {
        return static_cast<char>(c >= 'A' && c <= 'F' ? c - 'A' + 'a' : c);
    });
    if (actual != normalized) {
        if (error) *error = "package sha256 mismatch";
        return false;
    }
    return true;
}

bool clearCodeSignatureXattrs(const std::string &path) {
#if defined(__APPLE__)
    const ssize_t size = ::listxattr(path.c_str(), nullptr, 0, 0);
#else
    const ssize_t size = ::listxattr(path.c_str(), nullptr, 0);
#endif
    if (size < 0) {
#if defined(__APPLE__)
        return errno == ENOENT || errno == ENOTSUP;
#else
        return errno == ENOENT || errno == ENOTSUP || errno == EPERM || errno == EACCES;
#endif
    }
    if (size == 0) return true;
    std::string names(static_cast<std::size_t>(size), '\0');
#if defined(__APPLE__)
    const ssize_t got = ::listxattr(path.c_str(), names.data(), names.size(), 0);
#else
    const ssize_t got = ::listxattr(path.c_str(), names.data(), names.size());
#endif
    if (got < 0) return false;
    constexpr std::string_view kPrefix = "com.apple.cs.";
    std::size_t pos = 0;
    const std::size_t limit = static_cast<std::size_t>(got);
    while (pos < limit) {
        const char *name = names.data() + pos;
        const std::size_t len = std::strlen(name);
        if (len == 0) break;
        if (std::string_view(name, len).starts_with(kPrefix)) {
#if defined(__APPLE__)
            const int rc = ::removexattr(path.c_str(), name, 0);
            const bool absent = rc != 0 && (errno == ENOENT || errno == ENOATTR);
#else
            const int rc = ::removexattr(path.c_str(), name);
            const bool absent = rc != 0 && (errno == ENOENT || errno == ENODATA);
#endif
#if defined(__APPLE__)
            if (rc != 0 && !absent && errno != ENOTSUP) return false;
#else
            if (rc != 0 && !absent && errno != ENOTSUP && errno != EPERM && errno != EACCES) {
                return false;
            }
#endif
        }
        pos += len + 1;
    }
    return true;
}

bool setFileXattr(const std::string &path, const utee::Xattr &attr, std::string *error) {
#if defined(__APPLE__)
    const int rc =
        ::setxattr(path.c_str(), attr.name.c_str(), attr.value.data(), attr.value.size(), 0, 0);
#else
    const int rc =
        ::setxattr(path.c_str(), attr.name.c_str(), attr.value.data(), attr.value.size(), 0);
#endif
    if (rc != 0) {
        if (error) *error = "cannot set xattr " + attr.name + " on " + path;
        return false;
    }
    return true;
}

bool fileXattrMatches(const std::string &path, const utee::Xattr &attr) {
#if defined(__APPLE__)
    const ssize_t size = ::getxattr(path.c_str(), attr.name.c_str(), nullptr, 0, 0, 0);
#else
    const ssize_t size = ::getxattr(path.c_str(), attr.name.c_str(), nullptr, 0);
#endif
    if (size < 0 || static_cast<std::size_t>(size) != attr.value.size()) return false;
    if (attr.value.empty()) return true;
    std::string buffer(attr.value.size(), '\0');
#if defined(__APPLE__)
    const ssize_t got =
        ::getxattr(path.c_str(), attr.name.c_str(), buffer.data(), buffer.size(), 0, 0);
#else
    const ssize_t got = ::getxattr(path.c_str(), attr.name.c_str(), buffer.data(), buffer.size());
#endif
    return got >= 0 && static_cast<std::size_t>(got) == attr.value.size() && buffer == attr.value;
}

bool modeMatches(const fs::file_status &status, std::uint32_t expected) {
    return (static_cast<unsigned int>(status.permissions()) & 0777u) == expected;
}

bool collectTreeStatus(const fs::path &root, const fs::path &dir,
                       std::map<std::string, fs::file_status> *out, std::string *error) {
    std::error_code ec;
    fs::directory_iterator it(dir, ec);
    const fs::directory_iterator end;
    if (ec) {
        if (error) *error = "cannot read tree directory: " + dir.string();
        return false;
    }
    for (; it != end; it.increment(ec)) {
        if (ec) {
            if (error) *error = "tree directory iteration failed: " + dir.string();
            return false;
        }
        const fs::path path = it->path();
        const fs::file_status status = it->symlink_status(ec);
        if (ec) {
            if (error) *error = "cannot stat tree entry: " + path.string();
            return false;
        }
        const std::string relative = path.lexically_relative(root).generic_string();
        out->emplace(relative, status);
        if (fs::is_directory(status) && !fs::is_symlink(status)) {
            if (!collectTreeStatus(root, path, out, error)) return false;
        }
    }
    return true;
}

bool verifyTree(const fs::path &root, const utee::Manifest &manifest, std::string *error) {
    std::map<std::string, fs::file_status> actual;
    if (!collectTreeStatus(root, root, &actual, error)) return false;
    if (actual.size() != manifest.entries.size()) {
        if (error) *error = "staged tree entry count mismatch";
        return false;
    }
    for (const utee::Entry &entry : manifest.entries) {
        const auto found = actual.find(entry.path);
        if (found == actual.end()) {
            if (error) *error = "staged tree missing entry: " + entry.path;
            return false;
        }
        const fs::file_status &status = found->second;
        const fs::path full = root / fs::path(entry.path);
        if (entry.type == utee::EntryType::Directory) {
            if (!fs::is_directory(status) || fs::is_symlink(status) ||
                !modeMatches(status, entry.mode)) {
                if (error) *error = "staged directory mismatch: " + entry.path;
                return false;
            }
        } else if (entry.type == utee::EntryType::Symlink) {
            if (!fs::is_symlink(status)) {
                if (error) *error = "staged symlink mismatch: " + entry.path;
                return false;
            }
            std::error_code ec;
            const fs::path target = fs::read_symlink(full, ec);
            if (ec || target.generic_string() != entry.target) {
                if (error) *error = "staged symlink target mismatch: " + entry.path;
                return false;
            }
        } else {
            if (!fs::is_regular_file(status) || fs::is_symlink(status) ||
                !modeMatches(status, entry.mode)) {
                if (error) *error = "staged file type/mode mismatch: " + entry.path;
                return false;
            }
            std::error_code ec;
            const auto size = fs::file_size(full, ec);
            if (ec || static_cast<std::uint64_t>(size) != entry.size) {
                if (error) *error = "staged file size mismatch: " + entry.path;
                return false;
            }
            std::string digest;
            if (!sha256FileHex(full.string(), &digest, error) || digest != entry.sha256) {
                if (error) *error = "staged file sha256 mismatch: " + entry.path;
                return false;
            }
            for (const utee::Xattr &attr : entry.xattrs) {
                if (!fileXattrMatches(full.string(), attr)) {
                    if (error) *error = "staged file xattr mismatch: " + entry.path;
                    return false;
                }
            }
        }
    }
    return true;
}

bool materializeTree(const fs::path &root, const utee::Manifest &manifest,
                     const fs::path &overlayDir, bool hasOverlay, std::string *error) {
    std::error_code ec;
    if (!fs::is_directory(root, ec)) {
        if (error) *error = "staged tree root does not exist";
        return false;
    }
    std::map<std::string, fs::file_status> actual;
    if (!collectTreeStatus(root, root, &actual, error)) return false;
    for (const auto &kv : actual) {
        if (!fs::is_directory(kv.second)) continue;
        std::error_code dirEc;
        fs::permissions(root / fs::path(kv.first), fs::perms::owner_all, fs::perm_options::add,
                        dirEc);
        if (dirEc) {
            if (error) *error = "cannot make staged directory writable: " + kv.first;
            return false;
        }
    }
    std::set<std::string> manifestPaths;
    for (const utee::Entry &entry : manifest.entries) manifestPaths.insert(entry.path);
    std::vector<std::string> extras;
    for (const auto &kv : actual) {
        if (!manifestPaths.contains(kv.first)) extras.push_back(kv.first);
    }
    std::sort(extras.begin(), extras.end(),
              [](const std::string &a, const std::string &b) { return a.size() > b.size(); });
    for (const std::string &relative : extras) {
        fs::remove_all(root / fs::path(relative), ec);
        if (ec) {
            if (error) *error = "cannot remove unexpected staged entry: " + relative;
            return false;
        }
    }
    for (const utee::Entry &entry : manifest.entries) {
        const fs::path target = root / fs::path(entry.path);
        const fs::path parent = target.parent_path();
        if (!parent.empty()) {
            fs::create_directories(parent, ec);
            if (ec) {
                if (error) *error = "cannot create staged directory: " + parent.string();
                return false;
            }
        }
        const fs::file_status current = fs::symlink_status(target, ec);
        const bool exists = !ec && fs::exists(current);
        if (entry.type == utee::EntryType::Directory) {
            if (exists && (!fs::is_directory(current) || fs::is_symlink(current))) {
                fs::remove_all(target, ec);
            }
            fs::create_directories(target, ec);
            if (ec) {
                if (error) *error = "cannot create staged directory: " + entry.path;
                return false;
            }
            fs::permissions(target, static_cast<fs::perms>(entry.mode | 0700u),
                            fs::perm_options::replace, ec);
            if (ec) {
                if (error) *error = "cannot set staged directory mode: " + entry.path;
                return false;
            }
        } else if (entry.type == utee::EntryType::Symlink) {
            if (exists) fs::remove_all(target, ec);
            fs::create_symlink(fs::path(entry.target), target, ec);
            if (ec) {
                if (error) *error = "cannot create staged symlink: " + entry.path;
                return false;
            }
        } else {
            bool haveFile = false;
            if (hasOverlay) {
                const fs::path overlayPath = overlayDir / fs::path(entry.path);
                std::error_code overlayEc;
                const fs::file_status overlayStatus = fs::symlink_status(overlayPath, overlayEc);
                if (!overlayEc && fs::is_regular_file(overlayStatus) &&
                    !fs::is_symlink(overlayStatus)) {
                    if (exists) fs::remove_all(target, ec);
                    fs::copy_file(overlayPath, target, fs::copy_options::overwrite_existing, ec);
                    if (ec) {
                        if (error) *error = "cannot copy overlay file: " + entry.path;
                        return false;
                    }
                    haveFile = true;
                }
            }
            if (!haveFile) {
                const fs::file_status status = fs::symlink_status(target, ec);
                if (ec || !fs::is_regular_file(status) || fs::is_symlink(status)) {
                    if (error) *error = "staged tree missing regular file: " + entry.path;
                    return false;
                }
            }
            // xattr 清理/写入前先临时补 owner-write：manifest 中只读文件（如 0444）
            // 在 macOS 上 setxattr/removexattr 需要写权限；最终权限在 xattr 落定后再设。
            fs::permissions(target, fs::perms::owner_write, fs::perm_options::add, ec);
            if (ec) {
                if (error) *error = "cannot make staged file writable: " + entry.path;
                return false;
            }
            if (!clearCodeSignatureXattrs(target.string())) {
                if (error) *error = "cannot clear stale code-signature xattrs: " + entry.path;
                return false;
            }
            for (const utee::Xattr &attr : entry.xattrs) {
                if (!setFileXattr(target.string(), attr, error)) return false;
            }
            fs::permissions(target, static_cast<fs::perms>(entry.mode), fs::perm_options::replace,
                            ec);
            if (ec) {
                if (error) *error = "cannot set staged file mode: " + entry.path;
                return false;
            }
        }
    }
    // 目录最终权限最后统一落：父目录先以 owner rwx 建子项，避免只读目录（如 0555）
    // 阻塞后续文件/链接创建。
    for (const utee::Entry &entry : manifest.entries) {
        if (entry.type != utee::EntryType::Directory) continue;
        const fs::path target = root / fs::path(entry.path);
        fs::permissions(target, static_cast<fs::perms>(entry.mode), fs::perm_options::replace, ec);
        if (ec) {
            if (error) *error = "cannot set final staged directory mode: " + entry.path;
            return false;
        }
    }
    return true;
}

}  // namespace steer::updater
