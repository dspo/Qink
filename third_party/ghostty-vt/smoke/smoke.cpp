// libghostty-vt vendoring smoke：纯控制台程序（不含 Qt、不开 GUI）。
// 校验编译期头文件版本宏（GHOSTTY_VT_VERSION）与运行期库返回值
// （ghostty_version()）一致——升级时只换头文件或只换二进制的错配在此暴露。
#include <ghostty/vt.h>

#include <cstdio>
#include <cstring>

int main() {
    const char *library_version = ghostty_version();
    std::printf("GHOSTTY_VT_VERSION (headers): %s\n", GHOSTTY_VT_VERSION);
    std::printf("ghostty_version() (library):  %s\n", library_version);
    if (std::strcmp(GHOSTTY_VT_VERSION, library_version) != 0) {
        std::fprintf(stderr, "ghostty-vt 版本错配：headers %s != library %s\n",
                     GHOSTTY_VT_VERSION, library_version);
        return 1;
    }
    return 0;
}
