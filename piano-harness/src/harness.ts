/**
 * Piano harness 引擎：把 pi-durable 组装成一个可开的 PianoHarness。
 *
 * 组装（Phase 1 = 全量能力、无门控无围栏）：
 *   - 存储：<stateRoot>/sessions.sqlite（正式路径，openNodeSqliteStorage）；
 *     `storage: "jsonl"` 仅调试旁路（selfcheck 双跑对照）。
 *   - 模型：缺省从 agentDir（缺省 ~/.pi/agent）构建——auth.json 凭据
 *     （FileCredentialStore）+ models.json 自建 provider（loadModelsConfig/
 *     applyModelsConfig，坏文件报告不抛）；测试可注入现成 Models（faux）。
 *     settings.json 的用户默认（defaultProvider/defaultModel/defaultThinkingLevel，
 *     pi CLI 约定）解析成 userDefaults + catalogReport（契约 §4 report），
 *     会话创建未显式给 model 时应用（src/pi-settings.ts）。
 *   - 工具与扩展：coding-tools——oh-my-pi 工具语义在 @oh-my-pi/pi-natives 引擎上的
 *     移植（src/tools/）：read / write / edit / bash（持久会话）替换 durable 自带同名
 *     工具，新增 wait / grep / glob / ast_grep / ast_edit；原生库装载失败则**回落**
 *     durable 自带工具集（名字不变、能力降级、natives 字段如实报告）。
 *     其余：codemode（QuickJS 沙箱，嵌入 wasm + worker entrypoint，与 spike 一致）、
 *     fit-images、piano-context（cwd/platform/date/agents_md）、piano-skills、
 *     piano-todo、subagents、tool_search、mcp（pi 约定 mcp.json，按会话 cwd 惰性连接）。
 *   - 环境：每个会话 plain NodeExecutionEnv({ cwd })（cwd 缺省回落 stateRoot）。
 *
 * durable 的默认 settings 原样保留，只透传 options 里的显式覆盖
 * （settings/now/onReport）；进程默认放置模式 steeringMode/followUpMode =
 * "all"（契约 §9：边界到达一次放置全部同类条目）。每个新会话/分叉的创建提交
 * 落一份 piano.meta（契约 §7）。close 同时收尾 codemode 沙箱。
 */

import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import type { CredentialStore } from "@earendil-works/pi-ai";
import {
  CodemodeSandbox,
  InlineCodemodeSandbox,
  loadQuickJSWasm,
  type CodemodeSandboxBase,
} from "@earendil-works/pi-codemode";
import {
  Harness,
  type EnvTarget,
  type HarnessSettings,
  type Report,
  createRegistry,
  defineExtension,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createPiImages } from "@earendil-works/pi-durable/images/pi-images";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools, createPowerShellTool, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { compileImages } from "@earendil-works/pi-images";
import { applyModelsConfig, FileCredentialStore, loadModelsConfig, type LoadedModelsConfig } from "./credentials";
import { MemoryCredentialStore } from "./credentials";
import { createPianoCodingTools } from "./extensions/coding-tools";
import { createPianoEconomizerExtension } from "./extensions/economizer";
import { createAskExtension } from "./extensions/ask";
import { createPianoContextExtension } from "./extensions/context";
import { createMcpExtension, type McpExtension } from "./extensions/mcp";
import { createRewindExtension } from "./extensions/rewind";
import { createPianoSkillsExtension } from "./extensions/skills";
import { createSubagentsExtension } from "./extensions/subagents";
import { createTodoExtension } from "./extensions/todo";
import { economizerOptionsFromEnv, loadEconomizerConfigFile, resolveEconomizerOptions, type EconomizerOptions, type ResolvedEconomizerOptions } from "./economizer/config";
import { EconomizerConvDoc, EconomizerRepoDoc, emptyConvState, normalizeRepoState, type RepoEconomizerState } from "./economizer/docs";
import { forgetFact } from "./economizer/microskills";
import { repositoryTop } from "./economizer/repo-key";
import { restoreTool } from "./economizer/toolprune";
import { configureNatives, loadNatives, nativesStatus, type NativesStatus } from "./natives";
import { buildCatalogReport, readPiSettings, resolveUserDefaults, type CatalogReport, type UserDefaults } from "./pi-settings";
import { PianoAskDoc } from "./ask/doc";
import { PianoMetaDoc } from "./server/meta";
import { PianoToolState } from "./tools/state";
import { locateWasm } from "./wasm";

export type { CodemodeSandboxBase };

export interface PianoHarnessOptions {
  /** piano 状态根：会话库在 <stateRoot>/sessions.sqlite（jsonl 时直接用该目录）。 */
  stateRoot: string;
  /** pi 配置目录（auth.json / models.json）；缺省 ~/.pi/agent。 */
  agentDir?: string;
  /** skills 用户级目录覆盖（缺省 ~/.agents/skills；空串禁用）。 */
  userSkillsDir?: string;
  /** MCP 扩展开关；缺省开。测试/自检传 false，避免按真实 mcp.json 连外部服务器。 */
  mcp?: boolean;
  /** 存储形态；缺省 sqlite（正式路径）。jsonl 仅调试/selfcheck 对照。 */
  storage?: "sqlite" | "jsonl";
  /** 覆盖模型集合（测试注入 faux）；缺省从 agentDir 构建。 */
  models?: Models;
  /** 凭据存储句柄；缺省 agentDir 的 auth.json（注入 Models 且未给时为进程内存储）。 */
  credentials?: CredentialStore;
  /**
   * 模型目录的环境 key 源（内置 provider 兜底注册只读它探测 env key，见
   * registerUnconfiguredBuiltins）；缺省 process.env。测试注入空对象：开发者
   * 机器上的 ANTHROPIC_API_KEY 之类不该让「空目录」用例变红。
   */
  modelEnv?: NodeJS.ProcessEnv;
  /** durable settings 覆盖；缺省只放进程默认（steeringMode/followUpMode = "all"）。 */
  settings?: HarnessSettings;
  /** Harness 时钟覆盖（测试注入）。 */
  now?: () => number;
  /** 非致命失败汇报（任务 faulted、Session 失败等）。 */
  onReport?: (report: Report) => void;
  /** 全量替换环境构造；缺省按会话 cwd 建 plain NodeExecutionEnv。 */
  env?: (target: EnvTarget, context: Context) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
  /** TokenEconomizer 三板斧配置（默认 microskills off / toolprune on / loopguard on）。 */
  economizer?: EconomizerOptions;
}

/** economizer 管理面：状态读取与可逆操作（restore/forget）；所有写操作走 durable commit。 */
export interface EconomizerAdmin {
  readonly config: ResolvedEconomizerOptions;
  status(cwd: string, context?: Context): Promise<RepoEconomizerState>;
  restoreTool(cwd: string, tool: string, context?: Context): Promise<boolean>;
  forgetFact(cwd: string, factId: string, context?: Context): Promise<boolean>;
}

/** openPianoHarness 的产物：纯组合对象，durable Harness 原样放在 harness 字段。 */
export interface PianoHarness {
  /** durable Harness 本体（不包装、不改写；会话/提交/signal 等全部经它调用）。 */
  readonly harness: Harness;
  /** 模型集合（注入或自建；协议服务 models.list / login 用）。 */
  readonly models: Models;
  /** 凭据存储（FileCredentialStore 或注入/内存；协议服务凭据面用）。 */
  readonly credentials: CredentialStore;
  /** 图片处理器（submit 的 fitImages 归一化用）。 */
  readonly images: ImageProcessor;
  /** codemode 沙箱（close 时关闭）。 */
  readonly codemode: CodemodeSandboxBase;
  /** codemode 沙箱最终生效形态（worker / inline）。 */
  readonly codemodeMode: string;
  /** 自建模型时的 models.json 装载报告（error/warnings）；注入 Models 时为 undefined。 */
  readonly modelsReport: LoadedModelsConfig | undefined;
  /** 用户默认（pi settings 的 defaultProvider/defaultModel/defaultThinkingLevel 解析产物）。 */
  readonly userDefaults: UserDefaults;
  /** 目录实况诊断（契约 §4 models.list 的 report 字段）。 */
  readonly catalogReport: CatalogReport;
  /** @oh-my-pi/pi-natives 装载状态（selfcheck / 诊断用；failed 时工具集已回落 durable 自带）。 */
  readonly natives: NativesStatus;
  /** economizer 管理面（只读状态 / restore tool / forget fact）与生效配置。 */
  readonly economizer: EconomizerAdmin;
  /** 会话级工具状态（EditStore / 持久 shell / 后台作业表）；natives 不可用时为 undefined。 */
  readonly toolState: PianoToolState | undefined;
  readonly storageKind: "sqlite" | "jsonl";
  readonly storagePath: string;
  /** 关闭 harness 并收尾 codemode 沙箱。 */
  close(context: Context): Promise<void>;
}

/** 缺省 agentDir：~/.pi/agent（与 pi CLI / zu 共用）。 */
export function defaultAgentDir(): string {
  return join(homedir(), ".pi", "agent");
}

/**
 * 从 agentDir 构建模型集合（auth.json 凭据 + models.json 自建 provider）。
 * env 是内置 provider 兜底注册的环境 key 源（缺省 process.env）。
 */
async function buildModelsFromAgentDir(
  agentDir: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ models: Models; credentials: CredentialStore; report: LoadedModelsConfig }> {
  const report = await loadModelsConfig(agentDir);
  const credentials = new FileCredentialStore(FileCredentialStore.defaultPath(agentDir));
  const models = createModels({ credentials });
  await applyModelsConfig(models, report, { credentials, ...(env !== undefined ? { env } : {}) });
  return { models, credentials, report };
}

/**
 * codemode 沙箱：优先 worker 版（CodemodeSandbox），探针失败回落 inline 版。
 * worker 入口候选按 spike 的三级自适应：包默认 → 嵌入 build entrypoint
 * （build.mjs 第二 entrypoint，产物里按相对 specifier 寻址）→ inline 兜底。
 */
async function openCodemodeSandbox(): Promise<{ sandbox: CodemodeSandboxBase; mode: string }> {
  const quickjs = await locateWasm("quickjs");
  const wasm = loadQuickJSWasm(quickjs.path);
  const workerUrl = process.env.PIANO_CODEMODE_WORKER_URL;
  const candidates: (string | undefined)[] =
    workerUrl !== undefined ? [workerUrl.length > 0 ? workerUrl : undefined] : [undefined, "./codemode-worker.ts"];
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const sandbox = new CodemodeSandbox({ wasm, ...(candidate !== undefined ? { workerUrl: candidate } : {}) });
      const probe = await sandbox.execute("return 40 + 2");
      if (!probe.ok) throw new Error(`worker 沙箱探针失败：${JSON.stringify(probe.error)}`);
      return { sandbox, mode: `worker(workerUrl=${candidate ?? "默认"})` };
    } catch (error) {
      failures.push(`workerUrl=${candidate ?? "默认"}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const inline = new InlineCodemodeSandbox({ wasm });
  const probe = await inline.execute("return 40 + 2");
  if (!probe.ok) {
    throw new Error(`codemode 沙箱 worker 与 inline 都不可用：${failures.join("；")}`);
  }
  return { sandbox: inline, mode: "inline(回落)" };
}

/** 模型侧图片的最小边长；常见 provider 拒绝任一边 ≤ 10 的图片。 */
export const MIN_MODEL_IMAGE_SIDE = 11;

/** 从编码的 PNG/JPEG 读像素尺寸，不修改字节。SOS 后是熵编码数据，不扫描伪段头。 */
export function encodedImageDims(raw: Uint8Array, mimeType: string): { width: number; height: number } | undefined {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (mimeType === "image/png" && raw.length >= 24) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (mimeType === "image/jpeg" && raw.length >= 4) {
    let i = 2;
    while (i + 3 < raw.length) {
      if (raw[i] !== 0xff) { i += 1; continue; }
      const marker = raw[i + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (i + 9 >= raw.length) break;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        return { width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
      }
      const length = view.getUint16(i + 2);
      if (length < 2) break;
      i += 2 + length;
    }
  }
  return undefined;
}

/** 过小的图由调用方按预处理失败处理；不能悄悄送一个后续请求必然拒绝的附件。 */
export function dropTinyPrepared<T extends { data: string; mimeType: string }>(image: T | undefined): T | undefined {
  if (image === undefined) return image;
  const dims = encodedImageDims(Buffer.from(image.data, "base64"), image.mimeType);
  return dims !== undefined && (dims.width < MIN_MODEL_IMAGE_SIDE || dims.height < MIN_MODEL_IMAGE_SIDE) ? undefined : image;
}

/**
 * pi-images 图片处理器（coding-tools read 图片、fit-images、codemode 出图共用）。
 * 不走 pi-durable 的 installed 入口（createNodePiImages）：它用
 * createRequire(import.meta.url).resolve 找安装包里的 wasm，单文件编译产物里
 * 落到 $bunfs 虚拟路径解析不到（实跑：read 图片 / codemode 出图报
 * Cannot find module pi-images.wasm）。按 pi-durable 给单文件二进制的做法：
 * 自带 wasm 字节编译后交 createPiImages；字节来源走 locateWasm（嵌入 →
 * 开发树 → 旁件），与 quickjs 同一条路，开发直跑与编译产物一致。
 */
async function openPiImages(): Promise<ImageProcessor> {
  const located = await locateWasm("piImages");
  const bytes = await readFile(located.path);
  const base = createPiImages(compileImages(new Uint8Array(bytes)));
  return {
    async prepare(input, mimeType, limits) {
      return dropTinyPrepared(await base.prepare(input, mimeType, limits));
    },
  };
}

/**
 * 打开一套 Piano harness：存储 → 模型 → 图片处理器 → codemode 沙箱 →
 * registry → Harness.open → resume()。失败时已开成的资源就地收尾。
 */
export async function openPianoHarness(options: PianoHarnessOptions): Promise<PianoHarness> {
  const agentDir = options.agentDir ?? defaultAgentDir();
  const kind = options.storage ?? "sqlite";
  // 配置合并顺序：默认值 < <agentDir>/economizer.json < STEER_ECONOMIZER_* 环境变量 < 显式 options
  const fileConfig = await loadEconomizerConfigFile(agentDir);
  for (const warning of fileConfig.warnings) console.error(`[economizer] ${warning}`);
  const explicit = Object.fromEntries(
    Object.entries(options.economizer ?? {}).filter(([, value]) => value !== undefined),
  ) as EconomizerOptions;
  const mergedEconomizer = {
    ...fileConfig.options,
    ...economizerOptionsFromEnv(process.env),
    ...explicit,
  };
  const economizerConfig = resolveEconomizerOptions({
    ...mergedEconomizer,
    cacheRetention:
      mergedEconomizer.cacheRetention ??
      options.settings?.stream?.cacheRetention ??
      "short",
  });
  await mkdir(options.stateRoot, { recursive: true });

  // 原生能力库最早开始装载（冷 dlopen 1.6–1.9 s）：与存储打开、模型目录、图片
  // 处理器 wasm 编译、codemode 沙箱探针并行，到注册工具集时才等它。按需语法的下载
  // 目录放状态根（包内 natives/ 只读）
  configureNatives({ grammarDir: join(options.stateRoot, "natives", "grammars") });
  const nativesLoading = loadNatives();

  // 存储：sqlite 单文件 / jsonl 目录（调试旁路）
  const storagePath = kind === "sqlite" ? join(options.stateRoot, "sessions.sqlite") : options.stateRoot;
  const storage =
    kind === "sqlite" ? await openNodeSqliteStorage(storagePath) : await openNodeJsonlStorage(storagePath, BACKGROUND_CONTEXT);

  // 失败时已开成的资源就地收尾：Harness.open 自己失败时会关 storage（pi-durable
  // 语义）；之前的步骤失败时由 catch 关——沙箱只在这里关。嵌入/测试里反复 open
  // 失败不留 sqlite 句柄与 worker
  let sandbox: CodemodeSandboxBase | undefined;
  let mcpHandle: McpExtension | undefined;
  let toolState: PianoToolState | undefined;
  try {
    // 模型：注入优先，否则从 agentDir 构建（坏 models.json 报告不抛）
    const built =
      options.models !== undefined
        ? {
            models: options.models,
            credentials: options.credentials ?? new MemoryCredentialStore(),
            report: undefined as LoadedModelsConfig | undefined,
          }
        : await buildModelsFromAgentDir(agentDir, options.modelEnv);
    const { models, credentials, report: modelsReport } = built;

    // 用户默认（pi settings）与目录实况诊断：坏 settings.json 报告不抛；
    // 默认模型对照（可能注入的）模型目录解析，目录里没有则不留 model（报告说明）。
    const readSettings = await readPiSettings(agentDir);
    const { userDefaults, settings: settingsReport } = resolveUserDefaults(readSettings, models);
    const catalogReport = await buildCatalogReport({
      agentDir,
      ...(options.models !== undefined ? { injected: true } : {}),
      credentials,
      ...(modelsReport !== undefined ? { modelsJson: modelsReport } : {}),
      settings: settingsReport,
      models,
    });

    // 图片处理器（pi-images，非 worker 形态——单文件产物里最稳）
    const images = await openPiImages();

    // codemode 沙箱（quickjs 嵌入 wasm + worker entrypoint）
    const opened = await openCodemodeSandbox();
    sandbox = opened.sandbox;
    const codemode = opened.sandbox;  // const：返回对象与 close 闭包用，TS 收窄不丢
    const mode = opened.mode;

    const registry = createRegistry();
    // coding-tools：原生库可用 → Piano 工具集（替换 read/write/edit/bash + 新增
    // wait/grep/glob/ast_*）；不可用 → 回落 durable 自带（read/write/edit/bash；
    // powershell 仅 Windows 注册——durable 的 powershell 走 pwsh/Windows PowerShell，
    // 非 Windows 平台注册只是模型噪音）。两边扩展名与工具名一致，codemode/宿主零改动
    const natives = await nativesLoading;
    if (natives === undefined) {
      const fallback = [...(createCodingTools({ images }).tools ?? [])];
      if (process.platform === "win32") fallback.push(createPowerShellTool());
      registry.install(defineExtension({ name: "coding-tools", tools: fallback }));
    } else {
      const state = new PianoToolState(natives);
      toolState = state;
      registry.install(createPianoCodingTools({ toolState: state, images, natives }));
    }
    registry.install(createCodemodeExtension({ sandbox }));
    registry.install(createFitImagesExtension(images));
    registry.install(createPianoContextExtension());
    registry.install(
      createPianoSkillsExtension({
        ...(options.userSkillsDir !== undefined ? { userSkillsDir: options.userSkillsDir } : {}),
        // 项目级 skills 只在 trust.json 受信任时装载（与项目级 mcp.json 同一道门）
        agentDir,
      }),
    );
    // 二期扩展：todo、子代理、tool_search（MCP 工具按 durable 配方 deferred 发布，
    // 模型经 tool_search 按需加载）；MCP 按会话 cwd 惰性连接，close 收尾
    registry.install(createTodoExtension());
    registry.install(createAskExtension());
    registry.install(createSubagentsExtension());
    registry.install(createToolSearchExtension());
    // 前镜像回卷扩展（契约 §12）：write/edit/ast_edit 捕获 <stateRoot>/rewind/…，rewind 双 op 同根
    registry.install(createRewindExtension({ stateRoot: options.stateRoot }));
    mcpHandle = createMcpExtension({
      agentDir,
      registry,
      ...(options.mcp === false ? { disabled: true } : {}),
    });
    registry.install(mcpHandle.extension);
    if (economizerConfig.microskills !== "off" || economizerConfig.toolprune || economizerConfig.loopguard) {
      registry.install(createPianoEconomizerExtension(economizerConfig));
    }

    // 环境：plain NodeExecutionEnv；cwd 缺省回落 stateRoot（会话未显式给 cwd 时）
    const env =
      options.env ??
      ((target: EnvTarget) => new NodeExecutionEnv({ cwd: target.cwd ?? options.stateRoot }));

    // 进程默认边界放置模式：一次放置全部同类条目（契约 §9）；options.settings 可覆盖。
    const settings: HarnessSettings = {
      ...(options.settings !== undefined ? options.settings : {}),
      steeringMode: options.settings?.steeringMode ?? "all",
      followUpMode: options.settings?.followUpMode ?? "all",
    };

    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env,
        settings,
        // piano.meta 随每个新会话/分叉的创建提交落一份（契约 §7；fork:"initial"
        // 给分叉一份空白初值，fork 不继承标题）
        conversationCreated: async (tx, conversation) => {
          await tx.doc(PianoMetaDoc, conversation.id);
          await tx.doc(PianoAskDoc, conversation.id);
          const conv = await tx.doc(EconomizerConvDoc, conversation.id);
          const fresh = emptyConvState(options.now?.() ?? Date.now(), conversation.owner !== undefined);
          conv.createdAt = fresh.createdAt;
          conv.child = fresh.child;
          if (conv.loopguard === undefined) conv.loopguard = {};
        },
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.onReport !== undefined ? { onReport: options.onReport } : {}),
      },
      BACKGROUND_CONTEXT,
    );
    harness.resume();

    // 纯组合对象：durable Harness 原样内嵌，不修改/不伪装第三方实例
    return {
      harness,
      models,
      credentials,
      images,
      codemode,
      codemodeMode: mode,
      modelsReport,
      userDefaults,
      catalogReport,
      natives: nativesStatus(),
      toolState,
      economizer: {
        config: economizerConfig,
        status: async (cwd: string, context?: Context) => {
          const repoKey = repositoryTop(cwd);
          const snap = await harness.snapshot(EconomizerRepoDoc, repoKey, context ?? BACKGROUND_CONTEXT);
          return normalizeRepoState(snap, repoKey);
        },
        restoreTool: async (cwd: string, tool: string, context?: Context) => {
          const repoKey = repositoryTop(cwd);
          return await harness.commit(async (tx) => {
            const doc = await tx.doc(EconomizerRepoDoc, repoKey, { repo: repoKey });
            return restoreTool(doc, tool, options.now?.() ?? Date.now());
          }, context ?? BACKGROUND_CONTEXT);
        },
        forgetFact: async (cwd: string, factId: string, context?: Context) => {
          const repoKey = repositoryTop(cwd);
          return await harness.commit(async (tx) => {
            const doc = await tx.doc(EconomizerRepoDoc, repoKey, { repo: repoKey });
            return forgetFact(doc, factId);
          }, context ?? BACKGROUND_CONTEXT);
        },
      },
      storageKind: kind,
      storagePath,
      close: async (context: Context) => {
        await harness.close(context);
        await toolState?.close().catch(() => undefined);
        await codemode.close().catch(() => undefined);
        await mcpHandle?.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await toolState?.close().catch(() => undefined);
    await mcpHandle?.close().catch(() => undefined);
    await sandbox?.close().catch(() => undefined);
    await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
    throw error;
  }
}
