/**
 * MCP 端到端测试（二期 #1，pi-mcp 客户端）：
 *   - stdio：进程内自 spawn 测试服务器（bun 拉起 test-server.ts --serve-child），
 *     manager ensure → registry 发布 deferred 工具（mcp__test__*）→ 直接 execute
 *     得文本 → env 合并（配置条目 env + 进程环境）→ 视图状态 → close 清空。
 *   - exposure 映射：direct 工具不标 deferred（像内置工具）、codemode/deferred
 *     标 deferred、hidden 不发布。
 *   - 输出限幅：超 20 KiB 的文本首尾保留、全文落 tmpdir/steer-mcp/；
 *     isError 透传（无文本补错误句）；structuredOutput = 去掉 _meta 的完整结果。
 *   - http：进程内 Bun.serve 上挂 Streamable HTTP（stateless）并校验自定义
 *     headers（不符 401）；带头的连接成功、无头的 401 → OAuth 未支持的失败。
 *   - 失败服务器：不存在的 command 不抛、状态失败、report 被调用、命名空间
 *     pending；冷却后重连一次。
 *   - close 竞态：close 落在 listTools 在途期间，在途 client 自行关闭（测试服务器
 *     扣住 tools/list 应答 + pid 文件观测子进程退出）。
 *   - 配置诊断只在首次装载 report 一次（重复 ensure 不刷屏）。
 *   - 跨 cwd 同名不同配置：复用首个配置并 report 点名两个 cwd。
 *   - 经 openPianoHarness 的集成：临时 agentDir（trust.json 授信项目）+ faux
 *     模型跑一轮，断言子工具出现在 agent.deferred / callable。
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, type ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "bun:test";
import { createMcpExtension } from "../extensions/mcp";
import { openPianoHarness } from "../harness";
import { projectMcpConfigPath, userMcpConfigPath } from "./config";
import { McpManager } from "./manager";
import { SERVE_CHILD_FLAG, startHttpMcpServer } from "./test-server";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
/** 自 spawn 测试服务器的绝对路径（bun test 下 process.argv[1] 不可靠，显式给）。 */
const TEST_SERVER_PATH = join(import.meta.dir, "test-server.ts");

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2), "utf8");
}

/** 测试服务器（stdio 形态）的条目配置。 */
function stdioTestServer(extra?: Record<string, string>): Record<string, unknown> {
  return {
    command: process.execPath,
    args: [TEST_SERVER_PATH, SERVE_CHILD_FLAG],
    ...(extra !== undefined ? { env: extra } : {}),
  };
}

/** 把项目路径写进 <agentDir>/trust.json 设为受信任（pi 约定；键是 realpath）。 */
async function trustProject(agentDir: string, projectDir: string): Promise<void> {
  await writeJson(join(agentDir, "trust.json"), { [realpathSync.native(projectDir)]: true });
}

/** 轮询直到文件出现（测试服务器的 touch 钩子 = 确定性同步点）。 */
async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await stat(path).then(() => true, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
}

/** 轮询直到进程退出（kill(pid, 0) 抛 ESRCH）；超时回 false。 */
async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** execute 的最小 api 桩：callId（cancel 索引）+ details（onProgress 用）。 */
function stubApi(callId: string): Parameters<ToolRegistration["execute"]>[1] {
  return { callId, details: async () => undefined } as unknown as Parameters<ToolRegistration["execute"]>[1];
}

/** 从注册表取当前 mcp 扩展。 */
function installedExtension(registry: ReturnType<typeof createRegistry>) {
  const extension = registry.snapshot().extension("mcp");
  expect(extension).toBeDefined();
  return extension!;
}

/** execute 结果收窄成可断言形状（output 文本项拼接 + structuredOutput/details）。 */
async function callTool(
  tool: ToolRegistration,
  args: unknown,
  callId: string,
): Promise<{
  text: string;
  isError: boolean;
  structuredOutput: unknown;
  details: { server?: string; tool?: string; fullOutputPath?: string } | undefined;
}> {
  const result = (await tool.execute(args, stubApi(callId), context)) as {
    readonly output?: readonly { readonly type: string; readonly text?: string }[];
    readonly isError?: boolean;
    readonly structuredOutput?: unknown;
    readonly details?: { server?: string; tool?: string; fullOutputPath?: string };
  };
  const text = (result.output ?? [])
    .map((item) => (item.type === "text" ? item.text ?? "" : JSON.stringify(item)))
    .join("\n");
  return {
    text,
    isError: result.isError === true,
    structuredOutput: result.structuredOutput,
    details: result.details,
  };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("McpManager", () => {
  test("stdio 端到端：ensure → 发布 deferred 工具 → execute 文本 → env 合并 → 视图", async () => {
    const agentDir = await tempDir("mcp-e2e-agent-");
    const cwd = await tempDir("mcp-e2e-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { test: stdioTestServer({ MCP_TEST_EXTRA: "cfg-value" }) },
    });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({ agentDir, registry, report: (message) => reports.push(message) });
    registry.install(manager.currentExtension());
    process.env.MCP_TEST_INHERIT = "inherited-value";
    try {
      await manager.ensure(cwd);
      const extension = installedExtension(registry);
      // 命名空间：mcp__test（mcpNamespace）；已连接不 pending
      expect(extension.namespaces?.map((namespace) => namespace.name)).toEqual(["mcp__test"]);
      expect(extension.namespaces?.[0]?.pending).toBeUndefined();
      // 工具：mcp__test__<tool>、deferred（缺省 codemode exposure）、命名空间、结果 schema
      const tools = extension.tools ?? [];
      expect(tools.map((tool) => tool.name)).toEqual([
        "mcp__test__echo",
        "mcp__test__env_probe",
        "mcp__test__big",
        "mcp__test__boom",
      ]);
      const echo = tools.find((tool) => tool.name === "mcp__test__echo")!;
      expect(echo.deferred).toBe(true);
      expect(echo.namespace?.name).toBe("mcp__test");
      expect(echo.description).toBe("echo back the uppercased input"); // 服务器给的 description 原样
      expect(echo.structuredOutputSchema).toBeTypeOf("object");
      expect(echo.parameters).toBeTypeOf("object");
      // 直接 execute 得到文本
      const echoed = await callTool(echo, { text: "hello mcp" }, "probe-echo");
      expect(echoed.isError).toBe(false);
      expect(echoed.text).toBe("ECHO:HELLO MCP");
      // structuredOutput = 去掉 _meta 的整个 CallToolResult；details 点名 server/tool
      expect(echoed.structuredOutput).toEqual({
        content: [{ type: "text", text: "ECHO:HELLO MCP" }],
      });
      expect(echoed.details).toEqual({ server: "test", tool: "echo" });
      // env 合并：配置条目 env 与进程环境都到达子进程
      const probe = tools.find((tool) => tool.name === "mcp__test__env_probe")!;
      const probed = await callTool(probe, {}, "probe-env");
      expect(probed.text).toBe("EXTRA=cfg-value INHERIT=inherited-value");
      // 视图：连接中的服务器给渲染状态（4 个工具）
      expect(manager.viewFor(cwd)).toEqual([{
        name: "test",
        description: undefined,
        state: "connected",
        toolCount: 4,
        reason: undefined,
      }]);
      // 无关 cwd 未 ensure 过：视图为空
      expect(manager.viewFor(join(cwd, "elsewhere"))).toEqual([]);
      // 同一 cwd 重复 ensure：去重且不重连（仍可用）
      await manager.ensure(cwd);
      expect((await callTool(echo, { text: "again" }, "probe-echo-2")).text).toBe("ECHO:AGAIN");
      expect(reports).toEqual([]);
    } finally {
      delete process.env.MCP_TEST_INHERIT;
      await manager.close();
    }
  }, 60_000);

  test("exposure 映射：direct 不 deferred、codemode/deferred 标 deferred、hidden 不发布", async () => {
    const agentDir = await tempDir("mcp-exp-agent-");
    const cwd = await tempDir("mcp-exp-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        test: {
          ...stdioTestServer(),
          exposure: "codemode",
          toolExposure: { echo: "direct", env_probe: "hidden", big: "deferred" },
        },
      },
    });
    const registry = createRegistry();
    const manager = new McpManager({ agentDir, registry, report: () => undefined });
    try {
      await manager.ensure(cwd);
      const tools = installedExtension(registry).tools ?? [];
      expect(tools.map((tool) => tool.name)).toEqual(["mcp__test__echo", "mcp__test__big", "mcp__test__boom"]);
      expect(tools.find((tool) => tool.name === "mcp__test__echo")?.deferred).toBeUndefined(); // direct：像内置工具
      expect(tools.find((tool) => tool.name === "mcp__test__big")?.deferred).toBe(true); // deferred exposure
      expect(tools.find((tool) => tool.name === "mcp__test__boom")?.deferred).toBe(true); // 服务器缺省 codemode
      // direct 工具照常可调
      const echo = tools.find((tool) => tool.name === "mcp__test__echo")!;
      expect((await callTool(echo, { text: "direct" }, "probe-direct")).text).toBe("ECHO:DIRECT");
    } finally {
      await manager.close();
    }
  }, 60_000);

  test("输出限幅：超限文本首尾保留、全文落 steer-mcp 临时文件、details 带 fullOutputPath", async () => {
    const agentDir = await tempDir("mcp-big-agent-");
    const cwd = await tempDir("mcp-big-cwd-");
    await writeJson(userMcpConfigPath(agentDir), { mcpServers: { test: stdioTestServer() } });
    const registry = createRegistry();
    const manager = new McpManager({ agentDir, registry, report: () => undefined });
    try {
      await manager.ensure(cwd);
      const big = (installedExtension(registry).tools ?? []).find((tool) => tool.name === "mcp__test__big")!;
      const result = await callTool(big, {}, "probe-big");
      // 全文落盘，路径在 details 里
      const path = result.details?.fullOutputPath ?? "";
      expect(path).toContain(join(tmpdir(), "steer-mcp"));
      // 首尾保留、中间截断（Codex 格式警告头 + 截断标记 + 全文路径后缀）
      expect(result.text).toContain("Warning: truncated output");
      expect(result.text).toContain("chars truncated");
      expect(result.text).toContain("HEAD:"); // 首部保留
      expect(result.text).toContain(`:TAIL\n\n[Full output: ${path}`); // 尾部保留并指向全文
      expect(result.text.length).toBeLessThan("HEAD:".length + 30 * 1024 + ":TAIL".length);
      expect((await stat(path)).size).toBe("HEAD:".length + 30 * 1024 + ":TAIL".length);
      expect(await readFile(path, "utf8")).toBe(`HEAD:${"x".repeat(30 * 1024)}:TAIL`);
      await rm(path, { force: true });
    } finally {
      await manager.close();
    }
  }, 60_000);

  test("isError 透传：无文本补错误句；structuredOutput 保留完整 MCP 结果", async () => {
    const agentDir = await tempDir("mcp-err-agent-");
    const cwd = await tempDir("mcp-err-cwd-");
    await writeJson(userMcpConfigPath(agentDir), { mcpServers: { test: stdioTestServer() } });
    const registry = createRegistry();
    const manager = new McpManager({ agentDir, registry, report: () => undefined });
    try {
      await manager.ensure(cwd);
      const boom = (installedExtension(registry).tools ?? []).find((tool) => tool.name === "mcp__test__boom")!;
      const result = await callTool(boom, {}, "probe-boom");
      expect(result.isError).toBe(true);
      expect(result.text).toBe("MCP tool test/boom returned an error"); // 无文本补一句
      expect(result.structuredOutput).toEqual({ content: [], isError: true }); // 脚本仍拿完整结果
    } finally {
      await manager.close();
    }
  }, 60_000);

  test("Streamable HTTP：自定义 headers 随请求到达服务器；无头 401 → OAuth 未支持失败", async () => {
    const http = await startHttpMcpServer({ "x-steer-test": "secret-header" });
    const agentDir = await tempDir("mcp-http-agent-");
    const cwd = await tempDir("mcp-http-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        httpon: { url: http.url, headers: { "x-steer-test": "secret-header" } },
        httpoff: { url: http.url }, // 没带期望头：服务器 401（无 Authorization 头 → pi 会走 OAuth 的场景）
      },
    });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({ agentDir, registry, report: (message) => reports.push(message) });
    try {
      await manager.ensure(cwd);
      expect(http.lastHeaders()["x-steer-test"]).toBe("secret-header"); // 头真实到达
      const extension = installedExtension(registry);
      expect(extension.namespaces?.map((namespace) => namespace.name)).toEqual(["mcp__httpon", "mcp__httpoff"]);
      const statuses = new Map(manager.viewFor(cwd).map((view) => [view.name, view]));
      expect(statuses.get("httpon")?.state).toBe("connected");
      expect(statuses.get("httpon")?.toolCount).toBe(4);
      expect(statuses.get("httpoff")?.state).toBe("failed");
      expect(statuses.get("httpoff")?.reason ?? "").toContain("OAuth");
      expect(reports.join("\n")).toContain("httpoff");
      expect(reports.join("\n")).toContain("OAuth");
      expect(reports.join("\n")).not.toContain("httpon"); // 连接成功的不产 report
      // HTTP 全链路调用
      const echo = (extension.tools ?? []).find((tool) => tool.name === "mcp__httpon__echo")!;
      expect((await callTool(echo, { text: "over http" }, "probe-http")).text).toBe("ECHO:OVER HTTP");
      // 失败服务器的命名空间 pending
      const failed = extension.namespaces?.find((namespace) => namespace.name === "mcp__httpoff");
      expect(failed?.pending).toBe(true);
    } finally {
      await manager.close();
      await http.close();
    }
  }, 60_000);

  test("失败的服务器（不存在的 command）：不抛、状态失败、report、命名空间 pending", async () => {
    const agentDir = await tempDir("mcp-fail-agent-");
    const cwd = await tempDir("mcp-fail-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { broken: { command: "steer-mcp-missing-binary-xyz" } },
    });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({ agentDir, registry, report: (message) => reports.push(message) });
    try {
      await manager.ensure(cwd); // 不抛
      const extension = installedExtension(registry);
      const view = manager.viewFor(cwd)[0]!;
      expect(view.name).toBe("broken");
      expect(view.state).toBe("failed");
      expect((view.reason ?? "").length).toBeGreaterThan(0);
      expect(extension.tools ?? []).toEqual([]);
      expect(extension.namespaces?.[0]?.name).toBe("mcp__broken");
      expect(extension.namespaces?.[0]?.pending).toBe(true);
      expect(reports.length).toBe(1);
      expect(reports[0]).toContain("broken");
    } finally {
      await manager.close();
    }
  }, 30_000);

  test("冷却重连：冷却期内不重试，冷却过后 ensure 重连一次（仍失败再计时）", async () => {
    const agentDir = await tempDir("mcp-cool-agent-");
    const cwd = await tempDir("mcp-cool-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { broken: { command: "steer-mcp-missing-binary-xyz" } },
    });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({
      agentDir,
      registry,
      report: (message) => reports.push(message),
      retryCooldownMs: 300, // 测试注入小冷却
    });
    try {
      await manager.ensure(cwd);
      expect(reports.length).toBe(1); // 首次失败
      await manager.ensure(cwd); // 冷却期内：不重试
      expect(reports.length).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 500)); // 过冷却
      await manager.ensure(cwd); // 重连一次
      expect(reports.length).toBe(2);
      expect(manager.viewFor(cwd)[0]!.state).toBe("failed"); // 仍失败，重新计时
      await manager.ensure(cwd);
      expect(reports.length).toBe(2); // 新冷却期内不再试
    } finally {
      await manager.close();
    }
  }, 30_000);

  test("跨 cwd 同名不同配置：复用首个配置并 report 点名两个 cwd", async () => {
    const agentDir = await tempDir("mcp-xcwd-agent-");
    const cwdA = await tempDir("mcp-xcwd-a-");
    const cwdB = await tempDir("mcp-xcwd-b-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { test: { ...stdioTestServer(), description: "first wins" } },
    });
    // cwdB 的项目级同名条目换成不同配置（不同 env）
    await trustProject(agentDir, cwdB);
    await writeJson(projectMcpConfigPath(cwdB), {
      mcpServers: { test: { ...stdioTestServer({ MCP_TEST_EXTRA: "other" }), description: "second ignored" } },
    });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({ agentDir, registry, report: (message) => reports.push(message) });
    try {
      await manager.ensure(cwdA); // 首个配置连接
      await manager.ensure(cwdB); // 撞名且配置不同：复用首个并 report
      expect(reports.join("\n")).toContain("复用首个配置");
      expect(reports.join("\n")).toContain(cwdA);
      expect(reports.join("\n")).toContain(cwdB);
      // 连接是首个配置的（服务器 description 来自首个条目，进命名空间描述）
      const extension = installedExtension(registry);
      expect(extension.namespaces?.[0]?.description).toBe("first wins");
      expect(manager.viewFor(cwdA)[0]!.state).toBe("connected");
      expect(manager.viewFor(cwdB)[0]!.state).toBe("connected"); // 同一连接
      // 同一服务器只报一次（重复 ensure 不再 report）
      await manager.ensure(cwdB);
      expect(reports.filter((message) => message.includes("复用首个配置")).length).toBe(1);
    } finally {
      await manager.close();
    }
  }, 60_000);

  test("disabled 条目：保留命名空间（不 pending）、不连接、视图标 disabled", async () => {
    const agentDir = await tempDir("mcp-dis-agent-");
    const cwd = await tempDir("mcp-dis-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: { off: { command: "steer-mcp-missing-binary-xyz", enabled: false } },
    });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({ agentDir, registry, report: (message) => reports.push(message) });
    try {
      await manager.ensure(cwd);
      expect(manager.viewFor(cwd)).toEqual([{
        name: "off",
        description: undefined,
        state: "disabled",
        toolCount: undefined,
        reason: undefined,
      }]);
      const extension = installedExtension(registry);
      expect(extension.namespaces?.[0]?.name).toBe("mcp__off");
      expect(extension.namespaces?.[0]?.pending).toBeUndefined(); // disabled 不 park
      expect(extension.tools ?? []).toEqual([]);
      expect(reports).toEqual([]); // enabled: false 不算错误
    } finally {
      await manager.close();
    }
  }, 30_000);

  test("close：连接全部关闭、状态清空、幂等", async () => {
    const agentDir = await tempDir("mcp-close-agent-");
    const cwd = await tempDir("mcp-close-cwd-");
    await writeJson(userMcpConfigPath(agentDir), { mcpServers: { test: stdioTestServer() } });
    const registry = createRegistry();
    const manager = new McpManager({ agentDir, registry, report: () => undefined });
    await manager.ensure(cwd);
    expect(manager.viewFor(cwd).length).toBe(1);
    // close 后在途工具不可再调用（客户端已关）
    const extension = installedExtension(registry);
    const echo = (extension.tools ?? []).find((tool) => tool.name === "mcp__test__echo")!;
    await manager.close();
    expect(manager.viewFor(cwd)).toEqual([]);
    const after = await callTool(echo, { text: "x" }, "probe-after-close");
    expect(after.isError).toBe(true);
    await manager.close(); // 幂等
  }, 60_000);

  test("close 竞态：close 落在 listTools 在途期间 → 在途 client 自行关闭（子进程退出）", async () => {
    const agentDir = await tempDir("mcp-race-agent-");
    const cwd = await tempDir("mcp-race-cwd-");
    const touched = join(cwd, "tools-list-received");
    const pidFile = join(cwd, "server.pid");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        test: stdioTestServer({
          MCP_TEST_LIST_DELAY_MS: "1500",
          MCP_TEST_LIST_TOUCH: touched,
          MCP_TEST_PID_FILE: pidFile,
        }),
      },
    });
    const registry = createRegistry();
    const manager = new McpManager({ agentDir, registry, report: () => undefined });
    const ensuring = manager.ensure(cwd);
    await waitForFile(touched, 20_000); // 握手已完成、tools/list 应答被扣住：确定性落在 await 窗口里
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    await manager.close(); // 只关已挂到条目上的 client——这份还在途
    await ensuring; // connect 收尾：在途 client 自己关掉
    expect(await waitForExit(pid, 5_000)).toBe(true); // stdin 随 client.close 关闭 → 子进程退出
    expect(manager.viewFor(cwd)).toEqual([]);
  }, 60_000);

  test("配置诊断只在首次装载 report 一次：重复 ensure 不刷屏", async () => {
    const agentDir = await tempDir("mcp-report-agent-");
    const cwd = await tempDir("mcp-report-cwd-");
    // 未信任项目的 mcp.json：装载时产一条诊断（连接本身健康）
    await writeJson(userMcpConfigPath(agentDir), { mcpServers: { test: stdioTestServer() } });
    await writeJson(projectMcpConfigPath(cwd), { mcpServers: { proj: { command: "proj" } } });
    const registry = createRegistry();
    const reports: string[] = [];
    const manager = new McpManager({ agentDir, registry, report: (message) => reports.push(message) });
    try {
      await manager.ensure(cwd);
      expect(reports.filter((message) => message.includes("未被信任")).length).toBe(1);
      await manager.ensure(cwd);
      await manager.ensure(cwd);
      expect(reports.filter((message) => message.includes("未被信任")).length).toBe(1); // 不随请求刷屏
      expect(manager.viewFor(cwd)[0]!.state).toBe("connected");
    } finally {
      await manager.close();
    }
  }, 60_000);

  test("cancel 未知 callId：幂等不抛", async () => {
    const agentDir = await tempDir("mcp-cancel-agent-");
    const cwd = await tempDir("mcp-cancel-cwd-");
    await writeJson(userMcpConfigPath(agentDir), { mcpServers: { test: stdioTestServer() } });
    const registry = createRegistry();
    const manager = new McpManager({ agentDir, registry, report: () => undefined });
    try {
      await manager.ensure(cwd);
      const echo = (installedExtension(registry).tools ?? []).find((tool) => tool.name === "mcp__test__echo")!;
      await echo.cancel?.({ text: "x" }, stubApi("never-issued"), context);
    } finally {
      await manager.close();
    }
  }, 60_000);
});

describe("createMcpExtension", () => {
  test("disabled：空扩展（无工具无 section），不触发连接", () => {
    const registry = createRegistry();
    const handle = createMcpExtension({ agentDir: "/nonexistent", registry, disabled: true });
    registry.install(handle.extension);
    expect(handle.extension.name).toBe("mcp");
    expect(handle.extension.tools).toBeUndefined();
    expect(handle.extension.sections).toBeUndefined();
    expect(handle.extension.namespaces).toBeUndefined();
  });

  test("report 缺省 console.error 前缀 [mcp]（配置错误走 report 不抛）", async () => {
    const agentDir = await tempDir("mcp-defrep-agent-");
    const cwd = await tempDir("mcp-defrep-cwd-");
    await writeFile(userMcpConfigPath(agentDir), "{ broken", "utf8");
    const registry = createRegistry();
    const handle = createMcpExtension({ agentDir, registry }); // 不给 report：走缺省 console.error
    const render = handle.extension.sections?.[0];
    expect(render?.key).toBe("mcp_servers");
    const input = { env: { cwd } } as unknown as Parameters<NonNullable<typeof render>["render"]>[0];
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      // 渲染触发 ensure → 装载坏配置 → 缺省 report；坏文件不抛、无服务器 → undefined（整个 section 省略）
      const rendered = await render!.render(input, context);
      expect(rendered).toBeUndefined();
    } finally {
      console.error = original;
      await handle.close();
    }
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain(`[mcp] ${userMcpConfigPath(agentDir)}: 不是合法 JSON`);
  });

  test("section 渲染：列服务器状态行（connected 工具数 / connecting / failed 原因 / disabled）", async () => {
    const agentDir = await tempDir("mcp-sec-agent-");
    const cwd = await tempDir("mcp-sec-cwd-");
    await writeJson(userMcpConfigPath(agentDir), {
      mcpServers: {
        test: stdioTestServer(),
        off: { command: "x", enabled: false },
        broken: { command: "steer-mcp-missing-binary-xyz" },
      },
    });
    const registry = createRegistry();
    const handle = createMcpExtension({ agentDir, registry, report: () => undefined });
    const render = handle.extension.sections?.[0]!;
    const input = { env: { cwd } } as unknown as Parameters<typeof render["render"]>[0];
    try {
      const rendered = await render.render(input, context);
      expect(rendered).toBeTypeOf("string");
      const text = rendered as string;
      expect(text).toContain("- test (connected, 4 tools)");
      expect(text).toContain("- off (disabled");
      expect(text).toContain("- broken (failed:");
      // 用户级配置对任何 cwd 都可见（section 不省略）；「无任何配置省略 section」
      // 由 createMcpExtension 的缺省 report 用例（坏配置无服务器 → undefined）覆盖
    } finally {
      await handle.close();
    }
  }, 60_000);
});

describe("mcp 经 openPianoHarness 集成", () => {
  test("受信任项目的 mcp.json + faux 一轮：direct 进 agent.tools、codemode 进 agent.deferred", async () => {
    const projectDir = await tempDir("mcp-int-project-");
    await writeJson(projectMcpConfigPath(projectDir), {
      mcpServers: {
        test: {
          ...stdioTestServer(),
          toolExposure: { echo: "direct", env_probe: "codemode" },
        },
      },
    });
    const agentDir = await tempDir("mcp-int-agent-"); // 用户级无 mcp.json
    await trustProject(agentDir, projectDir); // 项目级配置需要信任
    const stateRoot = await tempDir("mcp-int-state-");
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("done")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const opened = await openPianoHarness({
      stateRoot,
      agentDir,
      models,
      userSkillsDir: "",
      storage: "jsonl",
    });
    try {
      const root = await opened.harness.root(context, {
        agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: projectDir },
      });
      const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
      expect(settled.status).toBe("done");
      // 请求准备阶段 section 渲染触发 ensure；轮询等工具发布完成
      const conversation = await opened.harness.conversation(root.id, context);
      expect(conversation).toBeDefined();
      let deferred: string[] = [];
      let offered: string[] = [];
      for (let attempt = 0; attempt < 50; attempt++) {
        const agent = await conversation!.agent(context);
        deferred = agent.deferred.map((tool) => tool.name);
        offered = agent.tools.map((tool) => tool.name);
        if (deferred.includes("mcp__test__env_probe") && offered.includes("mcp__test__echo")) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      // direct：立即声明给模型；codemode：deferred，等 tool_search 加载
      expect(offered).toContain("mcp__test__echo");
      expect(deferred).toContain("mcp__test__env_probe");
      expect(deferred).toContain("mcp__test__big");
      // 扩展被就地替换且命名空间已连接（不再 pending）
      const mcp = (await conversation!.agent(context)).extensions.find((extension) => extension.name === "mcp");
      expect(mcp?.namespaces?.map((namespace) => namespace.name)).toEqual(["mcp__test"]);
      expect(mcp?.namespaces?.[0]?.pending).toBeUndefined();
    } finally {
      await opened.close(context);
    }
  }, 60_000);
});
