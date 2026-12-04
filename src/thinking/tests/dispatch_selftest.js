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
// ---- 7. queue 命令族（P3-H queue 面板，契约外运维面）：list/edit/remove 复用
//        既有双队列实例（PendingMessageQueue），入队/改写/摘除后推最新快照 ----

// 无接线（非交互会话）：拒绝，不假装有面板。
const qNoRoute = handleCommand('{"cmd":"queue_list"}');
check("queue_list_without_route_rejected", qNoRoute.ok === false && qNoRoute.error === "idle_no_queueList");
// 空闲态 + 接线：空清单照回（run 结束即丢，面板据此收拢）。
let qSnapshots = [];
const qRoutes = { queueList: (items) => (qSnapshots.push([...items])) };
const qIdleList = handleCommand('{"cmd":"queue_list"}', qRoutes);
check("queue_list_idle_empty_ok", qIdleList.ok === true && qIdleList.queued === "queue"
  && qSnapshots.length === 1 && qSnapshots[0].length === 0);
// 空闲态 edit/remove：无处可改（队列随 run 消亡）→ idle_no_run，不静默。
const qIdleEdit = handleCommand('{"cmd":"queue_edit","id":"q1","text":"x"}', qRoutes);
const qIdleRemove = handleCommand('{"cmd":"queue_remove","id":"q1"}', qRoutes);
check("queue_edit_idle_rejected", qIdleEdit.ok === false && qIdleEdit.error === "idle_no_run");
check("queue_remove_idle_rejected", qIdleRemove.ok === false && qIdleRemove.error === "idle_no_run");

// 运行态：steer/follow_up 入队后各推一份快照（steering 在前 = drain 序）。
setCurrentRunScope(createRunScope());
const qScope = currentRunScope();
const qSteer = handleCommand('{"cmd":"steer","text":"steer-a"}', qRoutes);
const qFollow = handleCommand('{"cmd":"follow_up","text":"follow-a"}', qRoutes);
check("queue_enqueue_ok", qSteer.queued === "steering" && qFollow.queued === "follow_up");
check(
  "queue_snapshot_after_enqueue",
  qSnapshots.length === 3
    && JSON.stringify(qSnapshots[2]) === JSON.stringify([
      // sendWithMode 面快照新增 mode 字段（steer 命令缺省 "steer"、follow_up 缺省 "queue"）。
      { id: "q1", lane: "steering", text: "steer-a", mode: "steer" },
      { id: "q2", lane: "follow_up", text: "follow-a", mode: "queue" },
    ]),
);
// queue_list：显式拉一份同形快照。
const qList = handleCommand('{"cmd":"queue_list"}', qRoutes);
check("queue_list_running_same_shape", qList.ok === true
  && qSnapshots[qSnapshots.length - 1].length === 2
  && qSnapshots[qSnapshots.length - 1][0].id === "q1");
// queue_edit：按 id 改写文本（改写后快照反映新文本）；缺参/未知 id 拒绝。
const qEditBad = handleCommand('{"cmd":"queue_edit","id":"q1"}', qRoutes);
const qEditUnknown = handleCommand('{"cmd":"queue_edit","id":"zz","text":"x"}', qRoutes);
const qEditOk = handleCommand('{"cmd":"queue_edit","id":"q2","text":"follow-a2"}', qRoutes);
check("queue_edit_missing_text_rejected", qEditBad.ok === false && qEditBad.error === "missing_id_or_text");
check("queue_edit_unknown_id_rejected", qEditUnknown.ok === false && qEditUnknown.error === "unknown_queue_item");
check("queue_edit_ok_and_snapshot", qEditOk.ok === true && qEditOk.queued === "queue"
  && qSnapshots[qSnapshots.length - 1][1].text === "follow-a2");
// 改写直达既有队列实例（drain 后即新文本——dispatch 只入队/改写，不直插安全边界）。
const drainedEdit = qScope.pending.drainFollowUp();
check("queue_edit_hits_same_queue_instance", drainedEdit.length === 1
  && drainedEdit[0].content === "follow-a2");
// queue_remove：按 id 摘除；drain 清空 id（面板整表替换为空）。
const qRemoveBad = handleCommand('{"cmd":"queue_remove"}', qRoutes);
const qRemoveOk = handleCommand('{"cmd":"queue_remove","id":"q1"}', qRoutes);
const qRemoveUnknown = handleCommand('{"cmd":"queue_remove","id":"q1"}', qRoutes);
check("queue_remove_missing_id_rejected", qRemoveBad.ok === false && qRemoveBad.error === "missing_id");
check("queue_remove_ok", qRemoveOk.ok === true
  && qSnapshots[qSnapshots.length - 1].length === 0);
check("queue_remove_unknown_after_gone", qRemoveUnknown.ok === false
  && qRemoveUnknown.error === "unknown_queue_item");
check("queue_removed_never_drained", qScope.pending.drainSteering().length === 0);
setCurrentRunScope(undefined);

// ---- 汇总 ----

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "dispatcher", ok, checks, failures }));
if (!ok) throw new Error("dispatch_selftest failed: " + JSON.stringify(failures));
exit(0);
