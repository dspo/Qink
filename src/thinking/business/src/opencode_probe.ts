// OpenCode 登录/目录/用量 e2e 探针（tests/opencode_login_test.py 经 harness CLI 驱动，
// 本地 mock HTTP server 扮演 console + models + Anthropic SSE + usage；零真实网络）。
//
// 配置注入（必须在 agent.js 动态 import 前）：从 CLI --endpoint（cfg.baseUrl）取 mock
// 基址，把 cfg.opencode{Console,Go,Zen}Base 指向它；凭证走授予凭证库
//（cfg.opencodeAuthStore = "opencode"，SQLite 库路径由 CLI HARNESS_GRANTED_STORE
// 授予、python 侧建 fixture 并断言行）；models 缓存落在会话同目录。
//
// 两阶段：
//   phase login（cfg.input 空）：login 表单 → get_usage（无凭证/非 go 拒绝）→ login_select
//     → 等凭证落库 → 等目录缓存刷新 → login_api_key（Zen）→ get_models → set_model
//     opencode-go/glm-5.2 → set_effort low → user_message + follow_up（第二 turn 验
//     per-route contextWindow 压缩阈值）→ 部分失败/两端失败目录保缓存 → get_usage → close。
//   phase resume（cfg.input 非空）：直接 await import agent.js 由 CLI 种子开轮；hook 后等
//     空闲 → close（验证 ensureFresh 刷新 / 401 强制刷新 + 跨进程会话头稳定）。
// 异步编排发生在 import("./agent.js") 之前（与 interactive_probe/set_model_probe 同款）；
// probe 汇总经 emit("opencode_probe", ...) 输出，断言在 python e2e。
import { emit, exit, sleep } from "engine:runtime";
import { read_file } from "engine:fs";
import { readStore } from "engine:granted";
import { hooks } from "./hooks.js";
import { HOOK_TURN_END } from "./agent_hooks.js";
import { inflightCount } from "./providers/inflight.js";

type PostResult = { ok: boolean; queued?: string; error?: string };

const cfg = (globalThis as { __config?: Record<string, string | undefined> }).__config ?? {};
const base =
  typeof cfg.baseUrl === "string" && cfg.baseUrl !== ""
    ? cfg.baseUrl.replace(/\/+$/, "")
    : "http://127.0.0.1:1";
const sessionPath = typeof cfg.sessionPath === "string" ? cfg.sessionPath : "";
const sessionDir =
  sessionPath.lastIndexOf("/") > 0 ? sessionPath.slice(0, sessionPath.lastIndexOf("/")) : "/tmp";
const cachePath = sessionDir + "/opencode-models-cache.json";
cfg.opencodeAuthStore = "opencode";
cfg.opencodeModelsCachePath = cachePath;
cfg.opencodeConsoleBase = base;
cfg.opencodeGoBase = base + "/go";
cfg.opencodeZenBase = base + "/zen";
cfg.model = "opencode-go/glm-5.2";
cfg.apiKey = "";
// 降级链（identity 路由）：验证「登录态失效不降级」——401 expired 不得静默换模型。
cfg.fallbackModels = "bailian/glm-5.4";
// per-route contextWindow 阈值断言：全局窗口极小（100），route 窗口 200000 应不触发压缩。
cfg.contextWindow = "100";
cfg.reserveTokens = "1";

const phase: "login" | "resume" =
  typeof cfg.input === "string" && cfg.input !== "" ? "resume" : "login";

const summary: Record<string, unknown> = {
  phase,
  turnEnds: 0,
  closed: false,
};

function post(command: Record<string, unknown>): PostResult {
  const fn = (globalThis as { __postCommand?: (json: string) => PostResult }).__postCommand;
  if (fn === undefined) return { ok: false, error: "not_interactive" };
  return fn(JSON.stringify(command));
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(read_file(path));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readText(path: string): string {
  try {
    return read_file(path);
  } catch {
    return "";
  }
}

function fetchedAtOf(cache: Record<string, unknown> | null): string {
  return cache !== null && typeof cache.fetchedAt === "string" ? cache.fetchedAt : "";
}

function hasRoute(cache: Record<string, unknown> | null, key: string): boolean {
  if (cache === null) return false;
  const routes = cache.routes;
  return (
    typeof routes === "object" &&
    routes !== null &&
    Object.prototype.hasOwnProperty.call(routes, key)
  );
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (cond()) return true;
    if (Date.now() - start >= timeoutMs) return false;
    await sleep(25);
  }
}

async function waitIdle(): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    // 无副作用判闲：edit_user 未知 rowId——运行态 editFamilyBusy 回 busy_run，空闲回
    // unknown_row / idle_no_session_path（不切支不落盘，不写队列哨兵）。
    const probe = post({ cmd: "edit_user", rowId: "__idle_probe__", newText: "x" });
    if (probe.ok === false && probe.error !== "busy_run") return true;
    await sleep(25);
  }
  return false;
}

async function waitInflightSettled(): Promise<boolean> {
  return waitFor(() => inflightCount() === 0, 5000);
}

hooks.on<{ turn: number }>(HOOK_TURN_END, () => {
  summary.turnEnds = Number(summary.turnEnds) + 1;
});

async function orchestrate(): Promise<void> {
  // 等交互入口注册 __postCommand（agent.js 顶层同步注册后 await closed）。
  const ready = await waitFor(
    () => typeof (globalThis as { __postCommand?: unknown }).__postCommand === "function",
    10_000,
  );
  summary.ready = ready;
  if (!ready) {
    await sleep(100);
    post({ cmd: "close" });
    return;
  }

  if (phase === "resume") {
    // 等 run 落定（成功或 fatal 均会复位 busy）；turnCompleted 记录是否自然完成。
    const idle = await waitIdle();
    summary.idle = idle;
    summary.turnCompleted = Number(summary.turnEnds) >= 1;
    // agent_end 后的用量刷新已 fire-and-forget：close 前等在途作业 settle，避免 abort 丢事件。
    summary.inflightSettled = await waitInflightSettled();
    await sleep(50);
    summary.closed = post({ cmd: "close" }).ok;
    return;
  }

  // ---- phase login ----
  summary.login = post({ cmd: "login" }).ok;
  summary.usageBeforeLogin = post({ cmd: "get_usage" });
  summary.loginSelect = post({ cmd: "login_select", provider: "opencode-go" });

  // 凭证落库断言（库内 value 为 opencode v2 形状；python 侧行级复核）。
  const authed = await waitFor(() => {
    try {
      const value: unknown = JSON.parse(readStore("opencode", "opencode-go"));
      return (
        typeof value === "object" &&
        value !== null &&
        (value as Record<string, unknown>).type === "oauth" &&
        typeof (value as Record<string, unknown>).access === "string"
      );
    } catch {
      return false;
    }
  }, 15_000);
  summary.authed = authed;

  const cached = await waitFor(() => hasRoute(readJson(cachePath), "opencode-go/glm-5.2"), 15_000);
  summary.cacheReady = cached;

  // Zen API key 登录（login_api_key）：落盘 + 目录刷新 + models 事件。
  await sleep(20);
  const beforeZenFetchedAt = fetchedAtOf(readJson(cachePath));
  summary.loginApiKey = post({
    cmd: "login_api_key",
    provider: "opencode",
    key: "zen-api-key-1",
  });
  const zenAuthed = await waitFor(() => {
    try {
      const value: unknown = JSON.parse(readStore("opencode", "opencode"));
      return (
        typeof value === "object" &&
        value !== null &&
        (value as Record<string, unknown>).type === "key" &&
        (value as Record<string, unknown>).key === "zen-api-key-1"
      );
    } catch {
      return false;
    }
  }, 15_000);
  const zenRefreshed = await waitFor(
    () => fetchedAtOf(readJson(cachePath)) !== beforeZenFetchedAt,
    15_000,
  );
  summary.zenAuthed = zenAuthed;
  summary.zenRefreshed = zenRefreshed;
  await sleep(100);

  // get_models：立即 emit 缓存快照 + 异步刷新后再 emit 一次（等刷新落定再继续）。
  const beforeModels = readJson(cachePath);
  const beforeFetchedAt = fetchedAtOf(beforeModels);
  await sleep(30);
  summary.getModels = post({ cmd: "get_models", source: "thinking" }).ok;
  const refreshed = await waitFor(
    () => fetchedAtOf(readJson(cachePath)) !== beforeFetchedAt,
    15_000,
  );
  summary.modelsRefreshed = refreshed;
  await sleep(100);

  summary.setModel = post({
    cmd: "set_model",
    provider: "opencode-go",
    model: "glm-5.2",
  });
  summary.setEffort = post({ cmd: "set_effort", effort: "low" });
  summary.userMessage = post({ cmd: "user_message", text: "OPENCODE-TURN-ONE: hello." });
  // follow_up 在同 run 内开第二 turn：验证 per-route contextWindow 阈值（全局窗口 100
  // 若被误用会触发压缩；route 窗口 200000 不应触发）。
  summary.followUp = post({ cmd: "follow_up", text: "OPENCODE-TURN-TWO: second turn." });

  const ended = await waitFor(() => Number(summary.turnEnds) >= 2, 15_000);
  summary.turnCompleted = ended;
  const idle = await waitIdle();
  summary.idle = idle;

  // 部分失败：zen 端点失败 → go 刷新、zen 保留上次目录（不置空、不覆盖缓存旧 flavor）。
  await sleep(20);
  const beforePartialFetchedAt = fetchedAtOf(readJson(cachePath));
  cfg.opencodeZenBase = base + "/zen-down";
  summary.getModelsPartial = post({ cmd: "get_models", source: "thinking" }).ok;
  const partialRefreshed = await waitFor(
    () => fetchedAtOf(readJson(cachePath)) !== beforePartialFetchedAt,
    15_000,
  );
  summary.partialRefreshed = partialRefreshed;
  await sleep(100);
  const cacheAfterPartial = readJson(cachePath);
  summary.partialGoRoute = hasRoute(cacheAfterPartial, "opencode-go/glm-5.2");
  summary.partialZenRoute = hasRoute(cacheAfterPartial, "opencode/grok-build-0.1");

  // 两端都失败：保留上次目录并返回 error（缓存文件不被覆盖）。
  const cacheRawBeforeBothFail = readText(cachePath);
  cfg.opencodeGoBase = base + "/go-down";
  cfg.opencodeZenBase = base + "/zen-down";
  await sleep(20);
  summary.getModelsBothFail = post({ cmd: "get_models", source: "thinking" }).ok;
  await sleep(800);
  const cacheRawAfterBothFail = readText(cachePath);
  const cacheAfterBothFail = readJson(cachePath);
  summary.bothFailCacheUnchanged =
    cacheRawBeforeBothFail !== "" && cacheRawBeforeBothFail === cacheRawAfterBothFail;
  summary.bothFailGoRoute = hasRoute(cacheAfterBothFail, "opencode-go/glm-5.2");
  summary.bothFailZenRoute = hasRoute(cacheAfterBothFail, "opencode/grok-build-0.1");
  cfg.opencodeGoBase = base + "/go";
  cfg.opencodeZenBase = base + "/zen";

  // agent_end 后的用量刷新已 fire-and-forget；get_usage 后再等在途作业 settle 才 close。
  summary.getUsage = post({ cmd: "get_usage" });
  summary.inflightSettled = await waitInflightSettled();
  summary.closed = post({ cmd: "close" }).ok;
}

void orchestrate();

// 长活入口：agent.js 顶层在 close 后落定，本模块尾部才继续（emit 汇总 + exit 0）。
await import("./agent.js");
emit("opencode_probe", summary);
exit(0);