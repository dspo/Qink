// M1-a 验收：JSONL IO 原语（headless）。重点：并发追加不撕裂（flock 原子性）、
// append+read 回环、writeAtomic 精确字节与整体替换、缺文件读为空、存在性。
#include "harness/io/jsonl.h"

#include <unistd.h>  // mkdtemp（macOS SDK 不经 <stdlib.h> 暴露）

#include <atomic>
#include <cstdio>
#include <filesystem>
#include <format>
#include <fstream>
#include <iterator>
#include <set>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using harness::jsonl::Append;
using harness::jsonl::Exists;
using harness::jsonl::Read;
using harness::jsonl::WriteAtomic;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// 唯一临时目录（mkdtemp），用完整体回收
static std::string MakeTempDir() {
    std::string tmpl = (fs::temp_directory_path() / "jsonl-test-XXXXXX").string();
    std::vector<char> buf(tmpl.begin(), tmpl.end());
    buf.push_back('\0');
    const char *d = ::mkdtemp(buf.data());
    return d != nullptr ? std::string(d) : std::string();
}

static std::string ReadRaw(const std::string &path) {
    std::ifstream f(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
}

// 形如 t<i>:seq<j>：t + 数字 + ":seq" + 数字（撕行/混行立刻现形）
static bool IsTagged(std::string_view s) {
    if (s.empty() || s[0] != 't') return false;
    size_t p = 1;
    while (p < s.size() && s[p] >= '0' && s[p] <= '9') ++p;
    if (p == 1 || s.compare(p, 4, ":seq") != 0) return false;
    p += 4;
    size_t q = p;
    while (q < s.size() && s[q] >= '0' && s[q] <= '9') ++q;
    return q == s.size() && q > p;
}

int main() {
    const std::string dir = MakeTempDir();
    if (dir.empty()) {
        std::printf("FAIL jsonl.tempdir\n");
        return 1;
    }
    const std::string path = (fs::path(dir) / "a.jsonl").string();

    // append + read 回环：多行精确还原，无撕裂/丢行
    Check(Append(path, "{\"k\":1}").has_value(), "jsonl.append.ok");
    Check(Append(path, "line2").has_value(), "jsonl.append.second");
    Check(Append(path, "中文行").has_value(), "jsonl.append.utf8");
    auto lines = Read(path);
    Check(lines.has_value() && lines->size() == 3, "jsonl.roundtrip.count");
    Check(lines.has_value() && (*lines)[0] == "{\"k\":1}" && (*lines)[1] == "line2" &&
              (*lines)[2] == "中文行",
          "jsonl.roundtrip.content");
    Check(ReadRaw(path) == "{\"k\":1}\nline2\n中文行\n", "jsonl.raw_bytes");

    // 缺文件读 → 空向量（非错误）
    const std::string missing = (fs::path(dir) / "nope.jsonl").string();
    auto absent = Read(missing);
    Check(absent.has_value() && absent->empty(), "jsonl.read.missing_empty");

    // exists
    Check(Exists(path), "jsonl.exists.true");
    Check(!Exists(missing), "jsonl.exists.false");

    // writeAtomic：精确字节 + 二次写入整体替换
    const std::string wpath = (fs::path(dir) / "w.jsonl").string();
    Check(WriteAtomic(wpath, std::string_view("abc\ndef\n")).has_value(), "jsonl.write.ok");
    Check(ReadRaw(wpath) == "abc\ndef\n", "jsonl.write.bytes");
    auto wlines = Read(wpath);
    Check(
        wlines.has_value() && wlines->size() == 2 && (*wlines)[0] == "abc" && (*wlines)[1] == "def",
        "jsonl.write.readback");
    Check(WriteAtomic(wpath, std::string_view("z")).has_value(), "jsonl.write.replace");
    Check(ReadRaw(wpath) == "z", "jsonl.write.replace_bytes");
    wlines = Read(wpath);
    Check(wlines.has_value() && wlines->size() == 1 && (*wlines)[0] == "z",
          "jsonl.write.replace_readback");

    // 并发追加：8 线程 × 200 行，全量还原 + 标签唯一（flock 原子性）
    constexpr int kThreads = 8;
    constexpr int kPerThread = 200;
    const std::string cpath = (fs::path(dir) / "concurrent.jsonl").string();
    std::set<std::string> expect;
    for (int t = 0; t < kThreads; ++t)
        for (int s = 0; s < kPerThread; ++s) expect.insert(std::format("t{}:seq{}", t, s));
    std::atomic<int> append_failures{0};
    {
        std::vector<std::jthread> workers;
        workers.reserve(kThreads);
        for (int t = 0; t < kThreads; ++t) {
            workers.emplace_back([&, t] {
                for (int s = 0; s < kPerThread; ++s)
                    if (!Append(cpath, std::format("t{}:seq{}", t, s)).has_value())
                        append_failures.fetch_add(1);
            });
        }
    }  // jthread 析构自动 join
    auto clines = Read(cpath);
    std::set<std::string> got;
    bool all_tagged = true;
    if (clines) {
        for (const auto &l : *clines) {
            if (!IsTagged(l)) all_tagged = false;
            got.insert(l);
        }
    }
    Check(append_failures.load() == 0, "jsonl.concurrent.no_append_errors");
    Check(clines.has_value() && clines->size() == std::size_t{kThreads} * kPerThread,
          "jsonl.concurrent.count_1600");
    Check(all_tagged, "jsonl.concurrent.intact_lines");
    Check(got == expect, "jsonl.concurrent.unique_tags");

    fs::remove_all(dir);
    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}
