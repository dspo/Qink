/**
 * OpenIDEA 兼容面清单生成器（评审要求：梳理上游触达的 Tauri 面，清单即验收标准）。
 *
 * 机械提取三路事实并交叉：
 *   1. UI 触达命令：上游 src 里 commands.<camel>( 调用点 → bindings.ts 映射 snake；
 *   2. served 集：spawn openidea-server --stdio 的 commands 内省（真值，非声明）；
 *   3. host-native 集：openidea/glue/steerBridge.ts 的 case 标签（含 plugin:*）。
 * 交叉得每条命令的状态：passthrough / host-native / GAP（UI 触达但两边都没有）。
 * 另提取 plugin:* 直调、window/webview 方法面、事件通道面。
 *
 * 用法：bun script/openidea-surface.mjs [--check]
 *   默认：生成 docs/openidea-compat-surface.md
 *   --check：重生成并与已提交文档比对，漂移则退出 1（CI 门禁）
 * env：OPENIDEA_SRC（checkout，默认 <root>/build/openidea-src）、
 *      OPENIDEA_SERVER（sidecar 二进制，默认 <checkout>/.cargo-out/release/openidea-server）
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = process.env.OPENIDEA_SRC || join(ROOT, "build/openidea-src");
const SERVER = process.env.OPENIDEA_SERVER || join(SRC, ".cargo-out/release/openidea-server");
const DOC = join(ROOT, "docs/openidea-compat-surface.md");
const CHECK = process.argv.includes("--check");

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (e === "node_modules" || e === "locales" || e === "__fixtures__") continue;
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(e) && !/\.test\./.test(e)) {
      out.push(p);
    }
  }
  return out;
}

// ---- 1. UI 触达命令 ----
const bindings = readFileSync(join(SRC, "src/bindings.ts"), "utf8");
const camelToSnake = new Map();
// 位置配对（评审必修1）：tauri-specta 把跨行 union 类型注解打印在行中间，
// key 与 __TAURI_INVOKE 不同行（52 个 binding），同行正则会漏。先收 key 位置，
// 再对每个 invoke 取左侧最近的 key。
const keyPos = [];
for (const m of bindings.matchAll(/^\t?([A-Za-z0-9_]+):/gm)) keyPos.push([m.index, m[1]]);
for (const m of bindings.matchAll(/__TAURI_INVOKE(?:<[\s\S]*?>)?\("([a-z0-9_]+)"/g)) {
  let lo = 0, hi = keyPos.length - 1, best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (keyPos[mid][0] < m.index) { best = keyPos[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  if (best) camelToSnake.set(best[1], m[1]);
}
const uiCalls = new Map(); // snake -> count
const pluginDirect = new Map(); // plugin:cmd -> count
const windowMethods = new Map();
const eventChannels = new Map();
for (const f of walk(join(SRC, "src"))) {
  const s = readFileSync(f, "utf8");
  for (const m of s.matchAll(/commands\.([A-Za-z0-9_]+)\(/g)) {
    const snake = camelToSnake.get(m[1]);
    if (snake) uiCalls.set(snake, (uiCalls.get(snake) || 0) + 1);
  }
  for (const m of s.matchAll(/["'](plugin:[a-z]+\|[a-z_]+)["']/g)) {
    pluginDirect.set(m[1], (pluginDirect.get(m[1]) || 0) + 1);
  }
  for (const m of s.matchAll(/getCurrent(?:Webview)?Window\(\)\.([a-zA-Z]+)\(/g)) {
    windowMethods.set(m[1], (windowMethods.get(m[1]) || 0) + 1);
  }
  for (const m of s.matchAll(/(?:listen|emit|emitTo)\(\s*["'`]([^"'`]+)["'`]/g)) {
    eventChannels.set(m[1], (eventChannels.get(m[1]) || 0) + 1);
  }
}

// ---- 2. served 集（sidecar 内省真值）----
function servedSet() {
  return new Promise((resolve, reject) => {
    if (!existsSync(SERVER)) return reject(new Error(`sidecar 缺失：${SERVER}（先 make openidea-build）`));
    const p = spawn(SERVER, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    let buf = Buffer.alloc(0);
    let errTail = "";
    p.stderr.on("data", (d) => { errTail = (errTail + d.toString()).split("\n").slice(-20).join("\n"); });
    const done = (v) => { p.kill(); resolve(v); };
    // 评审 nit：启动即崩不要静等超时——提前退出带 stderr 尾部报错
    p.on("exit", (code) => { if (code !== 0) { clearTimeout(timer); reject(new Error(`sidecar 退出码 ${code}：${errTail}`)); } });
    const timer = setTimeout(() => { p.kill(); reject(new Error(`sidecar commands 内省超时：${errTail}`)); }, 15000);
    const frame = (o) => { const b = Buffer.from(JSON.stringify(o)); return Buffer.concat([Buffer.from(`Content-Length: ${b.length}\r\n\r\n`), b]); };
    p.stdout.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (true) {
        const h = buf.indexOf("\r\n\r\n");
        if (h < 0) break;
        const n = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, h).toString())[1]);
        if (buf.length < h + 4 + n) break;
        const o = JSON.parse(buf.subarray(h + 4, h + 4 + n).toString());
        buf = buf.subarray(h + 4 + n);
        if (o.id === 2 && o.result) { clearTimeout(timer); done(new Set(o.result)); }
      }
    });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    void errTail;
    p.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { version: 4 } }));
    p.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "commands", params: {} }));
  });
}

// ---- 3. host-native 集（shim case 标签）----
const shim = readFileSync(join(ROOT, "openidea/glue/steerBridge.ts"), "utf8");
const hostNative = new Set();
for (const m of shim.matchAll(/case "([a-z0-9_|:]+)":/g)) hostNative.add(m[1]);

let served;
try {
  served = await servedSet();
} catch (e) {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

// ---- 交叉成表 ----
const rows = [];
for (const [cmd, n] of [...uiCalls.entries()].sort()) {
  const status = served.has(cmd) ? "passthrough" : hostNative.has(cmd) ? "host-native" : "**GAP**";
  rows.push(`| \`${cmd}\` | ${n} | ${status} |`);
}
const gaps = rows.filter((r) => r.includes("**GAP**"));
const pluginRows = [...pluginDirect.entries()].sort().map(([c, n]) => {
  const status = hostNative.has(c) ? "host-native" : served.has(c) ? "passthrough" : "**GAP**";
  return `| \`${c}\` | ${n} | ${status} |`;
});
const windowRows = [...windowMethods.entries()].sort().map(([m, n]) => `| \`${m}()\` | ${n} |`);
const eventRows = [...eventChannels.entries()].sort().map(([c, n]) => `| \`${c}\` | ${n} |`);

const doc = `# OpenIDEA 兼容面清单（生成物，勿手改）

由 \`script/openidea-surface.mjs\` 机械提取交叉生成；\`--check\` 为 CI 漂移门禁。
三路事实：UI 触达（上游 src 调用点）× served（sidecar \`commands\` 内省真值）×
host-native（shim case 标签）。**GAP = UI 触达但两边都没有 = 待补兼容面**。
上游 tag：见 openidea/OPENIDEA_TAG。再生成：\`bun script/openidea-surface.mjs\`。

## 命令面（UI 触达 ${uiCalls.size} 条，GAP ${gaps.length} 条）

| 命令 | UI 调用点 | 状态 |
|---|---|---|
${rows.join("\n")}

## plugin:* 直调面

| 命令 | 调用点 | 状态 |
|---|---|---|
${pluginRows.join("\n")}

## window/webview 方法面（原生契约候选）

| 方法 | 调用点 |
|---|---|
${windowRows.join("\n")}

## 事件通道面

| 通道 | 调用点 |
|---|---|
${eventRows.join("\n")}

## 原生契约清单（手写维护，契约测试见 script/openidea-conformance.mjs）

| 契约 | 状态 | 契约测试 |
|---|---|---|
| close 循环（guard→save/discard→destroy；closeWithoutWelcome 对齐；动态窗须 destroy() 非 close()） | 已实现 | c2/c3/c4 |
| 被删文件 save 重建重试 | 已实现 | c4 |
| 首启对齐（locale/closeWithoutWelcome，标记按 serverHome 键控） | 已实现 | c1 |
| settings_set value 编码（string settings→JSON 字符串；bool settings→JSON bool） | 已实现 | c1 |
| close 流命令（window_close_context/group_cancel_close/show_system_notification） | 已实现 | c1 |
| 多窗口 id 基址路由 | 已实现 | c5 |
| 对话框非模态（不吞事件） | 已实现 | c6 |
| 拖拽/缩放（合成会话） | 已实现 | 目视 |
| 原生菜单栏（最小模型） | 已实现 | c1(menu_model) |
| macOS 原生 Overlay chrome / 红绿灯 / 缩放边 | 已实现 | 目视 |
| 剪贴板文件列表/图像（clipboard_file_list/has_image） | GAP | 待补 |
| 系统通知（show_system_notification） | no-op 降级 | 待补真通知 |
| 窗口组（window_group_*） | no-op 降级 | 待补 |
| 插件面（plugin_*） | 降级（P2） | 待补 |
| 单实例/CLI 转发/updater | 显式不实现（Steer 外壳职责） | — |
`;

if (CHECK) {
  const old = existsSync(DOC) ? readFileSync(DOC, "utf8") : "";
  if (old !== doc) {
    console.error("error: 兼容面清单漂移（上游触达面或 shim 兜底集变化）：跑 bun script/openidea-surface.mjs 重新生成并提交");
    process.exit(1);
  }
  console.log("surface check: 清单与事实一致");
} else {
  writeFileSync(DOC, doc);
  console.log(`generated ${DOC}: ${uiCalls.size} UI commands, ${gaps.length} GAP, ${pluginDirect.size} plugin cmds`);
}
