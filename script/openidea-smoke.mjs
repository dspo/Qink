/**
 * OpenIDEA 集成协议级冒烟（P0）：直接驱动 openidea-server --stdio，不经过 GUI。
 *   1. initialize 握手（协议 v4）；
 *   2. commands 内省 → 与 src/bindings.ts 的桌面命令集 diff（覆盖报告）；
 *   3. 开项目 → 开文档 → 保存；
 *   4. 终端 spawn/write/kill + 吞吐测量（cat 大文件）；
 *   5. 关项目、关 stdin 优雅退出。
 * 逐条 PASS/FAIL，退出码非 0 即失败。覆盖明细写 build/openidea-coverage.json。
 * 用法：node script/openidea-smoke.mjs [--server <path>]
 */
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = process.env.OPENIDEA_SRC || join(ROOT, "build/openidea-src");
const serverIdx = process.argv.indexOf("--server");
const SERVER = serverIdx > 0 ? process.argv[serverIdx + 1] : join(SRC, ".cargo-out/release/openidea-server");
const EXPECTED_PROTOCOL = 4;
const WINDOW = "smoke";

let failures = 0;
function report(ok, name, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
}

// ---- Content-Length 帧 ----
function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

const home = mkdtempSync(join(tmpdir(), "openidea-smoke-home-"));
// 真实路径（非 /tmp 符号链接）：macOS /tmp→/private/tmp，ignore crate 的
// walker 不跟随符号链接根，fixture 放 /tmp 会扫不到文件
const project = mkdtempSync(join(ROOT, "build", "oi-smoke-project-"));
writeFileSync(join(project, "a.txt"), "hello world\nsecond line\n");
mkdirSync(join(project, "src"));
writeFileSync(join(project, "src", "main.ts"),
  'export function greet(name: string): string {\n  return `hello ${name}`;\n}\n\nconsole.log(greet("steer"));\n');
writeFileSync(join(project, "package.json"), '{"name":"oi-smoke","version":"1.0.0"}\n');
writeFileSync(join(project, "README.md"), "# OI Smoke\n\nFixture project.\n");
const BIG = join(project, "big.txt");
const bigLine = "0123456789abcdef".repeat(64) + "\n"; // 1 KiB/行
writeFileSync(BIG, bigLine.repeat(8192)); // 8 MiB
// fixture 照真实项目形态：git 仓库 + 源文件（搜索/源根断言依赖 src/main.ts
// 存在；早期版本漏建源文件导致搜索空命中，曾误判为集成缺陷）
execSync("git init -q && git add -A && git -c user.email=smoke@local -c user.name=smoke commit -qm init", { cwd: project });

const proc = spawn(SERVER, ["--stdio"], {
  cwd: homedir(),
  env: { ...process.env, OPENIDEA_SERVER_HOME: home, OPENIDEA_LOG: process.env.OPENIDEA_LOG || "warn" },
  stdio: ["pipe", "pipe", "pipe"],
});
let stderrTail = ""; let stderrAll = "";
proc.stderr.on("data", (d) => {
  stderrAll += d.toString();
  stderrTail = (stderrTail + d.toString()).split("\n").slice(-50).join("\n");
});

let nextId = 1;
const pending = new Map();
const channelHandlers = new Map();
let buf = Buffer.alloc(0);
proc.stdout.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  while (true) {
    const headerEnd = buf.indexOf("\r\n\r\n");
    if (headerEnd < 0) break;
    const headers = buf.subarray(0, headerEnd).toString();
    const m = /Content-Length:\s*(\d+)/i.exec(headers);
    if (!m) { buf = Buffer.alloc(0); break; }
    const len = Number(m[1]);
    const start = headerEnd + 4;
    if (buf.length < start + len) break;
    const body = buf.subarray(start, start + len).toString("utf8");
    buf = buf.subarray(start + len);
    let msg;
    try { msg = JSON.parse(body); } catch { continue; }
    if ("result" in msg || "error" in msg) {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); msg.error ? p.reject(msg.error) : p.resolve(msg.result); }
    } else if (msg.method === "channel") {
      const h = channelHandlers.get(msg.params?.id);
      if (h) h(msg.params?.data);
    }
    // event/plugin 通知：冒烟不消费
  }
});

function request(method, params, timeoutMs = 30000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    proc.stdin.write(frame({ jsonrpc: "2.0", id, method, params }));
  });
}

let nextChannel = 1;
async function invoke(cmd, args = {}, channels = {}) {
  const encoded = { ...args };
  for (const [name, handler] of Object.entries(channels)) {
    const id = nextChannel++;
    channelHandlers.set(id, handler);
    encoded[name] = { $channel: id };
  }
  const result = await request("invoke", { window: WINDOW, cmd, args: encoded });
  // 桌面 fallible 命令的信封 {status, data|error}
  if (result && typeof result === "object" && "status" in result) {
    if (result.status === "error") throw result.error;
    return result.data;
  }
  return result;
}

const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));

try {
  // 1. 握手
  const info = await request("initialize", { version: EXPECTED_PROTOCOL });
  report(info?.protocol === EXPECTED_PROTOCOL, "initialize 握手", `server ${info?.version} 协议 ${info?.protocol}`);

  // 2. 覆盖 diff
  const served = new Set(await request("commands"));
  const bindings = readFileSync(join(SRC, "src/bindings.ts"), "utf8");
  const desktop = new Set();
  for (const m of bindings.matchAll(/__TAURI_INVOKE[^(]*\("([a-z_0-9]+)"/g)) desktop.add(m[1]);
  const missing = [...desktop].filter((c) => !served.has(c)).sort();
  const extra = [...served].filter((c) => !desktop.has(c)).sort();
  const groups = {};
  for (const c of missing) {
    const prefix = c.split("_")[0];
    (groups[prefix] ??= []).push(c);
  }
  writeFileSync(join(ROOT, "build/openidea-coverage.json"),
    JSON.stringify({ tag: "v0.1.55", desktopCount: desktop.size, servedCount: served.size, missing, extra, groups }, null, 2));
  report(true, "commands 覆盖", `桌面 ${desktop.size} / 服务端 ${served.size} / 缺口 ${missing.length}（明细 build/openidea-coverage.json）`);
  console.log("     缺口分组：" + Object.entries(groups).map(([k, v]) => `${k}×${v.length}`).join(" "));

  // 3. 项目 + 文档
  await invoke("project_trust_set", { path: project, trusted: true, folder: false });
  const proj = await invoke("open_project", { path: project });
  report(Boolean(proj), "open_project", proj?.name ?? "");
  // 全局搜索（ripgrep 引擎）：fixture 的 src/main.ts 含 greet。
  // roots 异步计算：等 project_roots 非空再搜，否则搜空目录
  const rootsDeadline = Date.now() + 5000;
  let roots = [];
  while (Date.now() < rootsDeadline) {
    roots = (await invoke("project_roots"))?.roots ?? [];
    if (roots.length > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`INFO project_roots — ${roots.length} 个源根（信息性，不计失败）`);
  const runSearch = async (scope, reqId) => {
    const files = [];
    await invoke("search_start", {
      request: reqId,
      query: { pattern: "greet", isRegex: false, caseSensitive: false, wholeWord: false,
               include: [], exclude: [], scope, maxMatches: 100, includeExcluded: true },
    }, { onEvent: (ev) => { if (ev?.type === "file") files.push(ev.file); } });
    await new Promise((r) => setTimeout(r, 1500));
    return files;
  };
  const projectHits = await runSearch({ kind: "project" }, 7);
  report(projectHits.some((f) => JSON.stringify(f).includes("main.ts")), "search_start(project) 命中", `${projectHits.length} 个文件`);
  if (projectHits.length === 0) {
    const dirHits = await runSearch({ kind: "directory", path: project }, 8);
    report(dirHits.some((f) => JSON.stringify(f).includes("main.ts")), "search_start(directory) 命中", `${dirHits.length} 个文件`);
  }

  const doc = await invoke("doc_open", { path: join(project, "a.txt") });
  report(doc?.text?.includes("hello world"), "doc_open", `id=${doc?.id} version=${doc?.version}`);
  await invoke("doc_save", { doc: doc.id });
  report(true, "doc_save");

  // 编辑 → 保存 → 磁盘（TextChange 的 from/to 是 UTF-16 偏移，追加用文本长度）
  const insert = "\nEdited by smoke\n";
  const off = doc.text.length;
  const newVersion = await invoke("doc_edit", {
    doc: doc.id, baseVersion: doc.version, changes: { changes: [{ from: off, to: off, insert }] },
  });
  report(typeof newVersion === "number" && newVersion > doc.version, "doc_edit", `version ${doc.version} → ${newVersion}`);
  await invoke("doc_save", { doc: doc.id });
  report(readFileSync(join(project, "a.txt"), "utf8").includes("Edited by smoke"), "doc_save → 磁盘");

  // 4. 终端
  let termOut = "";
  const term = await invoke("term_spawn", {
    options: { cwd: project, shell: null, args: [], env: {}, cols: 80, rows: 24 },
  }, { onOutput: (data) => { termOut += String(data); } });
  report(Boolean(term?.id), "term_spawn", `id=${term?.id} pid=${term?.pid}`);
  // marker 用 printf 运行时拼装：终端会回显输入，字面 marker 会被输入回显假匹配
  await invoke("term_write", { id: term.id, data: "printf 'STEER_%s_OK\\n' SMOKE\n" });
  const waitMarker = async (marker, ms) => {
    const t0 = Date.now();
    while (!termOut.includes(marker)) {
      if (Date.now() - t0 > ms) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    return true;
  };
  report(await waitMarker("STEER_SMOKE_OK", 15000), "term_write → 输出回环");

  // 吞吐：cat 8 MiB，量 channel 字节速率
  termOut = "";
  const t0 = Date.now();
  await invoke("term_write", { id: term.id, data: `cat '${BIG}'; printf 'STEER_%s_DONE\\n' TP\n` });
  const tpOk = await waitMarker("STEER_TP_DONE", 60000);
  const elapsed = (Date.now() - t0) / 1000;
  const bytes = Buffer.byteLength(termOut, "utf8");
  report(tpOk, "终端吞吐", `${(bytes / 1024 / 1024).toFixed(1)} MiB / ${elapsed.toFixed(2)}s = ${(bytes / 1024 / 1024 / elapsed).toFixed(1)} MiB/s`);
  await invoke("term_kill", { id: term.id });
  report(true, "term_kill");

  // 5. 收尾
  await invoke("close_project");
  report(true, "close_project");
  proc.stdin.end();
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 15000))]);
  report(code === 0, "关 stdin 优雅退出", `exit=${code}`);
  if (code !== 0) proc.kill("SIGKILL");
} catch (e) {
  report(false, "冒烟异常", e?.message ?? String(e));
  console.error("stderr 尾部：\n" + stderrTail);
  proc.kill("SIGKILL");
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}

if (process.env.OPENIDEA_LOG && process.env.OPENIDEA_SMOKE_DEBUG_LOG)
  writeFileSync(process.env.OPENIDEA_SMOKE_DEBUG_LOG, stderrAll);
console.log(failures === 0 ? "SMOKE ALL PASS" : `SMOKE ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);