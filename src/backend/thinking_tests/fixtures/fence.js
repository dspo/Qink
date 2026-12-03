// thinking_link_test root 围栏 fixture（P0c）：user_message 时经 engine:fs 在
// **会话 cwd**（围栏内）写 probe.txt——多会话不同 workspaceRoot 并存时，写目标
// 必须落在各自 root（ThinkingLink 线程绑定路由的端到端证据），且 JSONL 落在
// 会话自己的 sessions 目录。
import { emit, exit } from "engine:runtime";
import { write_file, create_dir } from "engine:fs";
import { append } from "engine:jsonl";
import { onCommand } from "engine:host";

const cfg = globalThis.__config || {};
const sp = cfg.sessionPath;
const sid = cfg.sessionId;

let closeResolve = () => {};
const closed = new Promise((res) => {
  closeResolve = res;
});

onCommand((json) => {
  const cmd = JSON.parse(json);
  create_dir(sp.slice(0, sp.lastIndexOf("/")));
  if (cmd.cmd === "user_message") {
    emit("agent_start", { session: sid });
    write_file(`${cfg.cwd}/probe.txt`, `probe:${sid}:${cmd.text}`);
    append(sp, JSON.stringify({ type: "message", role: "user", text: cmd.text }));
    emit("agent_end", {});
  } else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
