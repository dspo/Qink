// dispatch abort 探针（P0a）：e2e 用（tests/dispatch_test.py 剧本二，mock SSE 全链路）。
// 宿主 abort 命令经 control dispatcher → RunScope.abort()（复用既有取消作用域，不直插
// loop），验证 dispatcher 路径的取消与既有 abort 守卫等价：loop 落完整 tool_result 后
// 以 aborted 事件优雅收尾（不再发下一次模型请求）。
//
// 剧本（与 abort_probe 同构，但取消命令走 dispatcher）：模型发起 Bash（长命令）→
// pre-execute 时安排 200ms 后经 handleCommand({cmd:"abort",reason:"user_cancel"}) 取消
// 本 run → 引擎 exec 整组 SIGKILL → Bash 收敛为 {output:"aborted",isError:true} →
// aborted 事件恰一次。
import { emit, exit, setTimeout as later } from "engine:runtime";
import { onCommand } from "engine:host";
import { hooks } from "./hooks.js";
import { HOOK_PRE_EXECUTE } from "./tools.js";
import type { ToolPreDecision, ToolPreExecute } from "./tools.js";
import { handleCommand } from "./dispatch.js";

// 与 tests/dispatch_test.py 的「快速取消」断言配套（同 abort_probe 的 200ms）。
const ABORT_DELAY_MS = 200;

const r = { abortDispatched: false, hostCommands: 0 };

onCommand((json) => {
  r.hostCommands++;
  handleCommand(json);
});

hooks.on<ToolPreExecute, ToolPreDecision | undefined>(HOOK_PRE_EXECUTE, (p, next) => {
  if (p.name === "Bash" && !r.abortDispatched) {
    r.abortDispatched = true;
    later(() => {
      handleCommand(JSON.stringify({ cmd: "abort", reason: "user_cancel" }));
    }, ABORT_DELAY_MS);
  }
  return next(); // 放行（既有拦截语义不变）
});

// 完整 agent loop（顶层 main 跑完，含其 exit(0)）后回到这里，发汇总标记。
await import("./agent.js");
emit("dispatch_abort_probe", r);
exit(0);
