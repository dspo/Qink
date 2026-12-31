#include "update/TreeManifest.h"

#include <algorithm>
#include <string_view>
#include <unordered_set>
#include <utility>

namespace steer::update::tree {
namespace {

bool fail(std::string *error, const std::string &message) {
    if (error) *error = message;
    return false;
}

bool isHexLower(std::string_view text) {
    return std::ranges::all_of(
        text, [](char ch) { return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'); });
}

bool validateUtf8(std::string_view text) {
    std::size_t i = 0;
    while (i < text.size()) {
        const auto first = static_cast<unsigned char>(text[i]);
        std::size_t extra = 0;
        std::uint32_t codepoint = 0;
        if (first < 0x80) {
            ++i;
            continue;
        }
        if ((first & 0xe0) == 0xc0) {
            extra = 1;
            codepoint = first & 0x1f;
            if (codepoint < 0x2) return false;  // overlong
        } else if ((first & 0xf0) == 0xe0) {
            extra = 2;
            codepoint = first & 0x0f;
        } else if ((first & 0xf8) == 0xf0) {
            extra = 3;
            codepoint = first & 0x07;
            if (codepoint > 0x4) return false;
        } else {
            return false;
        }
        if (i + extra >= text.size()) return false;
        for (std::size_t j = 1; j <= extra; ++j) {
            const auto cont = static_cast<unsigned char>(text[i + j]);
            if ((cont & 0xc0) != 0x80) return false;
            codepoint = (codepoint << 6) | (cont & 0x3f);
        }
        if (extra == 2 && codepoint < 0x800) return false;
        if (extra == 3 && codepoint < 0x10000) return false;
        if (codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff)) return false;
        i += extra + 1;
    }
    return true;
}

bool decodeHex(std::string_view hex, std::string *out) {
    if (hex.size() % 2 != 0 || !isHexLower(hex)) return false;
    std::string decoded;
    decoded.reserve(hex.size() / 2);
    for (std::size_t i = 0; i + 1 < hex.size(); i += 2) {
        const auto hi = static_cast<unsigned char>(hex[i]);
        const auto lo = static_cast<unsigned char>(hex[i + 1]);
        const auto nibble = [](unsigned char c) -> unsigned int {
            return c <= '9' ? c - '0' : c - 'a' + 10;
        };
        decoded.push_back(static_cast<char>((nibble(hi) << 4) | nibble(lo)));
    }
    if (!validateUtf8(decoded)) return false;
    *out = std::move(decoded);
    return true;
}

bool decodeHexBytes(std::string_view hex, std::string *out) {
    if (hex.size() % 2 != 0 || !isHexLower(hex)) return false;
    std::string decoded;
    decoded.reserve(hex.size() / 2);
    for (std::size_t i = 0; i + 1 < hex.size(); i += 2) {
        const auto hi = static_cast<unsigned char>(hex[i]);
        const auto lo = static_cast<unsigned char>(hex[i + 1]);
        const auto nibble = [](unsigned char c) -> unsigned int {
            return c <= '9' ? c - '0' : c - 'a' + 10;
        };
        decoded.push_back(static_cast<char>((nibble(hi) << 4) | nibble(lo)));
    }
    *out = std::move(decoded);
    return true;
}

bool parseXattrSpec(std::string_view spec, std::vector<Xattr> *out, std::string *error,
                    std::size_t lineNumber) {
    if (spec.empty()) {
        fail(error, "empty xattr field at line " + std::to_string(lineNumber));
        return false;
    }
    std::vector<Xattr> attrs;
    std::size_t totalBytes = 0;
    std::vector<std::string_view> pairs;
    std::size_t start = 0;
    while (true) {
        const std::size_t comma = spec.find(',', start);
        pairs.push_back(comma == std::string_view::npos ? spec.substr(start)
                                                        : spec.substr(start, comma - start));
        if (comma == std::string_view::npos) break;
        start = comma + 1;
    }
    for (const std::string_view pair : pairs) {
        const std::size_t eq = pair.find('=');
        if (eq == std::string_view::npos || eq == 0 ||
            pair.find('=', eq + 1) != std::string_view::npos) {
            fail(error, "invalid xattr pair at line " + std::to_string(lineNumber));
            return false;
        }
        Xattr attr;
        if (!decodeHex(pair.substr(0, eq), &attr.name) ||
            !decodeHexBytes(pair.substr(eq + 1), &attr.value)) {
            fail(error, "invalid xattr encoding at line " + std::to_string(lineNumber));
            return false;
        }
        if (attr.name.empty() || attr.name.contains('\0') || attr.name.size() > kMaxTreePathBytes) {
            fail(error, "invalid xattr name at line " + std::to_string(lineNumber));
            return false;
        }
        if (!attrs.empty() && attrs.back().name >= attr.name) {
            fail(error, "xattrs must be sorted and unique at line " + std::to_string(lineNumber));
            return false;
        }
        totalBytes += attr.value.size();
        if (attrs.size() >= kMaxTreeXattrs || totalBytes > kMaxTreeXattrBytes) {
            fail(error, "xattr payload too large at line " + std::to_string(lineNumber));
            return false;
        }
        attrs.push_back(std::move(attr));
    }
    *out = std::move(attrs);
    return true;
}

bool parseOctal(std::string_view text, std::uint32_t *out) {
    if (text.empty() || text.size() > 4) return false;
    std::uint32_t value = 0;
    for (const char ch : text) {
        if (ch < '0' || ch > '7') return false;
        value = value * 8 + static_cast<std::uint32_t>(ch - '0');
    }
    if (value > 0777) return false;
    *out = value;
    return true;
}

bool parseDecimal(std::string_view text, std::uint64_t maxValue, std::uint64_t *out) {
    if (text.empty() || text.size() > 20) return false;
    if (text.size() > 1 && text[0] == '0') return false;
    std::uint64_t value = 0;
    for (const char ch : text) {
        if (ch < '0' || ch > '9') return false;
        const std::uint64_t digit = static_cast<std::uint64_t>(ch - '0');
        if (value > (maxValue - digit) / 10) return false;
        value = value * 10 + digit;
    }
    *out = value;
    return true;
}

std::vector<std::string_view> splitTabs(std::string_view line) {
    std::vector<std::string_view> fields;
    std::size_t start = 0;
    while (true) {
        const std::size_t pos = line.find('\t', start);
        if (pos == std::string_view::npos) {
            fields.push_back(line.substr(start));
            break;
        }
        fields.push_back(line.substr(start, pos - start));
        start = pos + 1;
    }
    return fields;
}

bool isValidSha256(std::string_view text) { return text.size() == 64 && isHexLower(text); }

bool hasValidParents(const std::string &path, const std::unordered_set<std::string> &dirs) {
    std::size_t pos = 0;
    while (true) {
        const std::size_t slash = path.find('/', pos);
        if (slash == std::string::npos) break;
        if (!dirs.contains(path.substr(0, slash))) return false;
        pos = slash + 1;
    }
    return true;
}

}  // namespace

bool isValidRelativePath(const std::string &path) {
    if (path.empty() || path.size() > kMaxTreePathBytes) return false;
    if (path.contains('\0')) return false;
    if (path.front() == '/' || path.contains('\\')) return false;
    std::size_t start = 0;
    while (true) {
        const std::size_t slash = path.find('/', start);
        const std::string_view segment = slash == std::string::npos
                                             ? std::string_view(path).substr(start)
                                             : std::string_view(path).substr(start, slash - start);
        if (segment.empty() || segment == "." || segment == "..") return false;
        if (slash == std::string::npos) break;
        start = slash + 1;
    }
    return validateUtf8(path);
}

std::optional<Manifest> parseTreeManifest(const std::string &text, std::uint64_t packageSize,
                                          std::string *error) {
    if (packageSize == 0 || packageSize > kMaxPackageBytes) {
        fail(error, "invalid package size for tree manifest");
        return std::nullopt;
    }
    if (text.empty()) {
        fail(error, "tree manifest is empty");
        return std::nullopt;
    }
    std::size_t lineStart = 0;
    std::size_t lineNumber = 0;
    Manifest manifest;
    std::unordered_set<std::string> directories;
    std::string previousPath;
    bool havePrevious = false;
    while (lineStart < text.size()) {
        const std::size_t newline = text.find('\n', lineStart);
        const std::string_view line =
            newline == std::string::npos
                ? std::string_view(text).substr(lineStart)
                : std::string_view(text).substr(lineStart, newline - lineStart);
        lineStart = newline == std::string::npos ? text.size() : newline + 1;
        ++lineNumber;
        if (lineNumber == 1) {
            if (line != kTreeManifestHeader) {
                fail(error, "tree manifest header mismatch");
                return std::nullopt;
            }
            continue;
        }
        if (line.empty()) {
            if (newline == std::string::npos) break;  // trailing newline
            fail(error, "tree manifest contains blank line");
            return std::nullopt;
        }
        if (line.contains('\r')) {
            fail(error, "tree manifest contains CR");
            return std::nullopt;
        }
        if (manifest.entries.size() >= kMaxTreeEntries) {
            fail(error, "tree manifest has too many entries");
            return std::nullopt;
        }
        const std::vector<std::string_view> fields = splitTabs(line);
        if (fields.empty()) {
            fail(error, "invalid tree manifest line");
            return std::nullopt;
        }
        Entry entry;
        const std::string_view type = fields[0];
        if (type == "dir") {
            if (fields.size() != 3) {
                fail(error, "invalid dir entry at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            entry.type = EntryType::Directory;
            if (!parseOctal(fields[1], &entry.mode) || !decodeHex(fields[2], &entry.path)) {
                fail(error, "invalid dir entry at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
        } else if (type == "symlink") {
            if (fields.size() != 4) {
                fail(error, "invalid symlink entry at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            entry.type = EntryType::Symlink;
            if (!parseOctal(fields[1], &entry.mode) || !decodeHex(fields[2], &entry.target) ||
                !decodeHex(fields[3], &entry.path)) {
                fail(error, "invalid symlink entry at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            if (entry.target.empty() || entry.target.size() > kMaxTreePathBytes) {
                fail(error, "invalid symlink target at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
        } else if (type == "file") {
            if (fields.size() != 8 && fields.size() != 9) {
                fail(error, "invalid file entry at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            entry.type = EntryType::File;
            entry.sha256 = std::string(fields[3]);
            const std::string_view compression = fields[6];
            if (!parseOctal(fields[1], &entry.mode) ||
                !parseDecimal(fields[2], kMaxPackageBytes, &entry.size) ||
                !isValidSha256(fields[3]) ||
                !parseDecimal(fields[4], kMaxPackageBytes, &entry.packOffset) ||
                !parseDecimal(fields[5], kMaxPackageBytes, &entry.packLength) ||
                !decodeHex(fields[7], &entry.path)) {
                fail(error, "invalid file entry at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            if (fields.size() == 9 &&
                !parseXattrSpec(fields[8], &entry.xattrs, error, lineNumber)) {
                return std::nullopt;
            }
            if (compression == "none") {
                entry.compression = Compression::None;
                if (entry.packLength != entry.size) {
                    fail(error, "uncompressed entry length mismatch at line " +
                                    std::to_string(lineNumber));
                    return std::nullopt;
                }
            } else if (compression == "deflate") {
                entry.compression = Compression::Deflate;
            } else if (compression == "zstd") {
                entry.compression = Compression::Zstd;
            } else {
                fail(error, "invalid compression at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            if (entry.compression != Compression::None && entry.size > 0 && entry.packLength == 0) {
                fail(error,
                     "compressed entry has zero length at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
            if (entry.packOffset > packageSize ||
                entry.packLength > packageSize - entry.packOffset) {
                fail(error,
                     "tree entry pack range outside package at line " + std::to_string(lineNumber));
                return std::nullopt;
            }
        } else {
            fail(error, "unknown tree entry type at line " + std::to_string(lineNumber));
            return std::nullopt;
        }
        if (!isValidRelativePath(entry.path)) {
            fail(error, "unsafe tree path at line " + std::to_string(lineNumber));
            return std::nullopt;
        }
        if (havePrevious && previousPath >= entry.path) {
            fail(error, "tree entries must be strictly sorted and unique");
            return std::nullopt;
        }
        if (!hasValidParents(entry.path, directories)) {
            fail(error, "tree entry parent directory missing: " + entry.path);
            return std::nullopt;
        }
        if (entry.type == EntryType::Directory) directories.insert(entry.path);
        previousPath = entry.path;
        havePrevious = true;
        manifest.entries.push_back(std::move(entry));
    }
    if (manifest.entries.empty()) {
        fail(error, "tree manifest must contain at least one entry");
        return std::nullopt;
    }
    return manifest;
}

}  // namespace steer::update::tree
