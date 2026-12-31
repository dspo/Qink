#pragma once

// schema 2 增量更新的文件树清单（steer-tree-v1 文本行格式）解析器。
// 纯 C++23（无 Qt），被 UpdateController / UpdateProtocol 与独立的 SteerUpdater
// helper 共同复用，保证两端对路径/偏移/排序的 fail-closed 判定完全一致。
//
// 行格式与 docs/delta-update.md §3.3 一致：
//   steer-tree-v1
//   dir\t<mode octal>\t<pathHex>
//   symlink\t<mode octal>\t<targetHex>\t<pathHex>
//   file\t<mode octal>\t<size>\t<sha256>\t<packOffset>\t<packLength>\t<compression>\t<pathHex>[\t<xattrSpec>]
//   xattrSpec = nameHex=valueHex[,nameHex=valueHex...]（按 name 字节序排序）

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace steer::update::tree {

inline constexpr const char *kTreeManifestHeader = "steer-tree-v1";
inline constexpr std::size_t kMaxTreeEntries = 200000;
inline constexpr std::size_t kMaxTreePathBytes = 4096;
inline constexpr std::uint64_t kMaxPackageBytes = 4ULL * 1024ULL * 1024ULL * 1024ULL;
inline constexpr std::size_t kMaxTreeXattrs = 64;
inline constexpr std::size_t kMaxTreeXattrBytes = 65536;

enum class EntryType { File, Directory, Symlink };
enum class Compression { None, Deflate, Zstd };

struct Xattr {
    std::string name;
    std::string value;
};

struct Entry {
    EntryType type = EntryType::File;
    std::uint32_t mode = 0;
    std::uint64_t size = 0;
    std::string sha256;
    std::string target;
    std::uint64_t packOffset = 0;
    std::uint64_t packLength = 0;
    Compression compression = Compression::None;
    std::string path;
    /** file only（可选）：按 name 字节序排序的扩展属性（macOS com.apple.cs.* 等） */
    std::vector<Xattr> xattrs;
};

struct Manifest {
    std::vector<Entry> entries;
};

[[nodiscard]] bool isValidRelativePath(const std::string &path);
[[nodiscard]] std::optional<Manifest> parseTreeManifest(const std::string &text,
                                                        std::uint64_t packageSize,
                                                        std::string *error = nullptr);

}  // namespace steer::update::tree
