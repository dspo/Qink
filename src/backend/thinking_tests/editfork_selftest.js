// edit 命令族自测（P3 泳道 I）：edit_user / retry_turn / fork_session / rewind_files
// 四链路 + append-only 落盘断言（前缀字节稳定）+ 围栏断言（cwd 之外不进检查点、
// 不被恢复写穿）。mock 路由零网络：startTurn 为收集器桩，不触 LLM。经 `harness run`
// 执行（ctest dispatcher 同款）；结果以 {"kind":"selftest","suite":"editfork",...}
// raw JSON 写 stdout，失败抛错（非零退出）。
import { print } from "engine:runtime";
import { create_dir, remove, list_dir, read_file, write_file, absolute_path } from "engine:fs";
import { createRunScope, setCurrentRunScope } from "../../../src/thinking/business/control.js";
import { configureEditOps, handleCommand } from "../../../src/thinking/business/dispatch.js";
import * as session from "../../../src/thinking/business/session.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 夹具：独立 tmp 工作区 + 会话文件 + 工作区文件；每链路独立（leaf 游标/分支互染）----

function makeFixture(turns) {
  const cwd = absolute_path(".") + "/editfork-selftest-" + session.genId();
  create_dir(cwd);
  create_dir(cwd + "/.steer/thinking/sessions");
  const spath = cwd + "/.steer/thinking/sessions/editsess.jsonl";
  session.createSession(spath, "editsess-" + session.genId(), cwd);
  const ids = [];
  for (let i = 0; i < turns; i++) {
    ids.push(session.appendMessage(spath, { role: "user", content: `question-${i + 1}` }));
    ids.push(session.appendMessage(spath, { role: "assistant", content: `answer-${i + 1}` }));
  }
  write_file(cwd + "/a.txt", "v1");
  configureEditOps(spath);
  return { cwd, spath, ids };
}

function rowSeqOf(spath, entryId) {
  // 回放 rowSeq = 非空行 0 起连续编号（含 header；SnapshotEntriesOf 同语义）。
  // rowSeq 0 = header（entryAtRow 返回 null）——跳过而非提前退出；夹具行少，帽 64 足够。
  for (let i = 0; i < 64; i++) {
    const e = session.entryAtRow(spath, i);
    if (e === null) continue;
    if (e.id === entryId) return i;
  }
  return -1;
}

function collector(spath) {
  const started = [];
  const events = [];
  return {
    started,
    events,
    routes: {
      // startTurn 桩镜像 agent main() 的落盘序：重跑 user 消息追加为切点新分支
      // （dispatch 已 navigateTo/resetLeaf；append-only 与生产同路，零 LLM 调用）。
      startTurn: (text) => {
        started.push(text);
        session.appendMessage(spath, { role: "user", content: text });
      },
      emitEvent: (type, payload) => events.push({ type, payload }),
    },
  };
}

// ---- 1. edit_user：分支切 + 替换重跑；append-only 前缀稳定；运行态拒绝 ----

{
  const fx = makeFixture(2);
  const c = collector(fx.spath);
  const bytesBefore = read_file(fx.spath);
  const u1 = fx.ids[0];
  const rowId = "u" + rowSeqOf(fx.spath, u1);
  check("edit.rowseq_resolves", rowSeqOf(fx.spath, u1) === 1);

  setCurrentRunScope(createRunScope()); // 模拟活动 run（agent loop 进入时设置）
  const busy = handleCommand(
    JSON.stringify({ cmd: "edit_user", rowId, newText: "x" }),
    c.routes,
  );
  check("edit.busy_rejected", busy.ok === false && busy.error === "busy_run");
  check("edit.busy_no_startTurn", c.started.length === 0);
  setCurrentRunScope(undefined);

  check(
    "edit.missing_text",
    handleCommand(JSON.stringify({ cmd: "edit_user", rowId }), c.routes).error === "missing_text",
  );
  check(
    "edit.unknown_row",
    handleCommand(JSON.stringify({ cmd: "edit_user", rowId: "u9999", newText: "x" }), c.routes)
      .error === "unknown_row",
  );
  check(
    "edit.live_rowid_graceful",
    handleCommand(
      JSON.stringify({ cmd: "edit_user", rowId: "u" + Date.now(), newText: "x" }),
      c.routes,
    ).error === "unknown_row",
  );

  const r = handleCommand(JSON.stringify({ cmd: "edit_user", rowId, newText: "first-edited" }), c.routes);
  check("edit.ok", r.ok === true && r.queued === "edit_user");
  check("edit.rerun_text", c.started.length === 1 && c.started[0] === "first-edited");
  check(
    "edit.branch_cut_receipt",
    c.events.length === 1 &&
      c.events[0].type === "branch_cut" &&
      c.events[0].payload.op === "edit_user" &&
      c.events[0].payload.rowId === rowId,
  );
  const bytesAfter = read_file(fx.spath);
  check("edit.append_only_prefix", bytesAfter.startsWith(bytesBefore));
  const roots = session.getTree(fx.spath);
  check("edit.new_branch_root", roots.length === 2);
  const users = session.userMessagesOnBranch(fx.spath);
  check(
    "edit.branch_context",
    users.length === 1 && session.messageTextOf(users[0]) === "first-edited",
  );
  remove(fx.cwd);
}

// ---- 2. retry_turn：截断至轮首 + 原文重跑；轮序定位；append-only ----

{
  const fx = makeFixture(2);
  const c = collector(fx.spath);
  const bytesBefore = read_file(fx.spath);
  const r = handleCommand(JSON.stringify({ cmd: "retry_turn", turnId: "2" }), c.routes);
  check("retry.ok", r.ok === true && r.queued === "retry_turn");
  check("retry.rerun_original_text", c.started.length === 1 && c.started[0] === "question-2");
  check(
    "retry.branch_cut_receipt",
    c.events.length === 1 && c.events[0].type === "branch_cut" && c.events[0].payload.op === "retry_turn",
  );
  check("retry.append_only_prefix", read_file(fx.spath).startsWith(bytesBefore));
  const users = session.userMessagesOnBranch(fx.spath);
  check(
    "retry.branch_shape",
    users.length === 2 &&
      session.messageTextOf(users[0]) === "question-1" &&
      session.messageTextOf(users[1]) === "question-2",
  );
  check(
    "retry.unknown_turn",
    handleCommand(JSON.stringify({ cmd: "retry_turn", turnId: "99" }), c.routes).error ===
      "unknown_turn",
  );
  check("retry.unknown_turn_no_rerun", c.started.length === 1);
  // 检查点已捕获（轮前快照：a.txt v1）
  const cpRoot = fx.cwd + "/.steer/thinking/checkpoints";
  const sessDirs = list_dir(cpRoot);
  check("retry.checkpoint_captured", sessDirs.length === 1 && list_dir(cpRoot + "/" + sessDirs[0].name).length >= 1);
  remove(fx.cwd);
}

// ---- 3. rewind_files：检查点副本恢复；围栏断言（cwd 之外不写穿）；无命中如实拒绝 ----

{
  const fx = makeFixture(2);
  const c = collector(fx.spath);
  // 重试切支（捕获轮前检查点 a.txt=v1）→ 模拟重跑改写文件 → 回卷恢复
  handleCommand(JSON.stringify({ cmd: "retry_turn", turnId: "2" }), c.routes);
  check("rewind.pre_state", read_file(fx.cwd + "/a.txt") === "v1");
  write_file(fx.cwd + "/a.txt", "v2-after-rerun");

  const r = handleCommand(JSON.stringify({ cmd: "rewind_files", turnId: "2" }), c.routes);
  check("rewind.ok", r.ok === true && r.queued === "rewind_files");
  check("rewind.restored_content", read_file(fx.cwd + "/a.txt") === "v1");
  check(
    "rewind.receipt",
    c.events.some((e) => e.type === "files_rewound" && e.payload.turnId === "2"),
  );

  // 围栏断言：cwd 之外的路径即使被伪 manifest 指到，恢复也必须拒绝写穿
  const outside = absolute_path(fx.cwd + "/../outside.txt");
  write_file(outside, "do-not-touch");
  const meta = session.meta(fx.spath);
  const cpRoot = meta.cwd + "/.steer/thinking/checkpoints/" + meta.id;
  const fake = cpRoot + "/fakecp";
  create_dir(fake);
  const users = session.userMessagesOnBranch(fx.spath);
  const manifest = {
    version: 1,
    sessionId: meta.id,
    parentEntryId: users[1].parentId,
    preText: session.messageTextOf(users[1]),
    op: "retry_turn",
    at: "2999-01-01T00:00:00.000Z",
    files: [{ path: outside, file: "f0" }],
    skipped: 0,
  };
  write_file(fake + "/manifest.json", JSON.stringify(manifest));
  write_file(fake + "/f0", "breach-attempt");
  const fr = handleCommand(
    JSON.stringify({ cmd: "rewind_files", turnId: "2", paths: [outside] }),
    c.routes,
  );
  check("rewind.fence_refused_outside", fr.ok === true);
  check("rewind.fence_outside_untouched", read_file(outside) === "do-not-touch");
  check("rewind.cwd_inside_restorable", read_file(fx.cwd + "/a.txt") === "v1");
  check(
    "rewind.no_checkpoint_honest",
    handleCommand(JSON.stringify({ cmd: "rewind_files", turnId: "3" }), c.routes).error ===
      "unknown_turn" ||
      handleCommand(JSON.stringify({ cmd: "rewind_files", turnId: "3" }), c.routes).error ===
        "no_checkpoint",
  );
  remove(fx.cwd);
  remove(fx.cwd + "/../outside.txt");
}

// ---- 4. fork_session：新文件新 session id 回执；源文件零写入；entry id 原样保留 ----

{
  const fx = makeFixture(2);
  const c = collector(fx.spath);
  const bytesBefore = read_file(fx.spath);
  const u2 = fx.ids[2];
  const rowId = "u" + rowSeqOf(fx.spath, u2);

  const r = handleCommand(JSON.stringify({ cmd: "fork_session", fromRowId: rowId }), c.routes);
  check("fork.ok", r.ok === true && r.queued === "fork_session");
  const receipt = c.events.find((e) => e.type === "session_forked");
  check("fork.receipt_present", receipt !== undefined);
  const newId = receipt !== undefined ? receipt.payload.newSessionId : "";
  const dst = receipt !== undefined ? receipt.payload.path : "";
  check("fork.receipt_carries_new_session_id", typeof newId === "string" && newId.length === 8);
  check("fork.source_untouched", read_file(fx.spath) === bytesBefore);
  check("fork.dst_exists", dst !== "" && session.meta(dst) !== null);
  check(
    "fork.dst_header",
    session.meta(dst).id === newId && session.meta(dst).parentSession === fx.spath,
  );
  const forkedUsers = session.userMessagesOnBranch(dst);
  check(
    "fork.branch_cut_at_from_row",
    forkedUsers.length === 2 &&
      session.messageTextOf(forkedUsers[1]) === "question-2" &&
      session.findEntry(dst, u2) !== null,
  );
  check(
    "fork.unknown_row",
    handleCommand(JSON.stringify({ cmd: "fork_session", fromRowId: "a9999" }), c.routes).error ===
      "unknown_row",
  );
  const rFull = handleCommand(JSON.stringify({ cmd: "fork_session" }), c.routes);
  check("fork.full_clone_ok", rFull.ok === true);
  const fullReceipt = c.events.filter((e) => e.type === "session_forked").pop();
  check(
    "fork.full_clone_all_entries",
    session.userMessagesOnBranch(fullReceipt.payload.path).length === 2,
  );
  remove(fx.cwd);
}

print(
  JSON.stringify({
    kind: "selftest",
    suite: "editfork",
    pass: Object.keys(checks).length - failures.length,
    fail: failures.length,
    failures,
  }),
);
if (failures.length > 0) {
  print("FAIL editfork_selftest: " + failures.join(", "));
  throw new Error("editfork_selftest failed: " + failures.join(", "));
}
print("PASS editfork_selftest");
