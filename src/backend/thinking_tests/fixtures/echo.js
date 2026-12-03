// thinking_link_test 交互式入口 fixture（P0c）：确定性回声会话，零网络零 LLM。
// 每 turn：agent_start（payload 带 sessionId，供多会话归属断言）→ JSONL 落盘
// user/assistant 两行 → message_start + 两个 message_update delta + message_end
//（全文）→ agent_end。close 命令收尾（入口 promise 落定 = 会话结束）。
// 同时用于 .qbc 双态对照：harness_qbc_compile 编译后事件序列须与 .js 逐条一致。
import { emit, exit } from "engine:runtime";
import { create_dir } from "engine:fs";
import { append } from "engine:jsonl";
import { onCommand } from "engine:host";

const cfg = globalThis.__config || {};
const sp = cfg.sessionPath;
const sid = cfg.sessionId;

let closeResolve = () => {};
const closed = new Promise((res) => {
  closeResolve = res;
});

function turn(text) {
  emit("agent_start", { session: sid });
  append(sp, JSON.stringify({ type: "message", role: "user", text }));
  emit("message_start", { role: "assistant" });
  emit("message_update", { delta: "ech" });
  emit("message_update", { delta: "o" });
  const reply = "echo:" + text;
  append(sp, JSON.stringify({ type: "message", role: "assistant", text: reply }));
  emit("message_end", { role: "assistant", text: reply });
  emit("agent_end", { session: sid });
}

onCommand((json) => {
  const cmd = JSON.parse(json);
  create_dir(sp.slice(0, sp.lastIndexOf("/")));
  if (cmd.cmd === "user_message") turn(cmd.text);
  else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
