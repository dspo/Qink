// thinking_link_test 滴灌 fixture（attach 延后投递门控）：user_message 后分 20 拍
//（每拍 25ms）发 delta，期间 JSONL 尚未落盘；收尾落 2 行 + message_end + agent_end。
// 用于「在途会话重 attach」的时序断言：快照恒先于后续实时帧到达。
import { emit, exit, sleep } from "engine:runtime";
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

onCommand(async (json) => {
  const cmd = JSON.parse(json);
  if (cmd.cmd === "user_message") {
    create_dir(sp.slice(0, sp.lastIndexOf("/")));
    emit("agent_start", { session: sid });
    for (let i = 0; i < 20; i++) {
      emit("message_update", { delta: "d" });
      await sleep(25);
    }
    append(sp, JSON.stringify({ type: "message", role: "user", text: cmd.text }));
    append(sp, JSON.stringify({ type: "message", role: "assistant", text: "d".repeat(20) }));
    emit("message_end", { role: "assistant", text: "d".repeat(20) });
    emit("agent_end", {});
  } else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
