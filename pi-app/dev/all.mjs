#!/usr/bin/env bun
// bun run dev:all：并行起开发夹具（dev:harness）与 Vite dev server，
// 两路的输出都透传到本终端；Ctrl-C 把两个孩子一起收掉。
import { spawn } from "node:child_process";

const children = [];

function run(name, command, args) {
  const child = spawn(command, args, { stdio: ["inherit", "inherit", "inherit"] });
  children.push(child);
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) console.error(`[${name}] 退出（exitCode ${code}）`);
  });
}

run("harness", process.execPath, ["dev/harness-server.mjs"]);
run("vite", process.execPath, ["node_modules/vite/bin/vite.js"]);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const child of children) child.kill("SIGTERM");
    process.exit(0);
  });
}

// 任何一个孩子退了就把另一路也收掉，不留下半个孤儿
children[0].on("exit", () => children[1]?.kill("SIGTERM"));
children[1].on("exit", () => children[0]?.kill("SIGTERM"));
