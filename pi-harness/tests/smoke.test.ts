/**
 * 真实 runtime 的冒烟测试：经子进程驱动入口（src/main.ts），隔离 HOME 与
 * agent 目录，不调任何模型。依次 hello、/host channel.open（临时 cwd）、
 * get_state、get_commands、get_entries、get_available_thinking_levels，然后
 * EOF，断言退出码 0 与各应答形状（线协议 v3：帧地址即频道地址，装载与活态经
 * /host channel.state 报告）。
 *
 * 入站是顺序处理的：open 的 attaching 期间到达的信纸在复用器里排队，
 * 附着完成后按序处理，所以出站顺序确定，可以一次性收集后断言。
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { HOST_ROUTE, PROCESS_ROUTE, parseFrame } from "@steer/pi-contracts";

const ENTRY = join(import.meta.dir, "..", "src", "main.ts");
const SESSION_ID = "smoke-session";

interface SmokeRun {
  exitCode: number | null;
  stdoutLines: string[];
  stderrText: string;
}

async function runSmoke(): Promise<SmokeRun> {
  const home = mkdtempSync(join(tmpdir(), "pi-harness-home-"));
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const cwd = mkdtempSync(join(tmpdir(), "pi-harness-cwd-"));
  const proc = Bun.spawn([process.execPath, ENTRY], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
      // 计时拉长，避免冒烟过程中休眠/退出计时干扰
      STEER_PI_IDLE_MS: "120000",
      STEER_PI_EXIT_MS: "120000",
    },
  });

  const stdoutTextPromise = new Response(proc.stdout).text();
  const send = (line: string): void => {
    proc.stdin.write(line + "\n");
  };
  const letter = (payload: unknown): string => JSON.stringify(payload);
  const route = SESSION_ID;

  send(`${PROCESS_ROUTE} ${letter({ op: "hello" })}`);
  send(`${HOST_ROUTE} ${letter({ op: "channel.open", address: SESSION_ID, params: { cwd } })}`);
  send(`${route} ${letter({ id: "1", type: "get_state" })}`);
  send(`${route} not-json-at-all`);
  send(`${route} ${letter({ id: "2", type: "get_commands" })}`);
  send(`${route} ${letter({ id: "3", type: "get_entries" })}`);
  send(`${route} ${letter({ id: "4", type: "get_available_thinking_levels" })}`);
  send(`${route} ${letter({ id: "5", type: "export_html" })}`);
  // EOF：子进程应释放会话、冲刷 stdout、以退出码 0 退出
  proc.stdin.end();

  const exitCode = await proc.exited;
  const stderrText = await new Response(proc.stderr).text();
  const stdoutLines = (await stdoutTextPromise)
    .split("\n")
    .filter((line) => line.length > 0);

  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  return { exitCode, stdoutLines, stderrText };
}

test("真实 runtime 冒烟：hello → channel.open → 状态/命令/条目/档位 → EOF 退出码 0", async () => {
  const run = await runSmoke();

  expect(run.exitCode).toBe(0);
  expect(run.stdoutLines.length).toBeGreaterThanOrEqual(7);

  // 控制面只有 hello（/process）；频道 op 的应答与状态报告在 /host；会话应答的帧地址就是频道地址
  const frames = run.stdoutLines.map((line) => parseFrame(line));
  const processFrames = frames.filter((frame) => frame.kind === "control");
  const hostNotices = frames
    .filter((frame) => frame.kind === "host")
    .map((frame) => JSON.parse(frame.payload) as Record<string, unknown>);
  const sessionFrames = frames.filter((frame) => frame.kind === "data" && frame.address === SESSION_ID);
  // channel.state 是 1s reconcile 的活态通知，出现位置随计时器/释放时机浮动：
  // 单独摘出来断言，/host 的 open 应答按固定位置检查
  const states = hostNotices.filter((msg) => msg.op === "channel.state");
  const hostReplies = hostNotices.filter((msg) => msg.op !== "channel.state");
  // hello → loading(models) → loading(resources) → open ok：装载进度先于 open 应答
  expect(processFrames).toHaveLength(1);
  expect(hostReplies).toEqual([{ op: "channel.open", address: SESSION_ID, ok: true }]);
  expect(sessionFrames).toHaveLength(6);
  expect(frames.every((frame) => frame.kind !== "data" || frame.address === SESSION_ID)).toBe(true);
  // 容器行活态：会话释放时至少一条收口快照（活动全灭）
  expect(states.length).toBeGreaterThanOrEqual(3);
  const lastState = states[states.length - 1]!;
  expect(lastState).toMatchObject({ op: "channel.state", address: SESSION_ID, state: "ready" });
  expect((lastState.data as { live: { running: boolean } }).live.running).toBe(false);

  // 1. hello：SDK 版本与协议版本
  const hello = JSON.parse(processFrames[0]!.payload) as Record<string, unknown>;
  expect(hello).toMatchObject({ op: "hello", ok: true, protocolVersion: 3 });
  expect(hello.piVersion).toBe(VERSION);

  // 2-3. 装载进度（channel.state loading，data.boot）：隔离 agent 目录没有凭据与
  // 外部资源，模型目录为空；resources 阶段已装载常开扩展族（提示节/artifacts
  // 守卫/派发/todos/ask 以 inline 工厂进清单）与随包技能 todos
  const loading = states.filter((msg) => msg.state === "loading");
  expect(loading).toHaveLength(2);
  const models = loading[0]!.data as { boot: Record<string, unknown> };
  expect(models.boot).toMatchObject({ phase: "models", providers: [], models: 0 });
  expect(typeof models.boot.elapsedMs).toBe("number");
  const resources = loading[1]!.data as { boot: Record<string, unknown> };
  expect(resources.boot).toMatchObject({
    phase: "resources",
    contextFiles: [],
    skills: ["todos"],
    skillWarnings: [],
    extensionErrors: [],
    trusted: true,
  });
  expect(Array.isArray(resources.boot.extensions)).toBe(true);
  expect((resources.boot.extensions as string[]).length).toBeGreaterThan(0);

  // 4. channel.open 的应答（sidecar-sdk 编排）
  expect(hostReplies[0]).toEqual({ op: "channel.open", address: SESSION_ID, ok: true });

  // 3-8. 会话应答按序（同一频道 FIFO）
  const responses = sessionFrames.map((frame) => JSON.parse(frame.payload) as Record<string, unknown>);

  // get_state
  const state = responses[0]!;
  expect(state).toMatchObject({ id: "1", type: "response", command: "get_state", success: true });
  const stateData = state.data as Record<string, unknown>;
  expect(stateData.sessionId).toBe(SESSION_ID);
  expect(stateData.isStreaming).toBe(false);
  expect(stateData.isCompacting).toBe(false);
  expect(typeof stateData.thinkingLevel).toBe("string");
  expect(stateData.messageCount).toBe(0);
  expect(stateData.pendingMessageCount).toBe(0);
  // sessionFile 是计划路径（get_state 里就有）；1.5.0 建会话时只建
  // sessions/<project> 目录，文件要等首条消息才落盘（见验收 A7 的实测）
  expect(typeof stateData.sessionFile === "string" || stateData.sessionFile === undefined).toBe(true);

  // 非法 JSON 行：command "parse"，无 id
  const parseFailure = responses[1]!;
  expect(parseFailure).toMatchObject({ type: "response", command: "parse", success: false });
  expect(typeof parseFailure.error).toBe("string");
  expect("id" in parseFailure).toBe(false);

  // get_commands
  const commands = responses[2]!;
  expect(commands).toMatchObject({ id: "2", type: "response", command: "get_commands", success: true });
  expect(Array.isArray((commands.data as { commands: unknown[] }).commands)).toBe(true);

  // get_entries
  const entries = responses[3]!;
  expect(entries).toMatchObject({ id: "3", type: "response", command: "get_entries", success: true });
  const entriesData = entries.data as { entries: unknown[]; leafId: unknown };
  expect(Array.isArray(entriesData.entries)).toBe(true);
  expect(entriesData.leafId === null || typeof entriesData.leafId === "string").toBe(true);

  // get_available_thinking_levels
  const levels = responses[4]!;
  expect(levels).toMatchObject({ id: "4", type: "response", command: "get_available_thinking_levels", success: true });
  const levelsData = levels.data as { levels: unknown[] };
  expect(Array.isArray(levelsData.levels)).toBe(true);
  expect(levelsData.levels.length).toBeGreaterThan(0);
  expect(levelsData.levels.every((level) => typeof level === "string")).toBe(true);

  // 未实现命令回失败应答
  const notImplemented = responses[5]!;
  expect(notImplemented).toMatchObject({ id: "5", type: "response", command: "export_html", success: false });

  // EOF 收尾打了日志（日志只在 stderr）
  expect(run.stderrText).toContain("stdin EOF");
}, 120_000);

/**
 * 每个会话独立装载（协议 §4.2，User 定案：用户视角无复用）：手植一份会话
 * 文件（首行 session 头 = 历史会话），重开同一 id 同样发 models + resources
 * 两阶段——新建与历史会话同一套装载呈现。
 */
test("历史会话重开同样发两阶段装载进度（每会话独立装载）", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-harness-home-"));
  const agentDir = join(home, ".pi", "agent");
  const sessionsDir = join(agentDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const cwd = mkdtempSync(join(tmpdir(), "pi-harness-cwd-"));
  const sessionId = "history-gate-session";
  // 手植会话文件：真实文件的首行 session 头（v3），findPiSessionFile 按
  // 后缀 `_<id>.jsonl` 找到它，SessionManager.open 附着空会话
  const timestamp = "2026-07-13T08-55-15-712Z";
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-07-13T08:55:15.714Z",
    cwd,
  });
  writeFileSync(join(sessionsDir, `${timestamp}_${sessionId}.jsonl`), header + "\n");

  const proc = Bun.spawn([process.execPath, ENTRY], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
      STEER_PI_IDLE_MS: "120000",
      STEER_PI_EXIT_MS: "120000",
    },
  });
  const stdoutTextPromise = new Response(proc.stdout).text();
  proc.stdin.write(`${PROCESS_ROUTE} ${JSON.stringify({ op: "hello" })}\n`);
  proc.stdin.write(`${HOST_ROUTE} ${JSON.stringify({ op: "channel.open", address: sessionId, params: { cwd } })}\n`);
  proc.stdin.write(`${sessionId} ${JSON.stringify({ id: "1", type: "get_state" })}\n`);
  proc.stdin.end();
  const exitCode = await proc.exited;
  const stdoutLines = (await stdoutTextPromise).split("\n").filter((line) => line.length > 0);
  const stderrText = await new Response(proc.stderr).text();
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });

  expect(exitCode).toBe(0);
  // hello 应答 + loading(models) + loading(resources) + open ok：历史会话重开与新建
  // 同一套。channel.state 的活态通知位置随计时器/释放时机浮动，只摘 loading 断言
  const frames = stdoutLines.map((line) => parseFrame(line));
  const processFrames = frames.filter((frame) => frame.kind === "control");
  const hostNotices = frames
    .filter((frame) => frame.kind === "host")
    .map((frame) => JSON.parse(frame.payload) as Record<string, unknown>);
  const loading = hostNotices.filter((msg) => msg.op === "channel.state" && msg.state === "loading");
  const replies = hostNotices.filter((msg) => msg.op !== "channel.state");
  expect(processFrames).toHaveLength(1);
  expect(loading).toHaveLength(2);
  const models = loading[0]!.data as { boot: Record<string, unknown> };
  expect(models.boot).toMatchObject({ phase: "models" });
  const resources = loading[1]!.data as { boot: Record<string, unknown> };
  expect(resources.boot).toMatchObject({ phase: "resources", trusted: true });
  expect(resources.boot.skills).toEqual(["todos"]);
  expect(replies).toEqual([{ op: "channel.open", address: sessionId, ok: true }]);
  expect(stdoutLines.every((line) => !line.includes('"kind"'))).toBe(true);
  expect(stderrText).toContain("stdin EOF");
}, 60_000);
