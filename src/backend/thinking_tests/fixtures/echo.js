// thinking_link_test 交互式入口 fixture（P0c）：确定性回声会话，零网络零 LLM。
// 每 turn：agent_start（payload 带 sessionId，供多会话归属断言）→ JSONL 落盘
// user/assistant 两行 → message_start + 两个 message_update delta + message_end
//（全文）→ agent_end。close 命令收尾（入口 promise 落定 = 会话结束）。
// 同时用于 .qbc 双态对照：harness_qbc_compile 编译后事件序列须与 .js 逐条一致。
//
// 落盘形状（评审 M-1）：与真实业务 session.appendMessage 的 pi v3 嵌套形状逐字段
// 一致——{type:"message", id, parentId, timestamp, message:{role, content}}，
// assistant content 为 [{type:"text",text}] 块数组；user content 为 string。
// fixture 不能跨目录 import 业务模块（.qbc 单模块编译，相对导入按虚拟模块名
// 解析不可达），故按同一形状确定性手写——真实业务函数生成的对照资产另见
// tests/fixtures/（bun 脚本直调 business session.appendMessage 生成）。
// 评审 B-4：user/message_end 事件携 entryId（确定性 8-hex，双态对照可复现），
// live 转录行 rowId 即会话 entry id——真实发送后立即 edit/fork 可解析。
// 评审 B-4 e2e：edit_user 经 ThinkingLink.editUserRow → PostCommand 到达本入口，
// 按 dispatch 语义最小实现（分支切 + branch_summary 记账 + 原文重跑 + branch_cut
// 回执），链路（id 解析/命令传输/UI 追加）走生产面。
import { emit, exit } from "engine:runtime";
import { create_dir } from "engine:fs";
import { append, read } from "engine:jsonl";
import { onCommand } from "engine:host";

const cfg = globalThis.__config || {};
const sp = cfg.sessionPath;
const sid = cfg.sessionId;

let closeResolve = () => {};
const closed = new Promise((res) => {
  closeResolve = res;
});

// 确定性 entry id / parentId 链（append-only：与业务 session.appendEntry 同构）。
// id 按既有行数续号：同一会话 JSONL 跨入口重启（恢复演练重 open）id 仍唯一——
// 与业务 genId 的随机 8-hex 不同，这里确定性可复现（.qbc 双态对照按 payload
// 逐条比对，随机 id 会让对照不可复现）。
let seq = 0;
try {
  seq = read(sp).length;
} catch {
  seq = 0; // 首轮：会话文件尚未创建
}
let leaf = null;

function appendEntry(message) {
  seq += 1;
  const id = "ec" + seq.toString(16).padStart(6, "0");
  append(
    sp,
    JSON.stringify({
      type: "message",
      id,
      parentId: leaf,
      timestamp: new Date(0).toISOString(),
      message,
    }),
  );
  leaf = id;
  return id;
}

function turn(text) {
  emit("agent_start", { session: sid });
  const userEntryId = appendEntry({ role: "user", content: text });
  // user 事件随落盘发行（fix6 与真业务 agent.js 同词汇）：发送即上屏的实时转录行
  emit("user", { text, quotesJson: "[]", entryId: userEntryId });
  const reply = "echo:" + text;
  emit("message_start", { role: "assistant" });
  // 两 delta 拼出全文（线上词汇 message_update{delta}）：实时转录归约出的行文本
  // 与 JSONL 快照全文一致（合帧后仍是一条 message_update，序列对照不受影响）
  const half = Math.ceil(reply.length / 2);
  emit("message_update", { delta: reply.slice(0, half) });
  emit("message_update", { delta: reply.slice(half) });
  const assistantEntryId = appendEntry({
    role: "assistant",
    content: [{ type: "text", text: reply }],
  });
  // message_end 随落盘发行（与真业务 agent.js 同词汇，B-4 携 entryId）
  emit("message_end", {
    role: "assistant",
    text: reply,
    entryId: assistantEntryId,
  });
  emit("agent_end", { session: sid });
}

// edit_user 最小落地（评审 B-4 e2e）：语义与业务 dispatch 对齐——分支切到目标行
// 之前（fixture 线性链：目标行 parent 即切点）、branch_summary 记账被弃 leaf、
// branch_cut 回执、随后按新文本重跑一轮（append-only，旧行字节不动）。
function editUser(rowId, newText) {
  const cutId = leaf;
  append(sp, JSON.stringify({
    type: "branch_summary",
    id: "ec" + (++seq).toString(16).padStart(6, "0"),
    parentId: leaf,
    timestamp: new Date(0).toISOString(),
    fromId: rowId,
    summary: "（用户编辑了此前的消息，重跑后续轮）",
  }));
  leaf = "ec" + seq.toString(16).padStart(6, "0");
  emit("branch_cut", { op: "edit_user", rowId, abandonedLeaf: cutId });
  turn(newText);
}

onCommand((json) => {
  const cmd = JSON.parse(json);
  create_dir(sp.slice(0, sp.lastIndexOf("/")));
  if (cmd.cmd === "user_message") turn(cmd.text);
  else if (cmd.cmd === "edit_user" && typeof cmd.newText === "string" && cmd.newText !== "")
    editUser(cmd.rowId, cmd.newText);
  else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
