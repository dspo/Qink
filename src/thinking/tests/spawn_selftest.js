// engine:process spawn 自测（M15-a）：长活子进程行式 stdin/stdout。
// 经 `harness run tests/spawn_selftest.js` 执行（ctest spawn_js）；失败抛错（CLI 非 0），
// 结果以 {"kind":"spawnselftest",...,"ok":true} raw JSON 写 stdout（print）。
// 覆盖：write/readLine 往返（含空行/自动补换行）、并发 readLine FIFO、EOF → null、
// 自然退出码、kill 整组 → exited 128+SIGKILL 且幂等、cwd 尊重与错误面、
// 退出后 write 抛可捕获 Error。会话结束由 finalizer kill+join（gc_obj_list 硬验收）。
import { print } from "engine:runtime";
import { spawn } from "engine:process";

const r = { kind: "spawnselftest" };

// ---- 行式往返 + 并发 readLine FIFO + kill ----
{
  const p = spawn(`while IFS= read -r l; do printf '%s\n' "$l"; done`);
  r.pidPositive = Number.isInteger(p.pid) && p.pid > 0;

  p.write("alpha");
  p.write("beta\n"); // 已有换行：不再补
  p.write(""); // 空行
  r.roundtrip1 = (await p.readLine()) === "alpha";
  r.roundtrip2 = (await p.readLine()) === "beta";
  r.emptyLine = (await p.readLine()) === "";

  // 先挂起 3 个 readLine，再乱序写：按 FIFO 交付
  const waits = [p.readLine(), p.readLine(), p.readLine()];
  p.write("x");
  p.write("y");
  p.write("z");
  const got = await Promise.all(waits);
  r.fifo = got.join(",") === "x,y,z";

  const exited = p.exited;
  p.kill();
  p.kill(); // 幂等
  r.killExitCode = (await exited) === 128 + 9; // SIGKILL 的 shell 惯例
}

// ---- 自然退出：EOF → null；exited 给退出码 ----
{
  const p = spawn("printf 'one\\ntwo'; exit 7");
  r.finalPartialLine = (await p.readLine()) === "one";
  r.finalPartialLine2 = (await p.readLine()) === "two";
  r.eofNull = (await p.readLine()) === null;
  r.naturalExitCode = (await p.exited) === 7;
}

// ---- cwd 尊重 + spawn 失败错误面 ----
{
  const p = spawn("pwd", { cwd: "/tmp" });
  const line = await p.readLine();
  r.cwd = line === "/tmp" || line === "/private/tmp"; // macOS /tmp → /private/tmp
  await p.exited;

  let threw = false;
  try {
    spawn("echo hi", { cwd: "/no/such/dir-m15a" });
  } catch {
    threw = true;
  }
  r.cwdError = threw;
}

// ---- 退出后 write：可捕获 Error（非 SIGPIPE/崩溃）----
{
  const p = spawn("true");
  await p.exited;
  r.afterExitEof = (await p.readLine()) === null;
  let threw = false;
  try {
    p.write("late");
  } catch {
    threw = true;
  }
  r.writeAfterExitThrows = threw;
}

const failures = Object.entries(r)
  .filter(([key, value]) => key !== "kind" && value !== true)
  .map(([key]) => key);
if (failures.length > 0) {
  throw new Error("spawn selftest failed: " + failures.join(","));
}
print(JSON.stringify({ ...r, ok: true }));
