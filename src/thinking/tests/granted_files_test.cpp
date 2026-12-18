// 会话级宿主授予文件（GrantedFile / engine:granted 独立能力面）headless 回归。
// 覆盖矩阵（任务规格逐条）：
//  - NormalizeGrantedFiles：canonicalize、现存目录授予丢弃、坏路径丢弃、同路径矛盾
//    ro 胜出；
//  - LocalExecutionWorld 授予矩阵：ReadGrantedFile 允许 ro/rw、有表时未授予拒绝（无表=直通）；
//    WriteGrantedFile rw 成功 + 0600 + 无临时残留、ro 写拒、未授予拒绝；既有
//    ReadFile/WriteFile 语义不变；空授予清除；线程隔离；
//  - 会话下发三路径（inline EvalModule / 交互 StartSession / 池 worker_count=1）：
//    SessionOptions::granted_files 到达 active world（JS 侧 engine:granted 读写 +
//    0600），无授予会话在同一 worker 线程写回 fail-closed（授予随会话边界清除）。
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "harness/exec_world_local.h"
#include "harness/harness.h"
#include "harness/io/fs_ops.h"

namespace fs = std::filesystem;
using harness::Engine;
using harness::GrantedFile;
using harness::LocalExecutionWorld;
using harness::SessionOptions;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static std::string MakeTempDir(const char *prefix) {
    std::string tmpl = std::string("/tmp/") + prefix + "-XXXXXX";
    std::vector<char> buf(tmpl.begin(), tmpl.end());
    buf.push_back('\0');
    const char *dir = ::mkdtemp(buf.data());
    return dir != nullptr ? std::string(dir) : std::string();
}

static bool WriteRaw(const std::string &path, const std::string &content) {
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << content;
    return static_cast<bool>(out);
}

static bool ReadRaw(const std::string &path, std::string *out) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    out->assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
    return static_cast<bool>(in) || in.eof();
}

struct StatInfo {
    ino_t ino = 0;
    mode_t mode = 0;
};
static std::optional<StatInfo> StatOf(const std::string &path) {
    struct ::stat st{};
    if (::stat(path.c_str(), &st) != 0) return std::nullopt;
    return StatInfo{.ino = st.st_ino, .mode = static_cast<mode_t>(st.st_mode & ~S_IFMT)};
}

static bool HasEvent(const harness::RunResult &r, const std::string &type,
                     const std::string &substr) {
    return std::ranges::any_of(r.events, [&](const auto &event) {
        return event.first == type && event.second.contains(substr);
    });
}

static bool HasTempLeftover(const std::string &dir) {
    return std::ranges::any_of(fs::directory_iterator(dir), [](const fs::directory_entry &entry) {
        return entry.path().filename().string().starts_with("jsonl-");
    });
}

int main() {
    // ---- 夹具：ro.json（只读授予）/ rw.json（读写授予）/ ungranted.txt / dirA/ ----
    const std::string dir = MakeTempDir("tjs-granted-fixture");
    Check(!dir.empty(), "fixture.mkdtemp");
    if (dir.empty()) return 1;
    const std::string ro = dir + "/ro.json";
    const std::string rw = dir + "/rw.json";
    const std::string plain = dir + "/ungranted.txt";
    const std::string subdir = dir + "/dirA";
    Check(WriteRaw(ro, "ro-secret"), "fixture.seed_ro");
    Check(WriteRaw(rw, "old"), "fixture.seed_rw");
    Check(WriteRaw(plain, "p"), "fixture.seed_plain");
    (void)fs::create_directory(subdir);

    // ---- ① NormalizeGrantedFiles：canonicalize / 目录丢弃 / 坏路径丢弃 / 矛盾 ro 胜出 ----
    {
        // 坏路径：'~' 展开失败（HOME 缺失）→ 该项丢弃（少放行 fail-closed）
        const char *old_home = std::getenv("HOME");
        const std::string saved_home = old_home != nullptr ? old_home : "";
        const bool had_home = old_home != nullptr;
        (void)::unsetenv("HOME");
        const auto bad =
            harness::NormalizeGrantedFiles({{"~/granted-bad.json", GrantedFile::Mode::kReadWrite}});
        if (had_home) (void)::setenv("HOME", saved_home.c_str(), 1);
        Check(bad.empty(), "normalize.bad_path_dropped");
    }
    {
        const auto norm = harness::NormalizeGrantedFiles({
            {ro, GrantedFile::Mode::kReadOnly},
            {subdir, GrantedFile::Mode::kReadWrite},                 // 目录 → 丢弃
            {dir + "/no-such.json", GrantedFile::Mode::kReadWrite},  // 不存在文件 → 保留
            {rw, GrantedFile::Mode::kReadWrite},
            {rw, GrantedFile::Mode::kReadOnly},  // 同路径 rw→ro：ro 胜出
            {plain, GrantedFile::Mode::kReadOnly},
            {plain, GrantedFile::Mode::kReadWrite},  // 同路径 ro→rw：ro 仍胜出
        });
        std::error_code ec;
        const std::string canon_ro = fs::weakly_canonical(ro, ec).string();
        Check(norm.size() == 4, "normalize.size");  // ro/rw/no-such/plain
        Check(norm.contains(canon_ro) && norm.at(canon_ro) == GrantedFile::Mode::kReadOnly,
              "normalize.ro_canonicalized");
        const std::string canon_rw = fs::weakly_canonical(rw, ec).string();
        Check(norm.contains(canon_rw) && norm.at(canon_rw) == GrantedFile::Mode::kReadOnly,
              "normalize.conflict_ro_wins");
        const std::string canon_plain = fs::weakly_canonical(plain, ec).string();
        Check(norm.contains(canon_plain) && norm.at(canon_plain) == GrantedFile::Mode::kReadOnly,
              "normalize.conflict_ro_wins_reverse_order");
        const std::string canon_missing = fs::weakly_canonical(dir + "/no-such.json", ec).string();
        Check(
            norm.contains(canon_missing) && norm.at(canon_missing) == GrantedFile::Mode::kReadWrite,
            "normalize.missing_file_kept");
        Check(!norm.contains(fs::weakly_canonical(subdir, ec).string()),
              "normalize.directory_dropped");
    }

    // ---- ② LocalExecutionWorld 授予矩阵（授予与操作同测试线程）----
    const auto world = std::make_shared<LocalExecutionWorld>();
    world->SetGrantedFiles({
        {ro, GrantedFile::Mode::kReadOnly},
        {rw, GrantedFile::Mode::kReadWrite},
    });
    {
        const auto ro_text = world->ReadGrantedFile(ro);
        Check(ro_text && *ro_text == "ro-secret", "local.read_granted_ro_allowed");
        const auto rw_text = world->ReadGrantedFile(rw);
        Check(rw_text && *rw_text == "old", "local.read_granted_rw_allowed");
        const auto ungranted = world->ReadGrantedFile(plain);
        Check(!ungranted && ungranted.error().contains("not host-granted"),
              "local.read_ungranted_denied");
        // rw 写：原子替换（inode 变化）+ 落盘 0600 + 无临时残留
        const auto old_stat = StatOf(rw);
        const auto write = world->WriteGrantedFile(rw, "new");
        const auto new_stat = StatOf(rw);
        const auto text2 = world->ReadGrantedFile(rw);
        Check(write.has_value(), "local.write_granted_rw_allowed");
        Check(text2 && *text2 == "new", "local.write_granted_rw_readback");
        Check(old_stat && new_stat && old_stat->ino != new_stat->ino,
              "local.write_granted_atomic_replace");
        Check(new_stat && new_stat->mode == 0600, "local.write_granted_mode_0600");
        Check(!HasTempLeftover(dir), "local.write_granted_no_temp_leftover");
        // ro 写拒，内容原样；未授予写拒绝
        const auto wro = world->WriteGrantedFile(ro, "x");
        Check(!wro && wro.error().contains("read-only"), "local.write_granted_ro_denied");
        std::string ro_content;
        Check(ReadRaw(ro, &ro_content) && ro_content == "ro-secret", "local.ro_content_kept");
        const auto wun = world->WriteGrantedFile(plain, "x");
        Check(!wun && wun.error().contains("not host-granted"), "local.write_ungranted_denied");
        // 既有 ReadFile/WriteFile 语义不变（Local provider 无围栏）
        Check(world->WriteFile(plain, "p2").has_value(), "local.plain_write_unchanged");
        const auto plain_read = world->ReadFile(plain);
        Check(plain_read && *plain_read == "p2", "local.plain_read_unchanged");
        // rw 授予不存在的路径 → 父目录自动创建 + 0600
        const std::string created = dir + "/newdir/created.json";
        world->SetGrantedFiles({{created, GrantedFile::Mode::kReadWrite}});
        const auto cw = world->WriteGrantedFile(created, "{}");
        const auto cstat = StatOf(created);
        Check(cw.has_value(), "local.rw_creates_missing_file");
        Check(cstat && cstat->mode == 0600, "local.rw_new_file_mode_0600");
    }

    // ---- ③ 写失败不留半文件：父目录不可写 → mkstemp 失败，目标原样、无临时残留 ----
    {
        world->SetGrantedFiles({{rw, GrantedFile::Mode::kReadWrite}});
        Check(world->WriteGrantedFile(rw, "intact").has_value(), "writefail.seed");
        (void)::chmod(dir.c_str(), 0500);
        const auto w = world->WriteGrantedFile(rw, "must-not-land");
        (void)::chmod(dir.c_str(), 0700);
        Check(!w.has_value(), "writefail.write_rejected");
        std::string got;
        Check(ReadRaw(rw, &got) && got == "intact", "writefail.target_kept_original");
        Check(!HasTempLeftover(dir), "writefail.no_temp_leftover");
    }

    // ---- ④ 空授予清除：Local world 无授予表 = 无围栏世界直通（与 engine:fs 一致）----
    {
        world->SetGrantedFiles({});
        const auto r = world->ReadGrantedFile(ro);
        Check(r && *r == "ro-secret", "empty_grant.local_read_passthrough");
        const auto w = world->WriteGrantedFile(rw, "local-plain");
        Check(w.has_value(), "empty_grant.local_write_passthrough");
    }

    // ---- ⑤ 线程隔离：授予表按调用线程键控 ----
    {
        world->SetGrantedFiles(
            {{ro, GrantedFile::Mode::kReadOnly}, {rw, GrantedFile::Mode::kReadWrite}});
        std::atomic<bool> other_no_grant_denied{false};  // Local：无表直通
        std::atomic<bool> other_own_grant_ok{false};
        std::atomic<bool> other_ro_write_denied{false};
        std::atomic<bool> other_replaced_denied{false};
        std::thread other([&] {
            // Local world：无授予表 = 直通（与 engine:fs 一致；本线程现在无表）
            const auto no_grant = world->ReadGrantedFile(ro);
            other_no_grant_denied = no_grant.has_value();
            world->SetGrantedFiles({{ro, GrantedFile::Mode::kReadOnly}});
            const auto ro_text = world->ReadGrantedFile(ro);
            other_own_grant_ok = ro_text && *ro_text == "ro-secret";
            const auto wro = world->WriteGrantedFile(ro, "x");
            other_ro_write_denied = !wro && wro.error().contains("read-only");
            const auto rw_text = world->ReadGrantedFile(rw);
            other_replaced_denied = !rw_text && rw_text.error().contains("not host-granted");
            world->SetGrantedFiles({});
        });
        other.join();
        Check(other_no_grant_denied.load(), "thread.other_thread_no_table_passthrough");
        Check(other_own_grant_ok.load(), "thread.other_thread_grant_works");
        Check(other_ro_write_denied.load(), "thread.other_thread_ro_write_denied");
        Check(other_replaced_denied.load(), "thread.other_thread_grant_replaces");
        // 另一线程的 SetGrantedFiles({}) 不清本线程授予
        const auto main_rw = world->ReadGrantedFile(rw);
        Check(main_rw.has_value(), "thread.main_grant_unaffected");
        world->SetGrantedFiles({});
    }

    // ---- ⑥ 会话下发（inline EvalModule）：engine:granted 读写 + 0600 + 原子替换 ----
    {
        Check(WriteRaw(rw, "old-inline"), "session.seed_rw");
        Check(WriteRaw(ro, "ro-secret"), "session.seed_ro");
        const auto stat0 = StatOf(rw);
        SessionOptions options;
        options.granted_files = {{rw, GrantedFile::Mode::kReadWrite},
                                 {ro, GrantedFile::Mode::kReadOnly}};
        Engine e;
        const auto r =
            e.EvalModule(R"JS(
            import { read, write } from "engine:granted";
            import { emit } from "engine:runtime";
            const roText = read(globalThis.__config.ro);
            write(globalThis.__config.rw, "from-js");
            let ungrantedRead = "";
            try { read(globalThis.__config.plain); } catch (err) { ungrantedRead = String(err.message); }
            let roWrite = "";
            try { write(globalThis.__config.ro, "x"); } catch (err) { roWrite = String(err.message); }
            emit("result", { roText, ungrantedRead, roWrite });
        )JS",
                         "granted_inline", {{"ro", ro}, {"rw", rw}, {"plain", plain}}, {}, options);
        const auto stat1 = StatOf(rw);
        Check(r.ok, "session.inline_eval_ok");
        Check(HasEvent(r, "result", "ro-secret"), "session.inline_ro_read");
        Check(HasEvent(r, "result", "not host-granted"), "session.inline_ungranted_denied");
        Check(HasEvent(r, "result", "read-only"), "session.inline_ro_write_denied");
        Check(stat0 && stat1 && stat0->ino != stat1->ino, "session.inline_write_atomic");
        Check(stat1 && stat1->mode == 0600, "session.inline_write_mode_0600");
        std::string got;
        Check(ReadRaw(rw, &got) && got == "from-js", "session.inline_write_content");
    }

    // ---- ⑦ 无授予会话 = 清除（Local：回无表直通；Strict 语义见 execworld_test）----
    {
        Engine e;
        const auto r = e.EvalModule(R"JS(
            import { read, write } from "engine:granted";
            import { emit } from "engine:runtime";
            const text = read(globalThis.__config.ro);
            write(globalThis.__config.rw, "plain-js");
            emit("result", { text });
        )JS",
                                    "granted_cleared", {{"ro", ro}, {"rw", rw}});
        Check(r.ok, "session.cleared_eval_ok");
        Check(HasEvent(r, "result", "ro-secret"), "session.cleared_local_passthrough_read");
        std::string got;
        Check(ReadRaw(rw, &got) && got == "plain-js", "session.cleared_local_passthrough_write");
    }

    // ---- ⑧ 会话下发（交互 StartSession）：会话专属 worker 线程授予生效 ----
    {
        Check(WriteRaw(rw, "old-entry"), "entry.seed");
        SessionOptions options;
        options.granted_files = {{rw, GrantedFile::Mode::kReadWrite},
                                 {ro, GrantedFile::Mode::kReadOnly}};
        Engine e;
        harness::SessionHandle *h =
            e.StartSession(R"JS(
            import { read, write } from "engine:granted";
            const roText = read(globalThis.__config.ro);
            write(globalThis.__config.rw, "from-entry:" + roText);
            "settled";
        )JS",
                           "granted_entry", {{"rw", rw}, {"ro", ro}}, options);
        Check(h != nullptr, "entry.handle");
        if (h != nullptr) {
            Check(h->Wait(std::chrono::milliseconds(5000)), "entry.settled");
            const auto st = StatOf(rw);
            Check(st && st->mode == 0600, "entry.write_mode_0600");
            std::string got;
            Check(ReadRaw(rw, &got) && got == "from-entry:ro-secret", "entry.write_content");
        }
    }

    // ---- ⑨ 会话下发（池 worker_count=1）：池 worker 线程授予生效 + 后续会话清除 ----
    {
        Check(WriteRaw(rw, "old-pool"), "pool.seed");
        SessionOptions options;
        options.granted_files = {{rw, GrantedFile::Mode::kReadWrite},
                                 {ro, GrantedFile::Mode::kReadOnly}};
        harness::EngineOptions engine_options;
        engine_options.worker_count = 1;
        Engine e(engine_options);
        const auto r =
            e.EvalModule(R"JS(
            import { read, write } from "engine:granted";
            import { emit } from "engine:runtime";
            const roText = read(globalThis.__config.ro);
            write(globalThis.__config.rw, "from-pool");
            emit("result", { roText });
        )JS",
                         "granted_pool", {{"rw", rw}, {"ro", ro}}, "granted-pool-sid", options);
        const auto st = StatOf(rw);
        Check(r.ok, "pool.eval_ok");
        Check(HasEvent(r, "result", "ro-secret"), "pool.read_granted_ok");
        Check(st && st->mode == 0600, "pool.write_mode_0600");
        std::string got;
        Check(ReadRaw(rw, &got) && got == "from-pool", "pool.write_content");
        const auto r2 = e.EvalModule(R"JS(
            import { read } from "engine:granted";
            import { emit } from "engine:runtime";
            const text = read(globalThis.__config.rw);
            emit("result", { text });
        )JS",
                                     "granted_pool_cleared", {{"rw", rw}}, "granted-pool-sid",
                                     SessionOptions{});
        Check(r2.ok, "pool.cleared_eval_ok");
        Check(HasEvent(r2, "result", "from-pool"), "pool.cleared_local_passthrough");
    }

    // 清理夹具
    (void)::chmod(dir.c_str(), 0700);
    std::error_code ec;
    fs::remove_all(dir, ec);

    if (g_fail != 0) std::printf("%d FAILED\n", g_fail);
    return g_fail == 0 ? 0 : 1;
}