#pragma once

// SteerUpdater 的文件树物化/校验/哈希/扩展属性工具（纯 POSIX + OpenSSL EVP）。
// 抽成独立编译单元是为了被 SteerUpdater 与 updater_tree_test 共用，避免 helper
// 的物化/校验逻辑只存在于不可单测的 main.cpp。

#include <cstdint>
#include <filesystem>
#include <map>
#include <string>

#include "update/TreeManifest.h"

namespace steer::updater {

bool sha256FileHex(const std::string &path, std::string *outHex, std::string *error);
bool sha256Matches(const std::string &path, const std::string &expected, std::string *error);
bool clearCodeSignatureXattrs(const std::string &path);
bool setFileXattr(const std::string &path, const steer::update::tree::Xattr &attr,
                  std::string *error);
bool fileXattrMatches(const std::string &path, const steer::update::tree::Xattr &attr);
bool modeMatches(const std::filesystem::file_status &status, std::uint32_t expected);
bool collectTreeStatus(const std::filesystem::path &root, const std::filesystem::path &dir,
                       std::map<std::string, std::filesystem::file_status> *out,
                       std::string *error);
bool verifyTree(const std::filesystem::path &root, const steer::update::tree::Manifest &manifest,
                std::string *error);
bool materializeTree(const std::filesystem::path &root,
                     const steer::update::tree::Manifest &manifest,
                     const std::filesystem::path &overlayDir, bool hasOverlay, std::string *error);

}  // namespace steer::updater
