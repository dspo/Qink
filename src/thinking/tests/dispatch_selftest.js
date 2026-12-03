// 宿主控制命令分发自测（P0a）：dispatch.handleCommand → 既有 steering/follow-up
// 双队列与 RunScope（不新造队列、不直插安全边界）。经 `harness run` 执行
// （ctest dispatcher）；结果以 {"kind":"selftest","suite":"dispatcher",...} raw JSON
// 写 stdout，失败抛错（非零退出）。
import { exit, print } from "engine:runtime";
import { createRunScope, currentRunScope, setCurrentRunScope } from "../business/control.js";
import { handleCommand, parseCommand } from "../business/dispatch.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 0. 命令解析：畸形输入拒绝，不抛异常 ----

check("parse_bad_json_null", parseCommand("{not json") === null);
check("parse_non_object_null", parseCommand("42") === null);
check("parse_missing_cmd_null", parseCommand('{"text":"hi"}') === null);
check("parse_ok", parseCommand('{"cmd":"steer","text":"a"}')?.cmd === "steer");
check("dispatch_bad_json_rejected", handleCommand("[[[").ok === false);
check("dispatch_unknown_cmd_rejected", handleCommand('{"cmd":"explode"}').ok === false);
check("dispatch_missing_text_rejected", handleCommand('{"cmd":"steer"}').ok === false);

// ---- 1. 空闲态（无活动 run）：user_message/follow_up 开新 turn；steer 拒绝 ----

check("idle_scope_absent", currentRunScope() === undefined);
let started = null;
const idleRoutes = { startTurn: (text) => (started = text) };
const idleUser = handleCommand('{"cmd":"user_message","text":"turn-one"}', idleRoutes);
check("idle_user_message_starts_turn", idleUser.ok === true && idleUser.queued === "turn_start");
check("idle_user_message_passes_text", started === "turn-one");
started = null;
const idleFollow = handleCommand('{"cmd":"follow_up","text":"as-new-turn"}', idleRoutes);
check("idle_follow_up_starts_turn", idleFollow.queued === "turn_start" && started === "as-new-turn");
const idleNoHook = handleCommand('{"cmd":"user_message","text":"x"}');
check("idle_user_message_no_hook_rejected", idleNoHook.ok === false);
const idleSteer = handleCommand('{"cmd":"steer","text":"mid-run"}', idleRoutes);
check("idle_steer_rejected", idleSteer.ok === false && idleSteer.error === "idle_no_run");
check("idle_steer_never_starts_turn", started === "as-new-turn"); // 未触发 startTurn（保持上一次值）

// ---- 2. 运行态：入队复用 RunScope.pending（同一队列实例，不新造） ----

const scope = createRunScope();
setCurrentRunScope(scope);
const rSteer1 = handleCommand('{"cmd":"steer","text":"steer-1"}');
const rSteer2 = handleCommand('{"cmd":"steer","text":"steer-2"}');
check(
  "running_steer_enqueued",
  rSteer1.ok === true && rSteer1.queued === "steering" && rSteer2.queued === "steering",
);
check("running_steer_queue_count", scope.pending.steeringCount === 2);
const drainedSteer = scope.pending.drainSteering(); // agent loop 安全边界同款 drain 调用
check(
  "running_steer_fifo_reuses_queue",
  drainedSteer.length === 2 &&
    drainedSteer[0].content === "steer-1" &&
    drainedSteer[1].content === "steer-2",
);
const rFollow = handleCommand('{"cmd":"follow_up","text":"follow-1"}');
check("running_follow_up_enqueued", rFollow.ok === true && rFollow.queued === "follow_up");
check("running_queues_independent", scope.pending.steeringCount === 0 && scope.pending.followUpCount === 1);
const rUser = handleCommand('{"cmd":"user_message","text":"while-running"}');
check(
  "running_user_message_follows_up",
  rUser.ok === true && rUser.queued === "follow_up" && scope.pending.followUpCount === 2,
);
const drainedFollow = scope.pending.drainFollowUp();
check(
  "running_follow_up_fifo",
  drainedFollow.length === 2 &&
    drainedFollow[0].content === "follow-1" &&
    drainedFollow[1].content === "while-running",
);

// ---- 3. abort：RunScope 取消贯穿；幂等；已取消 run 不再入队 ----

const rAbort = handleCommand('{"cmd":"abort","reason":"user_cancel"}');
check("running_abort_cancels_scope", rAbort.ok === true && rAbort.queued === "abort");
check("running_abort_scope_aborted", scope.aborted === true);
const rAbortAgain = handleCommand('{"cmd":"abort","reason":"again"}');
check("abort_idempotent_noop", rAbortAgain.ok === true && rAbortAgain.queued === "noop");
const afterAbortSteer = handleCommand('{"cmd":"steer","text":"late"}');
check("steer_to_aborted_run_rejected", afterAbortSteer.ok === false);
const afterAbortUser = handleCommand('{"cmd":"user_message","text":"next"}', idleRoutes);
check("user_message_after_abort_starts_turn", afterAbortUser.queued === "turn_start");

// ---- 4. close 接线；run 作用域清理后回到空闲态 ----

let closed = false;
const closeResult = handleCommand('{"cmd":"close"}', { close: () => (closed = true) });
check("close_calls_route", closeResult.ok === true && closeResult.queued === "close" && closed);
const closeNoHook = handleCommand('{"cmd":"close"}');
check("close_without_route_rejected", closeNoHook.ok === false);
setCurrentRunScope(undefined); // agent loop 结束时的清理动作（agent.ts 同款）
check("cleared_back_to_idle", currentRunScope() === undefined);

// ---- 5. get_commands：业务广告命令面（P0c）——只声明不执行，无接线拒绝 ----

const gcNoRoute = handleCommand('{"cmd":"get_commands"}');
check("gc_without_route_rejected", gcNoRoute.ok === false && gcNoRoute.error === "idle_no_getCommands");
let gcAsked = false;
const gcRoutes = { getCommands: () => (gcAsked = true) };
const gc = handleCommand('{"cmd":"get_commands"}', gcRoutes);
check("gc_ok_commands", gc.ok === true && gc.queued === "commands");
check("gc_route_invoked", gcAsked === true);
// 运行态同样可达（广告命令面与 run 状态正交）
setCurrentRunScope(createRunScope());
const gcRunning = handleCommand('{"cmd":"get_commands"}', gcRoutes);
check("gc_running_state_ok", gcRunning.ok === true && gcRunning.queued === "commands");
setCurrentRunScope(undefined);

// ---- 6. approve（P3a，方案 §3.3）：审批决策回流——路由 ApprovalGate.resolve；无接线拒绝 ----

// 无接线（非交互会话）：拒绝，不假装有审批通道。
const noApprove = handleCommand('{"cmd":"approve","id":"call-1","decision":"allow"}');
check(
  "approve_without_route_rejected",
  noApprove.ok === false && noApprove.error === "idle_no_approve",
);
// id/decision 缺失：必备校验先行。
const approveMissing = handleCommand('{"cmd":"approve"}');
check(
  "approve_missing_fields_rejected",
  approveMissing.ok === false && approveMissing.error === "missing_id_or_decision",
);
// 正常回流：id/decision 原样交接线（命中与否的判定在 gate——mock 只认已知 id）。
let approved = null;
const approveRoutes = {
  approve: (id, decision) => {
    approved = [id, decision];
    return id === "call-1";
  },
};
const approveOk = handleCommand(
  '{"cmd":"approve","id":"call-1","decision":"allow_session"}',
  approveRoutes,
);
check("approve_ok_queued", approveOk.ok === true && approveOk.queued === "approve");
check("approve_args_passed", approved[0] === "call-1" && approved[1] === "allow_session");
// 未命中待决请求（id 不存在/已结算）：接线 false → unknown_request，不静默吞没误投。
const approveMiss = handleCommand('{"cmd":"approve","id":"nope","decision":"allow"}', approveRoutes);
check(
  "approve_unknown_request_rejected",
  approveMiss.ok === false && approveMiss.error === "unknown_request",
);
// 运行态同样可达（审批决策与 run 状态正交）。
setCurrentRunScope(createRunScope());
const approveRunning = handleCommand('{"cmd":"approve","id":"call-1","decision":"deny"}', approveRoutes);
check("approve_running_state_ok", approveRunning.ok === true && approveRunning.queued === "approve");
setCurrentRunScope(undefined);

// ---- 7. set_model（P3 泳道 K）：pi-config 路由校验 + router-state 落盘（幂等） ----
//
// 惰性引导：__config 先于本节注入 piModelsJson（dispatch 模块装载时无 Pi 来源 →
// set_model 内 getModelSource() 再引导）。router-state 落盘需要真实 session 文件
//（session.ts append-only 链）；先经 session.ts 铸会话头再投命令。

// 会话夹具：session.ts createSession 铸 v3 头（与 harness new 同源），供
// saveRouterState append；目录先建（engine:fs create_dir 逐级创建）。
const sessionMod = await import("../business/session.js");
const fsMod = await import("engine:fs");
const tmpDir = "/tmp/pi-dispatch-selftest-" + Date.now();
fsMod.create_dir(tmpDir);
const spath = tmpDir + "/s.jsonl";
sessionMod.createSession(spath, "selftest-session", "/tmp");
(globalThis).__config = {
  ...(globalThis).__config,
  sessionPath: spath,
  piModelsJson: JSON.stringify({
    providers: {
      alpha: {
        api: "anthropic-messages",
        baseUrl: "https://alpha.example",
        models: [{ id: "m-a" }],
      },
      beta: {
        api: "anthropic-messages",
        baseUrl: "https://beta.example",
        models: [{ id: "m-b" }],
      },
    },
  }),
  piAuthJson: JSON.stringify({ alpha: { type: "api", key: "k-a" } }),
  piSettingsJson: JSON.stringify({ defaultProvider: "alpha", defaultModel: "m-a" }),
};

const smMissing = handleCommand('{"cmd":"set_model"}');
check("set_model_missing_model_rejected", smMissing.ok === false && smMissing.error === "missing_model");
const smUnknown = handleCommand('{"cmd":"set_model","provider":"alpha","model":"nope"}');
check("set_model_unknown_rejected", smUnknown.ok === false && smUnknown.error === "unknown_model");
const smOpenai = handleCommand('{"cmd":"set_model","model":"openaiProv/o-1"}');
check("set_model_unlisted_provider_rejected", smOpenai.ok === false && smOpenai.error === "unknown_model");
const smOk = handleCommand('{"cmd":"set_model","provider":"beta","model":"m-b"}');
check("set_model_ok", smOk.ok === true && smOk.queued === "model");
const routerMod = await import("../business/router.js");
const state = routerMod.loadRouterState(globalThis.__config.sessionPath);
check("set_model_persisted_router_state", state !== null && state.model === "beta/m-b");
const smIdem = handleCommand('{"cmd":"set_model","provider":"beta","model":"m-b"}');
check("set_model_idempotent_noop", smIdem.ok === true && smIdem.queued === "noop");
const smNoSession = (() => {
  const saved = (globalThis).__config.sessionPath;
  delete (globalThis).__config.sessionPath;
  const r = handleCommand('{"cmd":"set_model","provider":"alpha","model":"m-a"}');
  (globalThis).__config.sessionPath = saved;
  return r;
})();
check("set_model_no_session_rejected", smNoSession.ok === false && smNoSession.error === "no_session");

// ---- 汇总 ----

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "dispatcher", ok, checks, failures }));
if (!ok) throw new Error("dispatch_selftest failed: " + JSON.stringify(failures));
exit(0);
