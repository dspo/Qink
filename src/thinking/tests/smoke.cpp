// 工具链冒烟：验证 quickjs-ng + libuv 可链接、可运行（architecture.md §16）。
#include "quickjs.h"
#include "uv.h"

#include <cstdio>

int main() {
    JSRuntime* rt = JS_NewRuntime();
    JSContext* ctx = JS_NewContext(rt);
    JSValue v = JS_Eval(ctx, "1+2", 3, "<smoke>", JS_EVAL_TYPE_GLOBAL);
    int r = 0;
    JS_ToInt32(ctx, &r, v);
    JS_FreeValue(ctx, v);

    uv_loop_t loop;
    uv_loop_init(&loop);
    uv_run(&loop, UV_RUN_NOWAIT);
    uv_loop_close(&loop);

    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    std::printf("smoke ok: 1+2=%d, quickjs-ng + libuv linked\n", r);
    return r == 3 ? 0 : 1;
}
