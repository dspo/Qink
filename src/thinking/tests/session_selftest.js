// JS 业务会话存储 focused 自测（M1-b 基线 + M10 pi schema v3 保真）：
// pi header v3 / id-parentId 树有效 / 批量追加完整性 / 全 entry 词汇 round-trip /
// compaction 重建 / context_edit append-only 投影 / branch+fork / v1→v3 迁移 /
// Anthropic ChatMessage 兼容桥 round-trip / pi 形状 fixture 读取。
// 经 `harness run tests/session_selftest.js` 执行（e2e_test.py 断言）；
// 结果以 {"kind":"selftest",...} raw JSON 写 stdout（engine:runtime.print）。
// 批量追加分片间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
// 并发不撕裂由 engine:jsonl 的 flock 原子追加保证（C++ 层 jsonl_test 已覆盖跨线程），
// 此处在 JS 业务层批量追加后整文件回读验证：行数、id 唯一、树链完整。
import { print, sleep } from "engine:runtime";
import { append, read } from "engine:jsonl";
import { mkdir } from "engine:fs";
import * as session from "../business/session.js";

const dir = "/tmp/tjs-selftest-" + Date.now() + "-" + session.genId();
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID_RE = /^[0-9a-f]{8}$/;

function records(path) {
  return read(path).map((l) => JSON.parse(l));
}

function entryOf(recs, id) {
  return recs.find((e) => e.id === id);
}

function flattenTree(nodes) {
  const out = [];
  for (const node of nodes) {
    out.push(node.entry);
    for (const child of flattenTree(node.children)) out.push(child);
  }
  return out;
}

async function main() {
  mkdir(dir);

  // ---- genId / isoNow 形状 ----
  const idOk = /^[0-9a-f]{8}$/.test(session.genId());
  const isoOk = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(session.isoNow());

  // ---- createSession：pi header v3 + 三条 message ----
  const id = session.genId();
  const path = dir + "/" + id + ".jsonl";
  session.createSession(path, id, "/tmp/proj");
  session.appendMessage(path, { role: "user", content: "hi" });
  session.appendMessage(path, { role: "assistant", content: [{ type: "text", text: "hello" }] });
  session.appendMessage(path, { role: "user", content: "again" });
  await sleep(0);

  const lines = read(path);
  const header = JSON.parse(lines[0]);
  const entries = lines.slice(1).map((l) => JSON.parse(l));

  const headerOk =
    header.type === "session" && header.version === 3 && header.id === id && header.cwd === "/tmp/proj" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(header.timestamp);

  // ---- 树链有效：逐条 parentId 指向前一条（单链即活跃分支），id 唯一，首条 parentId=null ----
  const ids = new Set(entries.map((e) => e.id));
  let treeOk = ids.size === entries.length;
  treeOk = treeOk && entries.every((e) => e.type === "message" && e.timestamp !== undefined);
  treeOk = treeOk && entries[0].parentId === null;
  for (let i = 1; i < entries.length; i++) treeOk = treeOk && entries[i].parentId === entries[i - 1].id;

  // ---- loadContext：root→leaf 顺序还原 ----
  const contextRoles = session.loadContext(path).map((m) => m.role);
  await sleep(0);

  // ---- meta / listSessions ----
  const meta = session.meta(path);
  const metaOk = meta !== null && meta.id === id && meta.cwd === "/tmp/proj" && meta.path === path;
  const list = session.listSessions(dir);
  const listOk = list.some((s) => s.id === id && s.cwd === "/tmp/proj" && s.path === path);
  await sleep(0);

  // ---- 批量追加完整性（分片落盘后整文件回读）----
  const BATCH = 200;
  const CHUNK = 20;
  const appended = [];
  for (let c = 0; c < BATCH / CHUNK; c++) {
    for (let i = 0; i < CHUNK; i++)
      appended.push(session.appendMessage(path, { role: "user", content: "batch-" + c + "-" + i }));
    await sleep(0);  // 分片间切续体
  }

  const all = read(path).map((l) => JSON.parse(l));
  const allIds = new Set(all.map((e) => e.id));
  let batchOk = all.length === 1 + 3 + BATCH && allIds.size === all.length;
  batchOk = batchOk && all[0].type === "session";  // [0] 是 header，消息链自 [1] 起（首条 parentId=null）
  batchOk = batchOk && all[1].parentId === null;
  for (let i = 2; i < all.length; i++) batchOk = batchOk && all[i].parentId === all[i - 1].id;
  // 批量后活跃分支完整还原（root→leaf 共 3 + BATCH 条）
  batchOk = batchOk && session.loadContext(path).length === 3 + BATCH;
  await sleep(0);
  // 返回值即新 entry id（与盘上一致）
  batchOk = batchOk && allIds.has(appended[0]) && allIds.has(appended[BATCH - 1]);

  // ---- normalizeMessages（自 agent.js 迁入）----
  const nm = session.normalizeMessages([
    { role: "user", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: [{ type: "text", text: "c" }] },
  ]);
  const normalizeOk = nm.length === 2 && nm[0].content.length === 2 && nm[1].content.length === 1;

  // ---- createSession 幂等（文件已存在不重写 header）----
  const before = read(path).length;
  session.createSession(path, id, "/elsewhere");
  const idempotentOk = read(path).length === before && session.meta(path).cwd === "/tmp/proj";

  // =====================================================================================
  // M10：pi schema v3 保真
  // =====================================================================================

  // ---- 全 entry 词汇 round-trip：typed helper → 盘上字段原样可读 ----
  const typesPath = dir + "/types.jsonl";
  const typesId = session.genId();
  session.createSession(typesPath, typesId, "/tmp/types");
  const baseUser = session.appendMessage(typesPath, { role: "user", content: "base" });
  const modelEntry = session.appendModelChange(typesPath, "anthropic", "claude-x");
  const thinkEntry = session.appendThinkingLevelChange(typesPath, "high");
  const usageEntry = session.appendUsage(typesPath, {
    kind: "turn",
    provider: "anthropic",
    model: "claude-x",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  });
  const usage2Entry = session.appendUsage(typesPath, {
    kind: "mystery", // 未知 kind 按普通 usage 计入 totals
    usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
  });
  const labelEntry = session.appendLabel(typesPath, { targetId: baseUser, label: "checkpoint" });
  const clearedLabel = session.appendLabel(typesPath, { targetId: baseUser });
  const customEntry = session.appendCustomEntry(typesPath, {
    customType: "ext.state",
    data: { flag: true },
  });
  const customMsgEntry = session.appendCustomMessage(typesPath, {
    customType: "note",
    content: "hi",
    display: true,
  });
  const infoEntry = session.appendSessionInfo(typesPath, "demo session");
  const editEntry = session.appendContextEdit(typesPath, { targetId: baseUser, replacement: "edited" });
  const branchEntry = session.appendBranchSummary(typesPath, { fromId: baseUser, summary: "alt" });
  const genericEntry = session.appendEntry(typesPath, {
    type: "custom",
    customType: "generic",
    data: [1, 2],
  });
  await sleep(0);

  const typeRecs = records(typesPath);
  const typeEntries = typeRecs.slice(1);
  let entryTypesOk =
    typeRecs[0].type === "session" && typeRecs[0].version === 3 && typeEntries.length === 13;
  // 公共基底：8hex id / ISO 时间戳 / 线性 parentId 链（本轮全部 append 在活跃 leaf 上）
  entryTypesOk = entryTypesOk && typeEntries[0].parentId === null;
  for (let i = 0; i < typeEntries.length; i++) {
    const e = typeEntries[i];
    entryTypesOk = entryTypesOk && ID_RE.test(e.id) && TS_RE.test(e.timestamp);
    if (i > 0) entryTypesOk = entryTypesOk && e.parentId === typeEntries[i - 1].id;
  }
  const baseRec = entryOf(typeRecs, baseUser);
  entryTypesOk = entryTypesOk && baseRec.type === "message" && baseRec.message.role === "user" &&
    baseRec.message.content === "base";
  const modelRec = entryOf(typeRecs, modelEntry);
  entryTypesOk = entryTypesOk && modelRec.type === "model_change" &&
    modelRec.provider === "anthropic" && modelRec.modelId === "claude-x";
  const thinkRec = entryOf(typeRecs, thinkEntry);
  entryTypesOk = entryTypesOk && thinkRec.type === "thinking_level_change" &&
    thinkRec.thinkingLevel === "high";
  const usageRec = entryOf(typeRecs, usageEntry);
  entryTypesOk = entryTypesOk && usageRec.type === "usage" && usageRec.kind === "turn" &&
    usageRec.provider === "anthropic" && usageRec.model === "claude-x" &&
    usageRec.usage.input === 1 && usageRec.usage.output === 2 &&
    usageRec.usage.cacheRead === 3 && usageRec.usage.cacheWrite === 4;
  const usage2Rec = entryOf(typeRecs, usage2Entry);
  entryTypesOk = entryTypesOk && usage2Rec.type === "usage" && usage2Rec.kind === "mystery" &&
    usage2Rec.usage.input === 10;
  const labelRec = entryOf(typeRecs, labelEntry);
  entryTypesOk = entryTypesOk && labelRec.type === "label" &&
    labelRec.targetId === baseUser && labelRec.label === "checkpoint";
  const clearedRec = entryOf(typeRecs, clearedLabel);
  // undefined label 被 JSON 省略 = 清除语义
  entryTypesOk = entryTypesOk && clearedRec.type === "label" && clearedRec.targetId === baseUser &&
    !("label" in clearedRec);
  const customRec = entryOf(typeRecs, customEntry);
  entryTypesOk = entryTypesOk && customRec.type === "custom" &&
    customRec.customType === "ext.state" && customRec.data.flag === true;
  const customMsgRec = entryOf(typeRecs, customMsgEntry);
  entryTypesOk = entryTypesOk && customMsgRec.type === "custom_message" &&
    customMsgRec.customType === "note" && customMsgRec.content === "hi" &&
    customMsgRec.display === true;
  const infoRec = entryOf(typeRecs, infoEntry);
  entryTypesOk = entryTypesOk && infoRec.type === "session_info" && infoRec.name === "demo session";
  const editRec = entryOf(typeRecs, editEntry);
  entryTypesOk = entryTypesOk && editRec.type === "context_edit" &&
    editRec.targetId === baseUser && editRec.replacement === "edited";
  const branchRec = entryOf(typeRecs, branchEntry);
  entryTypesOk = entryTypesOk && branchRec.type === "branch_summary" &&
    branchRec.fromId === baseUser && branchRec.summary === "alt";
  const genericRec = entryOf(typeRecs, genericEntry);
  entryTypesOk = entryTypesOk && genericRec.type === "custom" &&
    genericRec.customType === "generic" && genericRec.data.length === 2;
  // 非上下文 entry 不进 LLM message 列表（usage/custom/label/model/thinking/info/context_edit）
  const typesCtx = session.buildSessionContext(typesPath);
  entryTypesOk = entryTypesOk && typesCtx.messages.length === 3 &&
    typesCtx.messages[0].content === "edited" && typesCtx.messages[1].content === "hi" &&
    typesCtx.messages[2].content === "alt" &&
    typesCtx.provider === "anthropic" && typesCtx.modelId === "claude-x" &&
    typesCtx.thinkingLevel === "high" &&
    typesCtx.usage.input === 11 && typesCtx.usage.output === 22 &&
    typesCtx.usage.cacheRead === 33 && typesCtx.usage.cacheWrite === 44;
  await sleep(0);

  // ---- compaction 重建：latest compaction + firstKeptEntryId 保留段，前缀被丢弃 ----
  const compPath = dir + "/compaction.jsonl";
  const compSid = session.genId();
  session.createSession(compPath, compSid, "/tmp/comp");
  const q1 = session.appendMessage(compPath, { role: "user", content: "q1" });
  const a1 = session.appendMessage(compPath, { role: "assistant", content: [{ type: "text", text: "a1" }] });
  const q2 = session.appendMessage(compPath, { role: "user", content: "q2" });
  const a2 = session.appendMessage(compPath, { role: "assistant", content: [{ type: "text", text: "a2" }] });
  const compId = session.appendCompaction(compPath, {
    summary: "SUMMARY-OF-Q1-A1",
    firstKeptEntryId: q2,
    tokensBefore: 1234,
    systemMessage: {
      role: "system",
      content: "",
      sections: { base: "compacted-baseline" },
      toolsAdded: [{ name: "kept_tool", description: "kept" }],
    },
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
  });
  const q3 = session.appendMessage(compPath, { role: "user", content: "q3" });
  await sleep(0);

  const selected = session.buildContextEntries(compPath);
  const selIds = selected.map((e) => e.id);
  let compactionOk =
    selIds.length === 4 && selIds[0] === compId && selIds[1] === q2 && selIds[2] === a2 &&
    selIds[3] === q3 && selected[0].type === "compaction";
  const compCtx = session.buildSessionContext(compPath);
  compactionOk = compactionOk && compCtx.messages.length === 5 &&
    compCtx.messages[0].role === "system" &&
    compCtx.messages[1].role === "user" && compCtx.messages[1].content === "SUMMARY-OF-Q1-A1" &&
    compCtx.messages[2].content === "q2" &&
    compCtx.messages[3].role === "assistant" && compCtx.messages[3].content[0].text === "a2" &&
    compCtx.messages[4].content === "q3";
  compactionOk = compactionOk && compCtx.sections.base === "compacted-baseline" &&
    compCtx.tools.length === 1 && compCtx.tools[0].name === "kept_tool";
  // 被总结前缀不再进入模型上下文（q1/a1 不在选择段，也不在 message 列表）
  compactionOk = compactionOk && !selIds.includes(q1) && !selIds.includes(a1) &&
    !compCtx.messages.some((m) => m.content === "q1" || m.content === "a1");

  // retain-none：firstKeptEntryId 指向 compaction 自己 → 只剩 summary
  const nonePath = dir + "/compaction-none.jsonl";
  const noneTs = session.isoNow();
  append(nonePath, JSON.stringify({
    type: "session", version: 3, id: session.genId(), timestamp: noneTs, cwd: "/tmp/none",
  }));
  append(nonePath, JSON.stringify({
    type: "message", id: "aaaa0001", parentId: null, timestamp: noneTs,
    message: { role: "user", content: "old" },
  }));
  append(nonePath, JSON.stringify({
    type: "compaction", id: "bbbb0001", parentId: "aaaa0001", timestamp: noneTs,
    summary: "ONLY-SUMMARY", firstKeptEntryId: "bbbb0001", tokensBefore: 1,
  }));
  await sleep(0);
  const noneSel = session.buildContextEntries(nonePath);
  const noneCtx = session.buildSessionContext(nonePath);
  const compactionRetainNoneOk = noneSel.length === 1 && noneSel[0].type === "compaction" &&
    noneCtx.messages.length === 1 && noneCtx.messages[0].content === "ONLY-SUMMARY";

  // ---- context_edit：append-only 投影（null 省略 / replacement 替换 / latest wins）----
  const editPath = dir + "/context-edit.jsonl";
  session.createSession(editPath, session.genId(), "/tmp/edit");
  const eu = session.appendMessage(editPath, { role: "user", content: "original" });
  const ea = session.appendMessage(editPath, { role: "assistant", content: [{ type: "text", text: "assistant-text" }] });
  session.appendContextEdit(editPath, { targetId: eu, replacement: "edited" });
  await sleep(0);

  let projection = session.buildSessionProjection(editPath);
  const rawUser = entryOf(records(editPath), eu);
  let contextEditOk = rawUser.message.content === "original" &&
    projection.find((e) => e.id === eu).message.content === "edited";

  session.appendContextEdit(editPath, { targetId: ea, replacement: "flat" });
  await sleep(0);
  projection = session.buildSessionProjection(editPath);
  const projectedAssistant = projection.find((e) => e.id === ea);
  contextEditOk = contextEditOk && projectedAssistant.type === "message" &&
    projectedAssistant.message.content.length === 1 &&
    projectedAssistant.message.content[0].type === "text" &&
    projectedAssistant.message.content[0].text === "flat";

  session.appendContextEdit(editPath, { targetId: eu, replacement: null });
  await sleep(0);
  projection = session.buildSessionProjection(editPath);
  contextEditOk = contextEditOk && !projection.some((e) => e.id === eu) &&
    projection.some((e) => e.id === ea); // target 被省略，其他 entry 不受影响

  session.appendContextEdit(editPath, {
    targetId: eu,
    replacement: [{ type: "text", text: "latest" }],
  });
  await sleep(0);
  projection = session.buildSessionProjection(editPath);
  const latestUser = projection.find((e) => e.id === eu);
  contextEditOk = contextEditOk && latestUser !== undefined &&
    latestUser.message.content[0].text === "latest"; // 后来 edit 胜出（覆盖先前 null）
  contextEditOk = contextEditOk &&
    entryOf(records(editPath), eu).message.content === "original"; // 原始 entry 永不改写
  const editCtx = session.buildSessionContext(editPath);
  contextEditOk = contextEditOk && editCtx.messages.length === 2 &&
    editCtx.messages[0].content[0].text === "latest" &&
    editCtx.messages[1].content[0].text === "flat";
  await sleep(0);

  // ---- 分支 / fork：navigateTo 开分支；forkSession 复制选定历史 + parentSession ----
  const srcPath = dir + "/branch-src.jsonl";
  const srcSid = session.genId();
  session.createSession(srcPath, srcSid, "/tmp/branch");
  const ba = session.appendMessage(srcPath, { role: "user", content: "branch-a" });
  const bb = session.appendMessage(srcPath, { role: "assistant", content: [{ type: "text", text: "branch-b" }] });
  const bc = session.appendMessage(srcPath, { role: "user", content: "branch-c" });
  session.navigateTo(srcPath, ba);
  const leafMovedOk = session.leafId(srcPath) === ba;
  const bs = session.appendBranchSummary(srcPath, { fromId: bc, summary: "branch alt" });
  const bd = session.appendMessage(srcPath, { role: "user", content: "branch-d" });
  await sleep(0);

  const tree = session.getTree(srcPath);
  let branchOk = leafMovedOk && tree.length === 1 && tree[0].entry.id === ba;
  const rootChildren = tree[0].children.map((n) => n.entry.id);
  const bNode = tree[0].children.find((n) => n.entry.id === bb);
  branchOk = branchOk && rootChildren.includes(bb) && rootChildren.includes(bs) &&
    bNode !== undefined && bNode.children.length === 1 && bNode.children[0].entry.id === bc;
  branchOk = branchOk && session.leafId(srcPath) === bd;
  // 活跃分支 = ba → bs → bd（bb/bc 是被放弃分支，不进上下文）
  const branchCtx = session.buildSessionContext(srcPath);
  branchOk = branchOk && branchCtx.messages.length === 3 &&
    branchCtx.messages[0].content === "branch-a" &&
    branchCtx.messages[1].content === "branch alt" &&
    branchCtx.messages[2].content === "branch-d";

  // fork 完整 clone（缺省 leaf）：只复制活跃分支
  const forkFullPath = dir + "/fork-full.jsonl";
  const forkFullId = session.forkSession(srcPath, forkFullPath);
  const forkFullRecs = records(forkFullPath);
  let forkOk = forkFullRecs[0].type === "session" && forkFullRecs[0].version === 3 &&
    forkFullRecs[0].id === forkFullId && forkFullRecs[0].id !== srcSid &&
    forkFullRecs[0].parentSession === srcPath && forkFullRecs[0].cwd === "/tmp/branch";
  const forkFullEntries = forkFullRecs.slice(1);
  forkOk = forkOk && forkFullEntries.length === 3 &&
    forkFullEntries.map((e) => e.id).join(",") === [ba, bs, bd].join(",") &&
    forkFullEntries[0].parentId === null && forkFullEntries[1].parentId === ba &&
    forkFullEntries[2].parentId === bs;
  forkOk = forkOk && session.loadContext(forkFullPath).map((m) => m.content).join("|") ===
    "branch-a|branch alt|branch-d";

  // fork 指定 fromId：复制被放弃分支 ba → bb → bc
  const forkCutPath = dir + "/fork-cut.jsonl";
  session.forkSession(srcPath, forkCutPath, { fromId: bc });
  const forkCutEntries = records(forkCutPath).slice(1);
  forkOk = forkOk && forkCutEntries.length === 3 &&
    forkCutEntries.map((e) => e.id).join(",") === [ba, bb, bc].join(",") &&
    records(forkCutPath)[0].parentSession === srcPath;

  // resetLeaf(null)：下一次 append 成为新根（允许一棵树多个 root）
  session.resetLeaf(srcPath, null);
  const root2 = session.appendMessage(srcPath, { role: "user", content: "root-two" });
  const roots2 = session.getTree(srcPath);
  branchOk = branchOk && roots2.length === 2 && roots2.some((n) => n.entry.id === root2) &&
    session.leafId(srcPath) === root2;
  await sleep(0);

  // ---- 迁移：v1 线性无 parentId → v2 链 → v3；盘上文件不改（读路径迁移）----
  const v1Ts = "2026-01-01T00:00:00.000Z";
  const v1Path = dir + "/v1-linear.jsonl";
  append(v1Path, JSON.stringify({
    type: "session", version: 1, id: "v1session", timestamp: v1Ts, cwd: "/tmp/v1",
  }));
  append(v1Path, JSON.stringify({
    type: "message", timestamp: v1Ts, message: { role: "user", content: "v1-one" },
  }));
  append(v1Path, JSON.stringify({
    type: "message", timestamp: v1Ts,
    message: { role: "assistant", content: [{ type: "text", text: "v1-two" }] },
  }));
  await sleep(0);

  const v1Tree = session.getTree(v1Path);
  const v1Entries = flattenTree(v1Tree);
  const v1Ctx = session.loadContext(v1Path);
  let migrateV1Ok = v1Tree.length === 1 && v1Entries.length === 2 &&
    v1Entries[0].parentId === null && v1Entries[1].parentId === v1Entries[0].id &&
    ID_RE.test(v1Entries[0].id) && ID_RE.test(v1Entries[1].id) &&
    v1Ctx.length === 2 && v1Ctx[0].content === "v1-one" && v1Ctx[1].content[0].text === "v1-two" &&
    session.meta(v1Path).version === 3;
  // 迁移只发生在读路径：盘上 header 仍为 v1（append-only 不重写历史）
  migrateV1Ok = migrateV1Ok && records(v1Path)[0].version === 1;

  // v2 fixture：hookMessage entry → v3 custom
  const v2Path = dir + "/v2-hook.jsonl";
  append(v2Path, JSON.stringify({
    type: "session", version: 2, id: "v2session", timestamp: v1Ts, cwd: "/tmp/v2",
  }));
  append(v2Path, JSON.stringify({
    type: "hookMessage", id: "aa000001", parentId: null, timestamp: v1Ts,
    customType: "ext.hook", data: { v: 2 },
  }));
  append(v2Path, JSON.stringify({
    type: "message", id: "aa000002", parentId: "aa000001", timestamp: v1Ts,
    message: { role: "user", content: "v2-hello" },
  }));
  await sleep(0);

  const v2Tree = session.getTree(v2Path);
  const v2Entries = flattenTree(v2Tree);
  let migrateV2Ok = v2Entries.length === 2 && v2Entries[0].type === "custom" &&
    v2Entries[0].customType === "ext.hook" && v2Entries[0].data.v === 2 &&
    v2Entries[1].parentId === v2Entries[0].id &&
    session.loadContext(v2Path).map((m) => m.content).join("|") === "v2-hello" &&
    session.meta(v2Path).version === 3;
  // 纯迁移函数：确定性 id/链、hookMessage→custom（entry type + legacy role）、不改入参
  const migrateInput = [
    { type: "session", version: 1, id: "pure", timestamp: v1Ts, cwd: "/tmp" },
    { type: "message", timestamp: v1Ts, message: { role: "user", content: "pure-1" } },
    {
      type: "hookMessage", timestamp: v1Ts,
      message: { role: "hookMessage", content: [{ type: "text", text: "pure-2" }] },
    },
  ];
  const migrated = session.migrateEntries(migrateInput);
  const migratePureOk = migrated[0].version === 3 &&
    ID_RE.test(migrated[1].id) && migrated[1].parentId === null &&
    migrated[2].parentId === migrated[1].id &&
    migrated[2].type === "custom" && migrated[2].message.role === "custom" &&
    migrateInput[0].version === 1 && migrateInput[2].type === "hookMessage" &&
    migrateInput[2].message.role === "hookMessage";
  // 迁移幂等：v3 记录原样返回
  const migratedAgain = session.migrateEntries(migrated);
  migrateV1Ok = migrateV1Ok && migratedAgain[1].id === migrated[1].id;
  await sleep(0);

  // ---- 兼容桥：Anthropic ChatMessage → pi message/toolResult → loadContext round-trip ----
  const compatPath = dir + "/compat.jsonl";
  session.createSession(compatPath, session.genId(), "/tmp/compat");
  const chatAssistant = {
    role: "assistant",
    content: [
      { type: "text", text: "let me check" },
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } },
    ],
    model: "claude-x",
    stopReason: "tool_use",
  };
  session.appendMessage(compatPath, chatAssistant);
  session.appendMessage(compatPath, {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_1", content: "sunny", is_error: false },
      { type: "tool_result", tool_use_id: "toolu_2", content: "rainy", is_error: true },
    ],
  });
  session.appendMessage(compatPath, { role: "user", content: "plain followup" });
  await sleep(0);

  const compatRecs = records(compatPath).slice(1);
  const compatMsgs = compatRecs.filter((e) => e.type === "message");
  const toolResultRecs = compatMsgs.filter((e) => e.message.role === "toolResult");
  let compatRoundtripOk = compatMsgs.length === 4 && toolResultRecs.length === 2 &&
    toolResultRecs[0].message.toolCallId === "toolu_1" &&
    toolResultRecs[0].message.toolName === "get_weather" &&
    toolResultRecs[0].message.content[0].text === "sunny" &&
    toolResultRecs[1].message.toolCallId === "toolu_2" &&
    toolResultRecs[1].message.isError === true;
  const loaded = session.loadContext(compatPath);
  compatRoundtripOk = compatRoundtripOk && loaded.length === 3 &&
    loaded[0].role === "assistant" &&
    JSON.stringify(loaded[0].content) === JSON.stringify(chatAssistant.content) &&
    loaded[0].model === "claude-x" && loaded[0].stopReason === "tool_use";
  compatRoundtripOk = compatRoundtripOk && loaded[1].role === "user" &&
    Array.isArray(loaded[1].content) && loaded[1].content.length === 2 &&
    loaded[1].content[0].type === "tool_result" &&
    loaded[1].content[0].tool_use_id === "toolu_1" &&
    loaded[1].content[0].content === "sunny" && loaded[1].content[0].is_error === false &&
    loaded[1].content[1].tool_use_id === "toolu_2" &&
    loaded[1].content[1].is_error === true;
  compatRoundtripOk = compatRoundtripOk && loaded[2].role === "user" &&
    loaded[2].content === "plain followup";
  await sleep(0);

  // ---- pi 形状 fixture（toolResult + system patch）：buildSessionContext 保真读取 ----
  const piPath = dir + "/pi-fixture.jsonl";
  const piTs = "2026-02-01T00:00:00.000Z";
  append(piPath, JSON.stringify({
    type: "session", version: 3, id: "pifixture", timestamp: piTs, cwd: "/tmp/pi",
  }));
  append(piPath, JSON.stringify({
    type: "message", id: "a1000001", parentId: null, timestamp: piTs,
    message: {
      role: "system",
      content: "",
      sections: { base: "SYS-BASE", extra: "SYS-EXTRA" },
      toolsAdded: [
        { name: "get_weather", description: "weather" },
        { name: "Read", description: "read file" },
      ],
    },
  }));
  append(piPath, JSON.stringify({
    type: "message", id: "a1000002", parentId: "a1000001", timestamp: piTs,
    message: { role: "user", content: "hello" },
  }));
  append(piPath, JSON.stringify({
    type: "model_change", id: "a1000003", parentId: "a1000002", timestamp: piTs,
    provider: "anthropic", modelId: "claude-x",
  }));
  append(piPath, JSON.stringify({
    type: "thinking_level_change", id: "a1000004", parentId: "a1000003", timestamp: piTs,
    thinkingLevel: "medium",
  }));
  append(piPath, JSON.stringify({
    type: "message", id: "a1000005", parentId: "a1000004", timestamp: piTs,
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "checking" },
        { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } },
      ],
    },
  }));
  append(piPath, JSON.stringify({
    type: "message", id: "a1000006", parentId: "a1000005", timestamp: piTs,
    message: {
      role: "toolResult", toolCallId: "call_1", toolName: "get_weather",
      content: [{ type: "text", text: "21C" }], isError: false,
    },
  }));
  append(piPath, JSON.stringify({
    type: "usage", id: "a1000007", parentId: "a1000006", timestamp: piTs,
    kind: "turn", provider: "anthropic", model: "claude-x",
    usage: { input: 11, output: 7, cacheRead: 5, cacheWrite: 2 },
  }));
  append(piPath, JSON.stringify({
    type: "label", id: "a1000008", parentId: "a1000007", timestamp: piTs,
    targetId: "a1000002", label: "start",
  }));
  append(piPath, JSON.stringify({
    type: "custom", id: "a1000009", parentId: "a1000008", timestamp: piTs,
    customType: "ext", data: { note: true },
  }));
  append(piPath, JSON.stringify({
    type: "session_info", id: "a100000a", parentId: "a1000009", timestamp: piTs,
    name: "pi fixture",
  }));
  append(piPath, JSON.stringify({
    type: "message", id: "a100000b", parentId: "a100000a", timestamp: piTs,
    message: {
      role: "system",
      content: "",
      sections: { extra: null, added: "SYS-ADDED" },
      toolsRemoved: [{ name: "Read" }],
      toolsAdded: [{ name: "Bash", description: "shell" }],
    },
  }));
  append(piPath, JSON.stringify({
    type: "custom_message", id: "a100000c", parentId: "a100000b", timestamp: piTs,
    customType: "note", content: "note text", display: true,
  }));
  await sleep(0);

  const piCtx = session.buildSessionContext(piPath);
  const piRoles = piCtx.messages.map((m) => m.role);
  const piToolNames = piCtx.tools.map((t) => t.name);
  let piFixtureOk = piRoles.join(",") === "system,user,assistant,toolResult,system,user" &&
    piCtx.messages[1].content === "hello" &&
    piCtx.messages[2].content[1].type === "tool_use" &&
    piCtx.messages[3].toolCallId === "call_1" &&
    piCtx.messages[3].content[0].text === "21C" &&
    piCtx.messages[5].content === "note text";
  // system replay：首条快照 → 后续按名 patch（null 删除）+ 工具增删
  piFixtureOk = piFixtureOk && piCtx.sections.base === "SYS-BASE" &&
    piCtx.sections.added === "SYS-ADDED" && !("extra" in piCtx.sections) &&
    piToolNames.join(",") === "get_weather,Bash";
  // 模型态取 path 上最新 model_change / thinking_level_change
  piFixtureOk = piFixtureOk && piCtx.provider === "anthropic" && piCtx.modelId === "claude-x" &&
    piCtx.thinkingLevel === "medium";
  // usage/custom/label/session_info 不进上下文；system 不进 loadContext chat 数组
  const piLoaded = session.loadContext(piPath);
  piFixtureOk = piFixtureOk && piCtx.messages.length === 6 &&
    piLoaded.map((m) => m.role).join(",") === "user,assistant,user,user" &&
    !piLoaded.some((m) => m.role === "system");
  await sleep(0);

  print(
    JSON.stringify({
      kind: "selftest",
      // M1-b 基线
      idOk,
      isoOk,
      headerOk,
      headerVersion: header.version,
      treeOk,
      contextRoles,
      metaOk,
      listOk,
      batchOk,
      normalizeOk,
      idempotentOk,
      // M10 保真
      entryTypesOk,
      compactionOk,
      compactionRetainNoneOk,
      contextEditOk,
      branchOk,
      forkOk,
      migrateV1Ok,
      migrateV2Ok,
      migratePureOk,
      compatRoundtripOk,
      piFixtureOk,
    })
  );
}

await main();
