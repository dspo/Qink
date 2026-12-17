// libghostty-vt vendoring smoke：纯控制台程序（不含 Qt、不开 GUI）。
// 1.4.0 的 build.zig 把 lib 版本独立钉在 lib_version = "0.1.0-dev"
// （应用/source 版本 1.4.0 在 build.zig.zon，ABI 公共头不再提供版本宏）。
// smoke 明确断言运行时 VERSION_STRING 与 major/minor/patch，防止头/库错配
// 或抓到旧缓存库而静默通过。
#include <ghostty/vt.h>

#include <cstdio>
#include <cstring>

namespace {

constexpr char kExpectedVersion[] = "0.1.0-dev";
constexpr size_t kExpectedMajor = 0;
constexpr size_t kExpectedMinor = 1;
constexpr size_t kExpectedPatch = 0;

bool expectString(GhosttyBuildInfo info, const char *expected, const char *label)
{
    GhosttyString value = {};
    if (ghostty_build_info(info, &value) != GHOSTTY_SUCCESS
            || value.ptr == nullptr || value.len == 0) {
        std::fprintf(stderr, "ghostty_build_info(%s) 失败\n", label);
        return false;
    }
    std::printf("%s: %.*s\n", label, int(value.len),
                reinterpret_cast<const char *>(value.ptr));
    const size_t expectedLen = std::strlen(expected);
    if (value.len != expectedLen
            || std::memcmp(value.ptr, expected, expectedLen) != 0) {
        std::fprintf(stderr, "ghostty-vt %s 错配：期望 %s，实际 %.*s\n",
                     label, expected, int(value.len),
                     reinterpret_cast<const char *>(value.ptr));
        return false;
    }
    return true;
}

bool expectSize(GhosttyBuildInfo info, size_t expected, const char *label)
{
    size_t value = 0;
    if (ghostty_build_info(info, &value) != GHOSTTY_SUCCESS) {
        std::fprintf(stderr, "ghostty_build_info(%s) 失败\n", label);
        return false;
    }
    std::printf("%s: %zu\n", label, value);
    if (value != expected) {
        std::fprintf(stderr, "ghostty-vt %s 错配：期望 %zu，实际 %zu\n",
                     label, expected, value);
        return false;
    }
    return true;
}

} // namespace

int main()
{
    bool ok = true;
    ok = expectString(GHOSTTY_BUILD_INFO_VERSION_STRING, kExpectedVersion,
                      "VERSION_STRING") && ok;
    // major/minor/patch 共用 VERSION_* 返回 size_t（见 build_info.h）
    ok = expectSize(GHOSTTY_BUILD_INFO_VERSION_MAJOR, kExpectedMajor,
                    "VERSION_MAJOR") && ok;
    ok = expectSize(GHOSTTY_BUILD_INFO_VERSION_MINOR, kExpectedMinor,
                    "VERSION_MINOR") && ok;
    ok = expectSize(GHOSTTY_BUILD_INFO_VERSION_PATCH, kExpectedPatch,
                    "VERSION_PATCH") && ok;
    return ok ? 0 : 1;
}
