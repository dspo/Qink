#ifndef STEER_BACKEND_QUICKTEX_TESTS_TESTCHECK_H
#define STEER_BACKEND_QUICKTEX_TESTS_TESTCHECK_H

// quicktex 各单元测试共用的极简断言：失败逐条打印，main 末尾 report() 汇总
// 并给出退出码。各套件是独立可执行文件（quicktex_*_test），互不编辑同一
// 文件。

#include <cstdio>
#include <string_view>

namespace quicktex::test {

inline int g_failures = 0;

inline void check(bool ok, std::string_view what) {
    if (ok) return;
    ++g_failures;
    std::printf("FAIL %.*s\n", static_cast<int>(what.size()), what.data());
}

// 汇总；返回进程退出码（0 = 全部通过）
[[nodiscard]] inline int report(std::string_view suite) {
    std::printf("%s %.*s: %d failures\n", g_failures == 0 ? "PASS" : "FAIL",
                static_cast<int>(suite.size()), suite.data(), g_failures);
    return g_failures == 0 ? 0 : 1;
}

}  // namespace quicktex::test

#endif  // STEER_BACKEND_QUICKTEX_TESTS_TESTCHECK_H
