// JS 工具框架 + 内置 FS 工具 focused 自测（M2-b）：defineTool/allTools/getTool 形状、
// dispatch 校验/未知工具/异常收敛、Write/Read（[path#tag] 头 + 编号行 + offset/limit +
// 截断续读）、Edit（hashline patch：Read 取 tag → SWAP → 连编 → stale/无头错误面）、
// Ls、Grep（行匹配 / ignoreCase / limit / 二进制跳过 / 单文件）、Glob（* / ** / basename）。
// 经 `harness run tests/tools_selftest.js` 执行（e2e_test.py 断言）；
// 全部经 dispatch 驱动（无 LLM）。结果以 {"kind":"toolselftest",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { print, sleep } from "engine:runtime";
import * as fs from "engine:fs";
import { hash as engineHash } from "engine:edit";
import { defineTool, getTool, allTools, dispatch } from "../business/tools.js";
import "../business/tools/fs.js";  // 内置 FS 工具（side-effect 注册）

// mkdtemp 式临时目录：固定唯一子目录（时间戳 + 随机数），结束时 remove 清理。
const dir = "/tmp/tjs-tools-selftest-" + Date.now() + "-" + Math.floor(Math.random() * 1e9);
const dirAbs = fs.absolute_path(dir);  // macOS /tmp → /private/tmp：输出断言用归一后路径

async function main() {
  const r = {};
  fs.mkdir(dir);

  // ---- 框架：defineTool / getTool / allTools 形状（execute 不出框架）----
  defineTool({
    name: "tjs_echo",
    description: "test echo",
    input_schema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
    execute: async (args) => ({ output: args.msg }),
  });
  defineTool({
    name: "tjs_boom",
    execute: async () => { throw new Error("boom-marker"); },
  });
  const names = allTools().map((t) => t.name);
  r.frameworkOk =
    getTool("Read") !== null && getTool("tjs_echo") !== null && getTool("nope-xyz") === null &&
    ["Read", "Write", "Edit", "Ls", "Grep", "Glob"].every((n) => names.includes(n)) &&
    allTools().every((t) =>
      JSON.stringify(Object.keys(t)) === JSON.stringify(["name", "description", "input_schema"]) &&
      t.input_schema && t.input_schema.type === "object");
  await sleep(0);

  // ---- dispatch：未知工具 / 校验（required + type）/ execute 异常，统一 isError 收敛 ----
  // M14-a：校验文案改为编译型 schema 的 JSON Pointer 路径格式（err 面形状不变）。
  const unknown = await dispatch("nope-xyz", {});
  const missing = await dispatch("Write", { content: "x" });
  const badType = await dispatch("Read", { path: 42 });
  const echo = await dispatch("tjs_echo", { msg: "hi" });
  const boom = await dispatch("tjs_boom", {});
  r.dispatchOk =
    unknown.isError === true && unknown.output === "unknown tool: nope-xyz" &&
    missing.isError === true && missing.output.startsWith("Write: invalid arguments: ") &&
    missing.output.includes('missing required property "path"') &&
    badType.isError === true && badType.output.startsWith("Read: invalid arguments: ") &&
    badType.output.includes("/path: expected string, got number") &&
    echo.isError === false && echo.output === "hi" &&
    boom.isError === true && boom.output.includes("boom-marker");
  await sleep(0);

  // ---- Write：确认输出 + 字节数 + 落盘回读 ----
  const NOTES_TXT = "hello world\nfind me here\nbye";
  const w = await dispatch("Write", { path: dir + "/notes.txt", content: NOTES_TXT });
  const notes = dir + "/notes.txt";
  r.writeOk =
    w.isError === false && w.output.startsWith("Wrote file: " + dirAbs + "/notes.txt") &&
    w.output.includes("(28 bytes)") && fs.read_file(notes) === NOTES_TXT;
  await sleep(0);

  // ---- Read：[path#tag] 头 + 编号行 / offset / limit（tag = engine:edit.hash 整文件指纹）----
  const notesTag = engineHash(NOTES_TXT);
  const notesHeader = "[" + dirAbs + "/notes.txt#" + notesTag + "]";
  const r1 = await dispatch("Read", { path: notes });
  const r2 = await dispatch("Read", { path: notes, offset: 2 });
  const r3 = await dispatch("Read", { path: notes, offset: 1, limit: 2 });
  const r4 = await dispatch("Write", { path: dir + "/empty.txt", content: "" })
    .then(() => dispatch("Read", { path: dir + "/empty.txt" }));
  r.readOk =
    r1.output === notesHeader + "\n1:hello world\n2:find me here\n3:bye" &&
    r2.output === notesHeader + "\n2:find me here\n3:bye" &&
    r3.output === notesHeader + "\n1:hello world\n2:find me here" && !r3.output.includes("3:bye") &&
    r4.output.startsWith("[empty file");
  await sleep(0);

  // ---- Read 截断：2500 行 → 头 + head 连续 2000 行 + 下一 offset 提示 ----
  let big = "";
  for (let i = 1; i <= 2500; i++) big += "line-" + i + "\n";
  await dispatch("Write", { path: dir + "/big.txt", content: big });
  const bigHeader = "[" + dirAbs + "/big.txt#" + engineHash(big) + "]";
  const rt = await dispatch("Read", { path: dir + "/big.txt" });
  r.truncOk =
    rt.isError === false &&
    rt.output.startsWith(bigHeader + "\n1:line-1\n") &&
    rt.output.includes("\n2000:line-2000\n\n[read truncated") &&
    rt.output.includes("offset 2001") && !rt.output.includes("line-2001");
  const rt2 = await dispatch("Read", { path: dir + "/big.txt", offset: 2001, limit: 1 });
  r.truncOk = r.truncOk && rt2.output === bigHeader + "\n2001:line-2001";
  await sleep(0);

  // ---- Edit：hashline patch——Read 头取 tag → SWAP → 连编（新 tag 直用）----
  // e1：SWAP 2（行号引用原始文件）。
  const e1 = await dispatch("Edit", {
    path: notes,
    patch: "[" + dirAbs + "/notes.txt#" + notesTag + "]\nSWAP 2.=2:\n+found you",
  });
  const e1Header = e1.isError === false ? e1.output.split("\n")[0] : "";
  const newTagOk = e1.isError === false && e1Header.startsWith("[" + dirAbs + "/notes.txt#") &&
    e1Header.endsWith("]") && e1Header !== notesHeader;
  r.editOk =
    newTagOk && e1.output.includes("-find me here") && e1.output.includes("+found you") &&
    fs.read_file(notes) === "hello world\nfound you\nbye";
  await sleep(0);

  // e2：连编——直接用 e1 返回的新 tag（RE-GROUND AFTER EVERY EDIT 契约）。
  const e1Tag = e1Header.slice(e1Header.indexOf("#") + 1, -1);
  const e2 = await dispatch("Edit", {
    path: notes,
    patch: "[" + dirAbs + "/notes.txt#" + e1Tag + "]\nINS.POST 3:\n+appended",
  });
  r.editOk = r.editOk && e2.isError === false &&
    fs.read_file(notes) === "hello world\nfound you\nbye\nappended";
  await sleep(0);

  // ---- Edit 错误面：stale tag（漂移）+ 无 [PATH#TAG] 头 ----
  await dispatch("Write", { path: dir + "/dup.txt", content: "dup\nmid\ndup" });
  const stale = await dispatch("Edit", {
    path: notes,
    patch: "[" + dirAbs + "/notes.txt#" + notesTag + "]\nSWAP 1.=1:\n+x",
  });
  const noHeader = await dispatch("Edit", { path: notes, patch: "DEL 1" });
  r.editErrorsOk =
    stale.isError === true && stale.output.includes("stale tag") &&
    noHeader.isError === true && noHeader.output.includes("no [PATH#TAG] section") &&
    fs.read_file(notes) === "hello world\nfound you\nbye\nappended";  // 错误路径不动盘
  await sleep(0);

  // ---- 后续 Ls/Grep/Glob 共用 fixture：大小写样本 / 伪二进制 / 嵌套文件 ----
  await dispatch("Write", { path: dir + "/Case.txt", content: "MiXeD CaSe MaRkEr" });
  await dispatch("Write", { path: dir + "/bin.txt", content: "abc\u0000def" });
  await dispatch("Write", { path: dir + "/deep/nested/x.md", content: "markdown file with NEEDLE here" });
  await sleep(0);

  // ---- Ls：名字列表（长格式加 kind/size/mtime 列）----
  const ls = await dispatch("Ls", { path: dir });
  const lsl = await dispatch("Ls", { path: dir, long: true });
  const cwd = await dispatch("Ls", {});  // 默认 path = 进程 cwd
  const longRows = lsl.output.split("\n");
  r.lsOk =
    ls.isError === false && ["notes.txt", "dup.txt", "big.txt", "empty.txt"].every((n) => ls.output.includes(n)) &&
    ls.output.includes("deep/") &&
    lsl.output.includes("notes.txt") && /\d{4}-\d{2}-\d{2}T/.test(lsl.output) &&
    longRows.some((l) => l.startsWith("d ")) && longRows.some((l) => /\d+(\.\d+)?[BKMG] /.test(l)) &&
    cwd.isError === false && cwd.output.length > 0;
  await sleep(0);

  // ---- Grep：行匹配 / ignoreCase / limit / 二进制跳过 / 单文件 ----
  const g1 = await dispatch("Grep", { pattern: "found you", path: dir });
  const g2 = await dispatch("Grep", { pattern: "mixed case marker", path: dir });
  const g3 = await dispatch("Grep", { pattern: "mixed case marker", path: dir, ignoreCase: true });
  const g4 = await dispatch("Grep", { pattern: "line-", path: dir, limit: 3 });
  const g5 = await dispatch("Grep", { pattern: "def", path: dir });  // 仅 bin.txt 含（应被二进制探测跳过）
  const g6 = await dispatch("Grep", { pattern: "NEEDLE", path: dir + "/deep/nested/x.md" });
  const g4lines = g4.output.split("\n");
  r.grepOk =
    g1.isError === false && g1.output === "notes.txt:2:found you" &&
    g2.output === "No matches found" &&
    g3.output === "Case.txt:1:MiXeD CaSe MaRkEr" &&
    g4lines.length === 4 && g4lines[0] === "big.txt:1:line-1" && g4.output.includes("[results limited to 3") &&
    g5.output === "No matches found" &&
    g6.output === "x.md:1:markdown file with NEEDLE here";
  await sleep(0);

  // ---- Glob：*（root）/ basename 任意深度 / ** 跨目录 ----
  const f1 = await dispatch("Glob", { pattern: "*.txt", path: dir });
  const f2 = await dispatch("Glob", { pattern: "**/*.md", path: dir });
  const f3 = await dispatch("Glob", { pattern: "*.md", path: dir });  // 无 '/' → basename 任意深度
  const f4 = await dispatch("Glob", { pattern: "deep/**", path: dir });
  const sortedTxt = ["Case.txt", "big.txt", "bin.txt", "dup.txt", "empty.txt", "notes.txt"].join("\n");
  r.globOk =
    f1.output === sortedTxt &&
    f2.output === "deep/nested/x.md" && f3.output === "deep/nested/x.md" &&
    f4.output === "deep/nested\ndeep/nested/x.md";
  await sleep(0);

  // ---- 清理临时目录（递归 remove 后不可见）----
  fs.remove(dir);
  let cleaned = false;
  try {
    fs.file_info(dir);
  } catch {
    cleaned = true;
  }
  r.cleanupOk = cleaned;

  const ok = r.frameworkOk && r.dispatchOk && r.writeOk && r.readOk && r.truncOk &&
    r.editOk && r.editErrorsOk && r.lsOk && r.grepOk && r.globOk && r.cleanupOk;
  print(JSON.stringify({ kind: "toolselftest", ok, ...r }));
}

await main();
