/**
 * OpenIDEA GUI 契约一致性套件（评审要求：兼容面缺口死在 CI 而非用户屏幕上）。
 *
 * 六个 case，每个 case 独立启动一次 Steer 进程（fixture 与 sidecar state 都在
 * build/conf-<case>/、build/conf-state-<case>/ 现建，保证「首启对齐」标记缺席）：
 *
 *   c1 首启对齐与命令面：appearance.locale=system、general.closeWithoutWelcome=true、
 *      window_close_context 宿主真值、menu_model 非空；
 *   c2 关窗 × dirty × 保存成功：Save All 落盘后窗口应真正销毁；
 *   c3 关窗 × 保存真失败：failure 通知出现、窗口留下；Don't Save 后窗口销毁。
 *      上游 save 是 temp+rename，单把文件改 444 挡不住；case 在文档打开后把
 *      README 与 fixture 目录同时只读，才落到 in-place 写并 EACCES；
 *   c4 被删文件重建：外部删除后 Save All 经 fs_create_file 重建再重试，窗口销毁；
 *   c5 双窗路由：两个窗口的 term 输出通道各只收到自己的标记；
 *   c6 对话框非模态：plugin:dialog|open 挂起时页面 JS 仍按时响应。
 *
 * 页面侧用 window.__steerDebug（?steerDebug=1，由 STEER_OPENIDEA_PROBE_JS 自动门控）
 * 驱动；probe 在窗口创建 8s 后由 OpenIdeaWindow.qml 注入。所有 probe 日志带
 * `[conf]` 前缀，本脚本只在日志里判据，不读窗口内部状态。
 *
 * c2/c3/c4 的「窗口关闭」以页面随窗口销毁为判据（关窗放行后 QML 必须 destroy，
 * 只 close() 会留下仍然存活的隐藏页面与工厂僵尸条目）。
 *
 * 稳定性：c1 的首启对齐契约只在非 en 系统成立（en 系统 shim 按设计不覆盖用户
 * 语言）。启动时固定成中文环境（macOS 传 -AppleLocale zh_CN，其余平台设 LANG），
 * 使 en 的 CI runner 也测同一条契约；按钮/通知匹配同时覆盖 en/zh/zh-TW。
 *
 * 用法：
 *   bun script/openidea-conformance.mjs            # 全部 6 case
 *   bun script/openidea-conformance.mjs --case c3  # 只跑一个（调试用）
 *   STEER_APP_BIN=<path> ...                       # 覆盖 app 可执行文件
 *   QT_QPA_PLATFORM 未设时默认 offscreen（不弹窗；DOM click 在 offscreen 下照常）。
 *
 * 退出码：全部 case PASS 为 0，任一 FAIL 非 0。
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const APP_BIN = process.env.STEER_APP_BIN || join(ROOT, "build/Steer.app/Contents/MacOS/Steer");
const BUILD_DIR = join(ROOT, "build");
const CASE_TIMEOUT_MS = 60_000;
const README_TEXT = "# Conformance fixture\n\nInitial content.\n";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readLog(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function casePaths(name) {
  return {
    caseDir: join(BUILD_DIR, `conf-${name}`),
    fixture: join(BUILD_DIR, `conf-${name}`, "fixture"),
    secondFixture: join(BUILD_DIR, `conf-${name}`, "fixture2"),
    state: join(BUILD_DIR, `conf-state-${name}`),
    log: join(BUILD_DIR, `conf-${name}.log`),
  };
}

// ---------------------------------------------------------------------------
// probe（页面内 JS）：公共前置 + 各 case 主体
// ---------------------------------------------------------------------------

/**
 * 公共片段。用 String.raw 保持 \n、\uXXXX 等按「probe 源码」原样写进页面：
 * 中文按钮/通知文本用 \u 转义，避免环境变量跨进程传中文时的编码差异。
 */
const PRELUDE = String.raw`
  const CASE = __CASE__;
  const TAG = "[conf] " + CASE;
  const log = (...args) => console.log(TAG, ...args);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fail = (detail) => log("FAIL " + detail);
  const unwrap = (r) => {
    if (r && typeof r === "object" && "status" in r) {
      if (r.status === "error") throw new Error(JSON.stringify(r.error));
      return r.data;
    }
    return r;
  };
  const allButtons = () => Array.from(document.querySelectorAll("button"));
  const findButton = (re) => allButtons().find((b) => re.test((b.textContent || "").trim()));
  const waitDebug = async (limit) => {
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      if (window.__steerDebug) return window.__steerDebug;
      await sleep(200);
    }
    return null;
  };
  // Trust Project / 信任项目（zh-TW 信任專案；文件夹变体同）
  const TRUST = /^(Trust Project|Trust Folder|\u4fe1\u4efb\u9879\u76ee|\u4fe1\u4efb\u6587\u4ef6\u5939|\u4fe1\u4efb\u5c08\u6848|\u4fe1\u4efb\u5c08\u6848\u5939)$/;
  const SAVE_ALL = /^(Save All|\u5168\u90e8\u4fdd\u5b58|\u5168\u90e8\u5132\u5b58)$/;
  const DISCARD = /^(Don't Save|\u4e0d\u4fdd\u5b58|\u4e0d\u5132\u5b58)$/;
  // 最后一扇窗关闭时 confirmExit 先问一次（general.confirmExit 默认 true）
  const EXIT_CONFIRM = /^(Exit|\u9000\u51fa|\u7d50\u675f)$/;
  // 关窗询问序列：Exit 确认在前，未保存询问在后；target 出现即点，Exit 顺路点掉
  const clickThroughExit = async (target, limit) => {
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      const wanted = findButton(target);
      if (wanted) { wanted.click(); return true; }
      const exit = findButton(EXIT_CONFIRM);
      if (exit) { exit.click(); await sleep(250); continue; }
      await sleep(120);
    }
    return false;
  };
  const SAVE_FAILED = /(Could not save all files|\u65e0\u6cd5\u4fdd\u5b58\u6240\u6709\u6587\u4ef6|\u7121\u6cd5\u5132\u5b58\u6240\u6709\u6a94\u6848)/;
  // 项目就绪：轮询 project_current；期间 Trust 框若出现先点掉（fresh state 必现）
  const waitProject = async (d, limit) => {
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      const trust = findButton(TRUST);
      if (trust) trust.click();
      const project = unwrap(await d.invoke("project_current", {}));
      if (project && project.name) return project;
      await sleep(250);
    }
    return null;
  };
  // 经项目树打开 README（GUI 路径：页面编辑器接管文档，Save All 才会真正 save 它）
  const openReadme = async (root) => {
    const path = root + "/README.md";
    let row = null;
    const rowDeadline = Date.now() + 10000;
    while (Date.now() < rowDeadline) {
      row = document.querySelector('[data-project-path="' + path + '"]');
      if (row) break;
      await sleep(200);
    }
    if (!row) return null;
    row.click();
    const tabDeadline = Date.now() + 10000;
    while (Date.now() < tabDeadline) {
      const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((t) => /README\.md/.test(t.textContent || ""));
      if (tab) return path;
      await sleep(200);
    }
    return null;
  };
  // 让页面模型持有 dirty 缓冲区：doc_edit 走服务端，docDirty/docPatched 事件回推页面
  const markDirty = async (d, path) => {
    const doc = unwrap(await d.invoke("doc_open", { path }));
    const text = (doc && doc.text) || "";
    await d.invoke("doc_edit", {
      doc: doc.id,
      baseVersion: doc.version,
      changes: { changes: [{ from: text.length, to: text.length, insert: "\ndirty\n" }] },
    });
    return doc;
  };
  const openDirtyReadme = async (d) => {
    const project = await waitProject(d, 20000);
    if (!project) { fail("project-not-ready"); return null; }
    const path = await openReadme(project.root);
    if (!path) { fail("readme-tab-not-opened"); return null; }
    await markDirty(d, path);
    await sleep(800);
    return path;
  };
`;

function probeCase(name, body, consts = {}) {
  const prelude = PRELUDE.replace("__CASE__", JSON.stringify(name));
  const constLines = Object.entries(consts)
    .map(([key, value]) => `  const ${key} = ${JSON.stringify(value)};`)
    .join("\n");
  // 主体是普通字符串（非模板），避免 probe 内的 ${} 与外层插值混淆
  return `(async () => {\n${prelude}${constLines}\n${body}\n})().catch((e) => console.log("[conf] " + ${JSON.stringify(
    name,
  )} + " FAIL " + (e && e.message ? e.message : String(e))));`;
}

const PROBES = {
  c1: () => probeCase("c1", String.raw`
  const d = await waitDebug(20000);
  if (!d) { fail("no-debug-handle"); return; }
  const project = await waitProject(d, 20000);
  if (!project) { fail("project-not-ready"); return; }
  // 对齐 IIFE 是 boot 时 fire-and-forget，给它收尾时间（locale 写入先于 cww 写入）
  let settings = null;
  for (let i = 0; i < 20; i++) {
    settings = unwrap(await d.invoke("settings_get_global", {}));
    if (settings && settings.appearance && settings.appearance.locale === "system") break;
    await sleep(250);
  }
  const ctx = unwrap(await d.invoke("window_close_context", {}));
  const menu = unwrap(await d.invoke("menu_model", {}));
  const problems = [];
  const locale = settings && settings.appearance && settings.appearance.locale;
  if (locale !== "system") problems.push("appearance.locale=" + JSON.stringify(locale));
  const cww = settings && settings.general && settings.general.closeWithoutWelcome;
  if (!(cww === true || cww === "true")) problems.push("general.closeWithoutWelcome=" + JSON.stringify(cww));
  const ctxOk = ctx && ctx.quitting === false && ctx.windows === 1
    && ctx.hasDocumentWindows === false && ctx.batch === false;
  if (!ctxOk) problems.push("window_close_context=" + JSON.stringify(ctx));
  if (!(Array.isArray(menu) && menu.length > 0)) problems.push("menu_model=" + JSON.stringify(menu).slice(0, 160));
  if (problems.length) fail(problems.join("; ")); else log("PASS");
  `),

  c2: () => probeCase("c2", String.raw`
  const d = await waitDebug(20000);
  if (!d) { fail("no-debug-handle"); return; }
  if (!(await openDirtyReadme(d))) return;
  await d.invoke("plugin:window|close", {});
  if (!(await clickThroughExit(SAVE_ALL, 12000))) { fail("save-button-missing"); return; }
  log("CLICKED");
  // 窗口若真的销毁，本定时器不会执行；ALIVE 出现即失败
  await sleep(4000);
  log("ALIVE");
  `),

  c3: () => probeCase("c3", String.raw`
  const d = await waitDebug(20000);
  if (!d) { fail("no-debug-handle"); return; }
  if (!(await openDirtyReadme(d))) return;
  log("OPENED");
  // 等脚本把 README 与目录改成只读（上游 save 走 temp+rename，单改文件权限挡不住）
  await sleep(1500);
  await d.invoke("plugin:window|close", {});
  if (!(await clickThroughExit(SAVE_ALL, 12000))) { fail("save-button-missing"); return; }
  log("CLICKED");
  // 保存真失败：closeGuard 通知 "Could not save all files"（zh 无法保存所有文件），窗口留下
  let notified = false;
  const notifDeadline = Date.now() + 6000;
  while (Date.now() < notifDeadline) {
    if (SAVE_FAILED.test(document.body.textContent || "")) { notified = true; break; }
    await sleep(150);
  }
  if (!notified) { fail("save-failure-notification-missing"); return; }
  log("STAY-OK");
  // 失败通知后询问框已关闭：再走一次 close，选 Don't Save 放弃缓冲区
  await sleep(500);
  await d.invoke("plugin:window|close", {});
  if (!(await clickThroughExit(DISCARD, 12000))) { fail("discard-button-missing"); return; }
  log("CLICKED2");
  await sleep(3000);
  log("ALIVE2");
  `),

  c4: () => probeCase("c4", String.raw`
  const t0 = Date.now();
  const d = await waitDebug(20000);
  if (!d) { fail("no-debug-handle"); return; }
  if (!(await openDirtyReadme(d))) return;
  const editedAt = Date.now();
  log("OPENED");
  // 关闭放晚一点，给脚本留出「外部 rm README」的窗口（约 launch+12s 之后）
  await sleep(Math.max(0, Math.max(t0 + 7000, editedAt + 2000) - Date.now()));
  await d.invoke("plugin:window|close", {});
  if (!(await clickThroughExit(SAVE_ALL, 12000))) { fail("save-button-missing"); return; }
  log("CLICKED");
  await sleep(4000);
  log("ALIVE");
  `),

  c5: (paths) => probeCase("c5", String.raw`
  const d = await waitDebug(20000);
  if (!d) { fail("no-debug-handle"); return; }
  const label = new URLSearchParams(location.search).get("window") || "main";
  if (label === "project-1") {
    // 第一窗负责开第二窗：单 sidecar，id 基址靠窗口 slot 保证不串
    try {
      await d.invoke("window_open_project", { path: FIXTURE2, inNew: true });
    } catch (e) {
      log("second-window-open-error " + (e && e.message ? e.message : String(e)));
    }
  }
  const project = await waitProject(d, 25000);
  if (!project) { fail("project-not-ready"); return; }
  const chunks = [];
  const channel = d.makeChannel((message) => chunks.push(String(message)));
  const term = unwrap(await d.invoke("term_spawn", {
    options: { cwd: project.root, shell: null, args: [], env: {}, cols: 80, rows: 24 },
    onOutput: channel,
  }));
  if (!term || term.id === undefined) { fail("term-spawn-failed"); return; }
  await sleep(800);
  const marker = "CONF_" + label.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
  const word = marker.slice(5);
  // printf 运行时拼装：输入回显里只会出现 CONF_%s 与 word，不会出现完整 marker
  await d.invoke("term_write", { id: term.id, data: "printf 'CONF_%s\\n' " + word + "\n" });
  await sleep(6000);
  const out = chunks.join("");
  const seen = [];
  // 下划线属于标记字符（CONF_PROJECT_1）；printf 回显里的 CONF_%s 不会命中
  for (const m of out.match(/CONF_[A-Z0-9_]+/g) || []) if (!seen.includes(m)) seen.push(m);
  log(label + " saw=" + JSON.stringify(seen));
  `, { FIXTURE2: paths.secondFixture }),

  c6: () => probeCase("c6", String.raw`
  const d = await waitDebug(20000);
  if (!d) { fail("no-debug-handle"); return; }
  // 原生目录对话框应异步挂起（promise 不 settle），页面事件循环不被吞
  let settled = null;
  d.invoke("plugin:dialog|open", { options: { directory: true, title: "conformance" } }).then(
    () => { settled = "resolved"; },
    () => { settled = "rejected"; },
  );
  await sleep(1500);
  if (settled) { fail("dialog-settled-" + settled); return; }
  log("responsive pending=true");
  `),
};

// ---------------------------------------------------------------------------
// 进程与日志
// ---------------------------------------------------------------------------

function prepareCase(name) {
  const paths = casePaths(name);
  // c3 会把 fixture 目录改成只读；回收前先恢复属主写权限，否则 rmSync 清不掉
  if (existsSync(paths.fixture)) {
    try {
      chmodSync(paths.fixture, 0o755);
    } catch {
      /* 目录可能不存在或已可写 */
    }
  }
  rmSync(paths.caseDir, { recursive: true, force: true });
  rmSync(paths.state, { recursive: true, force: true });
  mkdirSync(paths.fixture, { recursive: true });
  mkdirSync(paths.state, { recursive: true });
  writeFileSync(join(paths.fixture, "README.md"), README_TEXT);
  if (name === "c5") {
    mkdirSync(paths.secondFixture, { recursive: true });
    writeFileSync(join(paths.secondFixture, "README.md"), README_TEXT);
  }
  return paths;
}

function launch(name, paths, probe) {
  rmSync(paths.log, { force: true });
  const env = {
    ...process.env,
    STEER_STATE_ROOT: paths.state,
    STEER_OPENIDEA_AUTO_OPEN: paths.fixture,
    STEER_OPENIDEA_PROBE_JS: probe,
  };
  if (!env.QT_QPA_PLATFORM) env.QT_QPA_PLATFORM = "offscreen";
  // c1 的「首启对齐」契约只在非 en 系统成立（en 系统 shim 按设计不覆盖用户语言）。
  // 固定成中文环境，套件在 en 的 CI runner 上也测的是同一条契约；按钮/通知文本
  // 同时覆盖 zh 分支。macOS 用 NSUserDefaults 参数域（-AppleLocale），其余用 LANG。
  const args = [];
  // offscreen QPA 不读 NSUserDefaults 参数域（-AppleLocale 仅 cocoa 生效），
  // QLocale::system() 走 LANG env：darwin 也须设，否则 offscreen 下系统 locale
  // 恒 en，首启对齐契约（只在非 en 成立）整批跳过
  env.LANG = "zh_CN.UTF-8";
  env.LC_ALL = "zh_CN.UTF-8";
  if (process.platform === "darwin")
    args.push("-AppleLocale", "zh_CN");
  const fd = openSync(paths.log, "w");
  let proc;
  try {
    proc = spawn(APP_BIN, args, { cwd: ROOT, env, stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  const exit = { code: null, signal: null };
  proc.on("exit", (code, signal) => {
    exit.code = code;
    exit.signal = signal;
  });
  return { proc, exit, startedAt: Date.now() };
}

async function stop(app) {
  const proc = app.proc;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill("SIGTERM");
  const graceful = await Promise.race([exited.then(() => true), sleep(4000).then(() => false)]);
  if (!graceful) {
    proc.kill("SIGKILL");
    await Promise.race([exited, sleep(2000)]);
  }
}

async function waitLog(logPath, re, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = re.exec(readLog(logPath));
    if (match) return { match, at: Date.now() };
    await sleep(100);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 各 case 判定
// ---------------------------------------------------------------------------

const results = [];

function pass(name, detail = "") {
  results.push({ name, ok: true, detail });
  console.log(`CASE ${name} PASS${detail ? " — " + detail : ""}`);
}

function fail(name, detail) {
  results.push({ name, ok: false, detail });
  console.log(`CASE ${name} FAIL — ${detail}`);
}

function logTail(logPath, lines = 6) {
  const text = readLog(logPath);
  const conf = text.split("\n").filter((line) => line.includes("[conf]"));
  return (conf.length ? conf : text.split("\n")).slice(-lines).join("\n").trim();
}

async function evaluate(name, app, paths) {
  const { log: logPath } = paths;

  switch (name) {
    case "c1": {
      const hit = await waitLog(logPath, /\[conf\] c1 (PASS|FAIL[^\n]*)/, 45000);
      if (!hit) return { ok: false, detail: "c1 PASS/FAIL 未出现（probe 未跑或异常）" };
      if (hit.match[1] !== "PASS") return { ok: false, detail: hit.match[1] };
      return { ok: true };
    }

    case "c2": {
      const hit = await waitLog(logPath, /\[conf\] c2 (CLICKED|FAIL[^\n]*)/, 45000);
      if (!hit) return { ok: false, detail: "未等到 Save All 点击锚点" };
      if (hit.match[1] !== "CLICKED") return { ok: false, detail: hit.match[1] };
      await sleep(6000);
      if (/\[conf\] c2 ALIVE/.test(readLog(logPath))) return { ok: false, detail: "Save All 后窗口仍存活（应已销毁）" };
      if (app.exit.code !== null) return { ok: false, detail: "窗口销毁前后 app 提前退出" };
      const savedPath = join(paths.fixture, "README.md");
      if (!existsSync(savedPath) || !readFileSync(savedPath, "utf8").includes("dirty"))
        return { ok: false, detail: "Save All 未把 dirty 落盘" };
      return { ok: true };
    }

    case "c3": {
      const opened = await waitLog(logPath, /\[conf\] c3 (OPENED|FAIL[^\n]*)/, 40000);
      if (!opened) return { ok: false, detail: "未等到 OPENED（README 未打开/编辑）" };
      if (opened.match[1] !== "OPENED") return { ok: false, detail: opened.match[1] };
      // 让保存真正失败：上游 save 是 temp+rename，只读文件仍可被改名覆盖；
      // 目录与文件同时只读才落到 in-place 写并 EACCES（见 ide-vfs write_atomic）
      chmodSync(join(paths.fixture, "README.md"), 0o444);
      chmodSync(paths.fixture, 0o555);
      const hit = await waitLog(logPath, /\[conf\] c3 (STAY-OK|FAIL[^\n]*)/, 30000);
      if (!hit) return { ok: false, detail: "未等到 STAY-OK（保存失败路径未走通）" };
      if (hit.match[1] !== "STAY-OK") return { ok: false, detail: hit.match[1] };
      const second = await waitLog(logPath, /\[conf\] c3 (CLICKED2|FAIL[^\n]*)/, 15000);
      if (!second) return { ok: false, detail: "未等到 Don't Save 点击锚点" };
      if (second.match[1] !== "CLICKED2") return { ok: false, detail: second.match[1] };
      await sleep(6000);
      if (/\[conf\] c3 ALIVE2/.test(readLog(logPath))) return { ok: false, detail: "Don't Save 后窗口仍存活（应已销毁）" };
      if (app.exit.code !== null) return { ok: false, detail: "窗口销毁前后 app 提前退出" };
      return { ok: true };
    }

    case "c4": {
      const opened = await waitLog(logPath, /\[conf\] c4 (OPENED|FAIL[^\n]*)/, 35000);
      if (!opened) return { ok: false, detail: "未等到 OPENED（README 未打开/编辑）" };
      if (opened.match[1] !== "OPENED") return { ok: false, detail: opened.match[1] };
      // 外部删除：launch+12s 为基线；probe 慢启动时顺延到 OPENED 之后，确保先有缓冲区
      const readme = join(paths.fixture, "README.md");
      const due = Math.max(app.startedAt + 12000, opened.at + 400);
      await sleep(Math.max(0, due - Date.now()));
      rmSync(readme, { force: true });
      const clicked = await waitLog(logPath, /\[conf\] c4 (CLICKED|FAIL[^\n]*)/, 30000);
      if (!clicked) return { ok: false, detail: "未等到 Save All 点击锚点（文件删除后）" };
      if (clicked.match[1] !== "CLICKED") return { ok: false, detail: clicked.match[1] };
      await sleep(6000);
      if (/\[conf\] c4 ALIVE/.test(readLog(logPath))) return { ok: false, detail: "重建保存后窗口仍存活（应已销毁）" };
      if (app.exit.code !== null) return { ok: false, detail: "窗口销毁前后 app 提前退出" };
      if (!existsSync(readme)) return { ok: false, detail: "被删的 README 未被 fs_create_file 重建" };
      const rebuilt = readFileSync(readme, "utf8");
      if (!rebuilt.includes("dirty")) return { ok: false, detail: "重建的 README 不含 dirty（重试保存未落盘）" };
      return { ok: true };
    }

    case "c5": {
      const deadline = Date.now() + 50000;
      const saw = {};
      for (const label of ["project-1", "project-2"]) {
        const hit = await waitLog(
          logPath,
          new RegExp(`\\[conf\\] c5 ${label} saw=(\\[[^\\]]*\\])`),
          Math.max(1000, deadline - Date.now()),
        );
        if (!hit) return { ok: false, detail: `${label} saw 未出现` };
        try {
          saw[label] = JSON.parse(hit.match[1]);
        } catch {
          return { ok: false, detail: `${label} saw 不是 JSON：${hit.match[1]}` };
        }
      }
      for (const label of ["project-1", "project-2"]) {
        const own = "CONF_" + label.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
        const other = "CONF_" + (label === "project-1" ? "PROJECT_2" : "PROJECT_1");
        const list = saw[label];
        if (!list.includes(own)) return { ok: false, detail: `${label} 未收到自己的标记 ${own}：${JSON.stringify(list)}` };
        if (list.includes(other)) return { ok: false, detail: `${label} 串台收到 ${other}：${JSON.stringify(list)}` };
        if (list.some((item) => item !== own)) return { ok: false, detail: `${label} 收到额外标记：${JSON.stringify(list)}` };
      }
      return { ok: true, detail: `project-1=${JSON.stringify(saw["project-1"])} project-2=${JSON.stringify(saw["project-2"])}` };
    }

    case "c6": {
      const hit = await waitLog(logPath, /\[conf\] c6 (responsive[^\n]*|FAIL[^\n]*)/, 40000);
      if (!hit) return { ok: false, detail: "1.5s 后页面未响应（模态吞事件或 probe 未跑）" };
      if (hit.match[1].startsWith("responsive")) {
        if (!/pending=true/.test(hit.match[1])) return { ok: false, detail: hit.match[1] };
        return { ok: true, detail: "对话框挂起期间页面 JS 按时执行" };
      }
      return { ok: false, detail: hit.match[1] };
    }

    default:
      return { ok: false, detail: `未知 case ${name}` };
  }
}

async function runCase(name) {
  const paths = prepareCase(name);
  const probe = PROBES[name](paths);
  console.log(`== ${name}（fixture ${paths.fixture}，state ${paths.state}）`);
  const app = launch(name, paths, probe);
  let result;
  try {
    result = await Promise.race([
      evaluate(name, app, paths),
      sleep(CASE_TIMEOUT_MS).then(() => null),
    ]);
    if (result === null) result = { ok: false, detail: "case timeout（60s）" };
    if (!result.ok && app.exit.code !== null) {
      result.detail += `（app 提前退出 code=${app.exit.code} signal=${app.exit.signal}）`;
    }
    if (!result.ok) result.detail += `\n  日志尾部：\n${logTail(paths.log)}`;
  } catch (e) {
    result = { ok: false, detail: `异常：${e && e.message ? e.message : String(e)}` };
  } finally {
    if (name === "c3") {
      // 恢复只读 fixture 目录，避免 build/conf-c3 影响后续清理
      try {
        chmodSync(paths.fixture, 0o755);
      } catch {
        /* 已不存在 */
      }
    }
    await stop(app);
  }
  if (result.ok) pass(name, result.detail || "");
  else fail(name, result.detail);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const wanted = (() => {
  const index = process.argv.indexOf("--case");
  if (index < 0) return ["c1", "c2", "c3", "c4", "c5", "c6"];
  return String(process.argv[index + 1] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
})();

if (!existsSync(APP_BIN)) {
  console.error(`找不到 app 可执行文件：${APP_BIN}\n先 cmake --build build，或设 STEER_APP_BIN。`);
  process.exit(2);
}

console.log(`OpenIDEA GUI 契约一致性：${wanted.join(" ")}`);
console.log(`app=${APP_BIN}`);
console.log(`QT_QPA_PLATFORM=${process.env.QT_QPA_PLATFORM || "offscreen（默认）"}\n`);

for (const name of wanted) {
  await runCase(name);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} cases passed`);
process.exit(passed === results.length ? 0 : 1);
