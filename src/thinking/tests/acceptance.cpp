// P0 验收测试（headless，逐条 PASS/FAIL，退出码非 0 即失败）。architecture.md §12 P0。
// 四项核心验收：①await sleep 微任务排空无泄漏 ②intrinsic 冒烟 ③Rejection Tracker ④延迟销毁。
#include <algorithm>
#include <cstdio>
#include <string>

#include "harness/harness.h"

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

int main() {
    using harness::Engine;

    // ① await sleep + 微任务排空：链式 await 时序正确推进到 x=3
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { sleep, emit } from "engine:runtime";
            let x = 0;
            await sleep(5);
            x = 1;
            await Promise.resolve();
            x = 2;
            await sleep(5);
            x = 3;
            emit("result", x);
        )JS",
                              "sleep_drain");
        Check(r.ok, "sleep_drain.ok");
        Check(HasEvent(r, "result", "3"), "sleep_drain.x_eq_3");
        Check(e.worker()->unhandled_rejections.load() == 0, "sleep_drain.no_rejection");
    }

    // ① 泄漏守卫：300 轮 await sleep(0)+Promise，对象数有界、会话已销毁
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { sleep } from "engine:runtime";
            for (let i = 0; i < 300; i++) { await sleep(0); await Promise.resolve(); }
        )JS",
                              "leak");
        JSMemoryUsage mu{};
        JS_ComputeMemoryUsage(e.worker()->runtime(), &mu);
        Check(r.ok, "leak.ok");
        Check(mu.obj_count < 5000, "leak.obj_count_bounded");
        Check(mu.malloc_count < 20000, "leak.malloc_count_bounded");
    }

    // ② intrinsic 冒烟：正则字面量 / Map/Set for..of / async generator / BigInt / eval 已移除
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { emit } from "engine:runtime";
            const re = /abc/;
            const m = new Map([["k", 1]]);
            const s = new Set([1, 2]);
            let sum = 0; for (const v of s) sum += v;
            let mv = 0; for (const [, v] of m) mv += v;
            async function* gen() { yield 1; yield 2; }
            let g = 0; for await (const v of gen()) g += v;
            const big = 2n ** 64n;
            emit("result", { re: re.test("xabcx"), sum, mv, g, big: big.toString(), hasEval: typeof eval });
        )JS",
                              "intrinsic");
        Check(r.ok, "intrinsic.ok");
        Check(HasEvent(r, "result", "\"re\":true"), "intrinsic.regexp");
        Check(HasEvent(r, "result", "\"sum\":3"), "intrinsic.set_iter");
        Check(HasEvent(r, "result", "\"mv\":1"), "intrinsic.map_iter");
        Check(HasEvent(r, "result", "\"g\":3"), "intrinsic.async_gen");
        Check(HasEvent(r, "result", "\"hasEval\":\"undefined\""), "intrinsic.eval_removed");
    }

    // ③ Rejection Tracker：未捕获拒绝被全局计数
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { sleep, emit } from "engine:runtime";
            Promise.reject(new Error("boom"));
            await sleep(5);
            emit("done", 1);
        )JS",
                              "rejection");
        Check(r.ok, "rejection.ok");
        Check(e.worker()->unhandled_rejections.load() >= 1, "rejection.tracked");
    }

    // ④ 延迟销毁：exit() 后 ctx 仍存活，可继续异步工作，drain 点才释放
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { sleep, emit, exit } from "engine:runtime";
            let x = 0;
            await sleep(5);
            exit(0);            // DRAINING（延迟销毁，非立即释放）
            x = 1;
            await sleep(5);     // pending>0 挡住销毁，ctx 必须存活
            x = 2;
            emit("result", x);  // 证明 exit 后异步续体仍在活 ctx 上执行
        )JS",
                              "deferred_destroy");
        Check(r.ok, "deferred_destroy.ok");
        Check(HasEvent(r, "result", "2"), "deferred_destroy.ctx_survived_exit");
    }

    // 中断熔断：死循环被 InterruptHandler 终止
    {
        Engine e;
        e.worker()->interrupt_sla_ms = 50;
        auto r = e.EvalModule("while (true) {}", "deadloop");
        Check(!r.ok, "interrupt.failed_as_expected");
        Check(r.error.contains("interrupt"), "interrupt.error_message");
    }

    // engine:state KV
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { set, get } from "engine:state";
            import { emit } from "engine:runtime";
            set("ns", "k", "hello");
            emit("result", get("ns", "k"));
        )JS",
                              "state");
        Check(r.ok, "state.ok");
        Check(HasEvent(r, "result", "hello"), "state.roundtrip");
    }

    // setTimeout 回调调度
    {
        Engine e;
        auto r = e.EvalModule(R"JS(
            import { setTimeout, sleep, emit } from "engine:runtime";
            let x = 0;
            setTimeout(() => { x = 1; emit("cb", x); }, 5);
            await sleep(20);
            emit("result", x);
        )JS",
                              "setTimeout");
        Check(r.ok, "setTimeout.ok");
        Check(HasEvent(r, "cb", "1"), "setTimeout.callback_fired");
        Check(HasEvent(r, "result", "1"), "setTimeout.result");
    }

    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
