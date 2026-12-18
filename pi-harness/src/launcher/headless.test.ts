/**
 * `zu dispatch` 的 headless 单测。全部走依赖注入的假工厂/假会话——不真实调
 * 模型（定义解析与信任门用真文件与真 ProjectTrustStore，那是纯本地逻辑）。
 * 需要 API 凭据与真实模型面的端到端验收（--json 帧与 `pi --mode json` 的
 * 逐帧对照、真实落盘续聊）列为手动验收项，见 PR 描述。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore, SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionServices,
  CreateAgentSessionFromServicesOptions,
  CreateAgentSessionServicesOptions,
} from "@earendil-works/pi-coding-agent";
import { findPiSessionFile } from "../runtime";
import { WRAP_UP, type AgentDefinition } from "../subagents";
import {
  DispatchUsageError,
  exitCodeFor,
  parseDispatchArgv,
  runDispatch,
  zuJsonEvent,
} from "./headless";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** agent 定义文件：frontmatter + 正文（systemPrompt）。 */
function writeAgent(dir: string, file: string, frontmatter: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `---\n${frontmatter}---\n${body}\n`);
}

// ── 假会话：prompt 时回放预设事件，终态消息由测试预置 ───────────────

class FakeHeadlessSession {
  readonly sessionId: string;
  readonly messages: unknown[] = [];
  promptCalls: string[] = [];
  steers: string[] = [];
  aborts = 0;
  disposed = 0;
  private listener: ((event: unknown) => void) | null = null;

  constructor(
    private readonly options: {
      sessionId?: string;
      promptError?: Error;
      /** prompt() 受理后原样 emit 的事件（json 帧序列的来源）。 */
      events?: unknown[];
      /** 落进 messages 的最后一条 assistant 消息（finalOutput 的来源）。 */
      finalAssistant?: unknown;
      /** 先发这么多「还在调工具」的 turn_end（max_turns 节流的触发器）。 */
      continuingTurns?: number;
      header?: unknown;
      /** 会话载入的历史消息（--continue 场景：本轮判据必须越过它们）。 */
      history?: unknown[];
    } = {},
  ) {
    this.sessionId = options.sessionId ?? "sess-1";
    this.messages.push(...(options.history ?? []));
  }

  get sessionManager(): { getHeader(): unknown } {
    return { getHeader: () => this.options.header ?? null };
  }

  get state(): { messages: unknown[] } {
    return { messages: this.messages };
  }

  subscribe(listener: (event: unknown) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  async prompt(text: string): Promise<void> {
    this.promptCalls.push(text);
    if (this.options.promptError) throw this.options.promptError;
    for (let index = 0; index < (this.options.continuingTurns ?? 0); index++) {
      this.emit({
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "toolCall", id: `call-${index}` }] },
      });
      this.messages.push({ role: "assistant", content: [{ type: "toolCall", id: `call-${index}` }] });
    }
    for (const event of this.options.events ?? []) this.emit(event);
    if (this.options.finalAssistant !== undefined) this.messages.push(this.options.finalAssistant);
  }

  async sendUserMessage(text: string): Promise<void> {
    this.steers.push(text);
  }

  async abort(): Promise<void> {
    this.aborts += 1;
  }

  dispose(): void {
    this.disposed += 1;
  }
}

/** 假 services：只带 headless 用到的 modelRuntime 面。 */
const fakeModel = { provider: "fake", modelId: "fake-mini" } as unknown as NonNullable<
  CreateAgentSessionFromServicesOptions["model"]
>;
/**
 * 假 services：只带 headless 用到的 modelRuntime 面。
 */
interface FakeModelRuntime {
  getModel: (provider: string, id: string) => unknown;
  settleCredentialWrites?: () => Promise<void>;
}
function fakeModelRuntime(): FakeModelRuntime {
  return {
    getModel: (provider: string, id: string): unknown =>
      provider === "fake" && id === "fake-mini" ? fakeModel : undefined,
  };
}

interface Captured {
  services?: CreateAgentSessionServicesOptions;
  session?: CreateAgentSessionFromServicesOptions;
}

/** 组装一套 deps：捕获装配选项，会话换假货，输出收进数组。 */
function makeDeps(setup: {
  agentDir: string;
  session: FakeHeadlessSession;
  modelRuntime?: FakeModelRuntime;
}) {
  const captured: { services?: CreateAgentSessionServicesOptions; session?: CreateAgentSessionFromServicesOptions } =
    {};
  const out: string[] = [];
  const err: string[] = [];
  const logs: string[] = [];
  return {
    captured,
    out,
    err,
    logs,
    deps: {
      agentDir: setup.agentDir,
      createServices: async (options: CreateAgentSessionServicesOptions) => {
        captured.services = options;
        return {
          agentDir: options.agentDir,
          modelRuntime: setup.modelRuntime ?? fakeModelRuntime(),
        } as unknown as AgentSessionServices;
      },
      createSession: async (options: CreateAgentSessionFromServicesOptions) => {
        captured.session = options;
        return { session: setup.session as unknown as AgentSession };
      },
      readStdin: async () => "",
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      log: (line: string) => logs.push(line),
    },
  };
}

const parsed = (line: string): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>;

// ── 参数解析 ────────────────────────────────────────────────────────

describe("parseDispatchArgv", () => {
  test("契约 flag 全集：值 flag、布尔 flag、位置 prompt", () => {
    const args = parseDispatchArgv([
      "--cwd",
      "/tmp/proj",
      "--subagent",
      "scout",
      "--model=fake/fake-mini",
      "--max-turns",
      "3",
      "--json",
      "--continue",
      "abc",
      "say",
      "hi",
    ]);
    expect(args.cwd).toBe("/tmp/proj");
    expect(args.subagent).toBe("scout");
    expect(args.model).toBe("fake/fake-mini");
    expect(args.maxTurns).toBe(3);
    expect(args.json).toBe(true);
    expect(args.continueSessionId).toBe("abc");
    expect(args.prompt).toBe("say hi");
  });

  test("cwd 相对路径按调用进程目录解析；prompt 缺省无键", () => {
    const args = parseDispatchArgv(["--cwd", "rel"]);
    expect(args.cwd.endsWith("/rel")).toBe(true);
    expect(args.prompt).toBeUndefined();
    expect(args.json).toBe(false);
  });

  test("未知 flag / 缺值 / 非正整数 max-turns 都是用法错误", () => {
    expect(() => parseDispatchArgv(["--wat"])).toThrow(DispatchUsageError);
    expect(() => parseDispatchArgv(["--subagent"])).toThrow(DispatchUsageError);
    expect(() => parseDispatchArgv(["--max-turns", "0"])).toThrow(DispatchUsageError);
    expect(() => parseDispatchArgv(["--max-turns", "x"])).toThrow(DispatchUsageError);
  });

  test("-- 之后全是位置参数（prompt 以 - 开头也照收）", () => {
    const args = parseDispatchArgv(["--json", "--", "--not-a-flag"]);
    expect(args.prompt).toBe("--not-a-flag");
  });
});

// ── exit 映射表 ─────────────────────────────────────────────────────

describe("exitCodeFor", () => {
  test("完成 0 / 失败 1 / 顶 max_turns 3 / 用法错误 2", () => {
    expect(exitCodeFor("completed")).toBe(0);
    expect(exitCodeFor("error")).toBe(1);
    expect(exitCodeFor("aborted")).toBe(1);
    expect(exitCodeFor("max-turns")).toBe(3);
  });
});

// ── 定义解析复用面（--subagent） ────────────────────────────────────

describe("--subagent 定义发现与 override", () => {
  test("项目层受信定义命中：systemPrompt/tools/thinking 全部作为 override 传入装配", async () => {
    const root = tempDir("zu-headless-trusted-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeAgent(join(cwd, ".pi", "agents"), "recon.md", 'name: recon\ndescription: proj scout\n', "Project recon prompt.");
    // 项目层资源要过信任门：与 CLI 共享的信任库里先保存接受。
    new ProjectTrustStore(agentDir).set(cwd, true);

    const fake = new FakeHeadlessSession({
      finalAssistant: { role: "assistant", content: [{ type: "text", text: "ok" }] },
    });
    const { deps, captured, out, logs } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "--subagent", "recon", "--json", "scan it"], deps);

    expect(code).toBe(0);
    // 定义 body → services 装载的 appendSystemPrompt（subagents.ts 同一入口形状）。
    expect(captured.services?.resourceLoaderOptions?.appendSystemPrompt).toEqual(["Project recon prompt."]);
    // noExtensions：headless 不装任何扩展（_zu 面无页面可交互）。
    expect(captured.services?.resourceLoaderOptions?.noExtensions).toBe(true);
    // 包安装/刷新输出走 capture，避免污染 headless 的 stdout JSON 行协议。
    expect(captured.services?.resourceLoaderOptions?.packageCommandOutput).toBe("capture");
    expect(typeof captured.services?.resourceLoaderOptions?.onPackageProgress).toBe("function");
    captured.services?.resourceLoaderOptions?.onPackageProgress?.({
      type: "start",
      action: "install",
      source: "npm:pi-foo",
      message: "Installing npm:pi-foo...",
    });
    // 进度回日志（stderr）而不是 stdout。
    expect(logs).toContain("Installing npm:pi-foo...");
    // 纵深防御：两级规则兜底。
    expect(captured.session?.excludeTools).toEqual(["dispatch", "list_agents"]);
    expect(fake.promptCalls).toEqual(["scan it"]);
    expect(fake.disposed).toBe(1);
    expect(out.at(-1)).toBe(JSON.stringify({ type: "done", sessionId: "sess-1", exitReason: "completed" }));
  });

  test("定义 frontmatter 的 tools/model/thinking 进会话选项；--model 覆盖定义", async () => {
    const root = tempDir("zu-headless-override-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeAgent(
      join(agentDir, "agents"),
      "reader.md",
      "name: reader\nmodel: fake/fake-mini\nthinking: high\n",
      "Read things.",
    );

    const fake = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const { deps, captured } = makeDeps({ agentDir, session: fake });
    await runDispatch(["--cwd", cwd, "--subagent", "reader", "go"], deps);
    expect(captured.session?.model).toBe(fakeModel);
    expect(captured.session?.thinkingLevel).toBe("high");

    // CLI flag > frontmatter（与 loadout override > frontmatter 同序）。
    const fake2 = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const second = makeDeps({ agentDir, session: fake2 });
    await runDispatch(["--cwd", cwd, "--subagent", "reader", "--model", "fake/fake-mini", "go"], second.deps);
    expect(second.captured.session?.model).toBe(fakeModel);
  });

  test("tools 白名单原样传递（只读四件的 scout 同款）", async () => {
    const root = tempDir("zu-headless-tools-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeAgent(
      join(agentDir, "agents"),
      "eyes.md",
      "name: eyes\n",
      "Look.",
    );
    // tools 是数组 frontmatter：bun 的 frontmatter 解析吃 YAML。
    writeAgent(join(agentDir, "agents"), "eyes.md", "name: eyes\ntools:\n  - read\n  - grep\n", "Look.");

    const fake = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const { deps, captured } = makeDeps({ agentDir, session: fake });
    await runDispatch(["--cwd", cwd, "--subagent", "eyes", "look"], deps);
    expect(captured.session?.tools).toEqual(["read", "grep"]);
  });

  test("builtin 定义无文件也可命中（大小写不敏感、trim）", async () => {
    const root = tempDir("zu-headless-builtin-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const { deps, captured } = makeDeps({ agentDir, session: fake });
    const code = await runDispatch(["--cwd", cwd, "--subagent", "  SCOUT  ", "go"], deps);
    expect(code).toBe(0);
    expect((captured.services?.resourceLoaderOptions?.appendSystemPrompt as string[])[0]).toContain("scout subagent");
  });
});

// ── 结构化错误：未命中 / 未信任 ─────────────────────────────────────

describe("--subagent 结构化错误", () => {
  test("不存在的名字 → exit 2，stderr 一行结构化错误并给出可用名字", async () => {
    const root = tempDir("zu-headless-unknown-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession();
    const { deps, err, logs } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "--subagent", "nope", "--json", "go"], deps);

    expect(code).toBe(2);
    const frame = parsed(err[0]!);
    expect(frame.type).toBe("error");
    expect(frame.exit).toBe(2);
    expect(String(frame.message)).toContain("unknown agent: nope");
    expect(String(frame.message)).toContain("scout");
    // 用法错误也留了 stderr 日志行（默认实现带 [zu dispatch] 前缀）。
    expect(logs.length).toBeGreaterThan(0);
    // 协议未建立（会话没起）：stdout 无帧。
    expect(fake.promptCalls).toHaveLength(0);
  });

  test("项目未信任：项目层定义整个跳过 → 名字未命中同形；stderr 有告警", async () => {
    const root = tempDir("zu-headless-untrusted-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    // .pi/settings.json 是需要信任判定的项目资源（trust.ts 判定顺序 1）。
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
    writeAgent(join(cwd, ".pi", "agents"), "secret.md", "name: secret\n", "Hidden prompt.");

    const fake = new FakeHeadlessSession();
    const { deps, err, logs } = makeDeps({ agentDir, session: fake });
    const code = await runDispatch(["--cwd", cwd, "--subagent", "secret", "go"], deps);

    expect(code).toBe(2);
    expect(parsed(err[0]!).type).toBe("error");
    expect(String(parsed(err[0]!).message)).toContain("unknown agent: secret");
    // 未信任 → 跳过项目层并告警（契约要求 stderr 有这一句）。
    expect(logs.join("\n")).toContain("not trusted");
    // builtin 不受影响：同会话里 scout 仍可用。
    const fake2 = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const second = makeDeps({ agentDir, session: fake2 });
    expect(await runDispatch(["--cwd", cwd, "--subagent", "scout", "go"], second.deps)).toBe(0);
  });

  test("prompt 省略且 stdin 为空 → exit 2；stdin 有内容则作为 prompt", async () => {
    const root = tempDir("zu-headless-stdin-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const { deps, err } = makeDeps({ agentDir, session: fake });

    expect(await runDispatch(["--cwd", cwd], { ...deps, readStdin: async () => "   " })).toBe(2);
    expect(parsed(err.at(-1)!).exit).toBe(2);

    expect(await runDispatch(["--cwd", cwd], { ...deps, readStdin: async () => "piped task\n" })).toBe(0);
    expect(fake.promptCalls.at(-1)).toBe("piped task\n");
  });
});

// ── 输出帧形状 ──────────────────────────────────────────────────────

describe("输出帧", () => {
  const assistantFinal = {
    role: "assistant",
    content: [{ type: "text", text: "final words" }],
    stopReason: "stop",
  };
  const events = [
    { type: "message_start", message: { role: "assistant", content: [] } },
    {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "he" }] },
      assistantMessageEvent: { type: "text_delta", delta: "he", partial: { content: [] } },
    },
    {
      type: "message_update",
      message: { role: "assistant", content: [] },
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 1,
        partial: { content: [{ type: "text" }, { type: "toolCall", id: "call-9", name: "read" }] },
      },
    },
    { type: "message_end", message: assistantFinal },
  ];

  test("--json：header 首帧 + 事件词汇一帧一行（partial 剥净、toolcall 补 id/name）+ done 末帧", async () => {
    const root = tempDir("zu-headless-frames-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession({
      events,
      finalAssistant: assistantFinal,
      header: { id: "sess-1", cwd },
    });
    const { deps, out } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "--json", "go"], deps);

    expect(code).toBe(0);
    expect(out).toHaveLength(6);
    expect(parsed(out[0]!)).toEqual({ id: "sess-1", cwd });
    expect(parsed(out[1]!)).toEqual(events[0]); // 非 message_update 原样
    const delta = parsed(out[2]!) as { assistantMessageEvent: Record<string, unknown>; usage: unknown };
    expect(delta.assistantMessageEvent.partial).toBeUndefined();
    expect(delta.usage).toBeDefined();
    const toolcall = parsed(out[3]!) as { assistantMessageEvent: Record<string, unknown> };
    expect(toolcall.assistantMessageEvent.id).toBe("call-9");
    expect(toolcall.assistantMessageEvent.toolName).toBe("read");
    expect(toolcall.assistantMessageEvent.partial).toBeUndefined();
    expect(parsed(out[4]!)).toEqual(events[3]); // message_end 原样
    // done 末帧：sessionId 是 GUI 续聊钩子，必带。
    expect(parsed(out[5]!)).toEqual({ type: "done", sessionId: "sess-1", exitReason: "completed" });
  });

  test("无 --json：stdout 只有最终 assistant 文本一行", async () => {
    const root = tempDir("zu-headless-text-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession({ events, finalAssistant: assistantFinal });
    const { deps, out, err } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "go"], deps);

    expect(code).toBe(0);
    expect(out).toEqual(["final words"]);
    expect(err).toHaveLength(0);
  });

  test("--max-turns 到顶：先 steer 收尾、仍不收就 abort，exit 3，done 帧标 max-turns", async () => {
    const root = tempDir("zu-headless-maxturns-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeAgent(join(agentDir, "agents"), "looper.md", "name: looper\nmax_turns: 1\n", "Loop.");
    const fake = new FakeHeadlessSession({
      continuingTurns: 2,
      finalAssistant: {
        role: "assistant",
        content: [{ type: "text", text: "still working" }],
        stopReason: "aborted",
      },
    });
    const { deps, out } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "--subagent", "looper", "--json", "go"], deps);

    expect(code).toBe(3);
    // 第 1 轮到顶且还在调工具 → 唯一一次 wrap-up steer；第 2 轮仍不收 → abort。
    expect(fake.steers).toEqual([WRAP_UP]);
    expect(fake.aborts).toBe(1);
    expect(parsed(out.at(-1)!)).toEqual({ type: "done", sessionId: "sess-1", exitReason: "max-turns" });
    // CLI flag 覆盖定义：--max-turns 1 与定义 max_turns: 5 同效（cap 取 flag）。
    const fake2 = new FakeHeadlessSession({ continuingTurns: 2, finalAssistant: { role: "assistant", content: [] } });
    const second = makeDeps({ agentDir, session: fake2 });
    expect(
      await runDispatch(["--cwd", cwd, "--subagent", "looper", "--max-turns", "1", "--json", "go"], second.deps),
    ).toBe(3);
  });

  test("prompt 抛错：exit 1，json 出 error 帧（带 sessionId），text 出结构化 stderr 行", async () => {
    const root = tempDir("zu-headless-failure-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession({ promptError: new Error("provider 500") });
    const { deps, out, err } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "--json", "go"], deps);
    expect(code).toBe(1);
    const frame = parsed(out.at(-1)!);
    expect(frame.type).toBe("error");
    expect(frame.sessionId).toBe("sess-1");
    expect(String(frame.message)).toContain("provider 500");
    expect(out.some((line) => line.includes('"type":"done"'))).toBe(false);

    const textRun = makeDeps({ agentDir, session: new FakeHeadlessSession({ promptError: new Error("boom") }) });
    expect(await runDispatch(["--cwd", cwd, "go"], textRun.deps)).toBe(1);
    expect(parsed(textRun.err.at(-1)!)).toEqual({ type: "error", message: "boom", exit: 1 });
    expect(textRun.out).toHaveLength(0);
  });

  test("模型请求落定为 error 停因（不抛）→ exit 1", async () => {
    const root = tempDir("zu-headless-stop-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession({
      finalAssistant: { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limited" },
    });
    const { deps, out } = makeDeps({ agentDir, session: fake });
    const code = await runDispatch(["--cwd", cwd, "--json", "go"], deps);
    expect(code).toBe(1);
    expect(parsed(out.at(-1)!).type).toBe("error");
    expect(String(parsed(out.at(-1)!).message)).toContain("rate limited");
  });
});

// ── --continue ──────────────────────────────────────────────────────

describe("--continue", () => {
  function seedSession(agentDir: string, cwd: string, id: string): string {
    const manager = SessionManager.create(cwd, join(agentDir, "sessions"), { id });
    manager.appendMessage({ role: "user", content: "seed turn", timestamp: Date.now() } as never);
    const file = findPiSessionFile(id, agentDir);
    if (!file) throw new Error("seed session file was not written");
    return file;
  }

  test("重开既有会话：sessionManager 是 open 出来的那一条，prompt 是新一轮", async () => {
    const root = tempDir("zu-headless-continue-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    seedSession(agentDir, cwd, "cont-1");

    const fake = new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [] } });
    const { deps, captured } = makeDeps({ agentDir, session: fake });
    const code = await runDispatch(["--cwd", cwd, "--continue", "cont-1", "follow up"], deps);

    expect(code).toBe(0);
    const manager = captured.session?.sessionManager;
    expect(manager?.getSessionId()).toBe("cont-1");
    expect(manager?.getSessionFile()).toBe(findPiSessionFile("cont-1", agentDir));
    expect(fake.promptCalls).toEqual(["follow up"]);
  });

  test("sessionId 解析不出会话 → exit 2", async () => {
    const root = tempDir("zu-headless-contmiss-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeHeadlessSession();
    const { deps, err } = makeDeps({ agentDir, session: fake });

    const code = await runDispatch(["--cwd", cwd, "--continue", "missing", "go"], deps);

    expect(code).toBe(2);
    expect(String(parsed(err[0]!).message)).toContain("session not found: missing");
  });

  test("services 建出后的用法错误与正常完成都等凭据写入收尾", async () => {
    const root = tempDir("zu-headless-settle-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });

    let settleCalls = 0;
    const modelRuntime: FakeModelRuntime = {
      ...fakeModelRuntime(),
      settleCredentialWrites: async () => {
        settleCalls += 1;
      },
    };
    const missingModel = makeDeps({ agentDir, session: new FakeHeadlessSession(), modelRuntime });
    expect(await runDispatch(["--cwd", cwd, "--model", "missing/nope", "go"], missingModel.deps)).toBe(2);
    expect(settleCalls).toBe(1);

    const completed = makeDeps({
      agentDir,
      session: new FakeHeadlessSession({ finalAssistant: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      modelRuntime,
    });
    expect(await runDispatch(["--cwd", cwd, "go"], completed.deps)).toBe(0);
    expect(settleCalls).toBe(2);
  });

  test("历史轮里的 aborted 停因不污染本次判据：本轮正常完成 exit 0", async () => {
    const root = tempDir("zu-headless-abort-history-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const manager = SessionManager.create(cwd, join(agentDir, "sessions"), { id: "cont-abort" });
    manager.appendMessage({ role: "user", content: "seed turn", timestamp: Date.now() } as never);
    manager.appendMessage({
      role: "assistant",
      content: [],
      stopReason: "aborted",
      timestamp: Date.now(),
    } as never);

    const fake = new FakeHeadlessSession({
      // 生产里 SessionManager.open 会把历史轮装进 state.messages——假件同构
      // 预载，历史里的 aborted 停因才有机会污染本轮判据（本测试的存在理由）。
      history: [{ role: "assistant", content: [], stopReason: "aborted" }],
      finalAssistant: { role: "assistant", content: [] },
    });
    const { deps } = makeDeps({ agentDir, session: fake });
    const code = await runDispatch(["--cwd", cwd, "--continue", "cont-abort", "try again"], deps);

    expect(code).toBe(0);
  });
});

// ── --json 事件词汇的本地转换 ────────────────────────────────────────

describe("zuJsonEvent", () => {
  test("非 message_update 原样；message_update 剥 partial、toolcall_start 补 id/toolName", () => {
    const plain = { type: "message_end", message: { role: "assistant", content: [] } };
    expect(zuJsonEvent(plain as never)).toBe(plain);

    const delta = zuJsonEvent({
      type: "message_update",
      message: { role: "assistant", content: [], usage: { input: 3 } },
      assistantMessageEvent: { type: "text_delta", delta: "x", partial: { content: [] } },
    } as never) as { type: string; usage: unknown; assistantMessageEvent: Record<string, unknown> };
    expect(delta.type).toBe("message_update");
    expect(delta.usage).toEqual({ input: 3 });
    expect(delta.assistantMessageEvent.partial).toBeUndefined();

    const tool = zuJsonEvent({
      type: "message_update",
      message: { role: "assistant", content: [], usage: {} },
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        partial: { content: [{ type: "toolCall", id: "c1", name: "bash" }] },
      },
    } as never) as { assistantMessageEvent: Record<string, unknown> };
    expect(tool.assistantMessageEvent.id).toBe("c1");
    expect(tool.assistantMessageEvent.toolName).toBe("bash");
    expect(tool.assistantMessageEvent.partial).toBeUndefined();
  });
});
