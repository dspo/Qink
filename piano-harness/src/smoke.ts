/**
 * Piano sidecar 自检场景（spike）：只依赖 faux provider，无需网络、确定性。
 * 模式取自 pi-durable 上游 examples（16-coding-tools / 13-chat / 18-json / 12-recovery）。
 *
 * 步骤（每步打印 PASS/FAIL 行，带测量值）：
 *   S1 打开存储（sqlite = <stateRoot>/sessions.sqlite 单文件；jsonl = 目录旁路）；
 *   S2 openPianoHarness 全链打开（图片处理器 + codemode 沙箱 + 全部扩展；
 *      photon 处理器旁测）；旁测 wasm 定位见结果 wasmHow；
 *      S2.1 图片处理器真解码一张 11×11 PNG（单文件产物里 installed 入口失效的回归）；
 *      S2.3 OAuth 流装载（github-copilot toAuth，无网络）——单文件产物里 pi-ai 的
 *      变量 specifier 动态 import 落到 $bunfs 解析不到，靠 main.ts 静态注册；
 *   S3 开根会话 + watch()，逐修订摘要（entry kinds、pi.live 键）；
 *   S2.4 pi-natives 原生库装载（版本戳、搜索根）——工具集的引擎在位；
 *   S4 脚本化 faux 应答驱动 write / read / bash / codemode / 终答，
 *      断言落盘文件内容与 submission 终态 done；
 *   S6 第二轮脚本化应答走替换/新增的工具：edit / grep / glob / ast_grep / wait，
 *      逐个断言工具结果非错误且内容命中（durable 全链路：参数校验、注册表、结果入库）；
 *   S5 close 后原存储重开，断言条目数量与种类保持；
 *   crash/resume 探针见 CLI（--crash-probe / --resume-probe）。
 *
 * 自检结果结构化返回（main.ts 的 selfcheck op 复用），stdout 只在 CLI 直跑时
 * 使用；sidecar 内一律走 log 回调（stderr），保持 stdout 协议干净。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { Harness, ToolResultEntry, createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DEFAULT_IMAGE_LIMITS, createCodingTools } from "@earendil-works/pi-durable/tools";
import { openPianoHarness, type PianoHarness } from "./harness";
import { locateWasm } from "./wasm";

const context = BACKGROUND_CONTEXT;
/** 11×11 PNG（provider 接受的最小边长；图片处理器探针用） */
const PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAsAAAALCAIAAAAmzuBxAAAADUlEQVR4nGNgGAX0BwABdgABng9ZqQAAAABJRU5ErkJggg==";
function pixelPng(): Uint8Array {
  return new Uint8Array(Buffer.from(PIXEL_PNG_BASE64, "base64"));
}
/** faux 模型 id（fauxProvider 内置目录里的默认成员） */
const FAUX_MODEL = "faux-1";
/** write 工具落盘的文件名与内容（S4 断言依据） */
const FILE_NAME = "piano.txt";
const FILE_CONTENT = "piano speaks\n";
/** S6 用：ast_grep 的样本源码（workspace 里先落盘） */
const SAMPLE_TS = "console.log('piano');\n";
/** S6 用：grep 样本与编辑后的词 */
const EDITED_WORD = "whispers";
/** codemode 脚本返回的标记（工具结果文本里要能找到） */
const CODEMODE_MARKER = "PIANO-CODEMODE-OK";
const CODEMODE_SCRIPT = `const f = await tools.read({ path: ${JSON.stringify(FILE_NAME)} });\nreturn ${JSON.stringify(`${CODEMODE_MARKER}-`)} + typeof f;`;

export type StorageKind = "sqlite" | "jsonl";

export interface SmokeStep {
  /** 步骤 id（S1…S5，或 S2 下的分项编号） */
  id: string;
  label: string;
  ok: boolean;
  /** 测量值 / 证据 */
  detail: string;
}

export interface SmokeResult {
  storageKind: StorageKind;
  storagePath: string;
  ok: boolean;
  steps: SmokeStep[];
  /** codemode 沙箱最终生效的形态（worker / inline） */
  codemodeMode: string;
  /** 各 wasm 资产的定位途径（embedded / installed / adjacent / failed） */
  wasmHow: Record<string, string>;
  /** watch 收到的修订数 */
  revisions: number;
  /** 最后几条 watch 修订摘要 */
  revisionLog: string[];
  durationMs: number;
}

export interface SmokeOptions {
  storageKind: StorageKind;
  /** 进度与 PASS/FAIL 行的去处（缺省 console.error，stdout 保持协议干净） */
  log?: (line: string) => void;
}

class StepRecorder {
  readonly steps: SmokeStep[] = [];
  constructor(private readonly log: (line: string) => void) {}
  step(id: string, label: string, ok: boolean, detail: string): void {
    this.steps.push({ id, label, ok, detail });
    this.log(`[${ok ? "PASS" : "FAIL"}] ${id} ${label}${detail.length > 0 ? ` — ${detail}` : ""}`);
  }
  get ok(): boolean {
    return this.steps.every((step) => step.ok);
  }
}

/** faux 应答脚本：write → read → bash → codemode → 终答（S4 的顺序即此序） */
function scriptedResponses(): ReturnType<typeof fauxProvider> {
  const faux = fauxProvider();
  const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
    fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
  faux.setResponses([
    toolCall("write", { path: FILE_NAME, content: FILE_CONTENT }, "w"),
    toolCall("read", { path: FILE_NAME }, "r"),
    toolCall("bash", { command: "echo hello && pwd" }, "b"),
    toolCall("codemode", { code: CODEMODE_SCRIPT }, "c"),
    fauxAssistantMessage([fauxText("All four tools answered; the file is on disk.")]),
    // S6（第二轮）：替换/新增的工具各打一枪
    toolCall("edit", { path: FILE_NAME, old_string: "speaks", new_string: EDITED_WORD }, "e"),
    toolCall("grep", { pattern: EDITED_WORD }, "g"),
    toolCall("glob", { pattern: "*.txt" }, "G"),
    toolCall("ast_grep", { pattern: "console.log($$$ARGS)" }, "a"),
    toolCall("wait", {}, "W"),
    fauxAssistantMessage([fauxText("Edited, searched, and confirmed nothing is running.")]),
  ]);
  return faux;
}

/**
 * codemode worker 入口候选：先按包默认解析（开发直跑成立），失败再试编译
 * 产物里嵌入的 worker entrypoint（build.mjs 的第二 entrypoint，bun 的嵌入
 * 文件按相对 specifier 寻址）。PIANO_CODEMODE_WORKER_URL 可显式指定或置空
 * 禁用 worker。
 */
const CODEMODE_WORKER_URL = process.env.PIANO_CODEMODE_WORKER_URL;
const WORKER_URL_CANDIDATES: (string | undefined)[] =
  CODEMODE_WORKER_URL !== undefined
    ? [CODEMODE_WORKER_URL.length > 0 ? CODEMODE_WORKER_URL : undefined]
    : [undefined, "./codemode-worker.ts"];

/** 打包 wasm 定位：quickjs / pi-images / photon 各记一条途径。 */
async function wasmHow(): Promise<Record<string, string>> {
  const how: Record<string, string> = {};
  for (const asset of ["quickjs", "piImages", "photon"] as const) {
    try {
      const found = await locateWasm(asset);
      how[asset] = found.how;
    } catch (error) {
      how[asset] = `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return how;
}

/** 经 openPianoHarness 开一套 harness（注入 faux 模型；用户级 skills 关掉以免读真实 ~/.agents）。 */
async function buildHarness(stateRoot: string, kind: StorageKind): Promise<PianoHarness> {
  const faux = scriptedResponses();
  const models = createModels();
  models.setProvider(faux.provider);
  return openPianoHarness({ stateRoot, storage: kind, models, userSkillsDir: "", mcp: false });
}

/** photon 处理器旁测（不进 registry，只记录能否初始化）。 */
async function photonProbe(recorder: StepRecorder | null): Promise<void> {
  try {
    // 单文件产物里 createNodePhotonImages（createRequire 解析安装包）不可用——
    // pi-durable 文档给单文件二进制的做法是自带 wasm 字节调 createPhotonImages；
    // 与 harness 的 pi-images 路径同理，经 locateWasm 读随包/嵌入的 photon wasm。
    const located = await locateWasm("photon");
    const bytes = await readFile(located.path);
    const { createPhotonImages } = await import("@earendil-works/pi-durable/images");
    await createPhotonImages(new Uint8Array(bytes));
    recorder?.step("S2.2", "createPhotonImages(随包/嵌入 photon wasm)（旁测）", true, `photon 处理器就绪（${located.how}）`);
  } catch (error) {
    recorder?.step("S2.2", "createPhotonImages(随包/嵌入 photon wasm)（旁测）", false, error instanceof Error ? error.message : String(error));
  }
}

/** 单种存储的完整场景（S1–S5）。 */
export async function runSmoke(options: SmokeOptions): Promise<SmokeResult> {
  const log = options.log ?? ((line: string) => console.error(line));
  const kind = options.storageKind;
  const started = Date.now();
  const recorder = new StepRecorder(log);
  const revisionLog: string[] = [];
  let revisions = 0;

  // S1：存储落点（stateRoot；sqlite = <root>/sessions.sqlite 单文件，jsonl = 目录），顺带建一个小工作区
  const stateRoot = await mkdtemp(join(tmpdir(), "piano-smoke-"));
  const storagePath = kind === "sqlite" ? join(stateRoot, "sessions.sqlite") : stateRoot;
  const workspace = await mkdtemp(join(tmpdir(), "piano-work-"));
  let piano: PianoHarness | undefined;
  try {
    try {
      if (kind === "sqlite") await openNodeSqliteStorage(storagePath);
      else await openNodeJsonlStorage(storagePath, context);
      recorder.step("S1", `${kind} 存储打开`, true, storagePath);
    } catch (error) {
      recorder.step("S1", `${kind} 存储打开`, false, error instanceof Error ? error.message : String(error));
      throw error;
    }

    await photonProbe(recorder);
    piano = await buildHarness(stateRoot, kind);
    recorder.step("S2", "openPianoHarness 全链打开", true, `codemode=${piano.codemodeMode} storage=${piano.storageKind} path=${piano.storagePath}`);

    // S2.1：图片处理器真解码（pi-images wasm 定位得到、编译得过；selfcheck 跑在
    // 编译产物里，单文件下 installed 入口失效这条回归靠它兜住）
    let preparedOk = false;
    let preparedDetail = "";
    try {
      const prepared = await piano.images.prepare(pixelPng(), "image/png", DEFAULT_IMAGE_LIMITS);
      preparedOk = prepared !== undefined;
      preparedDetail = prepared === undefined ? "undefined（未解码）" : `mime=${prepared.mimeType} base64=${prepared.data.length}`;
    } catch (error) {
      preparedDetail = error instanceof Error ? error.message : String(error);
    }
    recorder.step("S2.1", "images.prepare 11×11 PNG", preparedOk, preparedDetail);

    // S2.3：OAuth 流装载（只装载 + toAuth，不登录不刷新、无网络）：pi-ai 缺省经
    // 变量 specifier 动态 import 包内文件，单文件产物里落到 $bunfs 解析不到，
    // main.ts bootstrap 先 registerBunOAuthFlows() 静态注册——这一步在编译产物里
    // 兜住「github-copilot 刷新报 Cannot find module github-copilot.ts」的回归
    let oauthOk = false;
    let oauthDetail = "";
    try {
      const oauth = githubCopilotProvider().auth.oauth;
      if (oauth === undefined) throw new Error("github-copilot provider 无 oauth 面");
      const auth = await oauth.toAuth({ type: "oauth", access: "probe-access", refresh: "probe-refresh", expires: 0 });
      oauthOk = auth.apiKey === "probe-access";
      oauthDetail = oauthOk ? "github-copilot toAuth 就绪" : `apiKey=${String(auth.apiKey)}`;
    } catch (error) {
      oauthDetail = error instanceof Error ? error.message : String(error);
    }
    recorder.step("S2.3", "OAuth 流装载（github-copilot toAuth）", oauthOk, oauthDetail);

    // S2.4：pi-natives 装载（read/edit/bash/grep/glob/ast_* 的引擎；失败时 harness 已回落
    // durable 自带工具集——这里如实判 FAIL，selfcheck 要暴露的是「能力降级了」）
    const natives = piano.natives;
    const nativesOk = natives.state === "ready";
    recorder.step(
      "S2.4",
      "pi-natives 原生库装载",
      nativesOk,
      natives.state === "ready"
        ? `version=${natives.version} dir=${natives.nativesDir} grammarDir=${natives.grammarDir}`
        : `state=${natives.state}${natives.state === "failed" ? ` error=${natives.error}` : ""}`,
    );
    // S6 的样本源码（ast_grep 的对象）
    await writeFile(join(workspace, "sample.ts"), SAMPLE_TS, "utf8");

    // S3：根会话 + watch（先挂上再 submit，修订全覆盖）
    const root = await piano.harness.root(context, {
      agent: { model: { provider: "faux", modelId: FAUX_MODEL }, cwd: workspace },
    });
    recorder.step("S3.1", "根会话创建", true, `model=${FAUX_MODEL} cwd=${workspace}`);
    const watch = await root.watch(context);
    const initial = watch.value;
    revisions += 1;
    revisionLog.push(
      `#${revisions} entries=${initial.entries.length} live={${Object.keys(initial.docs["pi.live"] ?? {}).join("|")}}`,
    );
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      revisions += 1;
      const value = call.value;
      const kinds = value.entries.slice(-4).map((entry) => String(entry.kind)).join(",");
      revisionLog.push(
        `#${revisions} entries=${value.entries.length} tail=[${kinds}] live={${Object.keys(value.docs["pi.live"] ?? {}).join("|")}}`,
      );
    });
    recorder.step("S3.2", "watch 挂载", true, `初版 entries=${initial.entries.length}`);

    // S4：脚本化一轮：write / read / bash / codemode / 终答
    const submission = await root.submit({ type: "input", content: "写入、读回、跑命令、codemode 读文件，然后总结。" }, context);
    const settled = await submission.wait(context);
    const done = settled.status === "done" && settled.type === "input";
    recorder.step("S4.1", "submission 终态", done, `status=${settled.status}`);
    let fileOk = false;
    let fileDetail = "";
    try {
      const actual = await readFile(join(workspace, FILE_NAME), "utf8");
      fileOk = actual === FILE_CONTENT;
      fileDetail = `bytes=${actual.length} match=${fileOk}`;
    } catch (error) {
      fileDetail = error instanceof Error ? error.message : String(error);
    }
    recorder.step("S4.2", "write 落盘断言", fileOk, fileDetail);

    // 工具结果抽查：bash 输出与 codemode 标记
    const transcript = await root.entries({}, 100, undefined, context);
    const toolTexts = new Map<string, string>();
    for (const entry of [...transcript.items].reverse()) {
      if (!ToolResultEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (!message || message.role !== "toolResult") continue;
      const text = message.content
        .map((item: { type: string; text?: string }) => (item.type === "text" && typeof item.text === "string" ? item.text : ""))
        .join("");
      if (!toolTexts.has(message.toolName)) toolTexts.set(message.toolName, text);
    }
    const bashText = toolTexts.get("bash") ?? "";
    const bashOk = bashText.includes("hello");
    recorder.step("S4.3", "bash 工具结果含 hello", bashOk, `len=${bashText.length}`);
    const codemodeText = toolTexts.get("codemode") ?? "";
    const codemodeOk = codemodeText.includes(CODEMODE_MARKER);
    recorder.step("S4.4", "codemode 工具结果含标记", codemodeOk, `len=${codemodeText.length} head=${codemodeText.slice(0, 80)}`);

    // S6：第二轮——edit / grep / glob / ast_grep / wait 全链路（faux 脚本续写）
    const submission2 = await root.submit({ type: "input", content: "编辑、检索、结构化搜索，然后确认没有后台作业。" }, context);
    const settled2 = await submission2.wait(context);
    recorder.step("S6.1", "第二轮 submission 终态", settled2.status === "done" && settled2.type === "input", `status=${settled2.status}`);
    const transcript2 = await root.entries({}, 200, undefined, context);
    const results = new Map<string, { text: string; isError: boolean }>();
    for (const entry of [...transcript2.items].reverse()) {
      if (!ToolResultEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (!message || message.role !== "toolResult") continue;
      const text = message.content
        .map((item: { type: string; text?: string }) => (item.type === "text" && typeof item.text === "string" ? item.text : ""))
        .join("");
      if (!results.has(message.toolName)) results.set(message.toolName, { text, isError: message.isError });
    }
    const probe = (name: string, needle: string): { ok: boolean; detail: string } => {
      const result = results.get(name);
      const ok = result !== undefined && !result.isError && result.text.includes(needle);
      return { ok, detail: result === undefined ? "无结果" : `isError=${String(result.isError)} len=${result.text.length} head=${result.text.slice(0, 80)}` };
    };
    const edited = await readFile(join(workspace, FILE_NAME), "utf8");
    const editProbe = probe("edit", EDITED_WORD);
    recorder.step("S6.2", "edit 落盘 + 结果非错误", editProbe.ok && edited === FILE_CONTENT.replace("speaks", EDITED_WORD), `${editProbe.detail} file=${JSON.stringify(edited)}`);
    const grepProbe = probe("grep", `${FILE_NAME}:1:`);
    recorder.step("S6.3", "grep 命中编辑后的行", grepProbe.ok, grepProbe.detail);
    const globProbe = probe("glob", FILE_NAME);
    recorder.step("S6.4", "glob 列出 piano.txt", globProbe.ok, globProbe.detail);
    const astProbe = probe("ast_grep", "console.log('piano')");
    recorder.step("S6.5", "ast_grep 结构化命中", astProbe.ok, astProbe.detail);
    const waitProbe = probe("wait", "No background jobs");
    recorder.step("S6.6", "wait 无作业即回", waitProbe.ok, waitProbe.detail);

    // S5：close 后原存储重开，条目应原样还在（基线取 S6 之后的 transcript2：两轮都在库里）
    await watch.stop();
    const before = [...transcript2.items].reverse().map((entry) => String(entry.kind));
    await piano.close(context);
    let reopenOk = false;
    let reopenDetail = "";
    let after: string[] = [];
    try {
      const reopened = await buildHarness(stateRoot, kind);
      await reopened.harness.root(context);
      const transcript2 = await reopened.harness
        .root(context)
        .then((r) => r.entries({}, 100, undefined, context));
      after = [...transcript2.items].reverse().map((entry) => String(entry.kind));
      reopenOk =
        after.length === before.length && after.every((value, index) => value === before[index]);
      reopenDetail = `before=${before.length} after=${after.length} kinds 一致=${reopenOk}`;
      await reopened.close(context);
    } catch (error) {
      reopenDetail = error instanceof Error ? error.message : String(error);
    }
    recorder.step("S5", `${kind} 存储重开条目保持`, reopenOk, reopenDetail);
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    log(`[smoke] ${kind} 场景中止：${message}`);
    // 中止必须让 ok 变假：已过的步骤不能掩盖没跑到的步骤
    recorder.step("ABORT", `${kind} 场景提前中止`, false, message.slice(0, 300));
  } finally {
    await piano?.close(context).catch(() => undefined);
    await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }

  const ok = recorder.ok;
  log(`[SMOKE] kind=${kind} ${ok ? "PASS" : "FAIL"} steps=${recorder.steps.filter((s) => s.ok).length}/${recorder.steps.length} durationMs=${Date.now() - started}`);
  for (const line of revisionLog.slice(0, 12)) log(`[WATCH] ${kind} ${line}`);
  return {
    storageKind: kind,
    storagePath,
    ok,
    steps: recorder.steps,
    codemodeMode: piano?.codemodeMode ?? "未记录（场景失败）",
    wasmHow: await wasmHow(),
    revisions,
    revisionLog,
    durationMs: Date.now() - started,
  };
}

/** sqlite + jsonl 各跑一遍；selfcheck 的口径。 */
export async function runSmokeAll(log?: (line: string) => void): Promise<SmokeResult[]> {
  return [await runSmoke({ storageKind: "sqlite", log }), await runSmoke({ storageKind: "jsonl", log })];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)),
  ]);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * crash 探针：开 sqlite 存储跑一轮 bash sleep，模型应答在途时 process.exit(9)
 * （无清理、无 close，模拟进程被杀）。存留存储给 --resume-probe。
 */
async function crashProbe(databasePath: string): Promise<never> {
  const log = (line: string) => console.error(`[crash-probe] ${line}`);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 3" }, { id: "slow" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("after sleep")]),
  ]);
  const registry = createRegistry();
  registry.install(createCodingTools());
  const workspace = await mkdtemp(join(tmpdir(), "piano-crash-"));
  const harness = await Harness.open(await openNodeSqliteStorage(databasePath), {
    models,
    registry,
    env: (target: { cwd?: string }) => new NodeExecutionEnv({ cwd: target.cwd ?? workspace }),
  }, context);
  const root = await harness.root(context, {
    agent: { model: { provider: "faux", modelId: FAUX_MODEL }, cwd: workspace },
  });
  void root.submit({ type: "input", content: "跑一条慢命令" }, context);
  // watch 句柄的 value 不随提交自动刷新，直接轮询 entries：等到模型应答
  // （bash 慢命令在途）就硬杀自己，确保落盘的是「跑到一半」的存储
  for (let waited = 0; waited < 10_000; waited += 100) {
    await sleep(100);
    const transcript = await root.entries({}, 20, undefined, context);
    const kinds = [...transcript.items].map((entry) => String(entry.kind));
    if (kinds.includes("pi.assistant")) {
      log(`run 在途（kinds=${kinds.join(",")}），process.exit(9)`);
      process.exit(9);
    }
  }
  log("10s 内没等到在途迹象，仍按 crash 退出");
  process.exit(9);
}

/** resume 探针：原存储重开，inspect 报在途状态，resume() 后等收尾。 */
async function resumeProbe(databasePath: string): Promise<void> {
  const log = (line: string) => console.error(`[resume-probe] ${line}`);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxText("resumed and finished")]),
  ]);
  const registry = createRegistry();
  registry.install(createCodingTools());
  const harness = await Harness.open(await openNodeSqliteStorage(databasePath), {
    models,
    registry,
    env: () => new NodeExecutionEnv({ cwd: tmpdir() }),
  }, context);
  const inspection = (await harness.inspect(context)) as unknown;
  log(`inspect（resume 前）：${JSON.stringify(inspection).slice(0, 600)}`);
  harness.resume();
  try {
    await withTimeout(harness.waitForIdle(context), 15_000, "waitForIdle");
    log("waitForIdle：空闲（在途一轮已收尾）");
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
  }
  const root = await harness.root(context);
  const transcript = await root.entries({}, 100, undefined, context);
  const kinds = [...transcript.items].reverse().map((entry) => String(entry.kind));
  log(`重开条目 kinds：${kinds.join(",")}`);
  await harness.close(context);
}

/** CLI：bun run src/smoke.ts [--storage sqlite|jsonl|both] | --crash-probe <path> | --resume-probe <path> */
if (import.meta.main) {
  const args = process.argv.slice(2);
  const crashIndex = args.indexOf("--crash-probe");
  const resumeIndex = args.indexOf("--resume-probe");
  if (crashIndex >= 0) {
    await crashProbe(args[crashIndex + 1] ?? join(tmpdir(), `piano-crash-${Date.now()}.sqlite`));
  } else if (resumeIndex >= 0) {
    await resumeProbe(args[resumeIndex + 1] ?? join(tmpdir(), "piano-resume-missing.sqlite"));
  } else {
    const storageIndex = args.indexOf("--storage");
    const which = storageIndex >= 0 ? args[storageIndex + 1] : "both";
    const kinds: StorageKind[] = which === "sqlite" ? ["sqlite"] : which === "jsonl" ? ["jsonl"] : ["sqlite", "jsonl"];
    let allOk = true;
    for (const kind of kinds) {
      const result = await runSmoke({ storageKind: kind, log: (line) => console.log(line) });
      if (!result.ok) allOk = false;
    }
    process.exitCode = allOk ? 0 : 1;
  }
}
