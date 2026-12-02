// abort 探针（M13-b）：e2e 用（tests/control_test.py 经 `harness prompt --script` 驱动）。
// 先注册 tools/pre-execute hook，再 await import("./agent.js")。
//
// 剧本：模型发起 Bash（长命令）→ pre-execute 时安排 200ms 后取消**本 run**（经
// control.js 的 currentRunController()，即 hook 侧的取消可达性）→ 引擎 exec 整组
// SIGKILL → Bash 收敛为 {output:"aborted",isError:true} → agent 落完整 tool_result 后
// 以 aborted 事件优雅收尾（不再发下一次模型请求）。
import { emit, exit, setTimeout as later } from "engine:runtime";
import { hooks } from "./hooks.js";
import { HOOK_PRE_EXECUTE } from "./tools.js";
import type { ToolPreDecision, ToolPreExecute } from "./tools.js";
import { currentRunController } from "./control.js";

const ABORT_DELAY_MS = 200; // 与 tests/control_test.py 的「快速取消」断言配套
const r = { abortScheduled: false };

hooks.on<ToolPreExecute, ToolPreDecision | undefined>(HOOK_PRE_EXECUTE, (p, next) => {
  if (p.name === "Bash" && !r.abortScheduled) {
    r.abortScheduled = true;
    later(() => {
      const controller = currentRunController();
      if (controller !== undefined) controller.abort();
    }, ABORT_DELAY_MS);
  }
  return next(); // 放行（既有拦截语义不变）
});

// 完整 agent loop（顶层 main 跑完，含其 exit(0)）后回到这里，发汇总标记。
await import("./agent.js");
emit("abort_probe", r);
exit(0);
