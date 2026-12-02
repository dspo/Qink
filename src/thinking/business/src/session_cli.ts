// 会话管理 CLI 业务脚本（pi 格式持久化在 JS，architecture.md §18 D3）。
// 宿主经 globalThis.__config 注入 { op, dir, cwd }；结果以 raw JSON 写 stdout（engine:runtime.print），
// 由 CLI 转发（`new` 输出 {"id":...,"path":...}；`list` 输出 [{id,cwd,path},...]）。
import { print } from "engine:runtime";
import { mkdir } from "engine:fs";
import { createSession, genId, listSessions } from "./session.js";

const cfg: Record<string, string | undefined> = globalThis.__config || {};
const dir: string = cfg.dir || "sessions";

if (cfg.op === "new") {
  const id = genId();
  const path = dir + "/" + id + ".jsonl";
  mkdir(dir);
  createSession(path, id, cfg.cwd || "");
  print(JSON.stringify({ id, path }));
} else if (cfg.op === "list") {
  print(JSON.stringify(listSessions(dir)));
} else {
  throw new Error("session_cli: unknown op: " + String(cfg.op));
}
