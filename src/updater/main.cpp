// SteerUpdater：独立于被替换应用的 out-of-process apply helper。
//
// 仅依赖 POSIX + 系统工具（macOS hdiutil/ditto/codesign/plutil/open/shasum；
// Linux tar/sha256sum），不链接 Qt，确保主应用退出并替换/切换安装目录时仍能
// 独立完成：等待旧进程退出 → 复核安装包 sha256/size → 挂载或解包到 staging →
// 校验版本/结构 → 原子替换（失败回滚）→ 重启 → 写 apply-result.txt。
//
// 用法：SteerUpdater --job <stateRoot>/updates/apply-job.txt
// 任务文件为 key=value 行，字符串字段为 UTF-8 字节的十六进制（避免路径含空格/换行
// 破坏解析）。本程序不访问网络，不接收用户输入，不执行安装包内的脚本。

#include <fcntl.h>
#include <openssl/evp.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#include "TreeFs.h"
#include "update/TreeManifest.h"

namespace fs = std::filesystem;
namespace utee = steer::update::tree;

using steer::updater::materializeTree;
using steer::updater::sha256FileHex;
using steer::updater::sha256Matches;
using steer::updater::verifyTree;

#ifndef STEER_UPDATE_PUBLIC_KEY_B64
#define STEER_UPDATE_PUBLIC_KEY_B64 ""
#endif

namespace {

struct Job {
    int schema = 0;
    std::string tag;
    std::string version;
    std::string platform;
    std::string arch;
    std::string kind;
    std::string file;
    std::string package;
    std::string sha256;
    std::string signature;
    std::int64_t size = 0;
    std::string installRoot;
    bool relaunch = false;
    std::int64_t oldPid = 0;
    // schema 2：签名 tree 元数据与 apply 模式（full = 整包解包；delta = 已安装树 + overlay）
    std::string treeFile;
    std::string treeSha256;
    std::string treeSignature;
    std::string applyMode;
    std::int64_t treeSize = 0;
};

std::string toHex(const std::string &value) {
    static constexpr char kDigits[] = "0123456789abcdef";
    std::string out;
    out.reserve(value.size() * 2);
    for (const char raw : value) {
        const auto c = static_cast<unsigned char>(raw);
        out.push_back(kDigits[(c >> 4) & 0x0f]);
        out.push_back(kDigits[c & 0x0f]);
    }
    return out;
}

void logLine(const std::string &stateDir, const std::string &text) {
    std::ofstream log(stateDir + "/apply.log", std::ios::app);
    if (log) log << text << '\n';
}

bool writeResult(const std::string &stateDir, bool ok, const std::string &message,
                 const std::string &version) {
    const std::string path = stateDir + "/apply-result.txt";
    const std::string tmp = path + ".tmp";
    {
        std::ofstream out(tmp, std::ios::trunc);
        if (!out) return false;
        out << "status=" << (ok ? "ok" : "failed") << '\n'
            << "message=" << toHex(message) << '\n'
            << "version=" << toHex(version) << '\n';
        if (!out.good()) return false;
    }
    std::error_code ec;
    fs::rename(tmp, path, ec);
    if (ec) {
        fs::remove(path, ec);
        return false;
    }
    return true;
}

std::string trim(const std::string &s) {
    const auto begin = s.find_first_not_of(" \t\r\n");
    if (begin == std::string::npos) return {};
    const auto end = s.find_last_not_of(" \t\r\n");
    return s.substr(begin, end - begin + 1);
}

int hexValue(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

std::string fromHex(const std::string &hex, bool *ok) {
    *ok = hex.size() % 2 == 0;
    if (!*ok) return {};
    std::string out;
    out.reserve(hex.size() / 2);
    for (std::size_t i = 0; i + 1 < hex.size(); i += 2) {
        const int hi = hexValue(hex[i]);
        const int lo = hexValue(hex[i + 1]);
        if (hi < 0 || lo < 0) {
            *ok = false;
            return {};
        }
        out.push_back(static_cast<char>((hi << 4) | lo));
    }
    return out;
}

bool parseInteger(const std::string &text, std::int64_t *out) {
    if (text.empty()) return false;
    char *end = nullptr;
    errno = 0;
    const long long value = std::strtoll(text.c_str(), &end, 10);
    if (errno != 0 || end == text.c_str() || *end != '\0') return false;
    *out = static_cast<std::int64_t>(value);
    return true;
}

bool base64Decode(const std::string &input, std::string *output) {
    if (input.empty() || input.size() % 4 != 0) return false;
    static constexpr char kAlphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string decoded;
    decoded.reserve((input.size() / 4) * 3);
    for (std::size_t i = 0; i < input.size(); i += 4) {
        int values[4] = {0, 0, 0, 0};
        int pad = 0;
        for (int j = 0; j < 4; j++) {
            const char c = input[i + static_cast<std::size_t>(j)];
            if (c == '=') {
                if (j < 2 || i + 4 != input.size()) return false;
                values[j] = 0;
                pad++;
                continue;
            }
            if (pad > 0) return false;
            const char *found = std::strchr(kAlphabet, c);
            if (found == nullptr) return false;
            values[j] = static_cast<int>(found - kAlphabet);
        }
        const std::uint32_t triple = (static_cast<std::uint32_t>(values[0]) << 18) |
                                     (static_cast<std::uint32_t>(values[1]) << 12) |
                                     (static_cast<std::uint32_t>(values[2]) << 6) |
                                     static_cast<std::uint32_t>(values[3]);
        decoded.push_back(static_cast<char>((triple >> 16) & 0xff));
        if (pad < 2) decoded.push_back(static_cast<char>((triple >> 8) & 0xff));
        if (pad < 1) decoded.push_back(static_cast<char>(triple & 0xff));
    }
    *output = decoded;
    return true;
}

bool verifyEd25519Payload(const std::string &payload, const std::string &signatureBase64,
                          std::string *error) {
    std::string publicKey;
    std::string signature;
    if (!base64Decode(STEER_UPDATE_PUBLIC_KEY_B64, &publicKey) || publicKey.size() != 32 ||
        !base64Decode(signatureBase64, &signature) || signature.size() != 64) {
        if (error) *error = "invalid embedded public key or job signature encoding";
        return false;
    }
    using PkeyPtr = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
    using MdCtxPtr = std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)>;
    const void *publicPtr = publicKey.data();
    PkeyPtr pkey(EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr,
                                             static_cast<const unsigned char *>(publicPtr),
                                             publicKey.size()),
                 &EVP_PKEY_free);
    if (!pkey) {
        if (error) *error = "cannot load embedded update public key";
        return false;
    }
    MdCtxPtr ctx(EVP_MD_CTX_new(), &EVP_MD_CTX_free);
    if (!ctx || EVP_DigestVerifyInit(ctx.get(), nullptr, nullptr, nullptr, pkey.get()) != 1) {
        if (error) *error = "cannot initialize Ed25519 verifier";
        return false;
    }
    const void *sigPtr = signature.data();
    const void *payloadPtr = payload.data();
    const int verified =
        EVP_DigestVerify(ctx.get(), static_cast<const unsigned char *>(sigPtr), signature.size(),
                         static_cast<const unsigned char *>(payloadPtr), payload.size());
    if (verified != 1) {
        if (error) *error = "apply job Ed25519 signature verification failed";
        return false;
    }
    return true;
}

bool verifyJobSignature(const Job &job, std::string *error) {
    const std::string payload = "steer-update-v1\n" + job.tag + "\n" + job.platform + "\n" +
                                job.arch + "\n" + job.kind + "\n" + job.file + "\n" +
                                std::to_string(job.size) + "\n" + job.sha256;
    return verifyEd25519Payload(payload, job.signature, error);
}

bool verifyTreeSignature(const Job &job, std::string *error) {
    if (job.schema != 2) return true;
    const std::string payload = "steer-update-tree-v1\n" + job.tag + "\n" + job.platform + "\n" +
                                job.arch + "\n" + job.kind + "\n" + job.file + "\n" +
                                std::to_string(job.size) + "\n" + job.sha256 + "\n" + job.treeFile +
                                "\n" + std::to_string(job.treeSize) + "\n" + job.treeSha256;
    return verifyEd25519Payload(payload, job.treeSignature, error);
}

bool isAllowedInstallRoot(const std::string &installRoot) {
    std::error_code ec;
    fs::path path = fs::weakly_canonical(fs::path(installRoot), ec);
    if (ec) return false;
#if defined(__APPLE__)
    if (path.filename().empty()) path = path.parent_path();
    return path.parent_path() == fs::path("/Applications") && path.extension() == ".app";
#else
    const char *home = std::getenv("HOME");
    if (home == nullptr || *home == '\0') return false;
    const fs::path expected = fs::weakly_canonical(fs::path(home) / ".local" / "opt" / "Steer", ec);
    return !ec && path == expected;
#endif
}

#if !defined(__APPLE__)
std::optional<std::string> findExecutable(const std::vector<std::string> &candidates) {
    for (const std::string &candidate : candidates) {
        if (access(candidate.c_str(), X_OK) == 0) return candidate;
    }
    return std::nullopt;
}
#endif

bool loadJob(const std::string &path, Job *job, std::string *error) {
    std::ifstream in(path);
    if (!in) {
        *error = "cannot read apply job";
        return false;
    }
    std::map<std::string, std::string> values;
    std::string line;
    while (std::getline(in, line)) {
        if (line.empty()) continue;
        const auto eq = line.find('=');
        if (eq == std::string::npos) continue;
        values[line.substr(0, eq)] = line.substr(eq + 1);
    }
    auto stringField = [&](const char *key, std::string *out) -> bool {
        const auto it = values.find(key);
        if (it == values.end()) return false;
        bool ok = false;
        const std::string decoded = fromHex(it->second, &ok);
        if (!ok || decoded.empty() || decoded.contains('\0')) return false;
        *out = decoded;
        return true;
    };
    auto intField = [&](const char *key, std::int64_t *out) -> bool {
        const auto it = values.find(key);
        return it != values.end() && parseInteger(it->second, out);
    };
    std::int64_t schema = 0;
    if (!intField("schema", &schema) || (schema != 1 && schema != 2)) {
        *error = "unsupported apply job schema";
        return false;
    }
    job->schema = static_cast<int>(schema);
    if (!stringField("tag", &job->tag) || !stringField("version", &job->version) ||
        !stringField("platform", &job->platform) || !stringField("arch", &job->arch) ||
        !stringField("kind", &job->kind) || !stringField("file", &job->file) ||
        !stringField("package", &job->package) || !stringField("sha256", &job->sha256) ||
        !stringField("signature", &job->signature) ||
        !stringField("install_root", &job->installRoot) || !intField("size", &job->size) ||
        !intField("old_pid", &job->oldPid)) {
        *error = "apply job missing required field";
        return false;
    }
    std::int64_t relaunch = 0;
    job->relaunch = intField("relaunch", &relaunch) && relaunch != 0;
    if (job->size <= 0 || job->oldPid <= 0 || job->tag.empty() || job->package.empty() ||
        job->file.empty() || job->signature.empty() || job->arch.empty() || job->platform.empty() ||
        job->kind.empty() || job->sha256.size() != 64) {
        *error = "apply job has invalid field value";
        return false;
    }
    if (job->schema == 2) {
        if (!stringField("tree_file", &job->treeFile) ||
            !stringField("tree_sha256", &job->treeSha256) ||
            !stringField("tree_signature", &job->treeSignature) ||
            !stringField("apply_mode", &job->applyMode) || !intField("tree_size", &job->treeSize)) {
            *error = "apply job missing schema 2 tree fields";
            return false;
        }
        if (job->treeSize <= 0 || job->treeSha256.size() != 64 ||
            (job->applyMode != "full" && job->applyMode != "delta") ||
            job->treeFile.contains('/') || job->treeFile.contains('\\')) {
            *error = "apply job has invalid schema 2 tree field value";
            return false;
        }
    }
    return true;
}

bool runCapture(const std::vector<std::string> &args, std::string *out, int *exitCode,
                std::string *error) {
    if (args.empty()) return false;
    int fds[2] = {-1, -1};
    if (pipe(fds) != 0) {
        if (error) *error = "pipe failed";
        return false;
    }
    std::vector<std::string> owned = args;
    std::vector<char *> argv;
    argv.reserve(owned.size() + 1);
    for (std::string &arg : owned) argv.push_back(arg.data());
    argv.push_back(nullptr);

    const pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        if (error) *error = "fork failed";
        return false;
    }
    if (pid == 0) {
        close(fds[0]);
        dup2(fds[1], STDOUT_FILENO);
        dup2(fds[1], STDERR_FILENO);
        close(fds[1]);
        execv(argv[0], argv.data());
        _exit(127);
    }
    close(fds[1]);
    std::string captured;
    char buffer[4096];
    for (;;) {
        const ssize_t n = read(fds[0], buffer, sizeof(buffer));
        if (n > 0) {
            captured.append(buffer, static_cast<std::size_t>(n));
            continue;
        }
        if (n == 0 || errno != EINTR) break;
    }
    close(fds[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
    }
    if (out) *out = captured;
    if (exitCode) {
        if (WIFEXITED(status))
            *exitCode = WEXITSTATUS(status);
        else if (WIFSIGNALED(status))
            *exitCode = 128 + WTERMSIG(status);
        else
            *exitCode = 1;
    }
    return true;
}

bool runQuiet(const std::vector<std::string> &args, std::string *output, std::string *error) {
    int code = 1;
    std::string captured;
    if (!runCapture(args, &captured, &code, error)) return false;
    if (output) *output = captured;
    if (code != 0) {
        if (error) *error = "command failed: " + args[0] + " (" + captured + ")";
        return false;
    }
    return true;
}

bool readTextFile(const std::string &path, std::string *out, std::string *error) {
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        if (error) *error = "cannot read file: " + path;
        return false;
    }
    std::ostringstream buffer;
    buffer << in.rdbuf();
    if (!in.good() && !in.eof()) {
        if (error) *error = "read failed: " + path;
        return false;
    }
    *out = buffer.str();
    return true;
}

bool waitForPidExit(std::int64_t oldPid, int timeoutSeconds) {
    if (oldPid <= 0) return true;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(timeoutSeconds);
    while (std::chrono::steady_clock::now() < deadline) {
        if (kill(static_cast<pid_t>(oldPid), 0) != 0 && errno == ESRCH) return true;
#if defined(__linux__)
        std::ifstream stat("/proc/" + std::to_string(oldPid) + "/stat");
        std::string content;
        if (stat && std::getline(stat, content)) {
            const auto closeParen = content.rfind(')');
            if (closeParen != std::string::npos && closeParen + 2 < content.size() &&
                content[closeParen + 2] == 'Z') {
                return true;
            }
        }
#endif
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
    return false;
}

#if defined(__APPLE__)
bool copyTree(const std::string &source, const std::string &dest, std::string *error) {
    std::error_code ec;
    fs::remove_all(dest, ec);
    return runQuiet({"/usr/bin/ditto", source, dest}, nullptr, error);
}
#endif

void removeTreeQuiet(const std::string &path) {
    std::error_code ec;
    fs::remove_all(path, ec);
}

void openRelaunch(const std::string &appPath) {
#if defined(__APPLE__)
    int code = 1;
    std::string err;
    runCapture({"/usr/bin/open", appPath}, nullptr, &code, &err);
#else
    std::string executable = appPath;
    pid_t pid = fork();
    if (pid == 0) {
        setsid();
        const int devNull = open("/dev/null", O_RDWR);
        if (devNull >= 0) {
            dup2(devNull, STDIN_FILENO);
            dup2(devNull, STDOUT_FILENO);
            dup2(devNull, STDERR_FILENO);
            if (devNull > STDERR_FILENO) close(devNull);
        }
        chdir("/");
        char *const argv[] = {executable.data(), nullptr};
        execv(executable.c_str(), argv);
        _exit(127);
    }
#endif
}

int relaunchPath(const Job &job, const std::string &newExecutable, bool success) {
    if (!job.relaunch) return 0;
#if defined(__APPLE__)
    (void)newExecutable;
    (void)success;
    openRelaunch(job.installRoot);
#else
    if (success)
        openRelaunch(newExecutable);
    else
        openRelaunch(fs::path(job.installRoot) / "current" / "bin" / "Steer");
#endif
    return 0;
}

void relaunchOld(const Job &job) {
    if (!job.relaunch) return;
#if defined(__APPLE__)
    openRelaunch(job.installRoot);
#else
    openRelaunch((fs::path(job.installRoot) / "current" / "bin" / "Steer").string());
#endif
}

#if defined(__APPLE__)
int applyMac(const Job &job, const std::string &stateDir) {
    std::string error;
    std::error_code ec;
    if (job.platform != "macos" || job.kind != "dmg") {
        writeResult(stateDir, false, "apply job platform/kind mismatch for macOS", job.version);
        return 1;
    }
    if (!fs::is_regular_file(job.package, ec)) {
        writeResult(stateDir, false, "update package missing", job.version);
        return 1;
    }
    const auto actualSize = fs::file_size(job.package, ec);
    if (ec || std::cmp_not_equal(actualSize, static_cast<std::uintmax_t>(job.size))) {
        writeResult(stateDir, false, "update package size mismatch", job.version);
        return 1;
    }
    if (!sha256Matches(job.package, job.sha256, &error)) {
        writeResult(stateDir, false, error, job.version);
        return 1;
    }
    if (!fs::is_directory(job.installRoot, ec)) {
        writeResult(stateDir, false, "install root does not exist", job.version);
        return 2;
    }

    std::string mountTemplate = "/tmp/steer-updater-mount-XXXXXX";
    std::vector<char> mountBuffer(mountTemplate.begin(), mountTemplate.end());
    mountBuffer.push_back('\0');
    char *mountDir = mkdtemp(mountBuffer.data());
    if (!mountDir) {
        writeResult(stateDir, false, "cannot create temporary mount directory", job.version);
        return 1;
    }
    std::string mountPath(mountDir);
    const fs::path installPath(job.installRoot);
    const fs::path staging =
        installPath.parent_path() / (".Steer.app.update-" + std::to_string(getpid()));
    const fs::path backup =
        installPath.parent_path() / (".Steer.app.backup-" + std::to_string(getpid()));
    bool mounted = false;
    auto cleanup = [&]() {
        if (mounted) {
            std::string ignored;
            int code = 1;
            runCapture({"/usr/bin/hdiutil", "detach", mountPath, "-quiet", "-force"}, &ignored,
                       &code, &ignored);
            mounted = false;
        }
        removeTreeQuiet(mountPath);
    };
    auto fail = [&](const std::string &message) {
        removeTreeQuiet(staging.string());
        cleanup();
        writeResult(stateDir, false, message, job.version);
        return 1;
    };

    std::string output;
    if (!runQuiet({"/usr/bin/hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen",
                   "-mountpoint", mountPath, job.package},
                  &output, &error)) {
        return fail(error);
    }
    mounted = true;
    const std::string sourceApp = mountPath + "/Steer.app";
    if (!fs::is_directory(sourceApp, ec)) return fail("DMG does not contain Steer.app");

    std::string versionOut;
    if (!runQuiet({"/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw",
                   sourceApp + "/Contents/Info.plist"},
                  &versionOut, &error)) {
        return fail(error);
    }
    std::string expected = job.tag;
    if (!expected.empty() && expected.front() == 'v') expected.erase(expected.begin());
    if (trim(versionOut) != expected) return fail("DMG app version does not match update tag");

    if (!runQuiet({"/usr/bin/codesign", "--verify", "--deep", "--strict", sourceApp}, nullptr,
                  &error)) {
        return fail(error);
    }
    if (!fs::is_regular_file(sourceApp + "/Contents/MacOS/Steer", ec)) {
        return fail("DMG app executable missing");
    }

    removeTreeQuiet(staging.string());
    removeTreeQuiet(backup.string());
    if (!copyTree(sourceApp, staging.string(), &error)) return fail(error);

    bool movedOld = false;
    bool installedNew = false;
    fs::rename(installPath, backup, ec);
    if (!ec) {
        movedOld = true;
        fs::rename(staging, installPath, ec);
        if (!ec) installedNew = true;
    }
    if (!installedNew) {
        if (movedOld) {
            std::error_code rollbackEc;
            fs::rename(backup, installPath, rollbackEc);
        }
        removeTreeQuiet(staging.string());
        return fail("failed to atomically replace Steer.app");
    }
    removeTreeQuiet(backup.string());
    cleanup();
    writeResult(stateDir, true, "updated to " + job.version, job.version);
    relaunchPath(job, installPath.string() + "/Contents/MacOS/Steer", true);
    return 0;
}
#endif

#if defined(__APPLE__)
int applyMacSchema2(const Job &job, const utee::Manifest &manifest, const std::string &stateDir) {
    std::string error;
    std::error_code ec;
    if (job.platform != "macos" || job.kind != "zip") {
        writeResult(stateDir, false, "apply job platform/kind mismatch for macOS schema 2",
                    job.version);
        return 1;
    }
    const fs::path installPath(job.installRoot);
    if (!fs::is_directory(installPath, ec)) {
        writeResult(stateDir, false, "install root does not exist", job.version);
        return 2;
    }
    const fs::path staging =
        installPath.parent_path() / (".Steer.app.update-" + std::to_string(getpid()));
    const fs::path backup =
        installPath.parent_path() / (".Steer.app.backup-" + std::to_string(getpid()));
    std::string unpackPath;
    bool unpacked = false;
    auto cleanupUnpack = [&]() {
        if (unpacked) {
            removeTreeQuiet(unpackPath);
            unpacked = false;
        }
    };
    auto fail = [&](const std::string &message) {
        removeTreeQuiet(staging.string());
        cleanupUnpack();
        writeResult(stateDir, false, message, job.version);
        return 1;
    };
    auto expectedVersion = [&]() {
        std::string expected = job.tag;
        if (!expected.empty() && expected.front() == 'v') expected.erase(expected.begin());
        return expected;
    };
    const fs::path overlayDir = fs::path(stateDir) / job.tag / "overlay";
    if (job.applyMode == "full") {
        if (!fs::is_regular_file(job.package, ec)) return fail("update package missing");
        const auto actualSize = fs::file_size(job.package, ec);
        if (ec || std::cmp_not_equal(actualSize, static_cast<std::uintmax_t>(job.size))) {
            return fail("update package size mismatch");
        }
        if (!sha256Matches(job.package, job.sha256, &error)) return fail(error);
        std::string unpackTemplate = "/tmp/steer-updater-unpack-XXXXXX";
        std::vector<char> buffer(unpackTemplate.begin(), unpackTemplate.end());
        buffer.push_back('\0');
        char *dir = mkdtemp(buffer.data());
        if (!dir) return fail("cannot create unpack directory");
        unpackPath = dir;
        unpacked = true;
        if (!runQuiet({"/usr/bin/ditto", "-x", "-k", job.package, unpackPath}, nullptr, &error)) {
            return fail(error);
        }
        const fs::path sourceApp = fs::path(unpackPath) / "Steer.app";
        if (!fs::is_directory(sourceApp, ec)) return fail("zip does not contain Steer.app");
        if (!materializeTree(sourceApp, manifest, fs::path(), false, &error)) return fail(error);
        if (!verifyTree(sourceApp, manifest, &error)) return fail(error);
        std::string versionOut;
        if (!runQuiet({"/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw",
                       (sourceApp / "Contents/Info.plist").string()},
                      &versionOut, &error)) {
            return fail(error);
        }
        if (trim(versionOut) != expectedVersion()) {
            return fail("zip app version does not match update tag");
        }
        if (!runQuiet({"/usr/bin/codesign", "--verify", "--deep", "--strict", sourceApp.string()},
                      nullptr, &error)) {
            return fail(error);
        }
        if (!fs::is_regular_file(sourceApp / "Contents/MacOS/Steer", ec)) {
            return fail("zip app executable missing");
        }
        removeTreeQuiet(staging.string());
        if (!copyTree(sourceApp.string(), staging.string(), &error)) return fail(error);
        cleanupUnpack();
    } else if (job.applyMode == "delta") {
        if (!fs::is_directory(overlayDir, ec)) return fail("delta overlay directory missing");
        if (!copyTree(installPath.string(), staging.string(), &error)) return fail(error);
        if (!materializeTree(staging, manifest, overlayDir, true, &error)) return fail(error);
        if (!verifyTree(staging, manifest, &error)) return fail(error);
        std::string versionOut;
        if (!runQuiet({"/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw",
                       (staging / "Contents/Info.plist").string()},
                      &versionOut, &error)) {
            return fail(error);
        }
        if (trim(versionOut) != expectedVersion()) {
            return fail("delta app version does not match update tag");
        }
        if (!runQuiet({"/usr/bin/codesign", "--verify", "--deep", "--strict", staging.string()},
                      nullptr, &error)) {
            return fail(error);
        }
        if (!fs::is_regular_file(staging / "Contents/MacOS/Steer", ec)) {
            return fail("delta app executable missing");
        }
    } else {
        return fail("invalid apply mode");
    }

    removeTreeQuiet(backup.string());
    bool movedOld = false;
    bool installedNew = false;
    fs::rename(installPath, backup, ec);
    if (!ec) {
        movedOld = true;
        fs::rename(staging, installPath, ec);
        if (!ec) installedNew = true;
    }
    if (!installedNew) {
        if (movedOld) {
            std::error_code rollbackEc;
            fs::rename(backup, installPath, rollbackEc);
        }
        removeTreeQuiet(staging.string());
        return fail("failed to atomically replace Steer.app");
    }
    removeTreeQuiet(backup.string());
    writeResult(stateDir, true, "updated to " + job.version, job.version);
    relaunchPath(job, installPath.string() + "/Contents/MacOS/Steer", true);
    return 0;
}
#endif

#if !defined(__APPLE__)
int applyLinux(const Job &job, const std::string &stateDir) {
    std::string error;
    std::error_code ec;
    if (job.platform != "linux" || job.kind != "tar-zst") {
        writeResult(stateDir, false, "apply job platform/kind mismatch for Linux", job.version);
        return 1;
    }
    if (!fs::is_regular_file(job.package, ec)) {
        writeResult(stateDir, false, "update package missing", job.version);
        return 1;
    }
    const auto actualSize = fs::file_size(job.package, ec);
    if (ec || std::cmp_not_equal(actualSize, static_cast<std::uintmax_t>(job.size))) {
        writeResult(stateDir, false, "update package size mismatch", job.version);
        return 1;
    }
    if (!sha256Matches(job.package, job.sha256, &error)) {
        writeResult(stateDir, false, error, job.version);
        return 1;
    }
    const fs::path installRoot(job.installRoot);
    if (!fs::is_directory(installRoot, ec)) {
        fs::create_directories(installRoot, ec);
        if (ec) {
            writeResult(stateDir, false, "cannot create install root", job.version);
            return 2;
        }
    }
    auto fail = [&](const std::string &message) {
        writeResult(stateDir, false, message, job.version);
        return 1;
    };
    const std::string staging =
        (installRoot / (".staging-" + job.tag + "-" + std::to_string(getpid()))).string();
    const std::string targetDir = (installRoot / job.tag).string();
    const std::string backupDir =
        (installRoot / (".backup-" + job.tag + "-" + std::to_string(getpid()))).string();
    const auto tarTool = findExecutable({"/usr/bin/tar", "/bin/tar", "/usr/local/bin/tar"});
    if (!tarTool) {
        return fail("tar not found");
    }
    removeTreeQuiet(staging);
    removeTreeQuiet(backupDir);
    std::error_code iterEc;
    for (fs::directory_iterator it(installRoot, iterEc), end; !iterEc && it != end;
         it.increment(iterEc)) {
        const std::string name = it->path().filename().string();
        const bool staleBackup = name.rfind(".backup-" + job.tag + "-", 0) == 0;
        const bool staleStaging = name.rfind(".staging-" + job.tag + "-", 0) == 0;
        if (staleBackup || staleStaging) removeTreeQuiet(it->path().string());
    }
    if (!fs::create_directories(staging, ec) || ec) {
        return fail("cannot create staging directory");
    }
    if (!runQuiet({*tarTool, "--zstd", "-xf", job.package, "-C", staging}, nullptr, &error)) {
        removeTreeQuiet(staging);
        return fail(error);
    }
    if (!fs::is_regular_file(fs::path(staging) / "bin" / "Steer", ec) ||
        access((fs::path(staging) / "bin" / "Steer").c_str(), X_OK) != 0) {
        removeTreeQuiet(staging);
        return fail("update archive does not contain executable bin/Steer");
    }
    std::ifstream versionFile(fs::path(staging) / "VERSION");
    std::string versionText;
    if (!versionFile || !std::getline(versionFile, versionText) || trim(versionText) != job.tag) {
        removeTreeQuiet(staging);
        return fail("update archive VERSION does not match update tag");
    }

    bool targetBackedUp = false;
    if (fs::exists(targetDir, ec)) {
        fs::rename(targetDir, backupDir, ec);
        if (ec) {
            removeTreeQuiet(staging);
            return fail("cannot back up existing version directory");
        }
        targetBackedUp = true;
    }
    fs::rename(staging, targetDir, ec);
    if (ec) {
        if (targetBackedUp) {
            std::error_code rollbackEc;
            fs::rename(backupDir, targetDir, rollbackEc);
        }
        removeTreeQuiet(staging);
        return fail("cannot move staged version into place");
    }

    const fs::path currentLink = installRoot / "current";
    std::error_code linkEc;
    const fs::path oldTarget = fs::read_symlink(currentLink, linkEc);
    const fs::path tempLink = installRoot / (".current-" + std::to_string(getpid()));
    std::error_code linkCleanupEc;
    fs::remove(tempLink, linkCleanupEc);
    fs::create_symlink(job.tag, tempLink, ec);
    if (ec) {
        removeTreeQuiet(targetDir);
        if (targetBackedUp) {
            std::error_code rollbackEc;
            fs::rename(backupDir, targetDir, rollbackEc);
        }
        return fail("cannot create current symlink");
    }
    fs::rename(tempLink, currentLink, ec);
    if (ec) {
        std::error_code cleanupEc;
        fs::remove(tempLink, cleanupEc);
        removeTreeQuiet(targetDir);
        if (targetBackedUp) {
            std::error_code rollbackEc;
            fs::rename(backupDir, targetDir, rollbackEc);
        }
        return fail("cannot atomically switch current symlink");
    }
    // 同 tag 旧目录保留为 .backup-<tag>-<pid> 回滚备份；上一 tag 目录亦保留。
    if (!oldTarget.empty()) {
        logLine(stateDir, "previous=" + oldTarget.string());
    }
    writeResult(stateDir, true, "updated to " + job.version, job.version);
    relaunchPath(job, (installRoot / "current" / "bin" / "Steer").string(), true);
    return 3;
}

int applyLinuxSchema2(const Job &job, const utee::Manifest &manifest, const std::string &stateDir) {
    std::string error;
    std::error_code ec;
    if (job.platform != "linux" || job.kind != "tar-zst") {
        writeResult(stateDir, false, "apply job platform/kind mismatch for Linux schema 2",
                    job.version);
        return 1;
    }
    const fs::path installRoot(job.installRoot);
    if (!fs::is_directory(installRoot, ec)) {
        fs::create_directories(installRoot, ec);
        if (ec) {
            writeResult(stateDir, false, "cannot create install root", job.version);
            return 2;
        }
    }
    const std::string staging =
        (installRoot / (".staging-" + job.tag + "-" + std::to_string(getpid()))).string();
    auto fail = [&](const std::string &message) {
        removeTreeQuiet(staging);
        writeResult(stateDir, false, message, job.version);
        return 1;
    };
    const std::string targetDir = (installRoot / job.tag).string();
    const std::string backupDir =
        (installRoot / (".backup-" + job.tag + "-" + std::to_string(getpid()))).string();
    removeTreeQuiet(staging);
    removeTreeQuiet(backupDir);
    std::error_code iterEc;
    for (fs::directory_iterator it(installRoot, iterEc), end; !iterEc && it != end;
         it.increment(iterEc)) {
        const std::string name = it->path().filename().string();
        const bool staleBackup = name.rfind(".backup-" + job.tag + "-", 0) == 0;
        const bool staleStaging = name.rfind(".staging-" + job.tag + "-", 0) == 0;
        if (staleBackup || staleStaging) removeTreeQuiet(it->path().string());
    }
    if (!fs::create_directories(staging, ec) || ec) {
        return fail("cannot create staging directory");
    }
    const fs::path overlayDir = fs::path(stateDir) / job.tag / "overlay";
    if (job.applyMode == "full") {
        if (!fs::is_regular_file(job.package, ec)) return fail("update package missing");
        const auto actualSize = fs::file_size(job.package, ec);
        if (ec || std::cmp_not_equal(actualSize, static_cast<std::uintmax_t>(job.size))) {
            return fail("update package size mismatch");
        }
        if (!sha256Matches(job.package, job.sha256, &error)) return fail(error);
        const auto tarTool = findExecutable({"/usr/bin/tar", "/bin/tar", "/usr/local/bin/tar"});
        if (!tarTool) return fail("tar not found");
        if (!runQuiet({*tarTool, "--zstd", "-xf", job.package, "-C", staging}, nullptr, &error)) {
            return fail(error);
        }
        if (!materializeTree(staging, manifest, fs::path(), false, &error)) return fail(error);
        if (!verifyTree(staging, manifest, &error)) return fail(error);
    } else if (job.applyMode == "delta") {
        if (!fs::is_directory(overlayDir, ec)) return fail("delta overlay directory missing");
        const fs::path currentDir = installRoot / "current";
        const fs::path resolvedCurrent = fs::weakly_canonical(currentDir, ec);
        if (ec || !fs::is_directory(resolvedCurrent, ec)) {
            return fail("current install tree missing");
        }
        const auto cpTool = findExecutable({"/bin/cp", "/usr/bin/cp", "/usr/local/bin/cp"});
        if (!cpTool) return fail("cp not found");
        if (!runQuiet({*cpTool, "-a", (resolvedCurrent / ".").string(), staging}, nullptr,
                      &error)) {
            return fail(error);
        }
        if (!materializeTree(staging, manifest, overlayDir, true, &error)) return fail(error);
        if (!verifyTree(staging, manifest, &error)) return fail(error);
    } else {
        return fail("invalid apply mode");
    }
    if (!fs::is_regular_file(fs::path(staging) / "bin" / "Steer", ec) ||
        access((fs::path(staging) / "bin" / "Steer").c_str(), X_OK) != 0) {
        removeTreeQuiet(staging);
        return fail("update archive does not contain executable bin/Steer");
    }
    std::ifstream versionFile(fs::path(staging) / "VERSION");
    std::string versionText;
    if (!versionFile || !std::getline(versionFile, versionText) || trim(versionText) != job.tag) {
        removeTreeQuiet(staging);
        return fail("update archive VERSION does not match update tag");
    }
    bool targetBackedUp = false;
    if (fs::exists(targetDir, ec)) {
        fs::rename(targetDir, backupDir, ec);
        if (ec) {
            removeTreeQuiet(staging);
            return fail("cannot back up existing version directory");
        }
        targetBackedUp = true;
    }
    fs::rename(staging, targetDir, ec);
    if (ec) {
        if (targetBackedUp) {
            std::error_code rollbackEc;
            fs::rename(backupDir, targetDir, rollbackEc);
        }
        removeTreeQuiet(staging);
        return fail("cannot move staged version into place");
    }
    const fs::path currentLink = installRoot / "current";
    std::error_code linkEc;
    const fs::path oldTarget = fs::read_symlink(currentLink, linkEc);
    const fs::path tempLink = installRoot / (".current-" + std::to_string(getpid()));
    std::error_code linkCleanupEc;
    fs::remove(tempLink, linkCleanupEc);
    fs::create_symlink(job.tag, tempLink, ec);
    if (ec) {
        removeTreeQuiet(targetDir);
        if (targetBackedUp) {
            std::error_code rollbackEc;
            fs::rename(backupDir, targetDir, rollbackEc);
        }
        return fail("cannot create current symlink");
    }
    fs::rename(tempLink, currentLink, ec);
    if (ec) {
        std::error_code cleanupEc;
        fs::remove(tempLink, cleanupEc);
        removeTreeQuiet(targetDir);
        if (targetBackedUp) {
            std::error_code rollbackEc;
            fs::rename(backupDir, targetDir, rollbackEc);
        }
        return fail("cannot atomically switch current symlink");
    }
    if (!oldTarget.empty()) logLine(stateDir, "previous=" + oldTarget.string());
    writeResult(stateDir, true, "updated to " + job.version, job.version);
    relaunchPath(job, (installRoot / "current" / "bin" / "Steer").string(), true);
    return 3;
}
#endif

}  // namespace

int main(int argc, char **argv) {
    if (argc != 3 || std::strcmp(argv[1], "--job") != 0) {
        std::cerr << "Usage: SteerUpdater --job <apply-job.txt>\n";
        return 2;
    }
    const std::string jobPath = argv[2];
    struct stat jobStat{};
    if (stat(jobPath.c_str(), &jobStat) != 0) {
        std::cerr << "cannot stat apply job\n";
        return 2;
    }
    std::error_code canonEc;
    const fs::path canonicalJobPath = fs::weakly_canonical(fs::path(jobPath), canonEc);
    if (canonEc) {
        std::cerr << "cannot resolve apply job path\n";
        return 2;
    }
    const fs::path stateDirPath = canonicalJobPath.parent_path();
    const std::string stateDir = stateDirPath.empty() ? std::string(".") : stateDirPath.string();
    if (jobStat.st_uid != geteuid() || (jobStat.st_mode & 0077) != 0) {
        logLine(stateDir, "apply rejected: job file must be user-owned mode 0600");
        std::cerr << "apply job must be user-owned with mode 0600\n";
        return 2;
    }
    Job job;
    std::string error;
    if (!loadJob(jobPath, &job, &error)) {
        std::cerr << "invalid apply job: " << error << '\n';
        return 2;
    }
    logLine(stateDir, "apply start tag=" + job.tag + " platform=" + job.platform);
    if (!verifyJobSignature(job, &error)) {
        logLine(stateDir, "apply rejected: " + error);
        std::cerr << "apply job signature verification failed\n";
        return 2;
    }
    if (job.schema == 2 && !verifyTreeSignature(job, &error)) {
        logLine(stateDir, "apply rejected: " + error);
        std::cerr << "apply job tree signature verification failed\n";
        return 2;
    }
    const fs::path updatesRoot = stateDirPath.empty() ? fs::path(".") : stateDirPath;
    std::error_code pathEc;
    const bool validTagPath = !job.tag.empty() && !job.tag.contains('/') &&
                              !job.tag.contains('\\') && job.tag != "." && job.tag != "..";
    const fs::path expectedPackage = fs::weakly_canonical(updatesRoot / job.tag / job.file, pathEc);
    std::error_code packageEc;
    const fs::path canonicalPackage = fs::weakly_canonical(fs::path(job.package), packageEc);
    const bool needPackageFile = job.schema == 1 || job.applyMode == "full";
    if (!validTagPath || pathEc || packageEc || job.file.contains('/') || job.file.contains('\\') ||
        canonicalPackage != expectedPackage ||
        (needPackageFile && !fs::is_regular_file(canonicalPackage, packageEc))) {
        logLine(stateDir, "apply rejected: package path outside updates/<tag>/<file>");
        std::cerr << "apply job package path rejected\n";
        return 2;
    }
    utee::Manifest treeManifest;
    if (job.schema == 2) {
        std::error_code treeEc;
        const fs::path expectedTree =
            fs::weakly_canonical(updatesRoot / job.tag / job.treeFile, treeEc);
        if (!validTagPath || treeEc || !fs::is_regular_file(expectedTree, treeEc)) {
            logLine(stateDir, "apply rejected: tree manifest path invalid or missing");
            std::cerr << "apply job tree manifest rejected\n";
            return 2;
        }
        const auto treeFileSize = fs::file_size(expectedTree, treeEc);
        if (treeEc || std::cmp_not_equal(treeFileSize, static_cast<std::uintmax_t>(job.treeSize))) {
            logLine(stateDir, "apply rejected: tree manifest size mismatch");
            std::cerr << "apply job tree manifest size rejected\n";
            return 2;
        }
        std::string treeDigest;
        if (!sha256FileHex(expectedTree.string(), &treeDigest, &error) ||
            treeDigest != job.treeSha256) {
            logLine(stateDir, "apply rejected: tree manifest sha256 mismatch");
            std::cerr << "apply job tree manifest hash rejected\n";
            return 2;
        }
        std::string treeText;
        if (!readTextFile(expectedTree.string(), &treeText, &error)) {
            logLine(stateDir, "apply rejected: " + error);
            std::cerr << "apply job tree manifest unreadable\n";
            return 2;
        }
        std::string parseError;
        const std::optional<utee::Manifest> parsed =
            utee::parseTreeManifest(treeText, static_cast<std::uint64_t>(job.size), &parseError);
        if (!parsed) {
            logLine(stateDir, "apply rejected: invalid tree manifest: " + parseError);
            std::cerr << "apply job tree manifest invalid\n";
            return 2;
        }
        treeManifest = *parsed;
        if (job.applyMode == "delta") {
            const fs::path overlayDir = updatesRoot / job.tag / "overlay";
            if (!fs::is_directory(overlayDir, treeEc)) {
                logLine(stateDir, "apply rejected: delta overlay directory missing");
                std::cerr << "apply job delta overlay missing\n";
                return 2;
            }
        }
    }
    if (!isAllowedInstallRoot(job.installRoot)) {
        logLine(stateDir, "apply rejected: install root not allowed");
        std::cerr << "apply job install root rejected\n";
        return 2;
    }
    if (!waitForPidExit(job.oldPid, 60)) {
        writeResult(stateDir, false, "timed out waiting for running app to exit", job.version);
        relaunchOld(job);
        return 1;
    }
#if defined(__APPLE__)
    const int rc =
        job.schema == 2 ? applyMacSchema2(job, treeManifest, stateDir) : applyMac(job, stateDir);
#else
    const int rc = job.schema == 2 ? applyLinuxSchema2(job, treeManifest, stateDir)
                                   : applyLinux(job, stateDir);
#endif
    const bool ok = rc == 0 || rc == 3;
    if (!ok) relaunchOld(job);
    logLine(stateDir, "apply done rc=" + std::to_string(rc));
    return ok ? 0 : 1;
}
