// access_fence_test：SteerExecutionWorld 访问模式二档（sendWithMode 面）headless 回归。
// 纯控制台进程，零 Qt 依赖（execworld_test 同款链接），逐条 PASS/FAIL，任一失败退出
// 码非 0。测试矩阵：
//   1. sandbox（缺省）现状回归：workspace 围栏开——越界读/写/Exec cwd 拒绝（与
//      execworld_test 同口径，保证默认档零行为变化）。
//   2. full（SetFenceEnabled(false)）：读/写/Exec cwd 不再 workspace confinement
//     （OS 权限仍为界——越界写受真实文件系统权限约束，非 OS 沙箱开关）。
//   3. full 模式 Pi 配置写保护根恒守：写族（WriteFile/CreateDir/Remove）/Exec cwd/
//      Spawn cwd/writable_roots 落写保护根仍拒绝（Pi 配置永不写）；读族不再因该根
//      放行（sandbox 下 engine:fs 读拒绝；full 档读族不 confinement）。
//   4. 档位回切：SetFenceEnabled(true) 后越界重新拒绝（toggle 双向生效）。
#include <unistd.h>

#include <cstdio>
#include <expected>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include "execworld/SteerExecutionWorld.h"

namespace fs = std::filesystem;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// mkdtemp 夹具（execworld_test 同款：macOS /tmp → /private/tmp 覆盖 canonicalize 边界）。
static std::string MakeTempDir(const char *prefix) {
    std::string tmpl = std::string("/tmp/") + prefix + "-XXXXXX";
    std::vector<char> buf(tmpl.begin(), tmpl.end());
    buf.push_back('\0');
    const char *dir = mkdtemp(buf.data());
    return dir != nullptr ? std::string(dir) : std::string();
}

static bool WriteRaw(const std::string &path, const std::string &content) {
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << content;
    return static_cast<bool>(out);
}

int main() {
    const std::string root = MakeTempDir("steer-access-ws");
    const std::string outside = MakeTempDir("steer-access-out");
    const std::string ro = MakeTempDir("steer-access-ro");  // Pi 配置目录替身
    Check(!root.empty() && !outside.empty() && !ro.empty(), "fixture.mkdtemp");
    if (root.empty() || outside.empty() || ro.empty()) return 1;
    Check(WriteRaw(root + "/in-ws.txt", "ws"), "fixture.seed_ws");
    Check(WriteRaw(outside + "/out.txt", "out"), "fixture.seed_outside");
    Check(WriteRaw(ro + "/models.json", "{\"providers\":{}}"), "fixture.seed_ro");

    SteerExecutionWorld world(root);
    world.SetWriteProtectedRoots({ro});

    // ---- 1. sandbox（缺省）现状回归：围栏开，默认档零行为变化 ----
    Check(world.FenceEnabled(), "sandbox.default_enabled");
    Check(!world.Confine(outside + "/out.txt").has_value(), "sandbox.deny_confine_outside");
    {
        const auto r = world.ReadFile(outside + "/out.txt");
        Check(!r && r.error().contains("outside workspace"), "sandbox.deny_read_outside");
    }
    Check(!world.WriteFile(outside + "/breach.txt", "x").has_value(), "sandbox.deny_write_outside");
    {
        const auto r = world.Exec("pwd", {.cwd = outside, .writable_roots = {}, .abort_flag = {}});
        Check(!r && r.error().contains("outside workspace"), "sandbox.deny_exec_cwd_outside");
    }
    Check(!world
               .Exec("echo x", {.cwd = {},
                                .writable_roots = std::vector<std::string>{outside},
                                .abort_flag = {}})
               .has_value(),
          "sandbox.deny_writable_roots_outside");
    {
        // 写保护根：不再并入读族放行（sandbox 读按 workspace 围栏拒绝）、写族恒拒。
        const auto r = world.ReadFile(ro + "/models.json");
        Check(!r && r.error().contains("outside workspace"), "sandbox.ro_read_denied");
        Check(!world.WriteFile(ro + "/auth.json", "{}").has_value(), "sandbox.ro_write_denied");
    }

    // ---- 2. full：workspace 围栏关（读/写/Exec cwd 不再 confinement；OS 权限仍为界）----
    world.SetFenceEnabled(false);
    Check(!world.FenceEnabled(), "full.fence_disabled");
    Check(world.Confine(outside + "/out.txt").has_value(), "full.allow_confine_outside");
    {
        const auto r = world.ReadFile(outside + "/out.txt");
        Check(r && *r == "out", "full.allow_read_outside");
    }
    {
        const auto r = world.WriteFile(outside + "/full-write.txt", "full");
        const auto back = world.ReadFile(outside + "/full-write.txt");
        Check(r && back && *back == "full", "full.allow_write_outside");
    }
    Check(world.CreateDir(outside + "/full-dir").has_value(), "full.allow_create_dir_outside");
    Check(world.AbsolutePath(outside + "/out.txt").has_value(), "full.allow_absolute_path_outside");
    {
        const auto r = world.Exec("pwd", {.cwd = outside, .writable_roots = {}, .abort_flag = {}});
        Check(r && r->exit_code == 0 && r->out.contains(fs::path(outside).filename().string()),
              "full.allow_exec_cwd_outside");
    }
    // full：writable_roots 越界校验豁免（本层不再拒绝；OS 层 seatbelt 若可用照常
    // 应用——OS 权限仍为界。合法临时目录作 writable root，两种环境下 exec 均成功）。
    Check(world
              .Exec("echo full-ok", {.cwd = {},
                                     .writable_roots = std::vector<std::string>{outside},
                                     .abort_flag = {}})
              .has_value(),
          "full.allow_writable_roots_outside");
    {
        auto spawned = world.Spawn("true", {.cwd = outside});
        Check(spawned.has_value(), "full.allow_spawn_cwd_outside");
        if (spawned.has_value()) spawned.value()->Kill();
    }
    // workspace 内路径照常可用（full 不改变合法路径的语义）。
    Check(world.ReadFile(root + "/in-ws.txt").has_value(), "full.inside_still_readable");

    // ---- 3. full 模式写保护根恒守（Pi 配置永不写；key/凭据面不受 accessMode 影响）----
    {
        const auto r = world.Confine(ro + "/auth.json");
        Check(!r && r.error().contains("write-protected"), "full.ro_confine_denied");
    }
    Check(!world.WriteFile(ro + "/auth.json", "{}").has_value(), "full.ro_write_denied");
    Check(!world.CreateDir(ro + "/newdir").has_value(), "full.ro_create_dir_denied");
    Check(!world.Remove(ro + "/models.json").has_value(), "full.ro_remove_denied");
    {
        const auto r = world.Exec("true", {.cwd = ro, .writable_roots = {}, .abort_flag = {}});
        Check(!r && r.error().contains("write-protected"), "full.ro_exec_cwd_denied");
    }
    Check(!world
               .Exec("echo x",
                     {.cwd = {}, .writable_roots = std::vector<std::string>{ro}, .abort_flag = {}})
               .has_value(),
          "full.ro_writable_roots_denied");
    {
        auto spawned = world.Spawn("true", {.cwd = ro});
        Check(!spawned.has_value(), "full.ro_spawn_cwd_denied");
    }
    // full 读族不 confinement（写保护根只约束写族；sandbox 读拒绝见 §1）。
    Check(world.ReadFile(ro + "/models.json").has_value(), "full.ro_read_allowed");
    // 兄弟目录不是写保护根（逐分量比较不误命中）：围栏关时与普通界外路径同权——
    // OS 权限为界；只读保护精确限于根自身。
    Check(world.Confine(ro + "-evil/x").has_value(), "full.ro_sibling_outside_ro_allowed");

    // ---- 4. 档位回切：sandbox 重新收口（toggle 双向生效）----
    world.SetFenceEnabled(true);
    Check(world.FenceEnabled(), "toggle.back_to_sandbox");
    Check(!world.Confine(outside + "/out.txt").has_value(), "toggle.deny_confine_outside_again");
    Check(!world.WriteFile(outside + "/breach2.txt", "x").has_value(),
          "toggle.deny_write_outside_again");
    Check(!world.WriteFile(ro + "/auth2.json", "{}").has_value(), "toggle.ro_write_denied_again");
    // sandbox 兄弟前缀不放行（逐分量比较与主围栏同口径，execworld_test 同语义）。
    Check(!world.Confine(ro + "-evil/x").has_value(), "toggle.ro_sibling_prefix_denied");
    // 收尾清理
    std::error_code ec;
    fs::remove_all(root, ec);
    fs::remove_all(outside, ec);
    fs::remove_all(ro, ec);

    if (g_fail != 0) std::printf("%d FAILED\n", g_fail);
    return g_fail == 0 ? 0 : 1;
}
