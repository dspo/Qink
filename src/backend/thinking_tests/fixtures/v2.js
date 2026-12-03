// thinking_link_test HotReload 代际 fixture（P0c）：入口求值即发 entry_version=2
//（模块求值副作用，先于任何命令）——reloadEntry 后新会话的首事件必须携带新代际
// 标记，证明入口已切；echo 语义与 echo.js 相同（命令驱动 turn）。此文件仅 .js
// 形态使用（drain 编排测试），不参与 .qbc 对照。
import { emit, exit } from "engine:runtime";
import { create_dir } from "engine:fs";
import { append } from "engine:jsonl";
import { onCommand } from "engine:host";

const cfg = globalThis.__config || {};
const sp = cfg.sessionPath;
const sid = cfg.sessionId;

emit("entry_version", { version: 2 });

let closeResolve = () => {};
const closed = new Promise((res) => {
  closeResolve = res;
});

onCommand((json) => {
  const cmd = JSON.parse(json);
  create_dir(sp.slice(0, sp.lastIndexOf("/")));
  if (cmd.cmd === "user_message") {
    emit("agent_start", { session: sid });
    append(sp, JSON.stringify({ type: "message", role: "user", text: cmd.text }));
    emit("agent_end", {});
  } else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
