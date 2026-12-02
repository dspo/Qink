// engine:process 异步 shell exec + Bash 工具 focused 自测（M2-c）：stdout/stderr 捕获、
// 非 0 退出码、超时整组 kill（timedOut=true 且快速）、cwd 尊重、spawn 错误面（可捕获）、
// 大输出排空、Bash 工具（注册 / 装配 stdout+[stderr]+[exit code] / isError / 截断 footer）。
// 经 `harness run tests/bash_selftest.js` 执行（e2e_test.py 断言）；结果以
// {"kind":"bashselftest",...} raw JSON 写 stdout（print），并 emit("bash_selftest") 标记事件。
// exec 在后台线程跑（Promise 桥接），各用例间 await 天然让出；临时目录结束时 remove 清理。
import { emit, print, sleep } from "engine:runtime";
import * as fs from "engine:fs";
import { exec } from "engine:process";
import { allTools, dispatch } from "../business/tools.js";
import "../business/tools/bash.js"; // Bash 工具（side-effect 注册）

// mkdtemp 式临时目录：固定唯一子目录（时间戳 + 随机数），结束时 remove 清理。
const dir = "/tmp/tjs-bash-selftest-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);
const dirAbs = fs.absolute_path(dir); // macOS /tmp → /private/tmp：pwd 断言用归一后路径

// marker 文件存在性（缺文件 → false，可捕获错误面）
function exists(p) {
  try {
    fs.file_info(p);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const r = {};
  fs.mkdir(dir);
  await sleep(0);

  // ---- stdout 捕获 + 正常退出 ----
  const a = await exec("echo hello-tjs");
  r.stdoutOk =
    a.stdout === "hello-tjs\n" && a.stderr === "" && a.exitCode === 0 && a.timedOut === false;

  // ---- 非 0 退出码 ----
  const b = await exec("exit 3");
  r.exitCodeOk = b.exitCode === 3 && b.stdout === "" && b.timedOut === false;

  // ---- stderr 捕获（双流并发）----
  const c = await exec("echo out-line; echo err-line 1>&2");
  r.stderrOk = c.stdout === "out-line\n" && c.stderr === "err-line\n" && c.exitCode === 0;
  await sleep(0);

  // ---- 超时 kill：sleep 5 + timeoutMs=300 → timedOut=true 且快速（不等 5s）----
  const t0 = Date.now();
  const d = await exec("sleep 5", { timeoutMs: 300 });
  const dt = Date.now() - t0;
  r.timeoutOk = d.timedOut === true && dt < 3000;

  // ---- 超时杀整组：后台孙进程的 marker 不得落盘（setsid 独立组 → kill(-pgid) 覆盖）----
  const marker = dir + "/grandchild-survived";
  const e = await exec("sh -c 'sleep 2; touch " + marker + "' & sleep 30", { timeoutMs: 400 });
  await sleep(2300); // 等过孙进程的计划写点
  r.treeKillOk = e.timedOut === true && !exists(marker);
  await sleep(0);

  // ---- cwd 尊重：pwd = 归一化临时目录 ----
  const f = await exec("pwd", { cwd: dir });
  r.cwdOk = f.stdout === dirAbs + "\n";

  // ---- spawn 错误面：cwd 不存在 → Promise reject（可捕获）----
  let spawnCaught = false;
  try {
    await exec("echo hi", { cwd: dir + "/no-such-dir" });
  } catch (errObj) {
    spawnCaught = String(errObj).includes("not a directory");
  }
  r.spawnErrorOk = spawnCaught;

  // ---- 大输出（2MB ≫ 管道缓冲）：并发排空不死锁、cap 内完整 ----
  const g = await exec("yes tjs 2>/dev/null | head -c 2000000");
  r.bigOutOk = g.stdout.length === 2000000 && g.stdout.startsWith("tjs") && g.exitCode === 0;
  await sleep(0);

  // ---- Bash 工具：注册 + 装配（stdout + [stderr] + [exit code]， 形状）+ isError ----
  r.registeredOk = allTools().map((t) => t.name).includes("Bash");
  const h = await dispatch("Bash", { command: "echo tool-out; echo tool-err 1>&2; exit 7" });
  r.toolOk =
    h.isError === true &&
    h.output === "tool-out\n\n[stderr]\ntool-err\n\n[exit code: 7]" &&
    h.details && h.details.exitCode === 7 && h.details.timedOut === false;

  // ---- Bash 工具超时：isError + timedOut details + 快速 ----
  const t1 = Date.now();
  const i = await dispatch("Bash", { command: "sleep 5", timeout: 300 });
  r.toolTimeoutOk =
    i.isError === true && i.details && i.details.timedOut === true && Date.now() - t1 < 3000;

  // ---- Bash 工具截断：2500 行 → 头连续 2000 行 + 原始尺寸 footer（装配后整体截断，
  // total 含 [exit code] 段行，故为 2502）----
  const j = await dispatch("Bash", { command: "awk 'BEGIN{for(i=1;i<=2500;i++) print \"L\"i}'" });
  const jLines = j.output.split("\n");
  r.truncOk =
    j.output.includes("L1\n") && j.output.includes("L2000") && !j.output.includes("L2500") &&
    j.output.includes("[output truncated: showing 2000 of 2502 lines") &&
    jLines.length >= 2000;

  // ---- cwd 参数贯通工具面 ----
  const k = await dispatch("Bash", { command: "pwd", cwd: dir });
  r.toolCwdOk = k.isError === false && k.output === dirAbs + "\n\n[exit code: 0]";
  await sleep(0);

  // ---- 清理临时目录（递归 remove 后不可见）----
  fs.remove(dir);
  r.cleanupOk = !exists(dir);

  const allOk =
    r.stdoutOk && r.exitCodeOk && r.stderrOk && r.timeoutOk && r.treeKillOk && r.cwdOk &&
    r.spawnErrorOk && r.bigOutOk && r.registeredOk && r.toolOk && r.toolTimeoutOk &&
    r.truncOk && r.toolCwdOk && r.cleanupOk;
  print(JSON.stringify({ kind: "bashselftest", ok: allOk, ...r }));
  emit("bash_selftest", { ok: allOk }); // 事件观测面 marker（宿主 events）
  if (!allOk) throw new Error("bash_selftest failed: " + JSON.stringify(r));
}

await main();
