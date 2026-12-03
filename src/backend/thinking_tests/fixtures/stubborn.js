// thinking_link_test HotReload 强释分支 fixture（P0c）：close/abort 一律不应答、
// 入口永不落定——reloadEntry 的 drain 宽限到点后必须走 Engine 级强释兜底
//（drain 超时强制取消，有界阻塞），不得无限等待。
import { emit } from "engine:runtime";
import { onCommand } from "engine:host";

onCommand((json) => {
  const cmd = JSON.parse(json);
  if (cmd.cmd === "user_message") emit("agent_start", {});
  // close / abort 静默忽略：会话永不落定
});

await new Promise(() => {});
