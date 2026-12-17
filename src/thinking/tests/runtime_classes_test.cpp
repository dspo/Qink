// QuickJS class id per-runtime 注册表验收：
// class id 是 per-runtime 分配的索引，不是进程全局常量；不同 runtime 独立分配、
// 同 runtime 重复注册幂等、未绑定 RuntimeClassIds 的 runtime 安全返回 0。
#include <cstdio>

#include "harness/harness.h"
#include "quickjs.h"

namespace {

int g_fail = 0;
void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

}  // namespace

int main() {
    JSRuntime *rt1 = JS_NewRuntime();
    JSRuntime *rt2 = JS_NewRuntime();
    auto *c1 = new harness::RuntimeClassIds();
    auto *c2 = new harness::RuntimeClassIds();
    JS_SetRuntimeOpaque(rt1, c1);
    JS_SetRuntimeOpaque(rt2, c2);

    JSClassDef def{};
    def.class_name = "ProbeClass";

    // rt1 正常注册。
    const JSClassID id1 =
        harness::RegisterRuntimeClass(rt1, harness::HarnessClassSlot::LlmStream, &def);

    // rt2 先分配一个 runtime-local 类（旧 static once_flag 模式会让 rt2 的分配器撞号）。
    JSClassID rt2_extra = 0;
    JS_NewClassID(rt2, &rt2_extra);
    JSClassDef extra_def{};
    extra_def.class_name = "Rt2LocalExtra";
    const int extra_rc = JS_NewClass(rt2, rt2_extra, &extra_def);

    const JSClassID id2 =
        harness::RegisterRuntimeClass(rt2, harness::HarnessClassSlot::LlmStream, &def);

    Check(id1 != 0 && id2 != 0 && extra_rc == 0, "per_runtime_ids_allocated");
    Check(id1 != id2, "per_runtime_ids_distinct_after_local_extra");
    Check(harness::RuntimeClassId(rt1, harness::HarnessClassSlot::LlmStream) == id1 &&
              harness::RuntimeClassId(rt2, harness::HarnessClassSlot::LlmStream) == id2,
          "lookup_returns_runtime_local_id");
    Check(harness::RegisterRuntimeClass(rt1, harness::HarnessClassSlot::LlmStream, &def) == id1,
          "register_idempotent");
    Check(harness::RuntimeClassId(rt1, harness::HarnessClassSlot::Spawn) == 0,
          "unregistered_slot_zero");

    // 未绑定 class 表的 runtime：安全返回 0，不崩溃。
    JSRuntime *rt3 = JS_NewRuntime();
    Check(harness::RegisterRuntimeClass(rt3, harness::HarnessClassSlot::LlmStream, &def) == 0 &&
              harness::RuntimeClassId(rt3, harness::HarnessClassSlot::LlmStream) == 0,
          "unbound_runtime_safe_zero");
    JS_FreeRuntime(rt3);

    JS_FreeRuntime(rt1);
    JS_FreeRuntime(rt2);
    delete c1;
    delete c2;

    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}