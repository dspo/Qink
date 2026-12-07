// 业务入口编辑族 e2e 探针（二轮评审 B-4 follow-up 收口）：活会话行 id 直接
// edit_user / retry_turn / fork_session，不经回放 rowSeq——live entryId 必须
// 可解析（Date.now() 兜底 id 时代这三条恒 unknown_row/unknown_turn）。
// 时序（编辑族运行态拒 busy_run，故逐条等空闲再发）：
//   turn1（cfg.input 种子）落定 → 读 JSONL 末条 user 的 entry id → edit_user
//   重跑（turn2）落定 → retry_turn("1") 原文重跑（turn3）落定 → fork_session
//   缺省全量副本（新文件、源零写入）→ close。
// 回执 ok 面经 interactive_edit_probe 事件透出，断言在
// tests/interactive_entry_test.py（wire 含编辑文本恰一次 + fork 新文件）。
import { emit, exit, sleep } from "engine:runtime";
import { read } from "engine:jsonl";

// 与 tests/interactive_entry_test.py 保持一致的标记常量。
export const EDIT_TEXT = "INTERACTIVE-EDIT: rerun with this.";

interface PostResult { ok: boolean; error?: string; newSessionId?: string }
const post = (json: string): PostResult => {
  const fn = (globalThis as { __postCommand?: (json: string) => PostResult }).__postCommand;
  return fn !== undefined ? fn(json) : { ok: false, error: "not_interactive" };
};
const r = { editOk: false, retryOk: false, forkOk: false, editRowId: "" };
const spath = (): string =>
  ((globalThis as { __config?: { sessionPath?: string } }).__config || {}).sessionPath || "";
// engine:jsonl read 回原始行字符串（解析归 session.readRecords 同口径）
const records = (): Array<{ type?: string; id?: string; message?: { role?: string } }> =>
  (read(spath()) as string[]).map((l) => JSON.parse(l));
const lastUserEntryId = (): string => {
  const rows = records();
  for (let i = rows.length - 1; i >= 0; --i) {
    const e = rows[i];
    if (e.type === "message" && e.message && e.message.role === "user") return e.id || "";
  }
  return "";
};
// 无副作用活态探针：retry_turn 指向不存在轮——运行态先拒 busy_run、空闲态
// unknown_turn（steer 探针会真入队污染会话与 wire，禁用）。先等 run 起来再等落定。
const liveProbe = (): string => post(JSON.stringify({ cmd: "retry_turn", turnId: "999999" })).error || "";
const waitRunThenIdle = async (): Promise<void> => {
  for (let i = 0; i < 120; ++i) {
    await sleep(50);
    if (liveProbe() === "busy_run") break;
  }
  for (let i = 0; i < 120; ++i) {
    await sleep(100);
    if (liveProbe() === "unknown_turn") return;
  }
};
const drive = async (): Promise<void> => {
  await waitRunThenIdle(); // turn1 落定
  r.editRowId = lastUserEntryId();
  r.editOk = post(JSON.stringify({ cmd: "edit_user", rowId: r.editRowId, newText: EDIT_TEXT })).ok;
  await waitRunThenIdle(); // turn2（编辑重跑）落定
  r.retryOk = post(JSON.stringify({ cmd: "retry_turn", turnId: "1" })).ok;
  await waitRunThenIdle(); // turn3（重试）落定
  r.forkOk = post(JSON.stringify({ cmd: "fork_session" })).ok;
  post(JSON.stringify({ cmd: "close" }));
};
void drive();
// import agent.js 阻塞到 close（交互式长活入口落定），其后 emit 才见全回执
await import("./agent.js");
emit("interactive_edit_probe", r);
exit(0);
