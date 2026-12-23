// JS 工具框架 + 内置 FS 工具 focused 自测（M2-b）：defineTool/allTools/getTool 形状、
// dispatch 校验/未知工具/异常收敛、Write/Read（[path#tag] 头 + 编号行 + offset/limit +
// 截断续读）、Edit（hashline patch 对齐 oh-my-pi：{input} 单串 → PUT → 连编；`+PUT` fail closed；
// seen 守卫；Write 铸 tag；stale Recovery / mismatch 回赠；无头 / 伪造 tag 错误面）、
// Ls、Grep（按文件分组头 + 行匹配 / ignoreCase / limit / 二进制跳过 / 单文件；头可作 Edit 锚）、
// Glob（* / ** / basename）。
// 经 `harness run tests/tools_selftest.js` 执行（e2e_test.py 断言）；
// 全部经 dispatch 驱动（无 LLM）。结果以 {"kind":"toolselftest",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { print, sleep } from "engine:runtime";
import * as fs from "engine:fs";
import { hash as engineHash } from "engine:edit";  // 纯指纹（夹具用）；铸造走 Read/Write/Grep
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
    w.isError === false && w.output.startsWith("[" + dirAbs + "/notes.txt#" + engineHash(NOTES_TXT) + "]\n") &&
    w.output.includes("Wrote file: " + dirAbs + "/notes.txt (28 bytes)") && fs.read_file(notes) === NOTES_TXT;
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

  // ---- Edit（hashline，对齐 oh-my-pi）：{input} 单串；Read 头取 tag → PUT → 连编（响应行即新行号）----
  // e1：PUT 2.=2（行号引用原始文件）；响应 = 新头 + 新行号编号的预览行。
  const notesHdr = (tag) => "[" + dirAbs + "/notes.txt#" + tag + "]";
  const e1 = await dispatch("Edit", { input: notesHdr(notesTag) + "\nPUT 2.=2:\n+found you" });
  const e1Header = e1.isError === false ? e1.output.split("\n")[0] : "";
  const newTagOk = e1.isError === false && e1Header.startsWith("[" + dirAbs + "/notes.txt#") &&
    e1Header.endsWith("]") && e1Header !== notesHeader;
  r.editOk =
    newTagOk && e1.output.includes("-2:find me here") && e1.output.includes("2:found you") &&
    e1.output.includes("1:hello world") && e1.output.includes("3:bye") &&
    fs.read_file(notes) === "hello world\nfound you\nbye";
  await sleep(0);
  // e2：连编——直接用 e1 返回的新 tag + 响应里的新行号（RE-GROUND AFTER EVERY EDIT 契约）。
  const e1Tag = e1Header.slice(e1Header.indexOf("#") + 1, -1);
  const e2 = await dispatch("Edit", { input: notesHdr(e1Tag) + "\nPUT >3:\n+appended" });
  r.editOk = r.editOk && e2.isError === false && e2.output.includes("4:appended") &&
    fs.read_file(notes) === "hello world\nfound you\nbye\nappended";
  await sleep(0);
  // 模型手滑面：带 `+` 前缀的指令行 fail closed（绝不作文本写入）；缺 input → schema 错误。
  const curTag = engineHash("hello world\nfound you\nbye\nappended");
  const plus = await dispatch("Edit", {
    input: notesHdr(curTag) + "\nPUT 1.=1:\n+hello world\n+PUT 3.=3:\n+oops",
  });
  const noInput = await dispatch("Edit", {});
  r.editGuardOk =
    plus.isError === true && plus.output.includes("never `+`-prefixed") &&
    fs.read_file(notes) === "hello world\nfound you\nbye\nappended" &&
    noInput.isError === true && noInput.output.includes('missing required property "input"');
  await sleep(0);
  // seen 守卫：部分 Read 只许可展示过的行；锚定未展示行 → 拒绝 + 回赠内容；原样重试成功。
  // （夹具用 fs.write_file 落盘：经 Write 工具写入的文件是 Authored，整文件可见，不设限。）
  const ed = dir + "/edit-case";
  fs.mkdir(ed);
  fs.write_file(ed + "/seen.fixture", "s1\ns2\ns3\ns4\n");
  const partial = await dispatch("Read", { path: ed + "/seen.fixture", offset: 1, limit: 2 });
  const pHdr = partial.output.split("\n")[0];
  const blind = await dispatch("Edit", { input: pHdr + "\nPUT 4.=4:\n+S4" });
  const untouched = fs.read_file(ed + "/seen.fixture") === "s1\ns2\ns3\ns4";  // 拒绝路径不动盘
  const blindRetry = await dispatch("Edit", { input: pHdr + "\nPUT 4.=4:\n+S4" });
  r.editSeenOk =
    blind.isError === true && blind.output.includes("never displayed") && blind.output.includes("4:s4") &&
    blind.output.includes("straight retry now succeeds") && untouched &&
    blindRetry.isError === false && fs.read_file(ed + "/seen.fixture") === "s1\ns2\ns3\nS4";
  await sleep(0);
  // Write 铸 tag：返回 [path#tag] 头；其下可锚定任意行（Authored）。
  const w2 = await dispatch("Write", { path: ed + "/authored.fixture", content: "a1\na2\na3\n" });
  const w2Hdr = w2.output.split("\n")[0];
  const anywhere = await dispatch("Edit", { input: w2Hdr + "\nPUT 3.=3:\n+A3" });
  r.editAuthoredOk =
    w2.output.startsWith("[" + dirAbs + "/edit-case/authored.fixture#") && w2.output.includes("Wrote file: ") &&
    anywhere.isError === false && fs.read_file(ed + "/authored.fixture") === "a1\na2\nA3";
  await sleep(0);
  // stale Recovery：外部写（如 Bash 追加）后用过期 tag 编辑未变动行 → 按未变动行重锚。
  fs.write_file(ed + "/drift.fixture", "d1\nd2\nd3\n");
  const dRead = await dispatch("Read", { path: ed + "/drift.fixture" });
  const dHdr = dRead.output.split("\n")[0];
  fs.write_file(ed + "/drift.fixture", "d1\nd2\nd3\nd4\n");  // harness 看不见的外部写
  const dEdit = await dispatch("Edit", { input: dHdr + "\nPUT 2.=2:\n+D2" });
  r.editRecoverOk =
    dEdit.isError === false && dEdit.output.includes("Recovered from a stale file hash") &&
    fs.read_file(ed + "/drift.fixture") === "d1\nD2\nd3\nd4";
  await sleep(0);
  // 会话内编辑让行号平移：过期 tag 编辑「上下文未变」的行 → 按未变动行重映射；编辑被改写的行 →
  // 拒绝并回赠现 tag 与锚点附近的行；换头重发成功。
  fs.write_file(ed + "/t.fixture", "t1\nt2\nt3\nt4\nt5\n");
  const tHdr0 = (await dispatch("Read", { path: ed + "/t.fixture" })).output.split("\n")[0];
  const t1 = await dispatch("Edit", { input: tHdr0 + "\nPUT 2.=2:\n+x\n+y\n" });
  const tStale = await dispatch("Edit", { input: tHdr0 + "\nPUT 4.=4:\n+T4" });
  const afterRemap = fs.read_file(ed + "/t.fixture") === "t1\nx\ny\nt3\nT4\nt5";
  const tReject = await dispatch("Edit", { input: tHdr0 + "\nPUT 2.=2:\n+zzz" });
  const tCur = tReject.output.match(/hashes to #([0-9A-F]{6})/);
  const tResend = tCur
    ? await dispatch("Edit", { input: "[" + dirAbs + "/edit-case/t.fixture#" + tCur[1] + "]\nPUT 2.=2:\n+zzz" })
    : { isError: true, output: "" };
  r.editMismatchOk =
    t1.isError === false && tStale.isError === false && tStale.output.includes("remapping stale line anchors") &&
    tStale.output.includes("5:T4") && afterRemap &&
    tReject.isError === true && tReject.output.includes("file changed between read and edit") &&
    tReject.output.includes("2:x") && tCur !== null &&
    tResend.isError === false && fs.read_file(ed + "/t.fixture") === "t1\nzzz\ny\nt3\nT4\nt5";
  await sleep(0);
  // ---- Edit 错误面：无 [PATH#TAG] 头 / 伪造 tag 回赠现 tag ----
  await dispatch("Write", { path: dir + "/dup.txt", content: "dup\nmid\ndup" });  // 后续 Ls/Glob fixture
  const noHeader = await dispatch("Edit", { input: "CUT 1" });
  const forged = await dispatch("Edit", { input: "[" + dirAbs + "/notes.txt#000000]\nPUT 1.=1:\n+x" });
  r.editErrorsOk =
    noHeader.isError === true && noHeader.output.includes("section header") &&
    forged.isError === true && forged.output.includes("not from this session") &&
    forged.output.includes("#" + curTag) && forged.output.includes("1:hello world") &&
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
  const g6lines = g6.output.split("\n");
  r.grepOk =
    g1.isError === false && g1.output.startsWith("[" + dirAbs + "/notes.txt#") &&
    g1.output.endsWith("\n2:found you") &&
    g2.output === "No matches found" &&
    g3.output.startsWith("[" + dirAbs + "/Case.txt#") && g3.output.endsWith("\n1:MiXeD CaSe MaRkEr") &&
    g4lines.length === 5 && g4lines[0].startsWith("[" + dirAbs + "/big.txt#") && g4lines[1] === "1:line-1" &&
    g4.output.includes("[results limited to 3") &&
    g5.output === "No matches found" &&
    g6.output.startsWith("[" + dirAbs + "/deep/nested/x.md#") && g6lines[1] === "1:markdown file with NEEDLE here";
  // Grep 头可作 Edit 锚头：只许可命中行（锚定未命中行被 seen 守卫拒绝）。
  const gEdit = await dispatch("Edit", { input: g6lines[0] + "\nPUT 1.=1:\n+markdown file with NEEDLE here (edited)" });
  r.grepOk = r.grepOk && gEdit.isError === false &&
    fs.read_file(dir + "/deep/nested/x.md") === "markdown file with NEEDLE here (edited)";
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
    r.editOk && r.editGuardOk && r.editSeenOk && r.editAuthoredOk && r.editRecoverOk && r.editMismatchOk &&
    r.editErrorsOk && r.lsOk && r.grepOk && r.globOk && r.cleanupOk;
  print(JSON.stringify({ kind: "toolselftest", ok, ...r }));
}

await main();
