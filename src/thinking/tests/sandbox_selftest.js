// Sandbox 访问模式 focused 自测（M8-b）：Full Access（缺省，无约束）| Sandbox（写围栏）。
// 经 `harness run tests/sandbox_selftest.js --config accessMode=sandbox --config
// writableRoots=<root>` 与 `--config accessMode=full-access` 各跑一次（e2e_test.py 断言）；
// 结果以 {"kind":"sandboxselftest",...} raw JSON 写 stdout（print）。
// 覆盖：
//   - Write/Edit 在 Sandbox 下只放行 writable roots 之内（越界 → isError 且不落盘）；
//   - Full Access 下越界写照常成功（既有行为）；
//   - 规范化绕过面：`../` 逃逸、前缀边界（root-evil）、root 内符号链接指向 root 外；
//   - 只读工具（Read）越界可读（围栏只守写）；
//   - Bash 写围栏：Sandbox 下 out-of-root 写被 OS confinement 拒绝（macOS seatbelt /
//     Linux landlock；平台不可用时 fail-closed 报错），in-root 写照常成功；
//   - 平台 confinement 可用性经 engine:process.sandboxAvailable() 上报。
// 临时目录（root/outside）由脚本创建并在结束时清理。
import { print, sleep } from "engine:runtime";
import * as fs from "engine:fs";
import { hash as engineHash } from "engine:edit";
import { sandboxAvailable } from "engine:process";
import { accessMode, writableRoots } from "../business/sandbox.js";
import { dispatch } from "../business/tools.js";
import "../business/tools/fs.js"; // 内置 FS 工具（side-effect 注册）
import "../business/tools/bash.js"; // Bash 工具（side-effect 注册）

const cfg = globalThis.__config || {};

// marker 文件存在性（缺文件 → false，可捕获错误面）
function exists(p) {
  try {
    fs.file_info(p);
    return true;
  } catch {
    return false;
  }
}

// 配置里的第一个 writable root（沙箱跑用它；Full Access 下 sandbox.writableRoots()
// 按契约返回空表，故测试从原始配置取路径）。
function configuredRoot() {
  const raw = (cfg.writableRoots ?? "").trim();
  if (raw === "") throw new Error("sandbox_selftest: cfg.writableRoots is required");
  let first;
  if (raw.startsWith("[")) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("invalid writableRoots JSON");
    first = String(parsed[0]);
  } else {
    first = raw.split(",")[0];
  }
  return fs.absolute_path(first.trim());
}

const mode = accessMode();
const roots = writableRoots();
const sandbox = mode === "sandbox";
const confinement = sandboxAvailable();

// writable root 的父目录承载所有 out-of-root 探针（同为归一绝对路径）。
const root = configuredRoot();
const base = root.slice(0, root.lastIndexOf("/"));
const outside = base + "/outside";
const rootEvil = root + "-evil";

async function main() {
  const r = {
    kind: "sandboxselftest",
    mode,
    roots,
    bashConfinementAvailable: confinement,
  };
  fs.mkdir(root);
  fs.mkdir(outside);
  await sleep(0);

  // ---- Write in-root：两种模式都成功（围栏不误伤）----
  const inRootFile = root + "/write.txt";
  const wIn = await dispatch("Write", { path: inRootFile, content: "in-root" });
  const inRootFirstRead = fs.read_file(inRootFile);
  // 规范化子路径（sub/../x.txt）也落在 root 内 → 放行。
  const inRootDotDot = root + "/sub/../write.txt";
  const wInDotDot = await dispatch("Write", { path: inRootDotDot, content: "in-root-dotdot" });
  r.inRootWriteOk =
    wIn.isError === false && inRootFirstRead === "in-root" &&
    wInDotDot.isError === false && fs.read_file(root + "/write.txt") === "in-root-dotdot";
  await sleep(0);

  // ---- Write out-of-root：Sandbox 拒绝且不落盘；Full Access 成功 ----
  const outFile = outside + "/write.txt";
  const wOut = await dispatch("Write", { path: outFile, content: "outside" });
  r.outOfRootWriteDenied = wOut.isError === true && !exists(outFile) &&
    String(wOut.output).includes("[sandbox: file access denied under sandbox mode]") &&
    String(wOut.output).includes(root);
  const outAllowed = wOut.isError !== true && exists(outFile) && fs.read_file(outFile) === "outside";
  r.outOfRootWriteExpectedOk = sandbox ? r.outOfRootWriteDenied === true : outAllowed;
  await sleep(0);

  // ---- Edit out-of-root：Sandbox 拒绝且文件内容不变；Full Access 成功 ----
  const OUTSIDE_TEXT = "alpha\n";
  fs.write_file(outFile, OUTSIDE_TEXT);
  const outTag = engineHash(OUTSIDE_TEXT);
  const outPatch = "[" + outFile + "#" + outTag + "]\nPUT 1.=1:\n+beta\n";
  const eOut = await dispatch("Edit", { input: outPatch });
  // engine:fs.read_file 为行式读（不保留结尾换行）：落盘 "beta\n" 读回 "beta"。
  const outEdited = eOut.isError !== true && fs.read_file(outFile) === "beta";
  const outFenced = eOut.isError === true && fs.read_file(outFile) === "alpha" &&
    String(eOut.output).includes("[sandbox: file access denied under sandbox mode]");
  r.outOfRootEditExpectedOk = sandbox ? outFenced : outEdited;
  await sleep(0);

  // ---- Edit 按 tag 重绑定不能写穿 root：Read root 外文件得 tag → Edit 用 root 内同 basename 的
  // 不存在路径配该 tag → Sandbox 下围栏按重绑定后的真实目标拒绝；Full Access 下重绑定成功 ----
  fs.write_file(outFile, "alpha\n");
  const rOut = await dispatch("Read", { path: outFile });
  const rOutHdr = rOut.output.split("\n")[0].replace(outFile, root + "/rebound/write.txt");  // 同 basename、root 内、不存在
  const rebind = await dispatch("Edit", { input: rOutHdr + "\nPUT 1.=1:\n+beta" });
  const rebindFenced = rebind.isError === true &&
    String(rebind.output).includes("[sandbox: file access denied under sandbox mode]") &&
    fs.read_file(outFile) === "alpha" && !exists(root + "/rebound/write.txt");  // read_file 为行式读（无结尾换行）
  const rebindEdited = rebind.isError !== true && fs.read_file(outFile) === "beta";
  r.rebindEscapeExpectedOk = sandbox ? rebindFenced : rebindEdited;
  await sleep(0);

  // ---- Edit in-root：两种模式都成功 ----
  fs.write_file(inRootFile, "alpha\n");
  const inHdr = (await dispatch("Read", { path: inRootFile })).output.split("\n")[0];  // 真实流程：Read 铸 tag
  const eIn = await dispatch("Edit", { input: inHdr + "\nPUT 1.=1:\n+gamma\n" });
  r.inRootEditOk = eIn.isError === false && fs.read_file(inRootFile) === "gamma";
  await sleep(0);

  // ---- `../` 逃逸：规范化后越界 → Sandbox 拒绝且不创建（Full Access 成功）----
  const dotDotFile = base + "/escape.txt";
  const wDotDot = await dispatch("Write", { path: root + "/../escape.txt", content: "escaped" });
  const dotDotDenied = wDotDot.isError === true && !exists(dotDotFile);
  const dotDotAllowed = wDotDot.isError !== true && exists(dotDotFile);
  r.dotDotEscapeExpectedOk = sandbox ? dotDotDenied : dotDotAllowed;
  await sleep(0);

  // ---- 前缀边界：root-evil 不是 root 的子树 → Sandbox 拒绝 ----
  const evilFile = rootEvil + "/write.txt";
  const wEvil = await dispatch("Write", { path: evilFile, content: "evil" });
  const evilDenied = wEvil.isError === true && !exists(evilFile);
  const evilAllowed = wEvil.isError !== true && exists(evilFile);
  r.prefixBoundaryExpectedOk = sandbox ? evilDenied : evilAllowed;
  await sleep(0);

  // ---- root 内符号链接指向 root 外：canonical 解析后越界 → Sandbox 拒绝 ----
  const link = root + "/escape-link";
  const linkSetup = await dispatch("Bash", { command: "ln -s '" + outside + "' '" + link + "'" });
  let symlinkResultOk = linkSetup.isError === false;
  if (symlinkResultOk) {
    const linkFile = link + "/victim.txt";
    const wLink = await dispatch("Write", { path: linkFile, content: "via-link" });
    const target = outside + "/victim.txt";
    if (sandbox) {
      symlinkResultOk = wLink.isError === true && !exists(target) &&
        String(wLink.output).includes("[sandbox: file access denied");
    } else {
      symlinkResultOk = wLink.isError !== true && exists(target);
    }
  }
  r.symlinkEscapeExpectedOk = symlinkResultOk;
  await sleep(0);

  // ---- 只读面：Read 越界可读（围栏只守写；两种模式一致；内容按模式期望）----
  const rd = await dispatch("Read", { path: outFile });
  const expectedRead = sandbox ? "alpha" : "beta";
  r.readOutOfRootOk = rd.isError === false && String(rd.output).includes(expectedRead);
  await sleep(0);

  // ---- Bash in-root 写：两种模式都成功（confinement 不误伤授权 root）----
  const bashIn = root + "/bash.txt";
  const bIn = await dispatch("Bash", { command: "printf bash-in > '" + bashIn + "'" });
  r.bashInRootOk = bIn.isError === false && fs.read_file(bashIn) === "bash-in";
  await sleep(0);

  // ---- Bash out-of-root 写：Sandbox 拒绝（OS confinement），Full Access 成功 ----
  const bashOut = outside + "/bash.txt";
  const bOut = await dispatch("Bash", { command: "printf nope > '" + bashOut + "'" });
  if (sandbox) {
    if (confinement) {
      const denied = bOut.isError === true && !exists(bashOut);
      r.bashOutOfRootExpectedOk = denied;
      r.bashOutOfRootOutput = String(bOut.output);
    } else {
      // 平台 confinement 不可用 → fail-closed：exec 必须报错，绝不放行。
      r.bashOutOfRootExpectedOk = bOut.isError === true && !exists(bashOut) &&
        String(bOut.output).includes("platform confinement unavailable");
    }
  } else {
    r.bashOutOfRootExpectedOk = bOut.isError === false && exists(bashOut) &&
      fs.read_file(bashOut) === "nope";
  }
  await sleep(0);

  // ---- 清理（root / outside / 越界探针）----
  fs.remove(root);
  fs.remove(outside);
  fs.remove(rootEvil);
  fs.remove(dotDotFile);
  r.cleanupOk = !exists(root) && !exists(outside) && !exists(rootEvil) && !exists(dotDotFile);

  const keys = [
    "inRootWriteOk",
    "inRootEditOk",
    "outOfRootWriteExpectedOk",
    "outOfRootEditExpectedOk",
    "dotDotEscapeExpectedOk",
    "prefixBoundaryExpectedOk",
    "symlinkEscapeExpectedOk",
    "readOutOfRootOk",
    "bashInRootOk",
    "bashOutOfRootExpectedOk",
    "cleanupOk",
  ];
  r.ok = keys.every((k) => r[k] === true);
  print(JSON.stringify(r));
  if (!r.ok) throw new Error("sandbox_selftest failed: " + JSON.stringify(r));
}

await main();
