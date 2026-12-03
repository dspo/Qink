// thinking_link_test resync 演练 fixture（P0c）：单命令内发 5000 条 delta
//（> 背压帽 4096，sink 不逐条 drain）触发丢 delta 保状态事件；JSONL 只落 2 行
//（append-only 权威），UI 断档后重 open 走快照 resync，行序/内容确定。
import { emit, exit } from "engine:runtime";
import { create_dir } from "engine:fs";
import { append } from "engine:jsonl";
import { onCommand } from "engine:host";

const cfg = globalThis.__config || {};
const sp = cfg.sessionPath;

let closeResolve = () => {};
const closed = new Promise((res) => {
  closeResolve = res;
});

onCommand((json) => {
  const cmd = JSON.parse(json);
  create_dir(sp.slice(0, sp.lastIndexOf("/")));
  if (cmd.cmd === "user_message") {
    emit("agent_start", {});
    append(sp, JSON.stringify({ type: "message", role: "user", text: cmd.text }));
    // 5000 > 背压帽 4096 即触发丢增量保状态；量级兼顾 Debug 构建时序（60000 在
    // unoptimized 下超 10s 等待窗，Release 2s 内——测试鲁棒性修正）。
    for (let i = 0; i < 5000; i++) emit("message_update", { delta: "x" });
    append(sp, JSON.stringify({ type: "message", role: "assistant", text: "flood" }));
    emit("message_end", { role: "assistant", text: "flood" });
    emit("agent_end", {});
  } else if (cmd.cmd === "close") closeResolve();
});

await closed;
exit(0);
