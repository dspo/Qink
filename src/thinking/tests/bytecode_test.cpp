// M6-a 交付态字节码单测：构建期 helper 编 .qbc → 引擎 JS_ReadObject 加载执行。
// 覆盖：① .js / .qbc 行为逐项一致（含依赖模块 + top-level await + engine:*）② .qbc 入口
// 优先加载依赖 .qbc、缺省回退 .js ③ 版本/checksum/截断拒绝且可捕获、不崩 ④ script 字节码。
// architecture.md §7.3 / §8.2。Debug 下 JS_FreeRuntime 的 gc_obj_list 断言是泄漏硬验收。
#include <unistd.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "harness/harness.h"
#include "harness/process/process.h"

namespace fs = std::filesystem;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static bool HasEvent(const harness::RunResult &r, const std::string &type,
                     const std::string &substr) {
    return std::ranges::any_of(r.events, [&](const auto &event) {
        return event.first == type && event.second.contains(substr);
    });
}

static bool WriteFile(const fs::path &path, std::string_view text) {
    std::ofstream f(path, std::ios::binary | std::ios::trunc);
    f.write(text.data(), static_cast<std::streamsize>(text.size()));
    return static_cast<bool>(f);
}

static std::vector<std::uint8_t> ReadBytes(const fs::path &path) {
    std::ifstream f(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
}

static bool WriteBytes(const fs::path &path, std::span<const std::uint8_t> data) {
    std::ofstream f(path, std::ios::binary | std::ios::trunc);
    f.write(reinterpret_cast<const char *>(data.data()), static_cast<std::streamsize>(data.size()));
    return static_cast<bool>(f);
}

static bool Run(const std::string &command) {
    const auto result = harness::process::Exec(command);
    return result && result->exit_code == 0;
}

// 路径来自 temp_directory_path()/harness_bc_<pid>，不含空格/引号，单引号即可。
static std::string Quote(const fs::path &p) { return "'" + p.string() + "'"; }

static bool Compile(const std::string &qbc_tool, const fs::path &input, const fs::path &output,
                    const std::string &extra_flags = "") {
    std::string cmd =
        Quote(qbc_tool) + " -o " + Quote(output) + " " + extra_flags + " " + Quote(input);
    return Run(cmd);
}

int main(int argc, char **argv) {
    using harness::Engine;
    if (argc < 2) {
        std::fprintf(stderr, "usage: bytecode_test <harness-qbc>\n");
        return 2;
    }
    const std::string qbc_tool = argv[1];

    fs::path dir =
        fs::temp_directory_path() / ("harness_bc_" + std::to_string(static_cast<long>(::getpid())));
    std::error_code ec;
    fs::remove_all(dir, ec);
    fs::create_directories(dir);

    const fs::path dep_js = dir / "dep.js";
    const fs::path dep_qbc = dir / "dep.qbc";
    const fs::path entry_js = dir / "entry.js";
    const fs::path entry_qbc = dir / "entry.qbc";
    const fs::path script_js = dir / "script.js";
    const fs::path script_qbc = dir / "script.qbc";
    // 循环导入（business 的 tools.js ↔ scheduler.js 同构）：JSON_ReadObject 反序列化
    // 期间即解析依赖，回归“loader 里二次 ResolveModule 导致 double free”的问题。
    const fs::path cycle_a_js = dir / "cycle_a.js";
    const fs::path cycle_b_js = dir / "cycle_b.js";
    const fs::path cycle_a_qbc = dir / "cycle_a.qbc";
    const fs::path cycle_b_qbc = dir / "cycle_b.qbc";

    Check(WriteFile(dep_js,
                    "export const answer = 42;\n"
                    "export function greet(name) { return \"hello \" + name; }\n"),
          "fixture.dep_written");
    // top-level await + engine:* 原生模块 + 相对依赖：与 .js 路径应产出完全相同的事件。
    Check(WriteFile(entry_js,
                    "import { emit } from \"engine:runtime\";\n"
                    "import { answer, greet } from \"./dep.js\";\n"
                    "const chained = await Promise.resolve(answer + 1);\n"
                    "emit(\"bc\", { answer, chained, greet: greet(\"qbc\") });\n"
                    "if (chained !== 43) throw new Error(\"bad arithmetic\");\n"),
          "fixture.entry_written");
    Check(WriteFile(script_js,
                    "globalThis.__bc_script_ran = 6 * 7;\n"
                    "throw new Error(\"script-boom\");\n"),
          "fixture.script_written");
    Check(WriteFile(cycle_a_js,
                    "import { emit } from \"engine:runtime\";\n"
                    "import { bValue } from \"./cycle_b.js\";\n"
                    "export function aValue() { return 1; }\n"
                    "emit(\"cycle\", { a: aValue(), b: bValue });\n"),
          "fixture.cycle_a_written");
    Check(WriteFile(cycle_b_js,
                    "import { aValue } from \"./cycle_a.js\";\n"
                    "export const bValue = 2;\n"
                    "export function probe() { return aValue(); }\n"),
          "fixture.cycle_b_written");

    Check(Compile(qbc_tool, dep_js, dep_qbc), "compile.dep_qbc");
    Check(Compile(qbc_tool, entry_js, entry_qbc), "compile.entry_qbc");
    Check(Compile(qbc_tool, script_js, script_qbc, "-C"), "compile.script_qbc");
    Check(Compile(qbc_tool, cycle_a_js, cycle_a_qbc), "compile.cycle_a_qbc");
    Check(Compile(qbc_tool, cycle_b_js, cycle_b_qbc), "compile.cycle_b_qbc");

    // ① 同一入口：.js 源码 vs .qbc 字节码，事件/返回码逐项一致
    {
        Engine e;
        auto js = e.RunFile(entry_js.string());
        auto bc = e.RunFile(entry_qbc.string());
        Check(js.ok && bc.ok, "roundtrip.ok");
        Check(js.events == bc.events, "roundtrip.events_identical");
        Check(HasEvent(bc, "bc", "\"chained\":43"), "roundtrip.tla_chained");
        Check(HasEvent(bc, "bc", "\"greet\":\"hello qbc\""), "roundtrip.dep_module_executed");
        Check(js.exit_code == bc.exit_code, "roundtrip.exit_code_identical");
    }

    // ①b 循环导入：.js / .qbc 行为一致（字节码反序列化期解析依赖，不得二次 resolve）
    {
        Engine e;
        auto js = e.RunFile(cycle_a_js.string());
        auto bc = e.RunFile(cycle_a_qbc.string());
        Check(js.ok && bc.ok, "cycle.ok");
        Check(js.events == bc.events, "cycle.events_identical");
        Check(HasEvent(bc, "cycle", "\"a\":1,\"b\":2"), "cycle.binding_resolved");
    }

    // ①c 动态 import 显式 .qbc（loader 返回模块 → 链接/求值，不经入口 resolve 分支）
    {
        const fs::path dyn_js = dir / "dynamic.js";
        Check(WriteFile(dyn_js,
                        "import { emit } from \"engine:runtime\";\n"
                        "const mod = await import(\"./dep.qbc\");\n"
                        "emit(\"dyn\", { answer: mod.answer, greet: mod.greet(\"dyn\") });\n"),
              "fixture.dynamic_written");
        Engine e;
        auto r = e.RunFile(dyn_js.string());
        Check(r.ok, "dynamic.ok");
        Check(HasEvent(r, "dyn", "\"answer\":42"), "dynamic.qbc_loaded");
        Check(HasEvent(r, "dyn", "\"greet\":\"hello dyn\""), "dynamic.module_evaluated");
    }

    // ② 交付态依赖解析：.qbc 入口 + 仅 .js 依赖（无 dep.qbc）→ 回退源码仍成功
    {
        fs::path fallback_dir = dir / "fallback";
        fs::create_directories(fallback_dir);
        fs::copy_file(entry_js, fallback_dir / "entry.js", fs::copy_options::overwrite_existing);
        fs::copy_file(dep_js, fallback_dir / "dep.js", fs::copy_options::overwrite_existing);
        fs::copy_file(entry_qbc, fallback_dir / "entry.qbc", fs::copy_options::overwrite_existing);
        Engine e;
        auto r = e.RunFile((fallback_dir / "entry.qbc").string());
        Check(r.ok && HasEvent(r, "bc", "\"answer\":42"), "delivery.js_dependency_fallback");
    }

    // ③ script 字节码（非 module）：JS_EvalFunction 执行并如实上报脚本异常
    {
        Engine e;
        auto r = e.RunFile(script_qbc.string());
        Check(!r.ok && r.error.contains("script-boom"), "script.bytecode_runs_and_reports_error");
    }

    // ④ 版本/完整性拒绝：ABI 不符、payload 损坏、截断——可捕获、不崩、引擎随后可用
    {
        auto good = ReadBytes(entry_qbc);
        Check(good.size() > 32, "reject.fixture_size");

        auto bad_abi = good;
        bad_abi[4] = 0xEF;  // abi_version 低字节 → 与引擎 quickjs-ng 版本不符
        bad_abi[5] = 0xBE;
        const fs::path bad_abi_path = dir / "bad_abi.qbc";
        Check(WriteBytes(bad_abi_path, bad_abi), "reject.bad_abi_written");

        auto bad_sum = good;
        bad_sum.back() ^= 0xFF;  // 长度不变、checksum 不符
        const fs::path bad_sum_path = dir / "bad_sum.qbc";
        Check(WriteBytes(bad_sum_path, bad_sum), "reject.bad_sum_written");

        const fs::path truncated_path = dir / "truncated.qbc";
        Check(WriteBytes(truncated_path, std::span<const std::uint8_t>(good).first(8)),
              "reject.truncated_written");

        Engine e;
        auto r_abi = e.RunFile(bad_abi_path.string());
        Check(!r_abi.ok && r_abi.error.contains("ABI mismatch"), "reject.abi_mismatch");
        auto r_sum = e.RunFile(bad_sum_path.string());
        Check(!r_sum.ok && r_sum.error.contains("checksum mismatch"), "reject.checksum_mismatch");
        auto r_trunc = e.RunFile(truncated_path.string());
        Check(!r_trunc.ok && r_trunc.error.contains("truncated header"), "reject.truncated_header");

        // 损坏字节码失败后引擎仍健康（无残留模块/泄漏，Debug 下 runtime 释放断言把关）
        fs::path catch_js = dir / "catch.js";
        Check(WriteFile(catch_js,
                        "import { emit } from \"engine:runtime\";\n"
                        "try { await import(\"./bad_abi.qbc\"); emit(\"caught\", \"no-error\"); }\n"
                        "catch (err) { emit(\"caught\", String(err)); }\n"),
              "reject.catch_fixture_written");
        auto r_catch = e.RunFile(catch_js.string());
        Check(r_catch.ok, "reject.dynamic_import_catchable_ok");
        Check(HasEvent(r_catch, "caught", "ABI mismatch"), "reject.error_is_catchable");

        auto r_dev = e.EvalModule("import { emit } from \"engine:runtime\"; emit(\"dev_ok\", 1);",
                                  "dev_after_reject");
        Check(r_dev.ok && HasEvent(r_dev, "dev_ok", "1"), "reject.engine_usable_after");
    }

    fs::remove_all(dir, ec);
    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
